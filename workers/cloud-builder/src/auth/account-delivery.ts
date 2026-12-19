import { Effect } from "effect";
import { readJsonObject } from "../http/body.js";

export type Device = "phone" | "desktop";
export type VerifiedIdentity = {
  id: string;
  email: string;
  emailVerified: true;
};
export type DeliveryBinding = {
  erase(identity: Pick<VerifiedIdentity, "id" | "email">): Promise<Response>;
  issue(identity: VerifiedIdentity, platform: Device): Promise<Response>;
};

const SECURITY_HEADERS = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};
export const empty = (status: number) => new Response(null, { status, headers: SECURITY_HEADERS });

/** The handoff carries two inline images (about 0.5 MB together today); 1 MiB leaves room, nothing more. */
export const DELIVERY_MAX_BYTES = 1_048_576;
export const DELIVERY_TIMEOUT_MS = 10_000;
const PASSED_STATUSES = new Set([204, 400, 403, 503]);
const KEYS = ["backendUrl", "edition", "ott", "version"];
const EDITION_KEYS = ["accent", "art", "black", "crest", "ground", "ink", "name"];

const sameKeys = (value: object, keys: readonly string[]) => {
  const own = Object.keys(value).sort();
  return own.length === keys.length && own.every((key, index) => key === keys[index]);
};
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const color = (value: unknown) => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
const image = (value: unknown) =>
  typeof value === "string" && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
const httpsOrigin = (value: unknown) => {
  if (typeof value !== "string" || value.length > 512) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && value === url.origin;
  } catch {
    return false;
  }
};

/** Only a handoff of exactly the expected shape is passed on, rebuilt from its fields. */
const handoff = (value: unknown) => {
  if (!isObject(value) || !sameKeys(value, KEYS)) return null;
  const { version, backendUrl, ott, edition } = value;
  if (version !== 1 || !httpsOrigin(backendUrl)) return null;
  if (typeof ott !== "string" || !/^[A-Za-z0-9_-]{16,256}$/.test(ott)) return null;
  if (!isObject(edition) || !sameKeys(edition, EDITION_KEYS)) return null;
  const { name, crest, art, accent, ground, ink, black } = edition;
  if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 -]{0,47}$/.test(name)) return null;
  if (!image(crest) || !image(art) || ![accent, ground, ink, black].every(color)) return null;
  return { version: 1, backendUrl, ott, edition: { name, crest, art, accent, ground, ink, black } };
};

class Refusal extends Error {
  constructor(readonly kind: string) {
    super(kind);
  }
}

