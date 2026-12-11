import {
  UPDATE_PREPARER_STALE_MS,
  UPDATE_REQUEST_TTL_MS,
  type AppSourceCalls,
  type AppSourceForkRemote,
  type AppSourceRemote,
  type AppSourceUpdate,
  type AppSourceUpdateRequest,
  type AppSourceViews,
} from "@stella/contracts/backend/app-source";
import { evictUpstreamRemote, readUpstreamRemote } from "../../app-source-bootstrap.js";
import { log } from "../../build-session/shared/keys.js";
import { array, boolean, empty, nullable, object, optional, string } from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { OwnerContext, OwnerDbReader, OwnerDomain } from "../registry.js";

const UPSTREAM_REPO = "upstream";
const TOKEN_TTL_SECONDS = 60 * 60;
const TOKEN_MIN_REMAINING_MS = 10 * 60_000;
// Cap cached fork token reuse to 5 minutes so revoked tokens or out-of-band deleted forks recover quickly,
// while single-flight coalescing still absorbs bursts from multiple devices on the same account.
const FORK_TOKEN_CACHE_TTL_MS = 5 * 60_000;
const FORK_RETRY_MS = 2_000;
// Artifacts takes minutes to make a fork (2-4 seen in prod), so asking again every couple of seconds only adds load.
const FORK_PREPARING_RETRY_MS = 15_000;
const PREP_KEEP = 16;
const PREP_KEEP_MS = 14 * 24 * 60 * 60_000;
// Far more than one account's live requests in a day; the cap only bounds what a misbehaving device can add.
const REQUESTS_KEEP = 32;
const PRUNE_INTERVAL_MS = 60 * 60_000;
const RENDERER_UPLOAD_PIN_MS = 5 * 60_000;

// Per-OwnerGate DO in-memory cache keys (never shared across owners; cleared on purge except MEM_PURGE_GEN).
const MEM_PURGE_GEN = "appSource:purgeGen";
const MEM_FORK = "appSource:fork";
const MEM_FORK_TOKEN = "appSource:forkToken";
const MEM_FORK_TOKEN_INFLIGHT = "appSource:forkTokenInflight";
const MEM_FORK_CREATE_INFLIGHT = "appSource:forkCreateInflight";
const MEM_WEB_RENDERER = "appSource:webRenderer";
const MEM_WEB_RENDERER_UPLOADS = "appSource:webRendererUploads";
const MEM_AUTO_UPDATE = "appSource:autoUpdate";
const MEM_PREP_PRUNED_AT = "appSource:prepPrunedAt";
const MEM_REQ_PRUNED_AT = "appSource:reqPrunedAt";

export const APP_SOURCE_MIGRATION = {
  id: "app-source.1-fork",
  statements: [
    `CREATE TABLE app_source_fork (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       name TEXT NOT NULL,
       remote TEXT NOT NULL,
       default_branch TEXT NOT NULL,
       created_at INTEGER NOT NULL
     )`,
  ],
};

export const APP_SOURCE_WEB_RENDERER_MIGRATION = {
  id: "app-source.2-web-renderer",
  statements: [
    `CREATE TABLE web_renderer (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       tree_sha TEXT NOT NULL,
       previous_tree_sha TEXT,
       uploaded_at INTEGER NOT NULL
     )`,
  ],
};

export const APP_SOURCE_FORK_PUSH_MIGRATION = {
  id: "app-source.3-fork-push",
  statements: [
    `CREATE TABLE app_source_fork_push (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       tip TEXT NOT NULL,
       pushed_at INTEGER NOT NULL
     )`,
  ],
};

export const APP_SOURCE_UPDATE_MIGRATION = {
  id: "app-source.4-update",
  statements: [
    `CREATE TABLE app_source_update (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       version TEXT NOT NULL,
       preparer_device_id TEXT,
       preparer_device TEXT,
       preparer_base TEXT,
       preparer_at INTEGER,
       result_sha TEXT,
       result_base TEXT,
       result_device_id TEXT,
       result_device TEXT,
       unresolved TEXT,
       apply_device_id TEXT,
       apply_device TEXT,
       apply_targets TEXT,
       apply_at INTEGER,
       updated_at INTEGER NOT NULL
     )`,
  ],
};

