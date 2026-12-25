// JS-only over-the-air updates for Stella Rune (iOS ios/StellaRune/Ota.swift, Android Ota.kt).
//
//   bun scripts/ota.ts abi ios|android
//       The native ABI: a fingerprint of everything native the JS bundle runs on (the engine and
//       the Rune fork pin, the platform shell, its build script, the bundled fonts). Any change to
//       those gives a new ABI, and a phone only takes an OTA built for its own.
//   bun scripts/ota.ts base ios|android --js <built js dir> --backend <dev|prod|url>
//       Prints ota-base.json, which the build scripts put beside the baked app.js: the binary's
//       ABI, the baked bundle's jsVersion and the channel it reads OTAs from.
//   bun scripts/ota.ts publish ios|android --channel production|development --key <private.pem>
//       [--native-ref <commit of the store/TestFlight binary>] [--js <built js dir>] [--rollback]
//       [--out <dir>] [--dry-run] [--key-id <id>]
//       Builds a fresh bundle (or takes --js), signs a manifest for this tree's ABI and uploads it to
//       dl.stella.sh (R2 bucket stella-files): files first, under mobile-ota/files/<sha256>
//       (immutable), then the pointer mobile-ota/<channel>/<platform>/<abi>.json. --native-ref
//       refuses when any native input differs from that commit's (the OTA would match no binary).
//       A bundle's bundle.json (js/build.ts) must record this tree's ABI, the channel's backend
//       and the digest of its files as they are now, or a production publish stops before signing.
//       --rollback publishes a signed "run the baked bundle" manifest instead. --out writes the
//       files there and uploads nothing (a local test server).
//       A channel with a hybrid key (HYBRID_TRUSTED) also needs --pq-key <its ML-DSA-65 seed file>
//       (or STELLA_MOBILE_OTA_PQ_KEY_FILE).
//   bun scripts/ota.ts keygen --out <dir>
//       A new P-256 signing key pair: private.pem (keep it secret) and public.der.b64 (what the
//       apps trust, in Ota.swift / Ota.kt).
//   bun scripts/ota.ts keygen-pq --key <the channel's P-256 private.pem> --out <dir>
//       The ML-DSA-65 half of the channel's hybrid key: mldsa65.seed (hex, keep it secret) and
//       mldsa65.pub.b64 (what the apps trust beside the P-256 key, in Ota.swift / Ota.kt).
//
// The pointer is {manifest, signature, keyId, hybrid?}: `manifest` is the JSON text that was
// signed, so the phone verifies the exact bytes before reading any field. `signature` is ECDSA
// P-256 over SHA-256 (DER, base64) with `keyId`, for binaries that predate hybrid signing.
// `hybrid` is {alg: "p256+mldsa65", keyId, signature}: a @stella/contracts/pq-hybrid signature
// (label "stella-mobile-ota-pointer") over the same text, whose P-256 half is the channel's
// classical key. A binary that knows the channel's hybrid key verifies it whenever it is there,
// and after one valid hybrid pointer refuses any pointer without one, for good.
// See the README's "Over-the-air JS updates".

import { spawnSync } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, sign, verify } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bundleDigest, bundleFiles, type BundleInfo, nativeAbi as abiOf, nativeInputs, PLATFORMS, type Platform, REPO } from "./native-abi";
import { textFieldProblem } from "../js/text-fields";

const MOBILE = path.resolve(import.meta.dir, "..");
const BUCKET = process.env.R2_BUCKET || "stella-files";
const RELEASES = (process.env.STELLA_RELEASES_URL || "https://dl.stella.sh").replace(/\/+$/, "");
const IMMUTABLE = "public, max-age=31536000, immutable";
/** Short: a newer OTA (or a rollback) reaches phones within about a minute of the CDN's copy expiring. */
const POINTER_CACHE = "public, max-age=60";

/** The keys the apps trust (keep in step with Ota.swift and Ota.kt). Development is trusted by dev builds only. */
const TRUSTED: Record<string, string> = {
  "prod-2026-12": "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE2+EfOoC/rqmFpyuBMhobkgDACr1tGIpdjD5/blWuJE/dLqrm8i1bsZOTW2q000wrMFYIpwcovL/fXGhUh+Yzog==",
  "dev-2026-12": "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEMEP76tb7DIUvly/H4sTwT28TN4Rfc423jbt3ZOYt64R7QJCkNO8UvtAtrTx2eeJMYeWIFPuJUKDENTXArzETKA==",
};
const CHANNEL_KEY: Record<string, string> = { production: "prod-2026-12", development: "dev-2026-12" };

