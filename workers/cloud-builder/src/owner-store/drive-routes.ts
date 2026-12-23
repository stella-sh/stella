import { releasingStub } from "../rpc-release.js";
import { ACCOUNT_PURGE_JOB, ACCOUNT_PURGE_JOB_ID, readOwnerState } from "./domains/account.js";
import { billingPlan } from "./domains/billing.js";
import { allowLinkedFileCopies } from "./domains/linked-file-copies.js";
import { driveDomain, driveOwnerPrefix, purgeDriveBytes } from "./domains/drive.js";
import { endDriveFileShares, removeEndedShareCopies } from "./domains/shares.js";
import { CATALOG_READER, copyDrive, drainSourcePage, eraseRetired, retireCatalog } from "./drive-copy.js";
import {
  COPY_JOB, ERASE_JOB, HANDOFF, LEGACY_WRITERS, TICK_JOB, catalogRoute, type CatalogResult, type CatalogRoute,
} from "./drive-format.js";
import {
  abortDriveUploads, finalSweepAt, finishReset, grantsUpload, recordDriveGrant,
  RESET_SWEEP, resweepReset, UPLOAD_DRAIN, UPLOAD_EPOCHS,
} from "./drive-grants.js";
import { DriveHost } from "./drive-host.js";
import { callCatalog, checkDriveAccess, readCatalog } from "./drive-transport.js";
import { RpcError, unwrapRpc } from "./errors.js";
import type { OwnerContext, OwnerDomain, OwnerRegistry } from "./registry.js";

// Legacy handlers include R2 writes, staged upload completion and cleanup leases.
// Don't cross a handoff with even one of those resting at an await.
const legacy = async <T>(ctx: OwnerContext, run: () => T): Promise<Awaited<T>> => {
  const memory = ctx.db.memory!;
  const writers = () => Number(memory.get(LEGACY_WRITERS) ?? 0);
  memory.set(LEGACY_WRITERS, writers() + 1);
  try {
    return await run();
  } finally {
    if (writers() === 1) memory.delete(LEGACY_WRITERS);
    else memory.set(LEGACY_WRITERS, writers() - 1);
  }
};

const schedule = (ctx: OwnerContext, kind: string, at: number) => {
  const pending = ctx.db.one<{ run_at: number }>("SELECT run_at FROM owner_jobs WHERE id = ?", kind);
  if (!pending || pending.run_at > at) ctx.jobs.schedule(kind, at, null, { id: kind });
};

// A bounded, replayable child outbox closes the gap between catalog commit
// and invalidating owner subscriptions / withdrawing published share copies.
// The ack advances in the transaction which persists the expiry jobs, not
// when R2 answers. A retry after a lost RPC reply is therefore harmless.
const observe = async (ctx: OwnerContext, route: CatalogRoute, result: CatalogResult) => {
  const current = catalogRoute(ctx.db, ctx.crew?.space);
  if (!current || current.incarnation !== route.incarnation) return;
  const notices = result.notices.filter((notice) => notice.seq > current.ack);
  if (!notices.length && current.revision >= result.revision) return;
  const ended = ctx.storage.transactionSync(() => {
    const rows = endDriveFileShares(ctx, notices.map((notice) => ({ path: notice.path, folder: !!notice.folder, before: notice.at })));
    ctx.db.run(
      "UPDATE catalog_routes SET revision = MAX(revision, ?), ack = MAX(ack, ?) WHERE incarnation = ?",
      result.revision, notices.at(-1)?.seq ?? 0, route.incarnation,
    );
    return rows;
  });
  if (ended.length) await removeEndedShareCopies(ctx, ended);
};

const tick = async (ctx: OwnerContext) => {
  const route = catalogRoute(ctx.db);
  if (!route || readOwnerState(ctx.db).purge) return;
  // Keep the watchdog even if this call fails, is canceled, or races a
  // newer command's response. The newer write owns its own job stamp.
  const prior = ctx.db.one<{ stamp: string }>("SELECT stamp FROM owner_jobs WHERE id = ?", TICK_JOB);
  const result = await callCatalog(ctx, route, "catalog.tick", null, { plan: billingPlan(ctx) }, new DriveHost(ctx));
  if (result.next !== null) {
    const due = Math.max(Date.now() + 100, result.next);
    const current = ctx.db.one<{ stamp: string; run_at: number }>("SELECT stamp, run_at FROM owner_jobs WHERE id = ?", TICK_JOB);
    if (current && current.stamp !== prior?.stamp) schedule(ctx, TICK_JOB, due);
    else ctx.jobs.schedule(TICK_JOB, due, null, { id: TICK_JOB });
  }
  await observe(ctx, route, result);
  unwrapRpc(result.response);
};

