import { Database } from "bun:sqlite";
import { constants } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { CommitResult, DocumentId, DocumentPoint, Storage, StorageWrite, StoredDocument } from "@earendil-works/pi-durable";
import { thisBuildStorageFormats } from "@stella/node-shared/storage-formats/formats";
import { applyStoreStepBack, hasStoreSteps, planStoreStepBack, readStoreFormats, type StoreFormats } from "@stella/node-shared/storage-formats/step-back";
import {
  allowedVersion,
  describeProbation,
  heldFormats,
  nextVersion,
  readProbation,
  runningVersion,
  type ProbationState,
} from "@stella/node-shared/storage-formats/probation";
import { readsEntryImages } from "@stella/node-shared/storage/entry-images.js";
import { PI_RELABEL_COMPAT, PI_TASK_RELABEL_COMPAT } from "./pi-way-back.ts";

/**
 * Format guard for conversation stores (pi-durable SQLite files), run as a store opens:
 *
 * - Restore: a store newer than this build reads (a rollback, an Undo, a copy from a newer computer) is set aside
 *   whole (never deleted) and the newest snapshot this build reads is put in its place; a later build that reads the
 *   set-aside store takes it back. Either way Pi's id/seq allocator stays above what the replaced store issued, since
 *   the transcript mirrors (local log, journals, the window) already hold those ids.
 * - Snapshot: before this open raises the store's format (Pi's schema migration, or a document kind's first write
 *   at a newer version), the file is cloned (copy-on-write where the disk can, else copied when small enough) beside
 *   it with the formats and app version it held.
 * - Probation: while the launcher's rollback target can't read a document version this build writes, and the kind's
 *   newer versions only add what older readers ignore (PI_RELABEL_COMPAT), writes are stored labelled with the older
 *   version, so the rollback target reads them; task records of kinds in PI_TASK_RELABEL_COMPAT likewise. The cap is fixed when the store opens (a store open across the end
 *   of probation keeps writing the old label; the raise, with its snapshot, comes at the next open) and only tightens
 *   while it is open.
 */

const SNAPSHOT_DIR = "format-snapshots";
const KEEP_SNAPSHOTS = 2;
/** Without copy-on-write, a full copy only up to this size (and only with room to spare). */
const MAX_PLAIN_COPY_BYTES = 1024 * 1024 * 1024;

export { readStoreFormats, type StoreFormats } from "@stella/node-shared/storage-formats/step-back";

type SnapshotMeta = {
  kind: "snapshot" | "aside";
  formats: StoreFormats;
  app: string | null;
  at: number;
  why: string;
  wal: boolean;
};

const log = (message: string) => console.info(`[storage-formats] ${message}`);

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

const nonEmpty = (file: string) =>
  stat(file).then(
    (info) => info.size > 0,
    () => false,
  );

const plainKind = (kind: string): string => {
  if (!kind.startsWith('"')) return kind;
  try {
    return String(JSON.parse(kind));
  } catch {
    return kind;
  }
};

/** What in `formats` this build can't read (a schema or a known document kind newer than it reads). */
export const unreadableHere = (formats: StoreFormats): string[] => {
  const out: string[] = [];
  const schemaReads = thisBuildStorageFormats.stores["pi.sqlite"]?.reads;
  if (formats.schema !== undefined && schemaReads !== undefined && formats.schema > schemaReads) out.push(`pi.sqlite@${formats.schema}>${schemaReads}`);
  for (const [kind, version] of Object.entries(formats.documents)) {
    const reads = thisBuildStorageFormats.documents[kind]?.reads;
    if (reads !== undefined && version > reads) out.push(`${kind}@${version}>${reads}`);
  }
  return out;
};

const describeFormats = (formats: StoreFormats) =>
  [`pi.sqlite@${formats.schema ?? "-"}`, ...Object.entries(formats.documents).filter(([, version]) => version > 1).map(([kind, version]) => `${kind}@${version}`)].join(",");

const snapshotDir = (file: string) => path.join(path.dirname(file), SNAPSHOT_DIR, path.basename(file));

const stampOf = (at: number) => new Date(at).toISOString().replace(/[:.]/gu, "-");