const HYBRID_ALG = "p256+mldsa65";
const HYBRID_LABEL = "stella-mobile-ota-pointer";
/** Hybrid keys the apps trust (keep in step with Ota.swift and Ota.kt): the ML-DSA-65 half beside a `TRUSTED` P-256 key. */
const HYBRID_TRUSTED: Record<string, { classical: string; mldsa65: string }> = {
  "dev-2026-12-pq": {
    classical: "dev-2026-12",
    mldsa65: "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",
  },
};
const CHANNEL_HYBRID_KEY: Record<string, string> = { development: "dev-2026-12-pq" };

type Pointer = { manifest: string; signature: string; keyId: string; hybrid?: { alg: string; keyId: string; signature: string } };

const p256Raw = (key: KeyObject, part: "public" | "secret") => {
  const jwk = key.export({ format: "jwk" });
  const bytes = (b64url: string | undefined) => Buffer.from(b64url ?? "", "base64url");
  return part === "secret" ? bytes(jwk.d) : Buffer.concat([Buffer.from([4]), bytes(jwk.x), bytes(jwk.y)]);
};

const hybridPublic = (keyId: string) => {
  const k = HYBRID_TRUSTED[keyId]!;
  const classical = createPublicKey({ key: Buffer.from(TRUSTED[k.classical]!, "base64"), format: "der", type: "spki" });
  return Buffer.concat([p256Raw(classical, "public"), Buffer.from(k.mldsa65, "base64")]);
};

/** Loaded only to sign or check: `abi` and `base` run in build trees without node_modules. */
const loadPq = () => import("@stella/contracts/pq-hybrid");
type Pq = Awaited<ReturnType<typeof loadPq>>;

const readSeed = (file: string) => {
  const seed = Buffer.from(fs.readFileSync(file, "utf8").trim(), "hex");
  if (seed.length !== 32) fail(`${file} isn't an ML-DSA-65 seed (64 hex digits)`);
  return seed;
};

