import {
  TOGETHER_LINK_TTL_MS,
  togetherSocketPath,
  usesPrivateAccess,
  type TogetherLink,
  type TogetherRefusal,
  type TogetherStatus,
} from "@stella/contracts/backend/together";
import { VIEW_INDEX_ID_PATTERN } from "@stella/contracts/backend/view-index";
import type { ViewStorageGuests, ViewStorageWrite } from "@stella/contracts/backend/view-storage";
import { buildCanvasShareUrl } from "@stella/contracts/canvas-share";
import { applyViewStorageWrite, readViewStorage, viewStorageDomain } from "@stella/owner-store/domains/view-storage";
import { ownerGateStub } from "../../rpc-release.js";
import { object, string } from "../args.js";
import { RpcError } from "../errors.js";
import { readOwnerState } from "../owner-state.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { OwnerContext, OwnerDbReader, OwnerDomain } from "../registry.js";
import { withWriteScope } from "../store.js";
import { baseUrlOf, bucketOf, deleteShareObjects, generateSlug, keyForSlug, putObject, readIndexedViewRow, viewPayloadBytes, type ShareableView } from "./shares.js";

const EXPIRE_JOB = "together.expire";
const RATE = { count: 30, windowMs: 60_000 };
const PURGE_BATCH = 500;

export const TOGETHER_MIGRATION = {
  id: "together.1-init",
  statements: [
    `CREATE TABLE together_links (
       slug TEXT PRIMARY KEY,
       view_id TEXT NOT NULL,
       title TEXT,
       created_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL,
       ended_at INTEGER
     )`,
    "CREATE UNIQUE INDEX together_by_view ON together_links (view_id) WHERE ended_at IS NULL",
    "CREATE INDEX together_history ON together_links (view_id)",
  ],
};

type LinkRow = { slug: string; view_id: string; title: string | null; created_at: number; expires_at: number; ended_at: number | null };

const roomOf = (env: Cloudflare.Env, slug: string) => ownerGateStub(env.APP_ROOMS, slug);

const background = (ctx: OwnerContext, event: string, work: Promise<unknown>): void => {
  const settled = work.then(
    () => undefined,
    (error: unknown) => console.error(JSON.stringify({ event, message: error instanceof Error ? error.message : String(error) })),
  );
  if (ctx.waitUntil) ctx.waitUntil(settled);
};

const liveRow = (db: OwnerDbReader, viewId: string, now: number): LinkRow | null =>
  db.one<LinkRow>("SELECT * FROM together_links WHERE view_id = ? AND ended_at IS NULL AND expires_at > ?", viewId, now) ?? null;

const toLink = (env: Cloudflare.Env, row: LinkRow): TogetherLink => ({
  slug: row.slug,
  url: buildCanvasShareUrl(baseUrlOf(env), row.slug),
  title: row.title,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
});

export const listTogetherLinks = (db: OwnerDbReader, env: Cloudflare.Env, now: number): TogetherLink[] =>
  db.all<LinkRow>("SELECT * FROM together_links WHERE ended_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 100", now).map((row) => toLink(env, row));

export const viewGuests = (db: OwnerDbReader, viewId: string, now: number): { guests?: ViewStorageGuests } => {
  const rows = db.all<{ ended_at: number | null; expires_at: number }>("SELECT ended_at, expires_at FROM together_links WHERE view_id = ?", viewId);
  if (rows.length === 0) return {};
  return { guests: rows.some((row) => row.ended_at === null && row.expires_at > now) ? "live" : "past" };
};

/** Tells the people on a link that the owner's side changed the App's values. */
export const noteOwnerWrite = (ctx: OwnerContext, viewId: string): void => {
  const row = liveRow(ctx.db, viewId, ctx.now);
  if (row) background(ctx, "together_notify_failed", roomOf(ctx.env, row.slug).changed());
};

const refusalOf = (db: OwnerDbReader, viewId: string): TogetherRefusal | null => {
  const view = readIndexedViewRow(db, viewId);
  if (!view || view.kind !== "app") return "not_app";
  if (db.one("SELECT 1 FROM view_helpers WHERE id = ?", viewId)) return "helper";
  return usesPrivateAccess(view.source) ? "private_access" : null;
};

const REFUSAL_TEXT: Record<TogetherRefusal, string> = {
  not_app: "Only an App can be used together.",
  helper: "This App runs something on your computer, so it can't be used together.",
  private_access: "This App works with your Stella or your files, so it can't be used together.",
};

const socketUrl = (env: Cloudflare.Env, slug: string): string => {
  const base = (env as { CLOUD_BUILDER_PUBLIC_URL?: string }).CLOUD_BUILDER_PUBLIC_URL?.replace(/\/+$/u, "");
  if (!base) throw new RpcError("UNAVAILABLE", "Using an App together isn't set up on this server.");
  return `${base.replace(/^http/u, "ws")}${togetherSocketPath(slug)}`;
};

