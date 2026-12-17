import { EMPTY_PAYLOAD_SHA256, r2Signer, signR2Request } from "../r2-presign.js";

export const abortUpload = async (bucket: Pick<R2Bucket, "resumeMultipartUpload">, key: string, id: string): Promise<void> => {
  try {
    await bucket.resumeMultipartUpload(key, id).abort();
  } catch (error) {
    if (!/NoSuchUpload|upload does not exist|10024/iu.test(String(error))) throw error;
  }
};

// R2Bucket.list omits unfinished uploads. The optional S3 scan finds creates
// interrupted before the DO recorded their IDs. Tracked uploads always go
// through the binding first. A closed workspace cannot finish a new upload,
// and R2's default lifecycle aborts any untracked remains after seven days.
const FAILURE_AT = "workspaceUploadListFailedAt";
const RETRY_MS = 24 * 60 * 60_000;

const warn = (reason: string): void => {
  console.warn(JSON.stringify({ event: "world_multipart_listing_skipped", reason }));
};

export const sweepOpenUploads = async (
  env: Env, prefix: string, storage: DurableObjectStorage,
): Promise<boolean> => {
  if (!/^world-blobs\/[a-f0-9]{32}\/$/u.test(prefix)) throw new Error("Invalid workspace scope.");
  try {
    const drained = await sweepListedUploads(env, prefix);
    if (drained) storage.kv.delete(FAILURE_AT);
    return drained;
  } catch {
    const now = Date.now();
    const failedAt = storage.kv.get<number>(FAILURE_AT);
    if (failedAt === undefined) storage.kv.put(FAILURE_AT, now);
    else if (now - failedAt >= RETRY_MS) {
      warn("retry_deadline");
      // A large workspace can take many passes. Keep the original deadline
      // until a good listing or deleteAll, not a fresh day per 16k objects.
      return true;
    }
    console.warn(JSON.stringify({ event: "world_multipart_listing_retry" }));
    return false;
  }
};

const sweepListedUploads = async (env: Env, prefix: string): Promise<boolean> => {
  const signer = r2Signer(env, env.R2_WORLDS_BUCKET);
  if (!signer || signer.kind === "proxy") {
    warn("not_configured");
    return true;
  }
  // Drain from the first page; a successful abort invalidates old cursors.
  for (let page = 0; page < 4; page++) {
    let request: Request;
    try {
      const signed = await signR2Request(signer, {
        method: "GET", key: { listUploadsUnder: prefix }, payloadHash: EMPTY_PAYLOAD_SHA256,
      });
      // Workers refuse redirect: "error"; "manual" hands back a 3xx, which is not a listing.
      request = new Request(signed.url, { headers: signed.headers, redirect: "manual" });
    } catch {
      // A request that can't be built never will be; retrying would only hold the deletion to the deadline.
      warn("request_invalid");
      return true;
    }
    // Network errors throw here and are retried.
    const response = await fetch(request);
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 429 || response.status >= 500) throw new Error("Workspace multipart listing failed.");
      // Refused (401, 403), redirected or otherwise rejected: asking again gets the same answer.
      warn(`http_${response.status}`);
      return true;
    }
    const xml = await response.text();
    if (!/<ListMultipartUploadsResult(?:\s[^>]*)?>/u.test(xml) || !/<\/ListMultipartUploadsResult>\s*$/u.test(xml) ||
        !/<IsTruncated>(?:true|false)<\/IsTruncated>/u.test(xml)) throw new Error("Invalid workspace multipart listing.");
    const rows = Array.from(xml.matchAll(/<Upload>([\s\S]*?)<\/Upload>/gu));
    if (rows.length !== (xml.match(/<Upload(?:\s|\/|>)/gu)?.length ?? 0)) throw new Error("Incomplete workspace multipart listing.");
    if (!rows.length) {
      if (xml.includes("<IsTruncated>true</IsTruncated>")) throw new Error("Empty truncated multipart listing.");
      return true;
    }
    let aborted = 0;
    for (const [, row] of rows) {
      const key = row?.match(/<Key>([^<&]+)<\/Key>/u)?.[1];
      const id = row?.match(/<UploadId>([^<&]+)<\/UploadId>/u)?.[1];
      if (!key || !id) throw new Error("Invalid workspace multipart entry.");
      if (!key.startsWith(prefix)) {
        warn("foreign_prefix");
        continue;
      }
      await abortUpload(env.WORLDS_BUCKET, key, id);
      aborted++;
    }
    if (!aborted) return true;
  }
  return false;
};
