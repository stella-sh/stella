import { EMPTY_PAYLOAD_SHA256, r2Signer, signR2Request } from "../r2-presign.js";

export const abortUpload = async (bucket: Pick<R2Bucket, "resumeMultipartUpload">, key: string, id: string): Promise<void> => {
  try {
    await bucket.resumeMultipartUpload(key, id).abort();
  } catch (error) {
    if (!/NoSuchUpload|upload does not exist|10024/iu.test(String(error))) throw error;
  }
};

// R2Bucket.list only returns committed objects. An upload can exist even if
// the creating DO died before it could persist the upload ID. Drain from the
// first page and require a fresh, empty page, never a stale pagination marker.
export const sweepOpenUploads = async (env: Env, prefix: string): Promise<boolean> => {
  if (!/^world-blobs\/[a-f0-9]{32}\/$/u.test(prefix)) throw new Error("Invalid workspace scope.");
  const signer = r2Signer(env, env.R2_WORLDS_BUCKET);
  if (!signer || signer.kind === "proxy") throw new Error("Workspace multipart listing is not configured.");
  for (let page = 0; page < 4; page++) {
    const request = await signR2Request(signer, {
      method: "GET", key: { listUploadsUnder: prefix }, payloadHash: EMPTY_PAYLOAD_SHA256,
    });
    const response = await fetch(request.url, { headers: request.headers, redirect: "error" });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Workspace multipart listing failed (${response.status}).`);
    }
    const xml = await response.text();
    if (!/<ListMultipartUploadsResult(?:\s[^>]*)?>/u.test(xml) || !/<\/ListMultipartUploadsResult>\s*$/u.test(xml) ||
        !/<IsTruncated>(?:true|false)<\/IsTruncated>/u.test(xml)) throw new Error("Invalid workspace multipart listing.");
    const rows = Array.from(xml.matchAll(/<Upload>([\s\S]*?)<\/Upload>/gu));
    if (rows.length !== (xml.match(/<Upload(?:\s|\/|>)/gu)?.length ?? 0)) throw new Error("Incomplete workspace multipart listing.");
    if (!rows.length) return xml.includes("<IsTruncated>false</IsTruncated>");
    for (const [, row] of rows) {
      const key = row?.match(/<Key>([^<&]+)<\/Key>/u)?.[1];
      const id = row?.match(/<UploadId>([^<&]+)<\/UploadId>/u)?.[1];
      if (!key?.startsWith(prefix) || !id) throw new Error("Unexpected workspace multipart entry.");
      await abortUpload(env.WORLDS_BUCKET, key, id);
    }
  }
  return false;
};