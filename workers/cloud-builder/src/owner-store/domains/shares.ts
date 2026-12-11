import {
  parseShareDocument,
  SHARE_CANVAS_PATTERN,
  SHARE_DOCUMENT_MAX_CHARS,
  shareDocumentId,
  SHARE_MAX_DRIVE_ASSET_BYTES,
  SHARE_MAX_DRIVE_HTML_BYTES,
  SHARE_MAX_HTML_BYTES,
  SHARE_MAX_TITLE_CHARS,
  type PublishedShare,
  type SavedCanvasShare,
  type SavedDriveDocumentShare,
  type SharedFileLink,
  type ShareDocument,
  type ShareLink,
  type ShareVisibility,
} from "@stella/contracts/backend/shares";
import {
  buildCanvasShareUrl,
  buildFileShareUrl,
  readCanvasShareBaseUrl,
} from "@stella/contracts/canvas-share";
import { indexedViewKind, VIEW_INDEX_ID_PATTERN, type IndexedViewSource } from "@stella/contracts/backend/view-index";
import { VIEW_SHARE_KIND, type SharedViewPayload } from "@stella/contracts/view-share";
import {
  isDocumentFolderAsset,
  relativeHtmlAssetPaths,
  resolveRelativeHtmlAsset,
} from "@stella/contracts/html-relative-assets";
import {
  CANVAS_VIEW_GRANT_PARAM,
  CANVAS_VIEW_GRANT_TTL_MS,
  canvasOwnerTag,
  signCanvasViewToken,
} from "../../../../shared/canvas-view-grant.js";
import { empty, literal, object, optional, string } from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import { getFile, normalizeDrivePath, PERSONAL_DRIVE_SPACE } from "./drive.js";
import type { OwnerContext, OwnerDbReader, OwnerDomain } from "../registry.js";

const SHARE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const LIST_LIMIT = 100;
const PURGE_BATCH = 1_000;
const EXPIRE_JOB = "shares.expire";
const RATE_LIMIT = { count: 20, windowMs: 60_000 };
const SAVE_RATE_LIMIT = { count: 60, windowMs: 60_000 };

export const SHARES_MIGRATION = {
  id: "shares.1-init",
  statements: [
    `CREATE TABLE shares (
       slug TEXT PRIMARY KEY,
       title TEXT,
       r2_key TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL
     )`,
  ],
};

export const SHARES_CANVAS_MIGRATION = {
  id: "shares.2-canvas-visibility",
  statements: [
    "ALTER TABLE shares ADD COLUMN canvas TEXT",
    "ALTER TABLE shares ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public'",
    "CREATE UNIQUE INDEX shares_by_canvas ON shares (canvas) WHERE canvas IS NOT NULL",
  ],
};

export const SHARES_FILE_MIGRATION = {
  id: "shares.3-files",
  statements: [
    "ALTER TABLE shares ADD COLUMN file_path TEXT",
    "ALTER TABLE shares ADD COLUMN file_source_key TEXT",
    "CREATE UNIQUE INDEX shares_by_file ON shares (file_path) WHERE file_path IS NOT NULL",
  ],
};

export const SHARES_ASSETS_MIGRATION = {
  id: "shares.4-assets",
  statements: ["ALTER TABLE shares ADD COLUMN asset_count INTEGER NOT NULL DEFAULT 0"],
};

export const SHARES_VIEWS_MIGRATION = {
  id: "shares.5-views",
  statements: [
    "ALTER TABLE shares ADD COLUMN view_id TEXT",
    "CREATE UNIQUE INDEX shares_by_view ON shares (view_id) WHERE view_id IS NOT NULL",
  ],
};

/**
 * A canvas link is kept for the page it shares (`shareDocumentId`), not a file's name: two pages
 * with one name (two folders', the account's and a paired computer's) each have their own link.
 * Rows from before have no `document` and are never bound to a page later: a name, or the same HTML,
 * can be another page's, so a page saved without a bound row gets its own new link and an older
 * link keeps its audience until its owner revokes it.
 * `canvas` stays only as older clients' lookup key: on a page's row it is the html tool canvas's
 * slug, and null on every other page's. An older worker would look links up and change them by name
 * again, so it must refuse the owner once this is applied (writer floor 1).
 */
export const SHARES_DOCUMENT_MIGRATION = {
  id: "shares.6-document-identity",
  writerFloor: 1,
  statements: [
    "ALTER TABLE shares ADD COLUMN document TEXT",
    "CREATE UNIQUE INDEX shares_by_document ON shares (document) WHERE document IS NOT NULL",
  ],
};

const SHARE_FILE_MAX_BYTES = 500 * 1024 * 1024;
const MAX_DOCUMENT_ASSETS = 200;
const ASSET_COPY_CONCURRENCY = 4;

export type ShareRow = {
  slug: string;
  title: string | null;
  r2_key: string;
  created_at: number;
  expires_at: number;
  canvas: string | null;
  visibility: string;
  file_path: string | null;
  file_source_key: string | null;
  asset_count: number;
  view_id: string | null;
  document: string | null;
};

const unavailable = () =>
  new RpcError("UNAVAILABLE", "Sharing is unavailable right now. Try again shortly.", {
    retryAfterMs: 5_000,
  });

const bucketOf = (env: Cloudflare.Env): R2Bucket => {
  if (!env.CANVAS_SHARES) throw unavailable();
  return env.CANVAS_SHARES;
};

const baseUrlOf = (env: Cloudflare.Env): string => {
  const base = readCanvasShareBaseUrl(env.CANVAS_SHARE_BASE_URL);
  if (!base) throw unavailable();
  return base;
};

const ownerSiteOf = (env: Cloudflare.Env): string | null => {
  const value = env.CANVAS_OWNER_SITE_URL?.trim();
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
};

const viewSecretOf = (env: Cloudflare.Env): string | null => {
  const value = (env as unknown as Record<string, unknown>).CANVAS_SHARE_VIEW_SECRET;
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || null;
};

const keyForSlug = (slug: string): string => `shares/${slug}.html`;

const assetPrefixForSlug = (slug: string): string => `shares/${slug}/`;

