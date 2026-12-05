import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  APP_RELEASE_ALG,
  appBundleReleaseStatement,
  appReleasePublicKeyOf,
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
import { APP_RELEASE_PUBLIC_KEYS } from "../packages/contracts/app-release-keys.ts";
import { generateHybridSigningKey } from "../packages/contracts/pq-hybrid.ts";

const usage = `usage:
  bun scripts/app-release.ts keygen --key-id <id> --out <secret file>
  bun scripts/app-release.ts public [--key-file <file>] [--pinned]
  bun scripts/app-release.ts sign stella-app-source|stella-app-bundle [--key-file <file>] [--pinned]  < fields.json
  bun scripts/app-release.ts verify stella-app-source|stella-app-bundle [--key <keyId:base64>]... [--key-file <file>]  < envelope.json
The signing key is STELLA_APP_RELEASE_SIGNING_KEY (<keyId>:<base64 64-byte secret>) or --key-file.
--pinned refuses a key whose public half isn't in packages/contracts/app-release-keys.ts (when it lists any).`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "key-id": { type: "string" },
    out: { type: "string" },
    "key-file": { type: "string" },
    key: { type: "string", multiple: true },
    pinned: { type: "boolean" },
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
  if (!values.pinned || APP_RELEASE_PUBLIC_KEYS.length === 0) return own;
  if (!APP_RELEASE_PUBLIC_KEYS.some((pinned) => pinned.keyId === own.keyId && pinned.publicKey === own.publicKey)) {
    fail(`The signing key ${own.keyId} is not one of the keys desktops pin (packages/contracts/app-release-keys.ts); they would refuse this release.`);
  }
  return own;
};

const kind = (): AppReleaseKind => {
  if (kindArg !== "stella-app-source" && kindArg !== "stella-app-bundle") fail(usage);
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
  const withTime = { ...fields, issuedAt: typeof fields.issuedAt === "number" ? fields.issuedAt : Date.now() };
  let statement: string;
  try {
    statement =
      which === "stella-app-source"
        ? appSourceReleaseStatement(withTime as Parameters<typeof appSourceReleaseStatement>[0])
        : appBundleReleaseStatement(withTime as Parameters<typeof appBundleReleaseStatement>[0]);
  } catch (error) {
    statement = fail(error instanceof Error ? error.message : String(error));
  }
  const envelope = signAppRelease(which, statement, key);
  const opened = openAppRelease(which, envelope, [own]);
  if (!opened.ok) fail(`The new release signature does not verify (${opened.reason}).`);
  console.log(JSON.stringify(envelope));
} else if (command === "verify") {
  const which = kind();
  const keys: AppReleasePublicKey[] = [];
  for (const text of values.key ?? []) keys.push(parseAppReleasePublicKey(text));
  if (values["key-file"] || (keys.length === 0 && process.env.STELLA_APP_RELEASE_SIGNING_KEY)) keys.push(appReleasePublicKeyOf(signingKey()));
  if (keys.length === 0) keys.push(...APP_RELEASE_PUBLIC_KEYS);
  if (process.env.STELLA_APP_RELEASE_PUBLIC_KEY) keys.push(parseAppReleasePublicKey(process.env.STELLA_APP_RELEASE_PUBLIC_KEY));
  if (keys.length === 0) fail("No key to verify against.");
  const opened = openAppRelease(which, await stdinJson(), keys);
  if (!opened.ok) {
    console.log(JSON.stringify({ ok: false, reason: opened.reason }));
    process.exit(2);
  }
  console.log(JSON.stringify({ ok: true, keyId: opened.keyId, statement: opened.statement }));
} else {
  fail(usage);
}