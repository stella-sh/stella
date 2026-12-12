import {
  Button,
  Checkbox,
  Column,
  Divider,
  Icon,
  Image,
  List,
  Modal,
  Progress,
  Row,
  Select,
  Spacer,
  Text,
  memo,
  stella,
  useEffect,
  useMemo,
  useRef,
  useState,
  useStorage,
  useViewport,
  type Folder,
} from "@stella/view";

// ───────────────────────── facts ─────────────────────────

/** Files an App can read itself; bigger ones need the helper. */
const VIEW_READ_MAX = 16 * 1024 * 1024;
const EDGE = 64 * 1024;
const SKIP_DIRS = new Set(["$recycle.bin", "system volume information", "recycler", "$windows.~bt", "$windows.~ws"]);
const SKIP_FILES = new Set(["desktop.ini", "thumbs.db", ".ds_store", "icon\r"]);
/**
 * Folders other programs keep their own files in: installed apps and games, their data and caches, browser profiles,
 * libraries an app manages, code packages. Copies there are the app's to keep (removing one breaks the app), so they're
 * left out unless the person asks, and never ticked for removal even then.
 */
const APP_DIRS = new Set([
  "appdata", "program files", "program files (x86)", "programdata", "windowsapps",
  "steamapps", "epic games", "node_modules", "site-packages", "dist-packages", "__pycache__", "venv", ".venv", "bower_components",
]);
const APP_SUFFIX = /\.(app|photoslibrary|musiclibrary|tvlibrary|aplibrary|lrlibrary|lrdata|imovielibrary|fcpbundle|logicx|band|bundle|framework|plugin|kext|pkg|xcodeproj|xcworkspace)$/i;
/** ~/Library on a Mac and ~/snap on Linux: whole homes of app data. */
const HOME_APP_DIR = /^(\/Users\/[^/]+\/Library|\/home\/[^/]+\/snap|[a-z]:\\windows)$/i;
const BATCH = 200;
const PAGE = 40;
const ROW_COPIES = 10;
const THUMB_TYPES = /^image\/(jpeg|png|gif|webp|bmp|heic|heif|avif|tiff)$/;

/** `app`: it sits in another program's folder (APP_DIRS). */
type Entry = { key: string; root: number; rel: string; name: string; size: number; modified: number; app: boolean };
type Group = { id: string; size: number; files: Entry[] };
type Rule = "oldest" | "newest" | "shortest" | "folder";
type Phase = "pick" | "scan" | "results" | "trash" | "done";
type Progress = { stage: "list" | "compare"; files: number; dirs: number; done: number; total: number; label?: string };
type Failure = { path: string; why: string };

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let sliceAt = Date.now();
/** Lets the screen draw between bits of work (an App may compute only briefly at a time). */
async function breathe() {
  if (Date.now() - sliceAt > 12) {
    await tick();
    sliceAt = Date.now();
  }
}
const CANCEL = "cancelled";

/** A merge sort that lets the screen draw between passes, for lists too long to sort at once. */
async function sortAsync<T>(list: T[], cmp: (a: T, b: T) => number): Promise<T[]> {
  if (list.length < 2000) return list.sort(cmp);
  let a = list.slice();
  let b = new Array<T>(a.length);
  for (let i = 0; i < a.length; i += 32) {
    const run = a.slice(i, i + 32).sort(cmp);
    for (let j = 0; j < run.length; j++) a[i + j] = run[j]!;
    await breathe();
  }
  for (let width = 32; width < a.length; width *= 2) {
    for (let lo = 0; lo < a.length; lo += width * 2) {
      const mid = Math.min(lo + width, a.length);
      const hi = Math.min(lo + width * 2, a.length);
      let i = lo, j = mid, k = lo;
      while (i < mid && j < hi) {
        b[k++] = cmp(a[i]!, a[j]!) <= 0 ? a[i++]! : a[j++]!;
        if ((k & 63) === 0) await breathe();
      }
      while (i < mid) b[k++] = a[i++]!;
      while (j < hi) b[k++] = a[j++]!;
      await breathe();
    }
    const t = a;
    a = b;
    b = t;
  }
  return a;
}