const deleteAssets = async (
  bucket: R2Bucket,
  slug: string,
  keep?: ReadonlySet<string>,
): Promise<void> => {
  const prefix = assetPrefixForSlug(slug);
  let cursor: string | undefined;
  do {
    const listing = await bucket.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    const stale = listing.objects.map((object) => object.key).filter((key) => !keep?.has(key));
    if (stale.length > 0) await bucket.delete(stale);
    cursor = listing.truncated ? listing.cursor : undefined;
  } while (cursor);
};

const deleteShareObjects = async (
  bucket: R2Bucket,
  row: Pick<ShareRow, "slug" | "r2_key" | "asset_count">,
): Promise<void> => {
  await bucket.delete(row.r2_key);
  if (row.asset_count > 0) await deleteAssets(bucket, row.slug);
};

const visibilityOf = (row: Pick<ShareRow, "visibility">): ShareVisibility =>
  row.visibility === "private" ? "private" : "public";

/**
 * A link has two copies of the truth: its row, which is what the owner sees and changes, and its
 * public copy, whose body and `visibility` metadata are what the link serves. Every write of a
 * copy (with its row) runs one at a time per account and reads its row inside, so a slower writer
 * never puts back a body or a visibility a newer write already replaced, nor a copy a revoke removed.
 */
const shareWrites = new Map<string, Promise<unknown>>();

const exclusive = async <T>(ctx: OwnerContext, run: () => Promise<T>): Promise<T> => {
  const key = ctx.ownerId;
  const mine = (shareWrites.get(key) ?? Promise.resolve()).then(run);
  const tail = mine.catch(() => {});
  shareWrites.set(key, tail);
  try {
    return await mine;
  } finally {
    if (shareWrites.get(key) === tail) shareWrites.delete(key);
  }
};

/**
 * Writes a link's copy at `visibility` and records it on the row in the order that never leaves the
 * row more private than the copy, even if the write stops halfway: going public, the row first (put
 * back only if the copy is seen not public after a failed write); going private, the copy first.
 */
const putAtVisibility = async (
  ctx: OwnerContext,
  slug: string,
  key: string,
  previous: ShareVisibility,
  visibility: ShareVisibility,
  put: () => Promise<void>,
): Promise<void> => {
  const opening = visibility === "public" && previous !== "public";
  if (opening) ctx.db.run("UPDATE shares SET visibility = 'public' WHERE slug = ?", slug);
  try {
    await put();
  } catch (error) {
    // A failed put may still have landed: the row goes back only once the copy is seen not public.
    if (opening) {
      const head = await bucketOf(ctx.env).head(key).catch(() => undefined);
      if (head !== undefined && head?.customMetadata?.visibility !== "public") {
        ctx.db.run("UPDATE shares SET visibility = ? WHERE slug = ?", previous, slug);
      }
    }
    throw error;
  }
  if (!opening && visibility !== previous) {
    ctx.db.run("UPDATE shares SET visibility = ? WHERE slug = ?", visibility, slug);
  }
};

/**
 * A link whose time is up (or that a Drive deletion ended) is never brought back: its copy and row
 * go, and a save makes a new link. Called inside `exclusive`, with the row a writer found.
 */
const liveOrDropped = async (ctx: OwnerContext, row: ShareRow | null): Promise<ShareRow | null> => {
  if (!row || row.expires_at > ctx.now) return row;
  try {
    await deleteShareObjects(bucketOf(ctx.env), row);
  } catch (error) {
    console.error(JSON.stringify({
      event: "share_end_copy_failed",
      message: error instanceof Error ? error.message : String(error),
    }));
    throw unavailable();
  }
  dropRow(ctx, row.slug);
  return null;
};

const validateDocument = (html: string, rawTitle: string | undefined) => {
  const bytes = new TextEncoder().encode(html);
  if (bytes.byteLength === 0) throw new RpcError("BAD_REQUEST", "Canvas HTML is required.");
  if (bytes.byteLength > SHARE_MAX_HTML_BYTES) {
    throw new RpcError(
      "BAD_REQUEST",
      `Canvas HTML exceeds the ${SHARE_MAX_HTML_BYTES / (1024 * 1024)}MB limit.`,
    );
  }
  const title = rawTitle?.trim() || null;
  if (title && title.length > SHARE_MAX_TITLE_CHARS) {
    throw new RpcError("BAD_REQUEST", `Titles are limited to ${SHARE_MAX_TITLE_CHARS} characters.`);
  }
  return { bytes, title };
};

const putObject = async (
  ctx: OwnerContext,
  key: string,
  body: Uint8Array | ArrayBuffer,
  options: { expiresAt: number; visibility: ShareVisibility; assets?: boolean; view?: boolean },
): Promise<void> => {
  const ownerSite = ownerSiteOf(ctx.env);
  await bucketOf(ctx.env).put(key, body, {
    httpMetadata: {
      contentType: options.view ? "application/json; charset=utf-8" : "text/html; charset=utf-8",
      cacheControl: options.visibility === "public" ? "public, max-age=300" : "private, no-store",
    },
    customMetadata: {
      "expires-at": String(options.expiresAt),
      visibility: options.visibility,
      owner: await canvasOwnerTag(ctx.ownerId),
      ...(ownerSite ? { "owner-site": ownerSite } : {}),
      ...(options.assets ? { assets: "1" } : {}),
      ...(options.view ? { kind: VIEW_SHARE_KIND } : {}),
    },
  });
};

const shareUrlOf = (base: string, row: ShareRow): string =>
  row.file_path
    ? buildFileShareUrl(base, row.slug, row.title ?? "file")
    : buildCanvasShareUrl(base, row.slug);

const toLink = (base: string, row: ShareRow): ShareLink => ({
  slug: row.slug,
  url: shareUrlOf(base, row),
  title: row.title,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  visibility: visibilityOf(row),
  canvas: row.canvas,
  file: row.file_path,
  view: row.view_id,
  document: row.document,
});

type ShareIdentity = { id: string; document: ShareDocument };

/** A page's identity as links are kept by: an account Drive path in its one normal form. */
const identityOf = (raw: string): ShareIdentity => {
  const parsed = parseShareDocument(raw);
  if (!parsed) throw new RpcError("BAD_REQUEST", "This page can't be shared by link.");
  const document: ShareDocument =
    parsed.kind === "drive" ? { kind: "drive", path: normalizeDrivePath(parsed.path) } : parsed;
  return { id: shareDocumentId(document), document };
};