let appCommit: Promise<string | null> | undefined;
const currentApp = (): Promise<string | null> => {
  appCommit ??= (async () => {
    const dir = process.env.STELLA_APP_DIR?.trim();
    if (!dir) return null;
    try {
      const proc = Bun.spawn([process.env.STELLA_GIT_BIN?.trim() || "git", "rev-parse", "HEAD"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "ignore",
        windowsHide: true,
      });
      const out = (await new Response(proc.stdout).text()).trim();
      return (await proc.exited) === 0 && out ? out : null;
    } catch {
      return null;
    }
  })();
  return appCommit;
};

/** Copy-on-write clone; else a plain copy when the file is small enough and the disk has room; else nothing. */
const cloneFile = async (from: string, to: string): Promise<"cloned" | "copied" | "skipped"> => {
  const partial = `${to}.partial`;
  await rm(partial, { force: true });
  try {
    await copyFile(from, partial, constants.COPYFILE_FICLONE_FORCE);
    await rename(partial, to);
    return "cloned";
  } catch {
    await rm(partial, { force: true });
  }
  const size = (await stat(from)).size;
  if (size > MAX_PLAIN_COPY_BYTES) return "skipped";
  try {
    const disk = await statfs(path.dirname(to));
    if (disk.bavail * disk.bsize < size * 2 + 256 * 1024 * 1024) return "skipped";
  } catch {}
  await copyFile(from, partial);
  await rename(partial, to);
  return "copied";
};

const readMeta = async (file: string): Promise<SnapshotMeta | undefined> => {
  try {
    return JSON.parse(await readFile(file, "utf8")) as SnapshotMeta;
  } catch {
    return undefined;
  }
};

type Saved = { name: string; file: string; meta: SnapshotMeta };

const listSaved = async (file: string): Promise<Saved[]> => {
  const dir = snapshotDir(file);
  const names = await readdir(dir).catch(() => [] as string[]);
  const out: Saved[] = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name === "live.json") continue;
    const base = name.slice(0, -".json".length);
    const meta = await readMeta(path.join(dir, name));
    const db = path.join(dir, `${base}.sqlite`);
    if (meta && (await exists(db))) out.push({ name: base, file: db, meta });
  }
  return out.sort((left, right) => right.meta.at - left.meta.at);
};

