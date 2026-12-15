// The phone's cloud conversation cache: what desktop-ui's `cloudConversationCacheClient` reads
// through `window.electronAPI.cloudConversationCache` on a computer (Electron's SQLite store,
// desktop/electron/services/cloud-conversation-cache-store.ts), here in the app's Documents. The
// chat store hydrates from it as the app opens, so the last session's messages show at once and
// the socket syncs what is new on top (packages/mobile's cloud-conversation-cache), instead of the
// chat loading from scratch on every launch.
//
// Same contract as the desktop store: an account scope and owner generation must be active for
// reads and writes; `replace` is versioned (`expected` must match, revisions count up) and may keep
// a retained range of what it already holds; at most eight conversations, least recent dropped.
// Each conversation is held in memory once read and written to its own file shortly after it
// changes. The disk budget limits local history, never the server floor.
//
// A busy chat changes every few seconds, all day, so a write must cost what is new and nothing
// more: each record's JSON is made once and kept (records never change once stored), the file is
// those strings joined, and the bytes reach the disk off the JS thread (`writeFileLater`).
// Serialising the whole window on every arrival held this thread for tens of milliseconds a time.

import { lastConversationIndex } from "../../desktop-rune/ui/features/cloud/history-context";
import type { JournalRecord } from "@stella/contracts/conversation-protocol";
import {
  MAX_CLOUD_CONVERSATION_CACHE_CONVERSATIONS,
  type CloudConversationCacheAuthority,
  type CloudConversationCacheLifecycleAuthority,
  type CloudConversationCachePurgeResult,
  type CloudConversationCacheReplaceInput,
  type CloudConversationCacheReplaceResult,
  type CloudConversationCacheSnapshot,
  type CloudConversationCacheVersion,
} from "@stella/contracts/cloud-conversation-cache";

const DISK_MAX_BYTES = 4 * 1024 * 1024;
/** A change is on disk within this long of the first unwritten one; backgrounding writes at once. */
const WRITE_DELAY_MS = 3_000;

type Entry = CloudConversationCacheAuthority &
  CloudConversationCacheVersion & {
    title: string;
    cachedAtMs: number;
    records: { seq: number }[];
    file: string;
    serverFloor?: true;
  };

type IndexRow = CloudConversationCacheAuthority & { cachedAtMs: number; file: string };

const dir = () => `${__native.env.documents}/conversation-cache`;
const INDEX = () => `${dir()}/index.json`;
// Files are named within the folder: the app's container path changes with each install.
const nameOf = (file: string) => file.slice(file.lastIndexOf("/") + 1);
const pathOf = (file: string) => `${dir()}/${nameOf(file)}`;

let active: CloudConversationCacheLifecycleAuthority | { accountScope: string; ownerGeneration: null } | null = null;
let index: IndexRow[] | null = null;
const loaded = new Map<string, Entry | null>();
const dirty = new Set<string>();
let writeTimer: ReturnType<typeof setTimeout> | null = null;

const keyOf = (a: CloudConversationCacheAuthority) => `${a.accountScope}\u0000${a.ownerGeneration}\u0000${a.conversationId}`;

