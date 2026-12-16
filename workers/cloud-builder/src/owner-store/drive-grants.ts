import { r2Signer, signR2MultipartList } from "../r2-presign.js";
import { driveOwnerPrefix, STAGE_TTL_MS, STAGE_URL_EXPIRES_SECONDS, UPLOAD_URL_EXPIRES_SECONDS } from "./domains/drive.js";
import { checkDriveAccess } from "./drive-transport.js";
import type { Migration, OwnerContext } from "./registry.js";

const MAX_GRANT_MS = UPLOAD_URL_EXPIRES_SECONDS * 1_000;
// R2 checks expiry at the start of a PUT. Allow a further 15 minutes (the
// existing abandoned-write lease; ~20 Mbit/s for a 2 GiB object) for a
// request started just before expiry. Always re-list after deleting keys.
const IN_FLIGHT_MS = 15 * 60_000;

export const UPLOAD_DRAIN: Migration = {
  id: "driveCatalog.1-upload-drain",
  statements: [
    `CREATE TABLE catalog_grants (id INTEGER PRIMARY KEY CHECK (id = 1),
       issued INTEGER NOT NULL, expires INTEGER NOT NULL, sweep_after INTEGER, swept INTEGER NOT NULL DEFAULT 0)`,
    // Existing signed upload rows survive finalize as retirement debt under
    // the original UUID. Exclude newly minted cleanup-* keys, not actual PUTs.
    `INSERT INTO catalog_grants (id, issued, expires)
       SELECT 1, MAX(created_at), MAX(created_at + CASE WHEN expires_at - created_at = ${STAGE_TTL_MS}
         THEN ${STAGE_URL_EXPIRES_SECONDS * 1_000} ELSE ${MAX_GRANT_MS} END)
       FROM drive_uploads WHERE upload_id NOT LIKE 'cleanup-%' HAVING COUNT(*) > 0`,
  ],
};

// A single Gate watermark, not an owner-side copy of the catalog's leases.
// Persist before returning a capability (including legacy and reader rollback).
export const recordDriveGrant = (ctx: OwnerContext, name: string, value: unknown): unknown => {
  if (name !== "drive.prepareUpload" && name !== "drive.turnStage") return value;
  checkDriveAccess(ctx);
  const now = Date.now();
  const expires = name === "drive.prepareUpload" ? now + MAX_GRANT_MS
    : Math.max(0, ...(value as { uploads: { expiresAt: number }[] }).uploads.map((u) => u.expiresAt));
  if (expires) ctx.db.run(
    `INSERT INTO catalog_grants (id, issued, expires) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET issued = MAX(issued, excluded.issued), expires = MAX(expires, excluded.expires)`,
    now, expires,
  );
  return value;
};

// Freeze at the first purge, not after draining a million legacy rows. An
// interrupted sweep never restarts the 60-minute lookback or extends it.
export const finalSweepAt = (ctx: OwnerContext): number => {
  const grant = ctx.db.one<{ issued: number; expires: number; sweep_after: number | null }>("SELECT * FROM catalog_grants");
  if (!grant) return 0;
  if (grant.sweep_after !== null) return grant.sweep_after;
  const at = grant.issued > Date.now() - MAX_GRANT_MS ? grant.expires + IN_FLIGHT_MS : 0;
  ctx.db.run("UPDATE catalog_grants SET sweep_after = ? WHERE id = 1", at);
  return at;
};

// Ordinary object LIST cannot see unfinished multipart uploads. Abort one
// bounded page, then list from the beginning again until explicitly empty.
// R2 supports ListMultipartUploads with prefix + encoding-type=url; never
// trust a returned key outside this exact owner, even on malformed replies.
export const abortDriveUploads = async (ctx: OwnerContext): Promise<boolean> => {
  const bucket = ctx.env.DRIVE;
  const signer = r2Signer(ctx.env, ctx.env.R2_DRIVE_BUCKET);
  if (!signer || !bucket) throw new Error("Drive storage unavailable during erasure");
  // The local binding-only proxy exposes single PUTs only; it cannot start
  // multipart uploads or enumerate them via the S3 API.
  if (signer.kind === "proxy") return false;
  const prefix = await driveOwnerPrefix(ctx.ownerId);
  const { url, headers } = await signR2MultipartList(signer, prefix);
  const response = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Drive multipart listing failed (${response.status})`);
  const xml = await response.text();
  const invalid = () => new Error("Invalid Drive multipart listing");
  if (!/<ListMultipartUploadsResult\b/.test(xml) || !xml.includes("</ListMultipartUploadsResult>")) throw invalid();
  const items = [...xml.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)];
  if (items.length !== (xml.match(/<Upload\b/g) ?? []).length || items.length > 25) throw invalid();
  if (!items.length) {
    if (!/<IsTruncated>false<\/IsTruncated>/.test(xml)) throw invalid();
    return false;
  }
  for (const [, item] of items) {
    const encoded = item?.match(/<Key>([^<]+)<\/Key>/)?.[1];
    const id = item?.match(/<UploadId>([^<&]+)<\/UploadId>/)?.[1];
    if (!encoded || !id) throw invalid();
    const key = decodeURIComponent(encoded);
    if (!key.startsWith(prefix)) throw invalid();
    await bucket.resumeMultipartUpload(key, id).abort();
  }
  return true;
};
