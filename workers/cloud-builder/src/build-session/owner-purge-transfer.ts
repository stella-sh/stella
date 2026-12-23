import { crewWorldName, unplacedTeam } from "../slack/scope.js";
import { builderServiceSecrets } from "../secret-rotation.js";
import { CONVERSATION_IMAGES_ROOT } from "../conversation-images.js";
import type { LegacyDirectoryBackup as DirectoryBackup } from "../sandbox-client.js";
import { sha256Hex } from "../hash.js";
import {
  checkpointBackupName,
  checkpointKey,
  worldName,
  worldSandboxId,
} from "../workspace.js";
import { dependencyBackupPrefix } from "../sandbox-dependencies.js";
import { ownerMemoryWorld, wipeWorldMemory } from "../world-memory.js";
import {
  isOwnerAppBuildPrefix,
  ownerAppBuildRoot,
} from "../app-build-artifacts.js";
import type { CloudHomeLeaseRunner } from "../cloud-home-routes.js";
import { withOwnerActivityLease } from "../owner-activity-lease.js";
import { ownerFenceClient } from "../owner-fence-client.js";
import {
  verifyWorldCapability,
  worldCapabilityFromRequest,
} from "../world-capability.js";
import {
  WORLD_BLOB_BATCH_MAX_BYTES,
  WORLD_BLOB_BATCH_MAX_WIRE_BYTES,
  WORLD_STAGED_FILE_LIMIT_BYTES,
  type WorldListingEntry,
} from "../world/types.js";
import {
  boundedBodyStatus,
  bufferBoundedJsonRequest,
} from "../request-ingress.js";
import {
  nativeStateBackupName,
  nativeStateCheckpointPrefix,
  parseNativeStateCheckpointRecord,
} from "../native-state-checkpoint.js";
import type { Env } from "./shared/env.js";
import type {
  OwnerPurgeReport,
  OwnerPurgeRequest,
  WorkspaceBackupDebt,
} from "./shared/types.js";
import { OwnerPurgeFenceError } from "./shared/errors.js";
import {
  backupDebtKey,
  errorMessage,
  json,
  log,
  nativeBackupDebtKey,
  BACKUP_ID_PATTERN,
  R2_SWEEP_MAX_PAGES,
  sweepR2Prefix,
} from "./shared/keys.js";
import { ownerGateStub, released, releasingStub } from "../rpc-release.js";
import { normalizeWorldPath } from "../world/path.js";
import { storedViewPath } from "../world/view.js";
import { busyWorldResponse } from "../world-busy.js";


const singleByteRange = (
  header: string | null,
  size: number,
): { offset: number; length: number } | null | "unsatisfiable" => {
  const match = header ? /^bytes=(\d*)-(\d*)$/u.exec(header.trim()) : null;
  if (!match || (match[1] === "" && match[2] === "")) return null;
  if (match[1] === "") {
    const suffix = Math.min(Number(match[2]), size);
    return suffix > 0 ? { offset: size - suffix, length: suffix } : "unsatisfiable";
  }
  const first = Number(match[1]);
  const last = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (first >= size || last < first) return "unsatisfiable";
  return { offset: first, length: last - first + 1 };
};

export const cloudHomeLeaseRunner =
  (env: Env): CloudHomeLeaseRunner =>
  async (ownerId, ownerGeneration, activityId, operation) => {
    const fence = ownerFenceClient(env.OWNER_GATES, ownerId);
    return await withOwnerActivityLease(
      fence,
      ownerGeneration,
      activityId,
      async (generation, leaseId) =>
        await operation(async () => {
          const asserted = await fence.assert({
            ownerGeneration,
            generation,
            leaseId,
          });
          if (!asserted.ok) throw new OwnerPurgeFenceError();
        }),
    );
  };

export const APP_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const LEGACY_BUILD_PREFIX_PATTERN = /^builds\/[A-Za-z0-9_-]{1,64}$/;

