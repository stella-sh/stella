import { ANON_TRIAL_SUBJECT_PREFIX } from "@stella/contracts/anon-trial";
import { SOCIAL_LIMITS, type SocialAttachment, type SocialCalls } from "@stella/contracts/backend/social";
import { presignR2Url, copyR2Object, r2Signer, type R2Signer } from "../../r2-presign.js";
import { fetchLinkPreview, firstLink } from "../../social/link-preview.js";
import {
  deletePictures,
  pictureIdOfUrl,
  PICTURE_MAX_SOURCE_BYTES,
  PictureRejected,
  REPLACED_PICTURE_GRACE_MS,
  sniffImage,
  SOCIAL_INLINE_IMAGE_TYPES,
  storePicture,
} from "../../social/pictures.js";
import { base32OfDigest, randomBase32, socialAttachmentKey, SOCIAL_NO_THUMB_SUFFIX, SOCIAL_THUMB_SUFFIX } from "../../social/protocol.js";
import { RpcError } from "../errors.js";
import type { OwnerContext } from "../registry.js";
import { getFile, normalizeDrivePath, PERSONAL_DRIVE_SPACE } from "./drive.js";
import {
  conversationRef,
  hubStub,
  hubValue,
  limit,
  pictureUrl,
  readMe,
  requireWriter,
  requireMe,
  socialFileHooks,
  socialSendHooks,
  socialToolRefusal,
  type SealedAttachment,
} from "./social-core.js";

type Args<K extends keyof SocialCalls> = SocialCalls[K]["args"];
type Result<K extends keyof SocialCalls> = SocialCalls[K]["result"];

const MIN = 60_000;
const HOUR = 60 * MIN;
const STAGING_TTL_MS = 24 * HOUR;
const SEALED_KEEP_MS = 24 * HOUR;
const UPLOAD_URL_SECONDS = 60 * 60;
const DOWNLOAD_URL_SECONDS = 2 * 60 * 60;
const DOWNLOAD_URL_STEP_MS = 30 * MIN;
const PENDING_MAX = 200;
const SNIFF_BYTES = 256 * 1024;
const SWEEP_JOB = "social.filesSweep";
const LINK_PREVIEW_JOB = "social.linkPreview";

export const ATTACHMENT_ID_PATTERN = /^f[a-z2-7]{25}$/u;

export const SOCIAL_FILES_MIGRATION = {
  id: "social.2-uploads",
  statements: [
    `CREATE TABLE social_files (
       attachment_id TEXT PRIMARY KEY, hub_id TEXT, staging_key TEXT, name TEXT NOT NULL, content_type TEXT NOT NULL,
       bytes INTEGER NOT NULL, width INTEGER, height INTEGER, state TEXT NOT NULL DEFAULT 'pending', client_id TEXT,
       sealed_json TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
    `CREATE INDEX social_files_expires ON social_files (expires_at)`,
    `CREATE TABLE social_pictures (picture_id TEXT PRIMARY KEY, use TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  ],
};

/** What this account sent into Messages, by size, so its sent files have a ceiling. */
export const SOCIAL_SENT_BYTES_MIGRATION = {
  id: "social.10-sent-bytes",
  statements: [`CREATE TABLE social_sent_bytes (at INTEGER NOT NULL, bytes INTEGER NOT NULL)`, `CREATE INDEX social_sent_bytes_at ON social_sent_bytes (at)`],
};

/**
 * Sent files stay with their conversations, so how much an account may send is bounded: far above anyone sharing
 * photos and documents with friends, well below using Messages as free bulk storage.
 */
export const SENT_BYTES_BUDGETS = [
  { windowMs: 24 * HOUR, bytes: 10 * 1024 ** 3, label: "today" },
  { windowMs: 30 * 24 * HOUR, bytes: 50 * 1024 ** 3, label: "this month" },
] as const;

const sentWithin = (ctx: Pick<OwnerContext, "db">, since: number): number =>
  ctx.db.one<{ n: number }>("SELECT COALESCE(SUM(bytes), 0) AS n FROM social_sent_bytes WHERE at > ?", since)?.n ?? 0;

/** Refuses a file that would take this account past a sent-files budget. */
const guardSentBytes = (ctx: Pick<OwnerContext, "db" | "now">, adding: number): void => {
  for (const budget of SENT_BYTES_BUDGETS) {
    if (sentWithin(ctx, ctx.now - budget.windowMs) + adding > budget.bytes) {
      throw new RpcError("RATE_LIMITED", `You've sent ${Math.round(budget.bytes / 1024 ** 3)} GB of files in Messages ${budget.label}, the most an account can. Try again later.`, {
        reason: "social_sent_bytes",
      });
    }
  }
};

const recordSentBytes = (ctx: Pick<OwnerContext, "db" | "now">, bytes: number): void => {
  ctx.db.run("DELETE FROM social_sent_bytes WHERE at <= ?", ctx.now - SENT_BYTES_BUDGETS[SENT_BYTES_BUDGETS.length - 1]!.windowMs);
  ctx.db.run("INSERT INTO social_sent_bytes (at, bytes) VALUES (?, ?)", ctx.now, bytes);
};

type FileState = "pending" | "sealing" | "sealed" | "picture";

type FileRow = {
  attachment_id: string;
  hub_id: string | null;
  staging_key: string | null;
  name: string;
  content_type: string;
  bytes: number;
  width: number | null;
  height: number | null;
  state: FileState;
  client_id: string | null;
  sealed_json: string | null;
  created_at: number;
  expires_at: number;
};

export type PictureUse = "profile" | "group" | "community";

const bucketOf = (ctx: Pick<OwnerContext, "env">): R2Bucket => {
  if (!ctx.env.DRIVE) throw new RpcError("UNAVAILABLE", "Files in Messages aren't available right now.");
  return ctx.env.DRIVE;
};

const signerOf = (ctx: Pick<OwnerContext, "env">): R2Signer => {
  const signer = r2Signer(ctx.env, ctx.env.R2_DRIVE_BUCKET);
  if (!signer) throw new RpcError("UNAVAILABLE", "Files in Messages aren't available right now.");
  return signer;
};

const stagingKey = (attachmentId: string): string => `social/uploads/${attachmentId}`;
const newAttachmentId = (): string => `f${randomBase32(25)}`;

const fileRow = (ctx: Pick<OwnerContext, "db">, attachmentId: string): FileRow | null =>
  ATTACHMENT_ID_PATTERN.test(attachmentId) ? ctx.db.one<FileRow>("SELECT * FROM social_files WHERE attachment_id = ?", attachmentId) : null;

const cleanName = (raw: string): string => {
  const name = raw
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/gu, "")
    .replace(/[/\\]/gu, "_")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^\.+/u, "");
  return (name || "file").slice(0, 255);
};