const readCapped = async (response: Response, signal: AbortSignal): Promise<string> => {
  const declared = Number(response.headers.get("content-length"));
  if (declared > DELIVERY_MAX_BYTES) throw new Refusal("oversized");
  if (!response.body) throw new Refusal("no-body");
  const reader = response.body.getReader();
  const abort = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", abort, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw new Refusal("timeout");
      if (done) break;
      size += value.byteLength;
      if (size > DELIVERY_MAX_BYTES) {
        abort();
        throw new Refusal("oversized");
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", abort);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
};

const refusal = (error: unknown) =>
  error instanceof Refusal ? error : new Refusal(error instanceof Error ? error.name : "unknown");

/** Calls the account's service and builds this route's own answer from it: nothing of its headers or other fields. */
export async function relay(issue: () => Promise<Response>, timeoutMs = DELIVERY_TIMEOUT_MS): Promise<Response> {
  const answer = Effect.gen(function* () {
    const upstream = yield* Effect.tryPromise({ try: () => issue(), catch: refusal });
    if (upstream.status !== 200) {
      void upstream.body?.cancel().catch(() => {});
      if (PASSED_STATUSES.has(upstream.status)) return empty(upstream.status);
      return yield* Effect.fail(new Refusal(`status ${upstream.status}`));
    }
    const text = yield* Effect.tryPromise({ try: (signal) => readCapped(upstream, signal), catch: refusal });
    const parsed = yield* Effect.try({ try: () => JSON.parse(text) as unknown, catch: () => new Refusal("invalid-json") });
    const value = handoff(parsed);
    if (!value) return yield* Effect.fail(new Refusal("unexpected-shape"));
    return new Response(JSON.stringify(value), {
      status: 200,
      headers: { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8" },
    });
  }).pipe(
    Effect.timeoutOrElse({ duration: timeoutMs, orElse: () => Effect.fail(new Refusal("timeout")) }),
    Effect.catchCause((cause) => {
      const failure = cause.reasons.find((reason) => reason._tag === "Fail");
      const kind = failure && failure._tag === "Fail" ? refusal(failure.error).kind : "defect";
      console.warn(`[account-delivery] refused upstream answer: ${kind}`);
      return Effect.succeed(empty(503));
    }),
  );
  return Effect.runPromise(answer);
}

export type DeliveryConfig = {
  ACCOUNT_DELIVERY_DIGESTS?: string;
  ACCOUNT_DELIVERY?: DeliveryBinding;
};

async function listed(email: string, enrolled: string): Promise<boolean> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(email),
  );
  const key = Array.from(new Uint8Array(digest), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
  return enrolled.split(/[,\s]+/u).includes(key);
}

/** Keep the local identity until the account's service has confirmed erasure. */
export async function eraseDeliveredAccount(env: Cloudflare.Env, db: D1Database, id: string): Promise<"ready" | "waiting"> {
  const { ACCOUNT_DELIVERY_DIGESTS: enrolled, ACCOUNT_DELIVERY: binding } = env as unknown as DeliveryConfig;
  const row = await db.prepare(`SELECT email, EXISTS (
    SELECT 1 FROM account_deliveries WHERE user_id = user.id
  ) AS delivered FROM user WHERE id = ?`).bind(id).first<{ email: string; delivered: number }>();
  if (!row) return "ready"; // A prior attempt already committed the local deletion batch.
  const email = row.email.trim().toLowerCase();
  if (!row.delivered && (!enrolled?.trim() || !(await listed(email, enrolled)))) return "ready";
  if (!binding || !email) throw new Error("Account erasure unavailable.");
  const status = await Effect.runPromise(
    Effect.tryPromise({
      try: async () => {
        const response = await binding.erase({ id, email });
        void response.body?.cancel().catch(() => {});
        return response.status;
      },
      catch: () => 503,
    }).pipe(
      Effect.timeoutOrElse({ duration: DELIVERY_TIMEOUT_MS, orElse: () => Effect.succeed(503) }),
      Effect.catchCause(() => Effect.succeed(503)),
    ),
  );
  if (status === 202) return "waiting";
  if (status !== 204) throw new Error("Account erasure unavailable.");
  return "ready";
}

// Hands an enrolled account over to its own service. No routing decision rests on
// text a client supplies: only identities from our own active, verified sessions
// may match the server-held digest list (ACCOUNT_DELIVERY_DIGESTS, SHA-256 of the
// trimmed lowercase email). With no list, or no match, the answer is an empty 204
// and nothing is forwarded. No third-party sign-in token is forwarded.
export async function deliver(
  request: Request,
  enrolled: string | undefined,
  resolve: (headers: Headers) => Promise<Response>,
  db: D1Database | undefined,
  binding?: DeliveryBinding,
): Promise<Response> {
  if (!enrolled?.trim()) return empty(204);
  const auth = request.headers.get("authorization");
  if (!auth || !/^Bearer [^\s,]{1,4096}$/i.test(auth)) return empty(401);
  const body = await readJsonObject(request, 128);
  if (!body.ok) return empty(body.status);
  const { platform } = body.value;
  if (platform !== "desktop" && platform !== "phone") return empty(400);
  // The caller's own address, as on every other auth route, so session lookups keep per-client rate limits.
  const forwarded = new Headers({ authorization: auth });
  const ip = request.headers.get("cf-connecting-ip");
  if (ip) forwarded.set("cf-connecting-ip", ip);
  const session = await resolve(forwarded);
  if (!session.ok) return empty(session.status === 401 ? 401 : 503);
  const record = await session.json<{
    user?: {
      id?: string;
      email?: string;
      emailVerified?: boolean;
      isAnonymous?: boolean;
    };
    session?: { userId?: string; expiresAt?: string };
  } | null>();
  const user = record?.user;
  if (
    !user?.id ||
    record?.session?.userId !== user.id ||
    !(Date.parse(record.session.expiresAt ?? "") > Date.now())
  )
    return empty(401);
  if (user.isAnonymous || user.emailVerified !== true || !user.email)
    return empty(204);
  const email = user.email.trim().toLowerCase();
  if (!(await listed(email, enrolled))) return empty(204);
  if (!binding || !db) return empty(503);
  // Record before RPC: even a lost reply can mean the other service created an
  // account. The primary checks deletion in this same write, not via a replica.
  const recorded = await db.prepare(`INSERT INTO account_deliveries (user_id)
    SELECT id FROM user WHERE id = ? AND NOT EXISTS (
      SELECT 1 FROM account_deletions WHERE user_id = user.id AND status = 'deleting'
    ) ON CONFLICT(user_id) DO UPDATE SET user_id = excluded.user_id RETURNING user_id`)
    .bind(user.id).first();
  if (!recorded) return empty(403);
  const identity: VerifiedIdentity = { id: user.id, email, emailVerified: true };
  return relay(() => binding.issue(identity, platform));
}