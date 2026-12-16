import { DurableObject } from "cloudflare:workers";
import { createHash } from "node:crypto";
import type { DispatchRow } from "./owner-gate/types.js";
import type { ArchiveIdentity, ArchiveWrite } from "./owner-store/archive-routes.js";
import type { MediaQuery, MediaRecord } from "./owner-store/media-archive.js";

const mediaSchema = [
  `CREATE TABLE IF NOT EXISTS media_pack (id INTEGER PRIMARY KEY, path TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, client BLOB UNIQUE, model TEXT NOT NULL,
     status TEXT NOT NULL, updated INTEGER NOT NULL, ordinal INTEGER NOT NULL, pack INTEGER NOT NULL, slot INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS media_time ON media(updated,ordinal)`,
  `CREATE INDEX IF NOT EXISTS media_status ON media(status,updated,ordinal)`,
  `CREATE INDEX IF NOT EXISTS media_model ON media(model,updated,ordinal)`,
  `CREATE INDEX IF NOT EXISTS media_pack_idx ON media(pack)`,
];

const DAY = 86_400_000;
const KEEP = 180 * DAY;
const schema = [
  `CREATE TABLE packs (id INTEGER PRIMARY KEY, path TEXT NOT NULL, conversation TEXT NOT NULL, expires INTEGER NOT NULL)`,
  `CREATE INDEX by_conversation ON packs(conversation)`,
  `CREATE INDEX by_expiry ON packs(expires)`,
  `CREATE TABLE placed (id BLOB PRIMARY KEY, client BLOB NOT NULL UNIQUE, pack INTEGER NOT NULL, slot INTEGER NOT NULL) WITHOUT ROWID`,
  `CREATE INDEX by_pack ON placed(pack)`,
  // A single set covers both namespaces. No timestamps, account content or
  // mapping between the two identifiers survives retirement.
  `CREATE TABLE retired (digest BLOB PRIMARY KEY) WITHOUT ROWID`,
  `CREATE TABLE garbage (path TEXT PRIMARY KEY) WITHOUT ROWID`,
];

const digest = (text: string, bytes = 16) =>
  Uint8Array.from(createHash("sha256").update(text).digest().subarray(0, bytes)).buffer;
// Client keys are arbitrary, including another dispatch's ID. Separate both
// hash inputs and stored widths: even a synthetic 16-byte status alias can
// only match a retired client key, never an ID or an active dispatch.
const dispatchIdDigest = (id: string) => digest(`dispatch-id\0${id}`, 17);
const clientDigest = (key: string) => digest(`dispatch-client\0${key}`);
const reserved = "dsp:retired:";
const keyOf = (text: string) => text.startsWith(reserved) && /^[0-9a-f]{32}$/.test(text.slice(reserved.length))
  ? Uint8Array.from(Buffer.from(text.slice(reserved.length), "hex")).buffer
  : dispatchIdDigest(text);
const unavailable = () => new Error("The archive is unavailable. Try again shortly.");
export type ArchivedDispatch = DispatchRow | { retired: string } | null;

type Pack = { id: number; path: string };

/** One per owner. Mutation serialization is confined to the cold side; a
 * negative guard lookup is a pair of index seeks, never queued behind R2. */