const CONTENT_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/u;
const SCRIPTABLE = /(html|xml|svg|script|xsl|wml|flash|java|wasm|^multipart\/|^message\/)/u;
const OCTET = "application/octet-stream";

/**
 * The declared type, unless a browser could run it (HTML, SVG, XML, script…) or it claims to be an image: bytes are an
 * image only when their header says so (`sniffImage`), so a file can never pass as a picture by its declared type.
 */
const declaredType = (raw: string): string => {
  const essence = raw.split(";")[0]!.trim().toLowerCase();
  if (!CONTENT_TYPE.test(essence) || SCRIPTABLE.test(essence)) return OCTET;
  if (essence.startsWith("image/")) return OCTET;
  return essence;
};

const PICTURE_EXTENSIONS: Record<string, readonly string[]> = {
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg", "jpe", "jfif"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
};

/**
 * A picture's name ends in its real type's extension, so whatever saves or opens it by name treats it as the picture it
 * is: a PNG sent as `cat.hta` is kept as `cat.hta.png`. Other files keep their name; their type never says picture.
 */
export const typedName = (name: string, contentType: string): string => {
  const extensions = PICTURE_EXTENSIONS[contentType];
  if (!extensions) return name;
  const ext = /\.([^.]+)$/u.exec(name)?.[1]?.toLowerCase();
  return ext && extensions.includes(ext) ? name : `${name.slice(0, 250)}.${extensions[0]}`;
};

const inlineDeclared = (raw: string): boolean => SOCIAL_INLINE_IMAGE_TYPES.has(raw.split(";")[0]!.trim().toLowerCase());

const fileTyping = async (
  bucket: R2Bucket,
  key: string,
  declared: string,
  claimed: { width?: number | null; height?: number | null },
): Promise<{ contentType: string; width?: number; height?: number; bytes: number } | null> => {
  const head = await bucket.get(key, { range: { offset: 0, length: SNIFF_BYTES } });
  if (!head) return null;
  const bytes = new Uint8Array(await head.arrayBuffer());
  const sniffed = bytes.byteLength ? sniffImage(bytes) : null;
  if (sniffed) return { contentType: sniffed.contentType, width: sniffed.width, height: sniffed.height, bytes: head.size };
  const contentType = declaredType(declared);
  const sized = /^video\//u.test(contentType) && claimed.width && claimed.height && claimed.width > 0 && claimed.height > 0;
  return { contentType, ...(sized ? { width: claimed.width!, height: claimed.height! } : {}), bytes: head.size };
};

