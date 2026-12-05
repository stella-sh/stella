#!/usr/bin/env node
import { CAPABILITY_ISSUER, generateHybridTokenKey } from "./lib/capability-keys.mjs";

const [kind, kid] = process.argv.slice(2);
const usage = () => {
  console.error("usage: generate-capability-keys.mjs capability <kid>   (e.g. builder-pq-1)");
  console.error("       generate-capability-keys.mjs session <kid>      (e.g. session-pq-1)");
  process.exit(2);
};
if ((kind !== "capability" && kind !== "session") || !kid || !/^[a-z0-9-]{3,64}$/.test(kid)) usage();
if (kind === "capability" && !kid.startsWith("builder")) {
  console.error("A capability kid must start with `builder`.");
  process.exit(2);
}

const key = await generateHybridTokenKey();
if (kind === "capability") {
  console.log(`# cloud-builder var CAPABILITY_HYBRID_SIGNING_KID=${kid}`);
  console.log("# cloud-builder secret CAPABILITY_HYBRID_SIGNING_KEY (keep secret):");
  console.log(key.secret);
  console.log('# model-gateway CAPABILITY_JWKS entry (public; add "staged": true while ES256 capabilities are still in flight):');
  console.log(JSON.stringify({ kid, issuer: CAPABILITY_ISSUER, jwk: key.publicJwk }));
} else {
  console.log(`# cloud-builder var SESSION_JWT_HYBRID_KID=${kid}`);
  console.log("# cloud-builder secret SESSION_JWT_HYBRID_KEY (keep secret; cloud-builder serves its public half at /api/auth/jwks):");
  console.log(key.secret);
}