// The sandbox SDK stores `{name}` in `backups/<uuid>/meta.json`.
const sweepBackupsByName = async (
  bucket: R2Bucket,
  name: string,
): Promise<{ deleted: number; done: boolean }> => {
  const backupIds = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < R2_SWEEP_MAX_PAGES; page += 1) {
    const listing = await bucket.list({
      prefix: "backups/",
      limit: 1000,
      ...(cursor ? { cursor } : {}),
    });
    for (const object of listing.objects) {
      const match = object.key.match(/^backups\/([0-9a-f-]{36})\/meta\.json$/i);
      if (!match || !BACKUP_ID_PATTERN.test(match[1]!)) continue;
      const metadata = await bucket.get(object.key);
      if (!metadata) continue;
      const parsed = (await metadata.json().catch(() => null)) as {
        name?: string | null;
      } | null;
      if (parsed?.name === name) backupIds.add(match[1]!);
    }
    if (!listing.truncated) {
      let deleted = 0;
      for (const backupId of backupIds) {
        const swept = await sweepR2Prefix(bucket, `backups/${backupId}/`);
        deleted += swept.deleted;
        if (!swept.done) return { deleted, done: false };
      }
      return { deleted, done: true };
    }
    cursor = listing.cursor;
  }
  return { deleted: 0, done: false };
};

export const purgeNativeStateForWorkspace = async (
  env: Pick<Env, "APP_ROUTES" | "BACKUP_BUCKET">,
  workspaceKey: string,
): Promise<{ deleted: number; keys: number }> => {
  const prefix = nativeStateCheckpointPrefix(workspaceKey);
  const keys: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < R2_SWEEP_MAX_PAGES; page += 1) {
    const listing = await env.APP_ROUTES.list({
      prefix,
      limit: 1_000,
      ...(cursor ? { cursor } : {}),
    });
    keys.push(...listing.keys.map((entry) => entry.name));
    if (listing.list_complete) {
      cursor = undefined;
      break;
    }
    cursor = listing.cursor;
  }
  if (cursor) throw new Error("Native checkpoint listing was truncated.");

  let deleted = 0;
  const debtKey = nativeBackupDebtKey(workspaceKey);
  const debt = await env.APP_ROUTES.get<WorkspaceBackupDebt>(debtKey, "json");
  for (const backupId of debt?.backupIds ?? []) {
    if (!BACKUP_ID_PATTERN.test(backupId)) {
      throw new Error("Native backup debt descriptor is invalid.");
    }
    const swept = await sweepR2Prefix(
      env.BACKUP_BUCKET,
      `backups/${backupId}/`,
    );
    deleted += swept.deleted;
    if (!swept.done) throw new Error("Native backup debt purge was truncated.");
  }
  for (const key of keys) {
    const raw = await env.APP_ROUTES.get<unknown>(key, "json");
    const record = raw ? parseNativeStateCheckpointRecord(raw) : null;
    const backupIds = new Set<string>();
    if (record) {
      for (const version of [
        ...(record.committed ? [record.committed] : []),
        ...record.candidates,
      ]) {
        backupIds.add(version.descriptor.id);
      }
    }
    for (const backupId of backupIds) {
      if (!BACKUP_ID_PATTERN.test(backupId)) {
        throw new Error("Native checkpoint backup descriptor is invalid.");
      }
      const swept = await sweepR2Prefix(
        env.BACKUP_BUCKET,
        `backups/${backupId}/`,
      );
      deleted += swept.deleted;
      if (!swept.done)
        throw new Error("Native checkpoint purge was truncated.");
    }
    const historical = await sweepBackupsByName(
      env.BACKUP_BUCKET,
      await nativeStateBackupName(key),
    );
    deleted += historical.deleted;
    if (!historical.done) {
      throw new Error("Historical native checkpoint purge was truncated.");
    }
    await env.APP_ROUTES.delete(key);
  }
  await env.APP_ROUTES.delete(debtKey);
  return { deleted, keys: keys.length };
};