/** Checkpoints the store's WAL into it (nothing else may hold it open: the caller holds the writer lock). */
const checkpoint = (file: string) => {
  const database = new Database(file, { readwrite: true, create: false });
  try {
    database.run("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    database.close();
  }
};

/** Clones the store into `<dir>/format-snapshots/<file>/<name>.sqlite` (+ `-wal`) with its meta beside it. */
const saveCopy = async (file: string, name: string, meta: Omit<SnapshotMeta, "wal">, move: boolean): Promise<string | undefined> => {
  const dir = snapshotDir(file);
  await mkdir(dir, { recursive: true });
  const target = path.join(dir, `${name}.sqlite`);
  const wal = await nonEmpty(`${file}-wal`);
  if (move) {
    await rename(file, target);
    if (wal) await rename(`${file}-wal`, `${target}-wal`);
    else await rm(`${file}-wal`, { force: true });
    await rm(`${file}-shm`, { force: true });
  } else {
    const how = await cloneFile(file, target);
    if (how === "skipped") return undefined;
    if (wal && (await cloneFile(`${file}-wal`, `${target}-wal`)) === "skipped") {
      await rm(target, { force: true });
      return undefined;
    }
  }
  await writeFile(path.join(dir, `${name}.json`), `${JSON.stringify({ ...meta, wal }, null, 2)}\n`);
  return target;
};

const pruneSnapshots = async (file: string) => {
  const snapshots = (await listSaved(file)).filter((saved) => saved.meta.kind === "snapshot");
  for (const old of snapshots.slice(KEEP_SNAPSHOTS)) {
    await rm(old.file, { force: true });
    await rm(`${old.file}-wal`, { force: true });
    await rm(path.join(snapshotDir(file), `${old.name}.json`), { force: true });
  }
};

type Allocator = { nextId: number; nextSeq: number };

/** Pi's id and seq allocator (durable_metadata), or undefined when the store has none. */
const readAllocator = (file: string): Allocator | undefined => {
  try {
    const database = new Database(file, { readonly: true, create: false });
    try {
      const row = database
        .query<{ next_id: number; next_seq: number }, []>("SELECT next_id, next_seq FROM durable_metadata WHERE singleton = 1")
        .get();
      return row ? { nextId: Number(row.next_id), nextSeq: Number(row.next_seq) } : undefined;
    } finally {
      database.close();
    }
  } catch {
    return undefined;
  }
};

/**
 * Raises the allocator of the store now in place to at least `floor`: the store it replaced issued ids and seqs up to
 * there, and the transcript mirrors (local log, journals, the window) already hold those, so reusing one would show a
 * new message as an old one or overwrite it.
 */
const raiseAllocator = (file: string, floor: Allocator | undefined) => {
  if (!floor) return;
  const database = new Database(file, { readwrite: true, create: false });
  try {
    // Pi keeps next_id as TEXT (a decimal string), so the comparison is done here, not by SQLite's max() (which orders
    // any TEXT above any INTEGER and would keep the lower id).
    database.transaction(() => {
      const row = database
        .query<{ next_id: string | number; next_seq: number }, []>("SELECT next_id, next_seq FROM durable_metadata WHERE singleton = 1")
        .get();
      if (!row) return;
      const nextId = Math.max(Number(row.next_id), floor.nextId);
      const nextSeq = Math.max(Number(row.next_seq), floor.nextSeq);
      database.query("UPDATE durable_metadata SET next_id = ?1, next_seq = ?2 WHERE singleton = 1").run(String(nextId), nextSeq);
    })();
  } finally {
    database.close();
  }
};

/** Puts a saved copy in the store's place (cloned, so the saved copy stays as it is). */
const putInPlace = async (saved: Saved, file: string, floor?: Allocator): Promise<boolean> => {
  if ((await cloneFile(saved.file, `${file}.restoring`)) === "skipped") return false;
  if (saved.meta.wal && (await exists(`${saved.file}-wal`))) await cloneFile(`${saved.file}-wal`, `${file}.restoring-wal`);
  await rm(`${file}-shm`, { force: true });
  await rename(`${file}.restoring`, file);
  if (await exists(`${file}.restoring-wal`)) await rename(`${file}.restoring-wal`, `${file}-wal`);
  else await rm(`${file}-wal`, { force: true });
  raiseAllocator(file, floor);
  return true;
};

const readableHere = (formats: StoreFormats) => unreadableHere(formats).length === 0;

const newer = (left: StoreFormats, right: StoreFormats): boolean => {
  if ((left.schema ?? 0) > (right.schema ?? 0)) return true;
  return Object.entries(left.documents).some(([kind, version]) => version > (right.documents[kind] ?? 0));
};

/**
 * Restore side, before Pi opens the store: a store this build can't read is set aside and the newest snapshot it
 * reads put back; a store that a past restore replaced, when this build reads the newer one that was set aside, gets
 * that one back (the version that rolled back kept writing to the restored copy; that copy is set aside in turn).
 */
export async function restoreReadableStore(file: string): Promise<"restored" | "taken-back" | "none" | "unrestorable"> {
  if (file === ":memory:" || !(await exists(file))) return "none";
  const formats = readStoreFormats(file);
  if (!formats) return "none";
  const dir = snapshotDir(file);
  const liveMarker = path.join(dir, "live.json");
  const marker = await readMeta(liveMarker).catch(() => undefined) as (SnapshotMeta & { aside?: string }) | undefined;
  const unreadable = unreadableHere(formats);
  if (unreadable.length === 0) {
    if (!marker?.aside) return "none";
    const aside = (await listSaved(file)).find((saved) => saved.name === marker.aside);
    if (!aside || !readableHere(aside.meta.formats) || !newer(aside.meta.formats, formats)) return "none";
    checkpoint(file);
    const floor = readAllocator(file);
    const now = Date.now();
    const app = await currentApp();
    await saveCopy(file, `aside-${stampOf(now)}`, { kind: "aside", formats, app, at: now, why: `replaced by ${aside.name} (taken back)` }, true);
    if (!(await putInPlace(aside, file, floor))) {
      log(`${file}: could not take back ${aside.name}; the copy restored earlier stays`);
      return "none";
    }
    await rm(liveMarker, { force: true });
    log(`${file}: took back ${aside.name} (${describeFormats(aside.meta.formats)}); the copy used meanwhile is kept as aside-${stampOf(now)}`);
    return "taken-back";
  }
  const snapshot = (await listSaved(file)).find((saved) => saved.meta.kind === "snapshot" && readableHere(saved.meta.formats));
  if (!snapshot) {
    log(`${file}: stored formats ${unreadable.join(",")} are newer than this build reads and no snapshot it reads exists; leaving it`);
    return "unrestorable";
  }
  try {
    checkpoint(file);
  } catch {}
  const floor = readAllocator(file);
  const now = Date.now();
  const app = await currentApp();
  const asideName = `aside-${stampOf(now)}`;
  await saveCopy(file, asideName, { kind: "aside", formats, app, at: now, why: `newer than ${app?.slice(0, 12) ?? "this build"} reads (${unreadable.join(",")})` }, true);
  if (!(await putInPlace(snapshot, file, floor))) {
    await rename(path.join(dir, `${asideName}.sqlite`), file);
    if (await exists(path.join(dir, `${asideName}.sqlite-wal`))) await rename(path.join(dir, `${asideName}.sqlite-wal`), `${file}-wal`);
    log(`${file}: could not put snapshot ${snapshot.name} in place; left the store as it was`);
    return "unrestorable";
  }
  await writeFile(liveMarker, `${JSON.stringify({ kind: "snapshot", formats: snapshot.meta.formats, app, at: now, why: `restored from ${snapshot.name}`, wal: false, aside: asideName }, null, 2)}\n`);
  log(
    `${file}: restored snapshot ${snapshot.name} (${describeFormats(snapshot.meta.formats)}, taken by ${snapshot.meta.app?.slice(0, 12) ?? "?"}) over a store this build can't read (${unreadable.join(",")}); that store is kept as ${asideName}`,
  );
  return "restored";
}

/** The document versions this open will write for kinds whose newer versions older readers can take relabelled. */
export const documentCaps = (state: ProbationState): Map<string, number> => {
  const caps = new Map<string, number>();
  for (const [kind, compat] of Object.entries(PI_RELABEL_COMPAT)) {
    const allowed = allowedVersion(state, "documents", kind, compat.oldest);
    if (allowed && allowed.version < allowed.wanted) caps.set(kind, allowed.version);
  }
  return caps;
};

/** The task versions this open will write for kinds whose newer versions older readers can take relabelled. */
export const taskCaps = (state: ProbationState): Map<string, number> => {
  const caps = new Map<string, number>();
  for (const [kind, compat] of Object.entries(PI_TASK_RELABEL_COMPAT)) {
    const allowed = allowedVersion(state, "tasks", kind, compat.oldest);
    if (allowed && allowed.version < allowed.wanted) caps.set(kind, allowed.version);
  }
  return caps;
};

/** What one store open writes held back: document kinds (`documentCaps`) and task kinds (`taskCaps`). */
export type StoreCaps = { documents: Map<string, number>; tasks: Map<string, number> };

export const storeCaps = (state: ProbationState): StoreCaps => ({ documents: documentCaps(state), tasks: taskCaps(state) });

/**
 * Snapshot side: when opening the store will raise its format (Pi migrates an older schema; a document kind it
 * holds will be written at a newer version than any stored), clone it first, tagged with what it held.
 */
export async function snapshotBeforeRaise(file: string, caps: ReadonlyMap<string, number>): Promise<"taken" | "skipped" | "none"> {
  if (file === ":memory:" || !(await exists(file))) return "none";
  const formats = readStoreFormats(file);
  if (!formats || formats.schema === undefined) return "none";
  const raises: string[] = [];
  const schema = thisBuildStorageFormats.stores["pi.sqlite"]?.writes;
  if (schema !== undefined && formats.schema < schema) raises.push(`pi.sqlite@${formats.schema}>${schema}`);
  for (const [kind, stored] of Object.entries(formats.documents)) {
    const writes = caps.get(kind) ?? thisBuildStorageFormats.documents[kind]?.writes;
    if (writes !== undefined && stored < writes) raises.push(`${kind}@${stored}>${writes}`);
  }
  if (raises.length === 0) return "none";
  const saved = await listSaved(file);
  const same = saved.find(
    (entry) => entry.meta.kind === "snapshot" && JSON.stringify(entry.meta.formats) === JSON.stringify(formats) && Date.now() - entry.meta.at < 6 * 60 * 60_000,
  );
  if (same) return "none";
  checkpoint(file);
  const now = Date.now();
  const app = await currentApp();
  const name = stampOf(now);
  const target = await saveCopy(file, name, { kind: "snapshot", formats, app, at: now, why: `before ${raises.join(",")}` }, false);
  if (!target) {
    log(`${file}: no snapshot before ${raises.join(",")} (no copy-on-write here and the store is too big to copy)`);
    return "skipped";
  }
  await pruneSnapshots(file);
  log(`${file}: snapshot ${name} (${describeFormats(formats)}) before ${raises.join(",")}`);
  return "taken";
}

/** The SQLite files of a store's snapshots and set-aside copies (for an erase that must reach them too). */
export async function storeCopies(file: string): Promise<Array<{ file: string; at: number }>> {
  return (await listSaved(file)).map((saved) => ({ file: saved.file, at: saved.meta.at }));
}

type Known = { kind: string; version: number };

/**
 * Wraps a store so document writes of capped kinds are labelled with the capped version: a base (creation or
 * change) at most the cap, a delta always at the version its stored base carries (Pi requires that; it can differ
 * from Pi's own idea once a base was relabelled). Task records of capped task kinds are stored at most at their cap
 * (Pi migrates the older label up when it loads the task again). `caps` may only tighten while open.
 */
export function guardStorage(
  inner: Storage,
  caps: Map<string, number>,
  tasks: Map<string, number> = new Map(),
): Storage & { tighten(next: Map<string, number>): void } {
  if (caps.size === 0 && tasks.size === 0) return Object.assign(inner, { tighten() {} });
  const known = new Map<DocumentId, Known>();
  let relabelled = 0;
  const note = (id: DocumentId, entry: Known) => known.set(id, entry);
  const versionOf = async (id: DocumentId, context: Context): Promise<Known | undefined> => {
    const cached = known.get(id);
    if (cached) return cached;
    const stored = await inner.document(id, "current" as DocumentPoint, context);
    if (!stored) return undefined;
    const entry = { kind: plainKind(stored.record.kind), version: stored.version };
    note(id, entry);
    return entry;
  };
  const rewrite = async (writes: readonly StorageWrite[], context: Context): Promise<{ writes: StorageWrite[]; notes: [DocumentId, Known][] }> => {
    const out: StorageWrite[] = [];
    const notes: [DocumentId, Known][] = [];
    const pending = new Map<DocumentId, Known>();
    for (const write of writes) {
      if (write.type === "document.create") {
        const kind = plainKind(write.record.kind);
        const cap = caps.get(kind);
        const version = cap !== undefined && write.content.version > cap ? cap : write.content.version;
        if (version !== write.content.version) relabelled++;
        out.push(version === write.content.version ? write : { ...write, content: { ...write.content, version } });
        pending.set(write.record.id, { kind, version });
        notes.push([write.record.id, { kind, version }]);
      } else if (write.type === "document.copy") {
        const source = pending.get(write.source.id) ?? (await versionOf(write.source.id, context).catch(() => undefined));
        if (source) {
          pending.set(write.record.id, source);
          notes.push([write.record.id, source]);
        }
        out.push(write);
      } else if (write.type === "document.change") {
        const current = pending.get(write.id) ?? (await versionOf(write.id, context).catch(() => undefined));
        const cap = current ? caps.get(current.kind) : undefined;
        if (!current || (cap === undefined && current.version === write.content.version)) {
          if (current) {
            const next = { kind: current.kind, version: write.content.version };
            pending.set(write.id, next);
            notes.push([write.id, next]);
          }
          out.push(write);
          continue;
        }
        let version = write.content.version;
        if (write.content.kind === "delta") {
          if (version !== current.version && PI_RELABEL_COMPAT[current.kind] && current.version >= PI_RELABEL_COMPAT[current.kind]!.oldest) version = current.version;
        } else if (cap !== undefined && version > cap) {
          version = cap;
        }
        if (version !== write.content.version) relabelled++;
        out.push(version === write.content.version ? write : { ...write, content: { ...write.content, version } });
        const next = { kind: current.kind, version };
        pending.set(write.id, next);
        notes.push([write.id, next]);
      } else if (write.type === "task") {
        const cap = tasks.get(plainKind(write.value.kind));
        if (cap !== undefined && write.value.version > cap) {
          relabelled++;
          out.push({ ...write, value: { ...write.value, version: cap } });
        } else {
          out.push(write);
        }
      } else {
        out.push(write);
      }
    }
    return { writes: out, notes };
  };
  let reported = false;
  return new Proxy(inner, {
    get(target, property, receiver) {
      if (property === "tighten") {
        return (next: Map<string, number>) => {
          for (const [kind, cap] of next) if (cap < (caps.get(kind) ?? Number.POSITIVE_INFINITY)) caps.set(kind, cap);
        };
      }
      if (property === "document") {
        return async (id: DocumentId, at: DocumentPoint, context: Context): Promise<StoredDocument | undefined> => {
          const stored = await target.document(id, at, context);
          if (stored && at === ("current" as DocumentPoint)) note(id, { kind: plainKind(stored.record.kind), version: stored.version });
          return stored;
        };
      }
      if (property === "commit") {
        return async (
          batches: readonly (readonly StorageWrite[])[],
          receive: (index: number, seq: number) => void,
          context: Context,
        ): Promise<CommitResult> => {
          const rewritten: StorageWrite[][] = [];
          const notes: [DocumentId, Known][][] = [];
          for (const batch of batches) {
            const result = await rewrite(batch, context);
            rewritten.push(result.writes);
            notes.push(result.notes);
          }
          const result = await target.commit(rewritten, receive, context);
          const stored = result.kind === "stored" ? rewritten.length : result.stored;
          for (let index = 0; index < stored; index++) for (const [id, entry] of notes[index]!) note(id, entry);
          if (relabelled > 0 && !reported) {
            reported = true;
            log(`writing ${[...caps, ...tasks].map(([kind, cap]) => `${kind}@${cap}`).join(",")} while the rollback target can't read newer`);
          }
          return result;
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
    set(target, property, value) {
      return Reflect.set(target, property, value);
    },
  }) as Storage & { tighten(next: Map<string, number>): void };
}

/**
 * Step back on close: when another version was chosen while this store was open (an Undo, an older draft, a take-back, an
 * older release) and it can't read what this build stored, the store is stepped back to what it reads as it closes
 * (storage-formats/step-back.ts; the move already stepped it back, this covers writes made since).
 */
export function stepBackOnClose<S extends Storage>(storage: S, file: string, running: string | null): S {
  if (file === ":memory:" || !running) return storage;
  return new Proxy(storage, {
    get(target, property, receiver) {
      if (property !== "close") return Reflect.get(target, property, receiver);
      const close = Reflect.get(target, property, receiver) as (...args: unknown[]) => Promise<void>;
      return async (...args: unknown[]) => {
        await close.apply(target, args);
        await stepBackForNext(file, running).catch((error) => log(`${file}: step back on close failed: ${String(error)}`));
      };
    },
  }) as S;
}

let startedOn: Promise<string | null> | undefined;
/** The commit this process runs: a release's own, or the checkout's when it opened its first store. HEAD may have moved on since (an Undo). */
export const runningCommit = (): Promise<string | null> => (startedOn ??= runningVersion().catch(() => null));

/** Whether the version that opens the stores next reads packed entries; it isn't always the one running. Not known = no. */
export async function checkedOutReadsEntryImages(): Promise<boolean> {
  const [running, next] = [await runningCommit(), await nextVersion()];
  if (!next || (next.commit && next.commit === running)) return true;
  const reader = await next.reader();
  return reader !== null && readsEntryImages(reader);
}

async function stepBackForNext(file: string, running: string) {
  const next = await nextVersion();
  if (!next || next.commit === running) return;
  const reader = await next.reader();
  // Writing every image back into its entry takes long in a large store: never on a guess.
  if (!next.commit || !reader) {
    log(`${file}: left as it is on close: ${next.commit ? `what ${next.commit.slice(0, 12)} reads` : "the version that opens it next"} can't be told`);
    return;
  }
  const plan = planStoreStepBack(file, reader);
  if (hasStoreSteps(plan)) {
    const revisions = await applyStoreStepBack(plan);
    const steps = [...[...plan.relabel, ...plan.relabelTasks].map((step) => `${step.kind}@${step.from}→${step.to}`), ...(plan.unpackImages ? ["images back into entries"] : [])].join(",");
    log(`${file}: stepped back ${steps} (${revisions} revisions and task records) on close for ${next.commit.slice(0, 12)}, chosen since it opened`);
  }
  if (plan.refused.length > 0) log(`${file}: ${next.commit.slice(0, 12)} can't read ${plan.refused.join(",")} and it can't be stepped back`);
}

let reportedState: string | undefined;

/** Reads probation once per open; logs it when it changes. */
export async function probationForOpen(): Promise<ProbationState> {
  const state = await readProbation();
  const line = describeProbation(state);
  if (line !== reportedState) {
    reportedState = line;
    log(`probation: ${line}${heldFormats(state).length ? "" : state.targets.length ? " (not on probation)" : ""}`);
  }
  return state;
}