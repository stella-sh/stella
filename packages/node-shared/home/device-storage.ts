import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { UI_STATE_FILE_NAME } from "@stella/contracts/ui-state";
import { Bus, sessionBusAddress } from "../shared/dbus.js";
import { createPrivateFileExclusive } from "../shared/private-fs.js";
import { linuxDeviceKeyDirectory, protectValue, readProtectedValue, type ProtectedValueRead } from "../shared/protected-storage.js";

const SECRETS = "org.freedesktop.secrets";
const SECRETS_PATH = "/org/freedesktop/secrets";
const SECRET_SERVICE = "org.freedesktop.Secret.Service";

// A minimal Wayland session may have no Secret Service at all ("no-service"), and a desktop that signs in
// automatically may run one in which no keyring was ever set up ("no-keyring": it says so itself, and lists nothing
// but its in-memory session collection). A locked, failed or dismissed keyring is different: don't create a less
// protected identity alongside it.
const missingKeyring = async (): Promise<"no-service" | "no-keyring" | null> => {
  const address = sessionBusAddress();
  if (!address) return "no-service";
  let bus: Bus;
  try {
    bus = await Bus.connect(address);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ECONNREFUSED" ? "no-service" : null;
  }
  try {
    const dbus = "org.freedesktop.DBus";
    let offered = false;
    for (const method of ["ListNames", "ListActivatableNames"]) {
      const [names] = await bus.call(dbus, "/org/freedesktop/DBus", dbus, method);
      if (!Array.isArray(names)) return null;
      offered ||= names.includes(SECRETS);
    }
    if (!offered) return "no-service";
    const [main] = await bus.call(SECRETS, SECRETS_PATH, SECRET_SERVICE, "ReadAlias", "s", ["default"]);
    const [all] = await bus.call(SECRETS, SECRETS_PATH, "org.freedesktop.DBus.Properties", "Get", "ss", [SECRET_SERVICE, "Collections"]);
    const keyrings = (all as { value?: unknown } | undefined)?.value;
    return main === "/" && Array.isArray(keyrings) && keyrings.every((keyring) => keyring === `${SECRETS_PATH}/collection/session`)
      ? "no-keyring"
      : null;
  } catch {
    return null;
  } finally {
    bus.close();
  }
};

// Only the device signing keys, never saved values, account tokens or provider credentials.
// Like the Linux launcher's file keystore, access relies on the user's filesystem permissions.
// Keep the wrapping key outside the portable records; never replace it to open an existing record.
const deviceKey = async (userData: string, create: boolean) => {
  const dir = path.join(userData, "device-keystore");
  const file = path.join(dir, "wrapping-key");
  if (create) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const folder = await fs.lstat(dir);
  if (!folder.isDirectory() || folder.uid !== process.getuid!() || (folder.mode & 0o077)) throw new Error("Unsafe device keystore directory");
  if (create) await createPrivateFileExclusive(file, randomBytes(32).toString("base64"));
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o077) || stat.size !== 44) throw new Error("Unsafe device keystore file");
    const key = Buffer.from(await handle.readFile("utf8"), "base64");
    if (key.length !== 32) throw new Error("Invalid device keystore file");
    return key;
  } finally {
    await handle.close();
  }
};

const localPrefix = (scope: string) => `stella-protected:${scope}:linux-local-v1:`;

export const sealedWithOwnKey = (value: unknown) =>
  typeof value === "string" && /^stella-protected:.*:linux-local-v1:/.test(value);

const readOr = async <A>(read: Promise<A>, missing: A): Promise<A> => {
  try {
    return await read;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return missing;
    throw error;
  }
};

/**
 * Whether this computer may have had an identity in a keyring: something of Stella's is still sealed with one, a device
 * file isn't sealed with Stella's own key, or the interface kept a device id. What can't be read counts as one.
 */
export const earlierKeyringIdentity = async (statePath: string): Promise<boolean> => {
  const userData = linuxDeviceKeyDirectory(true);
  if (!userData) return true;
  try {
    const ownKey = await readOr(fs.stat(path.join(userData, "device-keystore", "wrapping-key")).then(() => true), false);
    const servers = path.join(userData, "servers");
    const dirs = [statePath, path.join(statePath, "connectors"), userData, ...(await readOr(fs.readdir(servers), [])).map((id) => path.join(servers, id))];
    for (const dir of dirs) {
      for (const entry of await readOr(fs.readdir(dir, { withFileTypes: true }), [])) {
        if (entry.isDirectory() || !entry.name.endsWith(".json")) continue;
        const text = await readOr(fs.readFile(path.join(dir, entry.name), "utf8"), "");
        if (/stella-protected:[^"]*:v1:/.test(text)) return true;
        if (dir !== statePath) continue;
        if (entry.name.startsWith("device") && !text.includes(":linux-local-v1:")) return true;
        if (entry.name === UI_STATE_FILE_NAME && !ownKey && text.includes('"Stella.deviceId"')) return true;
      }
    }
    return false;
  } catch {
    return true;
  }
};

/** `withoutKeyring` says whether Stella's own key may seal this value when the desktop has a Secret Service but no keyring. */
export const protectDeviceValue = async (scope: string, value: string, withoutKeyring: () => Promise<boolean>) => {
  try {
    return protectValue(scope, value);
  } catch (error) {
    const dir = linuxDeviceKeyDirectory(true);
    const missing = dir ? await missingKeyring() : null;
    if (!dir || !missing || (missing === "no-keyring" && !(await withoutKeyring()))) throw error;
    const prefix = localPrefix(scope);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", await deviceKey(dir, true), nonce);
    cipher.setAAD(Buffer.from(prefix));
    return prefix + Buffer.concat([nonce, cipher.update(value, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64url");
  }
};

export const readDeviceValue = async (scope: string, value: string): Promise<ProtectedValueRead> => {
  const prefix = localPrefix(scope);
  if (typeof value !== "string" || !value.startsWith(prefix)) return readProtectedValue(scope, value);
  const dir = linuxDeviceKeyDirectory(false);
  if (!dir) return { ok: false, reason: "unavailable" };
  try {
    const body = Buffer.from(value.slice(prefix.length), "base64url");
    const decipher = createDecipheriv("aes-256-gcm", await deviceKey(dir, false), body.subarray(0, 12));
    decipher.setAAD(Buffer.from(prefix));
    decipher.setAuthTag(body.subarray(-16));
    return { ok: true, value: Buffer.concat([decipher.update(body.subarray(12, -16)), decipher.final()]).toString("utf8") };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
};