const destroyOwnerSandboxes = async (env: Env, ownerId: string): Promise<void> => {
  const agents = await ownerGateStub(env.OWNER_GATES, ownerId).agentContainers();
  for (const sandboxId of [...agents, await worldSandboxId(ownerId)]) {
    await releasingStub(env.Sandbox.getByName(sandboxId.toLowerCase())).destroy();
  }
};

/** Do this before wiping either Slack's D1 bindings or the owner's conversation list.
 * Those are our retry journal for crew worlds, including the fallback world assigned
 * to a Slack conversation whose team binding could not be resolved. Saves and forks
 * share the same SQLite database and R2 prefix as their containing world. */
export const deleteOwnerWorlds = async (
  env: Env,
  ownerId: string,
  conversations: string[],
): Promise<boolean> => {
  // Stop every backup producer before sweeping, including for worlds other than the primary.
  await destroyOwnerSandboxes(env, ownerId);
  const { results } = env.DB ? await env.DB.prepare(
    `SELECT team_id, conversation_id FROM slack_threads WHERE owner_id = ?
     UNION SELECT team_id, NULL FROM slack_installations WHERE owner_id = ? OR setup_owner_id = ?
     UNION SELECT team_id, NULL FROM slack_identities WHERE owner_id = ?`,
  ).bind(ownerId, ownerId, ownerId, ownerId).all<{ team_id: string; conversation_id: string | null }>() : { results: [] };
  const teams = new Set(results.map((row) => row.team_id));
  const threads = new Set(conversations);
  for (const row of results) if (row.conversation_id) threads.add(row.conversation_id);
  for (const id of threads) teams.add(await unplacedTeam(id));
  const worlds = [await worldName(ownerId)];
  for (const team of teams) worlds.push(await crewWorldName(ownerId, team));
  for (const world of worlds) {
    if (!(await releasingStub(env.WORLDS.getByName(world)).deleteWorkspace())) return false;
    const swept = await sweepR2Prefix(env.BACKUP_BUCKET, dependencyBackupPrefix(world));
    if (!swept.done) return false;
  }
  return true;
};
export const purgeOwnerStorage = async (
  env: Env,
  ownerId: string,
  request: OwnerPurgeRequest,
): Promise<OwnerPurgeReport> => {
  const pending: string[] = [];
  let deleted = 0;
  const fail = (store: string, error: unknown): void => {
    pending.push(store);
    log("error", "owner_storage_purge_step_failed", {
      store,
      message: errorMessage(error),
    });
  };

  const ownerHash = await sha256Hex(ownerId);
  const prefixTargets: {
    store: string;
    bucket: R2Bucket | undefined;
    prefix: string;
  }[] = [
    {
      store: "agent-home",
      bucket: env.AGENT_HOME,
      prefix: `agent-home/${ownerHash}/`,
    },
    {
      store: "conversations",
      bucket: env.CONVERSATION_ARCHIVE,
      prefix: `conversations/${ownerHash}/`,
    },
    {
      store: "app-builds",
      bucket: env.APP_BUILDS,
      prefix: `${ownerAppBuildRoot(ownerHash)}/`,
    },
    {
      store: "conversation-images",
      bucket: env.DRIVE,
      prefix: `${CONVERSATION_IMAGES_ROOT}${ownerHash}/`,
    },
  ];
  for (const target of prefixTargets) {
    if (!target.bucket) continue;
    try {
      const swept = await sweepR2Prefix(target.bucket, target.prefix);
      deleted += swept.deleted;
      if (!swept.done) pending.push(target.store);
    } catch (error) {
      fail(target.store, error);
    }
  }

  await (async (): Promise<void> => {
    const store = "checkpoint:world";
    try {
      const key = await checkpointKey(ownerId);
      const nativePurge = await purgeNativeStateForWorkspace(env, key);
      deleted += nativePurge.deleted + nativePurge.keys;
      const descriptor = await env.APP_ROUTES.get<DirectoryBackup>(key, "json");
      const debtKey = backupDebtKey(key);
      const debt = await env.APP_ROUTES.get<WorkspaceBackupDebt>(
        debtKey,
        "json",
      );
      const backupIds = new Set<string>(debt?.backupIds ?? []);
      if (descriptor?.id) backupIds.add(descriptor.id);
      let backupSweepFailed = false;
      for (const backupId of backupIds) {
        if (!BACKUP_ID_PATTERN.test(backupId)) {
          pending.push(`${store}:invalid-backup`);
          backupSweepFailed = true;
          continue;
        }
        const swept = await sweepR2Prefix(
          env.BACKUP_BUCKET,
          `backups/${backupId}/`,
        );
        deleted += swept.deleted;
        if (!swept.done) {
          pending.push(store);
          backupSweepFailed = true;
        }
      }
      if (backupSweepFailed) return;
      const historical = await sweepBackupsByName(
        env.BACKUP_BUCKET,
        checkpointBackupName(key),
      );
      deleted += historical.deleted;
      if (!historical.done) {
        pending.push(`${store}:historical-backups`);
        return;
      }
      await env.APP_ROUTES.delete(key);
      await env.APP_ROUTES.delete(debtKey);
      if (descriptor) deleted += 1;
    } catch (error) {
      fail(store, error);
    }
  })();

  await (async (): Promise<void> => {
    const store = "sandbox-dependencies";
    try {
      if (request.mode === "delete") return; // deleteOwnerWorlds already swept every world.
      await destroyOwnerSandboxes(env, ownerId);
      const world = await worldName(ownerId);
      await releasingStub(env.WORLDS.getByName(world)).forgetContainerState();
      const swept = await sweepR2Prefix(
        env.BACKUP_BUCKET,
        dependencyBackupPrefix(world),
      );
      deleted += swept.deleted;
      if (!swept.done) pending.push(store);
    } catch (error) {
      fail(store, error);
    }
  })();

  if (request.mode === "reset") {
    // After the containers are gone, so none can save an old memory file back. The workspace's other files stay:
    // "Delete data" doesn't name them.
    try {
      deleted += await wipeWorldMemory(await ownerMemoryWorld(env.WORLDS, ownerId));
    } catch (error) {
      fail("world-memory", error);
    }
  }

  for (const slug of request.appSlugs ?? []) {
    if (typeof slug !== "string" || !APP_SLUG_PATTERN.test(slug)) {
      pending.push("route:unparseable");
      continue;
    }
    const store = `route:${slug}`;
    try {
      const route = await env.APP_ROUTES.get<{ ownerId?: string }>(
        `app:${slug}`,
        "json",
      );
      if (route && route.ownerId !== ownerId) continue;
      await env.APP_ROUTES.delete(`app:${slug}`);
      if (route) deleted += 1;
    } catch (error) {
      fail(store, error);
    }
  }

  for (const prefix of request.buildPrefixes ?? []) {
    if (
      typeof prefix !== "string" ||
      !(
        LEGACY_BUILD_PREFIX_PATTERN.test(prefix) ||
        isOwnerAppBuildPrefix(prefix, ownerHash)
      )
    ) {
      pending.push("build:unparseable");
      continue;
    }
    try {
      const swept = await sweepR2Prefix(env.APP_BUILDS, `${prefix}/`);
      deleted += swept.deleted;
      if (!swept.done) pending.push(`build:${prefix}`);
    } catch (error) {
      fail(`build:${prefix}`, error);
    }
  }

  return { ok: true, deleted, pending: Array.from(new Set(pending)) };
};