const attachmentOf = (row: Pick<FileRow, "attachment_id" | "name" | "content_type" | "bytes" | "width" | "height">): SocialAttachment => ({
  id: row.attachment_id,
  name: row.name,
  contentType: row.content_type,
  bytes: row.bytes,
  ...(row.width && row.height ? { width: row.width, height: row.height } : {}),
});

const tooBig = (): RpcError =>
  new RpcError("BAD_REQUEST", `Files in Messages can be up to ${Math.round(SOCIAL_LIMITS.attachmentMaxBytes / (1024 * 1024))} MB.`);

/** Keeps the sweep at the earliest time something is due, so a busy account's new uploads don't keep pushing it back. */
const armSweep = (ctx: Pick<OwnerContext, "jobs" | "db">, at: number): void => {
  const queued = ctx.db.one<{ run_at: number }>("SELECT run_at FROM owner_jobs WHERE id = ?", SWEEP_JOB);
  if (queued && queued.run_at > Date.now() && queued.run_at <= at) return;
  ctx.jobs.schedule(SWEEP_JOB, at, {}, { id: SWEEP_JOB });
};

const sendableHub = (ctx: Pick<OwnerContext, "db">, conversationId: string): string => {
  const { hubId, row } = conversationRef(ctx.db, conversationId);
  if (!row) throw new RpcError("NOT_FOUND", "That conversation isn't in your Messages.");
  if (!row.can_send) throw new RpcError("FORBIDDEN", "You can't send messages here anymore.");
  return hubId;
};

const pendingCount = (ctx: Pick<OwnerContext, "db">): number =>
  ctx.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM social_files WHERE state IN ('pending', 'sealing')")?.n ?? 0;

const PENDING_MAX_BYTES = 2 * 1024 * 1024 * 1024;

const guardPending = (ctx: Pick<OwnerContext, "db">, adding = 0): void => {
  if (pendingCount(ctx) >= PENDING_MAX) throw new RpcError("BAD_REQUEST", "Too many files are waiting to be sent. Send or remove some first.");
  const waiting = ctx.db.one<{ n: number }>("SELECT COALESCE(SUM(bytes), 0) AS n FROM social_files WHERE state IN ('pending', 'sealing')")?.n ?? 0;
  if (waiting + adding > PENDING_MAX_BYTES) throw new RpcError("BAD_REQUEST", "Too many large files are waiting to be sent. Send or remove some first.");
};

/** An upload that isn't the size it was declared as is dropped at once rather than kept until the staging sweep. */
const dropMisfit = async (ctx: OwnerContext, bucket: R2Bucket, attachmentId: string, staging: string, name: string): Promise<never> => {
  await bucket.delete(staging).catch(() => undefined);
  ctx.db.run("DELETE FROM social_files WHERE attachment_id = ?", attachmentId);
  throw new RpcError("BAD_REQUEST", `${name} isn't the size it was declared as. Attach it again.`);
};

export const attach = async (ctx: OwnerContext, args: Args<"social.attach">): Promise<Result<"social.attach">> => {
  if (args.conversationId || readMe(ctx.db)) requireWriter(ctx);
  else if (ctx.ownerId.startsWith(ANON_TRIAL_SUBJECT_PREFIX)) throw new RpcError("UNAUTHENTICATED", "Sign in to use Messages.");
  const refusal = await socialToolRefusal(ctx, args.task?.trim() || undefined, "attach", args.conversationId ?? null);
  if (refusal) throw new RpcError("FORBIDDEN", refusal);
  limit(ctx, "attach");
  const hubId = args.conversationId ? sendableHub(ctx, args.conversationId) : null;
  if (args.bytes > SOCIAL_LIMITS.attachmentMaxBytes) throw tooBig();
  if (!hubId) {
    if (!inlineDeclared(args.contentType)) throw new RpcError("BAD_REQUEST", "A picture must be a PNG, JPEG, GIF or WebP image.");
    if (args.bytes > PICTURE_MAX_SOURCE_BYTES) throw new RpcError("BAD_REQUEST", "A picture can be up to 10 MB.");
  }
  guardPending(ctx, args.bytes);
  if (hubId) guardSentBytes(ctx, args.bytes);
  const attachmentId = newAttachmentId();
  const key = stagingKey(attachmentId);
  const contentType = inlineDeclared(args.contentType) ? args.contentType.split(";")[0]!.trim().toLowerCase() : declaredType(args.contentType);
  const now = ctx.now;
  const uploadUrl = await presignR2Url(signerOf(ctx), { method: "PUT", key, expiresInSeconds: UPLOAD_URL_SECONDS, now, contentLength: args.bytes });
  ctx.db.run(
    `INSERT INTO social_files (attachment_id, hub_id, staging_key, name, content_type, bytes, width, height, state, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    attachmentId,
    hubId,
    key,
    cleanName(args.name),
    contentType,
    args.bytes,
    args.width ?? null,
    args.height ?? null,
    now,
    now + STAGING_TTL_MS,
  );
  armSweep(ctx, now + STAGING_TTL_MS);
  return { attachmentId, uploadUrl, headers: { "content-type": contentType }, expiresAt: now + UPLOAD_URL_SECONDS * 1000 };
};

const driveFile = (ctx: OwnerContext, rawPath: string) => {
  let path: string;
  try {
    path = normalizeDrivePath(rawPath.replace(/^\/+/u, ""));
  } catch {
    throw new RpcError("BAD_REQUEST", `"${rawPath.slice(0, 200)}" isn't a Drive path.`);
  }
  const file = getFile(ctx.db, ctx.crew?.space ?? PERSONAL_DRIVE_SPACE, path);
  if (!file) throw new RpcError("NOT_FOUND", `There's no file at ${path} in Drive.`);
  if (file.size_bytes > SOCIAL_LIMITS.attachmentMaxBytes) throw tooBig();
  return { path, file };
};