function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
const count = (n: number) => n.toLocaleString();
const plural = (n: number, one: string, many: string) => `${count(n)} ${n === 1 ? one : many}`;
const isWindowsPath = (p?: string) => !!p && (/^[a-z]:\\/i.test(p) || p.startsWith("\\\\"));
const sepOf = (p?: string) => (isWindowsPath(p) ? "\\" : "/");
const fullPath = (folder: Folder | undefined, rel: string) => {
  if (!folder?.path) return rel;
  const sep = sepOf(folder.path);
  const base = folder.path.endsWith(sep) ? folder.path.slice(0, -1) : folder.path;
  return base + sep + rel.split("/").join(sep);
};
/** For comparing paths: Windows and macOS names ignore letter case. */
const norm = (p: string) => (isWindowsPath(p) ? p.toLowerCase().replace(/\//g, "\\") : p).replace(/[\\/]+$/, "");
const inside = (child: string, parent: string) => {
  const c = norm(child);
  const p = norm(parent);
  const sep = sepOf(child);
  return c === p || c.startsWith(p + sep);
};
const dirOf = (rel: string) => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");
const dateText = (ms: number) => (ms ? new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "");

// ───────────────────────── hashing in the App (no helper) ─────────────────────────

/** MurmurHash3 x86 128-bit over `bytes[from, to)`, in slices so the screen keeps drawing. */
async function murmur128(bytes: Uint8Array, from: number, to: number, alive: () => boolean): Promise<string> {
  const len = to - from;
  let h1 = 0x9747b28c | 0, h2 = h1, h3 = h1, h4 = h1;
  const c1 = 0x239b961b, c2 = 0xab0e9789, c3 = 0x38b34ae5, c4 = 0xa1e38b93;
  const blocks = len >>> 4;
  const start = bytes.byteOffset + from;
  const w = start % 4 === 0 ? new Int32Array(bytes.buffer, start, blocks * 4) : null;
  let i = 0;
  while (i < blocks) {
    const end = Math.min(blocks, i + 8192);
    for (; i < end; i++) {
      let k1: number, k2: number, k3: number, k4: number;
      if (w) {
        const j = i << 2;
        k1 = w[j]!;
        k2 = w[j + 1]!;
        k3 = w[j + 2]!;
        k4 = w[j + 3]!;
      } else {
        const b = from + (i << 4);
        k1 = bytes[b]! | (bytes[b + 1]! << 8) | (bytes[b + 2]! << 16) | (bytes[b + 3]! << 24);
        k2 = bytes[b + 4]! | (bytes[b + 5]! << 8) | (bytes[b + 6]! << 16) | (bytes[b + 7]! << 24);
        k3 = bytes[b + 8]! | (bytes[b + 9]! << 8) | (bytes[b + 10]! << 16) | (bytes[b + 11]! << 24);
        k4 = bytes[b + 12]! | (bytes[b + 13]! << 8) | (bytes[b + 14]! << 16) | (bytes[b + 15]! << 24);
      }
      k1 = Math.imul(k1, c1); k1 = (k1 << 15) | (k1 >>> 17); k1 = Math.imul(k1, c2); h1 ^= k1;
      h1 = (h1 << 19) | (h1 >>> 13); h1 = (h1 + h2) | 0; h1 = (Math.imul(h1, 5) + 0x561ccd1b) | 0;
      k2 = Math.imul(k2, c2); k2 = (k2 << 16) | (k2 >>> 16); k2 = Math.imul(k2, c3); h2 ^= k2;
      h2 = (h2 << 17) | (h2 >>> 15); h2 = (h2 + h3) | 0; h2 = (Math.imul(h2, 5) + 0x0bcaa747) | 0;
      k3 = Math.imul(k3, c3); k3 = (k3 << 17) | (k3 >>> 15); k3 = Math.imul(k3, c4); h3 ^= k3;
      h3 = (h3 << 15) | (h3 >>> 17); h3 = (h3 + h4) | 0; h3 = (Math.imul(h3, 5) + 0x96cd1c35) | 0;
      k4 = Math.imul(k4, c4); k4 = (k4 << 18) | (k4 >>> 14); k4 = Math.imul(k4, c1); h4 ^= k4;
      h4 = (h4 << 13) | (h4 >>> 19); h4 = (h4 + h1) | 0; h4 = (Math.imul(h4, 5) + 0x32ac3b17) | 0;
    }
    if (i < blocks) {
      await tick();
      if (!alive()) throw new Error(CANCEL);
    }
  }
  let k1 = 0, k2 = 0, k3 = 0, k4 = 0;
  const t = from + (blocks << 4);
  const rest = len & 15;
  const at = (n: number) => bytes[t + n]!;
  if (rest > 12) {
    for (let n = Math.min(rest, 16) - 1; n >= 12; n--) k4 ^= at(n) << ((n - 12) * 8);
    k4 = Math.imul(k4, c4); k4 = (k4 << 18) | (k4 >>> 14); k4 = Math.imul(k4, c1); h4 ^= k4;
  }
  if (rest > 8) {
    for (let n = Math.min(rest, 12) - 1; n >= 8; n--) k3 ^= at(n) << ((n - 8) * 8);
    k3 = Math.imul(k3, c3); k3 = (k3 << 17) | (k3 >>> 15); k3 = Math.imul(k3, c4); h3 ^= k3;
  }
  if (rest > 4) {
    for (let n = Math.min(rest, 8) - 1; n >= 4; n--) k2 ^= at(n) << ((n - 4) * 8);
    k2 = Math.imul(k2, c2); k2 = (k2 << 16) | (k2 >>> 16); k2 = Math.imul(k2, c3); h2 ^= k2;
  }
  if (rest > 0) {
    for (let n = Math.min(rest, 4) - 1; n >= 0; n--) k1 ^= at(n) << (n * 8);
    k1 = Math.imul(k1, c1); k1 = (k1 << 15) | (k1 >>> 17); k1 = Math.imul(k1, c2); h1 ^= k1;
  }
  h1 ^= len; h2 ^= len; h3 ^= len; h4 ^= len;
  h1 = (h1 + h2) | 0; h1 = (h1 + h3) | 0; h1 = (h1 + h4) | 0;
  h2 = (h2 + h1) | 0; h3 = (h3 + h1) | 0; h4 = (h4 + h1) | 0;
  const fmix = (h: number) => {
    h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
    return h;
  };
  h1 = fmix(h1); h2 = fmix(h2); h3 = fmix(h3); h4 = fmix(h4);
  h1 = (h1 + h2) | 0; h1 = (h1 + h3) | 0; h1 = (h1 + h4) | 0;
  h2 = (h2 + h1) | 0; h3 = (h3 + h1) | 0; h4 = (h4 + h1) | 0;
  return [h1, h2, h3, h4].map((x) => (x >>> 0).toString(16).padStart(8, "0")).join("");
}

// ───────────────────────── the helper (any size, native) ─────────────────────────

type HashJob = { entry: Entry; mode: "partial" | "full" };
type Hasher = (jobs: HashJob[]) => Promise<Array<{ hash?: string; error?: string }>>;

async function connectHelper(): Promise<Hasher | null> {
  try {
    const url = await Promise.race([stella.helper(), sleep(15000).then(() => null)]);
    if (!url) return null;
    const ok = await stella.fetch(url + "/ok");
    if (!ok.ok) return null;
    return async (jobs) => {
      const res = await stella.fetch(url + "/hash", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ files: jobs.map((j) => ({ path: j.entry.key.slice(j.entry.key.indexOf("|") + 1), mode: j.mode })) }),
      });
      if (!res.ok) throw new Error(`The helper answered ${res.status}`);
      return ((await res.json()) as { results: Array<{ hash?: string; error?: string }> }).results;
    };
  } catch {
    return null;
  }
}

// ───────────────────────── the scan ─────────────────────────

type ScanResult = { groups: Group[]; unverified: Group[]; scanned: number; skippedDirs: number; appDirs: number; failures: Failure[]; usedHelper: boolean; wasted: number; extra: number; dirs: string[] };
type Selection = { keys: Record<string, boolean>; files: number; size: number };

/** Whether a folder is another program's (by its name, or the place it is), from its full path on this computer. */
function isAppDir(name: string, full: string): boolean {
  const n = name.toLowerCase();
  return APP_DIRS.has(n) || APP_SUFFIX.test(n) || HOME_APP_DIR.test(full.replace(/[\\/]+$/, ""));
}
/** A picked folder that is, or is inside, another program's folder. */
function appRoot(folder: Folder): boolean {
  const path = folder.path ?? "";
  const parts = path.split(/[\\/]+/).filter(Boolean);
  let at = path.startsWith("/") ? "" : (parts.shift() ?? "");
  for (const part of parts) {
    at = `${at}${sepOf(path)}${part}`;
    if (isAppDir(part, at)) return true;
  }
  return false;
}
/** A folder holding both programs and their libraries (.exe and .dll) is an installed app or game. */
const looksInstalled = (items: { name: string; kind: string }[]) => {
  let exe = false;
  let dll = false;
  for (const e of items) {
    if (e.kind !== "file") continue;
    const n = e.name.toLowerCase();
    if (n.endsWith(".exe")) exe = true;
    else if (n.endsWith(".dll")) dll = true;
    if (exe && dll) return true;
  }
  return false;
};