function readJson<T>(path: string): T | null {
  const text = __native.readText(path);
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function rows(): IndexRow[] {
  if (!index) {
    const stored = readJson<IndexRow[]>(INDEX());
    index = Array.isArray(stored) ? stored.filter((r) => r && typeof r.file === "string" && typeof r.conversationId === "string") : [];
  }
  return index;
}

function saveIndex() {
  __native.writeFile(INDEX(), JSON.stringify(rows()));
}

function fileFor(a: CloudConversationCacheAuthority): string {
  const digest = __native.digest("SHA-256", new TextEncoder().encode(keyOf(a)));
  let hex = "";
  for (let i = 0; i < 12; i++) hex += digest[i]!.toString(16).padStart(2, "0");
  return `${hex}.json`;
}

function load(a: CloudConversationCacheAuthority): Entry | null {
  const key = keyOf(a);
  if (loaded.has(key)) return loaded.get(key) ?? null;
  const row = rows().find((r) => keyOf(r) === key);
  const stored = row ? readJson<Entry>(pathOf(row.file)) : null;
  const entry =
    stored &&
    stored.conversationId === a.conversationId &&
    stored.accountScope === a.accountScope &&
    stored.ownerGeneration === a.ownerGeneration &&
    Array.isArray(stored.records)
      ? { ...stored, file: row!.file }
      : null;
  loaded.set(key, entry);
  return entry;
}

const removed = (path: string) => __native.removeFile(path) || __native.fileSize(path) < 0;

/** A cached file left on disk under no account, so the next purge tries it again. */
const orphan = (file: string): IndexRow => ({ accountScope: "", ownerGeneration: "", conversationId: nameOf(file), cachedAtMs: 0, file: nameOf(file) });
const isOrphan = (r: IndexRow) => r.accountScope === "" && r.ownerGeneration === "";

/** Forgets a conversation; its row stays (as an orphan) until its file is really gone from disk. */
function drop(key: string) {
  const row = rows().find((r) => keyOf(r) === key);
  index = rows().filter((r) => keyOf(r) !== key);
  if (row && !removed(pathOf(row.file))) index.push(orphan(row.file));
  loaded.set(key, null);
  dirty.delete(key);
}

function dropWhere(keep: (r: IndexRow) => boolean): number {
  const gone = rows().filter((r) => !keep(r));
  for (const r of gone) drop(keyOf(r));
  for (const [key, entry] of loaded) if (entry && !keep(entry)) drop(key);
  if (gone.length) saveIndex();
  return gone.filter((r) => !isOrphan(r)).length;
}

/**
 * Each record's JSON while it is in what goes to disk, made once: records are immutable, so the text
 * never goes stale. A record older than the disk window has its text dropped; it never goes back in.
 */
const jsonOf = new WeakMap<object, string>();
function recordJson(record: { seq: number }): string {
  let text = jsonOf.get(record);
  if (text === undefined) {
    text = JSON.stringify(record);
    jsonOf.set(record, text);
  }
  return text;
}

/** Keep a contiguous checkpoint within the byte budget and the shared record cap. */
function onDisk(e: Entry, end = e.records.length): string {
  let bytes = 0;
  let from = end;
  const texts: string[] = [];
  while (from > 0) {
    const text = recordJson(e.records[from - 1]!);
    if (bytes + text.length > DISK_MAX_BYTES) break;
    bytes += text.length;
    texts.push(text);
    from -= 1;
  }
  if (from > 0 && end === e.records.length) {
    const last = lastConversationIndex(e.records as JournalRecord[]);
    if (last >= 0 && last < from && last + 1 < end) return onDisk(e, last + 1);
  }
  texts.reverse();
  for (let older = from - 1; older >= 0 && jsonOf.delete(e.records[older]!); older -= 1);
  const { records: _records, ...head } = e;
  const headSeq = e.records[end - 1]?.seq ?? e.headSeq;
  // `records` last, as a plain join: the head is a few short fields.
  return `${JSON.stringify({ ...head, headSeq }).slice(0, -1)},"records":[${texts.join(",")}]}`;
}

/** The pending write, cancelled and forgotten as one step: a timer is either armed or null, never cancelled and still held. */
function cancelWrite() {
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = null;
}

function flush(now = false) {
  cancelWrite();
  // Off this thread unless the app is going away, when the bytes must be down before it sleeps.
  // Both go through the same native queue, so a later write never lands before an earlier one.
  const write = (path: string, text: string) => (!now && __native.writeFileLater ? __native.writeFileLater(path, text) : __native.writeFile(path, text));
  for (const key of dirty) {
    const e = loaded.get(key);
    if (e) write(pathOf(e.file), onDisk(e));
  }
  dirty.clear();
  write(INDEX(), JSON.stringify(rows()));
}

function scheduleWrite(key: string) {
  dirty.add(key);
  if (!writeTimer) writeTimer = setTimeout(flush, WRITE_DELAY_MS);
}

const isActive = (a: CloudConversationCacheLifecycleAuthority) => active?.accountScope === a.accountScope && active.ownerGeneration === a.ownerGeneration;

const versionOf = (e: Entry | null): CloudConversationCacheVersion | null => (e ? { epoch: e.epoch, headSeq: e.headSeq, floorSeq: e.floorSeq, revision: e.revision } : null);

const sameVersion = (a: CloudConversationCacheVersion | null, b: CloudConversationCacheVersion | null) =>
  a === b || (!!a && !!b && a.epoch === b.epoch && a.headSeq === b.headSeq && a.floorSeq === b.floorSeq && a.revision === b.revision);

function pruneLeastRecent() {
  const byRecency = [...rows()].sort((x, y) => y.cachedAtMs - x.cachedAtMs);
  for (const r of byRecency.slice(MAX_CLOUD_CONVERSATION_CACHE_CONVERSATIONS)) drop(keyOf(r));
}

/**
 * Leaving the account (sign-out, a server switch): every cached chat goes from memory and disk,
 * and nothing waiting is written back. Each file goes by name (Android removes only an empty
 * folder): what the index on disk and in memory names and anything else in the cache's own
 * folder, then the index and the folder. A file that stays is kept in the index under no account,
 * so the next launch or account's purge removes it. The removals run on the same native queue as
 * `writeFileLater`, so no write queued before lands after them.
 */
export function forgetConversationCache() {
  cancelWrite();
  dirty.clear();
  const files = new Set<string>();
  const stored = readJson<IndexRow[]>(INDEX());
  for (const r of [...(Array.isArray(stored) ? stored : []), ...(index ?? [])]) if (r && typeof r.file === "string") files.add(nameOf(r.file));
  for (const e of loaded.values()) if (e) files.add(nameOf(e.file));
  for (const name of __native.listFiles?.(dir()) ?? []) if (name !== nameOf(INDEX())) files.add(name);
  loaded.clear();
  active = null;
  index = [...files].filter((file) => !removed(pathOf(file))).map(orphan);
  if (index.length) {
    saveIndex();
    return;
  }
  if (removed(INDEX())) __native.removeFile(dir());
}

export function phoneConversationCache() {
  // Files an earlier sign-out or purge couldn't remove: tried again at each launch.
  if (rows().some(isOrphan)) dropWhere((r) => !isOrphan(r));
  return {
    async retainAccount(accountScope: string): Promise<CloudConversationCachePurgeResult> {
      const purgedConversations = dropWhere((r) => r.accountScope === accountScope);
      active = { accountScope, ownerGeneration: null };
      return { purgedConversations };
    },
    async activateAuthority(authority: CloudConversationCacheLifecycleAuthority): Promise<CloudConversationCachePurgeResult> {
      const purgedConversations = dropWhere((r) => r.accountScope === authority.accountScope && r.ownerGeneration === authority.ownerGeneration);
      active = { accountScope: authority.accountScope, ownerGeneration: authority.ownerGeneration };
      return { purgedConversations };
    },
    async read(authority: CloudConversationCacheAuthority): Promise<CloudConversationCacheSnapshot | null> {
      if (!isActive(authority)) return null;
      const e = load(authority);
      if (!e) return null;
      const { file: _file, ...snapshot } = e;
      return { ...snapshot, records: [...e.records] };
    },
    async replace(input: CloudConversationCacheReplaceInput): Promise<CloudConversationCacheReplaceResult> {
      if (!isActive(input)) return { status: "inactive", current: null };
      const key = keyOf(input);
      const current = load(input);
      const version = versionOf(current);
      if (!sameVersion(version, input.expected)) return { status: "conflict", current: version };
      // Older files raised the server floor to the disk cut. Let the first
      // verified replacement repair it; otherwise every later write conflicts.
      const localCut = current && !current.serverFloor && current.floorSeq === current.records[0]?.seq;
      if (version && version.epoch === input.epoch && (input.headSeq < version.headSeq || (!localCut && input.floorSeq < version.floorSeq))) {
        return { status: "conflict", current: version };
      }
      let kept: { seq: number }[] = [];
      if (input.retainedRange) {
        const { fromSeq, toSeq } = input.retainedRange;
        if (current && current.epoch === input.epoch && current.records.length > 0) {
          const cur = current.records;
          const first = cur[0]!.seq;
          const last = cur[cur.length - 1]!.seq;
          if (fromSeq <= first && toSeq >= last) {
            kept = cur;
          } else {
            let lo = 0, hi = cur.length;
            while (lo < hi) {
              const mid = (lo + hi) >>> 1;
              if (cur[mid]!.seq < fromSeq) lo = mid + 1;
              else hi = mid;
            }
            let end = lo;
            hi = cur.length;
            while (end < hi) {
              const mid = (end + hi) >>> 1;
              if (cur[mid]!.seq <= toSeq) end = mid + 1;
              else hi = mid;
            }
            kept = cur.slice(lo, end);
          }
        }
        if (kept.length !== toSeq - fromSeq + 1) {
          drop(key);
          saveIndex();
          return { status: "conflict", current: null };
        }
      }
      const incoming = input.records as { seq: number }[];
      let incomingSorted = true;
      for (let i = 1; i < incoming.length; i += 1) {
        if (incoming[i]!.seq < incoming[i - 1]!.seq) { incomingSorted = false; break; }
      }
      let records: { seq: number }[];
      if (incomingSorted && kept.length > 0 && incoming.length > 0 && incoming[0]!.seq > kept[kept.length - 1]!.seq) {
        records = kept.concat(incoming);
      } else if (incomingSorted && kept.length > 0 && incoming.length > 0 && incoming[incoming.length - 1]!.seq < kept[0]!.seq) {
        records = incoming.concat(kept);
      } else if (incomingSorted && kept.length === 0) {
        records = [...incoming];
      } else if (incoming.length === 0) {
        records = [...kept];
      } else {
        records = [...kept, ...incoming].sort((a, b) => a.seq - b.seq);
      }
      const revision = (version?.revision ?? 0) + 1;
      const cachedAtMs = Date.now();
      const entry: Entry = {
        accountScope: input.accountScope,
        ownerGeneration: input.ownerGeneration,
        conversationId: input.conversationId,
        epoch: input.epoch,
        headSeq: input.headSeq,
        floorSeq: input.floorSeq,
        serverFloor: true,
        revision,
        title: input.title,
        cachedAtMs,
        records,
        file: current?.file ?? fileFor(input),
      };
      loaded.set(key, entry);
      index = [...rows().filter((r) => keyOf(r) !== key), { accountScope: entry.accountScope, ownerGeneration: entry.ownerGeneration, conversationId: entry.conversationId, cachedAtMs, file: entry.file }];
      pruneLeastRecent();
      scheduleWrite(key);
      return { status: "applied", version: { epoch: input.epoch, headSeq: input.headSeq, floorSeq: input.floorSeq, revision } };
    },
    async purgeConversation(authority: CloudConversationCacheAuthority): Promise<CloudConversationCachePurgeResult> {
      if (!isActive(authority)) return { purgedConversations: 0 };
      const present = rows().some((r) => keyOf(r) === keyOf(authority)) || !!loaded.get(keyOf(authority));
      drop(keyOf(authority));
      saveIndex();
      return { purgedConversations: present ? 1 : 0 };
    },
    /** Writes what is waiting now (the app is going to the background). */
    flush() {
      // With nothing waiting, the timer still goes: the next change arms a fresh one.
      cancelWrite();
      if (dirty.size) flush(true);
    },
  };
}
