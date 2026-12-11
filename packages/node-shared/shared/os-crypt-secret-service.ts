// `bun os-crypt-secret-service.ts lookup|store <label> <attribute> <value>…`: safeStorage's key in
// the freedesktop Secret Service, spoken over D-Bus (dbus.ts), for os-crypt.ts on a Linux desktop
// without libsecret's `secret-tool` (stock Ubuntu ships the keyring but not the tool). A separate
// process so os-crypt's synchronous safeStorage can wait for it.
//
// lookup prints the secret and exits 0, or exits 3 when no item matches. A locked item is unlocked
// first, with the keyring's own prompt; a dismissed prompt is a failure, never "not found", so a
// new key never replaces one the user didn't unlock. store reads the secret from stdin, so it never
// shows in a process list, and saves it in the default collection. Any other failure exits 1.

// Package-free on purpose: os-crypt.ts runs this file with Bun before the app's packages are
// installed (a fresh Linux install), so it and dbus.ts import only node: modules.
import { afterDelay, Bus, sessionBusAddress, v } from "./dbus";

export const SECRET_SERVICE_NOT_FOUND = 3;

const DEST = "org.freedesktop.secrets";
const SERVICE_PATH = "/org/freedesktop/secrets";
const SERVICE = "org.freedesktop.Secret.Service";
const NO_PROMPT = "/";
const PROMPT_TIMEOUT_MS = 120_000;

/** Shows a Secret Service prompt and waits for it: its result, or null when it was dismissed. */
const prompt = async (bus: Bus, path: string): Promise<unknown> => {
  await bus.addMatch(`type='signal',interface='org.freedesktop.Secret.Prompt',member='Completed',path='${path}'`);
  const completed = new Promise<unknown>((resolve, reject) => {
    const cancelTimeout = afterDelay(PROMPT_TIMEOUT_MS, () => reject(new Error("the keyring's prompt was not answered")));
    bus.onSignal((m) => {
      if (m.path !== path || m.member !== "Completed") return;
      cancelTimeout();
      const [dismissed, result] = m.body as [boolean, { value: unknown }];
      resolve(dismissed ? null : result.value);
    });
  });
  await bus.call(DEST, path, "org.freedesktop.Secret.Prompt", "Prompt", "s", [""]);
  return completed;
};

const unlock = async (bus: Bus, objects: string[]): Promise<string[]> => {
  const [unlocked, promptPath] = (await bus.call(DEST, SERVICE_PATH, SERVICE, "Unlock", "ao", [objects])) as [string[], string];
  if (promptPath === NO_PROMPT) return unlocked;
  const result = await prompt(bus, promptPath);
  if (result === null) throw new Error("the keyring stayed locked");
  return (result as string[]) ?? [];
};

const lookup = async (bus: Bus, session: string, attributes: Record<string, string>): Promise<string | null> => {
  const [unlocked, locked] = (await bus.call(DEST, SERVICE_PATH, SERVICE, "SearchItems", "a{ss}", [attributes])) as [string[], string[]];
  const items = unlocked.length ? unlocked : locked.length ? await unlock(bus, locked.slice(0, 1)) : [];
  if (!items.length) {
    if (locked.length) throw new Error("the keyring stayed locked");
    return null;
  }
  const [secrets] = (await bus.call(DEST, SERVICE_PATH, SERVICE, "GetSecrets", "aoo", [items.slice(0, 1), session])) as [Record<string, unknown[]>];
  const secret = secrets[items[0]!];
  if (!secret) throw new Error("the keyring returned no secret");
  return new TextDecoder().decode(secret[2] as Uint8Array);
};

const store = async (bus: Bus, session: string, label: string, attributes: Record<string, string>, value: string) => {
  const [collection] = (await bus.call(DEST, SERVICE_PATH, SERVICE, "ReadAlias", "s", ["default"])) as [string];
  if (collection === NO_PROMPT) throw new Error("the keyring has no default collection");
  const [locked] = (await bus.call(DEST, collection, "org.freedesktop.DBus.Properties", "Get", "ss", ["org.freedesktop.Secret.Collection", "Locked"])) as [{ value: unknown }];
  if (locked.value) await unlock(bus, [collection]);
  const properties = {
    "org.freedesktop.Secret.Item.Label": v("s", label),
    "org.freedesktop.Secret.Item.Attributes": v("a{ss}", attributes),
  };
  const secret = [session, new Uint8Array(0), new TextEncoder().encode(value), "text/plain"];
  const [, promptPath] = (await bus.call(DEST, collection, "org.freedesktop.Secret.Collection", "CreateItem", "a{sv}(oayays)b", [properties, secret, true])) as [string, string];
  if (promptPath !== NO_PROMPT && (await prompt(bus, promptPath)) === null) throw new Error("saving to the keyring was dismissed");
};

const readStdin = async () => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

const main = async (args: string[]): Promise<number> => {
  const [op, label, ...pairs] = args;
  if ((op !== "lookup" && op !== "store") || !label || !pairs.length || pairs.length % 2) {
    process.stderr.write("usage: lookup|store <label> <attribute> <value>…\n");
    return 1;
  }
  const attributes: Record<string, string> = {};
  for (let i = 0; i < pairs.length; i += 2) attributes[pairs[i]!] = pairs[i + 1]!;
  const address = sessionBusAddress();
  if (!address) throw new Error("no D-Bus session bus");
  const bus = await Bus.connect(address);
  try {
    const [, session] = (await bus.call(DEST, SERVICE_PATH, SERVICE, "OpenSession", "sv", ["plain", v("s", "")])) as [unknown, string];
    if (op === "store") {
      await store(bus, session, label, attributes, await readStdin());
      return 0;
    }
    const found = await lookup(bus, session, attributes);
    if (found === null) return SECRET_SERVICE_NOT_FOUND;
    process.stdout.write(found);
    return 0;
  } finally {
    bus.close();
  }
};

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`Secret Service: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