export const attachDriveFile = async (ctx: OwnerContext, args: Args<"social.attachDriveFile">): Promise<Result<"social.attachDriveFile">> => {
  requireWriter(ctx);
  limit(ctx, "attach");
  const hubId = sendableHub(ctx, args.conversationId);
  guardPending(ctx);
  const { file } = driveFile(ctx, args.path);
  const bucket = bucketOf(ctx);
  const typed = await fileTyping(bucket, file.r2_key, file.content_type, {});
  if (!typed) throw new RpcError("NOT_FOUND", "That Drive file isn't stored in the cloud.");
  if (typed.bytes > SOCIAL_LIMITS.attachmentMaxBytes) throw tooBig();
  const attachmentId = newAttachmentId();
  const key = stagingKey(attachmentId);
  await copyR2Object(signerOf(ctx), { from: file.r2_key, to: key, contentType: typed.contentType });
  const now = Date.now();
  const row: FileRow = {
    attachment_id: attachmentId,
    hub_id: hubId,
    staging_key: key,
    name: typedName(cleanName(file.name || file.path.split("/").pop() || "file"), typed.contentType),
    content_type: typed.contentType,
    bytes: typed.bytes,
    width: typed.width ?? null,
    height: typed.height ?? null,
    state: "pending",
    client_id: null,
    sealed_json: null,
    created_at: now,
    expires_at: now + STAGING_TTL_MS,
  };
  ctx.db.run(
    `INSERT INTO social_files (attachment_id, hub_id, staging_key, name, content_type, bytes, width, height, state, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    row.attachment_id,
    row.hub_id,
    row.staging_key,
    row.name,
    row.content_type,
    row.bytes,
    row.width,
    row.height,
    row.created_at,
    row.expires_at,
  );
  armSweep(ctx, row.expires_at);
  return attachmentOf(row);
};

const sealedOf = (row: FileRow): SealedAttachment | null => {
  if (!row.sealed_json) return null;
  try {
    return JSON.parse(row.sealed_json) as SealedAttachment;
  } catch {
    return null;
  }
};

const notReady = (): RpcError => new RpcError("BAD_REQUEST", "One of the files isn't ready to send here. Attach it again.");

/** Whether the file went into a message in the hub; true when the hub can't say, so nothing posted is ever dropped. */
const postedInHub = async (ctx: OwnerContext, hubId: string, attachmentId: string): Promise<boolean> => {
  const found = await hubStub(ctx.env, hubId).holdsAttachment({ attachmentId }).catch(() => null);
  return !found || !found.ok || found.value;
};

const claim = async (ctx: OwnerContext, attachmentId: string, hubId: string, clientId: string): Promise<{ row: FileRow; done: SealedAttachment | null }> => {
  const row = fileRow(ctx, attachmentId);
  if (!row || row.hub_id !== hubId || row.state === "picture") throw notReady();
  if (row.state === "sealed") {
    const sealed = sealedOf(row);
    if (sealed && row.client_id === clientId) return { row, done: sealed };
    if (sealed && !(await postedInHub(ctx, hubId, attachmentId))) {
      ctx.db.run("UPDATE social_files SET client_id = ? WHERE attachment_id = ? AND state = 'sealed'", clientId, attachmentId);
      return { row, done: sealed };
    }
    throw new RpcError("BAD_REQUEST", "That file was already sent. Attach it again to send it once more.");
  }
  if (row.state === "sealing" && row.client_id !== clientId) throw new RpcError("CONFLICT", "That file is being sent in another message.");
  if (row.state === "pending" && row.expires_at <= ctx.now) throw notReady();
  ctx.db.run("UPDATE social_files SET state = 'sealing', client_id = ? WHERE attachment_id = ?", clientId, attachmentId);
  return { row, done: null };
};

const release = (ctx: OwnerContext, attachmentId: string, clientId: string): void => {
  ctx.db.run("UPDATE social_files SET state = 'pending', client_id = NULL WHERE attachment_id = ? AND state = 'sealing' AND client_id = ?", attachmentId, clientId);
};

const finish = (ctx: OwnerContext, attachmentId: string, sealed: SealedAttachment, clientId: string): void => {
  ctx.db.run(
    `UPDATE social_files SET state = 'sealed', client_id = ?, sealed_json = ?, content_type = ?, bytes = ?, width = ?, height = ?, expires_at = ?
     WHERE attachment_id = ?`,
    clientId,
    JSON.stringify(sealed),
    sealed.contentType,
    sealed.bytes,
    sealed.width ?? null,
    sealed.height ?? null,
    Date.now() + SEALED_KEEP_MS,
    attachmentId,
  );
  armSweep(ctx, Date.now() + SEALED_KEEP_MS);
};

const sealUpload = async (ctx: OwnerContext, hubId: string, attachmentId: string, clientId: string): Promise<SealedAttachment> => {
  const { row, done } = await claim(ctx, attachmentId, hubId, clientId);
  if (done) return done;
  try {
    const bucket = bucketOf(ctx);
    const staging = row.staging_key ?? stagingKey(attachmentId);
    const typed = await fileTyping(bucket, staging, row.content_type, row);
    if (!typed) throw new RpcError("BAD_REQUEST", `${row.name} hasn't finished uploading.`);
    if (typed.bytes > SOCIAL_LIMITS.attachmentMaxBytes || typed.bytes !== row.bytes) await dropMisfit(ctx, bucket, attachmentId, staging, row.name);
    guardSentBytes(ctx, typed.bytes);
    const key = socialAttachmentKey(hubId, attachmentId);
    await copyR2Object(signerOf(ctx), { from: staging, to: key, contentType: typed.contentType });
    recordSentBytes(ctx, typed.bytes);
    const sealed: SealedAttachment = {
      id: attachmentId,
      name: typedName(row.name, typed.contentType),
      contentType: typed.contentType,
      bytes: typed.bytes,
      ...(typed.width && typed.height ? { width: typed.width, height: typed.height } : {}),
      key,
    };
    finish(ctx, attachmentId, sealed, clientId);
    await bucket.delete(staging).catch(() => undefined);
    return sealed;
  } catch (error) {
    release(ctx, attachmentId, clientId);
    throw error;
  }
};

