import {
  CLOUD_CLAUDE_ACCOUNTS_ROOT,
  CLOUD_CLAUDE_LOGIN_BACKUP_PREFIX,
  isCloudClaudeAccountKey,
} from "@stella/contracts/cloud-native-state";
import {
  CLOUD_CLAUDE_LOGIN_LEASE_MS,
  claudeAccessExpiry,
  claudeCredentialsOf,
  claudeUseCopy,
  type CloudClaudeLoginAnswer,
} from "@stella/executor-cloud/claude-login-protocol";
import { claudeCloudAccountKey } from "../../claude-cloud-login.js";
import { ownerKekFor, ownerKeks, plaintextStorageAllowed } from "../../secret-rotation.js";
import { RpcError } from "../errors.js";
import type { OwnerContext, OwnerDbReader } from "../registry.js";

// Each cloud Claude login has exactly one authoritative copy of Claude Code's
// own `.credentials.json`: a row here, sealed with the owner key. Only the
// Claude Code a container runs under the account's lease ever renews it, and
// what it wrote comes back here before the lease ends. Turn containers get the
// same file without its refresh token.

export const CLAUDE_CLOUD_LOGIN_FILES_MIGRATION = {
  id: "engines.13-claude-cloud-login-files",
  statements: [
    `CREATE TABLE engine_claude_cloud_files (
       key TEXT PRIMARY KEY,
       sealed TEXT NOT NULL,
       version INTEGER NOT NULL,
       expires_at INTEGER,
       ends_at INTEGER,
       ended INTEGER NOT NULL DEFAULT 0,
       from_archive INTEGER NOT NULL DEFAULT 0,
       lease_id TEXT,
       lease_until INTEGER,
       lease_holder TEXT,
       renewals INTEGER NOT NULL DEFAULT 0,
       renewed_at INTEGER,
       renewed_by TEXT,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE engine_claude_cloud_archive (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       etag TEXT NOT NULL,
       taken_at INTEGER NOT NULL
     )`,
  ],
};

type FileRow = {
  key: string;
  sealed: string;
  version: number;
  expires_at: number | null;
  ends_at: number | null;
  ended: number;
  from_archive: number;
  lease_id: string | null;
  lease_until: number | null;
  lease_holder: string | null;
  renewals: number;
  renewed_at: number | null;
  renewed_by: string | null;
};

const FILE_COLUMNS =
  "key, sealed, version, expires_at, ends_at, ended, from_archive, lease_id, lease_until, lease_holder, renewals, renewed_at, renewed_by";

const ARCHIVE_GONE = "gone";
const ARCHIVE_ABSENT = "absent";
const MAX_CREDENTIALS = 16_384;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

const log = (event: string, fields: Record<string, unknown>): void => {
  console.log(JSON.stringify({ level: "info", event: `claude_cloud_login_${event}`, ...fields }));
};

const fileOf = (db: OwnerDbReader, key: string): FileRow | null =>
  db.one<FileRow>(`SELECT ${FILE_COLUMNS} FROM engine_claude_cloud_files WHERE key = ?`, key);

const endedAt = (row: Pick<FileRow, "ended" | "ends_at">, now: number): boolean =>
  row.ended === 1 || (row.ends_at !== null && row.ends_at <= now);

/**
 * When the login ends and whether Claude Code found it ended. Claude Code
 * empties the refresh token (and from 2.1.321 sets `loginEnded`) only when
 * Anthropic refuses a renewal; a network error leaves the file as it was.
 */
const healthOf = (credentials: string) => {
  const oauth = claudeCredentialsOf(credentials)?.oauth ?? {};
  const endsAt =
    typeof oauth.refreshTokenExpiresAt === "number" && Number.isSafeInteger(oauth.refreshTokenExpiresAt)
      ? oauth.refreshTokenExpiresAt
      : null;
  return {
    expiresAt: claudeAccessExpiry(credentials),
    endsAt,
    ended: oauth.loginEnded !== undefined || oauth.refreshToken === "",
  };
};

