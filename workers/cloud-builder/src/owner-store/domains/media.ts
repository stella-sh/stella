import type {
  MediaCalls,
  MediaGenerateAccepted,
  MediaGenerateRequest,
  MediaJob,
  MediaJobError,
  MediaJobStatus,
} from "@stella/contracts/backend/media";
import { buildCapabilityDenial, hasCapability, toCapabilityAudience } from "@stella/contracts/capabilities";
import { TARIFF_VERSION, type CostOutcome } from "@stella/contracts/billing-tariffs";
import { isMuseVideoModel, isRetiredVideoModel, MUSE_VIDEO_MODEL, MEDIA_MODELS, mediaModel, primaryOutputFiles, storedMediaModel, storedMediaModelIds, type MediaModel, type MediaModelKind } from "@stella/contracts/media-models";
import { sha256Hex } from "../../hash.js";
import { constantTimeEqual, mintWebhookToken } from "../../media/fal.js";
import { bluemetalOutcome } from "../../media/bluemetal.js";
import { MediaProviderError } from "../../media/provider.js";
import { MuseInputError, museVideoRequest } from "../../media/muse-video.js";
import { mediaProvider, providerKey, type MediaProvider } from "../../media/providers.js";
import {
  declaredTypeOf,
  deliveredArtifact,
  resultNamesArtifact,
  servedTypeOf,
  SNIFF_BYTES,
  type SavedMediaFile,
} from "../../media/artifacts.js";
import { mediaInputTypeError, sniffMediaInputType } from "../../media/input-sniff.js";
import { presignR2Url, r2Signer, type R2Signer } from "../../r2-presign.js";
import { json, literal, number, object, optional, string, type Parser } from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import { armArchive } from "../archive-routes.js";
import { mediaArchiveReader, mediaInFlight as inFlight, readMedia, removeMedia, serialMedia, through, type MediaRecord } from "../media-archive.js";
import type { OwnerContext, OwnerDbReader, OwnerDomain, OwnerViewContext, PurgeResult } from "../registry.js";
import { billingAccess, reserveSpend, settleSpend } from "./billing.js";
import { costEnding, type CostEnding } from "../../billing/cost-ending.js";

export const MEDIA_DOCS_URL = "https://stella.sh/docs/media";
export const MEDIA_POLL_JOB = "media.poll";
export const MEDIA_EXPIRE_JOB = "media.expire";
export const MEDIA_SETTLE_JOB = "media.settle";
const pollJobId = (jobId: string) => `media.poll:${jobId}`;
const expireJobId = (jobId: string) => `media.expire:${jobId}`;
const settleJobId = (jobId: string) => `media.settle:${jobId}`;
const spendId = (jobId: string) => `media:${jobId}`;

const EXPIRE_MS = 30 * 60_000;
const RATE_LIMIT = { count: 100, windowMs: 5 * 60_000 };
// Static tariffs can undershoot what fal bills; hold a margin above the estimate.
const RESERVE_MARGIN = 1.25;
const UNPRICED_RESERVE_USD = 0.5;
// After a cancel or timeout the job may still finish on fal and be billed:
// keep checking for this long before settling at the estimate.
const SETTLE_POLL_MS = 5 * 60_000;
const SETTLE_MAX_CHECKS = 12;
const RESERVATION_MS = 3 * 60 * 60_000;
const MICRO_CENTS_PER_USD = 100_000_000;
const MAX_OBJECT_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_OUTPUT_FILES = 16;
/** R2 multipart parts other than the last must all be this size. */
const MULTIPART_PART_BYTES = 10 * 1024 * 1024;
const SOURCE_URL_SECONDS = 2 * 60 * 60;
const OUTPUT_URL_SECONDS = 7 * 24 * 60 * 60;
const LOOKUP_URL_SECONDS = 60 * 60;
const MAX_REQUEST_BYTES = 24 * 1024 * 1024;
const MAX_WEBHOOK_RESULT_CHARS = 256 * 1024;
const DEFAULT_LIST_LIMIT = 50;
const OUTPUT_STORE_ATTEMPTS = 6;
const OUTPUT_STORE_FAILED = "output_store_failed";
const ARTIFACT_MISSING = "artifact_missing";
const MAX_LIST_LIMIT = 100;
const TERMINAL = new Set(["succeeded", "failed", "canceled"]);

export const MEDIA_MIGRATION = {
  id: "media.1-init",
  statements: [
    `CREATE TABLE media_jobs (
       job_id TEXT PRIMARY KEY,
       client_request_key TEXT UNIQUE,
       capability TEXT NOT NULL,
       provider TEXT NOT NULL,
       provider_request_id TEXT,
       status TEXT NOT NULL,
       request_json TEXT NOT NULL,
       outputs_json TEXT,
       error_json TEXT,
       cost_micro_cents INTEGER,
       billed INTEGER NOT NULL DEFAULT 0,
       conversation_id TEXT,
       turn_id TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE INDEX media_jobs_updated_at ON media_jobs (updated_at)`,
  ],
};

export const MEDIA_CHARGE_MIGRATION = {
  id: "media.2-charge-pending",
  statements: ["ALTER TABLE media_jobs ADD COLUMN charge_pending INTEGER NOT NULL DEFAULT 0"],
};

export const MEDIA_MODEL_MIGRATION = {
  id: "media.3-model",
  statements: [
    "ALTER TABLE media_jobs RENAME COLUMN capability TO model",
    "ALTER TABLE media_jobs DROP COLUMN provider",
    "ALTER TABLE media_jobs DROP COLUMN charge_pending",
  ],
};

export const MEDIA_WEBHOOK_TOKEN_MIGRATION = {
  id: "media.4-webhook-token",
  statements: ["ALTER TABLE media_jobs ADD COLUMN webhook_token TEXT"],
};

export const MEDIA_SETTLEMENT_MIGRATION = {
  id: "media.5-settlement",
  statements: [
    "ALTER TABLE media_jobs ADD COLUMN reserved_micro_cents INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE media_jobs ADD COLUMN settled_at INTEGER",
    "UPDATE media_jobs SET settled_at = updated_at WHERE status IN ('succeeded', 'failed', 'canceled')",
  ],
};

export type JobRow = {
  job_id: string;
  client_request_key: string | null;
  model: string;
  provider_request_id: string | null;
  status: string;
  request_json: string;
  outputs_json: string | null;
  error_json: string | null;
  cost_micro_cents: number | null;
  billed: number;
  webhook_token: string | null;
  reserved_micro_cents: number;
  settled_at: number | null;
  conversation_id: string | null;
  turn_id: string | null;
  created_at: number;
  updated_at: number;
};

type StoredRequest = {
  input: Record<string, unknown>;
  hash: string;
  /** Length of the clips passed in, for models that bill them. */
  inputVideoSeconds?: number;
};


const log = (event: string, fields: Record<string, unknown>) =>
  console.log(JSON.stringify({ event, ...fields }));

const secret = (env: Cloudflare.Env, name: string): string | null => {
  const value = (env as unknown as Record<string, unknown>)[name];
  return typeof value === "string" && value.trim() ? value.trim() : null;
};

const unavailable = (message = "Media generation is not configured yet.") =>
  new RpcError("UNAVAILABLE", message, { retryable: false });

const bucketOf = (ctx: Pick<OwnerContext, "env">): R2Bucket => {
  const bucket = ctx.env.MEDIA;
  if (!bucket) throw unavailable("Media storage is unavailable right now.");
  return bucket;
};

const signerOf = (ctx: Pick<OwnerContext, "env">): R2Signer => {
  const signer = r2Signer(ctx.env, ctx.env.R2_MEDIA_BUCKET);
  if (!signer) throw unavailable("Media storage is unavailable right now.");
  return signer;
};