export const boundedIngressRequest = async (
  request: Request,
  maxBytes: number,
): Promise<Request | Response> => {
  try {
    return await bufferBoundedJsonRequest(request, maxBytes);
  } catch (error) {
    const status = boundedBodyStatus(error);
    if (status === null) throw error;
    return json(
      {
        code: status === 413 ? "request_too_large" : "bad_request",
        message:
          status === 413
            ? "Request body is too large."
            : "Malformed JSON request.",
      },
      status,
    );
  }
};

const parseWorldEntries = (entries: unknown[]): WorldListingEntry[] | null => {
  const parsed: WorldListingEntry[] = [];
  for (const value of entries) {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return null;
    const row = value as Record<string, unknown>;
    if (
      typeof row.path !== "string" ||
      (row.kind !== "file" && row.kind !== "dir" && row.kind !== "symlink") ||
      !Number.isSafeInteger(row.mode) ||
      !Number.isSafeInteger(row.mtime) ||
      !Number.isSafeInteger(row.size) ||
      Number(row.size) < 0 ||
      (row.kind === "file" &&
        (typeof row.sha256 !== "string" ||
          !/^[0-9a-f]{64}$/u.test(row.sha256))) ||
      (row.kind === "symlink" && typeof row.target !== "string")
    )
      return null;
    parsed.push({
      path: row.path,
      kind: row.kind,
      mode: Number(row.mode),
      mtime: Number(row.mtime),
      size: Number(row.size),
      ...(typeof row.sha256 === "string" ? { sha256: row.sha256 } : {}),
      ...(typeof row.target === "string" ? { target: row.target } : {}),
    });
  }
  return parsed;
};

