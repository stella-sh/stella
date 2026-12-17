import { driveObjects, type DriveObjectPage } from "./admin/drive-objects.js";
import { abortDriveUploads, SLOW_WRITE_MS, unusedDriveKeys } from "./owner-store/drive-grants.js";
import { DurableObject } from "cloudflare:workers";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import { linkedFile } from "./linked-file.js";
import { driveDomain, getFile, PERSONAL_DRIVE_SPACE } from "./owner-store/domains/drive.js";
import {
  driveFingerprint, driveTables, unavailable,
  type CatalogId, type CatalogRequest, type CatalogResult, type DriveEntry, type DriveRow, type ShareNotice,
} from "./owner-store/drive-format.js";
import { RpcError, toBackendError, unknownOperation } from "./owner-store/errors.js";
import { RATE_LIMIT_MIGRATION } from "./owner-store/rate-limit.js";
import { createOwnerRegistry, type OwnerContext, type OwnerDb, type OwnerHost } from "./owner-store/registry.js";
import { OWNER_SCHEMA_SNAPSHOT } from "./owner-store/schema-snapshot.generated.js";

// Only Drive handlers, not the Gate registry. Billing, physical device
// presence and crew scope come from the authenticated request. One SQL
// transaction still owns quotas, write receipts, versions, trash and files.
const registry = createOwnerRegistry([driveDomain]);
const triggers = OWNER_SCHEMA_SNAPSHOT.ddl.filter((q) => /^CREATE TRIGGER drive_/.test(q));
const schema = [
  ...RATE_LIMIT_MIGRATION.statements,
  "CREATE TABLE owner_jobs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, run_at INTEGER NOT NULL, payload TEXT NOT NULL, stamp TEXT NOT NULL)",
  "CREATE TABLE notices (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, path TEXT NOT NULL, folder INTEGER NOT NULL)",
  ...OWNER_SCHEMA_SNAPSHOT.ddl.filter((q) => /^CREATE (TABLE|(?:UNIQUE )?INDEX) "?drive_/.test(q)),
];
// Leave over 3 GB for retirement, transient index churn and long paths. The
// file cap and plan quota are checked separately, including at commit time.
const ADMISSION_BYTES = 6 * 1024 ** 3;
const growth = new Set([
  "drive.prepareUpload", "drive.finalizeUpload", "drive.prepareDirectPut", "drive.commitDirectPut",
  "drive.turnFiles", "drive.turnStage", "drive.restore", "drive.move", "drive.recordDeviceFiles",
  "drive.recordCloudFiles", "drive.adoptCrewSpace",
]);
const changed = /^\s*(?:INSERT(?: OR \w+)? INTO|UPDATE|DELETE FROM) drive_(?:files|deletions|trash_entries|device_files|unlisted)\b/i;
const RETRY = 30_000;

export class DriveCatalog extends DurableObject<Cloudflare.Env> {
  private readonly memory = new Map<string, unknown>();
  private readonly db: OwnerDb = {
    all: <T extends DriveRow>(query: string, ...params: SqlStorageValue[]) => this.ctx.storage.sql.exec<T>(query, ...params).toArray(),
    one: <T extends DriveRow>(query: string, ...params: SqlStorageValue[]) => this.ctx.storage.sql.exec<T>(query, ...params).toArray()[0] ?? null,
    run: (query, ...params) => {
      const storage = this.ctx.storage;
      const cursor = storage.sql.exec(query, ...params);
      if (changed.test(query) && cursor.rowsWritten && storage.kv.get("live")) storage.kv.put("revision", (storage.kv.get<number>("revision") ?? 0) + 1);
    },
    transaction: (fn) => this.ctx.storage.transactionSync(fn),
    memory: this.memory,
  };

  // Erasure, maintenance and mutations are ordered. No R2 wait holds the
  // owner's input gate, and metadata-only reads need not queue behind PUTs.
  private tail = Promise.resolve();
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn);
    this.tail = run.then(() => {}, () => {});
    return run;
  }

  private check(id: CatalogId, create: boolean): void {
    const storage = this.ctx.storage;
    const current = storage.kv.get<CatalogId>("identity");
    if (storage.kv.get("retired") || storage.kv.get("sweep")) throw unavailable();
    if (current) {
      if (current.ownerId !== id.ownerId || current.incarnation !== id.incarnation || storage.kv.get("schema") !== 1) throw unavailable();
      return;
    }
    if (!create) throw unavailable();
    storage.transactionSync(() => {
      for (const statement of schema) this.db.run(statement);
      storage.kv.put("identity", { ownerId: id.ownerId, incarnation: id.incarnation });
      storage.kv.put("schema", 1);
    });
  }

  importPage(id: CatalogId, ticket: number, page: DriveEntry[]): Promise<string> {
    return this.serial(async () => {
      this.check(id, true);
      const storage = this.ctx.storage;
      const kv = storage.kv;
      if (kv.get("live") || ticket <= (kv.get<number>("ticket") ?? 0)) throw unavailable();
      const stored = storage.transactionSync(() => {
        kv.put("ticket", ticket);
        // Triggers are deliberately off while copying: import the authoritative
        // usage and floor rows, don't add them a second time. Keeping rowids
        // makes renames, retries, device cursors and delete/recreate exact.
        // One indexed statement per table, not a SQL round trip per file.
        // Each JSON bind is part of the bounded page. No Drive column is a
        // blob; the row values are unchanged SQLite scalars.
        const result = new Map<string, DriveRow>();
        for (const table of new Set(page.map((entry) => entry.table))) {
          if (!driveTables.includes(table)) throw unavailable();
          const entries = page.filter((entry) => entry.table === table);
          const gone = entries.filter(({ row }) => !row).map(({ rid }) => rid);
          if (gone.length) this.db.run(`DELETE FROM ${table} WHERE rowid IN (SELECT value FROM json_each(?))`, JSON.stringify(gone));
          const present = entries.filter(({ row }) => row !== null);
          if (present.length) {
            const columns = Object.keys(present[0]!.row!);
            if (columns.some((column) => !/^[a-z_0-9]+$/.test(column))) throw unavailable();
            const values = present.map(({ rid, row }) => [rid, ...columns.map((column) => row![column])]);
            const expressions = ["rowid", ...columns].map((_, i) => `json_extract(value, '$[${i}]')`);
            this.db.run(
              `INSERT OR REPLACE INTO ${table} (rowid,${columns.join(",")}) SELECT ${expressions.join(",")} FROM json_each(?)`,
              JSON.stringify(values),
            );
          }
          for (const { rid, ...row } of storage.sql.exec<DriveRow & { rid: number }>(
            `SELECT rowid AS rid, * FROM ${table} WHERE rowid IN (SELECT value FROM json_each(?))`,
            JSON.stringify(entries.map((entry) => entry.rid)),
          )) result.set(`${table}:${rid}`, row);
        }
        return page.map(({ table, rid }) => ({ table, rid, row: result.get(`${table}:${rid}`) ?? null }));
      });
      return await driveFingerprint(stored);
    });
  }

  private context(req: CatalogRequest): OwnerContext {
    this.check(req, false);
    const storage = this.ctx.storage;
    const kv = storage.kv;
    if (Date.now() > req.deadline || kv.get("ticket") !== req.ticket) throw unavailable();
    const db = this.db;
    const jobs: OwnerContext["jobs"] = {
      schedule: (kind, at, payload, options) => {
        if (!registry.jobs.has(kind) || options?.id !== kind) throw unavailable();
        db.run("INSERT OR REPLACE INTO owner_jobs VALUES (?, ?, ?, ?, ?)", kind, kind, at, JSON.stringify(payload ?? null), crypto.randomUUID());
        return kind;
      },
      cancel: (id) => db.run("DELETE FROM owner_jobs WHERE id = ?", id),
      soon: () => {},
    };
    if (!kv.get("live")) {
      storage.transactionSync(() => {
        for (const statement of triggers) db.run(statement);
        // Rebuild clocks from the actual leased uploads, expiry stamps etc.
        // before serving. No dependency on the Gate's legacy job deadlines.
        for (const kind of registry.jobs.keys()) jobs.schedule(kind, 0, {}, { id: kind });
        kv.put("live", true);
      });
    }
    const devices = req.devices ?? [];
    const host = { isDeviceOnline: (id: string) => devices.some((d) => d.device_id === id && d.online) } as OwnerHost;
    return {
      ownerId: req.ownerId, caller: null, crew: req.crew, driveEpoch: req.driveEpoch, env: this.env, db, jobs, storage, host, now: Date.now(),
      drive: {
        linkedFileCopiesAllowed: req.linkedFileCopiesAllowed,
        get plan() {
          if (!req.plan) throw unavailable();
          return req.plan;
        },
        devices: new Map(devices.map((d) => [d.device_id, d.name])),
        endShares: (targets) => {
          const at = Date.now();
          for (const target of targets) db.run("INSERT INTO notices(at, path, folder) VALUES (?, ?, ?)", at, target.path, Number(target.folder));
        },
      },
    };
  }

  private async tick(ctx: OwnerContext): Promise<void> {
    const job = this.db.one<{ kind: string; payload: string; stamp: string }>("SELECT kind, payload, stamp FROM owner_jobs WHERE run_at <= ? ORDER BY run_at LIMIT 1", ctx.now);
    if (!job) return;
    const def = registry.jobs.get(job.kind);
    if (!def) throw unavailable();
    try {
      // An R2 wait can outlast the invocation. Keep the prior job until a
      // successful result; a self-reschedule replaces its stamp.
      await def.run(ctx, JSON.parse(job.payload));
      this.db.run("DELETE FROM owner_jobs WHERE id = ? AND stamp = ?", job.kind, job.stamp);
    } catch (error) {
      ctx.jobs.schedule(job.kind, Date.now() + RETRY, JSON.parse(job.payload), { id: job.kind });
      throw error;
    }
  }

  operate(req: CatalogRequest, name: string, args: unknown): Promise<CatalogResult> {
    const run = async (): Promise<CatalogResult> => {
      const ctx = this.context(req);
      const view = registry.views.get(name);
      let response: RpcResponse;
      try {
        if (growth.has(name) && ctx.storage.sql.databaseSize >= ADMISSION_BYTES) {
          throw new RpcError("UNAVAILABLE", "The Drive index needs space. Delete items or empty Recently deleted, then retry.", { retryAfterMs: RETRY });
        }
        const call = registry.calls.get(name);
        const internal = registry.internal.get(name);
        let value: unknown;
        if (name === "catalog.tick") await this.tick(ctx);
        else if (name === "catalog.files") value = (args as string[]).map((path) => getFile(ctx.db, PERSONAL_DRIVE_SPACE, path));
        else if (name === "catalog.link") value = linkedFile(ctx.db, args as string);
        else if (view) value = view.read(ctx, args as never);
        else if (call?.scope === "owner") value = await call.handler(ctx, args as never);
        else if (internal) value = await internal(ctx, args);
        else throw unknownOperation(name);
        response = { ok: true, value: value ?? null };
      } catch (error) {
        response = { ok: false, error: toBackendError(error) };
      }
      if (req.ack > (ctx.storage.kv.get<number>("ack") ?? 0)) {
        this.db.run("DELETE FROM notices WHERE seq <= ?", req.ack);
        ctx.storage.kv.put("ack", req.ack);
      }
      const notices = this.db.all<ShareNotice>("SELECT * FROM notices ORDER BY seq LIMIT 512");
      const next = notices.length ? 0 : this.db.one<{ at: number | null }>("SELECT MIN(run_at) AS at FROM owner_jobs")!.at;
      return { response, revision: ctx.storage.kv.get<number>("revision") ?? 0, notices, next };
    };
    if (registry.views.has(name) || ["drive.list", "drive.changes", "drive.usage", "catalog.files", "catalog.link"].includes(name)) return run();
    return this.serial(run);
  }

  private validateActive(incarnation: string, ticket: number) {
    const kv = this.ctx.storage.kv;
    if (kv.get<CatalogId>("identity")?.incarnation !== incarnation || kv.get("retired") || kv.get("ticket") !== ticket) {
      throw unavailable();
    }
  }

  async unusedKeys(incarnation: string, ticket: number, keys: string[]): Promise<string[]> {
    this.validateActive(incarnation, ticket);
    return unusedDriveKeys(this.ctx.storage.sql, keys);
  }

  async driveObjectReport(incarnation: string, ticket: number, page: DriveObjectPage) {
    this.validateActive(incarnation, ticket);
    if (!this.env.DRIVE) throw unavailable();
    const result = await driveObjects(this.ctx.storage.sql, this.env.DRIVE, page);
    this.validateActive(incarnation, ticket);
    return result;
  }

  // This named instance is a deletion tombstone, not a file catalog. No
  // cleartext owner, path, capability or Gate job survives the final erase.
  // A lost scheduling reply can be replayed before the Gate is erased.
  async watchDeleted(prefix: string): Promise<void> {
    await this.serial(async () => {
      const { storage } = this.ctx;
      if (!/^drive\/[0-9a-f]{64}\/$/.test(prefix) || this.ctx.id.name !== `deleted:${prefix}` || storage.kv.get("identity")) throw unavailable();
      const prior = storage.kv.get<{ prefix: string; due: number }>("sweep");
      const sweep = prior ?? { prefix, due: Date.now() + SLOW_WRITE_MS };
      storage.kv.put("sweep", sweep);
      await storage.setAlarm(sweep.due);
    });
  }

  async alarm(): Promise<void> {
    await this.serial(async () => {
      const { storage } = this.ctx;
      const sweep = storage.kv.get<{ prefix: string; due: number }>("sweep");
      if (!sweep) return;
      const { prefix, due } = sweep;
      if (Date.now() < due) return await storage.setAlarm(due);
      // Re-arm before any R2 I/O, including the multipart check. Keep the
      // marker until a subsequent empty listing proves every page drained.
      await storage.setAlarm(Date.now() + RETRY);
      if (await abortDriveUploads({ env: this.env }, prefix)) return;
      const bucket = this.env.DRIVE;
      if (!bucket) throw unavailable();
      const listed = await bucket.list({ prefix, limit: 1_000 });
      if (listed.objects.length) await bucket.delete(listed.objects.map((row) => row.key));
      if (listed.truncated || listed.objects.length) return await storage.setAlarm(Date.now() + 1_000);
      storage.kv.delete("sweep");
      await storage.deleteAlarm();
    });
  }

  erase(id: CatalogId): Promise<void> {
    return this.serial(async () => {
      const current = this.ctx.storage.kv.get<CatalogId>("identity");
      if (current && (current.ownerId !== id.ownerId || current.incarnation !== id.incarnation)) throw unavailable();
      await this.ctx.storage.deleteAll();
      this.ctx.storage.kv.put("retired", true);
      this.memory.clear();
    });
  }
}