/** An older Stella changing a page's link without naming the page: it can't show the link is that page's. */
const documentRequired = () =>
  new RpcError("BAD_REQUEST", "Update Stella to change this page's link.", {
    reason: "share_document_required",
  });

/** The link saved for this page; a link from before links carried their page is never one. */
const rowForPage = (db: OwnerDbReader, identity: ShareIdentity): ShareRow | null =>
  db.one<ShareRow>("SELECT * FROM shares WHERE document = ?", identity.id);

/** Older clients look links up by `canvas`: only the html tool canvas's own row carries it. */
const canvasAliasFor = (db: OwnerDbReader, identity: ShareIdentity): string | null =>
  identity.document.kind === "canvas" &&
  !db.one<{ slug: string }>("SELECT slug FROM shares WHERE canvas = ?", identity.document.slug)
    ? identity.document.slug
    : null;

const generateSlug = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
};

const expireJobId = (slug: string): string => `${EXPIRE_JOB}:${slug}`;

/**
 * A publish reads its Drive file across awaits; the file can be deleted meanwhile (and its links
 * ended). Checked after the read and after the copy, so a deleted file never gets, or keeps, a link.
 */
const stillInDrive = (ctx: OwnerContext, path: string): boolean =>
  Boolean(getFile(ctx.db, PERSONAL_DRIVE_SPACE, path));

const fileGone = () => new RpcError("NOT_FOUND", "That file is not in your drive.");

/** The file went while its copy was being made: the copy and its link go too. */
const withdrawPublish = async (ctx: OwnerContext, slug: string, key: string): Promise<never> => {
  const bucket = bucketOf(ctx.env);
  await bucket.delete(key).catch(() => {});
  await deleteAssets(bucket, slug).catch(() => {});
  dropRow(ctx, slug);
  throw fileGone();
};

const dropRow = (ctx: OwnerContext, slug: string): void => {
  ctx.db.run("DELETE FROM shares WHERE slug = ?", slug);
  ctx.jobs.cancel(expireJobId(slug));
};

const listShares = (db: OwnerDbReader, env: Cloudflare.Env, now: number): ShareLink[] => {
  const base = baseUrlOf(env);
  return db
    .all<ShareRow>(
      "SELECT * FROM shares WHERE expires_at > ? AND visibility = 'public' ORDER BY created_at DESC LIMIT ?",
      now,
      LIST_LIMIT,
    )
    .map((row) => toLink(base, row));
};

const readCanvasShare = (
  db: OwnerDbReader,
  env: Cloudflare.Env,
  now: number,
  canvas: string,
): ShareLink | null => {
  const row = db.one<ShareRow>(
    "SELECT * FROM shares WHERE canvas = ? AND expires_at > ? AND (document IS NULL OR document = ?)",
    canvas,
    now,
    shareDocumentId({ kind: "canvas", slug: canvas }),
  );
  return row ? toLink(baseUrlOf(env), row) : null;
};

const readDocumentShare = (
  db: OwnerDbReader,
  env: Cloudflare.Env,
  now: number,
  document: string,
): ShareLink | null => {
  const row = db.one<ShareRow>(
    "SELECT * FROM shares WHERE document = ? AND expires_at > ?",
    identityOf(document).id,
    now,
  );
  return row ? toLink(baseUrlOf(env), row) : null;
};

const publish = async (
  ctx: OwnerContext,
  args: { html: string; title?: string },
): Promise<PublishedShare> => {
  bucketOf(ctx.env);
  const base = baseUrlOf(ctx.env);
  const { bytes, title } = validateDocument(args.html, args.title);
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "shares.publish",
    RATE_LIMIT,
    "Too many shares. Please wait a moment.",
  );

  return await exclusive(ctx, async () => {
    const slug = generateSlug();
    const key = keyForSlug(slug);
    const expiresAt = ctx.now + SHARE_TTL_MS;
    ctx.db.run(
      "INSERT INTO shares (slug, title, r2_key, created_at, expires_at, visibility) VALUES (?, ?, ?, ?, ?, 'public')",
      slug,
      title,
      key,
      ctx.now,
      expiresAt,
    );
    ctx.jobs.schedule(EXPIRE_JOB, expiresAt, { slug }, { id: expireJobId(slug) });
    try {
      await putObject(ctx, key, bytes, { expiresAt, visibility: "public" });
    } catch (error) {
      await forgetFailedPut(ctx, slug, key, error);
      throw unavailable();
    }
    return { url: buildCanvasShareUrl(base, slug), slug, expiresAt };
  });
};

const forgetFailedPut = async (
  ctx: OwnerContext,
  slug: string,
  key: string,
  error: unknown,
): Promise<void> => {
  console.error(JSON.stringify({
    event: "share_publish_failed",
    message: error instanceof Error ? error.message : String(error),
  }));
  try {
    await bucketOf(ctx.env).delete(key);
    dropRow(ctx, slug);
  } catch {
  }
};

type SaveArgs = {
  canvas?: string;
  document?: string;
  html: string;
  title?: string;
  visibility?: ShareVisibility;
};

/**
 * Without a `document`, a save names only a canvas slug: the html tool saving the canvas it made.
 * Older share buttons call it the same way for any page by its file's name, so a nameless save
 * never makes a link public or private.
 */