const needsDevices = new Set(["drive.fileUrl", "drive.fileUrls", "drive.recordDeviceFiles", "drive.locateDeviceFiles"]);
const readOnly = new Set([
  "drive.list", "drive.changes", "drive.fileUrl", "drive.fileUrls", "drive.locateDeviceFiles", "drive.usage",
  "drive.cloudFileVersions", "drive.turnStat", "drive.turnList", "drive.turnRead", "drive.turnTree", "drive.turnLocate",
  "drive.turnAttachments", "drive.signImages",
]);
const DRIVE_RESET = "drive_reset";
const driveReset = () =>
  new RpcError("CONFLICT", "This account's Drive was erased after this computer last synced with it, so nothing was changed.", { reason: DRIVE_RESET });

/** A write that names the Drive it was decided against is refused once that Drive was erased by "Delete data". Clients that
 * don't name one (131 and older, the phone, the web) write as before. */
const assertSameDrive = (generation: string, name: string, args: unknown): void => {
  if (readOnly.has(name)) return;
  const known = (args as { driveEpoch?: unknown } | null | undefined)?.driveEpoch;
  if (known !== undefined && known !== generation) throw driveReset();
};

/** Listings say which Drive they describe: a new id after every "Delete data", the same one otherwise. */
const saysDriveEpoch = (name: string) => name === "drive.list" || name === "drive.changes";

const dispatch = async (ctx: OwnerContext, name: string, args: unknown, original: () => unknown) => {
  if (!saysDriveEpoch(name)) return await send(ctx, name, args, original);
  const driveEpoch = readOwnerState(ctx.db).generation;
  const listing = await send(ctx, name, args, original) as Record<string, unknown>;
  // Read across a reset: neither the old id nor the new one is known to describe it.
  if (readOwnerState(ctx.db).generation !== driveEpoch) {
    throw new RpcError("UNAVAILABLE", "Drive storage is not responding. Retry shortly.", { retryAfterMs: 2_000 });
  }
  return { ...listing, driveEpoch };
};

const send = async (ctx: OwnerContext, name: string, args: unknown, original: () => unknown) => {
  const handoff = ctx.db.memory?.get(HANDOFF);
  if (handoff && !readOnly.has(name)) await Promise.race([handoff, scheduler.wait(40)]);
  checkDriveAccess(ctx);
  assertSameDrive(readOwnerState(ctx.db).generation, name, args);
  if (grantsUpload(name) || name === "drive.finalizeUpload" || name === "drive.turnFiles") {
    ctx.driveEpoch = readOwnerState(ctx.db).generation;
  }
  const route = catalogRoute(ctx.db, ctx.crew?.space);
  if (!route) {
    // After a reset, the first call re-arms activation for the new incarnation.
    if (ctx.db.one("SELECT 1 FROM catalog_enabled") && !ctx.db.one("SELECT 1 FROM owner_jobs WHERE id = ?", COPY_JOB)) {
      schedule(ctx, COPY_JOB, ctx.now);
    }
    return legacy(ctx, async () => recordDriveGrant(ctx, name, await original()));
  }
  // Participation and revocations live only on the Gate. Forward the decision
  // for this request, never a participant list or a client-provided grant.
  const linkedFileCopiesAllowed = name === "drive.prepareUpload" &&
    (args as { automaticLinkedFile?: boolean }).automaticLinkedFile === true &&
    await allowLinkedFileCopies(ctx);
  const devices = needsDevices.has(name)
    ? ctx.db.all<{ device_id: string; name: string | null }>("SELECT device_id, name FROM devices")
      .map((device) => ({ ...device, online: ctx.host.isDeviceOnline(device.device_id) }))
    : undefined;
  // A timeout can lose the reply *after* the child commits. Arrange a durable
  // reconciliation first. Never replay a write here: clients have their own
  // upload id / receipt key and must see a retryable transport failure.
  if (!readOnly.has(name)) ctx.jobs.schedule(TICK_JOB, Math.min(Date.now() + 10_000,
    ctx.db.one<{ run_at: number }>("SELECT run_at FROM owner_jobs WHERE id = ?", TICK_JOB)?.run_at ?? Infinity), null, { id: TICK_JOB });
  const result = await callCatalog(ctx, route, name, args, {
    plan: billingPlan(ctx), devices, crew: ctx.crew, driveEpoch: ctx.driveEpoch, linkedFileCopiesAllowed,
  }, new DriveHost(ctx));
  if (result.next !== null) schedule(ctx, TICK_JOB, result.next);
  await observe(ctx, route, result);
  return recordDriveGrant(ctx, name, unwrapRpc(result.response));
};

/** One erase call clears the account's Drive rows in pages of this many, until done or out of its time budget. */
const ERASE_PAGE_ROWS = 1_000;
const ERASE_BUDGET_MS = 500;
/** Also bounds the call where the clock stands still between pages. */
const ERASE_MAX_PAGES = 32;