export const mediaOwnerPrefix = async (ownerId: string): Promise<string> =>
  `media/${await sha256Hex(ownerId)}/`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isDataUri = (value: unknown): value is string =>
  typeof value === "string" && /^data:[^;,\s]+;base64,/i.test(value);

const stableStringify = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(stableStringify).join(",")}]`
    : isRecord(value)
      ? `{${Object.keys(value)
          .sort()
          .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
          .join(",")}}`
      : JSON.stringify(value ?? null);

const parseJson = <T>(text: string | null): T | undefined => {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
};

const getRow = (db: OwnerDbReader, jobId: string): JobRow | null =>
  db.one<JobRow>("SELECT * FROM media_jobs WHERE job_id = ?", jobId);

const publicStatus = (status: string): MediaJobStatus =>
  status === "submitting" ? "queued" : (status as MediaJobStatus);

const toJob = (row: JobRow, output?: unknown): MediaJob => {
  const request = parseJson<StoredRequest>(row.request_json);
  const error = parseJson<MediaJobError>(row.error_json);
  const stored = output ?? parseJson<unknown>(row.outputs_json);
  return {
    jobId: row.job_id,
    model: row.model,
    kind: storedMediaModel(row.model)?.kind ?? "image",
    status: publicStatus(row.status),
    input: request?.input ?? {},
    ...(stored !== undefined ? { output: stored } : {}),
    ...(error ? { error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(TERMINAL.has(row.status) ? { completedAt: row.updated_at } : {}),
  };
};

const accepted = (row: JobRow, reattached: boolean): MediaGenerateAccepted => ({
  jobId: row.job_id,
  model: row.model,
  status: publicStatus(row.status),
  ...(reattached ? { reattached: true } : {}),
  ...(row.status === "succeeded" && row.outputs_json ? { output: parseJson<unknown>(row.outputs_json) } : {}),
});

const concat = (chunks: Uint8Array[], size: number): Uint8Array => {
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const putStream = async (
  bucket: R2Bucket,
  key: string,
  body: ReadableStream<Uint8Array>,
  length: number | null,
  contentType: string,
): Promise<number> => {
  const httpMetadata = { contentType };
  if (length !== null && length > 0) {
    if (length > MAX_OBJECT_BYTES) throw new OutputStoreError("Media output is too large to store.", true);
    const fixed = new FixedLengthStream(length);
    await Promise.all([body.pipeTo(fixed.writable), bucket.put(key, fixed.readable, { httpMetadata })]);
    return length;
  }
  const upload = await bucket.createMultipartUpload(key, { httpMetadata });
  const parts: R2UploadedPart[] = [];
  const reader = body.getReader();
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_OBJECT_BYTES) throw new OutputStoreError("Media output is too large to store.", true);
      pending.push(value);
      pendingBytes += value.byteLength;
      while (pendingBytes >= MULTIPART_PART_BYTES) {
        const joined = concat(pending, pendingBytes);
        parts.push(await upload.uploadPart(parts.length + 1, joined.subarray(0, MULTIPART_PART_BYTES)));
        const rest = joined.subarray(MULTIPART_PART_BYTES);
        pending = rest.byteLength > 0 ? [rest] : [];
        pendingBytes = rest.byteLength;
      }
    }
    if (pendingBytes > 0 || parts.length === 0) {
      parts.push(await upload.uploadPart(parts.length + 1, concat(pending, pendingBytes)));
    }
    await upload.complete(parts);
    return total;
  } catch (error) {
    await upload.abort().catch(() => undefined);
    throw error;
  }
};

const signGet = (signer: R2Signer, key: string, seconds: number, now: number) =>
  presignR2Url(signer, { method: "GET", key, expiresInSeconds: seconds, now });

const dataUriParts = (value: string): { mimeType: string; bytes: Uint8Array } => {
  const comma = value.indexOf(",");
  const mimeType = value.slice(5, value.indexOf(";")) || "application/octet-stream";
  const binary = atob(value.slice(comma + 1).replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return { mimeType, bytes };
};

const stageSources = async (
  ctx: OwnerContext,
  jobPrefix: string,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  let index = 0;
  const stage = async (value: unknown, depth: number): Promise<unknown> => {
    if (isDataUri(value)) {
      const { mimeType, bytes } = dataUriParts(value);
      const typeError = mediaInputTypeError(mimeType, bytes);
      if (typeError) throw new RpcError("BAD_REQUEST", typeError);
      const key = `${jobPrefix}src-${index++}`;
      await bucketOf(ctx).put(key, bytes, { httpMetadata: { contentType: sniffMediaInputType(bytes)! } });
      return await signGet(signerOf(ctx), key, SOURCE_URL_SECONDS, Date.now());
    }
    if (depth > 8) return value;
    if (Array.isArray(value)) return await Promise.all(value.map((entry) => stage(entry, depth + 1)));
    if (!isRecord(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = await stage(entry, depth + 1);
    return out;
  };
  return (await stage(input, 0)) as Record<string, unknown>;
};

const withoutInlineSources = (value: unknown, depth = 0): unknown => {
  if (isDataUri(value)) return "data:";
  if (depth > 8) return value;
  if (Array.isArray(value)) return value.map((entry) => withoutInlineSources(entry, depth + 1));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, withoutInlineSources(entry, depth + 1)]));
};

class OutputStoreError extends Error {
  constructor(
    message: string,
    readonly definitive: boolean,
  ) {
    super(message);
  }
}

type StoredOutputs = { output: unknown; saved: SavedMediaFile[] };

const storeOutputs = async (
  ctx: OwnerContext,
  kind: MediaModelKind,
  jobPrefix: string,
  payload: unknown,
  downloadHeaders: (url: string) => Record<string, string>,
): Promise<StoredOutputs> => {
  let index = 0;
  const now = Date.now();
  const saved: SavedMediaFile[] = [];
  // A model can name one file under several keys (Tripo's `model_mesh` and
  // `model_urls.glb`); each source URL is copied once.
  const copies = new Map<string, Promise<{ url: string; r2Key: string }>>();
  const primaryUrls = new Set(primaryOutputFiles(kind, payload).map((file) => file.url));
  const copyInline = async (key: string, url: string, declaredType: unknown): Promise<Omit<SavedMediaFile, "primary">> => {
    const { mimeType, bytes } = dataUriParts(url);
    if (bytes.byteLength > MAX_OBJECT_BYTES) throw new OutputStoreError("Media output is too large to store.", true);
    await bucketOf(ctx).put(key, bytes, { httpMetadata: { contentType: mimeType } });
    return {
      sourceUrl: "data:",
      sizeBytes: bytes.byteLength,
      servedType: servedTypeOf(mimeType),
      declaredType: declaredTypeOf(declaredType),
      head: bytes.slice(0, SNIFF_BYTES),
    };
  };
  const download = async (key: string, url: string, declaredType: unknown): Promise<Omit<SavedMediaFile, "primary">> => {
    const response = await fetch(url, { headers: downloadHeaders(url), signal: AbortSignal.timeout(10 * 60_000) });
    if (!response.ok || !response.body) {
      const status = response.status;
      throw new OutputStoreError(
        `Media output download failed (${status}).`,
        status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429,
      );
    }
    const declared = Number(response.headers.get("content-length"));
    const servedType = response.headers.get("content-type");
    const contentType =
      servedType?.split(";")[0]?.trim() || (typeof declaredType === "string" ? declaredType : "application/octet-stream");
    let head: Uint8Array = new Uint8Array(0);
    const probe = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (head.byteLength < SNIFF_BYTES) {
          const take = chunk.subarray(0, SNIFF_BYTES - head.byteLength);
          head = concat([head, take], head.byteLength + take.byteLength);
        }
        controller.enqueue(chunk);
      },
    });
    const sizeBytes = await putStream(
      bucketOf(ctx),
      key,
      response.body.pipeThrough(probe),
      Number.isSafeInteger(declared) && declared > 0 ? declared : null,
      contentType,
    );
    return { sourceUrl: url, sizeBytes, servedType: servedTypeOf(servedType), declaredType: declaredTypeOf(declaredType), head };
  };
  const copy = async (url: string, declaredType: unknown): Promise<{ url: string; r2Key: string }> => {
    const key = `${jobPrefix}${index++}`;
    const file = isDataUri(url) ? await copyInline(key, url, declaredType) : await download(key, url, declaredType);
    saved.push({ ...file, primary: primaryUrls.has(url) });
    return { url: await signGet(signerOf(ctx), key, OUTPUT_URL_SECONDS, now), r2Key: key };
  };
  const copyable = (url: unknown): url is string =>
    typeof url === "string" && (/^https?:\/\//i.test(url) || isDataUri(url));
  for (const file of primaryOutputFiles(kind, payload)) {
    if (copyable(file.url) && !copies.has(file.url) && copies.size < MAX_OUTPUT_FILES) {
      const copied = copy(file.url, file.content_type);
      copied.catch(() => undefined);
      copies.set(file.url, copied);
    }
  }
  const visit = async (value: unknown, depth: number): Promise<unknown> => {
    if (depth > 8) return value;
    if (Array.isArray(value)) return await Promise.all(value.map((entry) => visit(entry, depth + 1)));
    if (!isRecord(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = await visit(entry, depth + 1);
    const url = value.url;
    if (copyable(url) && (copies.has(url) || copies.size < MAX_OUTPUT_FILES)) {
      if (!copies.has(url)) copies.set(url, copy(url, value.content_type));
      Object.assign(out, await copies.get(url)!);
    }
    return out;
  };
  return { output: await visit(payload, 0), saved };
};

const resignOutputs = async (ctx: OwnerContext, output: unknown): Promise<unknown> => {
  const signer = signerOf(ctx);
  const now = Date.now();
  const visit = async (value: unknown, depth: number): Promise<unknown> => {
    if (depth > 8) return value;
    if (Array.isArray(value)) return await Promise.all(value.map((entry) => visit(entry, depth + 1)));
    if (!isRecord(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = await visit(entry, depth + 1);
    if (typeof value.r2Key === "string") out.url = await signGet(signer, value.r2Key, LOOKUP_URL_SECONDS, now);
    return out;
  };
  return await visit(output, 0);
};

const clearJobs = (ctx: OwnerContext, jobId: string): void => {
  ctx.jobs.cancel(pollJobId(jobId));
  ctx.jobs.cancel(expireJobId(jobId));
};

const failJob = (ctx: OwnerContext, jobId: string, error: MediaJobError): boolean => {
  const current = getRow(ctx.db, jobId);
  if (!current || TERMINAL.has(current.status)) return false;
  ctx.db.run(
    `UPDATE media_jobs SET status = 'failed', error_json = ?, updated_at = ?
     WHERE job_id = ? AND status NOT IN ('succeeded', 'failed', 'canceled')`,
    JSON.stringify(error),
    Date.now(),
    jobId,
  );
  clearJobs(ctx, jobId);
  return true;
};

const deleteJobObjects = async (ctx: OwnerContext, jobId: string): Promise<void> => {
  const bucket = bucketOf(ctx);
  const listed = await bucket.list({ prefix: `${await mediaOwnerPrefix(ctx.ownerId)}${jobId}/`, limit: 1_000 });
  if (listed.objects.length > 0) await bucket.delete(listed.objects.map((object) => object.key));
};

const errorOf = (error: unknown, fallback: string): MediaJobError => ({
  message: error instanceof Error && error.message ? error.message : fallback,
  ...(error instanceof MediaProviderError && error.code ? { code: error.code } : {}),
});

const microCents = (usd: number): number => Math.max(0, Math.round(usd * MICRO_CENTS_PER_USD));

const jobCost = (row: JobRow, payload: unknown): number | null => {
  const model = storedMediaModel(row.model);
  const request = parseJson<StoredRequest>(row.request_json);
  const usd = model ? model.price(request?.input ?? {}, payload, request?.inputVideoSeconds) : null;
  return usd === null ? null : microCents(usd);
};

const estimatedCost = (row: JobRow): number =>
  jobCost(row, undefined) ?? Math.round(row.reserved_micro_cents / RESERVE_MARGIN);

const outputStoreFailed = (row: Pick<JobRow, "error_json">): boolean =>
  parseJson<MediaJobError>(row.error_json)?.code === OUTPUT_STORE_FAILED;

const lateOutcome = (row: JobRow): CostOutcome =>
  row.status === "canceled"
    ? "cancelled"
    : parseJson<MediaJobError>(row.error_json)?.code === "timeout"
      ? "expired"
      : "failed";

const mediaEnding = (row: Pick<JobRow, "error_json">, outcome: CostOutcome, reachedProvider: boolean): CostEnding => {
  if (outcome === "succeeded") return { endedBy: "provider", reason: "completed" };
  if (outcome === "cancelled") return { endedBy: "user", reason: "cancelled" };
  const code = parseJson<MediaJobError>(row.error_json)?.code?.toLowerCase() ?? "";
  if (outcome === "expired" || code === "timeout") return { endedBy: "stella", reason: "timeout" };
  if (code === OUTPUT_STORE_FAILED || code === ARTIFACT_MISSING || code === "submission_lost") {
    return { endedBy: "stella", reason: code };
  }
  if (/content_policy|moderation|nsfw|safety/.test(code)) return { endedBy: "provider", reason: "moderation_refused" };
  if (code) return { endedBy: "provider", reason: code.replace(/[^a-z0-9_]/g, "_").slice(0, 48) };
  return reachedProvider ? { endedBy: "provider", reason: "provider_error" } : { endedBy: "stella", reason: "not_submitted" };
};

const settleJob = (
  ctx: OwnerContext,
  jobId: string,
  input: {
    chargeMicroCents: number;
    outcome: CostOutcome;
    reachedProvider: boolean;
    providerCostMicroCents?: number;
  },
): void => {
  const row = getRow(ctx.db, jobId);
  if (!row || row.settled_at !== null) return;
  const charge = Math.max(0, Math.round(input.chargeMicroCents));
  const providerCost = Math.max(0, Math.round(input.providerCostMicroCents ?? charge));
  const now = Date.now();
  settleSpend(
    { ...ctx, now },
    {
      receiptId: spendId(jobId),
      chargeMicroCents: charge,
      reservationId: spendId(jobId),
      release: true,
      cost: {
        id: spendId(jobId),
        category: "media",
        provider: mediaProvider(row.model).id,
        sku: row.model,
        quantity: { jobs: 1 },
        providerCostMicroCents: input.reachedProvider ? providerCost : 0,
        basis: "estimated",
        outcome: input.outcome,
        ...costEnding(mediaEnding(row, input.outcome, input.reachedProvider)),
        attempt: 1,
        requestId: row.provider_request_id ?? jobId,
        tariffVersion: TARIFF_VERSION,
      },
    },
  );
  ctx.db.run(
    "UPDATE media_jobs SET settled_at = ?, cost_micro_cents = ?, billed = ? WHERE job_id = ?",
    now,
    charge,
    charge > 0 ? 1 : 0,
    jobId,
  );
  ctx.jobs.cancel(settleJobId(jobId));
  armArchive(ctx);
  log("media_job_settled", { jobId, model: row.model, outcome: input.outcome, chargedMicroCents: charge });
};

const settleLater = (ctx: OwnerContext, jobId: string, delayMs = 30_000): void => {
  ctx.jobs.schedule(MEDIA_SETTLE_JOB, Date.now() + delayMs, { jobId, check: 0 }, { id: settleJobId(jobId) });
};

const kindOf = (row: Pick<JobRow, "model">): MediaModelKind => storedMediaModel(row.model)?.kind ?? "image";

const KIND_NOUN: Record<MediaModelKind, string> = {
  image: "an image",
  video: "a video",
  music: "any audio",
  speech: "any audio",
  transcription: "a transcript",
  "3d": "a 3D model",
};

const completeJob = async (ctx: OwnerContext, row: JobRow, payload: unknown): Promise<unknown> => {
  const before = getRow(ctx.db, row.job_id);
  if (!before) return undefined;
  const kind = kindOf(before);
  const cost = jobCost(before, payload);
  if (cost === null) log("media_job_unpriced", { jobId: row.job_id, model: row.model });
  if (TERMINAL.has(before.status)) {
    settleJob(ctx, row.job_id, lateSettlement(before, cost ?? 0, resultNamesArtifact(kind, payload)));
    return undefined;
  }
  const prefix = `${await mediaOwnerPrefix(ctx.ownerId)}${row.job_id}/`;
  let stored: StoredOutputs;
  try {
    if (!isRecord(payload)) throw new OutputStoreError("The provider's result could not be read.", false);
    const provider = mediaProvider(before.model);
    const apiKey = providerKey(ctx.env, provider);
    stored = await storeOutputs(ctx, kind, prefix, payload, (url) => (apiKey && provider.downloadHeaders?.(apiKey, url)) || {});
  } catch (error) {
    await recordStoreFailure(ctx, row.job_id, error, cost ?? estimatedCost(before), resultNamesArtifact(kind, payload));
    return undefined;
  }
  const delivered = deliveredArtifact(kind, stored.saved, payload);
  const current = getRow(ctx.db, row.job_id);
  if (!current) {
    await deleteJobObjects(ctx, row.job_id).catch(() => undefined);
    return undefined;
  }
  if (TERMINAL.has(current.status)) {
    settleJob(ctx, row.job_id, lateSettlement(current, cost ?? 0, delivered));
    await deleteJobObjects(ctx, row.job_id).catch((error) =>
      log("media_output_cleanup_failed", { jobId: row.job_id, message: String(error) }),
    );
    return undefined;
  }
  if (!delivered) {
    failJob(ctx, row.job_id, {
      code: ARTIFACT_MISSING,
      message: `${storedMediaModel(current.model)?.name ?? current.model} finished without producing ${KIND_NOUN[kind]}.`,
      details: { savedFiles: stored.saved.length },
    });
    settleJob(ctx, row.job_id, {
      chargeMicroCents: 0,
      outcome: "failed",
      reachedProvider: true,
      providerCostMicroCents: cost ?? estimatedCost(current),
    });
    log("media_job_artifact_missing", { jobId: row.job_id, model: row.model, kind, savedFiles: stored.saved.length });
    await deleteJobObjects(ctx, row.job_id).catch((error) =>
      log("media_output_cleanup_failed", { jobId: row.job_id, message: String(error) }),
    );
    return undefined;
  }
  ctx.db.run(
    `UPDATE media_jobs SET status = 'succeeded', outputs_json = ?, error_json = NULL, updated_at = ? WHERE job_id = ?`,
    JSON.stringify(stored.output),
    Date.now(),
    row.job_id,
  );
  clearJobs(ctx, row.job_id);
  settleJob(ctx, row.job_id, { chargeMicroCents: cost ?? 0, outcome: "succeeded", reachedProvider: true });
  log("media_job_succeeded", { jobId: row.job_id, model: row.model, costMicroCents: cost });
  return stored.output;
};

const lateSettlement = (
  row: JobRow,
  providerCost: number,
  delivered: boolean,
): { chargeMicroCents: number; outcome: CostOutcome; reachedProvider: true; providerCostMicroCents: number } => ({
  chargeMicroCents: outputStoreFailed(row) || !delivered ? 0 : providerCost,
  outcome: lateOutcome(row),
  reachedProvider: true,
  providerCostMicroCents: providerCost,
});

const recordStoreFailure = async (
  ctx: OwnerContext,
  jobId: string,
  error: unknown,
  providerCost: number,
  namesArtifact: boolean,
): Promise<void> => {
  const current = getRow(ctx.db, jobId);
  if (!current) return;
  const prior = parseJson<MediaJobError>(current.error_json);
  const priorAttempts = prior?.code === OUTPUT_STORE_FAILED ? Number(prior.details?.attempts) || 0 : 0;
  const attempts = priorAttempts + 1;
  const cause = error instanceof Error && error.message ? error.message : String(error);
  const failure: MediaJobError = {
    code: OUTPUT_STORE_FAILED,
    message: "Stella could not save the generated output.",
    details: { attempts, cause },
  };
  log("media_output_store_failed", { jobId, attempts, message: cause });
  if (TERMINAL.has(current.status)) {
    settleJob(ctx, jobId, lateSettlement(current, providerCost, namesArtifact));
    await deleteJobObjects(ctx, jobId).catch(() => undefined);
    return;
  }
  const definitive = error instanceof OutputStoreError && error.definitive;
  if (definitive || attempts >= OUTPUT_STORE_ATTEMPTS) {
    failJob(ctx, jobId, failure);
    settleJob(ctx, jobId, {
      chargeMicroCents: 0,
      outcome: "failed",
      reachedProvider: true,
      providerCostMicroCents: providerCost,
    });
    await deleteJobObjects(ctx, jobId).catch((cleanup) =>
      log("media_output_cleanup_failed", { jobId, message: String(cleanup) }),
    );
    return;
  }
  ctx.db.run("UPDATE media_jobs SET error_json = ?, updated_at = ? WHERE job_id = ?", JSON.stringify(failure), Date.now(), jobId);
  throw error;
};

const admit = (ctx: OwnerContext, model: MediaModel, input: Record<string, unknown>, inputVideoSeconds: number, jobId: string): number => {
  const access = billingAccess(ctx);
  if (model.plan) {
    const audience = toCapabilityAudience(access.audience) ?? "free";
    if (!hasCapability(audience, model.plan)) {
      throw new RpcError("FORBIDDEN", buildCapabilityDenial(model.plan, audience).message, {
        reason: "capability_required",
      });
    }
  }
  enforceOwnerRateLimit(ctx.db, ctx.now, "media.generate", RATE_LIMIT, "Too many media requests. Try again in a few minutes.");
  const needed = microCents((model.price(input, undefined, inputVideoSeconds) ?? UNPRICED_RESERVE_USD) * RESERVE_MARGIN);
  const hold = reserveSpend(ctx, {
    id: spendId(jobId),
    microCents: needed,
    expiresAt: Date.now() + RESERVATION_MS,
    category: "media",
  });
  if (!hold.reserved) {
    const message = !hold.allowed
      ? hold.message || "Your Stella usage limit is reached."
      : access.reservedMicroCents > 0
        ? "This needs more of your budget than is free right now. Running work is holding some of it; try again when it finishes, or add credit."
        : "This needs more of your budget than is free right now. Add credit or upgrade to keep going, or wait until it resets.";
    throw new RpcError("RATE_LIMITED", message, {
      retryAfterMs: hold.retryAfterMs,
      reason: "usage_limit",
    });
  }
  return hold.reservedMicroCents;
};

const museInput = async (request: MediaGenerateRequest) => {
  try {
    return await museVideoRequest(request.model, request.input);
  } catch (error) {
    throw error instanceof MuseInputError ? new RpcError("BAD_REQUEST", error.message) : error;
  }
};

const startJob = async (
  ctx: OwnerContext,
  request: MediaGenerateRequest,
  origin: { conversationId?: string; turnId?: string } = {},
): Promise<MediaGenerateAccepted> => {
  const model = mediaModel(isRetiredVideoModel(request.model) ? MUSE_VIDEO_MODEL : request.model);
  if (!model) {
    throw new RpcError(
      "BAD_REQUEST",
      `Unknown model ${request.model}. The models are: ${MEDIA_MODELS.map((entry) => entry.id).join(", ")}.`,
    );
  }
  const { input, inputVideoSeconds } = isMuseVideoModel(model.id)
    ? await museInput(request)
    : { input: request.input, inputVideoSeconds: 0 };
  const clientRequestKey = request.clientRequestKey?.trim() || null;
  const hash = request.requestHash?.trim() || (await sha256Hex(stableStringify({ model: request.model, input: request.input })));
  if (clientRequestKey) {
    const local = () => ctx.db.one<JobRow>("SELECT * FROM media_jobs WHERE client_request_key = ?", clientRequestKey);
    let existing = local();
    if (!existing && through(ctx) !== undefined) {
      const [archived] = await readMedia(ctx, { clientRequestKey });
      existing = local() ?? archived ?? null;
    }
    if (existing) {
      if (parseJson<StoredRequest>(existing.request_json)?.hash !== hash) {
        throw new RpcError("CONFLICT", "This idempotency key was already used with a different media request.");
      }
      return accepted(existing, true);
    }
  }
  const provider = mediaProvider(model.id);
  const apiKey = providerKey(ctx.env, provider);
  const baseUrl = ctx.env.CLOUD_BUILDER_PUBLIC_URL;
  if (!apiKey || !baseUrl) throw unavailable();
  const jobId = crypto.randomUUID();
  const reserved = admit(ctx, model, input, inputVideoSeconds, jobId);
  const webhookToken = mintWebhookToken();
  const now = Date.now();
  const summary = (stored: unknown): string =>
    JSON.stringify({ input: stored, hash, ...(inputVideoSeconds > 0 ? { inputVideoSeconds } : {}) } as StoredRequest);
  ctx.db.run(
    `INSERT INTO media_jobs (job_id, client_request_key, model, status, request_json, billed,
       webhook_token, reserved_micro_cents, conversation_id, turn_id, created_at, updated_at)
     VALUES (?, ?, ?, 'submitting', ?, 0, ?, ?, ?, ?, ?, ?)`,
    jobId,
    clientRequestKey,
    model.id,
    summary(withoutInlineSources(input)),
    webhookToken,
    reserved,
    origin.conversationId ?? null,
    origin.turnId ?? null,
    now,
    now,
  );
  ctx.jobs.schedule(MEDIA_POLL_JOB, now + provider.firstPollMs, { jobId, attempt: 0 }, { id: pollJobId(jobId) });
  ctx.jobs.schedule(MEDIA_EXPIRE_JOB, now + EXPIRE_MS, { jobId }, { id: expireJobId(jobId) });
  log("media_job_started", { jobId, model: model.id });

  inFlight.add(jobId);
  try {
    const prefix = `${await mediaOwnerPrefix(ctx.ownerId)}${jobId}/`;
    let staged: Record<string, unknown>;
    try {
      staged = await stageSources(ctx, prefix, input);
    } catch (error) {
      failJob(ctx, jobId, errorOf(error, "Media sources could not be stored."));
      settleJob(ctx, jobId, { chargeMicroCents: 0, outcome: "failed", reachedProvider: false });
      throw error instanceof RpcError ? error : unavailable("Media sources could not be stored. Try again.");
    }
    ctx.db.run("UPDATE media_jobs SET request_json = ? WHERE job_id = ?", summary(staged), jobId);
    if (getRow(ctx.db, jobId)?.status === "canceled") {
      settleJob(ctx, jobId, { chargeMicroCents: 0, outcome: "cancelled", reachedProvider: false });
      throw new RpcError("CONFLICT", "This media request was canceled.");
    }
    try {
      const submitted = await provider.submit({
        apiKey,
        jobId,
        endpointId: model.id,
        input: staged,
        webhook: { baseUrl, ownerId: ctx.ownerId, jobId, token: webhookToken },
        env: ctx.env,
      });
      ctx.db.run(
        `UPDATE media_jobs SET provider_request_id = ?,
           status = CASE WHEN status = 'submitting' THEN ? ELSE status END, updated_at = ?
         WHERE job_id = ?`,
        submitted.requestId,
        submitted.status === "IN_PROGRESS" ? "running" : "queued",
        Date.now(),
        jobId,
      );
      if (getRow(ctx.db, jobId)?.status === "canceled") {
        await provider.cancel(apiKey, model.id, submitted.requestId).catch(() => undefined);
      }
    } catch (error) {
      if (provider.waitsWhenBusy && isBusy(error)) {
        waitTurn(ctx, jobId);
        return accepted(getRow(ctx.db, jobId)!, false);
      }
      if (error instanceof MediaProviderError && error.definitive) {
        failJob(ctx, jobId, errorOf(error, "Media generation failed upstream."));
        settleJob(ctx, jobId, { chargeMicroCents: 0, outcome: "failed", reachedProvider: false });
        if (error.code === "busy") {
          throw new RpcError("RATE_LIMITED", error.message, { retryAfterMs: 10_000, reason: "provider_busy" });
        }
        if (isMuseVideoModel(model.id)) {
          if (error.code === "unavailable") throw unavailable(error.message);
          throw new RpcError("BAD_REQUEST", error.message);
        }
        throw new RpcError("BAD_REQUEST", `${model.id} refused the request: ${error.message} (see ${model.docsUrl})`);
      }
      ctx.db.run(
        "UPDATE media_jobs SET status = 'running', updated_at = ? WHERE job_id = ? AND status = 'submitting'",
        Date.now(),
        jobId,
      );
      log("media_submit_ambiguous", { jobId, message: error instanceof Error ? error.message : String(error) });
    }
    return accepted(getRow(ctx.db, jobId)!, false);
  } finally {
    inFlight.delete(jobId);
  }
};

const isBusy = (error: unknown): boolean => error instanceof MediaProviderError && error.definitive && error.code === "busy";

/** Queued with no provider id: the provider had no room, so the poll sends it again until there is. */
const waitTurn = (ctx: OwnerContext, jobId: string): void => {
  ctx.db.run("UPDATE media_jobs SET status = 'queued', updated_at = ? WHERE job_id = ? AND status = 'submitting'", Date.now(), jobId);
  log("media_submit_waiting", { jobId });
};

const findRow = (ctx: OwnerContext, args: { jobId?: string; clientRequestKey?: string }): JobRow | null =>
  args.jobId
    ? getRow(ctx.db, args.jobId)
    : args.clientRequestKey
      ? ctx.db.one<JobRow>("SELECT * FROM media_jobs WHERE client_request_key = ?", args.clientRequestKey)
      : null;

const findAnywhere = async (ctx: OwnerContext, args: { jobId?: string; clientRequestKey?: string }): Promise<JobRow | null> => {
  const local = findRow(ctx, args);
  if (local || through(ctx) === undefined) return local;
  const [row] = await readMedia(ctx, args);
  return findRow(ctx, args) ?? row ?? null;
};

const cancelOnProvider = async (ctx: OwnerContext, row: Pick<JobRow, "job_id" | "model" | "provider_request_id">) => {
  const provider = mediaProvider(row.model);
  const apiKey = providerKey(ctx.env, provider);
  if (!row.provider_request_id || !apiKey) return;
  await provider.cancel(apiKey, row.model, row.provider_request_id).catch((error) =>
    log("media_cancel_failed", { jobId: row.job_id, message: String(error) }),
  );
};

const cancelJob = async (
  ctx: OwnerContext,
  args: { jobId?: string; clientRequestKey?: string },
): Promise<MediaCalls["media.cancel"]["result"]> => {
  const row = findRow(ctx, args) ?? await findAnywhere(ctx, args);
  if (!row) return { state: "not_found" };
  if (TERMINAL.has(row.status) || row.settled_at !== null) return { state: "terminal", jobId: row.job_id };
  ctx.db.run("UPDATE media_jobs SET status = 'canceled', updated_at = ? WHERE job_id = ?", Date.now(), row.job_id);
  clearJobs(ctx, row.job_id);
  settleLater(ctx, row.job_id);
  await cancelOnProvider(ctx, row);
  return { state: "canceled", jobId: row.job_id };
};

const pollPayload = object({
  jobId: string({ max: 100 }),
  attempt: optional(number({ int: true, min: 0 })),
  result: optional(json({ maxBytes: MAX_WEBHOOK_RESULT_CHARS })),
});

const recoverSubmit = async (ctx: OwnerContext, provider: MediaProvider, row: JobRow): Promise<void> => {
  const apiKey = providerKey(ctx.env, provider);
  const baseUrl = ctx.env.CLOUD_BUILDER_PUBLIC_URL;
  const input = parseJson<StoredRequest>(row.request_json)?.input;
  if (!apiKey || !baseUrl || !input || !row.webhook_token) return;
  try {
    const submitted = await provider.submit({
      apiKey,
      jobId: row.job_id,
      endpointId: row.model,
      input,
      webhook: { baseUrl, ownerId: ctx.ownerId, jobId: row.job_id, token: row.webhook_token },
      env: ctx.env,
    });
    ctx.db.run(
      `UPDATE media_jobs SET provider_request_id = ?,
         status = CASE WHEN status = 'submitting' THEN 'running' ELSE status END, updated_at = ?
       WHERE job_id = ? AND provider_request_id IS NULL`,
      submitted.requestId,
      Date.now(),
      row.job_id,
    );
    log("media_submit_recovered", { jobId: row.job_id, model: row.model });
  } catch (error) {
    if (provider.waitsWhenBusy && isBusy(error)) return;
    if (error instanceof MediaProviderError && error.definitive) {
      if (failJob(ctx, row.job_id, errorOf(error, "Media generation failed upstream."))) {
        settleJob(ctx, row.job_id, { chargeMicroCents: 0, outcome: "failed", reachedProvider: false });
      }
      return;
    }
    log("media_submit_recover_failed", { jobId: row.job_id, message: error instanceof Error ? error.message : String(error) });
  }
};

const runPoll = async (ctx: OwnerContext, raw: unknown): Promise<void> => {
  const payload = pollPayload(raw);
  const row = getRow(ctx.db, payload.jobId);
  if (!row || TERMINAL.has(row.status)) return;
  if (payload.result !== undefined) {
    await completeJob(ctx, row, payload.result);
    return;
  }
  const attempt = payload.attempt ?? 0;
  const provider = mediaProvider(row.model);
  const later = () =>
    ctx.jobs.schedule(
      MEDIA_POLL_JOB,
      Date.now() + Math.min(provider.maxPollMs, provider.firstPollMs * 2 ** (attempt + 1)),
      { jobId: row.job_id, attempt: attempt + 1 },
      { id: pollJobId(row.job_id) },
    );
  if (!row.provider_request_id) {
    if (inFlight.has(row.job_id)) {
      later();
    } else if (
      row.status === "queued" ? provider.waitsWhenBusy : (row.status === "running" || row.status === "submitting") && provider.idempotentSubmit
    ) {
      await recoverSubmit(ctx, provider, row);
      later();
    } else if (row.status === "submitting") {
      failJob(ctx, row.job_id, {
        code: "submission_lost",
        message: "Stella lost this request while submitting it and did not resubmit it.",
      });
      settleLater(ctx, row.job_id);
    }
    return;
  }
  const apiKey = providerKey(ctx.env, provider);
  if (!apiKey) return;
  const outcome = await provider.poll(apiKey, row.model, row.provider_request_id);
  const current = getRow(ctx.db, row.job_id);
  if (!current || TERMINAL.has(current.status)) {
    if (current && outcome.state === "succeeded") await completeJob(ctx, current, outcome.payload);
    return;
  }
  if (outcome.state === "succeeded") {
    await completeJob(ctx, current, outcome.payload);
  } else if (outcome.state === "failed") {
    if (failJob(ctx, row.job_id, { message: outcome.message, ...(outcome.code ? { code: outcome.code } : {}) })) {
      settleJob(ctx, row.job_id, { chargeMicroCents: 0, outcome: "failed", reachedProvider: true });
    }
  } else {
    if (outcome.running && current.status === "queued") {
      ctx.db.run(
        "UPDATE media_jobs SET status = 'running', updated_at = ? WHERE job_id = ? AND status = 'queued'",
        Date.now(),
        row.job_id,
      );
    }
    later();
  }
};

const runExpire = async (ctx: OwnerContext, raw: unknown): Promise<void> => {
  const { jobId } = object({ jobId: string({ max: 100 }) })(raw);
  const row = getRow(ctx.db, jobId);
  if (!row || TERMINAL.has(row.status)) return;
  if (outputStoreFailed(row)) {
    failJob(ctx, jobId, parseJson<MediaJobError>(row.error_json)!);
    settleJob(ctx, jobId, {
      chargeMicroCents: 0,
      outcome: "failed",
      reachedProvider: true,
      providerCostMicroCents: estimatedCost(row),
    });
    await deleteJobObjects(ctx, jobId).catch(() => undefined);
    return;
  }
  failJob(
    ctx,
    jobId,
    !row.provider_request_id && row.status === "queued"
      ? { code: "busy", message: "Too many videos were being made, so this one never got its turn. Nothing was charged. Try again in a few minutes." }
      : { code: "timeout", message: "Media generation took too long." },
  );
  settleLater(ctx, jobId);
  await cancelOnProvider(ctx, row);
};

const settlePayload = object({
  jobId: string({ max: 100 }),
  check: optional(number({ int: true, min: 0 })),
  result: optional(json({ maxBytes: MAX_WEBHOOK_RESULT_CHARS })),
  failed: optional(literal(true)),
});

const runSettle = async (ctx: OwnerContext, raw: unknown): Promise<void> => {
  const payload = settlePayload(raw);
  const row = getRow(ctx.db, payload.jobId);
  if (!row || row.settled_at !== null) return;
  const outcome = lateOutcome(row);
  if (outputStoreFailed(row)) {
    settleJob(ctx, row.job_id, lateSettlement(row, estimatedCost(row), false));
    return;
  }
  if (payload.result !== undefined) {
    settleJob(
      ctx,
      row.job_id,
      lateSettlement(row, jobCost(row, payload.result) ?? estimatedCost(row), resultNamesArtifact(kindOf(row), payload.result)),
    );
    return;
  }
  if (payload.failed) {
    settleJob(ctx, row.job_id, { chargeMicroCents: 0, outcome, reachedProvider: true });
    return;
  }
  const check = payload.check ?? 0;
  const later = () =>
    ctx.jobs.schedule(MEDIA_SETTLE_JOB, Date.now() + SETTLE_POLL_MS, { jobId: row.job_id, check: check + 1 }, {
      id: settleJobId(row.job_id),
    });
  if (!row.provider_request_id) {
    if (inFlight.has(row.job_id) || check < 1) {
      later();
      return;
    }
    settleJob(ctx, row.job_id, { chargeMicroCents: 0, outcome, reachedProvider: false });
    return;
  }
  const provider = mediaProvider(row.model);
  const apiKey = providerKey(ctx.env, provider);
  const polled = apiKey ? await provider.poll(apiKey, row.model, row.provider_request_id).catch(() => null) : null;
  if (polled?.state === "succeeded") {
    settleJob(
      ctx,
      row.job_id,
      lateSettlement(row, jobCost(row, polled.payload) ?? estimatedCost(row), resultNamesArtifact(kindOf(row), polled.payload)),
    );
  } else if (polled?.state === "failed") {
    settleJob(ctx, row.job_id, { chargeMicroCents: 0, outcome, reachedProvider: true });
  } else if (check + 1 >= SETTLE_MAX_CHECKS) {
    settleJob(ctx, row.job_id, {
      chargeMicroCents: 0,
      outcome,
      reachedProvider: true,
      providerCostMicroCents: estimatedCost(row),
    });
  } else {
    if (polled && !polled.running) await cancelOnProvider(ctx, row);
    later();
  }
};

const generateArgs: Parser<MediaGenerateRequest> = (value, path = "") => {
  const parsed = object({
    model: string({ min: 1, max: 200 }),
    input: json({ maxBytes: MAX_REQUEST_BYTES }),
    clientRequestKey: optional(string({ min: 1, max: 200 })),
    requestHash: optional(string({ max: 128 })),
  })(value, path);
  if (!isRecord(parsed.input)) {
    throw new RpcError("BAD_REQUEST", `${path ? `${path}.` : ""}input must be an object: the model's own input.`);
  }
  return parsed as MediaGenerateRequest;
};

