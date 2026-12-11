import {
  ANONYMOUS_COUNTS_MAX_BODY_BYTES,
  anonymousCountAttempt,
  anonymousCountDetail,
  anonymousCountEngineDetail,
  anonymousCountOnceKey,
  anonymousCountValue,
  parseAnonymousCountsBatch,
  type AnonymousCountItem,
  type AnonymousCountsAck,
  type AnonymousCountsBatch,
} from "@stella/contracts/telemetry/anonymous-counts";
import { createPseudonymizer } from "./pseudonym.js";

export type CountsEnv = Pick<
  Env,
  | "ENVIRONMENT"
  | "TELEMETRY_PSEUDONYM_KEY"
  | "COUNTS"
  | "COUNTS_INSTALL_RATE_LIMITER"
  | "COUNTS_IP_RATE_LIMITER"
  | "COUNTS_DB"
>;

const COUNTS_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const COUNTS_MAX_FUTURE_SKEW_MS = 10 * 60_000;

const headers = {
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
};
const json = (status: number, body: Record<string, unknown>): Response =>
  Response.json(body, { status, headers });

const rateLimited = (): Response => {
  const response = json(429, { error: "rate_limited" });
  response.headers.set("retry-after", "60");
  return response;
};

const readSmallBody = async (request: Request): Promise<string | null> => {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > ANONYMOUS_COUNTS_MAX_BODY_BYTES) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > ANONYMOUS_COUNTS_MAX_BODY_BYTES) {
        await reader.cancel("body_too_large");
        return null;
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(bytes);
};

/** double2 a setup stage's seconds or an update outcome's minutes, double3 an install's try (setup_outcome always has its seconds, so the try is always double3). */
const doublesOf = (item: AnonymousCountItem): number[] => {
  const value = anonymousCountValue(item.event);
  const attempt = anonymousCountAttempt(item.event);
  return [item.occurredAtMs, ...(value === null ? [] : [value]), ...(value !== null && attempt !== null ? [attempt] : [])];
};

const LEDGER_INSERT = `INSERT INTO count_events (
  install, event_id, type, detail, engine, platform, release, occurred_at_ms, received_at_ms,
  value, attempt, once_key, startup_app_release, startup_engine, startup_termination, startup_phase
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`;

/**
 * Writes the counts to the counts ledger (D1), once per install and event ID,
 * and once per install for a count an install sends only once, whatever ID it
 * came under. Resolves with the IDs this call added (not ones already there):
 * only those go on to Analytics Engine, so a resend never writes a row twice.
 * Throws when the ledger can't be written: the app then keeps them and sends
 * them again.
 */
const toLedger = async (
  db: D1Database,
  install: string,
  batch: AnonymousCountsBatch,
  items: AnonymousCountItem[],
  receivedAtMs: number,
): Promise<Set<string>> => {
  if (items.length === 0) return new Set();
  const results = await db.batch(
    items.map((item) => {
      const startup = item.event.type === "setup_outcome" ? item.event.startup : undefined;
      return db
        .prepare(LEDGER_INSERT)
        .bind(
          install,
          item.eventId,
          item.event.type,
          anonymousCountDetail(item.event),
          anonymousCountEngineDetail(item.event),
          batch.platform,
          batch.release,
          item.occurredAtMs,
          receivedAtMs,
          anonymousCountValue(item.event),
          anonymousCountAttempt(item.event),
          anonymousCountOnceKey(item.event),
          startup?.appRelease ?? null,
          startup?.engineVersion ?? null,
          startup?.termination ?? null,
          startup?.phase ?? null,
        );
    }),
  );
  const added = new Set<string>();
  results.forEach((result, index) => {
    if ((result.meta?.changes ?? 0) > 0) added.add(items[index]!.eventId);
  });
  return added;
};

