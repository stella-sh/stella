import { createPrivateKey } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { hybridPublicKey, hybridSign, hybridVerify } from "../packages/contracts/pq-hybrid.ts";

/**
 * Signs a launcher release for every launcher at once: SHA256SUMS.hybrid.sig, the base64
 * ed25519+mldsa65 signature under label "stella-launcher-release" over
 * "stella-launcher-update\n<VERSION>\n" + the exact SHA256SUMS bytes (launcher/common/pq/stella_pq.h).
 * The Ed25519 half is the existing Linux launcher update key (PKCS#8 PEM in LAUNCHER_RELEASE_ED25519_KEY),
 * the ML-DSA-65 half the 32-byte seed in LAUNCHER_RELEASE_MLDSA65_SEED (base64).
 */
const { values } = parseArgs({ options: { dir: { type: "string" }, "expect-public": { type: "string" }, live: { type: "string" } } });
const dir = values.dir;
const pem = process.env.LAUNCHER_RELEASE_ED25519_KEY;
const seed = Buffer.from(process.env.LAUNCHER_RELEASE_MLDSA65_SEED?.trim() ?? "", "base64");
if (!dir || !pem || seed.length !== 32) {
  console.error("usage: LAUNCHER_RELEASE_ED25519_KEY=<pem> LAUNCHER_RELEASE_MLDSA65_SEED=<base64> sign-launcher-release.ts --dir <launchers> [--expect-public <base64>] [--live <launcher/stable URL>]");
  process.exit(64);
}
const der = createPrivateKey(pem).export({ format: "der", type: "pkcs8" });
if (createPrivateKey(pem).asymmetricKeyType !== "ed25519") throw new Error("LAUNCHER_RELEASE_ED25519_KEY is not an Ed25519 key.");
const secret = new Uint8Array([...der.subarray(der.length - 32), ...seed]);
const publicKey = hybridPublicKey("ed25519+mldsa65", secret);
const encodedPublic = Buffer.from(publicKey).toString("base64");
if (values["expect-public"] && values["expect-public"].trim() !== encodedPublic) {
  throw new Error(`The release key's public half is ${encodedPublic.slice(0, 24)}…, not the pinned STELLA_LAUNCHER_RELEASE_PUBLIC_KEY.`);
}
if (values.live) {
  const live = values.live.replace(/\/+$/, "");
  const response = await fetch(`${live}/SHA256SUMS.hybrid.sig`, { cache: "no-store" });
  if (response.status === 200) {
    const [liveVersion, liveSums] = await Promise.all(
      ["VERSION", "SHA256SUMS"].map(async (name) => {
        const r = await fetch(`${live}/${name}`, { cache: "no-store" });
        if (!r.ok) throw new Error(`${live}/${name} returned HTTP ${r.status}.`);
        return Buffer.from(await r.arrayBuffer());
      }),
    );
    const liveMessage = Buffer.concat([Buffer.from(`stella-launcher-update\n${liveVersion.toString("utf8").trim()}\n`), liveSums]);
    const liveSignature = Buffer.from((await response.text()).trim(), "base64");
    if (!hybridVerify("ed25519+mldsa65", publicKey, "stella-launcher-release", liveMessage, liveSignature)) {
      throw new Error("The live release's hybrid signature doesn't verify under this key; launchers pinned to the live key would refuse this release.");
    }
  } else if (response.status !== 404 && response.status !== 410) {
    throw new Error(`${live}/SHA256SUMS.hybrid.sig returned HTTP ${response.status}.`);
  }
}
const version = readFileSync(path.join(dir, "VERSION"), "utf8").trim();
// Every launcher reads the published VERSION as a 32-bit build number (1..2147483647, no sign or leading zero).
if (!/^[1-9][0-9]{0,9}$/.test(version) || Number(version) > 2147483647) throw new Error(`VERSION is ${JSON.stringify(version)}`);
const sums = readFileSync(path.join(dir, "SHA256SUMS"));
const message = Buffer.concat([Buffer.from(`stella-launcher-update\n${version}\n`), sums]);
const signature = hybridSign("ed25519+mldsa65", secret, "stella-launcher-release", message);
secret.fill(0);
if (!hybridVerify("ed25519+mldsa65", publicKey, "stella-launcher-release", message, signature)) {
  throw new Error("The hybrid release signature does not verify.");
}
writeFileSync(path.join(dir, "SHA256SUMS.hybrid.sig"), Buffer.from(signature).toString("base64"));
console.log(`Signed launcher release ${version} (ed25519+mldsa65, ${signature.length} bytes)`);