export class ArchiveCatalog extends DurableObject<Cloudflare.Env> {
  private tail = Promise.resolve();
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn);
    this.tail = run.then(() => {}, () => {});
    return run;
  }

  private get db() { return this.ctx.storage.sql; }
  private get kv() { return this.ctx.storage.kv; }

  private check(id: ArchiveIdentity): void {
    const stored = this.kv.get<ArchiveIdentity>("identity");
    if (!stored || stored.incarnation !== id.incarnation || stored.ownerId !== id.ownerId || this.kv.get("erased")) {
      throw unavailable();
    }
  }

  async open(id: ArchiveIdentity): Promise<void> {
    if (this.kv.get("erased")) throw unavailable();
    if (!this.kv.get("identity")) {
      this.ctx.storage.transactionSync(() => {
        for (const statement of schema) this.db.exec(statement);
        this.kv.put("identity", id);
      });
    }
    this.check(id);
  }

  // The gate advances this counter durably before sending an RPC. A lost
  // reply followed by erasure cannot be undone by a belated import.
  private accept(write: ArchiveWrite): void {
    this.check(write);
    if (write.ticket <= (this.kv.get<number>("ticket") ?? 0)) throw unavailable();
    this.kv.put("ticket", write.ticket);
  }

  private async arm(at: number): Promise<void> {
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > at) await this.ctx.storage.setAlarm(at);
  }

  private async collect(): Promise<void> {
    const paths = this.db.exec<{ path: string }>("SELECT path FROM garbage LIMIT 100").toArray();
    if (!paths.length) return;
    await this.env.CONVERSATION_ARCHIVE.delete(paths.map((p) => p.path));
    for (const { path } of paths) this.db.exec("DELETE FROM garbage WHERE path = ?", path);
  }

  private async store(id: ArchiveIdentity, text: string, publish: (path: string) => void): Promise<void> {
    const path = `conversations/${createHash("sha256").update(id.ownerId).digest("hex")}/catalog/v1/${id.incarnation}/${crypto.randomUUID()}`;
    await this.arm(Date.now() + 60_000);
    this.db.exec("INSERT INTO garbage VALUES (?)", path);
    const sha256 = createHash("sha256").update(text).digest("hex");
    const result = await this.env.CONVERSATION_ARCHIVE.put(path, text, { sha256 });
    if (!result || result.checksums.toJSON().sha256 !== sha256) throw unavailable();
    const readback = await this.env.CONVERSATION_ARCHIVE.get(path);
    if (!readback || await readback.text() !== text) throw unavailable();
    this.ctx.storage.transactionSync(() => {
      publish(path);
      this.db.exec("DELETE FROM garbage WHERE path = ?", path);
    });
  }

  private async load<T>(path: string): Promise<T[]> {
    const object = await this.env.CONVERSATION_ARCHIVE.get(path);
    if (!object) throw unavailable();
    const text = await object.text();
    if (createHash("sha256").update(text).digest("hex") !== object.checksums.toJSON().sha256) throw unavailable();
    return JSON.parse(text) as T[];
  }

  private guarded(hash: ArrayBuffer): boolean {
    return this.db.exec("SELECT 1 FROM retired WHERE digest = ?", hash).toArray().length > 0;
  }

  async dispatch(id: ArchiveIdentity, key: string, byId: boolean): Promise<ArchivedDispatch> {
    this.check(id);
    const hash = byId ? keyOf(key) : clientDigest(key);
    const retired = () => ({ retired: byId ? key : reserved + Buffer.from(hash).toString("hex") });
    if (this.guarded(hash)) return retired();
    const row = this.db.exec<{ path: string; slot: number }>(
      `SELECT path, slot FROM placed d JOIN packs p ON p.id = d.pack WHERE d.${byId ? "id" : "client"} = ?`, hash,
    ).toArray()[0];
    if (!row) return null;
    const record = (await this.load<DispatchRow>(row.path))[row.slot];
    this.check(id);
    if (this.guarded(hash)) return retired();
    if (!record || (byId ? record.dispatch_id : record.idempotency_key) !== key) throw unavailable();
    return record;
  }

  async putDispatches(write: ArchiveWrite, rows: DispatchRow[]): Promise<void> {
    return this.serial(async () => {
      this.accept(write);
      const groups = new Map<string, DispatchRow[]>();
      for (const row of rows) {
        const id = dispatchIdDigest(row.dispatch_id);
        const key = clientDigest(row.idempotency_key);
        if (this.guarded(id) || this.guarded(key)) {
          this.db.exec("INSERT OR IGNORE INTO retired VALUES (?), (?)", id, key);
          continue;
        }
        if (this.db.exec("SELECT 1 FROM placed WHERE id = ? AND client = ?", id, key).toArray().length) continue;
        if (row.updated_at + KEEP <= Date.now() || (row.routing_fingerprint === "withdrawn-key" && row.cancel_reason === null)) {
          this.db.exec("INSERT OR IGNORE INTO retired VALUES (?), (?)", id, key);
          continue;
        }
        const bucket = `${Math.floor(row.updated_at / DAY)}:${row.conversation_id}`;
        const group = groups.get(bucket) ?? [];
        group.push(row);
        groups.set(bucket, group);
      }
      for (const group of groups.values()) {
        const conversation = group[0]!.conversation_id;
        await this.store(write, JSON.stringify(group), (path) => {
          const expires = Math.max(...group.map((r) => r.updated_at)) + KEEP;
          const pack = this.db.exec<{ id: number }>(
            "INSERT INTO packs(path,conversation,expires) VALUES(?,?,?) RETURNING id", path, conversation, expires,
          ).one();
          group.forEach((row, slot) => this.db.exec("INSERT INTO placed VALUES(?,?,?,?)",
            dispatchIdDigest(row.dispatch_id), clientDigest(row.idempotency_key), pack.id, slot));
        });
      }
    });
  }

  private retire(pack: Pack): void {
    this.ctx.storage.transactionSync(() => {
      for (const field of ["id", "client"]) {
        this.db.exec(`INSERT OR IGNORE INTO retired SELECT ${field} FROM placed WHERE pack = ?`, pack.id);
      }
      this.db.exec("DELETE FROM placed WHERE pack = ?", pack.id);
      this.db.exec("DELETE FROM packs WHERE id = ?", pack.id);
      this.db.exec("INSERT OR IGNORE INTO garbage VALUES (?)", pack.path);
    });
  }

  async eraseConversation(write: ArchiveWrite, conversation: string): Promise<boolean> {
    return this.serial(async () => {
      this.accept(write);
      const packs = this.db.exec<Pack>("SELECT id,path FROM packs WHERE conversation = ? LIMIT 16", conversation).toArray();
      for (const pack of packs) this.retire(pack);
      await this.collect();
      return packs.length === 16 || !!this.db.exec("SELECT 1 FROM garbage LIMIT 1").toArray().length;
    });
  }

  async alarm(): Promise<void> {
    return this.serial(async () => {
      if (this.kv.get("erased")) return;
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
      const packs = this.db.exec<Pack>("SELECT id,path FROM packs WHERE expires <= ? LIMIT 16", Date.now()).toArray();
      for (const pack of packs) this.retire(pack);
      await this.collect();
      if (this.db.exec("SELECT 1 FROM garbage LIMIT 1").toArray().length) return;
      const { at } = this.db.exec<{ at: number | null }>("SELECT MIN(expires) AS at FROM packs").one();
      if (at === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(Math.max(Date.now() + 1_000, at));
    });
  }

  private ensureMedia(): void {
    if (this.kv.get("media")) return;
    this.ctx.storage.transactionSync(() => {
      for (const ddl of mediaSchema) this.db.exec(ddl);
      this.kv.put("media", 1);
    });
  }

  async putMedia(write: ArchiveWrite, rows: MediaRecord[]): Promise<void> {
    return this.serial(async () => {
      this.accept(write);
      this.ensureMedia();
      const fresh = rows.filter((row) => !this.db.exec("SELECT 1 FROM media WHERE id = ?", row.job_id).toArray().length);
      if (!fresh.length) return;
      await this.store(write, JSON.stringify(fresh), (path) => {
        const { id } = this.db.exec<{ id: number }>("INSERT INTO media_pack(path) VALUES (?) RETURNING id", path).one();
        fresh.forEach((row, slot) => this.db.exec(
          "INSERT INTO media(id,client,model,status,updated,ordinal,pack,slot) VALUES(?,?,?,?,?,?,?,?)",
          row.job_id, row.client_request_key ? digest(row.client_request_key) : null, row.model, row.status,
          row.updated_at, row.ordinal, id, slot,
        ));
      });
    });
  }

  async media(id: ArchiveIdentity, query: MediaQuery): Promise<MediaRecord[]> {
    this.check(id);
    this.ensureMedia();
    const where: string[] = [];
    const args: SqlStorageValue[] = [];
    let limit = 1;
    if ("since" in query) {
      where.push("m.updated >= ?");
      args.push(query.since);
      if (query.status) { where.push("m.status = ?"); args.push(query.status); }
      if (query.models) {
        where.push("m.model IN (SELECT value FROM json_each(?))");
        args.push(JSON.stringify(query.models));
      }
      limit = Math.min(query.limit, 100);
    } else if (query.jobId) {
      where.push("m.id = ?");
      args.push(query.jobId);
    } else if (query.clientRequestKey) {
      where.push("m.client = ?");
      args.push(digest(query.clientRequestKey));
    } else return [];
    const hits = this.db.exec<{ id: string; slot: number; path: string }>(
      `SELECT m.id, m.slot, p.path FROM media m JOIN media_pack p ON m.pack = p.id WHERE ${where.join(" AND ")}
         ORDER BY m.updated DESC, m.ordinal DESC LIMIT ?`, ...args, limit,
    ).toArray();
    const result = new Map<string, MediaRecord>();
    for (const path of new Set(hits.map((hit) => hit.path))) {
      const pack = await this.load<MediaRecord>(path);
      for (const hit of hits) {
        if (hit.path !== path) continue;
        const row = pack[hit.slot];
        if (!row || row.job_id !== hit.id || (!("since" in query) && query.clientRequestKey && !query.jobId &&
           row.client_request_key !== query.clientRequestKey)) throw unavailable();
        result.set(hit.id, row);
      }
    }
    this.check(id);
    return hits.map((hit) => result.get(hit.id)!);
  }

  async removeMedia(write: ArchiveWrite, jobId: string): Promise<void> {
    return this.serial(async () => {
      this.accept(write);
      this.ensureMedia();
      const pack = this.db.exec<Pack>(
        "SELECT p.id,p.path FROM media m JOIN media_pack p ON m.pack = p.id WHERE m.id = ?", jobId,
      ).toArray()[0];
      if (pack) {
        const keep = (await this.load<MediaRecord>(pack.path)).filter((r) => r.job_id !== jobId);
        const retire = () => {
          this.db.exec("DELETE FROM media WHERE id = ?", jobId);
          this.db.exec("INSERT INTO garbage VALUES (?)", pack.path);
        };
        if (keep.length) {
          await this.store(write, JSON.stringify(keep), (path) => {
            retire();
            this.db.exec("UPDATE media_pack SET path = ? WHERE id = ?", path, pack.id);
            keep.forEach((r, slot) => this.db.exec("UPDATE media SET slot = ? WHERE id = ?", slot, r.job_id));
          });
        } else {
          await this.arm(Date.now() + 60_000);
          this.ctx.storage.transactionSync(() => {
            retire();
            this.db.exec("DELETE FROM media_pack WHERE id = ?", pack.id);
          });
        }
      }
      await this.collect();
    });
  }

  async purge(write: ArchiveWrite, remove: boolean): Promise<boolean> {
    return this.serial(async () => {
      if (this.kv.get("erased")) return false;
      this.accept(write);
      if (!remove) {
        if (this.kv.get("media")) {
          this.db.exec("DELETE FROM media WHERE rowid IN (SELECT rowid FROM media LIMIT 2000)");
          if (this.db.exec("SELECT 1 FROM media LIMIT 1").toArray().length) return true;
          this.db.exec("DELETE FROM media_pack WHERE id IN (SELECT id FROM media_pack LIMIT 2000)");
          if (this.db.exec("SELECT 1 FROM media_pack LIMIT 1").toArray().length) return true;
        }
        const packs = this.db.exec<Pack>("SELECT id,path FROM packs LIMIT 16").toArray();
        for (const pack of packs) this.retire(pack);
        if (packs.length) {
          await this.collect();
          return true;
        }
      }
      const prefix = `conversations/${createHash("sha256").update(write.ownerId).digest("hex")}/catalog/v1/${write.incarnation}/`;
      const objects = await this.env.CONVERSATION_ARCHIVE.list({ prefix, limit: 1000 });
      if (objects.objects.length) await this.env.CONVERSATION_ARCHIVE.delete(objects.objects.map((o) => o.key));
      // A true result promises the gate that this slice advanced. An empty
      // truncated listing is not evidence of progress; back off and retry.
      if (objects.truncated && !objects.objects.length) throw unavailable();
      if (objects.truncated) return true;
      if (objects.objects.length && (await this.env.CONVERSATION_ARCHIVE.list({ prefix, limit: 1 })).objects.length) return true;
      if (remove) {
        // Synchronous ordering: a retry after a lost reply sees only the
        // content-free fence, never a half-initialized, writable catalog.
        const erased = this.ctx.storage.deleteAll();
        this.kv.put("erased", true);
        await erased;
      } else {
        this.db.exec("DELETE FROM garbage WHERE path IN (SELECT path FROM garbage LIMIT 2000)");
        if (this.db.exec("SELECT 1 FROM garbage LIMIT 1").toArray().length) return true;
      }
      return false;
    });
  }
}