const save = async (ctx: OwnerContext, args: SaveArgs): Promise<SavedCanvasShare> => {
  bucketOf(ctx.env);
  const base = baseUrlOf(ctx.env);
  const { bytes, title } = validateDocument(args.html, args.title);
  if (args.document === undefined && args.visibility !== undefined) throw documentRequired();
  if (args.document === undefined && args.canvas === undefined) {
    throw new RpcError("BAD_REQUEST", "Say which page this link is for.");
  }
  const identity = identityOf(args.document ?? shareDocumentId({ kind: "canvas", slug: args.canvas! }));
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "shares.save",
    SAVE_RATE_LIMIT,
    "Too many canvases saved. Please wait a moment.",
  );
  return await exclusive(ctx, async () => {
    const expiresAt = ctx.now + SHARE_TTL_MS;
    const existing = await liveOrDropped(ctx, rowForPage(ctx.db, identity));

    if (existing) {
      const visibility = args.visibility ?? visibilityOf(existing);
      ctx.db.run(
        "UPDATE shares SET title = ?, expires_at = ? WHERE slug = ?",
        title ?? existing.title,
        expiresAt,
        existing.slug,
      );
      ctx.jobs.schedule(EXPIRE_JOB, expiresAt, { slug: existing.slug }, { id: expireJobId(existing.slug) });
      try {
        await putAtVisibility(ctx, existing.slug, existing.r2_key, visibilityOf(existing), visibility, () =>
          putObject(ctx, existing.r2_key, bytes, { expiresAt, visibility }),
        );
        if (existing.asset_count > 0) {
          await deleteAssets(bucketOf(ctx.env), existing.slug);
          ctx.db.run("UPDATE shares SET asset_count = 0 WHERE slug = ?", existing.slug);
        }
      } catch (error) {
        console.error(JSON.stringify({
          event: "share_save_failed",
          message: error instanceof Error ? error.message : String(error),
        }));
        throw unavailable();
      }
      return { url: buildCanvasShareUrl(base, existing.slug), slug: existing.slug, visibility, expiresAt };
    }

    const visibility = args.visibility ?? "private";
    const slug = generateSlug();
    const key = keyForSlug(slug);
    ctx.db.run(
      `INSERT INTO shares (slug, title, r2_key, created_at, expires_at, canvas, visibility, document)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      slug,
      title,
      key,
      ctx.now,
      expiresAt,
      canvasAliasFor(ctx.db, identity),
      visibility,
      identity.id,
    );
    ctx.jobs.schedule(EXPIRE_JOB, expiresAt, { slug }, { id: expireJobId(slug) });
    try {
      await putObject(ctx, key, bytes, { expiresAt, visibility });
    } catch (error) {
      await forgetFailedPut(ctx, slug, key, error);
      throw unavailable();
    }
    return { url: buildCanvasShareUrl(base, slug), slug, visibility, expiresAt };
  });
};

const setVisibility = async (
  ctx: OwnerContext,
  args: { slug: string; visibility: ShareVisibility; document?: string },
): Promise<SavedCanvasShare> => {
  const base = baseUrlOf(ctx.env);
  const bucket = bucketOf(ctx.env);
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "shares.visibility",
    RATE_LIMIT,
    "Too many changes to shares. Please wait a moment.",
  );
  return await exclusive(ctx, async () => {
    const row = ctx.db.one<ShareRow>(
      "SELECT * FROM shares WHERE slug = ? AND expires_at > ?",
      args.slug,
      ctx.now,
    );
    if (!row) throw new RpcError("NOT_FOUND", "Share not found.");
    if (row.file_path) {
      throw new RpcError("BAD_REQUEST", "A shared file's link is always public. Revoke it to stop sharing.");
    }
    // A page's link (or one kept by a file's name before links carried their page) changes only for
    // the page it was saved for; a view's link and an unnamed published one are their slug's alone.
    if (row.document !== null || row.canvas !== null) {
      if (args.document === undefined) throw documentRequired();
      if (row.document === null || row.document !== identityOf(args.document).id) {
        throw new RpcError("NOT_FOUND", "This link belongs to another page.");
      }
    }
    const result = (visibility: ShareVisibility): SavedCanvasShare => ({
      url: buildCanvasShareUrl(base, row.slug),
      slug: row.slug,
      visibility,
      expiresAt: row.expires_at,
    });
    // Asked again for what the row already says: the copy is checked too, and put right if it differs.
    if (visibilityOf(row) === args.visibility) {
      const head = await bucket.head(row.r2_key);
      if (head && head.customMetadata?.visibility === args.visibility) return result(args.visibility);
    }

    const object = await bucket.get(row.r2_key);
    if (!object) {
      dropRow(ctx, row.slug);
      throw new RpcError("NOT_FOUND", "Share not found.");
    }
    // A view's link is written from the account's newest version of it, like every refresh.
    const view = row.view_id !== null ? readIndexedViewRow(ctx.db, row.view_id) : null;
    const body = view ? viewPayloadBytes(view) : await object.arrayBuffer();
    try {
      await putAtVisibility(ctx, row.slug, row.r2_key, visibilityOf(row), args.visibility, () =>
        putObject(ctx, row.r2_key, body, {
          expiresAt: row.expires_at,
          visibility: args.visibility,
          assets: row.asset_count > 0,
          view: row.view_id !== null,
        }),
      );
    } catch (error) {
      console.error(JSON.stringify({
        event: "share_visibility_failed",
        message: error instanceof Error ? error.message : String(error),
      }));
      throw unavailable();
    }
    return result(args.visibility);
  });
};

const viewLink = async (ctx: OwnerContext, args: { slug: string }): Promise<{ url: string }> => {
  const base = baseUrlOf(ctx.env);
  const row = ctx.db.one<ShareRow>(
    "SELECT * FROM shares WHERE slug = ? AND expires_at > ?",
    args.slug,
    ctx.now,
  );
  if (!row) throw new RpcError("NOT_FOUND", "Share not found.");
  const url = shareUrlOf(base, row);
  if (visibilityOf(row) === "public") return { url };
  const secret = viewSecretOf(ctx.env);
  if (!secret) throw unavailable();
  const grant = await signCanvasViewToken(secret, {
    k: "grant",
    o: await canvasOwnerTag(ctx.ownerId),
    s: row.slug,
    e: ctx.now + CANVAS_VIEW_GRANT_TTL_MS,
  });
  return { url: `${url}?${CANVAS_VIEW_GRANT_PARAM}=${encodeURIComponent(grant)}` };
};

const fileKeyForSlug = (slug: string): string => `files/${slug}`;

const inlineContentType = (contentType: string): boolean =>
  /^(?:image\/(?!svg)|video\/|audio\/|application\/pdf$)/i.test(contentType);

const shareFile = async (
  ctx: OwnerContext,
  args: { path: string },
): Promise<SharedFileLink> => {
  const shares = bucketOf(ctx.env);
  const base = baseUrlOf(ctx.env);
  const path = normalizeDrivePath(args.path);
  const file = getFile(ctx.db, PERSONAL_DRIVE_SPACE, path);
  if (!file) throw new RpcError("NOT_FOUND", "That file is not in your drive.");
  const existing = ctx.db.one<ShareRow>(
    "SELECT * FROM shares WHERE file_path = ? AND expires_at > ?",
    path,
    ctx.now,
  );
  if (existing && existing.file_source_key === file.r2_key && existing.title === file.name) {
    return {
      url: shareUrlOf(base, existing),
      slug: existing.slug,
      expiresAt: existing.expires_at,
    };
  }
  if (file.size_bytes > SHARE_FILE_MAX_BYTES) {
    throw new RpcError(
      "BAD_REQUEST",
      `Files over ${SHARE_FILE_MAX_BYTES / (1024 * 1024)} MB can't be shared by link.`,
    );
  }
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "shares.shareFile",
    RATE_LIMIT,
    "Too many shares. Please wait a moment.",
  );
  const drive = ctx.env.DRIVE;
  if (!drive) throw unavailable();
  return await exclusive(ctx, async () => {
    const source = await drive.get(file.r2_key);
    if (!source) throw new RpcError("NOT_FOUND", "That file is not in your drive.");
    if (!stillInDrive(ctx, path)) throw fileGone();

    const stale = await liveOrDropped(ctx, ctx.db.one<ShareRow>("SELECT * FROM shares WHERE file_path = ?", path));
    const slug = stale?.slug ?? generateSlug();
    const key = fileKeyForSlug(slug);
    const expiresAt = ctx.now + SHARE_TTL_MS;
    if (stale) {
      ctx.db.run(
        "UPDATE shares SET title = ?, expires_at = ?, visibility = 'public' WHERE slug = ?",
        file.name,
        expiresAt,
        slug,
      );
    } else {
      ctx.db.run(
        `INSERT INTO shares (slug, title, r2_key, created_at, expires_at, visibility, file_path)
           VALUES (?, ?, ?, ?, ?, 'public', ?)`,
        slug,
        file.name,
        key,
        ctx.now,
        expiresAt,
        path,
      );
    }
    ctx.jobs.schedule(EXPIRE_JOB, expiresAt, { slug }, { id: expireJobId(slug) });
    const contentType = file.content_type || "application/octet-stream";
    try {
      await shares.put(key, source.body, {
        httpMetadata: {
          contentType,
          contentDisposition: `${inlineContentType(contentType) ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
          cacheControl: "public, max-age=300",
        },
        customMetadata: {
          "expires-at": String(expiresAt),
          visibility: "public",
          owner: await canvasOwnerTag(ctx.ownerId),
        },
      });
    } catch (error) {
      if (stale) {
        console.error(JSON.stringify({
          event: "share_file_failed",
          message: error instanceof Error ? error.message : String(error),
        }));
      } else {
        await forgetFailedPut(ctx, slug, key, error);
      }
      throw unavailable();
    }
    if (!stillInDrive(ctx, path)) return withdrawPublish(ctx, slug, key);
    // Edited meanwhile: the copy is of the old bytes, so the next share copies again.
    if (getFile(ctx.db, PERSONAL_DRIVE_SPACE, path)?.r2_key === file.r2_key) {
      ctx.db.run("UPDATE shares SET file_source_key = ? WHERE slug = ?", file.r2_key, slug);
    }
    return { url: buildFileShareUrl(base, slug, file.name), slug, expiresAt };
  });
};

const megabytes = (bytes: number): string => {
  const value = bytes / (1024 * 1024);
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} MB`;
};

const ASSET_CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  bmp: "image/bmp",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
};

const assetContentType = (path: string, stored: string): string =>
  ASSET_CONTENT_TYPES[/\.([a-z0-9]+)$/iu.exec(path)?.[1]?.toLowerCase() ?? ""] ??
  (stored || "application/octet-stream");

const ASSET_LITERAL_RE =
  /["'(]([^"'()\s<>]{1,512}?\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|mp4|m4v|webm|mov|mp3|wav|ogg|m4a|flac|css|m?js|woff2?|ttf|otf))(?=["')?#])/giu;

const documentAssetPaths = (html: string, documentPath: string): string[] => {
  const paths = new Set(relativeHtmlAssetPaths(html, documentPath));
  for (const match of html.matchAll(ASSET_LITERAL_RE)) {
    if (paths.size >= MAX_DOCUMENT_ASSETS) break;
    const resolved = resolveRelativeHtmlAsset(documentPath, match[1]!);
    if (resolved) paths.add(resolved);
  }
  return [...paths]
    .filter((path) => isDocumentFolderAsset(documentPath, path))
    .slice(0, MAX_DOCUMENT_ASSETS);
};

const saveDriveDocument = async (
  ctx: OwnerContext,
  args: { canvas?: string; document?: string; path: string; title?: string; visibility?: ShareVisibility },
): Promise<SavedDriveDocumentShare> => {
  const bucket = bucketOf(ctx.env);
  const base = baseUrlOf(ctx.env);
  const drive = ctx.env.DRIVE;
  if (!drive) throw unavailable();
  const path = normalizeDrivePath(args.path);
  if (!/\.html?$/iu.test(path)) {
    throw new RpcError("BAD_REQUEST", "Only HTML pages can be published this way.");
  }
  // The page is the account Drive file at `path`; older clients' `canvas` names only a former lookup key.
  const identity = identityOf(shareDocumentId({ kind: "drive", path }));
  if (args.document !== undefined && identityOf(args.document).id !== identity.id) {
    throw new RpcError("BAD_REQUEST", "This link is for another page.");
  }
  const file = getFile(ctx.db, PERSONAL_DRIVE_SPACE, path);
  if (!file) throw new RpcError("NOT_FOUND", "That file is not in your drive.");
  if (file.size_bytes === 0) throw new RpcError("BAD_REQUEST", "This page is empty.");
  if (file.size_bytes > SHARE_MAX_DRIVE_HTML_BYTES) {
    throw new RpcError(
      "BAD_REQUEST",
      `This page is ${megabytes(file.size_bytes)}; a public link can hold a page of up to ${megabytes(SHARE_MAX_DRIVE_HTML_BYTES)}. Keep large videos and images as separate files beside the page instead of inside it, then publish again.`,
    );
  }
  const title = args.title?.trim() || null;
  if (title && title.length > SHARE_MAX_TITLE_CHARS) {
    throw new RpcError("BAD_REQUEST", `Titles are limited to ${SHARE_MAX_TITLE_CHARS} characters.`);
  }
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "shares.save",
    SAVE_RATE_LIMIT,
    "Too many canvases saved. Please wait a moment.",
  );
  const source = await drive.get(file.r2_key);
  if (!source) throw new RpcError("NOT_FOUND", "That file is not in your drive.");
  const html = new Uint8Array(await source.arrayBuffer());
  if (!stillInDrive(ctx, path)) throw fileGone();

  const documentPath = `/${path}`;
  const folderLength = documentPath.lastIndexOf("/") + 1;
  const assets: { relative: string; r2Key: string; contentType: string }[] = [];
  const missingAssets: string[] = [];
  let assetBytes = 0;
  for (const assetPath of documentAssetPaths(new TextDecoder().decode(html), documentPath)) {
    const relative = assetPath.slice(folderLength);
    const asset = getFile(ctx.db, PERSONAL_DRIVE_SPACE, assetPath.slice(1));
    if (!asset) {
      missingAssets.push(relative);
      continue;
    }
    assetBytes += asset.size_bytes;
    assets.push({
      relative,
      r2Key: asset.r2_key,
      contentType: assetContentType(relative, asset.content_type),
    });
  }
  if (assetBytes > SHARE_MAX_DRIVE_ASSET_BYTES) {
    throw new RpcError(
      "BAD_REQUEST",
      `The files this page uses add up to ${megabytes(assetBytes)}; a public link can carry up to ${megabytes(SHARE_MAX_DRIVE_ASSET_BYTES)}.`,
    );
  }

  return await exclusive(ctx, async () => {
    const expiresAt = ctx.now + SHARE_TTL_MS;
    const existing = await liveOrDropped(ctx, rowForPage(ctx.db, identity));
    const visibility = args.visibility ?? (existing ? visibilityOf(existing) : "private");
    const slug = existing?.slug ?? generateSlug();
    const key = existing?.r2_key ?? keyForSlug(slug);
    if (existing) {
      ctx.db.run(
        "UPDATE shares SET title = ?, expires_at = ? WHERE slug = ?",
        title ?? existing.title,
        expiresAt,
        slug,
      );
    } else {
      ctx.db.run(
        `INSERT INTO shares (slug, title, r2_key, created_at, expires_at, canvas, visibility, document)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        slug,
        title,
        key,
        ctx.now,
        expiresAt,
        null,
        visibility,
        identity.id,
      );
    }
    ctx.jobs.schedule(EXPIRE_JOB, expiresAt, { slug }, { id: expireJobId(slug) });

    const kept = new Set<string>();
    try {
      let next = 0;
      const copy = async () => {
        while (next < assets.length) {
          const asset = assets[next++]!;
          const object = await drive.get(asset.r2Key);
          if (!object) {
            missingAssets.push(asset.relative);
            continue;
          }
          const assetKey = `${assetPrefixForSlug(slug)}${asset.relative}`;
          await bucket.put(assetKey, object.body, {
            httpMetadata: { contentType: asset.contentType },
          });
          kept.add(assetKey);
        }
      };
      // Every copier settles before the turn ends, so none writes on after a failure.
    const copied = await Promise.allSettled(Array.from({ length: ASSET_COPY_CONCURRENCY }, copy));
    const failed = copied.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
      const put = () => putObject(ctx, key, html, { expiresAt, visibility, assets: kept.size > 0 });
      if (existing) await putAtVisibility(ctx, slug, key, visibilityOf(existing), visibility, put);
      else await put();
      await deleteAssets(bucket, slug, kept);
    } catch (error) {
      if (existing) {
        console.error(JSON.stringify({
          event: "share_save_failed",
          message: error instanceof Error ? error.message : String(error),
        }));
      } else {
        await deleteAssets(bucket, slug).catch(() => {});
        await forgetFailedPut(ctx, slug, key, error);
      }
      throw unavailable();
    }
    if (!stillInDrive(ctx, path)) return withdrawPublish(ctx, slug, key);
    ctx.db.run("UPDATE shares SET asset_count = ? WHERE slug = ?", kept.size, slug);
    return {
      url: buildCanvasShareUrl(base, slug),
      slug,
      visibility,
      expiresAt,
      assets: kept.size,
      missingAssets,
    };
  });
};

type ViewIndexRow = {
  id: string;
  kind: string | null;
  title: string;
  source: string;
  data_json: string | null;
  updated_at: number;
};

type ShareableView = Pick<IndexedViewSource, "id" | "title" | "source" | "data" | "updatedAt"> & Partial<Pick<IndexedViewSource, "kind">>;

const readIndexedViewRow = (db: OwnerDbReader, viewId: string): ShareableView | null => {
  const row = db.one<ViewIndexRow>(
    "SELECT id, kind, title, source, data_json, updated_at FROM view_index WHERE id = ?",
    viewId,
  );
  if (!row) return null;
  let data: unknown;
  let hasData = false;
  if (row.data_json !== null) {
    try {
      data = JSON.parse(row.data_json);
      hasData = true;
    } catch {
      hasData = false;
    }
  }
  return { id: row.id, kind: indexedViewKind(row), title: row.title, source: row.source, updatedAt: row.updated_at, ...(hasData ? { data } : {}) };
};

const viewPayloadBytes = (view: ShareableView): Uint8Array => {
  const payload: SharedViewPayload = {
    v: 1,
    title: view.title,
    source: view.source,
    ...(view.data !== undefined ? { data: view.data } : {}),
    // Its link preview says whether it's an app or a view (sharedViewMetaTags).
    ...(view.kind ? { kind: view.kind } : {}),
    createdAt: view.updatedAt,
  };
  return new TextEncoder().encode(JSON.stringify(payload));
};

/** Shares a view from the account's view index at a `/c/` link; private unless asked, like a canvas. */
const saveView = async (
  ctx: OwnerContext,
  args: { viewId: string; visibility?: ShareVisibility },
): Promise<SavedCanvasShare> => {
  bucketOf(ctx.env);
  const base = baseUrlOf(ctx.env);
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "shares.save",
    SAVE_RATE_LIMIT,
    "Too many canvases saved. Please wait a moment.",
  );
  return await exclusive(ctx, async () => {
    const view = readIndexedViewRow(ctx.db, args.viewId);
    if (!view) {
      throw new RpcError("NOT_FOUND", "This view hasn't reached your account yet. Try again in a moment.");
    }
    const title = view.title.slice(0, SHARE_MAX_TITLE_CHARS) || null;
    const bytes = viewPayloadBytes(view);
    const expiresAt = ctx.now + SHARE_TTL_MS;
    const existing = await liveOrDropped(
      ctx,
      ctx.db.one<ShareRow>("SELECT * FROM shares WHERE view_id = ?", args.viewId),
    );
    const visibility = args.visibility ?? (existing ? visibilityOf(existing) : "private");
    const slug = existing?.slug ?? generateSlug();
    const key = existing?.r2_key ?? keyForSlug(slug);
    if (existing) {
      ctx.db.run("UPDATE shares SET title = ?, expires_at = ? WHERE slug = ?", title, expiresAt, slug);
    } else {
      ctx.db.run(
        `INSERT INTO shares (slug, title, r2_key, created_at, expires_at, visibility, view_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        slug,
        title,
        key,
        ctx.now,
        expiresAt,
        visibility,
        args.viewId,
      );
    }
    ctx.jobs.schedule(EXPIRE_JOB, expiresAt, { slug }, { id: expireJobId(slug) });
    const put = () => putObject(ctx, key, bytes, { expiresAt, visibility, view: true });
    try {
      if (existing) await putAtVisibility(ctx, slug, key, visibilityOf(existing), visibility, put);
      else await put();
    } catch (error) {
      if (existing) {
        console.error(JSON.stringify({
          event: "share_save_failed",
          message: error instanceof Error ? error.message : String(error),
        }));
      } else {
        await forgetFailedPut(ctx, slug, key, error);
      }
      throw unavailable();
    }
    return { url: buildCanvasShareUrl(base, slug), slug, visibility, expiresAt };
  });
};

/** A shared view's link follows its newest version (and, like a canvas saved again, lives 90 days from it). */
export const refreshViewShare = async (ctx: OwnerContext, changed: ShareableView): Promise<void> => {
  if (!ctx.env.CANVAS_SHARES) return;
  await exclusive(ctx, async () => {
    // Read inside the turn: the link's visibility and the view's newest version as they are now, not
    // as they were when this change began (a Make private or a newer version may have come since).
    const row = ctx.db.one<ShareRow>(
      "SELECT * FROM shares WHERE view_id = ? AND expires_at > ?",
      changed.id,
      ctx.now,
    );
    if (!row) return;
    const view = readIndexedViewRow(ctx.db, changed.id) ?? changed;
    const expiresAt = ctx.now + SHARE_TTL_MS;
    await putObject(ctx, row.r2_key, viewPayloadBytes(view), {
      expiresAt,
      visibility: visibilityOf(row),
      view: true,
    });
    ctx.db.run(
      "UPDATE shares SET title = ?, expires_at = ? WHERE slug = ?",
      view.title.slice(0, SHARE_MAX_TITLE_CHARS) || row.title,
      expiresAt,
      row.slug,
    );
    ctx.jobs.schedule(EXPIRE_JOB, expiresAt, { slug: row.slug }, { id: expireJobId(row.slug) });
  });
};

const readViewShare = (
  db: OwnerDbReader,
  env: Cloudflare.Env,
  now: number,
  viewId: string,
): ShareLink | null => {
  const row = db.one<ShareRow>(
    "SELECT * FROM shares WHERE view_id = ? AND expires_at > ?",
    viewId,
    now,
  );
  return row ? toLink(baseUrlOf(env), row) : null;
};

const documentArg = () => string({ min: 7, max: SHARE_DOCUMENT_MAX_CHARS });

const saveArgs = object({
  canvas: optional(string({ min: 1, max: 64, pattern: SHARE_CANVAS_PATTERN })),
  document: optional(documentArg()),
  html: string({ max: SHARE_MAX_HTML_BYTES }),
  title: optional(string({ max: SHARE_MAX_TITLE_CHARS * 4 })),
  visibility: optional(literal("private", "public")),
});

const saveFromCloud = (ctx: OwnerContext, raw: unknown): Promise<SavedCanvasShare> =>
  save(ctx, saveArgs(raw));

const revoke = async (ctx: OwnerContext, args: { slug: string }): Promise<{ revoked: true }> => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "shares.revoke",
    RATE_LIMIT,
    "Too many changes to shares. Please wait a moment.",
  );
  return await exclusive(ctx, async () => {
    const row = ctx.db.one<ShareRow>("SELECT * FROM shares WHERE slug = ?", args.slug);
    if (!row) throw new RpcError("NOT_FOUND", "Share not found.");
    await deleteShareObjects(bucketOf(ctx.env), row);
    dropRow(ctx, args.slug);
    return { revoked: true as const };
  });
};

const expire = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const slug = (payload as { slug?: unknown } | null)?.slug;
  if (typeof slug !== "string") return;
  await exclusive(ctx, async () => {
    const row = ctx.db.one<ShareRow>("SELECT * FROM shares WHERE slug = ?", slug);
    // Saved again while this job waited its turn: the new expiry has its own job.
    if (!row || row.expires_at > ctx.now) return;
    await deleteShareObjects(bucketOf(ctx.env), row);
    ctx.db.run("DELETE FROM shares WHERE slug = ?", slug);
  });
};

/**
 * The account Drive files at `targets` were deleted (a file's own path, or a folder's, meaning every
 * file under it): every link to one of them (a shared file's, or a published page's) stops working.
 * Their rows end now, in the caller's write, so no listing offers them again; their public copies
 * are removed right after, and an expiry job due now retries any copy that fails to go.
 */
export const endDriveFileShares = (
  ctx: OwnerContext,
  targets: ReadonlyArray<{ path: string; folder: boolean }>,
): ShareRow[] => {
  const rows = new Map<string, ShareRow>();
  for (const target of targets) {
    const document = shareDocumentId({ kind: "drive", path: target.path });
    const found = target.folder
      ? ctx.db.all<ShareRow>(
          `SELECT * FROM shares WHERE (file_path >= ? AND file_path < ?) OR (document >= ? AND document < ?)`,
          `${target.path}/`,
          `${target.path}0`,
          `${document}/`,
          `${document}0`,
        )
      : ctx.db.all<ShareRow>("SELECT * FROM shares WHERE file_path = ? OR document = ?", target.path, document);
    for (const row of found) rows.set(row.slug, row);
  }
  for (const row of rows.values()) {
    ctx.db.run("UPDATE shares SET expires_at = ? WHERE slug = ?", Math.min(row.expires_at, ctx.now), row.slug);
    ctx.jobs.schedule(EXPIRE_JOB, ctx.now, { slug: row.slug }, { id: expireJobId(row.slug) });
  }
  return [...rows.values()];
};

/** Removes the public copies of links `endDriveFileShares` ended; what fails stays for its expiry job. */
export const removeEndedShareCopies = async (ctx: OwnerContext, rows: readonly ShareRow[]): Promise<void> => {
  if (rows.length === 0) return;
  const bucket = bucketOf(ctx.env);
  await exclusive(ctx, () =>
    Promise.all(
      rows.map(async (ended) => {
        // A write that was already running when these ended may have changed the row (never renewed
        // it: an ended link stays ended); remove what's there now.
        const row = ctx.db.one<ShareRow>("SELECT * FROM shares WHERE slug = ?", ended.slug);
        if (!row) return;
        try {
          await deleteShareObjects(bucket, row);
          dropRow(ctx, row.slug);
        } catch (error) {
          console.error(JSON.stringify({
            event: "share_end_copy_failed",
            message: error instanceof Error ? error.message : String(error),
          }));
        }
      }),
    ),
  );
};

const purgeShares = (ctx: OwnerContext): Promise<{ pending: boolean }> =>
  exclusive(ctx, async () => {
    const rows = ctx.db.all<{ slug: string; r2_key: string; asset_count: number }>(
      "SELECT slug, r2_key, asset_count FROM shares LIMIT ?",
      PURGE_BATCH,
    );
    if (rows.length === 0) return { pending: false };
    const bucket = bucketOf(ctx.env);
    await bucket.delete(rows.map((row) => row.r2_key));
    for (const row of rows) {
      if (row.asset_count > 0) await deleteAssets(bucket, row.slug);
    }
    for (const row of rows) dropRow(ctx, row.slug);
    return { pending: rows.length === PURGE_BATCH };
  });

export const sharesDomain = {
  name: "shares",
  migrations: [
    SHARES_MIGRATION,
    SHARES_CANVAS_MIGRATION,
    SHARES_FILE_MIGRATION,
    SHARES_ASSETS_MIGRATION,
    SHARES_VIEWS_MIGRATION,
    SHARES_DOCUMENT_MIGRATION,
  ],
  calls: {
    "shares.publish": {
      scope: "owner",
      maxBodyBytes: SHARE_MAX_HTML_BYTES * 2,
      parse: object({
        html: string({ max: SHARE_MAX_HTML_BYTES }),
        title: optional(string({ max: SHARE_MAX_TITLE_CHARS * 4 })),
      }),
      handler: publish,
    },
    "shares.save": {
      scope: "owner",
      maxBodyBytes: SHARE_MAX_HTML_BYTES * 2,
      parse: saveArgs,
      handler: save,
    },
    "shares.saveDriveDocument": {
      scope: "owner",
      parse: object({
        canvas: optional(string({ min: 1, max: 64, pattern: SHARE_CANVAS_PATTERN })),
        document: optional(documentArg()),
        path: string({ min: 1, max: 4_000 }),
        title: optional(string({ max: SHARE_MAX_TITLE_CHARS * 4 })),
        visibility: optional(literal("private", "public")),
      }),
      handler: saveDriveDocument,
    },
    "shares.setVisibility": {
      scope: "owner",
      parse: object({
        slug: string({ min: 1, max: 128 }),
        visibility: literal("private", "public"),
        document: optional(documentArg()),
      }),
      handler: setVisibility,
    },
    "shares.viewLink": {
      scope: "owner",
      parse: object({ slug: string({ min: 1, max: 128 }) }),
      handler: viewLink,
    },
    "shares.shareFile": {
      scope: "owner",
      parse: object({ path: string({ min: 1, max: 4_000 }) }),
      handler: shareFile,
    },
    "shares.revoke": {
      scope: "owner",
      parse: object({ slug: string({ min: 1, max: 128 }) }),
      handler: revoke,
    },
    "shares.saveView": {
      scope: "owner",
      parse: object({
        viewId: string({ min: 3, max: 300, pattern: VIEW_INDEX_ID_PATTERN }),
        visibility: optional(literal("private", "public")),
      }),
      handler: saveView,
    },
  },
  views: {
    "shares.list": {
      parse: empty(),
      read: (ctx) => listShares(ctx.db, ctx.env, ctx.now),
    },
    "shares.canvas": {
      parse: object({ canvas: string({ min: 1, max: 64, pattern: SHARE_CANVAS_PATTERN }) }),
      read: (ctx, args) => readCanvasShare(ctx.db, ctx.env, ctx.now, args.canvas),
    },
    "shares.document": {
      parse: object({ document: documentArg() }),
      read: (ctx, args) => readDocumentShare(ctx.db, ctx.env, ctx.now, args.document),
    },
    "shares.view": {
      parse: object({ viewId: string({ min: 3, max: 300, pattern: VIEW_INDEX_ID_PATTERN }) }),
      read: (ctx, args) => readViewShare(ctx.db, ctx.env, ctx.now, args.viewId),
    },
  },
  internal: {
    "shares.saveCanvas": saveFromCloud,
  },
  jobs: {
    [EXPIRE_JOB]: { run: expire },
  },
  purge: (ctx: OwnerContext) => purgeShares(ctx),
} satisfies OwnerDomain;