const putPage = (ctx: OwnerContext, slug: string, view: ShareableView, expiresAt: number): Promise<void> =>
  putObject(ctx, keyForSlug(slug), viewPayloadBytes(view, { socket: socketUrl(ctx.env, slug) }), { expiresAt, visibility: "public", view: true });

const endRow = async (ctx: OwnerContext, slug: string): Promise<void> => {
  ctx.db.run("UPDATE together_links SET ended_at = ? WHERE slug = ? AND ended_at IS NULL", ctx.now, slug);
  const outcomes = await Promise.allSettled([
    roomOf(ctx.env, slug).end(),
    deleteShareObjects(bucketOf(ctx.env), { slug, r2_key: keyForSlug(slug), asset_count: 0 }),
  ]);
  if (outcomes.some((outcome) => outcome.status === "rejected")) ctx.jobs.schedule(EXPIRE_JOB, ctx.now + 30_000, { slug }, { id: `${EXPIRE_JOB}:${slug}` });
  else ctx.jobs.cancel(`${EXPIRE_JOB}:${slug}`);
};

const start = async (ctx: OwnerContext, args: { viewId: string }): Promise<TogetherLink> => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "together.change", RATE, "Too many changes to shares. Please wait a moment.");
  const existing = liveRow(ctx.db, args.viewId, ctx.now);
  if (existing) return toLink(ctx.env, existing);
  const view = readIndexedViewRow(ctx.db, args.viewId);
  if (!view) throw new RpcError("NOT_FOUND", "This App hasn't reached your account yet. Try again in a moment.");
  const refusal = refusalOf(ctx.db, args.viewId);
  if (refusal) throw new RpcError("BAD_REQUEST", REFUSAL_TEXT[refusal], { reason: `together_${refusal}` });
  const expired = ctx.db.one<LinkRow>("SELECT * FROM together_links WHERE view_id = ? AND ended_at IS NULL", args.viewId);
  if (expired) await endRow(ctx, expired.slug);
  const slug = generateSlug();
  const expiresAt = ctx.now + TOGETHER_LINK_TTL_MS;
  ctx.db.run(
    "INSERT INTO together_links (slug, view_id, title, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    slug, args.viewId, view.title.slice(0, 300) || null, ctx.now, expiresAt,
  );
  ctx.jobs.schedule(EXPIRE_JOB, expiresAt, { slug }, { id: `${EXPIRE_JOB}:${slug}` });
  try {
    await roomOf(ctx.env, slug).begin({ slug, ownerId: ctx.ownerId, ownerGeneration: readOwnerState(ctx.db).generation });
    await putPage(ctx, slug, view, expiresAt);
  } catch (error) {
    await endRow(ctx, slug);
    console.error(JSON.stringify({ event: "together_start_failed", message: error instanceof Error ? error.message : String(error) }));
    throw new RpcError("UNAVAILABLE", "Couldn't make the link. Try again.", { retryable: true });
  }
  return toLink(ctx.env, liveRow(ctx.db, args.viewId, ctx.now)!);
};

export const endTogether = async (ctx: OwnerContext, slug: string): Promise<boolean> => {
  const row = ctx.db.one<LinkRow>("SELECT * FROM together_links WHERE slug = ?", slug);
  if (!row) return false;
  await endRow(ctx, slug);
  return true;
};

/** Ends the links of Apps that left the owner's Apps. */
export const endTogetherForViews = (ctx: OwnerContext, viewIds: readonly string[]): void => {
  for (const viewId of viewIds) {
    const row = liveRow(ctx.db, viewId, ctx.now);
    if (row) background(ctx, "together_end_failed", endRow(ctx, row.slug));
  }
};

/** A new version goes to everyone on the link; one that reaches the owner's Stella, computer or files ends the link instead. */
export const refreshTogether = async (ctx: OwnerContext, changed: ShareableView): Promise<void> => {
  const row = liveRow(ctx.db, changed.id, ctx.now);
  if (!row) return;
  if (refusalOf(ctx.db, changed.id)) return await endRow(ctx, row.slug);
  const view = readIndexedViewRow(ctx.db, changed.id) ?? changed;
  const expiresAt = ctx.now + TOGETHER_LINK_TTL_MS;
  await putPage(ctx, row.slug, view, expiresAt);
  ctx.db.run("UPDATE together_links SET title = ?, expires_at = ? WHERE slug = ?", view.title.slice(0, 300) || row.title, expiresAt, row.slug);
  ctx.jobs.schedule(EXPIRE_JOB, expiresAt, { slug: row.slug }, { id: `${EXPIRE_JOB}:${row.slug}` });
  background(ctx, "together_reload_failed", roomOf(ctx.env, row.slug).reload());
};