async function listAll(folders: Folder[], includeApps: boolean, alive: () => boolean, onProgress: (files: number, dirs: number) => void): Promise<{ entries: Entry[]; skippedDirs: number; appDirs: number }> {
  const entries: Entry[] = [];
  let dirs = 0;
  let skippedDirs = 0;
  let appDirs = 0;
  for (let r = 0; r < folders.length; r++) {
    const folder = folders[r]!;
    const rootIsApp = appRoot(folder);
    if (rootIsApp && !includeApps) {
      appDirs++;
      continue;
    }
    const queue: { rel: string; app: boolean }[] = [{ rel: "", app: rootIsApp }];
    let active = 0;
    const worker = async () => {
      for (;;) {
        if (!alive()) throw new Error(CANCEL);
        const next = queue.shift();
        if (next === undefined) {
          if (active === 0) return;
          await sleep(5);
          continue;
        }
        active++;
        try {
          const items = await folder.list(next.rel, { max: 50000 });
          dirs++;
          // An installed app or game: its copies are its own.
          let app = next.app;
          if (!app && next.rel && looksInstalled(items)) {
            if (!includeApps) {
              appDirs++;
              continue;
            }
            app = true;
          }
          for (let i = 0; i < items.length; i++) {
            const e = items[i]!;
            // A link is another name for something already here: never a copy of it.
            if (e.link) continue;
            if (e.kind === "folder") {
              const lower = e.name.toLowerCase();
              if (SKIP_DIRS.has(lower)) continue;
              const inApp = app || isAppDir(e.name, fullPath(folder, e.path));
              if (inApp && !app && !includeApps) appDirs++;
              else queue.push({ rel: e.path, app: inApp });
            } else if (e.size > 0 && !SKIP_FILES.has(e.name.toLowerCase()) && !e.name.startsWith("~$")) {
              entries.push({ key: `${r}|${fullPath(folder, e.path)}`, root: r, rel: e.path, name: e.name, size: e.size, modified: e.modified, app });
            }
            if ((i & 63) === 63) await breathe();
          }
        } catch (error) {
          if ((error as Error)?.message === CANCEL) throw error;
          skippedDirs++;
        } finally {
          active--;
        }
        onProgress(entries.length, dirs);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  }
  return { entries, skippedDirs, appDirs };
}

async function scan(folders: Folder[], includeApps: boolean, alive: () => boolean, report: (p: Progress) => void): Promise<ScanResult> {
  sliceAt = Date.now();
  let lastReport = 0;
  const { entries, skippedDirs, appDirs } = await listAll(folders, includeApps, alive, (files, dirs) => {
    const now = Date.now();
    if (now - lastReport > 120) {
      lastReport = now;
      report({ stage: "list", files, dirs, done: 0, total: 0 });
    }
  });

  // Same size first: only files that share a size can be copies.
  const bySize = new Map<number, Entry[]>();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const list = bySize.get(e.size);
    if (list) list.push(e);
    else bySize.set(e.size, [e]);
    if ((i & 63) === 63) await breathe();
  }
  const candidates: Entry[][] = [];
  let si = 0;
  for (const list of bySize.values()) {
    if (list.length > 1) candidates.push(list);
    if ((++si & 63) === 0) await breathe();
  }
  bySize.clear();

  const helper = await connectHelper();
  const failures: Failure[] = [];
  const unverified: Group[] = [];
  let totalBytes = 0;
  let totalFiles = 0;
  for (let i = 0; i < candidates.length; i++) {
    for (const e of candidates[i]!) {
      totalBytes += helper || e.size <= VIEW_READ_MAX ? e.size : 0;
      totalFiles++;
    }
    if ((i & 15) === 15) await breathe();
  }
  let doneBytes = 0;
  let doneFiles = 0;
  const progress = (label?: string) => {
    const now = Date.now();
    if (now - lastReport > 120) {
      lastReport = now;
      report({ stage: "compare", files: entries.length, dirs: 0, done: doneBytes, total: Math.max(totalBytes, 1), label: label ?? `${count(doneFiles)} of ${count(totalFiles)} files` });
    }
  };
  progress();

  const keyed = new Map<string, Entry[]>();
  const add = (key: string, e: Entry) => {
    const list = keyed.get(key);
    if (list) list.push(e);
    else keyed.set(key, [e]);
  };
  const fail = (e: Entry, why: string) => failures.push({ path: e.key.slice(e.key.indexOf("|") + 1), why });

  if (helper) {
    // Native: a quick look at both ends of each file, then the whole of those that still match.
    const partialKeys = new Map<string, Entry[]>();
    const jobs: HashJob[] = [];
    for (let c = 0; c < candidates.length; c++) {
      for (const e of candidates[c]!) jobs.push({ entry: e, mode: e.size > EDGE * 2 ? "partial" : "full" });
      if ((c & 15) === 15) await breathe();
    }
    for (let i = 0; i < jobs.length; ) {
      if (!alive()) throw new Error(CANCEL);
      const batch = jobs.slice(i, i + 200);
      i += batch.length;
      const results = await helper(batch);
      for (let j = 0; j < batch.length; j++) {
        const { entry, mode } = batch[j]!;
        const r = results[j];
        if (!r?.hash) {
          fail(entry, r?.error ?? "Couldn't read it");
          doneBytes += entry.size;
          continue;
        }
        if (mode === "full") {
          add(`${entry.size}:${r.hash}`, entry);
          doneBytes += entry.size;
        } else {
          const k = `${entry.size}:${r.hash}`;
          const l = partialKeys.get(k);
          if (l) l.push(entry);
          else partialKeys.set(k, [entry]);
        }
        doneFiles++;
        if ((j & 31) === 31) await breathe();
      }
      progress();
    }
    const full: Entry[] = [];
    let pk = 0;
    for (const list of partialKeys.values()) {
      if (list.length > 1) full.push(...list);
      else doneBytes += list[0]!.size;
      if ((++pk & 63) === 0) await breathe();
    }
    for (let i = 0; i < full.length; ) {
      if (!alive()) throw new Error(CANCEL);
      const batch: HashJob[] = [];
      let budget = 0;
      while (i < full.length && batch.length < 64 && (budget < 256 * 1024 * 1024 || batch.length === 0)) {
        budget += full[i]!.size;
        batch.push({ entry: full[i]!, mode: "full" });
        i++;
      }
      const results = await helper(batch);
      for (let j = 0; j < batch.length; j++) {
        const { entry } = batch[j]!;
        const r = results[j];
        doneBytes += entry.size;
        if (r?.hash) add(`${entry.size}:${r.hash}`, entry);
        else fail(entry, r?.error ?? "Couldn't read it");
      }
      progress();
    }
  } else {
    // In the App: files up to 16 MB, first their start, then the whole of those that still match.
    const partialKeys = new Map<string, Entry[]>();
    for (const list of candidates) {
      const big = list[0]!.size > VIEW_READ_MAX;
      if (big) {
        // Too big to read here: same size and same name is the best this can say.
        const byName = new Map<string, Entry[]>();
        for (const e of list) {
          const k = e.name.toLowerCase();
          const l = byName.get(k);
          if (l) l.push(e);
          else byName.set(k, [e]);
        }
        for (const l of byName.values()) if (l.length > 1) unverified.push({ id: `u${unverified.length}`, size: l[0]!.size, files: l });
        continue;
      }
      for (const e of list) {
        if (!alive()) throw new Error(CANCEL);
        const folder = folders[e.root]!;
        let data: Uint8Array;
        try {
          data = await folder.readBytes(e.rel);
        } catch (error) {
          fail(e, (error as Error)?.message ?? "Couldn't read it");
          doneBytes += e.size;
          continue;
        }
        sliceAt = Date.now();
        if (data.length !== e.size) {
          fail(e, "It changed while it was being read");
          doneBytes += e.size;
          continue;
        }
        if (data.length <= EDGE) {
          add(`${e.size}:${await murmur128(data, 0, data.length, alive)}`, e);
        } else {
          const k = `${e.size}:${await murmur128(data, 0, EDGE, alive)}`;
          const l = partialKeys.get(k);
          if (l) l.push(e);
          else partialKeys.set(k, [e]);
        }
        doneBytes += e.size;
        doneFiles++;
        progress();
      }
    }
    const full: Entry[] = [];
    let fk = 0;
    for (const list of partialKeys.values()) {
      if (list.length > 1) full.push(...list);
      if ((++fk & 63) === 0) await breathe();
    }
    if (full.length) {
      let fullBytes = 0;
      for (const e of full) fullBytes += e.size;
      totalBytes += fullBytes;
      for (const e of full) {
        if (!alive()) throw new Error(CANCEL);
        try {
          const data = await folders[e.root]!.readBytes(e.rel);
          sliceAt = Date.now();
          if (data.length !== e.size) fail(e, "It changed while it was being read");
          else add(`${e.size}:${await murmur128(data, 0, data.length, alive)}`, e);
        } catch (error) {
          if ((error as Error)?.message === CANCEL) throw error;
          fail(e, (error as Error)?.message ?? "Couldn't read it");
        }
        doneBytes += e.size;
        progress("Checking matches byte for byte");
      }
    }
  }

  let groups: Group[] = [];
  let n = 0;
  for (const [k, list] of keyed) {
    if (list.length > 1) groups.push({ id: k, size: list[0]!.size, files: list });
    if ((++n & 63) === 0) await breathe();
  }
  keyed.clear();
  groups = await sortAsync(groups, (a, b) => b.size * (b.files.length - 1) - a.size * (a.files.length - 1));
  for (let i = 0; i < groups.length; i++) {
    groups[i]!.files.sort((a, b) => a.key.length - b.key.length || (a.key < b.key ? -1 : 1));
    if ((i & 15) === 15) await breathe();
  }
  return finish({ groups, unverified, scanned: entries.length, skippedDirs, appDirs, failures, usedHelper: !!helper, wasted: 0, extra: 0, dirs: [] });
}

/** The totals and the folders copies sit in, worked out once, a slice at a time. */
async function finish(res: ScanResult): Promise<ScanResult> {
  let wasted = 0;
  let extra = 0;
  const tally = new Map<string, number>();
  for (let i = 0; i < res.groups.length; i++) {
    const g = res.groups[i]!;
    extra += g.files.length - 1;
    wasted += g.size * (g.files.length - 1);
    for (const e of g.files) {
      const d = `${e.root}|${dirOf(e.rel)}`;
      tally.set(d, (tally.get(d) ?? 0) + 1);
    }
    if ((i & 15) === 15) await breathe();
  }
  const dirs = (await sortAsync([...tally.entries()], (a, b) => b[1] - a[1])).slice(0, 40).map(([d]) => d);
  return { ...res, wasted, extra, dirs };
}

// ───────────────────────── choosing what to keep ─────────────────────────

/** The copy to keep, among the person's own (not another program's); -1 when every copy is a program's. */
function keeperOf(g: Group, rule: Rule, preferDir: string): number {
  let best = 0;
  const better = (a: Entry, b: Entry): boolean => {
    if (rule === "newest") return a.modified > b.modified;
    if (rule === "shortest") return a.key.length < b.key.length;
    return a.modified < b.modified;
  };
  let candidates = g.files.map((_, i) => i).filter((i) => !g.files[i]!.app);
  if (!candidates.length) return -1;
  if (rule === "folder" && preferDir) {
    const inPreferred = candidates.filter((i) => {
      const e = g.files[i]!;
      const dir = `${e.root}|${dirOf(e.rel)}`;
      return dir === preferDir || dir.startsWith(preferDir + "/") || (preferDir.endsWith("|") && dir.startsWith(preferDir));
    });
    if (inPreferred.length) candidates = inPreferred;
  }
  best = candidates[0]!;
  for (const i of candidates) if (better(g.files[i]!, g.files[best]!)) best = i;
  return best;
}

// ───────────────────────── rows ─────────────────────────

const thumbs = new Map<string, string>();
let thumbQueue: Promise<void> = Promise.resolve();

function Thumb({ folder, entry }: { folder: Folder | undefined; entry: Entry }) {
  const [src, setSrc] = useState<string>(thumbs.get(entry.key) ?? "");
  const type = guessType(entry.name);
  useEffect(() => {
    if (src || !folder || !THUMB_TYPES.test(type) || entry.size > 40 * 1024 * 1024) return;
    let live = true;
    thumbQueue = thumbQueue.then(async () => {
      if (!live) return;
      try {
        const f = await folder.file(entry.rel, { imageSize: 128 });
        if (f.dataUrl) {
          thumbs.set(entry.key, f.dataUrl);
          if (live) setSrc(f.dataUrl);
        }
      } catch {
        // No picture, the icon stays.
      }
    });
    return () => {
      live = false;
    };
  }, [entry.key]);
  if (src) return <Image src={src} width={52} height={52} radius="sm" fit="cover" zoomable={false} />;
  return (
    <Column width={52} height={52} radius="sm" background="subtle" align="center" justify="center">
      <Icon name={iconFor(type)} size={20} color="muted" />
    </Column>
  );
}

function guessType(name: string): string {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  const map: Record<string, string> = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", heic: "image/heic", heif: "image/heif", avif: "image/avif", tif: "image/tiff", tiff: "image/tiff",
    mp4: "video/mp4", mov: "video/quicktime", mkv: "video/x-matroska", avi: "video/x-msvideo", wmv: "video/x-ms-wmv", webm: "video/webm",
    mp3: "audio/mpeg", wav: "audio/wav", flac: "audio/flac", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg",
    pdf: "application/pdf", zip: "application/zip", rar: "application/x-rar", "7z": "application/x-7z", iso: "application/x-iso", exe: "application/x-exe", msi: "application/x-exe",
    doc: "text/doc", docx: "text/doc", txt: "text/plain", xls: "text/sheet", xlsx: "text/sheet", csv: "text/sheet", ppt: "text/slides", pptx: "text/slides",
  };
  return map[ext] ?? "";
}
function iconFor(type: string): string {
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("video/")) return "film";
  if (type.startsWith("audio/")) return "music";
  if (type === "application/pdf" || type === "text/doc" || type === "text/plain") return "file-text";
  if (type === "text/sheet") return "sheet";
  if (type === "text/slides") return "presentation";
  if (type === "application/zip" || type === "application/x-rar" || type === "application/x-7z" || type === "application/x-iso") return "file-archive";
  return "file";
}

