import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { Effect, Option } from "effect";

import type { BackendClient } from "@stella/contracts/backend/client";
import { PLAN_CATALOG } from "@stella/contracts/billing-plans";
import { uploadDriveFile } from "@stella/contracts/backend/drive-upload";
import { deviceFileCopyDigestInput, deviceFileLinkedPath } from "@stella/contracts/device-files";
import {
  DRIVE_LOCAL_ONLY_MAX_FILES,
  DRIVE_LOCAL_ONLY_ROOT,
  formatDriveFileLimit,
  type DriveLocalOnlyFile,
  type DriveLocalOnlyRecord,
} from "@stella/contracts/drive-local-only";
import { putSignedUpload } from "@stella/contracts/request-deadline";
import { steadyNow } from "@stella/contracts/server-clock";
import type { SqliteConnection } from "@stella/node-shared/storage/shared.js";
import { registerLinkedFile } from "../device-files/linked-file-grants.js";
import { contentTypeFor } from "../device-files/linked-file-publisher.js";

/**
 * Drive files over the plan's per-file limit. The Drive refuses them, and that doesn't change until the file or the plan
 * does, so they aren't retried: they stay on this computer, listed in this computer's record in the Drive
 * (contracts/drive-local-only.ts) so every device shows them, and registered as this computer's linked files so another
 * device streams one from here (the same relay and grants as files linked from outside the Drive) while it is online.
 */
export type TooLargeLocal = { size: number; mtimeMs: number; ino: string; placeholder?: boolean };
type Row = { path: string; size: number; mtime_ms: number; ino: string; limit_bytes: number | null; noted_at: number; linked_path: string | null };

const DAY_MS = 24 * 60 * 60_000;
const PLAN_READ_EVERY_MS = 30 * 60_000;
const RECENT_MAX = 2_000;
const RECORD_BATCH = 50;
/** A file held back that keeps growing: other devices hear its new size at most this often. */
const RELIST_EVERY_MS = 60_000;