const lookupArgs = object({
  jobId: optional(string({ max: 100 })),
  clientRequestKey: optional(string({ max: 200 })),
});

const webhookArgs = object({
  jobId: string({ max: 100 }),
  token: string({ max: 100 }),
  body: json({ maxBytes: 4 * 1024 * 1024 }),
});

const falWebhook = (ctx: OwnerContext, raw: unknown): { received: true; discarded?: string } => {
  const { jobId, token, body } = webhookArgs(raw);
  const row = getRow(ctx.db, jobId);
  if (!row) return { received: true, discarded: "not_found" };
  if (!row.webhook_token || !constantTimeEqual(row.webhook_token, token)) {
    return { received: true, discarded: "bad_token" };
  }
  const event = isRecord(body) ? body : {};
  const requestId = typeof event.request_id === "string" ? event.request_id : null;
  if (requestId && row.provider_request_id && requestId !== row.provider_request_id) {
    return { received: true, discarded: "request_mismatch" };
  }
  if (TERMINAL.has(row.status) && row.settled_at !== null) return { received: true, discarded: "terminal" };
  if (requestId && !row.provider_request_id) {
    ctx.db.run("UPDATE media_jobs SET provider_request_id = ?, updated_at = ? WHERE job_id = ?", requestId, Date.now(), jobId);
  }
  const status = typeof event.status === "string" ? event.status.toUpperCase() : "ERROR";
  if (TERMINAL.has(row.status)) {
    const result = event.payload;
    const usable = isRecord(result) && JSON.stringify(result).length <= MAX_WEBHOOK_RESULT_CHARS;
    ctx.jobs.schedule(
      MEDIA_SETTLE_JOB,
      Date.now(),
      status !== "OK" ? { jobId, failed: true } : usable ? { jobId, result } : { jobId, check: 1 },
      { id: settleJobId(jobId) },
    );
    return { received: true, discarded: "terminal" };
  }
  if (status === "OK") {
    const result = event.payload;
    const usable = isRecord(result) && JSON.stringify(result).length <= MAX_WEBHOOK_RESULT_CHARS;
    ctx.jobs.schedule(MEDIA_POLL_JOB, Date.now(), usable ? { jobId, result } : { jobId, attempt: 0 }, {
      id: pollJobId(jobId),
    });
    return { received: true };
  }
  // fal's `error` is generic ("Unexpected status code: 422"); the payload's
  // `detail` is the model's own complaint, which says what to change.
  const detail = isRecord(event.payload) ? event.payload.detail : undefined;
  const detailText =
    typeof detail === "string"
      ? detail
      : Array.isArray(detail)
        ? detail
            .map((entry) => {
              if (!isRecord(entry) || typeof entry.msg !== "string") return null;
              const loc = Array.isArray(entry.loc) ? entry.loc.filter((part) => part !== "body").join(".") : "";
              return loc ? `${loc}: ${entry.msg}` : entry.msg;
            })
            .filter((entry): entry is string => entry !== null)
            .join("; ")
        : "";
  const errorText = typeof event.error === "string" ? event.error : "";
  if (
    failJob(ctx, jobId, {
      message: detailText || errorText || "Media generation failed upstream.",
      ...(typeof event.error_type === "string" ? { code: event.error_type } : {}),
      ...(detail !== undefined ? { details: { detail } } : {}),
    })
  ) {
    settleJob(ctx, jobId, { chargeMicroCents: 0, outcome: "failed", reachedProvider: true });
  }
  return { received: true };
};