const sealDrive = async (ctx: OwnerContext, hubId: string, rawPath: string, clientId: string): Promise<SealedAttachment> => {
  const { path, file } = driveFile(ctx, rawPath);
  const attachmentId = `f${await base32OfDigest(`social-drive:${hubId}:${clientId}:${path}`, 25)}`;
  const existing = fileRow(ctx, attachmentId);
  if (existing?.state === "sealed" && existing.hub_id === hubId) {
    const sealed = sealedOf(existing);
    if (sealed) return sealed;
  }
  const bucket = bucketOf(ctx);
  const typed = await fileTyping(bucket, file.r2_key, file.content_type, {});
  if (!typed) throw new RpcError("NOT_FOUND", `${path} isn't stored in the cloud.`);
  if (typed.bytes > SOCIAL_LIMITS.attachmentMaxBytes) throw tooBig();
  guardSentBytes(ctx, typed.bytes);
  const key = socialAttachmentKey(hubId, attachmentId);
  await copyR2Object(signerOf(ctx), { from: file.r2_key, to: key, contentType: typed.contentType });
  recordSentBytes(ctx, typed.bytes);
  const sealed: SealedAttachment = {
    id: attachmentId,
    name: typedName(cleanName(file.name || path.split("/").pop() || "file"), typed.contentType),
    contentType: typed.contentType,
    bytes: typed.bytes,
    ...(typed.width && typed.height ? { width: typed.width, height: typed.height } : {}),
    key,
  };
  const now = Date.now();
  ctx.db.run(
    `INSERT OR REPLACE INTO social_files (attachment_id, hub_id, staging_key, name, content_type, bytes, width, height, state, client_id, sealed_json, created_at, expires_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'sealed', ?, ?, ?, ?)`,
    attachmentId,
    hubId,
    sealed.name,
    sealed.contentType,
    sealed.bytes,
    sealed.width ?? null,
    sealed.height ?? null,
    clientId,
    JSON.stringify(sealed),
    now,
    now + SEALED_KEEP_MS,
  );
  armSweep(ctx, now + SEALED_KEEP_MS);
  return sealed;
};