type RowProps = {
  group: Group;
  folders: Folder[];
  selected: boolean[];
  multiRoot: boolean;
  narrow: boolean;
  onToggle: (entry: Entry, on: boolean) => void;
};

const GroupRow = memo(function GroupRow({ group, folders, selected, multiRoot, narrow, onToggle }: RowProps) {
  const first = group.files[0]!;
  const keeping = selected.filter((s) => !s).length;
  const [all, setAll] = useState(false);
  const shown = all ? group.files : group.files.slice(0, ROW_COPIES);
  return (
    <Column gap={8} padding={[14, 0]}>
      <Row gap={12} align="center">
        <Thumb folder={folders[first.root]} entry={first} />
        <Column gap={2} grow>
          <Text variant="body" weight={600} lines={1}>{first.name}</Text>
          <Text variant="caption" color="muted">
            {plural(group.files.length, "copy", "copies")} · {bytes(group.size)} each
          </Text>
        </Column>
      </Row>
      <Column gap={2}>
        {shown.map((e, i) => {
          const on = selected[i]!;
          const lastKept = !on && keeping === 1;
          const where = multiRoot ? `${folders[e.root]?.name ?? ""}/${e.rel}` : e.rel;
          return (
            <Row key={e.key} gap={10} align="center" padding={[2, 0]}>
              <Checkbox checked={on} disabled={lastKept} onChange={(v) => onToggle(e, v)} />
              <Text variant="caption" color={on ? "text" : "muted"} lines={narrow ? 2 : 1} grow selectable>
                {where}
              </Text>
              {e.app ? <Text variant="caption" color="warning">An app's file</Text> : narrow ? null : <Text variant="caption" color="muted">{dateText(e.modified)}</Text>}
              <Text variant="caption" color={on ? "danger" : "muted"} width={narrow ? 44 : 56} align="end">
                {on ? "Remove" : "Keep"}
              </Text>
            </Row>
          );
        })}
        {shown.length < group.files.length ? (
          <Row>
            <Button variant="ghost" size="small" onPress={() => setAll(true)}>
              {`Show all ${count(group.files.length)} copies`}
            </Button>
          </Row>
        ) : null}
      </Column>
    </Column>
  );
});

// ───────────────────────── the App ─────────────────────────

export default function DuplicateFileFinder() {
  const { width } = useViewport();
  const narrow = width < 640;
  const [folders, setFolders] = useState<Folder[]>([]);
  const [savedIds, setSavedIds] = useStorage<string[]>("folders", []);
  const [phase, setPhase] = useState<Phase>("pick");
  const [note, setNote] = useState("");
  const [progress, setProgress] = useState<Progress | null>(null);
  const [result, setResult] = useState<ScanResult | null>(null);
  const [rule, setRule] = useStorage<Rule>("rule", "oldest");
  const [includeApps, setIncludeApps] = useStorage<boolean>("includeApps", false);
  /** Files that can't go to the Recycle Bin or Trash, waiting for the person to say whether to delete them for good. */
  const [noBin, setNoBin] = useState<{ files: Entry[]; why: string } | null>(null);
  const [preferDir, setPreferDir] = useState("");
  const [selected, setSelected] = useState<Selection>({ keys: {}, files: 0, size: 0 });
  const [confirm, setConfirm] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [trashDone, setTrashDone] = useState<{ moved: number; bytes: number; deleted: number; failures: Failure[]; cancelled: boolean } | null>(null);
  const runId = useRef(0);

  // Folders chosen before (they come back after a restart).
  useEffect(() => {
    let live = true;
    stella
      .folders()
      .then((all) => {
        if (!live || !savedIds.length) return;
        const kept = savedIds.map((id) => all.find((f) => f.id === id)).filter((f): f is Folder => !!f);
        if (kept.length) setFolders(kept);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  const binName = isWindowsPath(folders[0]?.path) ? "Recycle Bin" : "Trash";

  const remember = (list: Folder[]) => {
    setFolders(list);
    setSavedIds(list.map((f) => f.id));
  };

  const addFolder = async () => {
    setNote("");
    let picked: Folder | null = null;
    try {
      picked = await stella.pickFolder();
    } catch (error) {
      setNote((error as Error)?.message ?? "That folder can't be used");
      return;
    }
    if (!picked) return;
    const p = picked.path ?? "";
    if (folders.some((f) => f.id === picked!.id || (p && f.path && norm(f.path) === norm(p)))) {
      setNote(`${picked.name} is already in the list`);
      return;
    }
    const container = folders.find((f) => p && f.path && inside(p, f.path));
    if (container) {
      setNote(`${picked.name} is inside ${container.name}, which is already in the list`);
      return;
    }
    const swallowed = folders.filter((f) => p && f.path && inside(f.path, p));
    const next = [...folders.filter((f) => !swallowed.includes(f)), picked];
    if (swallowed.length) setNote(`${picked.name} holds ${swallowed.map((f) => f.name).join(", ")}, so it replaces ${swallowed.length === 1 ? "it" : "them"}`);
    remember(next);
  };

  const applyRule = async (res: ScanResult, r: Rule, dir: string) => {
    const keys: Record<string, boolean> = {};
    let files = 0;
    let size = 0;
    for (let gi = 0; gi < res.groups.length; gi++) {
      const g = res.groups[gi]!;
      const keep = keeperOf(g, r, dir);
      // Another program's copies are never ticked: removing one breaks that program.
      if (keep >= 0) {
        for (let i = 0; i < g.files.length; i++) {
          if (i === keep || g.files[i]!.app) continue;
          keys[g.files[i]!.key] = true;
          files++;
          size += g.size;
        }
      }
      if ((gi & 15) === 15) await breathe();
    }
    setSelected({ keys, files, size });
  };

  const start = async () => {
    if (!folders.length) return;
    const id = ++runId.current;
    const alive = () => runId.current === id;
    setPhase("scan");
    setNote("");
    setProgress({ stage: "list", files: 0, dirs: 0, done: 0, total: 0 });
    try {
      const res = await scan(folders, includeApps, alive, (p) => alive() && setProgress(p));
      if (!alive()) return;
      setPreferDir("");
      await applyRule(res, rule === "folder" ? "oldest" : rule, "");
      if (rule === "folder") setRule("oldest");
      setLimit(PAGE);
      await tick();
      setResult(res);
      setPhase("results");
    } catch (error) {
      if (!alive()) return;
      setPhase("pick");
      if ((error as Error)?.message !== CANCEL) setNote(`The scan stopped: ${(error as Error)?.message ?? error}`);
    }
  };

  const cancel = () => {
    runId.current++;
    setPhase(result ? "results" : "pick");
    if (!result) setNote("Stopped. Nothing was changed.");
  };

  const groups = result?.groups ?? [];
  const totals = { files: selected.files, size: selected.size, wasted: result?.wasted ?? 0, extra: result?.extra ?? 0 };

  const dirOptions = useMemo(() => {
    if (!result) return [];
    return result.dirs.map((d) => {
        const [r, rel] = [Number(d.slice(0, d.indexOf("|"))), d.slice(d.indexOf("|") + 1)];
        const name = (folders.length > 1 || !rel ? `${folders[r]?.name ?? ""}${rel ? "/" : ""}` : "") + rel;
        return { value: d, label: name || (folders[r]?.name ?? "Folder") };
      });
  }, [result, folders]);

  const toggle = (e: Entry, on: boolean) =>
    setSelected((s) => {
      if (!!s.keys[e.key] === on) return s;
      const keys = { ...s.keys };
      if (on) keys[e.key] = true;
      else delete keys[e.key];
      return { keys, files: s.files + (on ? 1 : -1), size: s.size + (on ? e.size : -e.size) };
    });

  /**
   * Removes the chosen copies, a batch per call. What can't go to the Recycle Bin or Trash (a USB stick, memory card
   * or network drive, or too big for it) is left where it is and offered to delete for good, only if the person says so.
   */
  const removeFiles = async (todo: Entry[], permanently: boolean, alive: () => boolean, done: { moved: number; bytes: number; deleted: number; failures: Failure[]; gone: Set<string>; stuck: Entry[]; stuckWhy: string }) => {
    let at = 0;
    for (let start = 0; start < todo.length; start += BATCH) {
      if (!alive()) break;
      const batch: Entry[] = [];
      for (const e of todo.slice(start, start + BATCH)) {
        const folder = folders[e.root]!;
        at++;
        setProgress({ stage: "compare", files: 0, dirs: 0, done: at, total: todo.length, label: e.name });
        try {
          const now = await folder.stat(e.rel);
          if (!now || now.size !== e.size || Math.abs(now.modified - e.modified) > 2000) {
            done.failures.push({ path: fullPath(folder, e.rel), why: "It changed since the scan, so it was left alone" });
            continue;
          }
          batch.push(e);
        } catch (error) {
          done.failures.push({ path: fullPath(folder, e.rel), why: (error as Error)?.message ?? String(error) });
        }
      }
      // One call per folder the batch reaches into.
      for (let r = 0; r < folders.length; r++) {
        const mine = batch.filter((e) => e.root === r);
        if (!mine.length) continue;
        const folder = folders[r]!;
        let results: Array<{ ok: boolean; error?: string; noTrash?: boolean }>;
        try {
          results = await folder.remove(mine.map((e) => e.rel), { permanently });
        } catch (error) {
          const msg = (error as Error)?.message ?? String(error);
          results = mine.map(() => ({ ok: false, error: msg }));
        }
        mine.forEach((e, i) => {
          const r = results[i];
          if (r?.ok) {
            done.gone.add(e.key);
            if (permanently) done.deleted++;
            else done.moved++;
            done.bytes += e.size;
          } else if (r?.noTrash && !permanently) {
            done.stuck.push(e);
            done.stuckWhy ||= r.error ?? "";
          } else {
            const msg = r?.error ?? "It couldn't be removed";
            done.failures.push({ path: fullPath(folder, e.rel), why: /won't let|denied|EBUSY|busy|in use/i.test(msg) ? "It's open in another program or protected. Close it and try again." : msg });
          }
        });
      }
      await breathe();
    }
  };

  const finishRemoving = async (done: { moved: number; bytes: number; deleted: number; failures: Failure[]; gone: Set<string>; stuck: Entry[]; stuckWhy: string }, cancelled: boolean) => {
    if (!result) return;
    // What's left: groups that still have more than one copy.
    const left: Group[] = [];
    for (let gi = 0; gi < result.groups.length; gi++) {
      const g = result.groups[gi]!;
      const files = g.files.filter((e) => !done.gone.has(e.key));
      if (files.length > 1) left.push({ ...g, files });
      if ((gi & 15) === 15) await breathe();
    }
    const next = await finish({ ...result, groups: left });
    await applyRule(next, rule, preferDir);
    setResult(next);
    setTrashDone({ moved: done.moved, bytes: done.bytes, deleted: done.deleted, failures: done.failures, cancelled });
    setNoBin(done.stuck.length && !cancelled ? { files: done.stuck, why: done.stuckWhy } : null);
    setPhase("done");
  };

  const trash = async () => {
    if (!result) return;
    setConfirm(false);
    const id = ++runId.current;
    const alive = () => runId.current === id;
    const todo: Entry[] = [];
    for (let gi = 0; gi < result.groups.length; gi++) {
      const g = result.groups[gi]!;
      const sel = g.files.filter((e) => selected.keys[e.key]);
      if (sel.length < g.files.length) todo.push(...sel); // never every copy
      if ((gi & 15) === 15) await breathe();
    }
    setPhase("trash");
    const done = { moved: 0, bytes: 0, deleted: 0, failures: [] as Failure[], gone: new Set<string>(), stuck: [] as Entry[], stuckWhy: "" };
    await removeFiles(todo, false, alive, done);
    const cancelled = !alive();
    runId.current++;
    await finishRemoving(done, cancelled);
  };

  /** The person said yes: the copies that couldn't go to the Recycle Bin or Trash are deleted for good. */
  const deleteForGood = async () => {
    const waiting = noBin;
    if (!waiting || !result) return;
    setNoBin(null);
    const id = ++runId.current;
    const alive = () => runId.current === id;
    setPhase("trash");
    const done = { moved: trashDone?.moved ?? 0, bytes: trashDone?.bytes ?? 0, deleted: 0, failures: [...(trashDone?.failures ?? [])], gone: new Set<string>(), stuck: [] as Entry[], stuckWhy: "" };
    await removeFiles(waiting.files, true, alive, done);
    const cancelled = !alive();
    runId.current++;
    await finishRemoving(done, cancelled);
  };

  const leaveThem = () => {
    const waiting = noBin;
    setNoBin(null);
    if (!waiting || !trashDone) return;
    setTrashDone({ ...trashDone, failures: [...trashDone.failures, ...waiting.files.map((e) => ({ path: fullPath(folders[e.root], e.rel), why: "Left where it is: it can't go to the Recycle Bin or Trash" }))] });
  };

  // ── screens ──

  const page = (children: unknown, max = 720) => (
    <Column grow align="center" padding={narrow ? [20, 16] : [40, 32]}>
      <Column gap={20} width="full" maxWidth={max} grow>
        {children as never}
      </Column>
    </Column>
  );

  if (phase === "scan" || phase === "trash") {
    const p = progress;
    const listing = phase === "scan" && p?.stage === "list";
    const title = phase === "trash" ? `Moving files to the ${binName}` : listing ? "Looking through your folders" : "Comparing files";
    const detail =
      phase === "trash"
        ? `${count(p?.done ?? 0)} of ${count(p?.total ?? 0)} · ${p?.label ?? ""}`
        : listing
          ? `${plural(p?.files ?? 0, "file", "files")} found`
          : `${bytes(p?.done ?? 0)} of ${bytes(p?.total ?? 0)} · ${p?.label ?? ""}`;
    return page(
      <Column gap={16} padding={[narrow ? 24 : 80, 0, 0, 0]}>
        <Text variant="title">{title}</Text>
        <Progress value={listing ? undefined : p && p.total ? Math.min(1, p.done / p.total) : 0} />
        <Text variant="caption" color="muted" lines={1}>{detail}</Text>
        <Row>
          <Button variant="secondary" onPress={cancel}>
            {phase === "trash" ? "Stop" : "Cancel"}
          </Button>
        </Row>
      </Column>,
    );
  }

  if (phase === "pick" || !result) {
    return page(
      <Column gap={24} padding={[narrow ? 8 : 48, 0, 0, 0]}>
        <Column gap={8}>
          <Text variant="title">Find duplicate files</Text>
          <Text color="muted">Finds files with exactly the same contents, whatever their names, so you can clear the extra copies.</Text>
        </Column>
        {folders.length ? (
          <Column gap={0}>
            {folders.map((f) => (
              <Row key={f.id} gap={10} align="center" padding={[8, 0]}>
                <Icon name="folder" size={18} color="muted" />
                <Column grow gap={0}>
                  <Text weight={500} lines={1}>{f.name}</Text>
                  {f.path ? <Text variant="caption" color="muted" lines={1}>{f.path}</Text> : null}
                </Column>
                <Button variant="ghost" icon="x" tooltip="Take it out of the list" onPress={() => remember(folders.filter((x) => x.id !== f.id))} />
              </Row>
            ))}
          </Column>
        ) : null}
        <Row gap={10} wrap>
          {folders.length ? (
            <>
              <Button variant="primary" icon="search" onPress={start}>Find duplicates</Button>
              <Button variant="secondary" icon="folder-plus" onPress={addFolder}>Add a folder</Button>
            </>
          ) : (
            <Button variant="primary" icon="folder-open" size="large" onPress={addFolder}>Choose a folder</Button>
          )}
        </Row>
        {note ? <Text variant="caption" color="warning">{note}</Text> : null}
        <Checkbox checked={includeApps} onChange={setIncludeApps} label="Also look in app and system folders (their copies are never ticked)" />
        <Column gap={10} padding={[8, 0, 0, 0]}>
          <Fact icon="scan-search">Compares contents byte for byte, not names</Fact>
          <Fact icon="layers">Several folders or drives at once</Fact>
          <Fact icon="trash-2">Nothing goes until you confirm, then to the Recycle Bin or Trash</Fact>
          <Fact icon="wifi-off">Works offline, no account</Fact>
        </Column>
      </Column>,
    );
  }

  const res = result;
  const doneBanner =
    phase === "done" && trashDone ? (
      <Column gap={6}>
        <Text variant="heading">
          {trashDone.moved || trashDone.deleted
            ? [trashDone.moved ? `Moved ${plural(trashDone.moved, "file", "files")} to the ${binName}` : "", trashDone.deleted ? `${trashDone.moved ? "deleted" : "Deleted"} ${plural(trashDone.deleted, "file", "files")} for good` : ""].filter(Boolean).join(", ") + ` (${bytes(trashDone.bytes)})`
            : "Nothing was moved"}
        </Text>
        <Text variant="caption" color="muted">
          {trashDone.cancelled ? "Stopped partway. " : ""}
          {trashDone.moved ? `You can put ${trashDone.moved === 1 ? "it" : "them"} back from the ${binName}.` : ""}
        </Text>
        {trashDone.failures.length ? (
          <Column gap={4} padding={[6, 0, 0, 0]}>
            <Text variant="caption" color="warning">{plural(trashDone.failures.length, "file was", "files were")} left where they are:</Text>
            {trashDone.failures.slice(0, 8).map((f) => (
              <Text key={f.path} variant="caption" color="muted" lines={2}>{f.path}: {f.why}</Text>
            ))}
          </Column>
        ) : null}
      </Column>
    ) : null;

  const header = (
    <Column gap={14}>
      {doneBanner}
      {groups.length ? (
        <Column gap={4}>
          <Text variant="title">{bytes(totals.wasted)} in extra copies</Text>
          <Text color="muted">
            {plural(totals.extra, "extra copy", "extra copies")} of {plural(groups.length, "file", "files")}, among {count(res.scanned)} checked
          </Text>
        </Column>
      ) : (
        <Column gap={4}>
          <Text variant="title">{phase === "done" ? "No duplicates left" : "No duplicates found"}</Text>
          <Text color="muted">
            {count(res.scanned)} files checked in {folders.map((f) => f.name).join(", ")}.
          </Text>
        </Column>
      )}
      {groups.length ? (
        <Row gap={10} align="center" wrap>
          <Select
            value={rule}
            width={narrow ? "full" : 240}
            options={[
              { value: "oldest", label: "Keep the oldest copy" },
              { value: "newest", label: "Keep the newest copy" },
              { value: "shortest", label: "Keep the shortest path" },
              { value: "folder", label: "Keep copies in a folder…" },
            ]}
            onChange={(v) => {
              const r = v as Rule;
              setRule(r);
              const d = r === "folder" ? preferDir || dirOptions[0]?.value || "" : preferDir;
              if (r === "folder") setPreferDir(d);
              void applyRule(res, r, d);
            }}
          />
          {rule === "folder" ? (
            <Select
              value={preferDir}
              width={narrow ? "full" : 260}
              options={dirOptions}
              onChange={(d) => {
                setPreferDir(d);
                void applyRule(res, "folder", d);
              }}
            />
          ) : null}
          {narrow ? null : <Spacer />}
          <Button variant="danger" icon="trash-2" disabled={!totals.files} onPress={() => setConfirm(true)}>
            {totals.files ? `Move ${count(totals.files)} to ${binName}` : "Nothing selected"}
          </Button>
        </Row>
      ) : null}
    </Column>
  );

  const footer = (
    <Column gap={8}>
      {groups.length > limit ? (
        <Row padding={[0, 0, 8, 0]}>
          <Button variant="secondary" onPress={() => setLimit((l) => l + PAGE)}>
            {`Show ${count(Math.min(PAGE, groups.length - limit))} more of ${count(groups.length - limit)}`}
          </Button>
        </Row>
      ) : null}
      {res.unverified.length ? (
        <Text variant="caption" color="muted">
          {plural(res.unverified.length, "set", "sets")} of big files share a name and size but are over 16 MB, too big to compare here, so they aren't listed.
        </Text>
      ) : null}
      {res.failures.length ? <Text variant="caption" color="muted">{plural(res.failures.length, "file", "files")} couldn't be read (open in another program or protected) and were skipped.</Text> : null}
      {res.skippedDirs ? <Text variant="caption" color="muted">{plural(res.skippedDirs, "folder", "folders")} couldn't be opened and were skipped.</Text> : null}
      {res.appDirs ? (
        <Text variant="caption" color="muted">
          {plural(res.appDirs, "app or system folder was", "app or system folders were")} left out: apps keep their own copies there, and removing one breaks the app. To look in them too, choose Change folders and tick “Also look in app and system folders”.
        </Text>
      ) : null}
      <Row gap={10} wrap>
        {totals.files ? (
          <Button variant="danger" icon="trash-2" onPress={() => setConfirm(true)}>
            {`Move ${count(totals.files)} to ${binName}`}
          </Button>
        ) : null}
        <Button variant="secondary" icon="rotate-cw" onPress={start}>Scan again</Button>
        <Button variant="ghost" icon="folder-plus" onPress={() => { setResult(null); setTrashDone(null); setPhase("pick"); }}>Change folders</Button>
      </Row>
    </Column>
  );

  return (
    <Column grow align="center" padding={narrow ? [16, 16, 0, 16] : [28, 32, 0, 32]}>
      <Column gap={16} width="full" maxWidth={880} grow>
        {header}
        <Divider />
        <List
            grow
            items={[...groups.slice(0, limit), null] as Array<Group | null>}
            itemKey={(g) => (g ? g.id : "footer")}
            estimatedItemHeight={140}
            renderItem={(g) =>
              g === null ? (
                <Column padding={[16, 0, 24, 0]}>{footer}</Column>
              ) : (
              <Column gap={0}>
              <GroupRow
                group={g}
                folders={folders}
                selected={g.files.map((e) => !!selected.keys[e.key])}
                multiRoot={folders.length > 1}
                narrow={narrow}
                onToggle={toggle}
              />
              <Divider />
              </Column>
              )
            }
          />
      </Column>
      <Modal open={confirm} onClose={() => setConfirm(false)} title={`Move ${plural(totals.files, "file", "files")} to the ${binName}?`} size="sm">
        <Column gap={14}>
          <Text>
            {bytes(totals.size)} will be freed once the {binName} is emptied. One copy of every file stays where it is, and you can restore any of these from the {binName}.
          </Text>
          <Row gap={10} justify="end">
            <Button variant="ghost" onPress={() => setConfirm(false)}>Cancel</Button>
            <Button variant="danger" icon="trash-2" onPress={trash}>Move to {binName}</Button>
          </Row>
        </Column>
      </Modal>
      <Modal open={!!noBin} onClose={leaveThem} title={`${plural(noBin?.files.length ?? 0, "file", "files")} can't go to the ${binName}`} size="sm">
        <Column gap={14}>
          <Text>{noBin?.why}{(noBin?.files.length ?? 0) > 1 ? `. ${plural(noBin!.files.length - 1, "other file can't", "other files can't")} go there either.` : "."}</Text>
          <Text>Deleting {noBin?.files.length === 1 ? "it" : "them"} can't be undone. One copy of each file stays either way.</Text>
          <Row gap={10} justify="end">
            <Button variant="ghost" onPress={leaveThem}>Leave {noBin?.files.length === 1 ? "it" : "them"}</Button>
            <Button variant="danger" icon="trash-2" onPress={deleteForGood}>Delete for good</Button>
          </Row>
        </Column>
      </Modal>
    </Column>
  );
}

function Fact({ icon, children }: { icon: string; children: string }) {
  return (
    <Row gap={10} align="center">
      <Icon name={icon} size={16} color="muted" />
      <Text variant="caption" color="muted">{children}</Text>
    </Row>
  );
}