// One account is one Stella on every computer: an Update applies to all of them (no per-computer targets), and
// whether new versions go in by themselves is the account's choice, not each computer's.
export const APP_SOURCE_ACCOUNT_WIDE_MIGRATION = {
  id: "app-source.5-account-wide",
  statements: [
    "ALTER TABLE app_source_update DROP COLUMN apply_targets",
    `CREATE TABLE app_source_settings (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       auto_update INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
  ],
};

// Preparing a version (merge claim and result) and delivering an Update are separate: one row per version for each,
// so a claim or result for one release, or a later request for another, can't wipe a request an offline computer has
// yet to see.
export const APP_SOURCE_UPDATE_DELIVERY_MIGRATION = {
  id: "app-source.6-update-delivery",
  statements: [
    `CREATE TABLE app_source_update_prep (
       version TEXT PRIMARY KEY,
       preparer_device_id TEXT,
       preparer_device TEXT,
       preparer_base TEXT,
       preparer_at INTEGER,
       result_sha TEXT,
       result_base TEXT,
       result_device_id TEXT,
       result_device TEXT,
       unresolved TEXT,
       updated_at INTEGER NOT NULL
     )`,
    `INSERT INTO app_source_update_prep (version, preparer_device_id, preparer_device, preparer_base, preparer_at,
       result_sha, result_base, result_device_id, result_device, unresolved, updated_at)
     SELECT version, preparer_device_id, preparer_device, preparer_base, preparer_at,
       result_sha, result_base, result_device_id, result_device, unresolved, updated_at FROM app_source_update`,
    `CREATE TABLE app_source_update_request (
       version TEXT PRIMARY KEY,
       device_id TEXT NOT NULL,
       device TEXT NOT NULL,
       requested_at INTEGER NOT NULL
     )`,
    `INSERT INTO app_source_update_request (version, device_id, device, requested_at)
     SELECT version, apply_device_id, COALESCE(apply_device, ''), apply_at FROM app_source_update
     WHERE apply_device_id IS NOT NULL AND apply_at IS NOT NULL`,
    "DROP TABLE app_source_update",
  ],
};

export const webRendererPrefix = (forkName: string) => `web-renderers/${forkName}/`;
export const TREE_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

type ForkRow = { name: string; remote: string; default_branch: string };
type WebRendererRow = { tree_sha: string; previous_tree_sha: string | null };
type CachedForkToken = { forkName: string; token: string; expiresAt: number; cacheUntil: number };
type ForkTokenInflight = { forkName: string; gen: number; promise: Promise<{ token: string; expiresAt: number } | null> };
type ForkCreateInflight = { gen: number; promise: Promise<{ row: ForkRow; fresh: boolean }> };

const purgeGen = (db: OwnerDbReader): number =>
  (db.memory?.get(MEM_PURGE_GEN) as number | undefined) ?? 0;

const assertNotPurged = (db: OwnerDbReader, expectedGen: number): void => {
  if (purgeGen(db) !== expectedGen) {
    throw new RpcError("CONFLICT", "Account state changed. Please retry.");
  }
};

const artifactsCode = (error: unknown): string | null =>
  error instanceof Error && error.name === "ArtifactsError"
    ? String((error as { code?: unknown }).code ?? "")
    : null;

const forkName = async (ownerId: string): Promise<string> => {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`stella-app-fork-v1\0${ownerId}`)),
  );
  return `u-${[...digest.slice(0, 12)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
};

const unavailable = (message: string, retryAfterMs = FORK_RETRY_MS) =>
  new RpcError("UNAVAILABLE", message, { retryable: true, retryAfterMs });

const preparing = () =>
  unavailable("Your copy of Stella's source is still being prepared.", FORK_PREPARING_RETRY_MS);

const withRepo = async <T>(artifacts: Artifacts, name: string, work: (repo: ArtifactsRepo) => Promise<T>): Promise<T> => {
  let repo: ArtifactsRepo;
  try {
    repo = await artifacts.get(name);
  } catch (error) {
    const code = artifactsCode(error);
    if (code === "FORK_IN_PROGRESS" || code === "CREATE_IN_PROGRESS") throw preparing();
    if (code === "NOT_FOUND" && name === UPSTREAM_REPO) {
      throw unavailable("Stella's source has not been published yet.");
    }
    throw error;
  }
  try {
    return await work(repo);
  } finally {
    (repo as unknown as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.();
  }
};

const mintToken = async (repo: ArtifactsRepo, scope: "read" | "write") => {
  const minted = await repo.createToken(scope, TOKEN_TTL_SECONDS);
  return { token: minted.plaintext, expiresAt: Date.parse(minted.expiresAt) };
};

const readFork = (db: OwnerDbReader): ForkRow | null => {
  const cached = db.memory?.get(MEM_FORK) as { row: ForkRow | null } | undefined;
  if (cached !== undefined) return cached.row;
  const row = db.one<ForkRow>("SELECT name, remote, default_branch FROM app_source_fork WHERE id = 1");
  db.memory?.set(MEM_FORK, { row });
  return row;
};

const setForkCache = (db: OwnerDbReader, row: ForkRow | null): void => {
  db.memory?.set(MEM_FORK, { row });
};

const readWebRendererRow = (db: OwnerDbReader): WebRendererRow | null => {
  const cached = db.memory?.get(MEM_WEB_RENDERER) as { row: WebRendererRow | null } | undefined;
  if (cached !== undefined) return cached.row;
  const row = db.one<WebRendererRow>("SELECT tree_sha, previous_tree_sha FROM web_renderer WHERE id = 1");
  db.memory?.set(MEM_WEB_RENDERER, { row });
  return row;
};

const setWebRendererCache = (db: OwnerDbReader, row: WebRendererRow | null): void => {
  db.memory?.set(MEM_WEB_RENDERER, { row });
};

const activeRendererUploads = (db: OwnerDbReader, now: number): Map<string, number> => {
  let uploads = db.memory?.get(MEM_WEB_RENDERER_UPLOADS) as Map<string, number> | undefined;
  if (!uploads) {
    uploads = new Map();
    db.memory?.set(MEM_WEB_RENDERER_UPLOADS, uploads);
  }
  for (const [sha, until] of uploads) {
    if (until <= now) uploads.delete(sha);
  }
  return uploads;
};

// The owner's fork row, making the fork first when there is none (`fresh`: made by this call).
// Fenced against concurrent owner reset/purge via `MEM_PURGE_GEN`.
const ensureFork = async (ctx: OwnerContext, gen: number): Promise<{ row: ForkRow; fresh: boolean }> => {
  assertNotPurged(ctx.db, gen);
  const existing = readFork(ctx.db);
  if (existing) return { row: existing, fresh: false };
  const inflight = ctx.db.memory?.get(MEM_FORK_CREATE_INFLIGHT) as ForkCreateInflight | undefined;
  if (inflight && inflight.gen === gen) {
    const result = await inflight.promise;
    assertNotPurged(ctx.db, gen);
    return result;
  }

  const createPromise = (async (): Promise<{ row: ForkRow; fresh: boolean }> => {
    const artifacts = ctx.env.ARTIFACTS;
    const name = await forkName(ctx.ownerId);
    assertNotPurged(ctx.db, gen);
    let fork: ForkRow;
    let createdToken: string | null = null;
    let createdNewFork = false;
    try {
      const created = await withRepo(artifacts, UPSTREAM_REPO, (upstream) =>
        upstream.fork(name, { defaultBranchOnly: true, readOnly: false }),
      );
      fork = { name: created.name, remote: created.remote, default_branch: created.defaultBranch };
      createdToken = created.token;
      createdNewFork = true;
    } catch (error) {
      assertNotPurged(ctx.db, gen);
      const code = artifactsCode(error);
      if (code === "FORK_IN_PROGRESS" || code === "CREATE_IN_PROGRESS") throw preparing();
      if (code !== "ALREADY_EXISTS") {
        log("error", "app_source_fork_failed", { code, message: error instanceof Error ? error.message : String(error) });
        throw error;
      }
      // Made by an earlier call that didn't get to record it. Right after a delete of the same name it can answer
      // not found for a moment; the device's retry finds it.
      const info = await withRepo(artifacts, name, (repo) => repo.info()).catch(() => null);
      assertNotPurged(ctx.db, gen);
      if (!info) throw preparing();
      fork = { name: info.name, remote: info.remote, default_branch: info.defaultBranch };
    }
    if (purgeGen(ctx.db) !== gen) {
      // A purge started while the fork was being created; clean up any newly created fork and abort
      // without touching SQLite or cache.
      if (createdNewFork) {
        await artifacts.delete(name).catch(() => {});
      }
      assertNotPurged(ctx.db, gen);
    }
    if (createdToken) {
      // The token a fork comes with is never handed out. Revoking it is tidiness, not something to fail the fork
      // over: a fork made seconds after its name was deleted can answer not found here for a moment.
      const token = createdToken;
      await withRepo(artifacts, name, (repo) => repo.revokeToken(token)).catch((error: unknown) =>
        log("info", "app_source_fork_token_revoke_failed", {
          fork: name,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    if (purgeGen(ctx.db) !== gen) {
      if (createdNewFork) {
        await artifacts.delete(name).catch(() => {});
      }
      assertNotPurged(ctx.db, gen);
    }
    ctx.db.run(
      "INSERT OR IGNORE INTO app_source_fork (id, name, remote, default_branch, created_at) VALUES (1, ?, ?, ?, ?)",
      fork.name,
      fork.remote,
      fork.default_branch,
      ctx.now,
    );
    const stored =
      ctx.db.one<ForkRow>("SELECT name, remote, default_branch FROM app_source_fork WHERE id = 1") ?? fork;
    setForkCache(ctx.db, stored);
    ctx.db.memory?.delete(MEM_FORK_TOKEN);
    ctx.db.memory?.delete(MEM_FORK_TOKEN_INFLIGHT);
    return { row: stored, fresh: true };
  })().finally(() => {
    const current = ctx.db.memory?.get(MEM_FORK_CREATE_INFLIGHT) as ForkCreateInflight | undefined;
    if (current?.promise === createPromise) {
      ctx.db.memory?.delete(MEM_FORK_CREATE_INFLIGHT);
    }
  });

  ctx.db.memory?.set(MEM_FORK_CREATE_INFLIGHT, { gen, promise: createPromise } satisfies ForkCreateInflight);
  const result = await createPromise;
  assertNotPurged(ctx.db, gen);
  return result;
};

const publicHost = (url: string | undefined): string => {
  if (!url) return "default";
  try {
    return new URL(url).host || "default";
  } catch {
    return "default";
  }
};

const upstreamRemote = async (ctx: OwnerContext, forceRefresh = false): Promise<AppSourceRemote> => {
  const host = publicHost(ctx.env.CLOUD_BUILDER_PUBLIC_URL);
  try {
    return await readUpstreamRemote(ctx.env.ARTIFACTS, host, { forceRefresh });
  } catch (error) {
    const code = artifactsCode(error);
    if (code === "NOT_FOUND" || code === "UNAUTHORIZED" || code === "FORBIDDEN") {
      await evictUpstreamRemote(ctx.env.ARTIFACTS, host).catch(() => {});
    }
    if (code === "FORK_IN_PROGRESS" || code === "CREATE_IN_PROGRESS") throw preparing();
    if (code === "NOT_FOUND") {
      throw unavailable("Stella's source has not been published yet.");
    }
    throw error;
  }
};

// A write token for the owner's fork, or null when its repo is gone (deleted by a cleanup, or out of band). With
// `dropMissing` the row goes too, so the next device that needs a fork makes a fresh one instead of every call
// failing NOT_FOUND. Cached per owner DO for at most FORK_TOKEN_CACHE_TTL_MS, single-flighted, and fenced by `gen`.
const forkToken = async (
  ctx: OwnerContext,
  fork: ForkRow,
  dropMissing: boolean,
  gen: number,
  forceRefresh = false,
) => {
  assertNotPurged(ctx.db, gen);
  const now = Math.max(Date.now(), ctx.now);
  if (!forceRefresh) {
    const cached = ctx.db.memory?.get(MEM_FORK_TOKEN) as CachedForkToken | undefined;
    if (
      cached &&
      cached.forkName === fork.name &&
      cached.cacheUntil > now &&
      cached.expiresAt - TOKEN_MIN_REMAINING_MS > now
    ) {
      return { token: cached.token, expiresAt: cached.expiresAt };
    }
    if (dropMissing) {
      const inflight = ctx.db.memory?.get(MEM_FORK_TOKEN_INFLIGHT) as ForkTokenInflight | undefined;
      if (inflight && inflight.forkName === fork.name && inflight.gen === gen) {
        const result = await inflight.promise;
        assertNotPurged(ctx.db, gen);
        return result;
      }
    }
  } else {
    ctx.db.memory?.delete(MEM_FORK_TOKEN);
    ctx.db.memory?.delete(MEM_FORK_TOKEN_INFLIGHT);
  }

  const mintPromise = (async () => {
    try {
      const minted = await withRepo(ctx.env.ARTIFACTS, fork.name, (repo) => mintToken(repo, "write"));
      assertNotPurged(ctx.db, gen);
      const mintedNow = Math.max(Date.now(), ctx.now);
      const cacheUntil = Math.min(mintedNow + FORK_TOKEN_CACHE_TTL_MS, minted.expiresAt - TOKEN_MIN_REMAINING_MS);
      if (cacheUntil > mintedNow) {
        ctx.db.memory?.set(MEM_FORK_TOKEN, {
          forkName: fork.name,
          token: minted.token,
          expiresAt: minted.expiresAt,
          cacheUntil,
        } satisfies CachedForkToken);
      } else {
        ctx.db.memory?.delete(MEM_FORK_TOKEN);
      }
      return minted;
    } catch (error) {
      assertNotPurged(ctx.db, gen);
      const code = artifactsCode(error);
      if (code === "NOT_FOUND" || code === "UNAUTHORIZED" || code === "FORBIDDEN") {
        ctx.db.memory?.delete(MEM_FORK_TOKEN);
      }
      if (code !== "NOT_FOUND") throw error;
      if (dropMissing) {
        log("info", "app_source_fork_missing", { fork: fork.name });
        ctx.db.run("DELETE FROM app_source_fork WHERE id = 1 AND name = ?", fork.name);
        setForkCache(ctx.db, null);
      }
      return null;
    }
  })().finally(() => {
    if (!dropMissing) return;
    const current = ctx.db.memory?.get(MEM_FORK_TOKEN_INFLIGHT) as ForkTokenInflight | undefined;
    if (current?.promise === mintPromise) ctx.db.memory?.delete(MEM_FORK_TOKEN_INFLIGHT);
  });

  if (dropMissing) {
    ctx.db.memory?.set(MEM_FORK_TOKEN_INFLIGHT, {
      forkName: fork.name,
      gen,
      promise: mintPromise,
    } satisfies ForkTokenInflight);
  }
  const result = await mintPromise;
  assertNotPurged(ctx.db, gen);
  return result;
};

const forkRemote = async (
  ctx: OwnerContext,
  create: boolean,
  gen: number,
  forceRefresh = false,
): Promise<AppSourceForkRemote | null> => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assertNotPurged(ctx.db, gen);
    const existing = readFork(ctx.db);
    const fork = create ? await ensureFork(ctx, gen) : existing && { row: existing, fresh: false };
    assertNotPurged(ctx.db, gen);
    if (!fork) return null;
    const { row } = fork;
    // A fork made just now that can't be read yet is still settling, not gone: the device retries.
    const refresh = forceRefresh || fork.fresh || attempt > 0;
    const token = fork.fresh
      ? await forkToken(ctx, row, false, gen, refresh).catch((error: unknown) => {
          if (error instanceof RpcError && error.code === "CONFLICT") throw error;
          return null;
        })
      : await forkToken(ctx, row, true, gen, refresh);
    assertNotPurged(ctx.db, gen);
    if (token) return { name: row.name, remote: row.remote, defaultBranch: row.default_branch, ...token };
    if (!create) return null;
    if (fork.fresh) break;
  }
  throw preparing();
};

const limitAccess = (ctx: OwnerContext) =>
  enforceOwnerRateLimit(ctx.db, ctx.now, "appSource.access", { count: 60, windowMs: 60_000 }, "Too many source requests. Please wait a moment.");

// Makes the owner's fork when there is none: a device calls this only when it has changes of its own to push (and
// desktops from before appSource.remotes call it on every update check, so they keep getting the fork they expect).
const access = async (ctx: OwnerContext): Promise<AppSourceCalls["appSource.access"]["result"]> => {
  limitAccess(ctx);
  const gen = purgeGen(ctx.db);
  const [fork, upstream] = await Promise.all([forkRemote(ctx, true, gen), upstreamRemote(ctx)]);
  assertNotPurged(ctx.db, gen);
  if (!fork) throw preparing();
  return { fork, upstream };
};

// What a device reads: published Stella, and the owner's fork only if one exists. Most owners never change Stella,
// and every fork is billed as a full copy of the source, so reading never makes one.
const remotes = async (ctx: OwnerContext): Promise<AppSourceCalls["appSource.remotes"]["result"]> => {
  limitAccess(ctx);
  const gen = purgeGen(ctx.db);
  const [fork, upstream] = await Promise.all([forkRemote(ctx, false, gen), upstreamRemote(ctx)]);
  assertNotPurged(ctx.db, gen);
  return { fork, upstream };
};

const forkNameOf = (db: OwnerDbReader) => readFork(db)?.name ?? null;

const webRenderer = (ctx: OwnerContext): AppSourceCalls["appSource.webRenderer"]["result"] => {
  const fork = forkNameOf(ctx.db);
  if (!fork) return null;
  const row = readWebRendererRow(ctx.db);
  return row ? { path: `u/${fork}/${row.tree_sha}/` } : null;
};

const webRendererForkArgs = object({
  uploadingTreeSha: optional(string({ pattern: TREE_SHA_PATTERN })),
});

const webRendererFork = (ctx: OwnerContext, args: unknown) => {
  const { uploadingTreeSha } = webRendererForkArgs(args ?? {});
  const fork = forkNameOf(ctx.db);
  if (!fork) {
    return { forkName: null, treeSha: null, previousTreeSha: null, uploadingTreeShas: [] as string[] };
  }
  const uploads = activeRendererUploads(ctx.db, ctx.now);
  if (uploadingTreeSha) {
    uploads.set(uploadingTreeSha, ctx.now + RENDERER_UPLOAD_PIN_MS);
  }
  const row = readWebRendererRow(ctx.db);
  return {
    forkName: fork,
    treeSha: row?.tree_sha ?? null,
    previousTreeSha: row?.previous_tree_sha ?? null,
    uploadingTreeShas: [...uploads.keys()],
  };
};

const recordWebRendererArgs = object({
  treeSha: string({ pattern: TREE_SHA_PATTERN }),
  requireReferenced: optional(boolean()),
});

const recordWebRenderer = (
  ctx: OwnerContext,
  args: unknown,
): { retired: string | null; retiredAt: number; reuploadRequired: boolean } => {
  const { treeSha, requireReferenced } = recordWebRendererArgs(args);
  if (!forkNameOf(ctx.db)) {
    throw new RpcError("CONFLICT", "You have no copy of Stella's source yet.");
  }
  const row = readWebRendererRow(ctx.db);
  // If the caller skipped uploading assets because an earlier snapshot showed `treeSha` as current
  // or previous, verify inside the DO that it is still referenced before activating it.
  if (requireReferenced && row?.tree_sha !== treeSha && row?.previous_tree_sha !== treeSha) {
    return { retired: null, retiredAt: ctx.now, reuploadRequired: true };
  }
  const uploads = ctx.db.memory?.get(MEM_WEB_RENDERER_UPLOADS) as Map<string, number> | undefined;
  uploads?.delete(treeSha);
  if (row?.tree_sha === treeSha) {
    return { retired: null, retiredAt: ctx.now, reuploadRequired: false };
  }
  const nextPrevious = row?.tree_sha ?? null;
  ctx.db.run(
    `INSERT INTO web_renderer (id, tree_sha, previous_tree_sha, uploaded_at) VALUES (1, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET tree_sha = excluded.tree_sha,
       previous_tree_sha = excluded.previous_tree_sha, uploaded_at = excluded.uploaded_at`,
    treeSha,
    nextPrevious,
    ctx.now,
  );
  setWebRendererCache(ctx.db, { tree_sha: treeSha, previous_tree_sha: nextPrevious });
  const retired = row?.previous_tree_sha ?? null;
  return {
    retired: retired && retired !== treeSha ? retired : null,
    retiredAt: ctx.now,
    reuploadRequired: false,
  };
};

const forkPushed = (
  ctx: OwnerContext,
  args: AppSourceCalls["appSource.forkPushed"]["args"],
): AppSourceCalls["appSource.forkPushed"]["result"] => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "appSource.forkPushed", { count: 30, windowMs: 60_000 }, "Too many source pushes. Please wait a moment.");
  const last = ctx.db.one<{ pushed_at: number }>("SELECT pushed_at FROM app_source_fork_push WHERE id = 1");
  const pushedAt = Math.max(ctx.now, (last?.pushed_at ?? 0) + 1);
  ctx.db.run(
    `INSERT INTO app_source_fork_push (id, tip, pushed_at) VALUES (1, ?, ?)
     ON CONFLICT (id) DO UPDATE SET tip = excluded.tip, pushed_at = excluded.pushed_at`,
    args.tip,
    pushedAt,
  );
  return { pushedAt };
};

const forkPush = (db: OwnerDbReader): AppSourceViews["appSource.fork"]["result"] => {
  const row = db.one<{ tip: string; pushed_at: number }>("SELECT tip, pushed_at FROM app_source_fork_push WHERE id = 1");
  return { tip: row?.tip ?? null, pushedAt: row?.pushed_at ?? null };
};

type PrepRow = {
  version: string;
  preparer_device_id: string | null;
  preparer_device: string | null;
  preparer_base: string | null;
  preparer_at: number | null;
  result_sha: string | null;
  result_base: string | null;
  result_device_id: string | null;
  result_device: string | null;
  unresolved: string | null;
  updated_at: number;
};

type RequestRow = { version: string; device_id: string; device: string; requested_at: number };

const parseList = (text: string | null): string[] | null => {
  if (text === null) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : null;
  } catch {
    return null;
  }
};

const requestOf = (row: RequestRow): AppSourceUpdateRequest => ({
  version: row.version,
  deviceId: row.device_id,
  device: row.device,
  at: row.requested_at,
});

const updateOf = (version: string, row: PrepRow | null, request: RequestRow | null): AppSourceUpdate => ({
  version,
  preparer:
    row?.preparer_device_id && row.preparer_base
      ? {
          deviceId: row.preparer_device_id,
          device: row.preparer_device ?? "",
          base: row.preparer_base,
          at: row.preparer_at ?? row.updated_at,
        }
      : null,
  result:
    row?.result_sha && row.result_base && row.result_device_id
      ? {
          sha: row.result_sha,
          base: row.result_base,
          deviceId: row.result_device_id,
          device: row.result_device ?? "",
        }
      : null,
  unresolved: parseList(row?.unresolved ?? null),
  apply: request ? { deviceId: request.device_id, device: request.device, at: request.requested_at } : null,
  updatedAt: Math.max(row?.updated_at ?? 0, request?.requested_at ?? 0),
});

const readPrepRow = (db: OwnerDbReader, version: string) =>
  db.one<PrepRow>("SELECT * FROM app_source_update_prep WHERE version = ?", version);

const liveRequests = (db: OwnerDbReader, now: number) =>
  db.all<RequestRow>(
    "SELECT * FROM app_source_update_request WHERE requested_at > ? ORDER BY requested_at",
    now - UPDATE_REQUEST_TTL_MS,
  );

const liveRequestFor = (db: OwnerDbReader, now: number, version: string) =>
  db.one<RequestRow>(
    "SELECT * FROM app_source_update_request WHERE version = ? AND requested_at > ?",
    version,
    now - UPDATE_REQUEST_TTL_MS,
  );

const updateView = (db: OwnerDbReader, now: number) => {
  const prepared = db.all<PrepRow>("SELECT * FROM app_source_update_prep ORDER BY updated_at");
  const requests = liveRequests(db, now);
  const requestOfVersion = new Map(requests.map((row) => [row.version, row]));
  const preparedVersions = new Set<string>();
  const updates = prepared.map((row) => {
    preparedVersions.add(row.version);
    return updateOf(row.version, row, requestOfVersion.get(row.version) ?? null);
  });
  for (const request of requests) {
    if (!preparedVersions.has(request.version)) updates.push(updateOf(request.version, null, request));
  }
  // Desktops from before per-version preparation read one row: the most recently touched version, as it was.
  const latest = updates.reduce<AppSourceUpdate | null>(
    (best, update) => (!best || update.updatedAt >= best.updatedAt ? update : best),
    null,
  );
  return { update: latest, updates, requests: requests.map(requestOf) };
};

const maybePrunePrep = (ctx: OwnerContext, version: string, inserted: boolean): void => {
  const lastPruned = (ctx.db.memory?.get(MEM_PREP_PRUNED_AT) as number | undefined) ?? 0;
  if (!inserted && ctx.now - lastPruned < PRUNE_INTERVAL_MS) return;
  ctx.db.run(
    `DELETE FROM app_source_update_prep WHERE version != ? AND (updated_at <= ? OR version NOT IN
       (SELECT version FROM app_source_update_prep ORDER BY updated_at DESC LIMIT ?))`,
    version,
    ctx.now - PREP_KEEP_MS,
    PREP_KEEP,
  );
  ctx.db.memory?.set(MEM_PREP_PRUNED_AT, ctx.now);
};

const maybePruneRequests = (ctx: OwnerContext, inserted: boolean): void => {
  const lastPruned = (ctx.db.memory?.get(MEM_REQ_PRUNED_AT) as number | undefined) ?? 0;
  if (!inserted && ctx.now - lastPruned < PRUNE_INTERVAL_MS) return;
  ctx.db.run(
    `DELETE FROM app_source_update_request WHERE requested_at <= ? OR version NOT IN
       (SELECT version FROM app_source_update_request ORDER BY requested_at DESC LIMIT ?)`,
    ctx.now - UPDATE_REQUEST_TTL_MS,
    REQUESTS_KEEP,
  );
  ctx.db.memory?.set(MEM_REQ_PRUNED_AT, ctx.now);
};

const limitUpdates = (ctx: OwnerContext, name: string) =>
  enforceOwnerRateLimit(ctx.db, ctx.now, name, { count: 60, windowMs: 60_000 }, "Too many update requests. Please wait a moment.");

const claimUpdate = (ctx: OwnerContext, args: AppSourceCalls["appSource.claimUpdate"]["args"]) => {
  limitUpdates(ctx, "appSource.claimUpdate");
  const existing = readPrepRow(ctx.db, args.version);
  const stale = existing ? ctx.now - (existing.preparer_at ?? 0) >= UPDATE_PREPARER_STALE_MS : true;
  const held = existing !== null && existing.preparer_device_id !== null && existing.preparer_device_id !== args.deviceId && !stale;
  // A claim whose computer went quiet passes on, even after its model merge
  // gave up (its merge task never came back), so the next computer's task is
  // still the only one. What the model left unresolved is kept only for the
  // same starting point.
  let row = existing;
  if (!existing || (existing.result_sha === null && !held && (existing.unresolved === null || stale))) {
    const nextUnresolved = existing && existing.preparer_base === args.base ? existing.unresolved : null;
    ctx.db.run(
      `INSERT INTO app_source_update_prep (version, preparer_device_id, preparer_device, preparer_base, preparer_at, unresolved, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (version) DO UPDATE SET preparer_device_id = excluded.preparer_device_id,
         preparer_device = excluded.preparer_device, preparer_base = excluded.preparer_base,
         preparer_at = excluded.preparer_at, unresolved = excluded.unresolved, updated_at = excluded.updated_at`,
      args.version,
      args.deviceId,
      args.device,
      args.base,
      ctx.now,
      nextUnresolved,
      ctx.now,
    );
    maybePrunePrep(ctx, args.version, existing === null);
    row = {
      version: args.version,
      preparer_device_id: args.deviceId,
      preparer_device: args.device,
      preparer_base: args.base,
      preparer_at: ctx.now,
      result_sha: existing?.result_sha ?? null,
      result_base: existing?.result_base ?? null,
      result_device_id: existing?.result_device_id ?? null,
      result_device: existing?.result_device ?? null,
      unresolved: nextUnresolved,
      updated_at: ctx.now,
    };
  }
  return { update: updateOf(args.version, row, liveRequestFor(ctx.db, ctx.now, args.version)) };
};

const updatePrepared = (ctx: OwnerContext, args: AppSourceCalls["appSource.updatePrepared"]["args"]) => {
  limitUpdates(ctx, "appSource.updatePrepared");
  const existing = readPrepRow(ctx.db, args.version);
  let row = existing;
  if (args.result) {
    // The one result is the claim holder's (or anyone's while no claim is live), so a computer whose claim passed on
    // can't record over, or publish against, the merge of the computer that took it. Recording it again is harmless.
    const open =
      !existing ||
      existing.preparer_device_id === null ||
      existing.preparer_device_id === args.deviceId ||
      ctx.now - (existing.preparer_at ?? 0) >= UPDATE_PREPARER_STALE_MS;
    const sameResult =
      existing !== null &&
      existing.result_sha === args.result &&
      existing.result_base === args.base &&
      existing.result_device_id === args.deviceId &&
      existing.result_device === args.device &&
      existing.unresolved === null;
    if (!sameResult && (((!existing || existing.result_sha === null) && open) || existing?.result_device_id === args.deviceId)) {
      ctx.db.run(
        `INSERT INTO app_source_update_prep (version, result_sha, result_base, result_device_id, result_device, unresolved, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT (version) DO UPDATE SET result_sha = excluded.result_sha, result_base = excluded.result_base,
           result_device_id = excluded.result_device_id, result_device = excluded.result_device,
           unresolved = NULL, updated_at = excluded.updated_at`,
        args.version,
        args.result,
        args.base,
        args.deviceId,
        args.device,
        ctx.now,
      );
      maybePrunePrep(ctx, args.version, existing === null);
      row = {
        version: args.version,
        preparer_device_id: existing?.preparer_device_id ?? null,
        preparer_device: existing?.preparer_device ?? null,
        preparer_base: existing?.preparer_base ?? null,
        preparer_at: existing?.preparer_at ?? null,
        result_sha: args.result,
        result_base: args.base,
        result_device_id: args.deviceId,
        result_device: args.device,
        unresolved: null,
        updated_at: ctx.now,
      };
    }
  } else if (existing !== null && existing.result_sha === null && existing.preparer_device_id === args.deviceId) {
    // Its model merge gave up, so nobody is merging any more: the claim passes on at once, as a quiet computer's does,
    // and the next computer to start a merge task takes it (keeping what was unresolved, at the same starting point)
    // instead of waiting on this one, which may itself be waiting on that computer's update.
    const unresolvedJson = JSON.stringify(args.unresolved ?? []);
    ctx.db.run(
      // preparer_at 0: no live claim (as a missing one reads), however the computers' clocks differ.
      "UPDATE app_source_update_prep SET unresolved = ?, preparer_at = 0, updated_at = ? WHERE version = ?",
      unresolvedJson,
      ctx.now,
      args.version,
    );
    maybePrunePrep(ctx, args.version, false);
    row = {
      ...existing,
      unresolved: unresolvedJson,
      preparer_at: 0,
      updated_at: ctx.now,
    };
  }
  return { update: updateOf(args.version, row, liveRequestFor(ctx.db, ctx.now, args.version)) };
};

const applyUpdate = (ctx: OwnerContext, args: AppSourceCalls["appSource.applyUpdate"]["args"]) => {
  limitUpdates(ctx, "appSource.applyUpdate");
  // Strictly increasing per version, so pressing it again is a new delivery every computer acts on once.
  const last = ctx.db.one<{ requested_at: number }>(
    "SELECT requested_at FROM app_source_update_request WHERE version = ?",
    args.version,
  );
  const at = Math.max(ctx.now, (last?.requested_at ?? 0) + 1);
  ctx.db.run(
    `INSERT INTO app_source_update_request (version, device_id, device, requested_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (version) DO UPDATE SET device_id = excluded.device_id, device = excluded.device,
       requested_at = excluded.requested_at`,
    args.version,
    args.deviceId,
    args.device,
    at,
  );
  maybePruneRequests(ctx, last === null);
  const request: RequestRow = {
    version: args.version,
    device_id: args.deviceId,
    device: args.device,
    requested_at: at,
  };
  return { update: updateOf(args.version, readPrepRow(ctx.db, args.version), request) };
};

// Direct SQLite read for `appSource.update` live view so trackingReader always records table deps.
const readAutoUpdate = (db: OwnerDbReader): boolean | null => {
  const row = db.one<{ auto_update: number }>("SELECT auto_update FROM app_source_settings WHERE id = 1");
  return row ? row.auto_update !== 0 : null;
};

const readAutoUpdateCached = (db: OwnerDbReader): boolean | null => {
  const cached = db.memory?.get(MEM_AUTO_UPDATE) as { value: boolean | null } | undefined;
  if (cached !== undefined) return cached.value;
  const value = readAutoUpdate(db);
  db.memory?.set(MEM_AUTO_UPDATE, { value });
  return value;
};

const setAutoUpdate = (ctx: OwnerContext, args: AppSourceCalls["appSource.setAutoUpdate"]["args"]) => {
  limitUpdates(ctx, "appSource.setAutoUpdate");
  if (readAutoUpdateCached(ctx.db) === args.on) {
    return { autoUpdate: args.on };
  }
  ctx.db.run(
    `INSERT INTO app_source_settings (id, auto_update, updated_at) VALUES (1, ?, ?)
     ON CONFLICT (id) DO UPDATE SET auto_update = excluded.auto_update, updated_at = excluded.updated_at`,
    args.on ? 1 : 0,
    ctx.now,
  );
  ctx.db.memory?.set(MEM_AUTO_UPDATE, { value: args.on });
  return { autoUpdate: args.on };
};

const clearOwnerMemory = (db: OwnerDbReader): void => {
  db.memory?.delete(MEM_FORK);
  db.memory?.delete(MEM_FORK_TOKEN);
  db.memory?.delete(MEM_FORK_TOKEN_INFLIGHT);
  db.memory?.delete(MEM_FORK_CREATE_INFLIGHT);
  db.memory?.delete(MEM_WEB_RENDERER);
  db.memory?.delete(MEM_WEB_RENDERER_UPLOADS);
  db.memory?.delete(MEM_AUTO_UPDATE);
  db.memory?.delete(MEM_PREP_PRUNED_AT);
  db.memory?.delete(MEM_REQ_PRUNED_AT);
};

const COMMIT_SHA = { pattern: /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/ };
const deviceArgs = {
  deviceId: string({ min: 1, max: 256 }),
  device: string({ max: 256 }),
};
const applyUpdateArgs = object({
  version: string(COMMIT_SHA),
  ...deviceArgs,
  targets: optional(nullable(array(string({ min: 1, max: 256 }), { max: 64 }))),
});

export const appSourceDomain = {
  name: "app-source",
  migrations: [
    APP_SOURCE_MIGRATION,
    APP_SOURCE_WEB_RENDERER_MIGRATION,
    APP_SOURCE_FORK_PUSH_MIGRATION,
    APP_SOURCE_UPDATE_MIGRATION,
    APP_SOURCE_ACCOUNT_WIDE_MIGRATION,
    APP_SOURCE_UPDATE_DELIVERY_MIGRATION,
  ],
  internal: {
    "appSource.webRendererFork": webRendererFork,
    "appSource.recordWebRenderer": recordWebRenderer,
  },
  purge: async (ctx: OwnerContext) => {
    // Fence any in-flight async app-source operations immediately before any await so they cannot
    // re-insert fork rows, repopulate cached credentials, or return pre-purge tokens after reset.
    const nextGen = purgeGen(ctx.db) + 1;
    ctx.db.memory?.set(MEM_PURGE_GEN, nextGen);
    // The fork's name follows from the owner, so a fork whose row never landed is found (and deleted) too.
    const existingFork = forkNameOf(ctx.db);
    clearOwnerMemory(ctx.db);
    const fork = existingFork ?? (await forkName(ctx.ownerId));
    ctx.db.run("DELETE FROM web_renderer");
    ctx.db.run("DELETE FROM app_source_fork_push");
    ctx.db.run("DELETE FROM app_source_update_prep");
    ctx.db.run("DELETE FROM app_source_update_request");
    ctx.db.run("DELETE FROM app_source_settings");
    const bucket = ctx.env.APP_BUILDS;
    const listing = await bucket.list({ prefix: webRendererPrefix(fork), limit: 1000 });
    if (listing.objects.length > 0) await bucket.delete(listing.objects.map((entry) => entry.key));
    if (listing.truncated) return { pending: true };
    try {
      await ctx.env.ARTIFACTS.delete(fork);
    } catch (error) {
      if (artifactsCode(error) !== "NOT_FOUND") throw error;
    }
    ctx.db.run("DELETE FROM app_source_fork");
    if (purgeGen(ctx.db) === nextGen) {
      setForkCache(ctx.db, null);
      setWebRendererCache(ctx.db, null);
    }
    return { pending: false };
  },
  calls: {
    "appSource.webRenderer": {
      scope: "owner",
      parse: empty(),
      handler: (ctx: OwnerContext) => webRenderer(ctx),
    },
    "appSource.access": {
      scope: "owner",
      parse: empty(),
      handler: (ctx: OwnerContext) => access(ctx),
    },
    "appSource.remotes": {
      scope: "owner",
      parse: empty(),
      handler: (ctx: OwnerContext) => remotes(ctx),
    },
    "appSource.forkPushed": {
      scope: "owner",
      parse: object({ tip: string({ pattern: TREE_SHA_PATTERN }) }),
      handler: (ctx: OwnerContext, args: AppSourceCalls["appSource.forkPushed"]["args"]) => forkPushed(ctx, args),
    },
    "appSource.claimUpdate": {
      scope: "owner",
      parse: object({ version: string(COMMIT_SHA), ...deviceArgs, base: string(COMMIT_SHA) }),
      handler: (ctx: OwnerContext, args: AppSourceCalls["appSource.claimUpdate"]["args"]) => claimUpdate(ctx, args),
    },
    "appSource.updatePrepared": {
      scope: "owner",
      parse: object({
        version: string(COMMIT_SHA),
        ...deviceArgs,
        base: string(COMMIT_SHA),
        result: nullable(string(COMMIT_SHA)),
        unresolved: optional(array(string({ max: 1_024 }), { max: 200 })),
      }),
      handler: (ctx: OwnerContext, args: AppSourceCalls["appSource.updatePrepared"]["args"]) => updatePrepared(ctx, args),
    },
    "appSource.applyUpdate": {
      scope: "owner",
      // Desktops from before one-account-one-Stella still send the computers they chose: every computer takes it.
      parse: (args: unknown): AppSourceCalls["appSource.applyUpdate"]["args"] => {
        const { targets: _anyComputers, ...rest } = applyUpdateArgs(args);
        return rest;
      },
      handler: (ctx: OwnerContext, args: AppSourceCalls["appSource.applyUpdate"]["args"]) => applyUpdate(ctx, args),
    },
    "appSource.setAutoUpdate": {
      scope: "owner",
      parse: object({ on: boolean() }),
      handler: (ctx: OwnerContext, args: AppSourceCalls["appSource.setAutoUpdate"]["args"]) => setAutoUpdate(ctx, args),
    },
  },
  views: {
    "appSource.fork": {
      parse: empty(),
      read: (ctx) => forkPush(ctx.db),
    },
    "appSource.update": {
      parse: empty(),
      read: (ctx) => ({ ...updateView(ctx.db, ctx.now), autoUpdate: readAutoUpdate(ctx.db) }),
    },
  },
} satisfies OwnerDomain;