const seal = async (
  ctx: OwnerContext,
  input: { hubId: string; attachmentIds: string[]; drivePaths: string[]; clientId: string },
): Promise<SealedAttachment[]> => {
  if (new Set(input.attachmentIds).size !== input.attachmentIds.length) throw new RpcError("BAD_REQUEST", "The same file is attached twice.");
  if (input.attachmentIds.length + input.drivePaths.length > SOCIAL_LIMITS.attachmentsPerMessage) {
    throw new RpcError("BAD_REQUEST", `A message can carry at most ${SOCIAL_LIMITS.attachmentsPerMessage} files.`);
  }
  const settled = await Promise.allSettled([
    ...input.attachmentIds.map((id) => sealUpload(ctx, input.hubId, id, input.clientId)),
    ...input.drivePaths.map((path) => sealDrive(ctx, input.hubId, path, input.clientId)),
  ]);
  const failed = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failed) throw failed.reason;
  return settled.map((result) => (result as PromiseFulfilledResult<SealedAttachment>).value);
};

const inlineDisposition = (name: string, inline: boolean): string => {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/gu, "_") || "file";
  const encoded = encodeURIComponent(name).replace(/['()*]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${inline ? "inline" : "attachment"}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
};

export const attachmentUrl = async (ctx: OwnerContext, args: Args<"social.attachmentUrl">): Promise<Result<"social.attachmentUrl">> => {
  const me = requireMe(ctx);
  if (!ATTACHMENT_ID_PATTERN.test(args.attachmentId)) throw new RpcError("NOT_FOUND", "That file isn't in this conversation.");
  const { hubId } = conversationRef(ctx.db, args.conversationId);
  const file = await hubValue(hubStub(ctx.env, hubId).attachment({ personId: me.person_id, attachmentId: args.attachmentId }));
  if (file.key !== socialAttachmentKey(hubId, args.attachmentId)) throw new RpcError("NOT_FOUND", "That file isn't in this conversation.");
  const signedAt = Math.floor(ctx.now / DOWNLOAD_URL_STEP_MS) * DOWNLOAD_URL_STEP_MS;
  const thumb = args.variant === "thumb" ? await thumbnailOf(ctx, file) : null;
  const url = await presignR2Url(signerOf(ctx), {
    method: "GET",
    key: thumb ?? file.key,
    expiresInSeconds: DOWNLOAD_URL_SECONDS,
    now: signedAt,
    contentDisposition: inlineDisposition(thumb ? `${file.name.replace(/\.[^.]*$/u, "")}.webp` : file.name, thumb !== null || SOCIAL_INLINE_IMAGE_TYPES.has(file.contentType)),
  });
  return { url, expiresAt: signedAt + DOWNLOAD_URL_SECONDS * 1000, ...(args.variant ? { variant: thumb ? ("thumb" as const) : ("original" as const) } : {}) };
};

const THUMB_EDGE = 640;
const THUMB_SOURCE_MAX_BYTES = 40 * 1024 * 1024;
const GIF_KEPT_WHOLE_BYTES = 5 * 1024 * 1024;

/** The key of an image attachment's thumbnail, made once on first ask; null when the original should be used instead. */
const thumbnailOf = async (ctx: OwnerContext, file: { key: string; contentType: string; bytes: number }): Promise<string | null> => {
  if (!SOCIAL_INLINE_IMAGE_TYPES.has(file.contentType) || file.bytes > THUMB_SOURCE_MAX_BYTES) return null;
  if (file.contentType === "image/gif" && file.bytes <= GIF_KEPT_WHOLE_BYTES) return null;
  const bucket = bucketOf(ctx);
  const key = `${file.key}${SOCIAL_THUMB_SUFFIX}`;
  const [made, refused] = await Promise.all([bucket.head(key), bucket.head(`${file.key}${SOCIAL_NO_THUMB_SUFFIX}`)]);
  if (made) return key;
  if (refused || !ctx.env.IMAGES) return null;
  const source = await bucket.get(file.key);
  if (!source) return null;
  try {
    const result = await ctx.env.IMAGES.input(source.body)
      .transform({ width: THUMB_EDGE, height: THUMB_EDGE, fit: "scale-down" })
      .output({ format: "image/webp", quality: 80 });
    const bytes = new Uint8Array(await result.response().arrayBuffer());
    await bucket.put(key, bytes, { httpMetadata: { contentType: "image/webp" } });
    return key;
  } catch (error) {
    console.error(JSON.stringify({ event: "social_thumb_failed", message: error instanceof Error ? error.message : String(error) }));
    await bucket.put(`${file.key}${SOCIAL_NO_THUMB_SUFFIX}`, new Uint8Array(0)).catch(() => undefined);
    return null;
  }
};

const sealPicture = async (ctx: OwnerContext, attachmentId: string, use: PictureUse): Promise<string> => {
  requireWriter(ctx);
  const row = fileRow(ctx, attachmentId);
  if (!row) throw new RpcError("NOT_FOUND", "That picture wasn't uploaded. Pick it again.");
  if (row.state === "picture") {
    const done = row.sealed_json ? (JSON.parse(row.sealed_json) as { pictureId: string }) : null;
    if (done) return pictureUrl(ctx.env, done.pictureId);
  }
  if (row.state !== "pending" || !row.staging_key || row.expires_at <= ctx.now) throw new RpcError("BAD_REQUEST", "That picture isn't ready. Pick it again.");
  const bucket = bucketOf(ctx);
  const object = await bucket.get(row.staging_key);
  if (!object) throw new RpcError("BAD_REQUEST", "That picture hasn't finished uploading.");
  if (object.size > PICTURE_MAX_SOURCE_BYTES || object.size !== row.bytes) {
    await object.body.cancel().catch(() => undefined);
    await dropMisfit(ctx, bucket, attachmentId, row.staging_key, "That picture");
  }
  const bytes = new Uint8Array(await object.arrayBuffer());
  let stored: Awaited<ReturnType<typeof storePicture>>;
  try {
    stored = await storePicture(ctx.env, bytes);
  } catch (error) {
    if (error instanceof PictureRejected) throw new RpcError("BAD_REQUEST", error.message);
    throw error;
  }
  const now = Date.now();
  ctx.db.run(
    "UPDATE social_files SET state = 'picture', sealed_json = ?, content_type = ?, bytes = ?, width = ?, height = ?, expires_at = ? WHERE attachment_id = ?",
    JSON.stringify({ pictureId: stored.pictureId }),
    stored.image.contentType,
    stored.bytes,
    stored.image.width,
    stored.image.height,
    now + SEALED_KEEP_MS,
    attachmentId,
  );
  ctx.db.run("INSERT OR REPLACE INTO social_pictures (picture_id, use, created_at) VALUES (?, ?, ?)", stored.pictureId, use, now);
  await bucket.delete(row.staging_key).catch(() => undefined);
  if (use === "profile") armSweep(ctx, now + REPLACED_PICTURE_GRACE_MS);
  return pictureUrl(ctx.env, stored.pictureId);
};

const afterSend = (ctx: OwnerContext, input: { hubId: string; channelId: string; seq: number; text: string }): void => {
  const link = firstLink(input.text);
  const me = readMe(ctx.db);
  if (!link || !me) return;
  ctx.jobs.schedule(
    LINK_PREVIEW_JOB,
    ctx.now,
    { hubId: input.hubId, channelId: input.channelId, seq: input.seq, link, personId: me.person_id },
    { id: `${LINK_PREVIEW_JOB}:${input.hubId}:${input.channelId}:${input.seq}` },
  );
};

const hostOf = (value: unknown): string | null => {
  if (typeof value !== "string" || !value) return null;
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
};

const ownHosts = (env: Cloudflare.Env): string[] => {
  const vars = env as unknown as Record<string, unknown>;
  return [vars.CLOUD_BUILDER_PUBLIC_URL, vars.MODEL_GATEWAY_URL, vars.STELLA_AUTH_URL].map(hostOf).filter((host): host is string => Boolean(host));
};

const IMAGE_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

const runLinkPreview = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const input = payload as { hubId?: unknown; channelId?: unknown; seq?: unknown; link?: unknown; personId?: unknown };
  if (typeof input.hubId !== "string" || typeof input.channelId !== "string" || typeof input.seq !== "number" || typeof input.link !== "string" || typeof input.personId !== "string") return;
  const me = readMe(ctx.db);
  if (!me || me.person_id !== input.personId) return;
  const fetched = await fetchLinkPreview(ctx.env, input.link, { ownHosts: ownHosts(ctx.env) });
  if (!fetched) return;
  let image: SealedAttachment | null = null;
  if (fetched.image && ctx.env.DRIVE) {
    const id = newAttachmentId();
    const key = socialAttachmentKey(input.hubId, id);
    const contentType = fetched.image.image.contentType;
    await ctx.env.DRIVE.put(key, fetched.image.bytes, { httpMetadata: { contentType } });
    image = {
      id,
      name: `preview.${IMAGE_EXT[contentType] ?? "img"}`,
      contentType,
      bytes: fetched.image.bytes.byteLength,
      width: fetched.image.image.width,
      height: fetched.image.image.height,
      key,
    };
  }
  const result = await hubStub(ctx.env, input.hubId)
    .setLinkPreview({
      personId: input.personId,
      channelId: input.channelId,
      seq: input.seq,
      preview: { ...fetched.preview, imageAttachmentId: image?.id ?? null },
      image,
    })
    .catch(() => null);
  if ((!result || !result.ok) && image && ctx.env.DRIVE) await ctx.env.DRIVE.delete(image.key).catch(() => undefined);
};