const ended = () => new RpcError("NOT_FOUND", "This App isn't shared anymore.", { reason: "together_ended" });

/** The one App a link reaches, checked on every read and write a guest makes. */
const sharedView = (ctx: OwnerContext, slug: string): string => {
  const row = ctx.db.one<LinkRow>("SELECT * FROM together_links WHERE slug = ? AND ended_at IS NULL AND expires_at > ?", slug, ctx.now);
  if (!row) throw ended();
  const open = ctx.db.one(
    `SELECT 1 FROM view_index v LEFT JOIN conversations c ON c.conversation_id = v.conversation_id
      WHERE v.id = ? AND v.removed_at IS NULL AND (c.conversation_id IS NULL OR c.deleted_at IS NULL)`,
    row.view_id,
  );
  if (!open || readOwnerState(ctx.db).closed) throw ended();
  return row.view_id;
};

const slugArg = string({ min: 16, max: 64, pattern: /^[A-Za-z0-9_-]+$/u });
const guestWrite = viewStorageDomain.calls["viewStorage.write"].parse;

const readForGuests = (ctx: OwnerContext, raw: unknown) => {
  const { slug } = object({ slug: slugArg })(raw);
  const { seq, values } = readViewStorage(ctx.db, sharedView(ctx, slug), ctx.ownerId);
  return { seq, values };
};

const writeForGuests = (ctx: OwnerContext, raw: unknown) => {
  const { slug, clear, changes } = raw as { slug: unknown; clear?: unknown; changes?: unknown };
  const viewId = sharedView(ctx, slugArg(slug));
  const write = guestWrite({ viewId, changes, ...(clear === true ? { clear } : {}) }) as ViewStorageWrite;
  const { seq, conflicts } = withWriteScope(
    ctx.db,
    [
      { table: "view_storage", keys: [`view:${viewId}`] },
      { table: "view_storage_views", keys: [`view:${viewId}`] },
    ],
    () => applyViewStorageWrite(ctx, write),
  );
  return { seq, ...(conflicts ? { conflicts } : {}) };
};

const expire = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const slug = (payload as { slug?: unknown } | null)?.slug;
  if (typeof slug !== "string") return;
  const row = ctx.db.one<LinkRow>("SELECT * FROM together_links WHERE slug = ?", slug);
  if (!row || (row.ended_at === null && row.expires_at > ctx.now)) return;
  await endRow(ctx, slug);
};

const viewIdArg = object({ viewId: string({ min: 3, max: 300, pattern: VIEW_INDEX_ID_PATTERN }) });

export const togetherDomain = {
  name: "together",
  migrations: [TOGETHER_MIGRATION],
  calls: {
    "together.start": { scope: "owner", parse: viewIdArg, handler: start },
    "together.stop": {
      scope: "owner",
      parse: object({ slug: slugArg }),
      handler: async (ctx: OwnerContext, args: { slug: string }) => {
        if (!(await endTogether(ctx, args.slug))) throw new RpcError("NOT_FOUND", "Share not found.");
        return { stopped: true as const };
      },
    },
    "together.host": {
      scope: "owner",
      parse: object({ slug: slugArg }),
      handler: async (ctx: OwnerContext, args: { slug: string }) => {
        enforceOwnerRateLimit(ctx.db, ctx.now, "together.host", { count: 120, windowMs: 60_000 }, "Please wait a moment.");
        sharedView(ctx, args.slug);
        const ticket = await roomOf(ctx.env, args.slug).hostTicket();
        return { socket: `${socketUrl(ctx.env, args.slug)}?host=${ticket}` };
      },
    },
  },
  views: {
    "together.status": {
      parse: viewIdArg,
      tables: ["together_links", "view_index", "view_helpers"],
      read: (ctx, args): TogetherStatus => {
        const row = liveRow(ctx.db, args.viewId, ctx.now);
        return { link: row ? toLink(ctx.env, row) : null, refusal: refusalOf(ctx.db, args.viewId) };
      },
    },
  },
  internal: {
    "together.read": readForGuests,
    "together.write": writeForGuests,
  },
  jobs: { [EXPIRE_JOB]: { run: expire } },
  purge: async (ctx: OwnerContext) => {
    const rows = ctx.db.all<LinkRow>("SELECT * FROM together_links LIMIT ?", PURGE_BATCH);
    for (const row of rows) {
      if (row.ended_at === null) {
        await roomOf(ctx.env, row.slug).end();
        await deleteShareObjects(bucketOf(ctx.env), { slug: row.slug, r2_key: keyForSlug(row.slug), asset_count: 0 });
      }
      ctx.jobs.cancel(`${EXPIRE_JOB}:${row.slug}`);
      ctx.db.run("DELETE FROM together_links WHERE slug = ?", row.slug);
    }
    return { pending: rows.length === PURGE_BATCH };
  },
} satisfies OwnerDomain;