const parseWorldPush = (
  value: unknown,
): { entries: WorldListingEntry[]; deleted: string[]; backgroundBase?: WorldListingEntry[]; pushId?: string; lookup?: true } | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { entries, deleted, pushId, lookup, backgroundBase } = value as Record<string, unknown>;
  if (lookup !== undefined && (lookup !== true || typeof pushId !== "string")) return null;
  if (pushId !== undefined && (typeof pushId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/u.test(pushId))) return null;
  if (!Array.isArray(entries) || entries.length > 200_000) return null;
  if (
    !Array.isArray(deleted) ||
    deleted.length > 200_000 ||
    deleted.some((path) => typeof path !== "string")
  )
    return null;
  const parsed = parseWorldEntries(entries);
  if (!parsed) return null;
  if (backgroundBase !== undefined && (!Array.isArray(backgroundBase) || backgroundBase.length > entries.length + deleted.length)) return null;
  const before = backgroundBase === undefined ? undefined : parseWorldEntries(backgroundBase);
  if (before === null) return null;
  return {
    entries: parsed,
    ...(before ? { backgroundBase: before } : {}),
    deleted: deleted as string[],
    ...(typeof pushId === "string" ? { pushId } : {}),
    ...(lookup === true ? { lookup: true as const } : {}),
  };
};

// Existing sandboxes retry 503s (including step=start) nine times. At 25 MiB/s
// each 108 s window covers ~2.6 GiB. Keep ample margin to Bun's 300 s deadline.
const verifyUpload = async (
  stub: ReturnType<Env["WORLDS"]["getByName"]>, sha256: string, uploadId: string, atStart = false,
): Promise<Response> => {
  const until = Date.now() + 108_000;
  do {
    const status = await stub.verifyR2Upload({ sha256, uploadId, until });
    if (status === "stored") return json(atStart ? { exists: true } : { stored: true });
    if (status === "gone") return json({ error: "World blob upload is gone." }, 409);
    if (status === "invalid") return json({ error: "World blob integrity check failed; resend the file." }, 409);
    if (status === "busy") await scheduler.wait(1_000);
  } while (Date.now() < until);
  const response = json({ error: "World blob verification is still in progress." }, 503);
  response.headers.set("Retry-After", "1");
  return response;
};