const renewable = (credentials: string): boolean => {
  const token = claudeCredentialsOf(credentials)?.oauth.refreshToken;
  return typeof token === "string" && token.length > 0;
};

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const base64ToBytes = (value: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

const sealKey = (raw: string): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", base64ToBytes(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);

const sealContext = (ownerId: string, key: string) =>
  new TextEncoder().encode(`${ownerId}:claude-cloud-login:${key}`);

const seal = async (ctx: OwnerContext, key: string, credentials: string): Promise<string> => {
  const keks = ownerKeks(ctx.env);
  const raw = keks ? ownerKekFor(keks, keks.current) : undefined;
  if (!keks || !raw) {
    if (plaintextStorageAllowed(ctx.env)) return `plain.${bytesToBase64(new TextEncoder().encode(credentials))}`;
    throw new RpcError("UNAVAILABLE", "Cloud Claude sign-ins aren't configured yet.", { retryable: false });
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: sealContext(ctx.ownerId, key) },
      await sealKey(raw),
      new TextEncoder().encode(credentials),
    ),
  );
  return `${keks.current}.${bytesToBase64(iv)}.${bytesToBase64(ciphertext)}`;
};

const unseal = async (ctx: OwnerContext, key: string, sealed: string): Promise<string> => {
  const [tag, iv, ciphertext] = sealed.split(".");
  if (tag === "plain" && iv) return new TextDecoder().decode(base64ToBytes(iv));
  const keks = ownerKeks(ctx.env);
  const raw = keks && tag ? ownerKekFor(keks, tag) : undefined;
  if (!raw || !iv || !ciphertext) throw new RpcError("UNAVAILABLE", "This cloud Claude sign-in can't be read.");
  return new TextDecoder().decode(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64ToBytes(iv), additionalData: sealContext(ctx.ownerId, key) },
      await sealKey(raw),
      base64ToBytes(ciphertext),
    ),
  );
};

// The archive the previous design kept: every login's account folder in one
// tgz per owner. Read once, when the owner's store first needs a login.

const archiveKey = async (ownerId: string): Promise<string> =>
  `${CLOUD_CLAUDE_LOGIN_BACKUP_PREFIX}/${await claudeCloudAccountKey(`owner:${ownerId}`)}.tgz`;

const bucketOf = (env: Cloudflare.Env): R2Bucket | undefined =>
  (env as unknown as { BACKUP_BUCKET?: R2Bucket }).BACKUP_BUCKET;

const ARCHIVED_CREDENTIALS = new RegExp(
  `^(?:\\./)?${CLOUD_CLAUDE_ACCOUNTS_ROOT.split("/").pop()}/([0-9a-f]{64})/\\.credentials\\.json$`,
  "u",
);

const tarText = (block: Uint8Array, start: number, length: number): string => {
  const slice = block.subarray(start, start + length);
  const end = slice.indexOf(0);
  return new TextDecoder().decode(end === -1 ? slice : slice.subarray(0, end));
};

const credentialsInTar = (tar: Uint8Array): Map<string, string> => {
  const found = new Map<string, string>();
  let offset = 0;
  let longName: string | undefined;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = Number.parseInt(tarText(header, 124, 12).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) break;
    const type = String.fromCharCode(header[156] ?? 0);
    const dataStart = offset + 512;
    const data = tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = tarText(data, 0, data.length);
      continue;
    }
    const prefix = tarText(header, 345, 155);
    const name = longName ?? (prefix ? `${prefix}/${tarText(header, 0, 100)}` : tarText(header, 0, 100));
    longName = undefined;
    if ((type !== "0" && type !== "\0") || size > MAX_CREDENTIALS) continue;
    const key = ARCHIVED_CREDENTIALS.exec(name)?.[1];
    const text = new TextDecoder().decode(data);
    if (key && claudeCredentialsOf(text)) found.set(key, text);
  }
  return found;
};