const bluemetalWebhook = (ctx: OwnerContext, raw: unknown): { received: true; discarded?: string } => {
  const { jobId, token, body } = webhookArgs(raw);
  const row = getRow(ctx.db, jobId);
  if (!row) return { received: true, discarded: "not_found" };
  if (!row.webhook_token || !constantTimeEqual(row.webhook_token, token)) {
    return { received: true, discarded: "bad_token" };
  }
  const data = isRecord(body) && isRecord(body.data) ? body.data : {};
  const requestId = typeof data.id === "string" ? data.id : null;
  if (!requestId) return { received: true, discarded: "no_generation" };
  if (row.provider_request_id && requestId !== row.provider_request_id) {
    return { received: true, discarded: "request_mismatch" };
  }
  if (TERMINAL.has(row.status) && row.settled_at !== null) return { received: true, discarded: "terminal" };
  if (!row.provider_request_id) {
    ctx.db.run("UPDATE media_jobs SET provider_request_id = ?, updated_at = ? WHERE job_id = ?", requestId, Date.now(), jobId);
  }
  const outcome = bluemetalOutcome(data);
  if (outcome.state === "pending") return { received: true, discarded: "pending" };
  if (TERMINAL.has(row.status)) {
    ctx.jobs.schedule(
      MEDIA_SETTLE_JOB,
      Date.now(),
      outcome.state === "succeeded" ? { jobId, result: outcome.payload } : { jobId, failed: true },
      { id: settleJobId(jobId) },
    );
    return { received: true, discarded: "terminal" };
  }
  if (outcome.state === "succeeded") {
    ctx.jobs.schedule(MEDIA_POLL_JOB, Date.now(), { jobId, result: outcome.payload }, { id: pollJobId(jobId) });
    return { received: true };
  }
  if (failJob(ctx, jobId, { message: outcome.message, ...(outcome.code ? { code: outcome.code } : {}) })) {
    settleJob(ctx, jobId, { chargeMicroCents: 0, outcome: "failed", reachedProvider: true });
  }
  return { received: true };
};