const runSweep = async (ctx: OwnerContext): Promise<void> => {
  const now = Date.now();
  const bucket = ctx.env.DRIVE;
  const expired = ctx.db.all<{ attachment_id: string; staging_key: string | null; state: FileState; hub_id: string | null }>(
    "SELECT attachment_id, staging_key, state, hub_id FROM social_files WHERE expires_at <= ? AND state <> 'sealing' ORDER BY expires_at LIMIT 500",
    now,
  );
  const keys = expired.filter((row) => row.state === "pending" && row.staging_key).map((row) => row.staging_key!);
  // A file is copied into its conversation before the message goes to the hub; when that send failed and was never
  // retried, the copy belongs to no message. The hub is asked rather than trusted from here (a retry may have landed).
  for (const row of expired.filter((entry) => entry.state === "sealed" && entry.hub_id)) {
    if (await postedInHub(ctx, row.hub_id!, row.attachment_id)) continue;
    const key = socialAttachmentKey(row.hub_id!, row.attachment_id);
    keys.push(key, `${key}${SOCIAL_THUMB_SUFFIX}`, `${key}${SOCIAL_NO_THUMB_SUFFIX}`);
  }
  if (keys.length && bucket) await bucket.delete(keys);
  for (const row of expired) ctx.db.run("DELETE FROM social_files WHERE attachment_id = ?", row.attachment_id);
  const stuck = ctx.db.all<{ attachment_id: string }>("SELECT attachment_id FROM social_files WHERE state = 'sealing' AND expires_at <= ?", now);
  for (const row of stuck) ctx.db.run("UPDATE social_files SET state = 'pending', client_id = NULL WHERE attachment_id = ?", row.attachment_id);
  const current = pictureIdOfUrl(readMe(ctx.db)?.picture_url);
  const replaced = ctx.db
    .all<{ picture_id: string }>("SELECT picture_id FROM social_pictures WHERE use = 'profile' AND created_at <= ?", now - REPLACED_PICTURE_GRACE_MS)
    .map((row) => row.picture_id)
    .filter((id) => id !== current);
  if (replaced.length) {
    await deletePictures(ctx.env, replaced);
    for (const id of replaced) ctx.db.run("DELETE FROM social_pictures WHERE picture_id = ?", id);
  }
  const next = ctx.db.one<{ at: number | null }>("SELECT MIN(expires_at) AS at FROM social_files")?.at ?? null;
  const youngProfile = ctx.db.one<{ at: number | null }>(
    "SELECT MIN(created_at) AS at FROM social_pictures WHERE use = 'profile' AND picture_id <> ?",
    current ?? "",
  )?.at;
  const candidates = [next, youngProfile ? youngProfile + REPLACED_PICTURE_GRACE_MS : null].filter((at): at is number => at !== null);
  if (expired.length === 500) candidates.push(now);
  if (candidates.length) armSweep(ctx, Math.max(now + 1_000, Math.min(...candidates)));
};