export const createTooLarge = (deps: {
  db: () => SqliteConnection | null;
  folder: string;
  stellaDataDir: string;
  deviceName: string;
  /** This computer's device id and the owner scope of a sign-in: needed to register files for streaming from here. */
  deviceId?: string;
  ownerScopeOf?: (token: string) => string | null;
  log: (event: string, fields?: Record<string, unknown>) => void;
}) => {
  let planLimit: { bytes: number | null; at: number } | null = null;
  let planRead: Promise<number | null> | null = null;
  // Names under the folder changed lately (from the watcher), so a tool call can be told what it just wrote.
  const recent = new Map<string, number>();
  // Files this computer's record lists, and when that was last brought up to date.
  let listed = new Set<string>();
  let listedAt = 0;

  const ensureTable = (connection: SqliteConnection) => {
    connection.exec(`CREATE TABLE IF NOT EXISTS too_large (
      owner TEXT NOT NULL,
      path TEXT NOT NULL,
      size INTEGER NOT NULL,
      mtime_ms REAL NOT NULL,
      ino TEXT NOT NULL,
      limit_bytes INTEGER,
      noted_at INTEGER NOT NULL,
      linked_path TEXT,
      PRIMARY KEY (owner, path)
    )`);
  };

  const rows = (owner: string): Row[] => {
    const db = deps.db();
    return db ? (db.statements.prepare("SELECT * FROM too_large WHERE owner = ? ORDER BY path").all(owner) as Row[]) : [];
  };
  const rowOf = (owner: string, rel: string): Row | null =>
    (deps.db()?.statements.prepare("SELECT * FROM too_large WHERE owner = ? AND path = ?").get(owner, rel) as Row | undefined) ?? null;
  const drop = (owner: string, rel: string) => deps.db()?.statements.prepare("DELETE FROM too_large WHERE owner = ? AND path = ?").run(owner, rel);
  const meta = (key: string): string | null =>
    (deps.db()?.statements.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? null;
  const setMeta = (key: string, value: string) =>
    deps.db()?.statements.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);

  const same = (row: Row, local: TooLargeLocal) =>
    !local.placeholder && row.size === local.size && row.mtime_ms === local.mtimeMs && row.ino === local.ino;

  /** The plan's per-file Drive limit, from billing.status (read at most every 30 minutes), or null when not known. */
  const limitOf = async (client: Pick<BackendClient, "read"> | null): Promise<number | null> => {
    if (planLimit && Date.now() - planLimit.at < PLAN_READ_EVERY_MS) return planLimit.bytes;
    if (!client) return planLimit?.bytes ?? null;
    planRead ??= client
      .read("billing.status", {}, { timeoutMs: 10_000 })
      .then((status) => {
        const bytes = status?.plan ? PLAN_CATALOG[status.plan]?.limits.driveFileBytes : undefined;
        return typeof bytes === "number" && bytes > 0 ? bytes : null;
      })
      .catch(() => planLimit?.bytes ?? null)
      .then((bytes) => {
        planLimit = { bytes, at: Date.now() };
        return bytes;
      })
      .finally(() => {
        planRead = null;
      });
    return await planRead;
  };

  return {
    ensureTable,

    /**
     * The file is over the limit as it is now, or grew since it was refused: not sent up again until it gets smaller, the
     * plan changes, or a day has passed (asked again then, which costs one small request: see upload).
     */
    held: (owner: string, rel: string, local: TooLargeLocal): boolean => {
      const row = rowOf(owner, rel);
      if (!row || Date.now() - row.noted_at > DAY_MS) return false;
      if (same(row, local)) return true;
      if (local.placeholder || local.size < row.size) return false;
      deps.db()?.statements.prepare("UPDATE too_large SET size = ?, mtime_ms = ?, ino = ?, linked_path = NULL WHERE owner = ? AND path = ?")
        .run(local.size, local.mtimeMs, local.ino, owner, rel);
      return true;
    },

    /** The Drive refused this file as over the plan's per-file limit. */
    mark: async (owner: string, rel: string, local: TooLargeLocal, client: Pick<BackendClient, "read">) => {
      const limit = await limitOf(client).catch(() => null);
      const first = !rowOf(owner, rel);
      deps.db()?.statements.prepare(
        `INSERT INTO too_large (owner, path, size, mtime_ms, ino, limit_bytes, noted_at, linked_path) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT (owner, path) DO UPDATE SET size = excluded.size, mtime_ms = excluded.mtime_ms, ino = excluded.ino,
           limit_bytes = excluded.limit_bytes, noted_at = excluded.noted_at,
           linked_path = CASE WHEN size = excluded.size AND mtime_ms = excluded.mtime_ms AND ino = excluded.ino THEN linked_path ELSE NULL END`,
      ).run(owner, rel, local.size, local.mtimeMs, local.ino, limit, Date.now());
      if (first) deps.log("too-large", { path: rel, sizeBytes: local.size, ...(limit ? { limitBytes: limit } : {}) });
    },

    /**
     * After a pass: forgets files that got smaller, went or are in the Drive as they are now (or that a bigger plan now
     * takes), registers new ones for streaming from here, and writes this computer's record when what it lists changed.
     * Returns whether a file is due to be sent up again, and when to come back for sizes that changed only just now.
     */
    reconcile: async (
      client: BackendClient,
      auth: { baseUrl: string; authToken: string },
      owner: string,
      local: ReadonlyMap<string, TooLargeLocal>,
      /** Whether the file as it is here is the version in the Drive. An older version there doesn't settle it. */
      synced: (rel: string, local: TooLargeLocal) => boolean,
    ): Promise<{ retry: boolean; againInMs?: number }> => {
      let retry = false;
      const current = rows(owner);
      const limit = current.length > 0 ? await limitOf(client) : null;
      for (const row of current) {
        const now = local.get(row.path);
        // A file a changed plan now takes is tried again: refused under this same limit, it isn't, or it would go round
        // on every pass.
        const plan = limit !== null && limit !== row.limit_bytes && row.size <= limit;
        // One that grew is as refused as before (held takes its new size once it settles).
        const changed = now && !same(row, now) && (now.placeholder || now.size < row.size);
        if (!now || changed || synced(row.path, now) || plan) {
          drop(owner, row.path);
          if (now && (plan || changed)) retry = true;
        }
      }
      const kept = rows(owner);
      const scope = deps.ownerScopeOf?.(auth.authToken) ?? null;
      const unlinked = kept.filter((row) => !row.linked_path);
      const wait = listedAt + RELIST_EVERY_MS - steadyNow();
      if (wait > 0 && unlinked.length > 0 && kept.length === listed.size && kept.every((row) => listed.has(row.path))) return { retry, againInMs: wait };
      if (deps.deviceId && scope && unlinked.length > 0) {
        const deviceId = deps.deviceId;
        const registered: Array<{ row: Row; sourcePath: string; linkedPath: string }> = [];
        for (const row of unlinked) {
          const sourcePath = path.join(deps.folder, ...row.path.split("/"));
          const stat = await fs.stat(sourcePath).catch(() => null);
          if (!stat || stat.size !== row.size || stat.mtimeMs !== row.mtime_ms) continue;
          const ok = await registerLinkedFile({ stellaDataDir: deps.stellaDataDir, baseUrl: auth.baseUrl, ownerScope: scope, deviceId, sourcePath, stat });
          if (!ok) continue;
          const digest = createHash("sha256").update(deviceFileCopyDigestInput(deviceId, sourcePath)).digest("hex");
          registered.push({ row, sourcePath, linkedPath: deviceFileLinkedPath(digest, sourcePath) });
        }
        for (let start = 0; start < registered.length; start += RECORD_BATCH) {
          const batch = registered.slice(start, start + RECORD_BATCH);
          try {
            await client.call("drive.recordDeviceFiles", {
              deviceId,
              deviceName: deps.deviceName,
              files: batch.map(({ row, sourcePath }) => ({ sourcePath, sizeBytes: row.size, contentType: contentTypeFor(row.path) })),
            });
            for (const { row, linkedPath } of batch) {
              deps.db()?.statements.prepare("UPDATE too_large SET linked_path = ? WHERE owner = ? AND path = ? AND size = ? AND mtime_ms = ?")
                .run(linkedPath, owner, row.path, row.size, row.mtime_ms);
            }
          } catch (error) {
            deps.log("too-large-link-failed", { files: batch.length, error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      await writeRecord(client, owner, limit);
      if (unlinked.length > 0) listedAt = steadyNow();
      listed = new Set(kept.map((row) => row.path));
      return { retry };
    },

    /** What this computer holds back as too large. */
    list: (owner: string) => rows(owner).map((row) => ({ path: row.path, sizeBytes: row.size, limitBytes: row.limit_bytes })),

    /** A name under the Drive folder changed (from the folder watcher). */
    touched: (rel: string) => {
      recent.delete(rel);
      recent.set(rel, Date.now());
      while (recent.size > RECENT_MAX) recent.delete(recent.keys().next().value!);
    },

    /**
     * Drive files written since `sinceMs` that are over the plan's per-file limit (whether or not the sync has tried
     * them yet), so the tool call that wrote one can be told at once.
     */
    writtenSince: async (owner: string | null, sinceMs: number, client: Pick<BackendClient, "read"> | null) => {
      // Let folder-watcher events for writes that just finished arrive first.
      await Effect.runPromise(Effect.sleep(15));
      const names = [...recent].filter(([, at]) => at >= sinceMs).map(([rel]) => rel);
      const noted = owner ? rows(owner).filter((row) => row.noted_at >= sinceMs) : [];
      if (names.length === 0 && noted.length === 0) return [];
      // A tool call never waits long on the plan's limit (read at most every 30 minutes).
      const known = await Effect.runPromise(
        Effect.tryPromise(() => limitOf(client)).pipe(Effect.timeoutOption(2_000), Effect.map(Option.getOrNull), Effect.orElseSucceed(() => null)),
      );
      const limit = known ?? noted[0]?.limit_bytes ?? null;
      const found = new Map<string, { path: string; sizeBytes: number; limitBytes: number | null }>();
      for (const row of noted) found.set(row.path, { path: row.path, sizeBytes: row.size, limitBytes: row.limit_bytes ?? limit });
      if (limit !== null) {
        for (const rel of names.slice(-200)) {
          if (found.has(rel)) continue;
          const stat = await fs.stat(path.join(deps.folder, ...rel.split("/"))).catch(() => null);
          if (stat?.isFile() && stat.size > limit) found.set(rel, { path: rel, sizeBytes: stat.size, limitBytes: limit });
        }
      }
      return [...found.values()];
    },
  };

  async function writeRecord(client: BackendClient, owner: string, limit: number | null) {
    if (!deps.deviceId) return;
    const kept = rows(owner);
    const recordPath = `${DRIVE_LOCAL_ONLY_ROOT}/${createHash("sha256").update(deps.deviceId).digest("hex").slice(0, 16)}.json`;
    const writtenKey = `local_only_record:${owner}`;
    const written = meta(writtenKey);
    // Nothing held back now or before: no record at all.
    if (kept.length === 0 && written === null) return;
    const files: DriveLocalOnlyFile[] = kept.slice(0, DRIVE_LOCAL_ONLY_MAX_FILES).map((row) => ({
      path: row.path,
      sizeBytes: row.size,
      contentType: contentTypeFor(row.path),
      modifiedAt: Math.round(row.mtime_ms),
      ...(row.linked_path ? { linkedPath: row.linked_path } : {}),
    }));
    const limitBytes = limit ?? kept.find((row) => row.limit_bytes)?.limit_bytes ?? undefined;
    const content = { deviceId: deps.deviceId, deviceName: deps.deviceName, ...(limitBytes ? { limitBytes } : {}), files };
    const digest = createHash("sha256").update(JSON.stringify(content)).digest("hex");
    if (written === digest) return;
    const record: DriveLocalOnlyRecord = { v: 1, ...content, updatedAt: Date.now() };
    const bytes = new TextEncoder().encode(JSON.stringify(record));
    try {
      await uploadDriveFile(
        client,
        { path: recordPath, sizeBytes: bytes.byteLength, contentType: "application/json", source: "agent" },
        async (prepared) => {
          const response = await putSignedUpload({ url: prepared.uploadUrl, contentType: prepared.contentType, body: bytes, label: "Saving the list of files too large for the Drive" });
          if (!response.ok) throw new Error(`upload failed (${response.status})`);
        },
        "replace",
      );
      setMeta(writtenKey, digest);
      deps.log("too-large-record", { files: files.length });
    } catch (error) {
      deps.log("too-large-record-failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }
};

export type TooLarge = ReturnType<typeof createTooLarge>;

/** The note a tool call gets when a file it wrote in the Drive is over the plan's per-file limit. */
export const tooLargeNote = (files: Array<{ path: string; sizeBytes: number; limitBytes: number | null }>): string | null => {
  if (files.length === 0) return null;
  const mb = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;
  const limit = files.find((file) => file.limitBytes)?.limitBytes ?? null;
  const names = files.slice(0, 5).map((file) => `${file.path} (${mb(file.sizeBytes)})`).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");
  const one = files.length === 1;
  return `Stella Drive: ${names} ${one ? "is" : "are"} over the plan's ${limit ? `${formatDriveFileLimit(limit)} ` : ""}per-file Drive limit, so ${one ? "it" : "they"} won't upload: ${one ? "it stays" : "they stay"} on this computer, and the user's other devices can only stream ${one ? "it" : "them"} from here while this computer is online. If ${one ? "it" : "they"} should reach the phone or the cloud, save a smaller copy under the limit (e.g. re-encode a video), or tell the user.`;
};