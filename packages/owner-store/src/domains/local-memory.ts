import type { MemoryPreference, MemorySyncFile, MemorySyncListing } from "@stella/contracts/backend/home";
import { boolean, empty, number, object, string } from "../args.js";
import { RpcError } from "../errors.js";
import type { CoreDomain, OwnerDbReader } from "../core.js";

export type LocalMemorySource = {
  setEnabled(memoryEnabled: boolean): boolean;
  list(): Promise<MemorySyncFile[]>;
  read(path: string): Promise<{ content: string; sha: string } | null>;
};

const LOCAL_GENERATION = "local";
const LOCAL_EPOCH = "local";
const IMPORT_DISPOSITION = "explicit_required";

type Row = { memory_enabled: number; revision: number; updated_at: number };

const preferenceOf = (db: OwnerDbReader, now: number): MemoryPreference => {
  const row = db.one<Row>("SELECT memory_enabled, revision, updated_at FROM local_memory WHERE id = 1");
  return {
    subject: "local",
    ownerGeneration: LOCAL_GENERATION,
    memoryEpoch: LOCAL_EPOCH,
    memoryEnabled: row ? row.memory_enabled === 1 : true,
    revision: row?.revision ?? 0,
    updatedAt: row?.updated_at ?? now,
    state: "open",
    importDisposition: IMPORT_DISPOSITION,
  };
};

const record = (db: { one: OwnerDbReader["one"]; run(sql: string, ...params: unknown[]): unknown }, memoryEnabled: boolean, now: number) => {
  const row = db.one<Row>("SELECT memory_enabled, revision, updated_at FROM local_memory WHERE id = 1");
  if (row && (row.memory_enabled === 1) === memoryEnabled) return;
  db.run(
    `INSERT INTO local_memory (id, memory_enabled, revision, updated_at) VALUES (1, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET memory_enabled = excluded.memory_enabled, revision = excluded.revision, updated_at = excluded.updated_at`,
    memoryEnabled ? 1 : 0,
    (row?.revision ?? 0) + 1,
    now,
  );
};

const fenced = (expectedMemoryEpoch: string) => {
  if (expectedMemoryEpoch !== LOCAL_EPOCH) {
    throw new RpcError("CONFLICT", "This computer's memory changed. Load it again.", { reason: "memory_epoch_changed" });
  }
};

export const createLocalMemory = (source: LocalMemorySource): CoreDomain => ({
  name: "localMemory",
  migrations: [
    {
      id: "localMemory.1-init",
      statements: [
        `CREATE TABLE local_memory (
           id INTEGER PRIMARY KEY CHECK (id = 1),
           memory_enabled INTEGER NOT NULL,
           revision INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         )`,
      ],
    },
  ],
  calls: {
    "memory.setEnabled": {
      scope: "owner",
      parse: object({
        requestId: string({ min: 1, max: 200 }),
        memoryEnabled: boolean(),
        expectedRevision: number({ int: true, min: 0 }),
        expectedOwnerGeneration: string({ min: 1, max: 1_024 }),
      }),
      handler: (ctx, args) => {
        const current = preferenceOf(ctx.db, ctx.now);
        if (args.expectedOwnerGeneration !== LOCAL_GENERATION || args.expectedRevision !== current.revision) {
          throw new RpcError("CONFLICT", "Memory was changed on this computer. Load it again.", { reason: "memory_revision_changed" });
        }
        record(ctx.db, source.setEnabled(args.memoryEnabled), ctx.now);
        return preferenceOf(ctx.db, ctx.now);
      },
    },
    "memory.files.list": {
      scope: "owner",
      parse: empty(),
      handler: async (): Promise<MemorySyncListing> => ({
        memoryEpoch: LOCAL_EPOCH,
        importDisposition: IMPORT_DISPOSITION,
        files: await source.list(),
      }),
    },
    "memory.files.read": {
      scope: "owner",
      parse: object({ expectedMemoryEpoch: string({ min: 1, max: 1_024 }), path: string({ min: 1, max: 1_024 }) }),
      handler: async (_ctx, args) => {
        fenced(args.expectedMemoryEpoch);
        return await source.read(args.path);
      },
    },
  },
  views: {
    "memory.preference": { parse: empty(), read: (ctx) => preferenceOf(ctx.db, ctx.now) },
  },
  internal: {
    "memory.observe": (ctx, args) => {
      record(ctx.db, (args as { memoryEnabled?: unknown }).memoryEnabled !== false, ctx.now);
      return null;
    },
  },
});