export const socialFilesJobs = {
  [SWEEP_JOB]: { run: (ctx: OwnerContext) => runSweep(ctx), maxAttempts: 50 },
  [LINK_PREVIEW_JOB]: { run: runLinkPreview, maxAttempts: 2 },
};

/** Account reset or deletion: unsent uploads and the person's own profile pictures go; what was sent stays with its conversation. */
export const purgeSocialFiles = async (ctx: OwnerContext): Promise<void> => {
  const bucket = ctx.env.DRIVE;
  const staged = ctx.db.all<{ staging_key: string | null }>("SELECT staging_key FROM social_files WHERE state IN ('pending', 'sealing')");
  const keys = staged.map((row) => row.staging_key).filter((key): key is string => Boolean(key));
  for (let index = 0; bucket && index < keys.length; index += 1_000) await bucket.delete(keys.slice(index, index + 1_000));
  const pictures = ctx.db.all<{ picture_id: string }>("SELECT picture_id FROM social_pictures WHERE use = 'profile'").map((row) => row.picture_id);
  const current = pictureIdOfUrl(readMe(ctx.db)?.picture_url);
  if (current && !pictures.includes(current)) pictures.push(current);
  for (let index = 0; index < pictures.length; index += 1_000) await deletePictures(ctx.env, pictures.slice(index, index + 1_000));
  ctx.db.run("DELETE FROM social_files");
  ctx.db.run("DELETE FROM social_pictures");
};

socialSendHooks.seal = seal;
socialSendHooks.afterSend = afterSend;
socialFileHooks.sealPicture = sealPicture;