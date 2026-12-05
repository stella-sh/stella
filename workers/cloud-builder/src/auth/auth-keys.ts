import { WorkerEntrypoint } from "cloudflare:workers";
import type { AuthKeysRpc, PublicJwks } from "../../../shared/auth-keys.js";
import { loadPublicJwks } from "../auth-jwt.js";
import { withInfrastructureDeadline } from "../build-session/shared/keys.js";

const PUBLIC_JWKS_TIMEOUT_MS = 4_000;

const PUBLIC_FIELDS = ["kty", "kid", "alg", "use", "key_ops", "crv", "n", "e", "x", "y", "pub", "staged"] as const;

const publicOnly = (body: unknown): PublicJwks => {
  const raw = body && typeof body === "object" && "keys" in body && Array.isArray(body.keys) ? body.keys : [];
  const keys: PublicJwks["keys"] = [];
  for (const entry of raw as unknown[]) {
    if (!entry || typeof entry !== "object") continue;
    const source = entry as Record<string, unknown>;
    const key: Record<string, unknown> = {};
    for (const field of PUBLIC_FIELDS) if (field in source) key[field] = source[field];
    keys.push(key);
  }
  return { keys };
};

export class AuthKeys extends WorkerEntrypoint<Cloudflare.Env> implements AuthKeysRpc {
  async publicJwks(): Promise<PublicJwks> {
    return publicOnly(
      await withInfrastructureDeadline(loadPublicJwks(this.env), PUBLIC_JWKS_TIMEOUT_MS, "jwks_load_timeout"),
    );
  }
}