export const handleCounts = async (
  request: Request,
  env: CountsEnv,
): Promise<Response> => {
  if (request.method !== "POST") {
    const response = json(405, { error: "method_not_allowed" });
    response.headers.set("allow", "POST");
    return response;
  }
  const mediaType = request.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  if (mediaType !== "application/json")
    return json(415, { error: "unsupported_media_type" });

  const pseudonymize = await createPseudonymizer(
    env.TELEMETRY_PSEUDONYM_KEY,
    env.ENVIRONMENT,
  );
  const clientIp = request.headers.get("cf-connecting-ip")?.trim() ?? "";
  if (clientIp) {
    const ipKey = await pseudonymize("counts-ip", clientIp);
    if (!(await env.COUNTS_IP_RATE_LIMITER.limit({ key: ipKey })).success)
      return rateLimited();
  }

  const text = await readSmallBody(request);
  if (text === null) return json(413, { error: "body_too_large" });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json(400, { error: "invalid_json" });
  }
  const parsed = parseAnonymousCountsBatch(body);
  if (!parsed) return json(400, { error: "invalid_payload" });
  const batch = parsed.batch;
  if (batch.environment !== env.ENVIRONMENT)
    return json(400, { error: "environment_mismatch" });

  const install = await pseudonymize("anonymous-install", batch.installId);
  if (!(await env.COUNTS_INSTALL_RATE_LIMITER.limit({ key: install })).success)
    return rateLimited();

  const now = Date.now();
  // Too old: never taken. Dated ahead of this clock: taken once that time comes (the app sends it again).
  const rejected = [...parsed.rejected];
  const deferred: string[] = [];
  const fresh: AnonymousCountItem[] = [];
  for (const item of batch.events) {
    if (item.occurredAtMs < now - COUNTS_MAX_AGE_MS) rejected.push(item.eventId);
    else if (item.occurredAtMs > now + COUNTS_MAX_FUTURE_SKEW_MS) deferred.push(item.eventId);
    else fresh.push(item);
  }

  // A worker deployed without its ledger (a release that left the binding out)
  // works as before it: every fresh count goes to Analytics Engine and is taken.
  const ledger = (env as Partial<Pick<CountsEnv, "COUNTS_DB">>).COUNTS_DB;
  let added: Set<string>;
  try {
    added = ledger
      ? await toLedger(ledger, install, batch, fresh, now)
      : new Set(fresh.map((item) => item.eventId));
  } catch (error) {
    console.error({
      event: "telemetry.counts_ledger_failed",
      message: error instanceof Error ? error.message : String(error),
    });
    const response = json(503, { error: "ledger_unavailable" });
    response.headers.set("retry-after", "60");
    return response;
  }

  // Analytics Engine keeps a sample of what it is sent (heavier for several
  // points of one install at once), so it is the quick view, not the count:
  // the ledger is. Only counts the ledger just added are written here.
  for (const item of fresh) {
    if (!added.has(item.eventId)) continue;
    const startup = item.event.type === "setup_outcome" ? item.event.startup : undefined;
    env.COUNTS.writeDataPoint({
      indexes: [install],
      blobs: [
        item.event.type,
        anonymousCountDetail(item.event),
        batch.platform,
        batch.release,
        batch.environment,
        item.eventId,
        anonymousCountEngineDetail(item.event),
        // Metrics uses blob8–11. Older launchers leave these blank.
        ...(startup ? [startup.appRelease, startup.engineVersion, startup.termination, startup.phase] : []),
      ],
      doubles: doublesOf(item),
    });
  }
  if (!ledger) console.error({ event: "telemetry.counts_ledger_missing" });
  console.log({
    event: "telemetry.counts_accepted",
    count: added.size,
    repeated: fresh.length - added.size,
    rejected: rejected.length,
    deferred: deferred.length,
  });
  const ack: AnonymousCountsAck = {
    accepted: added.size,
    stored: fresh.map((item) => item.eventId),
    rejected,
    deferred,
  };
  return json(202, ack);
};
