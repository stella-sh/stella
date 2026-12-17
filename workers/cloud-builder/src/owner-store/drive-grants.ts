import { releasingStub } from "../rpc-release.js";
import { catalogRoute } from "./drive-format.js";
import { r2Signer, signR2MultipartList } from "../r2-presign.js";
import { readOwnerState } from "./domains/account.js";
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

// On upgrade, signed upload IDs include sealed unsaved uploads. A direct
// stream used cleanup-* from prepare, so fence it separately as well.
export const UPLOAD_EPOCHS: Migration = {
  id: "driveCatalog.1-epochs",
  statements: [
    "ALTER TABLE catalog_grants ADD COLUMN epoch TEXT",
    "ALTER TABLE catalog_grants ADD COLUMN last_reset TEXT",
    `INSERT INTO catalog_grants (id, issued, expires)
       SELECT 1, MAX(created_at), MAX(created_at) FROM drive_uploads
       WHERE r2_key GLOB 'drive/*/files/direct-*' AND status = 'cleanup' HAVING COUNT(*) > 0
       ON CONFLICT (id) DO UPDATE SET expires = MAX(expires, excluded.expires)`,
    "UPDATE catalog_grants SET sweep_after = NULL, swept = 0",
  ],
};

export const RESET_SWEEP = "driveCatalog.resetSweep";
export const SLOW_WRITE_MS = 24 * 60 * 60_000;
export const grantsUpload = (name: string) =>
  name === "drive.prepareUpload" || name === "drive.turnStage" || name === "drive.prepareDirectPut";

// One watermark, not an owner-side copy of leases. Persist before returning a
// capability. A direct PUT starts now and gets just the in-flight window.
export const recordDriveGrant = (ctx: OwnerContext, name: string, value: unknown): unknown => {
  if (!grantsUpload(name)) return value;
  checkDriveAccess(ctx);
  const epoch = ctx.driveEpoch;
  if (!epoch || epoch !== readOwnerState(ctx.db).generation) throw new Error("Drive generation changed");
  const now = Date.now();
  const expires = name === "drive.prepareUpload" ? now + MAX_GRANT_MS : name === "drive.prepareDirectPut" ? now
    : Math.max(0, ...(value as { uploads: { expiresAt: number }[] }).uploads.map((u) => u.expiresAt));
  if (expires) ctx.db.run(
    `INSERT INTO catalog_grants (id, issued, expires, epoch) VALUES (1, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET issued = MAX(issued, excluded.issued), expires = MAX(expires, excluded.expires),
         epoch = excluded.epoch, sweep_after = NULL, swept = 0`,
    now, expires, epoch,
  );
  return value;
};

type Grant = { expires: number; sweep_after: number | null; epoch: string | null };
const grantOf = (ctx: OwnerContext) => ctx.db.one<Grant>("SELECT * FROM catalog_grants");

// Expiry is the last permitted START, not finish. Preserve the high water
// across resets: deletion must drain older URLs too, even with no new writes.
export const finalSweepAt = (ctx: OwnerContext): number => {
  const grant = grantOf(ctx);
  if (!grant) return 0;
  if (grant.sweep_after !== null) return grant.sweep_after;
  const at = grant.expires + IN_FLIGHT_MS;
  ctx.db.run("UPDATE catalog_grants SET sweep_after = ? WHERE id = 1", at);
  return at;
};

type Sweep = { id: string; epoch: string | null; again: number; index: number; cursor?: string };

/** Above the owner alarm's 2 s hot-rearm limit: a long sweep is not a runaway loop. */
const SWEEP_STEP_MS = 2_500;

// At most one job per 15-minute window, on a 32-hour ring. If multiple
// resets land in a window, scan all retired epochs instead of keeping a list.
// The account never waits for an old URL. No job exists without a real reset.
export const finishReset = (ctx: OwnerContext, after: number): void => {
  const state = readOwnerState(ctx.db);
  if (state.purge?.mode !== "reset") throw new Error("Drive reset not in progress");
  if (ctx.db.one("SELECT 1 FROM catalog_grants WHERE last_reset = ?", state.generation)) return;
  const epoch = grantOf(ctx)?.epoch ?? null;
  if (epoch === state.generation) throw new Error("Cannot retire a live generation");
  const at = Math.max(after, Date.now());
  const slot = Math.ceil(at / IN_FLIGHT_MS);
  const id = `${RESET_SWEEP}:${slot % 128}`;
  const existing = ctx.db.one("SELECT 1 FROM owner_jobs WHERE id = ?", id);
  const first = existing ? slot * IN_FLIGHT_MS : at;
  const sweep: Sweep = { id, epoch: existing ? null : epoch, index: 0, again: first + SLOW_WRITE_MS };
  ctx.jobs.schedule(RESET_SWEEP, first, sweep, { id });
  ctx.db.run(
    `INSERT INTO catalog_grants (id, issued, expires, last_reset) VALUES (1, 0, 0, ?)
       ON CONFLICT (id) DO UPDATE SET last_reset = excluded.last_reset, epoch = NULL, sweep_after = NULL, swept = 0`,
    state.generation,
  );
};