const generateForTurn = async (ctx: OwnerContext, raw: unknown): Promise<MediaGenerateAccepted> => {
  const args = object({
    request: json({ maxBytes: MAX_REQUEST_BYTES }),
    conversationId: optional(string({ max: 200 })),
    turnId: optional(string({ max: 200 })),
  })(raw);
  return await startJob(ctx, generateArgs(args.request, "request"), {
    ...(args.conversationId ? { conversationId: args.conversationId } : {}),
    ...(args.turnId ? { turnId: args.turnId } : {}),
  });
};

const lookup = async (ctx: OwnerContext, raw: unknown): Promise<MediaJob | null> => {
  const row = await findAnywhere(ctx, lookupArgs(raw));
  if (!row) return null;
  const stored = parseJson<unknown>(row.outputs_json);
  return toJob(row, stored === undefined ? undefined : await resignOutputs(ctx, stored));
};

// Persist the name of an explicit user deletion before the cross-object
// mutation. Removing an already-deleted job is safe after a dropped reply.
const MEDIA_REMOVE_JOB = "media.remove";
const eraseJob = async (ctx: OwnerContext, jobId: string) => {
  await removeMedia(ctx, jobId);
  ctx.db.run("DELETE FROM media_jobs WHERE job_id = ?", jobId);
  await deleteJobObjects(ctx, jobId);
  ctx.jobs.cancel(`media.remove:${jobId}`);
};