const handleWorldUpload = async (
  request: Request,
  env: Env,
  stub: ReturnType<Env["WORLDS"]["getByName"]>,
  sha256: string,
): Promise<Response> => {
  const params = new URL(request.url).searchParams;
  const step = params.get("step");
  try {
    if (step === "start" && request.method === "POST") {
      const size = Number(params.get("size"));
      const partBytes = Number(params.get("partBytes"));
      const state = await stub.beginR2Upload({ sha256, size, partBytes });
      if ("checking" in state) return await verifyUpload(stub, sha256, state.checking, true);
      return json(state);
    }
    if (step === "part" && request.method === "PUT") {
      const target = await stub.r2UploadTarget(sha256);
      if (!target) return json({ error: "World blob upload is gone." }, 409);
      const partNumber = Number(params.get("n"));
      const partCount = Math.ceil(target.size / target.partBytes);
      const length = Number(request.headers.get("content-length"));
      if (
        !request.body ||
        !Number.isSafeInteger(partNumber) ||
        partNumber < 1 ||
        partNumber > partCount ||
        length !== Math.min(target.partBytes, target.size - (partNumber - 1) * target.partBytes)
      ) {
        return json({ error: "Malformed world blob part." }, 400);
      }
      const upload = env.WORLDS_BUCKET.resumeMultipartUpload(target.r2Key, target.uploadId);
      let part: R2UploadedPart;
      try {
        part = await upload.uploadPart(partNumber, request.body.pipeThrough(new FixedLengthStream(length)));
      } catch (error) {
        if (!isMissingMultipartUpload(error)) throw error;
        // Another completion may be checking the now-assembled object.
        if (!await env.WORLDS_BUCKET.head(target.r2Key)) {
          await stub.discardR2Upload({ sha256, uploadId: target.uploadId });
        }
        return json({ error: "World blob upload is gone." }, 409);
      }
      const recorded = await stub.recordR2Part({
        sha256,
        uploadId: target.uploadId,
        partNumber,
        etag: part.etag,
      });
      return recorded ? json({ ok: true }) : json({ error: "World blob upload is gone." }, 409);
    }
    if (step === "complete" && request.method === "POST") {
      const target = await stub.r2UploadTarget(sha256);
      if (!target) {
        return (await stub.blobLocation(sha256))
          ? json({ stored: true })
          : json({ error: "World blob upload is gone." }, 409);
      }
      const partCount = Math.ceil(target.size / target.partBytes);
      const parts: R2UploadedPart[] = [];
      for (let partNumber = 1; partNumber <= partCount; partNumber += 1) {
        const etag = target.parts[partNumber];
        if (!etag) return json({ error: `World blob part ${partNumber} is missing.` }, 409);
        parts.push({ partNumber, etag });
      }
      // Completion can succeed even when its reply was lost. Only the bytes of
      // this immutable upload key prove the requested hash, not size or ETags.
      try {
        await env.WORLDS_BUCKET.resumeMultipartUpload(target.r2Key, target.uploadId).complete(parts);
      } catch (error) {
        if (!await env.WORLDS_BUCKET.head(target.r2Key)) {
          if (!isMissingMultipartUpload(error)) throw error;
          await stub.discardR2Upload({ sha256, uploadId: target.uploadId });
          return json({ error: "World blob upload is gone." }, 409);
        }
      }
      return await verifyUpload(stub, sha256, target.uploadId);
    }
    return json({ error: "Malformed world blob upload." }, 400);
  } catch (error) {
    const busy = busyWorldResponse(error, "upload");
    if (busy) return busy;
    const message = errorMessage(error);
    return json({ error: message }, /is invalid|does not match/u.test(message) ? 400 : 503);
  }
};

const isMissingMultipartUpload = (error: unknown): boolean =>
  /NoSuchUpload|upload does not exist|10024/iu.test(errorMessage(error));

type WorldRouteAction =
  | { kind: "export" }
  | { kind: "changes" }
  | { kind: "blob"; sha256: string }
  | { kind: "upload"; sha256: string }
  | { kind: "push" };

/**
 * Every sandbox of an owner reads and writes through the owner's one WorldStore. When a burst overloads it (or it
 * restarts), the route answers a retryable 503 with Retry-After instead of letting the exception escape as a Worker
 * failure, so the sandboxes' backoff spreads them out.
 */
