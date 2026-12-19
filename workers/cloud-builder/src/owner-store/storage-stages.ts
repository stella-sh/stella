import { RpcError } from "./errors.js";
import { readOwnerState } from "./owner-state.js";
import type { OwnerContext, OwnerDbReader, OwnerDomain } from "./registry.js";
import { SMALL_DRIVE_FLOOR, SMALL_STORES_FLOOR } from "./store-home.js";
import { writerFloorLedgerId } from "./writer-floor.js";

/**
 * Which storage an account has moved to. Shipping the movers turns nothing on: an account moves only when an admin
 * starts a stage for it, in this order, one account at a time.
 *
 * `history` and `drive` keep the rows they copied ("held") until the stage is released. The held rows are a spare
 * copy as of the switch. Nothing reads them, newer changes are not in them, and erasing an account or a conversation
 * still erases them. `dormant` leaves a helper awake while any of its old history rows remain, so it does little
 * before history is released.
 *
 * A stage can be paused and resumed. Every mover looks before each page, so a pause takes effect within one page and
 * the mover later carries on from where it was. Reading, waking a helper and erasing take no notice of it.
 *
 * Start and resume can carry a deadline: the stage pauses itself then unless extended first. Whoever watches an
 * account's move (its spend, its read times) keeps extending it, so the move stops by itself if the watcher dies.
 * Extending never restarts a paused stage.
 */
export type StageAction = "start" | "release" | "pause" | "resume" | "extend";
export const isStageAction = (value: unknown): value is StageAction =>
  value === "start" || value === "release" || value === "pause" || value === "resume" || value === "extend";
export type StorageStage = "history" | "events" | "drive" | "archive" | "dormant";

const job = (id: string, payload = "{}") =>
  `INSERT OR IGNORE INTO owner_jobs(id,kind,run_at,payload,attempts) VALUES('${id}','${id}',0,'${payload}',0)`;

/** `floor`: the oldest writer generation that can serve the account once the stage has started. */
export const STORAGE_STAGES: Record<StorageStage, { floor: number; held: boolean; statements: string[] }> = {
  history: {
    floor: 6,
    held: true,
    statements: ["INSERT OR IGNORE INTO history_enabled(id) VALUES(1)", job("history.copy")],
  },
  events: {
    floor: 7,
    held: false,
    statements: [
      `INSERT OR IGNORE INTO event_archive(id,root,fence,hot,bytes,highest)
       SELECT 1,lower(hex(randomblob(16))),0,n,n*1024,COALESCE((SELECT MAX(seq) FROM agent_events),0)
       FROM (SELECT COALESCE((SELECT MAX(seq) FROM agent_events)-(SELECT MIN(seq) FROM agent_events)+1,0) n)`,
      job("agentEvents.seal"),
    ],
  },
  drive: {
    floor: 8,
    held: true,
    statements: ["INSERT OR IGNORE INTO catalog_enabled(id) VALUES(1)", job("driveCatalog.copy")],
  },
  archive: { floor: 9, held: false, statements: [job("archive.copy", "null")] },
  dormant: {
    floor: 10,
    held: false,
    statements: [
      "INSERT OR IGNORE INTO dormant_state(id,root) VALUES(1,lower(hex(randomblob(16))))",
      job("threads.sleep"),
    ],
  },
};
const ORDER = Object.keys(STORAGE_STAGES) as StorageStage[];
export const isStorageStage = (value: unknown): value is StorageStage => ORDER.includes(value as StorageStage);

type Row = { stage: StorageStage; started_at: number; released_at: number | null; paused_at: number | null };
const row = (db: OwnerDbReader, stage: StorageStage) => db.one<Row>("SELECT * FROM storage_stages WHERE stage=?", stage);
export const stageStarted = (db: OwnerDbReader, stage: StorageStage): boolean => !!row(db, stage);
/** The stage still keeps the rows it copied. */
export const sourceHeld = (db: OwnerDbReader, stage: "history" | "drive"): boolean => row(db, stage)?.released_at === null;

/** The stage's mover may take its next page. `paused_at` in the future is the stage's deadline. */
export const stageMoving = (db: OwnerDbReader, stage: StorageStage): boolean => {
  const found = row(db, stage);
  return !!found && (found.paused_at === null || found.paused_at > Date.now());
};
/** How often a paused mover looks again. Resuming wakes it at once. */
export const PAUSED_MS = 60_000;

const MOVERS: Record<StorageStage, string[]> = {
  history: ["history.copy"],
  events: ["agentEvents.seal"],
  drive: ["driveCatalog.copy"],
  archive: ["archive.copy", "billing.ledgerArchive"],
  dormant: ["threads.sleep"],
};