const deleteJob = async (
  ctx: OwnerContext,
  raw: unknown,
): Promise<{ deleted: boolean; kind: "media_job"; id: string }> => serialMedia(ctx, async () => {
  const { jobId } = object({ jobId: string({ min: 1, max: 100 }) })(raw);
  const row = await findAnywhere(ctx, { jobId });
  if (!row) return { deleted: false, kind: "media_job", id: jobId };
  if (!TERMINAL.has(row.status)) await cancelJob(ctx, { jobId });
  clearJobs(ctx, jobId);
  settleJob(ctx, jobId, {
    chargeMicroCents: 0,
    outcome: "cancelled",
    reachedProvider: row.provider_request_id !== null,
    providerCostMicroCents: row.status === "running" ? estimatedCost(row) : 0,
  });
  ctx.jobs.schedule(MEDIA_REMOVE_JOB, Date.now() + 30_000, { jobId }, { id: `media.remove:${jobId}` });
  await eraseJob(ctx, jobId);
  return { deleted: true, kind: "media_job", id: jobId };
});

const purgeMedia = async (ctx: OwnerContext): Promise<PurgeResult> => {
  const rows = ctx.db.all<Pick<JobRow, "job_id" | "model" | "provider_request_id" | "status">>(
    "SELECT job_id, model, provider_request_id, status FROM media_jobs LIMIT 256",
  );
  for (const row of rows) {
    clearJobs(ctx, row.job_id);
    ctx.jobs.cancel(settleJobId(row.job_id));
    ctx.jobs.cancel(`media.remove:${row.job_id}`);
    if (!TERMINAL.has(row.status)) await cancelOnProvider(ctx, row);
  }
  ctx.db.run("DELETE FROM media_jobs WHERE job_id IN (SELECT value FROM json_each(?))", JSON.stringify(rows.map((r) => r.job_id)));
  if (rows.length === 256) return { pending: true, progressed: true };
  const bucket = bucketOf(ctx);
  const listed = await bucket.list({ prefix: await mediaOwnerPrefix(ctx.ownerId), limit: 1_000 });
  if (listed.objects.length > 0) await bucket.delete(listed.objects.map((object) => object.key));
  return { pending: listed.truncated, progressed: listed.truncated && (rows.length > 0 || listed.objects.length > 0) };
};

