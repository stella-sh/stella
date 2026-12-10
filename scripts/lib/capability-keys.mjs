import { randomBytes } from "node:crypto";

export const CAPABILITY_ISSUER = "stella-cloud-builder";

// P-256 from contracts' own @noble/curves; ML-DSA from the copy contracts vendors (it resolves @noble/* from there too).
const CURVES = new URL("../../packages/contracts/node_modules/@noble/curves/", import.meta.url);
const POST_QUANTUM = new URL("../../packages/contracts/vendor/noble-post-quantum/", import.meta.url);

const base64Url = (bytes) => Buffer.from(bytes).toString("base64url");

/**
 * A p256+mldsa44 signing key in the encodings of packages/contracts/hybrid-jws.ts (plain JS so Node runs it):
 * secret "p256+mldsa44:" base64url(P-256 scalar || ML-DSA-44 seed), public AKP JWK with
 * pub = base64url(uncompressed P-256 point || ML-DSA-44 public key).
 */
export const generateHybridTokenKey = async () => {
  const { p256 } = await import(new URL("nist.js", CURVES).href);
  const { ml_dsa44 } = await import(new URL("ml-dsa.js", POST_QUANTUM).href);
  for (;;) {
    const secret = randomBytes(64);
    let classical;
    try {
      classical = p256.getPublicKey(secret.subarray(0, 32), false);
    } catch {
      continue;
    }
    const pq = ml_dsa44.keygen(secret.subarray(32, 64)).publicKey;
    const pub = new Uint8Array(classical.length + pq.length);
    pub.set(classical, 0);
    pub.set(pq, classical.length);
    return {
      secret: `p256+mldsa44:${base64Url(secret)}`,
      publicJwk: { kty: "AKP", alg: "ES256+ML-DSA-44", pub: base64Url(pub) },
    };
  }
};