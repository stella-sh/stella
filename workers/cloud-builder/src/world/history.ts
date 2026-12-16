import { sha256BytesHexSync } from "./sha256.js";
import { type BlobRow, type ObjectJournal, PACK_BYTES, quarantine, readPacked } from "./packs.js";
import { WORLD_R2_THRESHOLD_BYTES } from "./types.js";

/** Persistent copy-on-write sorted leaves. The SQL root contains only the
 * first key of each leaf and its immutable object name. Four independent
 * collections: closed path intervals, manifests, SHA locators, pack membership.
 * Never rewrite a leaf in place: the old root stays readable up to the one
 * atomic SQL commit, including if the DO is evicted between any two PUTs. */
export const ARCHIVE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS world_archive_pages(
    kind TEXT, lo TEXT, object TEXT NOT NULL, first_gen INTEGER, last_gen INTEGER,
    PRIMARY KEY(kind, lo)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS world_archive_scrub(path TEXT PRIMARY KEY, cutoff INTEGER NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS world_archive_shared(key TEXT PRIMARY KEY) WITHOUT ROWID`,
] as const;

export type Version = {
  path: string; from_gen: number; to_gen: number; node_id: number;
  kind: "file" | "dir" | "symlink"; mode: number; mtime: number; size: number;
  blob_sha256: string | null; target: string | null;
};
export type Snapshot = {
  manifest_id: string; parent_manifest_id: string | null; fork_id: string;
  revision: number | null; sealed: number; scrubbed?: number; snap_gen: number | null;
  snap_revision: number | null; history_cursor?: string | null; created_at?: number;
};

type Locator = BlobRow & { refs: number };
type Tables = { h: Version; m: Snapshot; b: Locator; p: string[] };
type Kind = keyof Tables;
type Value = Tables[Kind] | Leaf;
type Leaf = { kind: Kind; lo: string; object: string; first_gen: number | null; last_gen: number | null };
type Contents = Map<string, Value>;
type Page = Leaf & { rows: Contents; changed: boolean };
type Bucket = Pick<R2Bucket, "put" | "get">;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const LEAF_BYTES = 128 * 1024;
// Up to 34 random SHA branches plus one path and one membership branch:
// six lanes, six waves per level. A batch still owns at most 8 MiB of file data.
const MAX_EDITS = 34;
const pathKey = (path: string) => Array.from(encoder.encode(path), (b) => b.toString(16).padStart(2, "0")).join("");
// A delimiter below every hex digit preserves both UTF-8 order and the order
// between a path and its descendants. No NULs in SQLite text keys.
const historyKey = (row: Version) => `${pathKey(row.path)}!${String(row.to_gen).padStart(16, "0")}`;
const compare = ([a]: [string, Value], [b]: [string, Value]) => a < b ? -1 : a > b ? 1 : 0;

// Sorted internal pages carry hundreds of leaf boundaries each. SQL grows
// only once per directory, not per leaf (or per historical SHA or save).
const child = (page: Contents, key: string): Leaf | undefined => {
  let found: Leaf | undefined;
  for (const [lo, value] of page) {
    if (lo > key) break;
    found = value as Leaf;
  }
  return found;
};
export class WorldArchive {
  constructor(
    readonly sql: SqlStorage,
    readonly bucket: Bucket,
    readonly objects: ObjectJournal,
    readonly prefix: () => string,
    readonly atomic: (run: () => void) => void,
    readonly reading: () => boolean,
  ) {}

  directory(kind: Kind, key: string): Leaf | undefined {
    return this.sql.exec<Leaf>(
      "SELECT * FROM world_archive_pages WHERE kind=? AND lo<=? ORDER BY lo DESC LIMIT 1", kind, key,
    ).toArray()[0];
  }

  async load(leaf: Leaf): Promise<Contents> {
    const obj = await this.bucket.get(leaf.object);
    if (!obj) throw new Error("Missing archived workspace index.");
    const bytes = new Uint8Array(await obj.arrayBuffer());
    if (!leaf.object.endsWith(sha256BytesHexSync(bytes))) throw new Error("Corrupt archived workspace index.");
    return new Map(JSON.parse(decoder.decode(bytes)) as [string, Value][]);
  }

  async get<K extends Kind>(kind: K, key: string): Promise<Tables[K] | undefined> {
    // Path filters alone do not protect a caller who already has a SHA.
    // Do not expose cold locators until every pending scrub has proved its
    // surviving references. Internal maintenance uses Edit, never this API.
    if (kind === "b" && this.scrubRow()) return undefined;
    const root = this.directory(kind, key);
    if (!root) return undefined;
    const leaf = child(await this.load(root), key);
    if (!leaf) return undefined;
    const row = (await this.load(leaf)).get(key) as Tables[K] | undefined;
    return kind === "b" && this.scrubRow() ? undefined : row;
  }

  async locators(hashes: string[]): Promise<Map<string, Locator>> {
    type Groups = Map<string, { leaf: Leaf; keys: string[] }>;
    const roots: Groups = new Map();
    const leaves: Groups = new Map();
    const records = new Map<string, Locator>();
    if (this.scrubRow()) return records;
    const add = (groups: Groups, leaf: Leaf | undefined, key: string) => {
      if (!leaf) return;
      const group = groups.get(leaf.object) ?? { leaf, keys: [] };
      group.keys.push(key);
      groups.set(leaf.object, group);
    };
    for (const hash of hashes) add(roots, this.directory("b", hash), hash);
    for (const level of [roots, leaves]) {
      const groups = [...level.values()];
      for (let i = 0; i < groups.length; i += 4) {
        await Promise.all(groups.slice(i, i + 4).map(async ({ leaf, keys }) => {
          const page = await this.load(leaf);
          for (const hash of keys) {
            if (level === roots) add(leaves, child(page, hash), hash);
            else {
              const file = page.get(hash) as Locator | undefined;
              if (file) records.set(hash, file);
            }
          }
        }));
      }
    }
    if (this.scrubRow()) records.clear();
    return records;
  }
  private async *history(start: string, end: string | null, gen?: number) {
    const leaf = this.directory("h", start);
    if (!leaf) return;
    let lo = leaf.lo;
    for (;;) {
      const page = this.sql.exec<Leaf>(
        `SELECT * FROM world_archive_pages WHERE kind='h' AND lo>=?
         ${gen === undefined ? "" : "AND first_gen<=? AND last_gen>?"} ORDER BY lo LIMIT 1`,
        ...(gen === undefined ? [lo] : [lo, gen, gen]),
      ).toArray()[0];
      if (!page || (end !== null && page.lo >= end)) break;
      const leaves = [...(await this.load(page)).values()] as Leaf[];
      for (let i = 0; i < leaves.length; i++) {
        const leaf = leaves[i]!;
        if (i + 1 < leaves.length && leaves[i + 1]!.lo <= start) continue;
        if (end !== null && leaf.lo >= end) return;
        if (gen !== undefined && (leaf.first_gen === null || leaf.first_gen > gen || leaf.last_gen! <= gen)) continue;
        for (const [key, value] of await this.load(leaf)) {
          if (key < start) continue;
          if (end !== null && key >= end) return;
          const row = value as Version;
          if (gen === undefined || (row.from_gen <= gen && row.to_gen > gen)) yield row;
        }
      }
      lo = `${page.lo}!`;
    }
  }

  async versions(gen: number, after: string, before: string | null, limit: number, inclusive: boolean): Promise<Version[]> {
    if (gen >= this.floor()) return [];
    const start = pathKey(after) + (inclusive ? "" : "!~");
    const end = before === null ? null : pathKey(before);
    const scrub = this.sql.exec<{ path: string; cutoff: number }>("SELECT * FROM world_archive_scrub").toArray();
    const rows: Version[] = [];
    for await (const row of this.history(start, end, gen)) {
      if (scrub.some(({ path, cutoff }) => row.to_gen <= cutoff && (row.path === path || row.path.startsWith(`${path}/`)))) continue;
      rows.push(row);
      if (rows.length >= limit) break;
    }
    return rows;
  }

  floor(): number {
    return Number(this.sql.exec<{ value: string }>("SELECT value FROM world_meta WHERE key='archive_floor'").toArray()[0]?.value ?? 0);
  }

  scrub(path: string, cutoff: number): void {
    if (!this.floor()) return;
    this.sql.exec("INSERT OR REPLACE INTO world_archive_scrub(path, cutoff) VALUES (?, ?)", path, cutoff);
  }

  private draining = false;

  private scrubRow() {
    return this.sql.exec<{ path: string; cutoff: number }>("SELECT path, cutoff FROM world_archive_scrub LIMIT 1").toArray()[0];
  }

  private moving(): boolean {
    return this.sql.exec("SELECT 1 FROM world_meta WHERE key='archive_moving'").toArray().length > 0;
  }

  pending(gen: number): boolean {
    return gen >= this.floor() + 512 || this.moving() || !!this.scrubRow();
  }

  /** Keep between 256 and 511 recent checkpoints in the hot index. Intervals
   * spanning the boundary still participate in the ordinary COW snapshot join.
   * All archived generations stay addressable, including their original IDs. */
  async step(gen: number, release: (node: number) => void): Promise<void> {
    if (this.draining || this.reading() || !this.pending(gen)) return;
    this.draining = true;
    const edit = new Edit(this);
    try {
      const scrub = this.scrubRow();
      if (scrub) return await this.clean(edit, scrub);
      if (!this.moving()) {
        this.sql.exec("INSERT OR REPLACE INTO world_meta(key,value) VALUES ('archive_floor',?),('archive_moving','1')", String(gen - 256));
      }
      const floor = this.floor();
      const cursor = this.sql.exec<{ value: string }>(
        "SELECT value FROM world_meta WHERE key='archive_cursor'",
      ).toArray()[0];
      const [path, to] = (cursor ? JSON.parse(cursor.value) : ["", 0]) as [string, number];
      const versions = this.sql.exec<Version & BlobRow>(
        `SELECT h.*, n.kind,n.mode,n.mtime,n.size,n.blob_sha256,n.target,b.sha256,b.storage,b.r2_key,b.pack_offset
         FROM world_history h JOIN world_nodes n ON n.node_id=h.node_id
         LEFT JOIN world_blobs b ON b.sha256=n.blob_sha256
         WHERE (h.path,h.to_gen)>(?,?) AND h.to_gen<=?
           AND NOT EXISTS (SELECT 1 FROM world_meta WHERE key='bad_blob:'||n.blob_sha256)
         ORDER BY h.path,h.to_gen LIMIT ?`, path, to, floor, MAX_EDITS,
      ).toArray();
      if (versions.length) {
        await edit.prefetch("b", versions.flatMap((row) => row.sha256 ? [row.sha256] : []));
        const files = new Map<string, Locator>();
        let bytes = 0;
        const transferred: string[] = [];
        const moved: Version[] = [];
        for (const { sha256, storage, r2_key, pack_offset, ...row } of versions) {
          if (row.blob_sha256) {
            const held = files.get(sha256) ?? await edit.get("b", sha256);
            if (held) {
              held.refs++;
              if (!files.has(sha256)) await edit.set("b", sha256, held);
            } else {
              if (!sha256 || storage !== "r2") return; // wait for the verified migration
              const record: Locator = { sha256, storage, r2_key, pack_offset, size: row.size, refs: 1 };
              if (row.size > WORLD_R2_THRESHOLD_BYTES) {
                if (r2_key) transferred.push(r2_key);
                await edit.set("b", sha256, record);
              } else {
                if (bytes + row.size > PACK_BYTES) break;
                bytes += row.size;
                files.set(sha256, record);
              }
            }
          }
          await edit.set("h", historyKey(row), row);
          moved.push(row);
        }
        // Small files are repacked once into independent cold packs, in path
        // order. Live compaction can then move its ranges without touching a
        // snapshot. Repeated versions of a SHA share one cold copy.
        if (files.size && !await this.repack(edit, files, true)) return;
        await edit.commit(() => !this.scrubRow(), () => {
          const last = moved.at(-1)!;
          this.sql.exec("INSERT OR REPLACE INTO world_meta(key,value) VALUES ('archive_cursor',?)", JSON.stringify([last.path, last.to_gen]));
          for (const key of transferred) this.sql.exec("INSERT INTO world_archive_shared(key) VALUES (?)", key);
          for (const row of moved) {
            this.sql.exec("DELETE FROM world_history WHERE path=? AND to_gen=?", row.path, row.to_gen);
            release(row.node_id);
          }
        });
        return;
      }
      const manifests = this.sql.exec<Snapshot>(
        `SELECT * FROM world_manifests WHERE snap_gen>0 AND snap_gen<? AND sealed=1
         AND NOT EXISTS (SELECT 1 FROM world_forks WHERE base_manifest_id=world_manifests.manifest_id
                         OR head_manifest_id=world_manifests.manifest_id)
         ORDER BY snap_gen LIMIT ?`, floor, MAX_EDITS,
      ).toArray();
      if (!manifests.length) {
        this.sql.exec("DELETE FROM world_meta WHERE key IN ('archive_moving','archive_cursor')");
        return;
      }
      await edit.prefetch("m", manifests.map((row) => row.manifest_id));
      for (const row of manifests) await edit.set("m", row.manifest_id, row);
      await edit.commit(() => !this.scrubRow(), () => {
        for (const row of manifests) this.sql.exec("DELETE FROM world_manifests WHERE manifest_id=?", row.manifest_id);
      });
    } finally {
      edit.end();
      this.draining = false;
    }
  }

  private async repack(edit: Edit, files: Map<string, Locator>, moving = false): Promise<boolean> {
    const data = new Map<string, Uint8Array>();
    await readPacked(this.bucket, files.values(), data, 6, moving);
    const payload = new Uint8Array([...files.values()].reduce((sum, row) => sum + row.size, 0));
    let offset = 0;
    for (const row of files.values()) {
      let bytes = data.get(row.sha256);
      if (!row.size) bytes = new Uint8Array();
      if (!bytes && row.pack_offset === null) {
        const obj = await this.bucket.get(row.r2_key ?? `blobs/${row.sha256}`);
        if (obj) bytes = new Uint8Array(await obj.arrayBuffer());
      }
      if (!bytes || bytes.length !== row.size || sha256BytesHexSync(bytes) !== row.sha256) {
        if (!moving) throw new Error("Invalid archived file source.");
        // The next archive page skips only this SHA. Its version stays in
        // world_history and is still served by the ordinary snapshot join.
        quarantine(this.sql, row);
        return false;
      }
      payload.set(bytes, offset);
      offset += row.size;
    }
    const key = await edit.put(payload);
    offset = 0;
    for (const row of files.values()) {
      await edit.set("b", row.sha256, { ...row, pack_offset: offset, r2_key: key });
      offset += row.size;
    }
    await edit.set("p", key, [...files.keys()]);
    return true;
  }

  /** A scrub is visible immediately through the SQL fence. Work one version
   * group at a time until there are no more cold references to the prefix.
   * Rewrite every touched cold pack (not merely those below half live) so the
   * erased bytes aren't retained indefinitely next to an unrelated file. */
  private async clean(edit: Edit, { path, cutoff }: { path: string; cutoff: number }): Promise<void> {
    const rows: Version[] = [];
    const key = pathKey(path);
    let pack: string | undefined;
    const retired: string[] = [];
    for (const [start, end] of [[key + "!", key + "!~"], [pathKey(path + "/"), pathKey(path + "0")]] as const) {
      for await (const row of this.history(start, end)) {
        if (row.to_gen > cutoff) continue;
        if (row.blob_sha256) {
          const file = await edit.get("b", row.blob_sha256);
          if (!file) throw new Error("Missing archived workspace file.");
          if (file.refs === 1 && file.pack_offset !== null && file.r2_key) {
            if (pack && pack !== file.r2_key) break;
            pack = file.r2_key;
          }
          if (--file.refs === 0 && file.pack_offset === null && file.r2_key?.startsWith(this.prefix())) retired.push(file.r2_key);
          await edit.set("b", row.blob_sha256, file.refs ? file : undefined);
        }
        await edit.set("h", historyKey(row));
        rows.push(row);
        if (rows.length === MAX_EDITS) break;
      }
      if (rows.length) break;
    }
    if (!rows.length) {
      this.sql.exec("DELETE FROM world_archive_scrub WHERE path=? AND cutoff=?", path, cutoff);
      return;
    }
    if (pack) {
      const members = await edit.get("p", pack);
      if (!members) throw new Error("Missing archived workspace pack.");
      const keep = new Map<string, Locator>();
      for (const hash of members) {
        const file = await edit.get("b", hash);
        if (file) keep.set(hash, file);
      }
      if (keep.size) await this.repack(edit, keep);
      await edit.set("p", pack);
      edit.retire(pack);
    }
    await edit.commit(() => true, () => {
      for (const key of retired) if (!this.shared(key)) this.objects.retire(key);
    });
  }
  /** A large standalone object can be shared by the hot and cold indexes.
   * Whichever reference disappears first hands ownership to the other. */
  shared(key: string): boolean {
    return this.sql.exec("DELETE FROM world_archive_shared WHERE key=?", key).rowsWritten > 0;
  }
}

// Bound competing R2 requests and wait even for siblings of a failed write:
// none may outlive the protection of this edit's durable PUT intents.
async function parallel<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const done = await Promise.allSettled(Array.from({ length: Math.min(6, items.length) }, async () => {
    while (cursor < items.length) await run(items[cursor++]!);
  }));
  for (const result of done) if (result.status === "rejected") throw result.reason;
}

class Edit {
  private readonly pages = new Map<string, Page>();
  private readonly published: string[] = [];
  private readonly retired: string[] = [];
  private readonly parents = new Map<string, Page>();
  private readonly owners = new Map<Page, Page>();

  constructor(private readonly archive: WorldArchive) {}

  private async open(pages: Map<string, Page>, kind: Kind, old: Leaf | undefined, lo: string): Promise<Page> {
    const id = kind + (old?.lo ?? lo);
    let page = pages.get(id);
    if (!page) {
      page = {
        ...(old ?? { kind, lo, object: "", first_gen: null, last_gen: null }),
        rows: old ? await this.archive.load(old) : new Map(), changed: false,
      };
      pages.set(id, page);
    }
    return page;
  }

  /** Load only distinct branches. There must be exactly one writable page
   * per range in an edit, even for adjacent or duplicate hashes. */
  async prefetch(kind: Kind, keys: readonly string[]): Promise<void> {
    const parents = new Map<string, Leaf>();
    for (const key of keys) {
      const root = this.archive.directory(kind, key);
      if (root) parents.set(root.lo, root);
    }
    await parallel([...parents.values()], async (root) => {
      await this.open(this.parents, kind, root, "");
    });
    const leaves = new Map<string, Leaf>();
    for (const key of keys) {
      const root = this.archive.directory(kind, key);
      if (!root) continue;
      const leaf = child(this.parents.get(kind + root.lo)!.rows, key);
      if (leaf) leaves.set(leaf.lo, leaf);
    }
    await parallel([...leaves.values()], async (leaf) => {
      await this.open(this.pages, kind, leaf, "");
    });
  }

  private async page(kind: Kind, key: string): Promise<Page> {
    const parent = await this.open(this.parents, kind, this.archive.directory(kind, key), "");
    const page = await this.open(this.pages, kind, child(parent.rows, key), parent.lo);
    this.owners.set(page, parent);
    return page;
  }
  async get<K extends Kind>(kind: K, key: string): Promise<Tables[K] | undefined> {
    return (await this.page(kind, key)).rows.get(key) as Tables[K] | undefined;
  }

  async set<K extends Kind>(kind: K, key: string, value?: Tables[K]): Promise<void> {
    const page = await this.page(kind, key);
    if (value === undefined) page.rows.delete(key);
    else page.rows.set(key, value);
    page.changed = true;
  }

  async put(bytes: Uint8Array, metadata = false): Promise<string> {
    const { objects, prefix, bucket } = this.archive;
    const sha256 = sha256BytesHexSync(bytes);
    const key = `${prefix()}history/1/${crypto.randomUUID()}/${sha256}`;
    objects.begin(key);
    this.published.push(key);
    const stored = await bucket.put(key, bytes, { sha256 });
    if (!stored || stored.size !== bytes.length) throw new Error("Incomplete workspace archive write.");
    // R2 validates the supplied SHA-256 before accepting a PUT. Its returned
    // checksum is evidence for index pages without a second cross-region GET.
    // Keep full read-back for all file bytes and for a missing checksum.
    const returned = stored.checksums.toJSON().sha256;
    if (metadata && returned) {
      if (returned !== sha256) throw new Error("Workspace archive checksum mismatch.");
      return key;
    }
    const obj = await bucket.get(key);
    if (!obj || sha256BytesHexSync(new Uint8Array(await obj.arrayBuffer())) !== sha256) {
      throw new Error("Workspace archive read-back mismatch.");
    }
    return key;
  }

  retire(key: string): void { this.retired.push(key); }

  private async split(page: Page, internal: boolean): Promise<Leaf[]> {
    const next: Leaf[] = [];
    if (page.object) this.retired.push(page.object);
    const items = [...page.rows].sort(compare);
    // Retain an empty sentinel leaf for keys before the first real boundary.
    const sizes = items.map((item) => encoder.encode(JSON.stringify(item)).length + 1);
    const total = sizes.reduce((a, b) => a + b, 0);
    // Split near the middle, not at the last possible key. Otherwise a full
    // random-SHA leaf repeatedly sheds one-key siblings as new files arrive.
    const target = total > LEAF_BYTES ? Math.ceil(total / Math.ceil(total / LEAF_BYTES)) : LEAF_BYTES;
    let start = 0;
    while (start < items.length || (!start && page.lo === "")) {
      let end = start;
      let size = 0;
      let min: number | null = null;
      let max: number | null = null;
      while (end < items.length) {
        const item = items[end]!;
        const length = sizes[end]!;
        if (end > start && (size >= target || size + length > LEAF_BYTES)) break;
        if (page.kind === "h" && internal) {
          const child = item[1] as Leaf;
          if (child.first_gen !== null) min = Math.min(min ?? Infinity, child.first_gen);
          if (child.last_gen !== null) max = Math.max(max ?? 0, child.last_gen);
        } else if (page.kind === "h") {
          const row = item[1] as Version;
          min = Math.min(min ?? Infinity, row.from_gen);
          max = Math.max(max ?? 0, row.to_gen);
        }
        size += length;
        end++;
      }
      const object = await this.put(encoder.encode(JSON.stringify(items.slice(start, end))), true);
      next.push({ kind: page.kind, lo: start ? items[start]![0] : page.lo, object, first_gen: min, last_gen: max });
      if (!items.length) break;
      start = end;
    }
    return next;
  }

  async commit(check: () => boolean, change: () => void): Promise<void> {
    const roots: Leaf[] = [];
    for (const level of [this.pages, this.parents]) {
      const changed = [...level.values()].filter((page) => page.changed);
      await parallel(changed, async (page) => {
        const next = await this.split(page, level === this.parents);
        if (level === this.parents) roots.push(...next);
        else {
          const parent = this.owners.get(page)!;
          parent.changed = true;
          parent.rows.delete(page.lo);
          for (const row of next) parent.rows.set(row.lo, row);
        }
      });
    }
    const { atomic, reading, sql, objects } = this.archive;
    if (reading() || !check()) return;
    atomic(() => {
      for (const page of this.parents.values()) if (page.changed && page.object) {
        sql.exec("DELETE FROM world_archive_pages WHERE kind=? AND lo=?", page.kind, page.lo);
      }
      for (const row of roots) {
        sql.exec("INSERT INTO world_archive_pages(kind,lo,object,first_gen,last_gen) VALUES(?,?,?,?,?)",
          row.kind, row.lo, row.object, row.first_gen, row.last_gen);
      }
      for (const key of this.published) objects.published(key);
      for (const key of this.retired) objects.retire(key);
      change();
    });
  }

  end(): void {
    for (const key of this.published) this.archive.objects.abandon(key);
  }
}