const statusArg = literal("queued", "running", "succeeded", "failed", "canceled");

type ListArgs = { since: number; status?: MediaJobStatus; kind?: MediaModelKind; limit?: number };
const hotList = (ctx: OwnerViewContext, args: ListArgs): MediaRecord[] => {
  const where = ["updated_at >= ?"];
  const params: Array<string | number> = [args.since];
  if (args.status) {
    where.push("status IN (?, ?)");
    params.push(args.status, args.status === "queued" ? "submitting" : args.status);
  }
  if (args.kind) {
    const models = storedMediaModelIds(args.kind);
    if (models.length === 0) return [];
    where.push("model IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(models));
  }
  return ctx.db.all<MediaRecord>(
    `SELECT rowid AS ordinal, * FROM media_jobs WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
    ...params, args.limit ?? DEFAULT_LIST_LIMIT,
  );
};

const coldList = (ctx: OwnerViewContext, args: ListArgs): Promise<MediaJob[]> | undefined => {
  const until = through(ctx);
  if (until === undefined || args.since > until || (args.status && !TERMINAL.has(args.status))) return;
  const limit = args.limit ?? DEFAULT_LIST_LIMIT;
  const hot = hotList(ctx, args);
  if (hot.length === limit && hot[limit - 1]!.updated_at > until) return;
  return readMedia(ctx, {
    since: args.since, limit, ...(args.kind ? { models: storedMediaModelIds(args.kind) } : {}),
    ...(args.status ? { status: args.status } : {}),
  }).then((cold) => {
    // An import can already be durable before its final owner-side DELETE.
    const jobs = new Map([...cold, ...hot].map((r) => [r.job_id, r]));
    return [...jobs.values()].sort((a, b) => b.updated_at - a.updated_at || b.ordinal - a.ordinal)
      .slice(0, limit).map((r) => toJob(r));
  });
};

export const mediaDomain = {
  name: "media",
  migrations: [
    MEDIA_MIGRATION,
    MEDIA_CHARGE_MIGRATION,
    MEDIA_MODEL_MIGRATION,
    MEDIA_WEBHOOK_TOKEN_MIGRATION,
    MEDIA_SETTLEMENT_MIGRATION,
    mediaArchiveReader,
  ],
  calls: {
    "media.generate": {
      scope: "owner",
      parse: generateArgs,
      handler: (ctx: OwnerContext, args: MediaGenerateRequest) => startJob(ctx, args),
    },
    "media.cancel": {
      scope: "owner",
      parse: lookupArgs,
      handler: cancelJob,
    },
    "media.links": {
      scope: "owner",
      parse: object({ jobId: string({ min: 1, max: 100 }) }),
      handler: (ctx: OwnerContext, args: { jobId: string }) => lookup(ctx, args),
    },
  },
  views: {
    "media.job": {
      parse: object({ jobId: string({ min: 1, max: 100 }) }),
      read: (ctx, args) => {
        const row = getRow(ctx.db, args.jobId);
        return row ? toJob(row) : null;
      },
      readAsync: (ctx, args) => {
        if (getRow(ctx.db, args.jobId) || through(ctx) === undefined) return;
        return readMedia(ctx, args).then(([row]) => row ? toJob(row) : null);
      },
    },
    "media.jobs": {
      parse: object({
        since: number({ min: 0 }),
        status: optional(statusArg),
        kind: optional(literal("image", "video", "music", "speech", "transcription", "3d")),
        limit: optional(number({ int: true, min: 1, max: MAX_LIST_LIMIT })),
      }),
      read: (ctx, args) => hotList(ctx, args).map((row) => toJob(row)),
      readAsync: coldList,
    },
  },
  internal: {
    "media.generateForTurn": generateForTurn,
    "media.falWebhook": falWebhook,
    "media.bluemetalWebhook": bluemetalWebhook,
    "media.lookup": lookup,
    "media.cancelForTurn": (ctx: OwnerContext, raw: unknown) => cancelJob(ctx, lookupArgs(raw)),
    "media.deleteJob": deleteJob,
  },
  jobs: {
    [MEDIA_REMOVE_JOB]: {
      maxAttempts: Infinity,
      run: (ctx, raw) => serialMedia(ctx, () => eraseJob(ctx, object({ jobId: string({ min: 1, max: 100 }) })(raw).jobId)),
    },
    [MEDIA_POLL_JOB]: { run: runPoll },
    [MEDIA_EXPIRE_JOB]: { run: runExpire },
    [MEDIA_SETTLE_JOB]: { run: runSettle },
  },
  purge: (ctx: OwnerContext) => purgeMedia(ctx),
} satisfies OwnerDomain;