/** Runs the stage's movers now. One that had finished has no job, and needs none. */
const wake = ({ db, now }: OwnerContext, stage: StorageStage): void => {
  for (const id of MOVERS[stage]) db.run("UPDATE owner_jobs SET run_at=? WHERE id=? AND run_at>?", now, id, now);
};

const refuse = (message: string) => new RpcError("CONFLICT", message);

export const startStage = (ctx: OwnerContext, stage: StorageStage, until: number | null = null): { started: boolean } => {
  const { db } = ctx;
  if (stageStarted(db, stage)) return { started: false };
  if (!readOwnerState(db).writable) throw refuse("This account is being reset or deleted.");
  const before = ORDER.slice(0, ORDER.indexOf(stage)).find((earlier) => !stageStarted(db, earlier));
  if (before) throw refuse(`Start ${before} first.`);
  const { floor, statements, held } = STORAGE_STAGES[stage];
  ctx.storage.transactionSync(() => {
    // New stores go to the small Worker, which older releases know nothing of. An account moved back stays in this one.
    const newest = db.one("SELECT 1 FROM stores_back LIMIT 1") ? floor
      : stage === "history" || stage === "events" ? SMALL_STORES_FLOOR : SMALL_DRIVE_FLOOR;
    for (let generation = 1; generation <= newest; generation++) {
      db.run(
        "INSERT OR IGNORE INTO _owner_migrations(id,applied_at,contracts) VALUES(?,?,1)",
        writerFloorLedgerId(generation), ctx.now,
      );
    }
    for (const statement of statements) db.run(statement);
    db.run("INSERT INTO storage_stages(stage,started_at,released_at,paused_at) VALUES(?,?,?,?)", stage, ctx.now, held ? null : ctx.now, until);
    wake(ctx, stage);
  });
  return { started: true };
};

/** Lets the mover delete the rows it copied. This cannot be undone. */
export const releaseStage = (ctx: OwnerContext, stage: StorageStage): { released: boolean } => {
  const { db } = ctx;
  if (!STORAGE_STAGES[stage].held) throw refuse(`${stage} keeps no old rows.`);
  if (!stageStarted(db, stage)) throw refuse(`${stage} has not started.`);
  if (!stageMoving(db, stage)) throw refuse(`${stage} is paused. Resume it first.`);
  const kind = stage === "history" ? "history.copy" : "driveCatalog.copy";
  if (!sourceHeld(db, stage as "history" | "drive")) return { released: false };
  if (!readOwnerState(db).writable) throw refuse("This account is being reset or deleted.");
  if (db.one("SELECT 1 FROM owner_jobs WHERE id=?", kind)) throw refuse(`${stage} is still being copied.`);
  ctx.storage.transactionSync(() => {
    db.run("UPDATE storage_stages SET released_at=? WHERE stage=?", ctx.now, stage);
    ctx.jobs.schedule(kind, ctx.now, {}, { id: kind });
  });
  return { released: true };
};

export const pauseStage = (
  ctx: OwnerContext, stage: StorageStage, paused: boolean, until: number | null = null,
): { changed: boolean } => {
  const { db } = ctx;
  if (!stageStarted(db, stage)) throw refuse(`${stage} has not started.`);
  if (stageMoving(db, stage) !== paused) return { changed: false };
  ctx.storage.transactionSync(() => {
    db.run("UPDATE storage_stages SET paused_at=? WHERE stage=?", paused ? ctx.now : until, stage);
    if (!paused) wake(ctx, stage);
  });
  return { changed: true };
};

/** Moves a running stage's deadline. A paused stage, or one past its deadline, stays paused. */
export const extendStage = ({ db }: OwnerContext, stage: StorageStage, until: number | null): { changed: boolean } => {
  if (until === null) throw refuse("Extending a stage needs a deadline.");
  if (!stageMoving(db, stage)) return { changed: false };
  db.run("UPDATE storage_stages SET paused_at=? WHERE stage=?", until, stage);
  return { changed: true };
};

export const storageStages = (db: OwnerDbReader) =>
  db.all<Row>("SELECT * FROM storage_stages ORDER BY started_at, rowid").map(({ stage, started_at, released_at, paused_at }) => ({
    stage,
    startedAt: started_at,
    releasedAt: released_at,
    pausedAt: paused_at,
  }));

export const storageStagesDomain = {
  name: "storage-stages",
  migrations: [
    {
      id: "storage-stages.1-accounts",
      statements: ["CREATE TABLE storage_stages(stage TEXT PRIMARY KEY, started_at INTEGER NOT NULL, released_at INTEGER, paused_at INTEGER)"],
    },
  ],
} satisfies OwnerDomain;