const readArchive = async (
  env: Cloudflare.Env,
  ownerId: string,
): Promise<{ etag: string; files: Map<string, string> } | typeof ARCHIVE_ABSENT> => {
  const bucket = bucketOf(env);
  if (!bucket) return ARCHIVE_ABSENT;
  const object = await bucket.get(await archiveKey(ownerId));
  if (!object) return ARCHIVE_ABSENT;
  if (object.size > MAX_ARCHIVE_BYTES) throw new Error("The stored Claude sign-in archive is too large.");
  const tar = new Uint8Array(
    await new Response(object.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer(),
  );
  return { etag: object.etag, files: credentialsInTar(tar) };
};

const cloudAccountKeys = async (ctx: OwnerContext): Promise<Set<string>> => {
  const rows = ctx.db.all<{ email: string | null }>(
    `SELECT a.email AS email FROM engine_claude_places p
       JOIN engine_accounts a ON a.account_id = p.account_id
       WHERE p.place = 'cloud' AND a.provider = 'anthropic'`,
  );
  const keys = await Promise.all(rows.flatMap((row) => (row.email ? [claudeCloudAccountKey(row.email)] : [])));
  return new Set(keys);
};

/** Takes the owner's logins over from the old archive, once. No login needs signing in again. */
const takeArchive = async (ctx: OwnerContext): Promise<void> => {
  if (ctx.db.one("SELECT etag FROM engine_claude_cloud_archive WHERE id = 1")) return;
  const archive = await readArchive(ctx.env, ctx.ownerId);
  const wanted = await cloudAccountKeys(ctx);
  const files =
    archive === ARCHIVE_ABSENT
      ? []
      : await Promise.all(
          [...archive.files]
            .filter(([key]) => wanted.has(key))
            .map(async ([key, text]) => ({ key, text, sealed: await seal(ctx, key, text) })),
        );
  if (ctx.db.one("SELECT etag FROM engine_claude_cloud_archive WHERE id = 1")) return;
  const now = Date.now();
  for (const file of files) {
    const health = healthOf(file.text);
    ctx.db.run(
      `INSERT OR IGNORE INTO engine_claude_cloud_files
         (key, sealed, version, expires_at, ends_at, ended, from_archive, updated_at)
       VALUES (?, ?, 1, ?, ?, ?, 1, ?)`,
      file.key,
      file.sealed,
      health.expiresAt,
      health.endsAt,
      health.ended ? 1 : 0,
      now,
    );
  }
  ctx.db.run(
    "INSERT OR IGNORE INTO engine_claude_cloud_archive (id, etag, taken_at) VALUES (1, ?, ?)",
    archive === ARCHIVE_ABSENT ? ARCHIVE_ABSENT : archive.etag,
    now,
  );
  log("archive_taken", { logins: files.length, archive: archive === ARCHIVE_ABSENT ? "absent" : "present" });
};

/**
 * Of two copies of one login, the one Claude Code renewed last wins: each
 * renewal gives an access token that ends later than the one before. When the
 * login itself ends (`refreshTokenExpiresAt`) says nothing about which copy is
 * newer; a renewal can even write it a little lower.
 */
const renewedLater = (theirs: string, ours: string): boolean =>
  renewable(theirs) && (claudeAccessExpiry(theirs) ?? 0) > (claudeAccessExpiry(ours) ?? 0);

/** Takes `theirs` in place of the stored copy if Claude Code renewed it later; returns whether it did. */
const adoptIfRenewedLater = async (
  ctx: OwnerContext,
  key: string,
  theirs: string,
  source: string,
): Promise<boolean> => {
  const before = fileOf(ctx.db, key);
  if (!before) return false;
  const ours = await unseal(ctx, key, before.sealed);
  if (!renewedLater(theirs, ours)) {
    log("copy_not_newer", { key: key.slice(0, 8), source, version: before.version });
    return false;
  }
  const sealed = await seal(ctx, key, theirs);
  const now = Date.now();
  const row = fileOf(ctx.db, key);
  if (!row || row.version !== before.version || (row.lease_id && (row.lease_until ?? 0) > now)) return false;
  const health = healthOf(theirs);
  ctx.db.run(
    `UPDATE engine_claude_cloud_files SET sealed = ?, version = version + 1, expires_at = ?, ends_at = ?,
       ended = ?, updated_at = ? WHERE key = ? AND version = ?`,
    sealed,
    health.expiresAt,
    health.endsAt,
    health.ended ? 1 : 0,
    now,
    key,
    row.version,
  );
  log("copy_adopted", { key: key.slice(0, 8), source, version: row.version + 1 });
  return true;
};

/**
 * A login taken from the archive and not renewed here since may have been
 * renewed by a container still running the previous version (its turn ends
 * after the deploy and writes the archive). Checked before renewing it here.
 */
const adoptFromChangedArchive = async (ctx: OwnerContext, key: string): Promise<void> => {
  const row = fileOf(ctx.db, key);
  const taken = ctx.db.one<{ etag: string }>("SELECT etag FROM engine_claude_cloud_archive WHERE id = 1");
  if (row?.from_archive !== 1 || !taken || taken.etag === ARCHIVE_GONE) return;
  const head = await bucketOf(ctx.env)?.head(await archiveKey(ctx.ownerId));
  if (!head || head.etag === taken.etag) return;
  const archive = await readArchive(ctx.env, ctx.ownerId);
  if (archive === ARCHIVE_ABSENT) return;
  ctx.db.run("UPDATE engine_claude_cloud_archive SET etag = ? WHERE id = 1 AND etag = ?", archive.etag, taken.etag);
  const theirs = archive.files.get(key);
  if (theirs) await adoptIfRenewedLater(ctx, key, theirs, "archive");
};

/** Once every login taken from the archive has been renewed here, the archive only holds spent tokens. */
const dropArchiveWhenDone = async (ctx: OwnerContext): Promise<void> => {
  const taken = ctx.db.one<{ etag: string }>("SELECT etag FROM engine_claude_cloud_archive WHERE id = 1");
  if (!taken || taken.etag === ARCHIVE_GONE) return;
  if (ctx.db.one("SELECT key FROM engine_claude_cloud_files WHERE from_archive = 1")) return;
  ctx.db.run("UPDATE engine_claude_cloud_archive SET etag = ? WHERE id = 1", ARCHIVE_GONE);
  await bucketOf(ctx.env)?.delete(await archiveKey(ctx.ownerId));
  log("archive_dropped", {});
};

const missing: CloudClaudeLoginAnswer = {
  ok: false,
  reason: "missing",
  message: "This Claude account isn't signed in in the cloud.",
};
const ended: CloudClaudeLoginAnswer = { ok: false, reason: "ended", message: "This Claude sign-in has ended." };

const useAnswer = async (ctx: OwnerContext, row: FileRow): Promise<CloudClaudeLoginAnswer> => {
  const file = claudeUseCopy(await unseal(ctx, row.key, row.sealed));
  return file
    ? { ok: true, version: row.version, file, expiresAt: row.expires_at }
    : { ok: false, reason: "unavailable", message: "The stored Claude sign-in is unreadable." };
};

export const claudeCloudLoginUse = async (ctx: OwnerContext, key: string): Promise<CloudClaudeLoginAnswer> => {
  await takeArchive(ctx);
  const row = fileOf(ctx.db, key);
  if (!row) return missing;
  if (endedAt(row, Date.now())) return ended;
  return await useAnswer(ctx, row);
};

export const claudeCloudLoginLease = async (
  ctx: OwnerContext,
  key: string,
  seen: number,
  holder: string,
): Promise<CloudClaudeLoginAnswer> => {
  await takeArchive(ctx);
  await adoptFromChangedArchive(ctx, key);
  const now = Date.now();
  const row = fileOf(ctx.db, key);
  if (!row) return missing;
  if (endedAt(row, now)) return ended;
  if (row.version !== seen) return await useAnswer(ctx, row);
  if (row.lease_id && (row.lease_until ?? 0) > now) {
    return {
      ok: false,
      reason: "busy",
      message: "Another turn is renewing this Claude sign-in.",
      retryMs: Math.max(500, Math.min(2_000, (row.lease_until ?? now) - now)),
    };
  }
  const lease = crypto.randomUUID().replaceAll("-", "");
  ctx.db.run(
    `UPDATE engine_claude_cloud_files SET lease_id = ?, lease_until = ?, lease_holder = ?
       WHERE key = ? AND version = ?`,
    lease,
    now + CLOUD_CLAUDE_LOGIN_LEASE_MS,
    holder,
    key,
    row.version,
  );
  log("lease_granted", {
    key: key.slice(0, 8),
    version: row.version,
    holder,
    ...(row.lease_id ? { tookOverFrom: row.lease_holder } : {}),
  });
  return {
    ok: true,
    version: row.version,
    lease,
    credentials: await unseal(ctx, key, row.sealed),
    expiresAt: row.expires_at,
  };
};

const parseCredentials = (credentials: string): void => {
  if (credentials.length > MAX_CREDENTIALS || !claudeCredentialsOf(credentials)) {
    throw new RpcError("BAD_REQUEST", "That isn't a Claude Code credentials file.");
  }
};

const COMMIT_COMPARISONS = 4;

/**
 * A renewal from a turn that no longer holds the lease (its lease ran out and
 * was taken over, or a killed turn's renewal handed in later by the next turn
 * in its container) is taken whenever Claude Code renewed it later than the
 * stored copy: once Anthropic renewed it, it holds the only live refresh
 * token, whether or not the turn that took over has already found the stored
 * one refused. It also ends any lease taken since, so that lease's holder
 * can't overwrite it with a copy renewed from the spent token.
 *
 * Comparing awaits decryption, so another commit (such as the new holder's
 * ended copy) can land meanwhile; the renewal is then compared again with what
 * that commit stored. `lost` (on which the turn deletes its kept renewal) is
 * answered only once the copy it was compared with is still the stored one;
 * a row that keeps changing gets `busy`, so the turn hands it in again.
 */
export const claudeCloudLoginCommit = async (
  ctx: OwnerContext,
  key: string,
  lease: string,
  credentials: string,
  holder: string,
): Promise<CloudClaudeLoginAnswer> => {
  parseCredentials(credentials);
  const sealed = await seal(ctx, key, credentials);
  for (let comparison = 0; comparison < COMMIT_COMPARISONS; comparison += 1) {
    const stored = fileOf(ctx.db, key);
    const rescues =
      stored !== null &&
      stored.lease_id !== lease &&
      renewedLater(credentials, await unseal(ctx, key, stored.sealed));
    const row = fileOf(ctx.db, key);
    if (row && row.version !== stored?.version) continue;
    if (!row || (row.lease_id !== lease && !rescues)) {
      log("commit_lost", { key: key.slice(0, 8), holder, current: row?.lease_holder ?? null });
      return { ok: false, reason: "lost", message: "This turn no longer holds the Claude sign-in's lease." };
    }
    const now = Date.now();
    const health = healthOf(credentials);
    ctx.db.run(
      `UPDATE engine_claude_cloud_files SET sealed = ?, version = version + 1, expires_at = ?, ends_at = ?,
         ended = ?, from_archive = 0, lease_id = NULL, lease_until = NULL, lease_holder = NULL,
         renewals = renewals + 1, renewed_at = ?, renewed_by = ?, updated_at = ?
       WHERE key = ? AND version = ?`,
      sealed,
      health.expiresAt,
      health.endsAt,
      health.ended ? 1 : 0,
      now,
      holder,
      now,
      key,
      row.version,
    );
    log("renewed", {
      key: key.slice(0, 8),
      version: row.version + 1,
      holder,
      ended: health.ended,
      ...(rescues ? { rescued: true, overLease: row.lease_holder } : {}),
    });
    await dropArchiveWhenDone(ctx).catch(() => undefined);
    if (health.ended) return ended;
    const file = claudeUseCopy(credentials);
    return file
      ? { ok: true, version: row.version + 1, file, expiresAt: health.expiresAt }
      : { ok: false, reason: "unavailable", message: "The renewed Claude sign-in is unreadable." };
  }
  log("commit_contended", { key: key.slice(0, 8), holder });
  return {
    ok: false,
    reason: "busy",
    message: "The Claude sign-in kept changing while this renewal was compared.",
    retryMs: 1_000,
  };
};

export const claudeCloudLoginRelease = (ctx: OwnerContext, key: string, lease: string): CloudClaudeLoginAnswer => {
  ctx.db.run(
    `UPDATE engine_claude_cloud_files SET lease_id = NULL, lease_until = NULL, lease_holder = NULL
       WHERE key = ? AND lease_id = ?`,
    key,
    lease,
  );
  log("lease_released", { key: key.slice(0, 8) });
  return { ok: true, released: true };
};

/** The stored login's access token while it has a minute left, for reading the account's profile; else null. */
export const claudeCloudAccessToken = async (ctx: OwnerContext, key: string): Promise<string | null> => {
  await takeArchive(ctx);
  const row = fileOf(ctx.db, key);
  const now = Date.now();
  if (!row || endedAt(row, now) || (row.expires_at ?? 0) <= now + 60_000) return null;
  const token = claudeCredentialsOf(await unseal(ctx, key, row.sealed).catch(() => ""))?.oauth.accessToken;
  return typeof token === "string" && token ? token : null;
};

/** A new sign-in replaces only its own account's copy. */
export const storeClaudeCloudSignIn = async (ctx: OwnerContext, key: string, credentials: string): Promise<void> => {
  parseCredentials(credentials);
  await takeArchive(ctx);
  const sealed = await seal(ctx, key, credentials);
  const health = healthOf(credentials);
  const now = Date.now();
  ctx.db.run(
    `INSERT INTO engine_claude_cloud_files
       (key, sealed, version, expires_at, ends_at, ended, from_archive, updated_at)
     VALUES (?, ?, 1, ?, ?, ?, 0, ?)
     ON CONFLICT (key) DO UPDATE SET sealed = excluded.sealed, version = version + 1,
       expires_at = excluded.expires_at, ends_at = excluded.ends_at, ended = excluded.ended,
       from_archive = 0, lease_id = NULL, lease_until = NULL, lease_holder = NULL,
       updated_at = excluded.updated_at`,
    key,
    sealed,
    health.expiresAt,
    health.endsAt,
    health.ended ? 1 : 0,
    now,
  );
  log("signed_in", { key: key.slice(0, 8) });
  await dropArchiveWhenDone(ctx).catch(() => undefined);
};

/** Removes only this account's copy and hands it back once, for Claude Code's own sign-out. */
export const takeClaudeCloudSignOut = async (ctx: OwnerContext, key: string): Promise<string | null> => {
  await takeArchive(ctx);
  const row = fileOf(ctx.db, key);
  if (!row) return null;
  ctx.db.run("DELETE FROM engine_claude_cloud_files WHERE key = ?", key);
  log("signed_out", { key: key.slice(0, 8), version: row.version });
  await dropArchiveWhenDone(ctx).catch(() => undefined);
  return await unseal(ctx, key, row.sealed).catch(() => null);
};

export const claudeCloudLoginHealth = (db: OwnerDbReader): Map<string, { endsAt: number | null; ended: boolean }> =>
  new Map(
    db
      .all<{ key: string; ends_at: number | null; ended: number }>(
        "SELECT key, ends_at, ended FROM engine_claude_cloud_files",
      )
      .map((row) => [row.key, { endsAt: row.ends_at, ended: endedAt(row, Date.now()) }]),
  );

export const purgeClaudeCloudLogins = async (ctx: OwnerContext): Promise<void> => {
  ctx.db.run("DELETE FROM engine_claude_cloud_files");
  ctx.db.run("DELETE FROM engine_claude_cloud_archive");
  await bucketOf(ctx.env)?.delete(await archiveKey(ctx.ownerId));
};

const FAIL_NEXT_KEY = "claude-cloud-login-fail-next";

type FailNext = { count: number; as: "outdated" | "error"; only?: string };

/**
 * Dev fixture (set through `claudeCloudLoginsDebug`): the next requests (or
 * only the next requests of one action) fail the way a store mid-deploy does.
 */
const failIfAsked = async (ctx: OwnerContext, action: unknown): Promise<void> => {
  const pending = await ctx.storage.get<FailNext>(FAIL_NEXT_KEY);
  if (!pending || (pending.only !== undefined && pending.only !== action)) return;
  if (pending.count <= 1) await ctx.storage.delete(FAIL_NEXT_KEY);
  else await ctx.storage.put(FAIL_NEXT_KEY, { ...pending, count: pending.count - 1 });
  log("fixture_failed", { as: pending.as, left: pending.count - 1 });
  if (pending.as === "outdated") throw new RpcError("NOT_FOUND", "Unknown internal operation credential:claude.");
  throw new Error("Fixture: the owner's store couldn't answer.");
};

/** The turn broker's requests, from the one container that holds the turn. */
export const serveClaudeCloudLogin = async (ctx: OwnerContext, raw: unknown): Promise<CloudClaudeLoginAnswer> => {
  const args = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const key = args.key;
  const holder = typeof args.holder === "string" ? args.holder.slice(0, 128) : "unknown";
  if (!isCloudClaudeAccountKey(key)) throw new RpcError("BAD_REQUEST", "No Claude account named.");
  await failIfAsked(ctx, args.action);
  if (args.action === "use") return await claudeCloudLoginUse(ctx, key);
  if (args.action === "lease" && typeof args.seen === "number" && Number.isSafeInteger(args.seen)) {
    return await claudeCloudLoginLease(ctx, key, args.seen, holder);
  }
  const lease = typeof args.lease === "string" && /^[0-9a-f]{32}$/u.test(args.lease) ? args.lease : null;
  if (args.action === "commit" && lease && typeof args.credentials === "string") {
    return await claudeCloudLoginCommit(ctx, key, lease, args.credentials, holder);
  }
  if (args.action === "release" && lease) return claudeCloudLoginRelease(ctx, key, lease);
  throw new RpcError("BAD_REQUEST", "Unknown Claude sign-in request.");
};

const fingerprint = async (value: unknown): Promise<string | null> => {
  if (typeof value !== "string" || value.length === 0) return null;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...digest.slice(0, 4)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

const SNAPSHOT_PREFIX = "claude-cloud-login-snapshot:";

const tarEntry = (name: string, text: string, mtime: number): Uint8Array => {
  const body = new TextEncoder().encode(text);
  const header = new Uint8Array(512);
  const put = (at: number, value: string) => header.set(new TextEncoder().encode(value), at);
  put(0, name);
  put(100, "0000600\0");
  put(108, "0000000\0");
  put(116, "0000000\0");
  put(124, `${body.length.toString(8).padStart(11, "0")}\0`);
  put(136, `${Math.floor(mtime / 1000).toString(8).padStart(11, "0")}\0`);
  put(148, "        ");
  put(156, "0");
  put(257, "ustar\0");
  put(263, "00");
  const sum = header.reduce((total, byte) => total + byte, 0);
  put(148, `${sum.toString(8).padStart(6, "0")}\0 `);
  const entry = new Uint8Array(512 + Math.ceil(body.length / 512) * 512);
  entry.set(header, 0);
  entry.set(body, 512);
  return entry;
};

/**
 * Puts the owner back where a deploy of this design finds them: every stored
 * login moved into an old-style archive (the `key` one with its access token
 * ending `expiresInMs` from now) and no row or archive marker left, so the
 * next request imports the archive again.
 */
const resetToArchive = async (ctx: OwnerContext, key: string, expiresInMs: number) => {
  const bucket = bucketOf(ctx.env);
  if (!bucket) throw new RpcError("UNAVAILABLE", "No backup bucket.");
  const rows = ctx.db.all<FileRow>(`SELECT ${FILE_COLUMNS} FROM engine_claude_cloud_files`);
  if (rows.some((row) => row.lease_id && (row.lease_until ?? 0) > Date.now())) {
    throw new RpcError("CONFLICT", "A login is leased.");
  }
  const now = Date.now();
  const folder = CLOUD_CLAUDE_ACCOUNTS_ROOT.split("/").pop();
  const parts: Uint8Array[] = [];
  for (const row of rows) {
    const parsed = claudeCredentialsOf(await unseal(ctx, row.key, row.sealed));
    if (!parsed) throw new RpcError("UNAVAILABLE", "Unreadable login.");
    const text =
      row.key === key
        ? JSON.stringify({ ...parsed.whole, claudeAiOauth: { ...parsed.oauth, expiresAt: now + expiresInMs } })
        : JSON.stringify(parsed.whole);
    parts.push(tarEntry(`${folder}/${row.key}/.credentials.json`, text, now));
  }
  parts.push(new Uint8Array(1024));
  const tar = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    tar.set(part, at);
    at += part.length;
  }
  const gzipped = await new Response(
    new Response(tar).body?.pipeThrough(new CompressionStream("gzip")) ?? null,
  ).arrayBuffer();
  await bucket.put(await archiveKey(ctx.ownerId), gzipped);
  ctx.db.run("DELETE FROM engine_claude_cloud_files");
  ctx.db.run("DELETE FROM engine_claude_cloud_archive");
  return { ok: true, archived: rows.length, expiresAt: now + expiresInMs };
};

/**
 * Dev test accounts only (the admin route checks): what the store holds, with
 * no token (only short fingerprints, to tell renewals apart), and fixtures to
 * prove renewal: `age` moves the stored access token's end, `snapshot` keeps
 * the current copy aside and `offerSnapshot` offers it back as a rival copy;
 * `failNext` (optionally `only` one action) and `resetToArchive` recreate what
 * a deploy puts a turn through; `takeLease` takes the lease over the way a
 * turn in another container does once a vanished holder's lease runs out.
 */
export const claudeCloudLoginsDebug = async (ctx: OwnerContext, raw: unknown): Promise<unknown> => {
  const args = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  if (args.action === "failNext") {
    const count = typeof args.count === "number" && Number.isSafeInteger(args.count) ? args.count : 0;
    const only = ["use", "lease", "commit", "release"].find((action) => action === args.only);
    if (count <= 0) await ctx.storage.delete(FAIL_NEXT_KEY);
    else {
      await ctx.storage.put(FAIL_NEXT_KEY, {
        count,
        as: args.as === "outdated" ? "outdated" : "error",
        ...(only ? { only } : {}),
      } satisfies FailNext);
    }
    return { ok: true, count, ...(only ? { only } : {}) };
  }
  if (args.action === "resetToArchive") {
    const expiresInMs = typeof args.expiresInMs === "number" ? args.expiresInMs : NaN;
    if (!isCloudClaudeAccountKey(args.key) || !Number.isSafeInteger(expiresInMs)) {
      throw new RpcError("BAD_REQUEST", "Need key and expiresInMs.");
    }
    return await resetToArchive(ctx, args.key, expiresInMs);
  }
  await takeArchive(ctx);
  const key = isCloudClaudeAccountKey(args.key) ? args.key : null;
  if (args.action === "inspect") {
    const rows = ctx.db.all<FileRow>(`SELECT ${FILE_COLUMNS} FROM engine_claude_cloud_files`);
    return {
      archive: ctx.db.one("SELECT etag, taken_at FROM engine_claude_cloud_archive WHERE id = 1"),
      logins: await Promise.all(
        rows.map(async (row) => {
          const oauth = claudeCredentialsOf(await unseal(ctx, row.key, row.sealed))?.oauth ?? {};
          return {
            key: row.key,
            version: row.version,
            expiresAt: row.expires_at,
            endsAt: row.ends_at,
            ended: row.ended === 1,
            fromArchive: row.from_archive === 1,
            lease: row.lease_id ? { holder: row.lease_holder, until: row.lease_until } : null,
            renewals: row.renewals,
            renewedAt: row.renewed_at,
            renewedBy: row.renewed_by,
            accessToken: await fingerprint(oauth.accessToken),
            refreshToken: await fingerprint(oauth.refreshToken),
          };
        }),
      ),
    };
  }
  if (!key) throw new RpcError("BAD_REQUEST", "Need key.");
  const row = fileOf(ctx.db, key);
  if (!row) throw new RpcError("NOT_FOUND", "No such login.");
  if (args.action === "snapshot") {
    await ctx.storage.put(`${SNAPSHOT_PREFIX}${key}`, row.sealed);
    return { ok: true, version: row.version };
  }
  if (args.action === "offerSnapshot") {
    const sealed = await ctx.storage.get<string>(`${SNAPSHOT_PREFIX}${key}`);
    if (!sealed) throw new RpcError("NOT_FOUND", "No snapshot.");
    return { adopted: await adoptIfRenewedLater(ctx, key, await unseal(ctx, key, sealed), "snapshot") };
  }
  if (args.action === "takeLease") {
    // What a turn in another container does once a vanished holder's lease
    // runs out: it takes the lease over (and would renew from the stored copy).
    const lease = crypto.randomUUID().replaceAll("-", "");
    ctx.db.run(
      `UPDATE engine_claude_cloud_files SET lease_id = ?, lease_until = ?, lease_holder = ? WHERE key = ?`,
      lease,
      Date.now() + CLOUD_CLAUDE_LOGIN_LEASE_MS,
      "fixture-takeover",
      key,
    );
    log("lease_granted", { key: key.slice(0, 8), version: row.version, holder: "fixture-takeover", tookOverFrom: row.lease_holder });
    return { ok: true, version: row.version, tookOverFrom: row.lease_holder };
  }
  if (args.action === "age") {
    const expiresInMs = typeof args.expiresInMs === "number" ? args.expiresInMs : NaN;
    if (!Number.isSafeInteger(expiresInMs)) throw new RpcError("BAD_REQUEST", "Need expiresInMs.");
    const parsed = claudeCredentialsOf(await unseal(ctx, key, row.sealed));
    if (!parsed) throw new RpcError("UNAVAILABLE", "Unreadable login.");
    const expiresAt = Date.now() + expiresInMs;
    const aged = JSON.stringify({ ...parsed.whole, claudeAiOauth: { ...parsed.oauth, expiresAt } });
    const sealed = await seal(ctx, key, aged);
    ctx.db.run(
      `UPDATE engine_claude_cloud_files SET sealed = ?, expires_at = ?, version = version + 1, updated_at = ?
         WHERE key = ? AND version = ?`,
      sealed,
      expiresAt,
      Date.now(),
      key,
      row.version,
    );
    return { ok: true, version: row.version + 1, expiresAt };
  }
  throw new RpcError("BAD_REQUEST", "Unknown action.");
};