// Validate *every* page just before deletion. A rollback writer may still
// publish into a legacy prefix. Upload reservations (including cleanup leases)
// are installed before writes; their transition into a live row is atomic.
export const unusedDriveKeys = (sql: SqlStorage, keys: string[]): string[] => {
  const keep = new Set<string>();
  for (const table of ["drive_files", "drive_trash", "drive_uploads"]) {
    for (const { r2_key } of sql.exec<{ r2_key: string }>(
      `SELECT DISTINCT r2_key FROM ${table} WHERE r2_key IN (SELECT value FROM json_each(?))`, JSON.stringify(keys),
    )) keep.add(r2_key);
  }
  return keys.filter((key) => !keep.has(key));
};

export const resweepReset = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const sweep = payload as Sweep;
  const stamp = () => ctx.db.one<{ stamp: string }>("SELECT stamp FROM owner_jobs WHERE id = ?", sweep.id)?.stamp;
  const started = stamp();
  if (!started || !ctx.db.one("SELECT 1 FROM catalog_grants WHERE last_reset IS NOT NULL")) return;
  const root = await driveOwnerPrefix(ctx.ownerId);
  const prefixes = ["uploads/", "unsaved/", "files/direct-", sweep.epoch ? `epochs/${sweep.epoch}/` : "epochs/"];
  const prefix = root + prefixes[sweep.index];
  const bucket = ctx.env.DRIVE;
  if (!bucket) throw new Error("Drive storage unavailable");
  const page = await bucket.list({ prefix, limit: 64, cursor: sweep.cursor });
  // Match only exact keys from this bounded list, never delete a whole prefix.
  const generation = readOwnerState(ctx.db).generation;
  const active = `${root}epochs/${generation}/`;
  const keys = page.objects.map((row) => row.key).filter((key) => key.startsWith(prefix) && !key.startsWith(active));
  if (keys.length) {
    const route = catalogRoute(ctx.db);
    const unused = route ? await releasingStub(ctx.env.DRIVE_CATALOGS.getByName(route.incarnation))
      .unusedKeys(route.incarnation, route.ticket, keys) : unusedDriveKeys(ctx.storage.sql, keys);
    if (generation !== readOwnerState(ctx.db).generation || route?.incarnation !== catalogRoute(ctx.db)?.incarnation || stamp() !== started) {
      if (stamp() === started) ctx.jobs.schedule(RESET_SWEEP, Date.now() + SWEEP_STEP_MS, sweep, { id: sweep.id });
      return;
    }
    if (unused.length) await bucket.delete(unused);
  }
  if (stamp() !== started) return;
  sweep.cursor = page.truncated ? page.cursor : undefined;
  if (!page.truncated) sweep.index++;
  if (sweep.index < prefixes.length) ctx.jobs.schedule(RESET_SWEEP, Date.now() + SWEEP_STEP_MS, sweep, { id: sweep.id });
  else if (sweep.again) ctx.jobs.schedule(RESET_SWEEP, sweep.again, { ...sweep, index: 0, again: 0 }, { id: sweep.id });
};
// Ordinary object LIST cannot see unfinished multipart uploads. Abort one
// bounded page, then list from the beginning again until explicitly empty.
// R2 supports ListMultipartUploads with prefix + encoding-type=url; never
// trust a returned key outside this exact owner, even on malformed replies.
export const abortDriveUploads = async (ctx: Pick<OwnerContext, "env">, prefix: string): Promise<boolean> => {
  const bucket = ctx.env.DRIVE;
  const signer = r2Signer(ctx.env, ctx.env.R2_DRIVE_BUCKET);
  if (!signer || !bucket) throw new Error("Drive storage unavailable during erasure");
  // The local binding-only proxy exposes single PUTs only; it cannot start
  // multipart uploads or enumerate them via the S3 API.
  if (signer.kind === "proxy") return false;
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