const [mode, ...args] = process.argv.slice(2);
const option = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name: string) => args.includes(`--${name}`);
const fail = (message: string): never => {
  console.error(`[ota] ${message}`);
  process.exit(1);
};
const log = (message: string) => console.error(`[ota] ${message}`);
const run = (cmd: string, cmdArgs: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => {
  const r = spawnSync(cmd, cmdArgs, { encoding: "utf8", maxBuffer: 1 << 28, cwd: opts.cwd ?? REPO, env: opts.env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
  if (r.status !== 0) fail(`${cmd} ${cmdArgs.slice(0, 3).join(" ")} exited ${r.status ?? r.error?.message}: ${(r.stderr || "").slice(-800)}`);
  return (r.stdout ?? "").trim();
};
const platformArg = (): Platform => {
  const p = args.find((a) => !a.startsWith("--") && PLATFORMS.includes(a as Platform)) as Platform | undefined;
  return p ?? fail("name the platform: ios or android");
};

// ── The native ABI ─────────────────────────────────────────────────────────────────────────────

/** This checkout's native ABI (scripts/native-abi.ts). */
export const nativeAbi = (platform: Platform) => {
  try {
    return abiOf(platform);
  } catch (e) {
    return fail((e as Error).message);
  }
};

// ── The baked bundle's description ───────────────────────────────────────────────────────────────

const channelOf = (backend: string) => (backend === "prod" ? "production" : backend === "dev" ? "development" : "none");

const readBundleInfo = (jsDir: string) => {
  const file = path.join(jsDir, "bundle.json");
  if (!fs.existsSync(file)) fail(`${jsDir} has no bundle.json: build it with js/build.ts`);
  return JSON.parse(fs.readFileSync(file, "utf8")) as BundleInfo;
};

// ── Publishing ───────────────────────────────────────────────────────────────────────────────────

const r2Put = (key: string, file: string, contentType: string, cacheControl: string) => {
  if (process.env.R2_ENDPOINT && process.env.R2_BUCKET) {
    run("aws", ["s3", "cp", file, `s3://${BUCKET}/${key}`, "--endpoint-url", process.env.R2_ENDPOINT, "--content-type", contentType, "--cache-control", cacheControl, "--only-show-errors"]);
  } else {
    run("bunx", ["wrangler", "r2", "object", "put", `${BUCKET}/${key}`, "--file", file, "--remote", "--content-type", contentType, "--cache-control", cacheControl]);
  }
  log(`uploaded ${key}`);
};

/** What the phone does with a pointer, step for step: the key for the channel, the signature over the exact text, then the fields. */
const checkPointer = (pq: Pq, text: string, platform: Platform, channel: string, abi: string) => {
  const p = JSON.parse(text) as Pointer;
  if (p.keyId !== CHANNEL_KEY[channel]) fail(`pointer signed with ${p.keyId}, not ${CHANNEL_KEY[channel]}`);
  const key = createPublicKey({ key: Buffer.from(TRUSTED[p.keyId]!, "base64"), format: "der", type: "spki" });
  if (!verify("sha256", Buffer.from(p.manifest, "utf8"), { key, dsaEncoding: "der" }, Buffer.from(p.signature, "base64"))) fail("the pointer's signature doesn't verify");
  const hybridKey = CHANNEL_HYBRID_KEY[channel];
  if (hybridKey) {
    const h = p.hybrid;
    if (!h || h.alg !== HYBRID_ALG || h.keyId !== hybridKey) fail(`the pointer has no ${HYBRID_ALG} signature with ${hybridKey}`);
    else if (!pq.hybridVerify(HYBRID_ALG, hybridPublic(hybridKey), HYBRID_LABEL, Buffer.from(p.manifest, "utf8"), Buffer.from(h.signature, "base64"))) fail("the pointer's hybrid signature doesn't verify");
  }
  const m = JSON.parse(p.manifest);
  if (m.platform !== platform || m.channel !== channel || m.abi !== abi) fail("the pointer's manifest is for another platform, channel or ABI");
  return m;
};

const publish = async () => {
  const platform = platformArg();
  const channel = option("channel") ?? fail("pass --channel production|development");
  if (!CHANNEL_KEY[channel]) fail(`unknown channel ${channel}`);
  const keyFile = option("key") ?? process.env.STELLA_MOBILE_OTA_KEY_FILE ?? fail("pass --key <private.pem> (or STELLA_MOBILE_OTA_KEY_FILE)");
  const keyId = option("key-id") ?? CHANNEL_KEY[channel]!;
  const privateKey = createPrivateKey(fs.readFileSync(keyFile));
  // The key must be the one the channel's phones trust.
  const derived = createPublicKey(privateKey).export({ format: "der", type: "spki" }).toString("base64");
  if (derived !== TRUSTED[keyId]) fail(`${keyFile} isn't the ${keyId} key the apps trust`);
  const pq = await loadPq();
  const hybridKeyId = CHANNEL_HYBRID_KEY[channel];
  let hybridSecret: Uint8Array | undefined;
  if (hybridKeyId) {
    if (HYBRID_TRUSTED[hybridKeyId]!.classical !== keyId) fail(`${hybridKeyId} pairs with ${HYBRID_TRUSTED[hybridKeyId]!.classical}, not ${keyId}`);
    const pqFile = option("pq-key") ?? process.env.STELLA_MOBILE_OTA_PQ_KEY_FILE ?? fail(`the ${channel} channel signs hybrid: pass --pq-key <${hybridKeyId} mldsa65.seed> (or STELLA_MOBILE_OTA_PQ_KEY_FILE)`);
    hybridSecret = Buffer.concat([p256Raw(privateKey, "secret"), readSeed(pqFile)]);
    if (!Buffer.from(pq.hybridPublicKey(HYBRID_ALG, hybridSecret)).equals(hybridPublic(hybridKeyId))) fail(`${pqFile} isn't the ${hybridKeyId} key the apps trust`);
  }

  const abi = nativeAbi(platform);
  const nativeRef = option("native-ref");
  if (nativeRef) {
    const changed = run("git", ["diff", "--name-only", nativeRef, "--", ...nativeInputs(platform)]).split("\n").filter(Boolean);
    const untracked = run("git", ["ls-files", "--others", "--exclude-standard", "--", ...nativeInputs(platform)]).split("\n").filter(Boolean);
    if (changed.length || untracked.length) {
      fail(`the native side differs from ${nativeRef} (the binary), so no phone would take this OTA:\n  ${[...changed, ...untracked].slice(0, 30).join("\n  ")}\nPublish from a tree whose native inputs match the binary's (cherry-pick the JS changes onto its commit).`);
    }
  } else if (channel === "production") {
    log("no --native-ref: trusting that a production binary has this tree's native side");
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "stella-ota-"));
  try {
    const createdAt = new Date().toISOString();
    let manifest: Record<string, unknown>;
    let jsDir = "";
    if (has("rollback")) {
      manifest = { format: 1, platform, channel, abi, jsVersion: Math.floor(Date.now() / 1000), bundleId: null, files: [], commit: run("git", ["rev-parse", "HEAD"]), createdAt };
    } else {
      // A hook under a condition or after an early return passes typecheck and build, then takes the
      // phone's whole UI down (React #310, "Stella couldn't open", ota-120-b): no production bundle
      // goes out while the Rules of Hooks fail anywhere in the phone's UI (eslint.hooks.config.js).
      if (channel === "production") {
        const lint = spawnSync("bun", ["run", "lint:hooks"], { cwd: REPO, stdio: "inherit" });
        if (lint.status !== 0) fail("the phone's UI breaks the Rules of Hooks (bun run lint:hooks); fix it before publishing");
      }
      jsDir = option("js") ?? "";
      if (!jsDir) {
        jsDir = path.join(work, "js");
        // Only the channel's backend and the checked-in renderer env reach the bundle (as a store build's).
        const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(VITE|NEXT_PUBLIC|STELLA_JS)_/.test(k)));
        const backend = channel === "production" ? "prod" : "dev";
        const r = spawnSync("bun", [path.join(MOBILE, "js/build.ts"), "--out", jsDir, "--backend", backend], { cwd: REPO, env, stdio: "inherit" });
        if (r.status !== 0) fail("the JS bundle failed to build");
      }
      // Production always (a --js dir too); development when built here (a --js test bundle may be anything).
      if (channel === "production" || !option("js")) {
        const text = fs.readFileSync(path.join(jsDir, "app.js"), "utf8");
        const want = channel === "production" ? "stella-v2-cloud-builder-prod" : "stella-v2-cloud-builder-dev";
        const other = channel === "production" ? "stella-v2-cloud-builder-dev" : "stella-v2-cloud-builder-prod";
        if (!text.includes(want) || text.includes(other)) fail(`the bundle doesn't talk to the ${channel} backend only`);
      }
      // A --js dir too: it may come from a build that didn't check.
      const fieldProblem = textFieldProblem(fs.readFileSync(path.join(jsDir, "app.js"), "utf8"));
      if (fieldProblem) fail(`the bundle would show passwords as plain text on Android up to 1.3.0: ${fieldProblem}`);
      const info = readBundleInfo(jsDir);
      const files = bundleFiles(jsDir);
      const bundleId = bundleDigest(files);
      // The bundle's own record of what it was built against (js/build.ts), checked before anything
      // is signed: a bundle built in another checkout (another native bridge, another backend) or
      // changed since its build must not be certified for this tree's ABI. Production always; a
      // development --js test bundle may be hand-made, so there a gap is only reported.
      const problems: string[] = [];
      if (info.bundleId !== bundleId) problems.push(info.bundleId ? `its files changed after it was built (digest ${bundleId.slice(0, 12)}, built as ${info.bundleId.slice(0, 12)})` : "its bundle.json records no digest of its files");
      if (info.abi?.[platform] !== abi) problems.push(info.abi?.[platform] ? `it was built against native ABI ${info.abi[platform]}, not this tree's ${abi}` : `its bundle.json records no ${platform} native ABI`);
      const wantBackend = channel === "production" ? "prod" : "dev";
      if (info.backend !== wantBackend) problems.push(`it was built for backend ${info.backend ?? "(none)"}, not ${wantBackend}`);
      if (problems.length) {
        const text = `the bundle in ${jsDir} doesn't match what this ${channel} OTA would certify:\n  ${problems.join("\n  ")}\nBuild it in this checkout (leave out --js), at the binary's native side.`;
        if (channel === "production" || !option("js")) fail(text);
        log(`warning: ${text}`);
      }
      manifest = { format: 1, platform, channel, abi, jsVersion: info.jsVersion, bundleId, files, commit: info.commit, createdAt };
    }
    const text = JSON.stringify(manifest);
    const signature = sign("sha256", Buffer.from(text, "utf8"), { key: privateKey, dsaEncoding: "der" }).toString("base64");
    const hybrid = hybridKeyId && hybridSecret
      ? { alg: HYBRID_ALG, keyId: hybridKeyId, signature: Buffer.from(pq.hybridSign(HYBRID_ALG, hybridSecret, HYBRID_LABEL, Buffer.from(text, "utf8"))).toString("base64") }
      : undefined;
    const pointer = JSON.stringify({ manifest: text, signature, keyId, ...(hybrid ? { hybrid } : {}) } satisfies Pointer);
    checkPointer(pq, pointer, platform, channel, abi);
    const pointerKey = `mobile-ota/${channel}/${platform}/${abi}.json`;
    const pointerFile = path.join(work, "pointer.json");
    fs.writeFileSync(pointerFile, pointer);

    const files = manifest.files as { path: string; sha256: string; size: number }[];
    const out = option("out");
    if (out) {
      fs.mkdirSync(path.join(out, "mobile-ota/files"), { recursive: true });
      for (const f of files) fs.copyFileSync(path.join(jsDir, f.path), path.join(out, "mobile-ota/files", f.sha256));
      fs.mkdirSync(path.dirname(path.join(out, pointerKey)), { recursive: true });
      fs.copyFileSync(pointerFile, path.join(out, pointerKey));
      log(`wrote ${files.length} file(s) and ${pointerKey} under ${out}`);
    } else if (has("dry-run")) {
      log(`dry run: would upload ${files.length} file(s) and ${pointerKey}`);
    } else {
      // Files before the pointer, so a phone never reads a pointer naming a missing file.
      for (const f of files) {
        const head = await fetch(`${RELEASES}/mobile-ota/files/${f.sha256}`, { method: "HEAD" }).catch(() => null);
        if (head?.ok && Number(head.headers.get("content-length")) === f.size) continue;
        const type = f.path.endsWith(".js") ? "text/javascript" : "application/octet-stream";
        r2Put(`mobile-ota/files/${f.sha256}`, path.join(jsDir, f.path), type, IMMUTABLE);
      }
      r2Put(pointerKey, pointerFile, "application/json", POINTER_CACHE);
      // What a phone will read: the CDN's copy may lag by its cache time.
      const served = await fetch(`${RELEASES}/${pointerKey}?at=${Date.now()}`).then((r) => (r.ok ? r.text() : "")).catch(() => "");
      if (served) checkPointer(pq, served, platform, channel, abi);
      log(served === pointer ? "the CDN serves the new pointer" : "uploaded; the CDN may serve the previous pointer for up to a minute");
    }
    console.log(JSON.stringify({ pointer: `${RELEASES}/${pointerKey}`, abi, channel, platform, signedWith: hybrid ? [keyId, hybridKeyId] : [keyId], jsVersion: manifest.jsVersion, bundleId: manifest.bundleId, files: files.length }, null, 2));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
};

// ── Commands ─────────────────────────────────────────────────────────────────────────────────────

if (mode === "abi") {
  console.log(nativeAbi(platformArg()));
} else if (mode === "base") {
  const platform = platformArg();
  const jsDir = option("js") ?? fail("pass --js <built js dir>");
  const backend = option("backend") ?? fail("pass --backend dev|prod|<url>");
  const info = readBundleInfo(jsDir);
  const abi = nativeAbi(platform);
  if (info.abi?.[platform] && info.abi[platform] !== abi) fail(`the baked bundle was built against native ABI ${info.abi[platform]}, not this tree's ${abi}`);
  console.log(JSON.stringify({ abi, jsVersion: info.jsVersion, commit: info.commit, channel: channelOf(backend) }));
} else if (mode === "publish") {
  await publish();
} else if (mode === "keygen") {
  const out = option("out") ?? fail("pass --out <dir>");
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  fs.writeFileSync(path.join(out, "private.pem"), privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  fs.writeFileSync(path.join(out, "public.der.b64"), publicKey.export({ format: "der", type: "spki" }).toString("base64") + "\n");
  log(`wrote ${out}/private.pem (secret) and ${out}/public.der.b64`);
} else if (mode === "keygen-pq") {
  const keyFile = option("key") ?? fail("pass --key <the channel's P-256 private.pem>");
  const out = option("out") ?? fail("pass --out <dir>");
  const classical = createPrivateKey(fs.readFileSync(keyFile));
  const seed = randomBytes(32);
  const pq = await loadPq();
  const pub = pq.hybridPublicKey(HYBRID_ALG, Buffer.concat([p256Raw(classical, "secret"), seed]));
  if (pub.length !== pq.hybridSignatureSizes(HYBRID_ALG).publicKey) fail("unexpected hybrid public key size");
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(out, "mldsa65.seed"), seed.toString("hex") + "\n", { mode: 0o600 });
  fs.writeFileSync(path.join(out, "mldsa65.pub.b64"), Buffer.from(pub.subarray(65)).toString("base64") + "\n");
  log(`wrote ${out}/mldsa65.seed (secret) and ${out}/mldsa65.pub.b64`);
} else {
  fail("usage: ota.ts abi|base|publish|keygen|keygen-pq … (see the top of the file)");
}