export const handleWorldRoute = async (
  request: Request,
  env: Env,
  world: string,
  action: WorldRouteAction,
): Promise<Response> => {
  try {
    return await serveWorldRoute(request, env, world, action);
  } catch (error) {
    const busy = busyWorldResponse(error, action.kind);
    if (busy) return busy;
    throw error;
  }
};

const serveWorldRoute = async (
  request: Request,
  env: Env,
  world: string,
  action: WorldRouteAction,
): Promise<Response> => {
  const authorization = await verifyWorldCapability({
    secret: builderServiceSecrets(env),
    capability: worldCapabilityFromRequest(request),
    worldName: world,
    now: Date.now(),
  }).catch(() => ({ ok: false as const }));
  if (!authorization.ok)
    return json({ error: "World capability was rejected." }, 403);
  const stub = env.WORLDS.getByName(world);
  const view =
    authorization.claims.k !== undefined ? { key: authorization.claims.k } : undefined;
  if (action.kind === "changes") {
    if (request.method !== "GET")
      return json({ error: "Method not allowed." }, 405);
    const since = Number(new URL(request.url).searchParams.get("since"));
    if (!Number.isSafeInteger(since) || since < 0) {
      return json({ error: "Malformed world revision." }, 400);
    }
    return json(released(await stub.changesSince(since, view)));
  }
  if (action.kind === "upload") return handleWorldUpload(request, env, stub, action.sha256);
  if (action.kind === "blob") {
    if (request.method !== "GET")
      return json({ error: "Method not allowed." }, 405);
    const batch = new URL(request.url).searchParams.get("batch");
    if (batch !== null) {
      const requested = [action.sha256, ...batch.split(",")];
      if (requested.length > 64 || requested.some((sha) => !/^[0-9a-f]{64}$/u.test(sha)) || request.headers.has("range")) {
        return json({ error: "Malformed world blob batch." }, 400);
      }
      let download;
      try {
        download = await stub.download(requested);
      } catch (error) {
        if (errorMessage(error).includes("World download exceeds")) return json({ error: "Batch too large." }, 413);
        throw error;
      }
      if (!download) return json({ error: "World blob was not found." }, 404);
      return new Response(download.body, {
        headers: {
          "content-type": "application/octet-stream",
          "x-stella-world-batch": "1",
          "cache-control": "private, no-store",
        },
      });
    }
    const missing = async () => {
      const response = json({ error: "World blob was not found." }, 404);
      // Never treat a missing current file as success. Restore clients can
      // skip only a version confirmed superseded in their own live view.
      const encoded = request.headers.get("x-stella-world-deferred");
      if (encoded) {
        let path;
        try {
          const local = normalizeWorldPath(decodeURIComponent(encoded));
          path = view ? storedViewPath(view, local) : local;
          if (path) normalizeWorldPath(path);
        } catch {
          return response;
        }
        if (path && (await stub.stat(path))?.sha256 !== action.sha256) {
          response.headers.set("x-stella-world-superseded", "1");
        }
      }
      return response;
    };
    const location = await stub.blobLocation(action.sha256);
    if (!location) return missing();
    const range = singleByteRange(request.headers.get("range"), location.size);
    if (range === "unsatisfiable") {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${location.size}` } });
    }
    // Immutable standalone keys can bypass the store, including for small
    // files. A move may retire the key between lookup and GET. Resolve the
    // hash again on a miss, including when it now points into a pack.
    const get = (key?: string) => key
      ? env.WORLDS_BUCKET.get(key, range ? { range } : {})
      : stub.exportBlob(action.sha256, range ?? undefined);
    let object = await get(location.r2Key);
    if (!object && location.r2Key) {
      const current = await stub.blobLocation(action.sha256);
      if (current && current.size === location.size) object = await get(current.r2Key);
    }
    if (!object || !("body" in object)) return missing();
    return new Response(object.body, {
      status: range ? 206 : 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(range ? range.length : location.size),
        "accept-ranges": "bytes",
        ...(range ? { "content-range": `bytes ${range.offset}-${range.offset + range.length - 1}/${location.size}` } : {}),
        "cache-control": "private, no-store",
      },
    });
  }
  if (action.kind === "export") {
    if (request.method !== "GET")
      return json({ error: "Method not allowed." }, 405);
    const requested = new URL(request.url).searchParams.get("manifest");
    if (requested && !(await stub.manifest(requested, { limit: 1 }))) {
      return json({ error: "World manifest was not found." }, 404);
    }
    const deferR2 = new URL(request.url).searchParams.get("defer") === "r2";
    const exported = await stub.exportTar(requested ?? undefined, view, { deferR2 });
    return new Response(exported.body, {
      headers: {
        "content-type": "application/x-tar",
        "cache-control": "private, no-store",
        "x-stella-world-manifest": exported.manifestId,
        "x-stella-world-revision": String(exported.revision),
      },
    });
  }
  if (request.method !== "POST")
    return json({ error: "Method not allowed." }, 405);
  const blobSha = request.headers.get("x-stella-world-blob-sha256");
  const partOffset = request.headers.get("x-stella-world-blob-offset");
  if (blobSha && partOffset !== null) {
    const size = Number(request.headers.get("x-stella-world-blob-size"));
    const length = Number(request.headers.get("content-length"));
    if (!request.body) return json({ error: "Malformed world blob part." }, 400);
    try {
      const outcome = await stub.putBlobPart(request.body, {
        sha256: blobSha,
        size,
        offset: Number(partOffset),
        length,
      });
      if (!outcome) return json({ received: true });
      return json({ outcomes: [outcome] }, outcome.accepted ? 200 : 422);
    } catch (error) {
      return busyWorldResponse(error, "push-part") ?? json({ error: errorMessage(error) }, 400);
    }
  }
  if (blobSha) {
    const size = Number(request.headers.get("content-length"));
    if (
      !/^[0-9a-f]{64}$/u.test(blobSha) ||
      !request.body ||
      !Number.isSafeInteger(size) ||
      size <= WORLD_BLOB_BATCH_MAX_BYTES ||
      size > WORLD_STAGED_FILE_LIMIT_BYTES
    ) {
      return json({ error: "Malformed world blob upload." }, 400);
    }
    try {
      const outcome = await stub.putBlob(request.body, {
        sha256: blobSha,
        size,
      });
      return json({ outcomes: [outcome] }, outcome.accepted ? 200 : 422);
    } catch (error) {
      return busyWorldResponse(error, "push-blob") ?? json({ error: errorMessage(error) }, 400);
    }
  }
  const requestType = request.headers.get("content-type")?.split(";", 1)[0];
  if (requestType === "application/vnd.stella.world-blobs") {
    if (!request.body) return json({ error: "Missing world blob batch." }, 400);
    const contentLength = Number(request.headers.get("content-length"));
    if (
      Number.isFinite(contentLength) &&
      contentLength > WORLD_BLOB_BATCH_MAX_WIRE_BYTES
    ) {
      return json({ error: "World blob batch exceeds 32 MiB." }, 413);
    }
    try {
      const outcomes = await stub.putBlobs(request.body);
      return json(
        { outcomes },
        outcomes.every((outcome) => outcome.accepted) ? 200 : 422,
      );
    } catch (error) {
      const busy = busyWorldResponse(error, "push-blobs");
      if (busy) return busy;
      const message = errorMessage(error);
      return json(
        { error: message },
        /exceeds the (?:32 MiB request|512 blob) limit/u.test(message)
          ? 413
          : 400,
      );
    }
  }
  const changes = parseWorldPush(await request.json().catch(() => null));
  if (!changes) return json({ error: "Malformed world changes." }, 400);
  if (changes.lookup && changes.pushId) return json(await stub.pushReceiptLookup(changes.pushId));
  const pushed = await stub.pushChanges(changes, view);
  return json({ ok: pushed.missingBlobs.length === 0, ...pushed, directUploads: true });
};