const erase = async (ctx: OwnerContext): Promise<{ pending: boolean; progressed?: boolean; retryAt?: number }> => {
  ctx.jobs.cancel(COPY_JOB);
  ctx.jobs.cancel(TICK_JOB);
  for (const kind of Object.keys(driveDomain.jobs)) ctx.jobs.cancel(kind);
  ctx.storage.transactionSync(() => retireCatalog(ctx.db));
  const pending = (progressed: boolean, at = Date.now() + 100) => {
    ctx.jobs.schedule(ERASE_JOB, at, null, { id: ERASE_JOB });
    return { pending: true, progressed };
  };
  // Waiting for the upload grant to run out is not a failure: the account's next pass is due then, not sooner.
  const waiting = (at: number) => ({ ...pending(false, at), retryAt: at });
  if (ctx.db.memory?.get(LEGACY_WRITERS)) return pending(false);
  const deleting = readOwnerState(ctx.db).purge?.mode === "delete";
  const after = finalSweepAt(ctx);
  if (await eraseRetired(ctx)) return pending(true);
  // Closure/reset has already fenced interactive requests. Avoid stretching
  // a large deletion over hours with the deliberately tiny live cleanup slice,
  // and over hundreds of whole account passes: each one also asks every other
  // store. Page until empty or out of budget, letting requests in between.
  const budget = Date.now() + ERASE_BUDGET_MS;
  for (let page = 1; drainSourcePage(ctx, ERASE_PAGE_ROWS); page += 1) {
    if (page >= ERASE_MAX_PAGES || Date.now() >= budget) return pending(true);
    await scheduler.wait(0);
  }
  const started = Date.now();
  if (deleting && after > started && ctx.db.one("SELECT 1 FROM catalog_grants WHERE swept = 1")) return waiting(after);
  const root = await driveOwnerPrefix(ctx.ownerId);
  if (await abortDriveUploads(ctx, root) || (await purgeDriveBytes(ctx)).pending) return pending(true);
  if (deleting) {
    // A listing started just before the deadline is not the final listing.
    if (after > started) {
      ctx.db.run("UPDATE catalog_grants SET swept = 1 WHERE id = 1");
      return waiting(after);
    }
    await releasingStub(ctx.env.DRIVE_CATALOGS.getByName(`deleted:${root}`)).watchDeleted(root);
  } else {
    ctx.storage.transactionSync(() => finishReset(ctx, after));
  }
  ctx.jobs.cancel(ERASE_JOB);
  return { pending: false };
};

export const catalogDomain = {
  name: "driveCatalog",
  migrations: [
    CATALOG_READER,
    UPLOAD_DRAIN,
    UPLOAD_EPOCHS,
  ],
  jobs: {
    [COPY_JOB]: { run: copyDrive, maxAttempts: Infinity },
    [TICK_JOB]: { run: tick, maxAttempts: Infinity },
    [RESET_SWEEP]: { run: resweepReset, maxAttempts: Infinity },
    [ERASE_JOB]: {
      // Never start a second broad prefix sweep alongside the account job:
      // it could resume after reset and erase files from the new generation.
      run: async (ctx) => {
        if (readOwnerState(ctx.db).purge) ctx.jobs.schedule(ACCOUNT_PURGE_JOB, Date.now(), {}, { id: ACCOUNT_PURGE_JOB_ID });
      },
      maxAttempts: Infinity,
    },
  },
} satisfies OwnerDomain;

export const routeDrive = (registry: OwnerRegistry): void => {
  for (const [name, def] of registry.calls) {
    if (!name.startsWith("drive.") || def.scope !== "owner") continue;
    registry.calls.set(name, {
      ...def,
      handler: (ctx: OwnerContext, args: Parameters<typeof def.handler>[1]) => dispatch(ctx, name, args, () => def.handler(ctx, args)) as ReturnType<typeof def.handler>,
    });
  }
  for (const [name, def] of registry.internal) {
    if (!name.startsWith("drive.") || name === "drive.allowLinkedFileCopies") continue;
    registry.internal.set(name, (ctx, args) => dispatch(ctx, name, args, () => def(ctx, args)));
  }
  for (const [name, def] of registry.views) {
    if (!name.startsWith("drive.")) continue;
    registry.views.set(name, {
      ...def,
      tables: [...(def.tables ?? ["drive_trash_entries"]), "catalog_routes"],
      read: (ctx, args) => {
        checkDriveAccess(ctx);
        // Record the route as a dependency on the last hot frame too.
        if (catalogRoute(ctx.db)) throw new Error("An active Drive catalog requires an asynchronous read");
        return def.read(ctx, args);
      },
      readAsync: (ctx, args) => {
        const route = catalogRoute(ctx.db);
        return route ? readCatalog(ctx, route, name, args) : undefined;
      },
    });
  }
  for (const [name, def] of registry.jobs) {
    if (!name.startsWith("drive.")) continue;
    registry.jobs.set(name, { ...def, run: async (ctx, payload) => {
      if (!catalogRoute(ctx.db) && !readOwnerState(ctx.db).purge) await legacy(ctx, () => def.run(ctx, payload));
    } });
  }
  registry.purges.set("drive", erase);
};