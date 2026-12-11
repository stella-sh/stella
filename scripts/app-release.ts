import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  APP_RELEASE_ALG,
  appBundleReceiptStatement,
  appSourceNoteFor,
  withAppSourceEnvelope,
  appBundleReleaseStatement,
  appReleasePublicKeyOf,
  appReleaseKeysFor,
  appSourceReleaseStatement,
  formatAppReleaseKey,
  formatAppReleaseSigningKey,
  openAppRelease,
  parseAppReleasePublicKey,
  parseAppReleaseSigningKey,
  signAppRelease,
  type AppReleaseKind,
  type AppReleasePublicKey,
  type AppReleaseSigningKey,
} from "../packages/contracts/app-release.ts";
import { APP_RELEASE_PUBLIC_KEYS, APP_RELEASE_RETIRED_KEYS } from "../packages/contracts/app-release-keys.ts";
import { generateHybridSigningKey } from "../packages/contracts/pq-hybrid.ts";

const usage = `usage:
  bun scripts/app-release.ts keygen --key-id <id> --out <secret file>
  bun scripts/app-release.ts public [--key-file <file>] [--namespace <ns>]
  bun scripts/app-release.ts sign stella-app-source|stella-app-bundle|stella-app-bundle-receipt [--key-file <file>] [--namespace <ns>]  < fields.json
  bun scripts/app-release.ts verify <kind> [--key <keyId:base64>]... [--key-file <file>]  < envelope.json
  bun scripts/app-release.ts note-verify --branch <b> [--key <keyId:base64>]... [--key-file <file>] [--pinned-for <ns>] [--retired-for <ns>]  < note text
  bun scripts/app-release.ts note-with --branch <b>  < {"existing": <note text>|null, "envelope": <envelope>}
The signing key is STELLA_APP_RELEASE_SIGNING_KEY (<keyId>:<base64 64-byte secret>) or --key-file.
--namespace checks the key against packages/contracts/app-release-keys.ts: a namespace with pinned keys
signs only with one of them, any other namespace never with a pinned key. --pinned-for <ns> also accepts
every key desktops pin for <ns> when verifying; --retired-for <ns> also every key retired from <ns>'s pin.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "key-id": { type: "string" },
    out: { type: "string" },
    "key-file": { type: "string" },
    key: { type: "string", multiple: true },
    namespace: { type: "string" },
    branch: { type: "string" },
    "pinned-for": { type: "string" },
    "retired-for": { type: "string" },
  },
});
const [command, kindArg] = positionals;

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const signingKey = (): AppReleaseSigningKey => {
  const text = values["key-file"] ? readFileSync(values["key-file"], "utf8") : process.env.STELLA_APP_RELEASE_SIGNING_KEY;
  if (!text?.trim()) fail("No app release signing key: set STELLA_APP_RELEASE_SIGNING_KEY or pass --key-file.");
  try {
    return parseAppReleaseSigningKey(text!);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
};

const pinnedCheck = (key: AppReleaseSigningKey) => {
  const own = appReleasePublicKeyOf(key);
  const namespace = values.namespace;
  if (!namespace) return own;
  const same = (pinned: AppReleasePublicKey) => pinned.publicKey === own.publicKey;
  const scoped = APP_RELEASE_PUBLIC_KEYS.filter((pinned) => pinned.namespace === namespace);
  if (scoped.length > 0 && !scoped.some((pinned) => same(pinned) && pinned.keyId === own.keyId)) {
    fail(`The signing key ${own.keyId} is not the key ${namespace} pins (packages/contracts/app-release-keys.ts); installs would refuse this release.`);
  }
  const foreign = APP_RELEASE_PUBLIC_KEYS.find((pinned) => same(pinned) && pinned.namespace !== namespace);
  if (foreign) fail(`The signing key ${own.keyId} is pinned for ${foreign.namespace ?? "every namespace"}; it never signs ${namespace}.`);
  return own;
};

const kind = (): AppReleaseKind => {
  if (kindArg !== "stella-app-source" && kindArg !== "stella-app-bundle" && kindArg !== "stella-app-bundle-receipt") fail(usage);
  return kindArg as AppReleaseKind;
};

const stdinJson = async (): Promise<unknown> => {
  const text = await new Response(Bun.stdin.stream()).text();
  try {
    return JSON.parse(text);
  } catch {
    return fail("stdin is not JSON.");
  }
};

if (command === "keygen") {
  const keyId = values["key-id"] ?? fail(usage);
  const out = values.out ?? fail(usage);
  if (existsSync(out)) fail(`${out} already exists; refusing to overwrite a key.`);
  const { secretKey } = generateHybridSigningKey(APP_RELEASE_ALG);
  const key = parseAppReleaseSigningKey(formatAppReleaseSigningKey({ keyId, secretKey }));
  writeFileSync(out, `${formatAppReleaseSigningKey(key)}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(out, 0o600);
  secretKey.fill(0);
  const pub = appReleasePublicKeyOf(key);
  console.log(JSON.stringify({ alg: APP_RELEASE_ALG, keyId: pub.keyId, publicKey: pub.publicKey, secretFile: out }, null, 2));
  console.log(`\nSTELLA_APP_RELEASE_PUBLIC_KEY=${formatAppReleaseKey(pub)}`);
} else if (command === "public") {
  console.log(formatAppReleaseKey(pinnedCheck(signingKey())));
} else if (command === "sign") {
  const which = kind();
  const key = signingKey();
  const own = pinnedCheck(key);
  const fields = (await stdinJson()) as Record<string, unknown>;
  if (values.namespace && fields.namespace !== values.namespace) fail(`The statement names ${String(fields.namespace)}, not ${values.namespace}.`);
  const withTime = { ...fields, issuedAt: typeof fields.issuedAt === "number" ? fields.issuedAt : Date.now() };
  let statement: string;
  try {
    statement =
      which === "stella-app-source"
        ? appSourceReleaseStatement(withTime as Parameters<typeof appSourceReleaseStatement>[0])
        : which === "stella-app-bundle"
          ? appBundleReleaseStatement(withTime as Parameters<typeof appBundleReleaseStatement>[0])
          : appBundleReceiptStatement(withTime as Parameters<typeof appBundleReceiptStatement>[0]);
  } catch (error) {
    statement = fail(error instanceof Error ? error.message : String(error));
  }
  const envelope = signAppRelease(which, statement, key);
  const opened = openAppRelease(which, envelope, [own]);
  if (!opened.ok) fail(`The new release signature does not verify (${opened.reason}).`);
  console.log(JSON.stringify(envelope));
} else if (command === "note-with") {
  const branch = values.branch ?? fail(usage);
  const input = (await stdinJson()) as { existing?: string | null; envelope?: unknown };
  console.log(withAppSourceEnvelope(input.existing ?? null, input.envelope as Parameters<typeof withAppSourceEnvelope>[1], branch));
} else if (command === "verify" || command === "note-verify") {
  const which = command === "verify" ? kind() : "stella-app-source";
  const keys: AppReleasePublicKey[] = [];
  for (const text of values.key ?? []) keys.push(parseAppReleasePublicKey(text));
  if (values["key-file"] || (keys.length === 0 && process.env.STELLA_APP_RELEASE_SIGNING_KEY)) keys.push(appReleasePublicKeyOf(signingKey()));
  if (values["pinned-for"]) keys.push(...appReleaseKeysFor(APP_RELEASE_PUBLIC_KEYS, values["pinned-for"]));
  if (values["retired-for"]) keys.push(...appReleaseKeysFor(APP_RELEASE_RETIRED_KEYS, values["retired-for"]));
  if (keys.length === 0) keys.push(...APP_RELEASE_PUBLIC_KEYS);
  if (process.env.STELLA_APP_RELEASE_PUBLIC_KEY) keys.push(parseAppReleasePublicKey(process.env.STELLA_APP_RELEASE_PUBLIC_KEY));
  if (keys.length === 0) fail("No key to verify against.");
  let input: unknown;
  if (command === "note-verify") {
    const chosen = appSourceNoteFor(await new Response(Bun.stdin.stream()).text(), values.branch ?? fail(usage));
    if (chosen.state === "invalid") {
      console.log(JSON.stringify({ ok: false, reason: "malformed", detail: chosen.reason }));
      process.exit(2);
    }
    if (chosen.state === "none") {
      console.log(JSON.stringify({ ok: false, reason: "none" }));
      process.exit(3);
    }
    input = chosen.envelope;
  } else {
    input = await stdinJson();
  }
  const opened = openAppRelease(which, input, keys);
  if (!opened.ok) {
    console.log(JSON.stringify({ ok: false, reason: opened.reason }));
    process.exit(2);
  }
  console.log(JSON.stringify({ ok: true, keyId: opened.keyId, statement: opened.statement }));
} else {
  fail(usage);
}