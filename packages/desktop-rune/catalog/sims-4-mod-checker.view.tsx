import {
  Button,
  Column,
  Disclosure,
  Divider,
  Icon,
  Modal,
  Progress,
  Row,
  Segmented,
  Spacer,
  Text,
  stella,
  useEffect,
  useRef,
  useState,
  useStorage,
  useViewport,
  type Folder,
} from "@stella/view";

// ───────────────────────── the game's rules ─────────────────────────
// .package files load up to 5 folders below Mods (Resource.cfg's PackedFile lines say how deep);
// .ts4script files load only from Mods itself or one folder below it.
// The game can't read mods inside .zip/.rar/.7z downloads (an old-style .zip that holds only Python
// scripts is the exception, like a .ts4script). Package files start with "DBPF", scripts are zips ("PK").

const REMOVED = "Mods (removed by checker)";
const TESTING = "Mods (50-50 test)";
const VIEW_READ_MAX = 16 * 1024 * 1024;
const DEFAULT_DEPTH = 5;
const STANDARD_CFG = [
  "Priority 500",
  "PackedFile *.package",
  "PackedFile */*.package",
  "PackedFile */*/*.package",
  "PackedFile */*/*/*.package",
  "PackedFile */*/*/*/*.package",
  "PackedFile */*/*/*/*/*.package",
  "",
].join("\r\n");
const QUIET_FILES = new Set(["desktop.ini", "thumbs.db", ".ds_store", "resource.cfg"]);
/** Files mods keep beside themselves (settings, logs): not CC, but not stray either. */
const MOD_DATA = new Set(["cfg", "ini", "json", "log", "txt", "xml", "dat", "bak", "md", "cache"]);

type Entry = { rel: string; name: string; ext: string; size: number; modified: number; depth: number };
type Kind = "broken" | "archive" | "scriptDeep" | "packageDeep" | "dupes" | "sameName" | "cfg" | "other";
type Dupe = { size: number; keep: Entry; extra: Entry[] };
type SameName = { name: string; files: Entry[]; unverified: boolean };
type Report = {
  mods: number;
  scripts: number;
  totalBytes: number;
  broken: Array<{ e: Entry; why: string }>;
  archives: Entry[];
  oldScriptZips: Entry[];
  scriptDeep: Entry[];
  packageDeep: Entry[];
  dupes: Dupe[];
  sameName: SameName[];
  other: Entry[];
  disabled: number;
  cfg: { present: boolean; depth: number; noPackages: boolean };
  thumbCache: { size: number } | null;
  exceptions: { count: number; newest: number };
  contentChecked: boolean;
  unreadable: number;
};
type Where = { modsRel: string; simsRel: string | null };
type Move = { from: string; to: string };
type UndoBatch = { label: string; at: number; moves: Move[] };
type Bisect = {
  active: boolean;
  phase: "allOut" | "round" | "found" | "notMods";
  suspects: string[];
  testing: string[]; // the suspects currently out of Mods in this round
  cleared: number;
  round: number;
  out: string[]; // everything in the test folder now (paths inside Mods)
};
type Progress = { label: string; done: number; total: number };

const NO_BISECT: Bisect = { active: false, phase: "allOut", suspects: [], testing: [], cleared: 0, round: 0, out: [] };

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
let sliceAt = Date.now();
async function breathe() {
  if (Date.now() - sliceAt > 12) {
    await tick();
    sliceAt = Date.now();
  }
}
/** Notes that report something done, not a problem. */
const calmNote = (n: string) => n.startsWith("Put back") || n.startsWith("Cleared") || n === "Your Mods folder is empty.";
const CANCEL = "cancelled";
const join = (...parts: string[]) => parts.filter((p) => p !== "").join("/");
const dirOf = (rel: string) => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");
const extOf = (name: string) => (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "");
const count = (n: number) => n.toLocaleString();
const plural = (n: number, one: string, many: string) => `${count(n)} ${n === 1 ? one : many}`;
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
const dateText = (ms: number) => (ms ? new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "");
const errText = (error: unknown) => {
  const msg = (error as Error)?.message ?? String(error);
  if (/won't let|denied|busy|in use|EBUSY|EPERM/i.test(msg)) return "Windows won't let go of it. Close The Sims 4 (and any program using the file), then try again.";
  return msg;
};

// ───────────────────────── hashing (exact duplicates) ─────────────────────────

async function murmur128(bytes: Uint8Array, alive: () => boolean): Promise<string> {
  const len = bytes.length;
  let h1 = 0x9747b28c | 0, h2 = h1, h3 = h1, h4 = h1;
  const c1 = 0x239b961b, c2 = 0xab0e9789, c3 = 0x38b34ae5, c4 = 0xa1e38b93;
  const blocks = len >>> 4;
  const w = bytes.byteOffset % 4 === 0 ? new Int32Array(bytes.buffer, bytes.byteOffset, blocks * 4) : null;
  let i = 0;
  while (i < blocks) {
    const end = Math.min(blocks, i + 8192);
    for (; i < end; i++) {
      let k1: number, k2: number, k3: number, k4: number;
      if (w) {
        const j = i << 2;
        k1 = w[j]!; k2 = w[j + 1]!; k3 = w[j + 2]!; k4 = w[j + 3]!;
      } else {
        const b = i << 4;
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
      sliceAt = Date.now();
      if (!alive()) throw new Error(CANCEL);
    }
  }
  // The tail, folded in simply (both sides of a comparison hash the same way).
  for (let t = blocks << 4; t < len; t++) {
    h1 = Math.imul(h1 ^ bytes[t]!, 0x01000193);
    h2 = (h2 + h1) | 0;
  }
  h1 ^= len; h2 ^= len; h3 ^= len; h4 ^= len;
  const fmix = (h: number) => {
    h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
    return h;
  };
  h1 = (h1 + h2 + h3 + h4) | 0; h2 = (h2 + h1) | 0; h3 = (h3 + h1) | 0; h4 = (h4 + h1) | 0;
  h1 = fmix(h1); h2 = fmix(h2); h3 = fmix(h3); h4 = fmix(h4);
  h1 = (h1 + h2 + h3 + h4) | 0; h2 = (h2 + h1) | 0; h3 = (h3 + h1) | 0; h4 = (h4 + h1) | 0;
  return [h1, h2, h3, h4].map((x) => (x >>> 0).toString(16).padStart(8, "0")).join("");
}

/** The names inside a .zip (from its central directory), or null when it isn't a readable zip. */
function zipNames(b: Uint8Array): string[] | null {
  const n = b.length;
  const u16 = (o: number) => b[o]! | (b[o + 1]! << 8);
  const u32 = (o: number) => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
  let eocd = -1;
  for (let o = n - 22; o >= Math.max(0, n - 65557); o--) {
    if (b[o] === 0x50 && b[o + 1] === 0x4b && b[o + 2] === 0x05 && b[o + 3] === 0x06) {
      eocd = o;
      break;
    }
  }
  if (eocd < 0) return null;
  const total = u16(eocd + 10);
  let at = u32(eocd + 16);
  const names: string[] = [];
  for (let i = 0; i < total && at + 46 <= n; i++) {
    if (u32(at) !== 0x02014b50) return names.length ? names : null;
    const nameLen = u16(at + 28);
    const extra = u16(at + 30);
    const comment = u16(at + 32);
    let name = "";
    for (let k = 0; k < nameLen && at + 46 + k < n; k++) name += String.fromCharCode(b[at + 46 + k]!);
    names.push(name);
    at += 46 + nameLen + extra + comment;
  }
  return names;
}

// ───────────────────────── finding the Mods folder ─────────────────────────

async function locate(folder: Folder): Promise<Where | null> {
  const kids = async (rel: string) => {
    try {
      return (await folder.list(rel, { max: 2000 })).filter((e) => e.kind === "folder");
    } catch {
      return [];
    }
  };
  if (folder.name.toLowerCase() === "mods") return { modsRel: "", simsRel: null };
  const top = await kids("");
  const mods = top.find((e) => e.name.toLowerCase() === "mods");
  if (mods) return { modsRel: mods.path, simsRel: "" };
  // Picked Documents, Electronic Arts or a level above: look for "The Sims 4" (or its translated name).
  const looks = async (list: { name: string; path: string }[]): Promise<Where | null> => {
    for (const f of list.filter((e) => /sims\s*4/i.test(e.name))) {
      const m = (await kids(f.path)).find((e) => e.name.toLowerCase() === "mods");
      if (m) return { modsRel: m.path, simsRel: f.path };
    }
    return null;
  };
  const here = await looks(top);
  if (here) return here;
  for (const f of top.filter((e) => /electronic arts|^ea$/i.test(e.name))) {
    const found = await looks(await kids(f.path));
    if (found) return found;
  }
  // A Mods folder under another name: it holds mod files itself.
  try {
    const files = await folder.list("", { max: 2000 });
    if (files.some((e) => e.kind === "file" && /\.(package|ts4script)$/i.test(e.name))) return { modsRel: "", simsRel: null };
  } catch {
    // Unreadable.
  }
  return null;
}

// ───────────────────────── the scan ─────────────────────────

async function walkMods(folder: Folder, modsRel: string, alive: () => boolean, report: (n: number) => void) {
  const entries: Entry[] = [];
  let skipped = 0;
  const queue: Array<{ rel: string; depth: number }> = [{ rel: modsRel, depth: 0 }];
  let active = 0;
  const worker = async () => {
    for (;;) {
      if (!alive()) throw new Error(CANCEL);
      const next = queue.shift();
      if (!next) {
        if (active === 0) return;
        await new Promise<void>((r) => setTimeout(r, 5));
        continue;
      }
      active++;
      try {
        const items = await folder.list(next.rel, { max: 50000 });
        sliceAt = Date.now();
        for (let i = 0; i < items.length; i++) {
          const e = items[i]!;
          if (e.kind === "folder") queue.push({ rel: e.path, depth: next.depth + 1 });
          else {
            const inMods = modsRel ? e.path.slice(modsRel.length + 1) : e.path;
            entries.push({ rel: inMods, name: e.name, ext: extOf(e.name), size: e.size, modified: e.modified, depth: next.depth });
          }
          if ((i & 63) === 63) await breathe();
        }
      } catch (error) {
        if ((error as Error)?.message === CANCEL) throw error;
        skipped++;
      } finally {
        active--;
      }
      report(entries.length);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return { entries, skipped };
}

async function quickReport(folder: Folder, where: Where, entries: Entry[]): Promise<Report> {
  const r: Report = {
    mods: 0, scripts: 0, totalBytes: 0, broken: [], archives: [], oldScriptZips: [], scriptDeep: [], packageDeep: [], dupes: [], sameName: [], other: [],
    disabled: 0, cfg: { present: false, depth: DEFAULT_DEPTH, noPackages: false }, thumbCache: null, exceptions: { count: 0, newest: 0 }, contentChecked: false, unreadable: 0,
  };
  const cfg = entries.find((e) => e.depth === 0 && e.name.toLowerCase() === "resource.cfg");
  if (cfg) {
    r.cfg.present = true;
    try {
      const text = await folder.readText(join(where.modsRel, cfg.rel));
      let depth = -1;
      for (const line of text.split(/\r?\n/)) {
        const m = /^\s*PackedFile\s+(\S+)/i.exec(line);
        if (m && /\.package$/i.test(m[1]!)) depth = Math.max(depth, (m[1]!.match(/\*\//g) ?? []).length);
      }
      if (depth < 0) r.cfg.noPackages = true;
      else r.cfg.depth = depth;
    } catch {
      // Unreadable: the game's default applies.
    }
  }
  const byName = new Map<string, Entry[]>();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    r.totalBytes += e.size;
    if (e.ext === "package" || e.ext === "ts4script") {
      if (e.ext === "package") r.mods++;
      else r.scripts++;
      if (e.size === 0) r.broken.push({ e, why: "Empty file (0 bytes)" });
      else if (e.ext === "ts4script" && e.depth > 1) r.scriptDeep.push(e);
      else if (e.ext === "package" && e.depth > r.cfg.depth) r.packageDeep.push(e);
      const k = e.name.toLowerCase();
      const list = byName.get(k);
      if (list) list.push(e);
      else byName.set(k, [e]);
    } else if (e.ext === "zip" || e.ext === "rar" || e.ext === "7z") {
      r.archives.push(e);
    } else if (/\.(package|ts4script)\.[a-z0-9]+$/i.test(e.name) || /\.(off|disabled)$/i.test(e.name)) {
      r.disabled++;
    } else if (!QUIET_FILES.has(e.name.toLowerCase()) && !MOD_DATA.has(e.ext)) {
      r.other.push(e);
    }
    if ((i & 63) === 63) await breathe();
  }
  let n = 0;
  for (const [, list] of byName) {
    if (list.length > 1) r.sameName.push({ name: list[0]!.name, files: list, unverified: list.some((e) => e.size > VIEW_READ_MAX) });
    if ((++n & 63) === 0) await breathe();
  }
  if (where.simsRel !== null) {
    try {
      const top = await folder.list(where.simsRel, { max: 2000 });
      for (const e of top) {
        const low = e.name.toLowerCase();
        if (e.kind === "file" && low === "localthumbcache.package") r.thumbCache = { size: e.size };
        if (e.kind === "file" && /^last(ui)?exception.*\.txt$/.test(low)) {
          r.exceptions.count++;
          r.exceptions.newest = Math.max(r.exceptions.newest, e.modified);
        }
      }
    } catch {
      // Nothing to add.
    }
  }
  return r;
}

/** Reads the mod files: package and script headers, archives' contents and exact duplicates. */
async function contentCheck(folder: Folder, where: Where, entries: Entry[], base: Report, alive: () => boolean, report: (p: Progress) => void): Promise<Report> {
  const r: Report = { ...base, broken: base.broken.slice(), archives: [], oldScriptZips: [], dupes: [], sameName: [], contentChecked: true, unreadable: 0 };
  const bySize = new Map<number, Entry[]>();
  const toRead: Entry[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.size > 0 && e.size <= VIEW_READ_MAX && (e.ext === "package" || e.ext === "ts4script")) {
      toRead.push(e);
      const list = bySize.get(e.size);
      if (list) list.push(e);
      else bySize.set(e.size, [e]);
    }
    if ((i & 63) === 63) await breathe();
  }
  const zips = base.archives.filter((e) => e.ext === "zip" && e.size <= VIEW_READ_MAX);
  for (const e of base.archives) if (!zips.includes(e)) r.archives.push(e);
  let total = 0;
  for (const e of toRead) total += e.size;
  for (const e of zips) total += e.size;
  let done = 0;
  let last = 0;
  const tell = (force = false) => {
    const now = Date.now();
    if (force || now - last > 150) {
      last = now;
      report({ label: "Checking inside each mod", done, total: Math.max(total, 1) });
    }
  };
  tell(true);
  const hashes = new Map<string, Entry[]>();
  for (const e of toRead) {
    if (!alive()) throw new Error(CANCEL);
    let b: Uint8Array;
    try {
      b = await folder.readBytes(join(where.modsRel, e.rel));
    } catch {
      r.unreadable++;
      done += e.size;
      continue;
    }
    sliceAt = Date.now();
    if (e.ext === "package") {
      if (!(b[0] === 0x44 && b[1] === 0x42 && b[2] === 0x50 && b[3] === 0x46)) r.broken.push({ e, why: "Not a Sims package (damaged or an unfinished download)" });
    } else if (!(b[0] === 0x50 && b[1] === 0x4b)) r.broken.push({ e, why: "Not a working script file (damaged or an unfinished download)" });
    if ((bySize.get(e.size)?.length ?? 0) > 1) {
      const k = `${e.ext}:${e.size}:${await murmur128(b, alive)}`;
      const list = hashes.get(k);
      if (list) list.push(e);
      else hashes.set(k, [e]);
    }
    done += e.size;
    tell();
  }
  for (const e of zips) {
    if (!alive()) throw new Error(CANCEL);
    let names: string[] | null = null;
    try {
      names = zipNames(await folder.readBytes(join(where.modsRel, e.rel)));
    } catch {
      names = null;
    }
    sliceAt = Date.now();
    const lower = (names ?? []).map((n) => n.toLowerCase());
    const scriptsOnly = lower.length > 0 && lower.every((n) => n.endsWith("/") || /\.(pyc|pyo|py)$/.test(n));
    if (scriptsOnly && e.depth <= 1) r.oldScriptZips.push(e);
    else r.archives.push(e);
    done += e.size;
    tell();
  }
  // Exact copies: keep the oldest (then the one nearest the top of Mods), move the rest.
  const dupeKeys = new Set<string>();
  let n = 0;
  for (const [, list] of hashes) {
    if (list.length > 1) {
      const sorted = list.slice().sort((a, b) => a.modified - b.modified || a.depth - b.depth || (a.rel < b.rel ? -1 : 1));
      r.dupes.push({ size: sorted[0]!.size, keep: sorted[0]!, extra: sorted.slice(1) });
      for (const e of list) dupeKeys.add(e.rel);
    }
    if ((++n & 63) === 0) await breathe();
  }
  r.dupes.sort((a, b) => b.size * b.extra.length - a.size * a.extra.length);
  // Same name, different contents (or too big to compare): left for the person to choose.
  for (const g of base.sameName) {
    const files = g.files.filter((e) => !dupeKeys.has(e.rel));
    const rest = files.length > 1 ? files : [];
    if (rest.length > 1) r.sameName.push({ ...g, files: rest });
  }
  return r;
}

// ───────────────────────── the App ─────────────────────────

export default function Sims4ModChecker() {
  const { width } = useViewport();
  const narrow = width < 640;
  const [folder, setFolder] = useState<Folder | null>(null);
  const [savedId, setSavedId] = useStorage<string>("folder", "");
  const [where, setWhere] = useState<Where | null>(null);
  const [tab, setTab] = useStorage<string>("tab", "check");
  const [phase, setPhase] = useState<"pick" | "scan" | "results">("pick");
  const [progress, setProgress] = useState<Progress | null>(null);
  const [checking, setChecking] = useState<Progress | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState("");
  const [undo, setUndo] = useStorage<UndoBatch[]>("undo", []);
  const [bisect, setBisect] = useStorage<Bisect>("bisect", NO_BISECT);
  const [confirm, setConfirm] = useState<{ title: string; body: string; run: () => void } | null>(null);
  const runId = useRef(0);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const all = await stella.folders();
        const f = all.find((x) => x.id === savedId) ?? null;
        if (!live || !f) return;
        const w = await locate(f);
        if (!live || !w) return;
        setFolder(f);
        setWhere(w);
        if (bisect.active) setTab("test");
        await scan(f, w);
      } catch {
        // Pick again.
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  const canMove = !!where && where.simsRel !== null;
  const modsPath = (rel: string) => join(where?.modsRel ?? "", rel);
  const removedRel = (rel: string) => join(where?.simsRel ?? "", REMOVED, rel);
  const testRel = (rel: string) => join(where?.simsRel ?? "", TESTING, rel);
  const sep = folder?.path && /^[a-z]:\\|^\\\\/i.test(folder.path) ? "\\" : "/";
  const shown = (rel: string) => (folder?.path ? [folder.path, ...join(where?.modsRel ?? "", rel).split("/")].filter(Boolean).join(sep) : rel);

  const choose = async () => {
    setNote("");
    let f: Folder | null = null;
    try {
      f = await stella.pickFolder();
    } catch (error) {
      setNote(errText(error));
      return;
    }
    if (!f) return;
    const w = await locate(f);
    if (!w) {
      setNote(`There's no Mods folder in ${f.name}. Choose "The Sims 4" folder: Documents › Electronic Arts › The Sims 4.`);
      return;
    }
    setFolder(f);
    setWhere(w);
    setSavedId(f.id);
    await scan(f, w);
  };

  const scan = async (f: Folder | null = folder, w: Where | null = where) => {
    if (!f || !w) return;
    const id = ++runId.current;
    const alive = () => runId.current === id;
    setPhase("scan");
    setChecking(null);
    setProgress({ label: "Reading your Mods folder", done: 0, total: 0 });
    try {
      sliceAt = Date.now();
      let last = 0;
      const { entries: found } = await walkMods(f, w.modsRel, alive, (n) => {
        const now = Date.now();
        if (now - last > 150) {
          last = now;
          setProgress({ label: `Reading your Mods folder · ${plural(n, "file", "files")}`, done: 0, total: 0 });
        }
      });
      const quick = await quickReport(f, w, found);
      if (!alive()) return;
      setEntries(found);
      await tick();
      setReport(quick);
      setPhase("results");
      // Then the slower look inside every mod, with its own progress.
      setChecking({ label: "Checking inside each mod", done: 0, total: 1 });
      const full = await contentCheck(f, w, found, quick, alive, (p) => alive() && setChecking(p));
      if (!alive()) return;
      await tick();
      setReport(full);
      setChecking(null);
    } catch (error) {
      if (!alive()) return;
      setChecking(null);
      if ((error as Error)?.message !== CANCEL) {
        setNote(`The check stopped: ${errText(error)}`);
        setPhase(report ? "results" : "pick");
      }
    }
  };

  const stopChecking = () => {
    runId.current++;
    setChecking(null);
    if (phase === "scan") setPhase(report ? "results" : "pick");
  };

  /** Moves files, never over another; returns what moved (for Undo) and what didn't. */
  /** Moves each file, never over another one: `exact` fails when the name is taken, otherwise it gets a " (2)". */
  const moveAll = async (pairs: Move[], label: string, exact = false): Promise<{ moved: Move[]; failed: string[] }> => {
    if (!folder) return { moved: [], failed: [] };
    const moved: Move[] = [];
    const failed: string[] = [];
    for (let i = 0; i < pairs.length; i++) {
      const p = pairs[i]!;
      setBusy(`${label} · ${count(i + 1)} of ${count(pairs.length)}`);
      let to = p.to;
      try {
        const taken = async (p: string) => {
          try {
            return await folder.exists(p);
          } catch {
            return false; // its folder isn't there yet
          }
        };
        if (exact && (await taken(to))) throw new Error(`something named "${to.split("/").pop()}" is already there`);
        for (let k = 2; await taken(to); k++) {
          const dot = p.to.lastIndexOf(".");
          const slash = p.to.lastIndexOf("/");
          to = dot > slash ? `${p.to.slice(0, dot)} (${k})${p.to.slice(dot)}` : `${p.to} (${k})`;
        }
        await folder.move(p.from, to);
        moved.push({ from: p.from, to });
      } catch (error) {
        failed.push(`${p.from.split("/").pop()}: ${errText(error)}`);
      }
    }
    setBusy("");
    return { moved, failed };
  };

  const fix = async (label: string, pairs: Move[]) => {
    const { moved, failed } = await moveAll(pairs, label);
    if (moved.length) setUndo((u) => [{ label, at: Date.now(), moves: moved }, ...u].slice(0, 20));
    setNote(failed.length ? `${plural(failed.length, "file", "files")} couldn't be moved. ${failed[0]}` : "");
    await scan();
  };

  const moveOut = (files: Entry[], label: string) => fix(label, files.map((e) => ({ from: modsPath(e.rel), to: removedRel(e.rel) })));
  const moveUp = (files: Entry[], label: string) =>
    fix(
      label,
      files.map((e) => {
        const first = e.rel.split("/")[0]!;
        return { from: modsPath(e.rel), to: modsPath(join(first, e.name)) };
      }),
    );

  const undoLast = async () => {
    const batch = undo[0];
    if (!batch) return;
    const { moved, failed } = await moveAll(batch.moves.map((m) => ({ from: m.to, to: m.from })), "Putting back");
    setUndo((u) => u.slice(1));
    setNote(failed.length ? `${plural(failed.length, "file", "files")} couldn't go back. ${failed[0]}` : moved.length ? `Put back ${plural(moved.length, "file", "files")}.` : "");
    await scan();
  };

  // ── 50/50 test ──

  const units = async (rel: string): Promise<string[]> => {
    if (!folder) return [];
    const list = await folder.list(modsPath(rel), { max: 50000 });
    return list.filter((e) => !(e.kind === "file" && /^(resource\.cfg|desktop\.ini|thumbs\.db)$/i.test(e.name))).map((e) => (where?.modsRel ? e.path.slice(where.modsRel.length + 1) : e.path));
  };

  /**
   * Once a test is over: clears folders left empty in the test folder (a folder whose files went back one by
   * one), and the test folder itself once nothing is in it. Returns how many files are still in it. Never
   * during a test, when an empty folder there can be one of the mods taken out.
   */
  const tidyTest = async (): Promise<number> => {
    if (!folder) return 0;
    const root = testRel("");
    let items: Array<{ path: string; kind: string }>;
    try {
      items = await folder.list(root, { recursive: true, hidden: true, max: 50000 });
    } catch {
      return 0; // no test folder
    }
    const full = new Set<string>();
    let files = 0;
    for (let i = 0; i < items.length; i++) {
      const e = items[i]!;
      if (e.kind === "file") {
        files++;
        for (let d = dirOf(e.path); d.length > root.length; d = dirOf(d)) {
          if (full.has(d)) break;
          full.add(d);
        }
      }
      if ((i & 63) === 63) await breathe();
    }
    try {
      if (!files) await folder.remove(root);
      else
        for (const e of items) {
          // An empty folder whose parent holds files: the top of an empty branch.
          if (e.kind === "folder" && !full.has(e.path) && (dirOf(e.path) === root || full.has(dirOf(e.path)))) await folder.remove(e.path);
        }
    } catch {
      // An empty folder left behind does no harm.
    }
    return files;
  };

  /** Puts the mods so that exactly `wantOut` are in the test folder. */
  const arrange = async (b: Bisect, wantOut: string[]): Promise<Bisect | null> => {
    const want = new Set(wantOut);
    // What's gone from the test folder (deleted by hand, say) has nothing to bring back.
    const gone = new Set<string>();
    for (const p of b.out) if (!want.has(p) && !(await folder?.stat(testRel(p)).catch(() => null))) gone.add(p);
    const back = b.out.filter((p) => !want.has(p) && !gone.has(p));
    const go = wantOut.filter((p) => !b.out.includes(p));
    let out = b.out.filter((p) => !gone.has(p));
    const moves1 = await moveAll(back.map((p) => ({ from: testRel(p), to: modsPath(p) })), "Putting mods back");
    out = out.filter((p) => !moves1.moved.some((m) => m.from === testRel(p)));
    // Exact names, so each one can come back to where it was.
    const moves2 = await moveAll(go.map((p) => ({ from: modsPath(p), to: testRel(p) })), "Moving mods out", true);
    for (const m of moves2.moved) out.push(m.from.slice((where?.modsRel ? where.modsRel.length + 1 : 0)));
    const failed = [...moves1.failed, ...moves2.failed];
    const next = { ...b, out };
    setBisect(next);
    if (failed.length) {
      setNote(`${plural(failed.length, "item", "items")} couldn't be moved. ${failed[0]}`);
      return null;
    }
    setNote("");
    return next;
  };

  const startBisect = async () => {
    if (await tidyTest()) {
      setNote(`"${TESTING}" beside Mods still holds files from an earlier test. Move them back into Mods first, then start again.`);
      return;
    }
    const all = await units("");
    if (!all.length) {
      setNote("Your Mods folder is empty.");
      return;
    }
    const b: Bisect = { active: true, phase: "allOut", suspects: all, testing: all, cleared: 0, round: 0, out: [] };
    setBisect(b);
    await arrange(b, all);
  };

  const nextRound = async (b: Bisect, suspects: string[], cleared: number) => {
    let s = suspects;
    // One folder left: look inside it.
    while (s.length === 1 && folder) {
      const st = await folder.stat(modsPath(s[0]!)).catch(() => null);
      const inTest = await folder.stat(testRel(s[0]!)).catch(() => null);
      const isFolder = (st ?? inTest)?.kind === "folder";
      if (!isFolder) break;
      const at = st ? s[0]! : null;
      if (!at) {
        // It's out in the test folder: bring it back to look inside.
        const back = await arrange(b, b.out.filter((p) => p !== s[0]));
        if (!back) return;
        b = back;
      }
      const inside = await units(s[0]!);
      if (!inside.length) break;
      s = inside;
    }
    if (s.length === 1) {
      const done = await arrange({ ...b, phase: "found", suspects: s, testing: [], cleared }, []);
      if (done) setBisect({ ...done, phase: "found", suspects: s, testing: [], cleared });
      return;
    }
    const half = s.slice(0, Math.ceil(s.length / 2));
    const next = await arrange({ ...b, phase: "round", suspects: s, testing: half, cleared, round: b.round + 1 }, half);
    if (next) setBisect({ ...next, phase: "round", suspects: s, testing: half, cleared, round: b.round + 1 });
  };

  const answer = async (stillBroken: boolean) => {
    const b = bisect;
    if (b.phase === "allOut") {
      if (stillBroken) {
        const back = await arrange({ ...b, phase: "notMods" }, []);
        if (back) setBisect({ ...back, phase: "notMods" });
        return;
      }
      await nextRound(b, b.suspects, 0);
      return;
    }
    // Still broken: the cause is among the suspects still in Mods. Fixed: among those taken out.
    const inMods = b.suspects.filter((p) => !b.testing.includes(p));
    const next = stillBroken ? inMods : b.testing;
    await nextRound(b, next, b.cleared + (b.suspects.length - next.length));
  };

  const endBisect = async (keepOut?: string) => {
    const b = await arrange(bisect, []);
    if (!b) return;
    await tidyTest();
    if (keepOut) await fix("Moved out the mod the test found", [{ from: modsPath(keepOut), to: removedRel(keepOut) }]);
    setBisect(NO_BISECT);
  };

  // ── screens ──

  const page = (children: unknown) => (
    <Column grow align="center" padding={narrow ? [16, 16, 24, 16] : [28, 32, 32, 32]}>
      <Column gap={20} width="full" maxWidth={760}>
        {children as never}
      </Column>
    </Column>
  );

  if (phase === "pick" || !folder || !where) {
    return page(
      <Column gap={24} padding={[narrow ? 8 : 40, 0, 0, 0]}>
        <Column gap={8}>
          <Text variant="title">Check your Sims 4 mods</Text>
          <Text color="muted">Finds duplicate CC, broken files and mods the game skips, and fixes them without deleting anything.</Text>
        </Column>
        <Row>
          <Button variant="primary" size="large" icon="folder-open" onPress={choose}>Choose The Sims 4 folder</Button>
        </Row>
        {note ? <Text variant="caption" color={calmNote(note) ? "muted" : "warning"}>{note}</Text> : null}
        <Column gap={10} padding={[8, 0, 0, 0]}>
          <Fact icon="folder">{`It's in Documents › Electronic Arts › The Sims 4 (on some PCs, OneDrive › Documents)`}</Fact>
          <Fact icon="undo-2">Files are moved beside Mods, never deleted, and Undo puts them back</Fact>
          <Fact icon="split">A 50/50 test to find the mod that breaks your game</Fact>
          <Fact icon="wifi-off">Works offline, no account</Fact>
        </Column>
      </Column>,
    );
  }

  if (phase === "scan" || !report) {
    return page(
      <Column gap={16} padding={[narrow ? 24 : 80, 0, 0, 0]}>
        <Text variant="title">Checking your mods</Text>
        <Progress />
        <Text variant="caption" color="muted">{progress?.label ?? ""}</Text>
        <Row>
          <Button variant="secondary" onPress={stopChecking}>Cancel</Button>
        </Row>
      </Column>,
    );
  }

  const r = report;
  const problems =
    r.broken.length + r.archives.length + r.scriptDeep.length + r.packageDeep.length + r.dupes.reduce((n, d) => n + d.extra.length, 0) + (r.cfg.noPackages ? 1 : 0);

  const header = (
    <Column gap={12}>
      <Row gap={12} align="center" wrap>
        <Segmented
          value={tab}
          onChange={setTab}
          options={[
            { value: "check", label: "Check" },
            { value: "test", label: bisect.active ? "50/50 test · on" : "50/50 test" },
          ]}
        />
        {narrow ? null : <Spacer />}
        {undo.length ? (
          <Button variant="ghost" icon="undo-2" onPress={undoLast} disabled={!!busy}>
            {`Undo: ${undo[0]!.label.toLowerCase()}`}
          </Button>
        ) : null}
      </Row>
      {busy ? (
        <Column gap={6}>
          <Progress />
          <Text variant="caption" color="muted">{busy}</Text>
        </Column>
      ) : null}
      {note ? <Text variant="caption" color={calmNote(note) ? "muted" : "warning"}>{note}</Text> : null}
    </Column>
  );

  if (tab === "test") {
    return page(
      <Column gap={20}>
        {header}
        <BisectPanel
          bisect={bisect}
          canMove={canMove}
          busy={!!busy}
          testFolder={TESTING}
          onStart={startBisect}
          onAnswer={answer}
          onEnd={endBisect}
        />
      </Column>,
    );
  }

  const section = (key: Kind, title: string, explain: string, files: Entry[], action?: { label: string; run: () => void }, why?: (e: Entry) => string) => (
    <Column key={key} gap={10} padding={[4, 0]}>
      <Row gap={10} align="center" wrap>
        <Text variant="heading" grow>{title}</Text>
        {action && canMove ? (
          <Button variant="secondary" size="small" disabled={!!busy || !!checking} onPress={action.run}>
            {action.label}
          </Button>
        ) : null}
      </Row>
      <Text color="muted">{explain}</Text>
      <FileList files={files} narrow={narrow} why={why} />
    </Column>
  );

  const blocks: unknown[] = [];
  if (r.broken.length) {
    const why = new Map(r.broken.map((b) => [b.e.rel, b.why]));
    blocks.push(
      section(
        "broken",
        `${plural(r.broken.length, "broken file", "broken files")}`,
        "These can't be read by the game and can stop it loading. Download them again if you want them.",
        r.broken.map((b) => b.e),
        { label: "Move them out", run: () => moveOut(r.broken.map((b) => b.e), "Moved broken files") },
        (e) => why.get(e.rel) ?? "",
      ),
    );
  }
  if (r.archives.length) {
    blocks.push(
      section(
        "archive",
        `${plural(r.archives.length, "download isn't", "downloads aren't")} unzipped`,
        "The game can't read mods inside .zip, .rar or .7z files. Right-click each one, choose Extract All, put what comes out in Mods, then move the archive out.",
        r.archives,
        { label: "Move archives out", run: () => moveOut(r.archives, "Moved archives") },
      ),
    );
  }
  if (r.scriptDeep.length) {
    blocks.push(
      section(
        "scriptDeep",
        `${plural(r.scriptDeep.length, "script mod is", "script mods are")} too deep`,
        "Script mods (.ts4script) only load from Mods or one folder inside it. These are deeper, so the game ignores them.",
        r.scriptDeep,
        { label: "Move them up", run: () => moveUp(r.scriptDeep, "Moved script mods up") },
      ),
    );
  }
  if (r.packageDeep.length) {
    blocks.push(
      section(
        "packageDeep",
        `${plural(r.packageDeep.length, "mod is", "mods are")} too deep`,
        `The game reads .package files at most ${r.cfg.depth} folders inside Mods. These are deeper, so they never load.`,
        r.packageDeep,
        { label: "Move them up", run: () => moveUp(r.packageDeep, "Moved mods up") },
      ),
    );
  }
  if (r.dupes.length) {
    const extra = r.dupes.flatMap((d) => d.extra);
    let saved = 0;
    for (const d of r.dupes) saved += d.size * d.extra.length;
    blocks.push(
      <Column key="dupes" gap={10} padding={[4, 0]}>
        <Row gap={10} align="center" wrap>
          <Text variant="heading" grow>{`${plural(extra.length, "exact duplicate", "exact duplicates")}`}</Text>
          {canMove ? (
            <Button variant="secondary" size="small" disabled={!!busy || !!checking} onPress={() => moveOut(extra, "Moved duplicates")}>
              Move duplicates out
            </Button>
          ) : null}
        </Row>
        <Text color="muted">{`The same file is in Mods more than once (${bytes(saved)} of copies). One copy of each stays; the others go to "${REMOVED}".`}</Text>
        <Column gap={8}>
          {r.dupes.slice(0, 6).map((d) => (
            <Column key={d.keep.rel} gap={2}>
              <Row gap={8} align="center">
                <Icon name="check" size={14} color="success" />
                <Text variant="caption" lines={1} grow>{d.keep.rel}</Text>
                <Text variant="caption" color="muted">Keep</Text>
              </Row>
              {d.extra.map((e) => (
                <Row key={e.rel} gap={8} align="center">
                  <Icon name="copy" size={14} color="muted" />
                  <Text variant="caption" color="muted" lines={1} grow>{e.rel}</Text>
                  <Text variant="caption" color="muted">Move out</Text>
                </Row>
              ))}
            </Column>
          ))}
          {r.dupes.length > 6 ? <Text variant="caption" color="muted">{`and ${plural(r.dupes.length - 6, "more set", "more sets")}`}</Text> : null}
        </Column>
      </Column>,
    );
  }
  if (r.cfg.noPackages) {
    blocks.push(
      <Column key="cfg" gap={10} padding={[4, 0]}>
        <Row gap={10} align="center" wrap>
          <Text variant="heading" grow>Resource.cfg loads no CC</Text>
          {canMove ? (
            <Button
              variant="secondary"
              size="small"
              disabled={!!busy}
              onPress={async () => {
                await fix("Replaced Resource.cfg", [{ from: modsPath("Resource.cfg"), to: removedRel("Resource.cfg") }]);
                await folder.writeText(modsPath("Resource.cfg"), STANDARD_CFG);
                await scan();
              }}
            >
              Use the standard one
            </Button>
          ) : null}
        </Row>
        <Text color="muted">The Resource.cfg in Mods doesn't list any .package files, so the game may load no custom content. The standard one reads 5 folders deep.</Text>
      </Column>,
    );
  }

  const fine: unknown[] = [];
  if (r.sameName.length)
    fine.push(
      <Disclosure key="same" title={`${plural(r.sameName.length, "name is", "names are")} used by different files`}>
        <Column gap={10} padding={[8, 0]}>
          <Text color="muted">Usually an old and a new version of one mod. Keep the newer one and move the other out.</Text>
          {r.sameName.slice(0, 30).map((g) => (
            <Column key={g.name} gap={4}>
              <Text weight={600} lines={1}>{g.name}</Text>
              {g.files.map((e) => (
                <Row key={e.rel} gap={8} align="center">
                  <Text variant="caption" color="muted" lines={1} grow>{e.rel}</Text>
                  {narrow ? null : <Text variant="caption" color="muted">{`${bytes(e.size)} · ${dateText(e.modified)}`}</Text>}
                  {canMove ? (
                    <Button variant="ghost" size="small" disabled={!!busy} onPress={() => moveOut([e], `Moved ${e.name} out`)}>
                      Move out
                    </Button>
                  ) : null}
                </Row>
              ))}
            </Column>
          ))}
        </Column>
      </Disclosure>,
    );
  if (r.oldScriptZips.length)
    fine.push(
      <Text key="oldzip" color="muted">{`${plural(r.oldScriptZips.length, "old-style script mod (.zip)", "old-style script mods (.zip)")} found. The game loads these as they are.`}</Text>,
    );
  if (r.other.length)
    fine.push(
      <Disclosure key="other" title={`${plural(r.other.length, "file isn't a mod", "files aren't mods")}`}>
        <Column gap={8} padding={[8, 0]}>
          <Text color="muted">Pictures, readmes and the like. The game ignores them, so they're harmless.</Text>
          <FileList files={r.other} narrow={narrow} />
        </Column>
      </Disclosure>,
    );
  if (r.thumbCache)
    fine.push(
      <Row key="thumb" gap={10} align="center" wrap>
        <Column gap={2} grow>
          <Text weight={600}>Thumbnail cache</Text>
          <Text variant="caption" color="muted">Clearing it fixes CC that shows the wrong picture. The game rebuilds it.</Text>
        </Column>
        <Button
          variant="ghost"
          size="small"
          disabled={!!busy}
          onPress={() =>
            setConfirm({
              title: "Clear the thumbnail cache?",
              body: `localthumbcache.package goes to the ${sep === "\\" ? "Recycle Bin" : "Trash"}. The game makes a fresh one the next time it starts.`,
              run: async () => {
                try {
                  await folder.remove(join(where.simsRel ?? "", "localthumbcache.package"));
                  setNote("Cleared the thumbnail cache.");
                } catch (error) {
                  setNote(errText(error));
                }
                await scan();
              },
            })
          }
        >
          Clear it
        </Button>
      </Row>,
    );
  if (r.exceptions.count)
    fine.push(
      <Text key="exc" variant="caption" color="muted">
        {`The game saved ${plural(r.exceptions.count, "error report", "error reports")} (lastException files in The Sims 4 folder), the newest on ${dateText(r.exceptions.newest)}. If something's broken, the 50/50 test finds the mod behind it.`}
      </Text>,
    );

  return page(
    <Column gap={20}>
      {header}
      <Column gap={6}>
        <Text variant="title">{problems ? plural(problems, "thing to fix", "things to fix") : "Your Mods folder looks good"}</Text>
        <Text color="muted">
          {`${count(r.mods)} CC and mod files, ${plural(r.scripts, "script mod", "script mods")} · ${bytes(r.totalBytes)}`}
        </Text>
        <Text variant="caption" color="muted" lines={2}>{shown("")}</Text>
      </Column>
      {checking ? (
        <Column gap={6}>
          <Progress value={checking.total ? Math.min(1, checking.done / checking.total) : undefined} />
          <Row gap={10} align="center">
            <Text variant="caption" color="muted" grow>{`${checking.label} · ${bytes(checking.done)} of ${bytes(checking.total)}`}</Text>
            <Button variant="ghost" size="small" onPress={stopChecking}>Stop</Button>
          </Row>
        </Column>
      ) : !r.contentChecked ? (
        <Text variant="caption" color="muted">Broken files and duplicates weren't checked (stopped).</Text>
      ) : null}
      {!canMove ? (
        <Row gap={10} align="center" wrap>
          <Text variant="caption" color="warning" grow>To move files out of Mods, choose The Sims 4 folder (the one that holds Mods) instead.</Text>
          <Button variant="secondary" size="small" onPress={choose}>Choose it</Button>
        </Row>
      ) : null}
      {blocks.length ? (
        <Column gap={16}>
          {blocks.map((b, i) => (
            <Column key={i} gap={16}>
              {i ? <Divider /> : null}
              {b as never}
            </Column>
          ))}
        </Column>
      ) : null}
      {fine.length ? (
        <Column gap={12}>
          <Divider />
          {fine as never}
        </Column>
      ) : null}
      {!r.cfg.present ? <Text variant="caption" color="muted">No Resource.cfg in Mods. That's fine: the game makes one when it starts.</Text> : null}
      {r.unreadable ? <Text variant="caption" color="muted">{`${plural(r.unreadable, "file", "files")} couldn't be read (open in another program?) and weren't checked.`}</Text> : null}
      <Row gap={10} wrap>
        <Button variant="secondary" icon="rotate-cw" disabled={!!busy} onPress={() => scan()}>Check again</Button>
        <Button variant="ghost" icon="folder-open" disabled={!!busy} onPress={choose}>Another folder</Button>
      </Row>
      <Modal open={!!confirm} onClose={() => setConfirm(null)} title={confirm?.title ?? ""} size="sm">
        <Column gap={14}>
          <Text>{confirm?.body ?? ""}</Text>
          <Row gap={10} justify="end">
            <Button variant="ghost" onPress={() => setConfirm(null)}>Cancel</Button>
            <Button
              variant="primary"
              onPress={() => {
                const run = confirm?.run;
                setConfirm(null);
                run?.();
              }}
            >
              Clear it
            </Button>
          </Row>
        </Column>
      </Modal>
    </Column>,
  );
}

function FileList({ files, narrow, why }: { files: Entry[]; narrow: boolean; why?: (e: Entry) => string }) {
  const [all, setAll] = useState(false);
  const list = all ? files.slice(0, 500) : files.slice(0, 8);
  return (
    <Column gap={4}>
      {list.map((e) => (
        <Row key={e.rel} gap={8} align="center">
          <Text variant="caption" lines={1} grow>{e.rel}</Text>
          {why ? <Text variant="caption" color="muted" lines={1}>{why(e)}</Text> : narrow ? null : <Text variant="caption" color="muted">{bytes(e.size)}</Text>}
        </Row>
      ))}
      {files.length > list.length ? (
        <Row>
          <Button variant="ghost" size="small" onPress={() => setAll(true)}>{all ? `First 500 of ${count(files.length)}` : `Show all ${count(files.length)}`}</Button>
        </Row>
      ) : null}
    </Column>
  );
}

function BisectPanel(props: {
  bisect: Bisect;
  canMove: boolean;
  busy: boolean;
  testFolder: string;
  onStart: () => void;
  onAnswer: (stillBroken: boolean) => void;
  onEnd: (keepOut?: string) => void;
}) {
  const { bisect: b, canMove, busy } = props;
  if (!canMove)
    return <Text color="muted">The 50/50 test moves mods out of Mods and back, so it needs The Sims 4 folder (the one that holds Mods). Choose it on the Check tab.</Text>;
  if (!b.active)
    return (
      <Column gap={16}>
        <Text variant="title">Find the mod that breaks your game</Text>
        <Text color="muted">
          {`Each round moves half of the suspects to "${props.testFolder}" beside Mods. You play, say whether the problem is still there, and the suspects halve. Even 2,000 mods take about 11 rounds.`}
        </Text>
        <Column gap={8}>
          <Fact icon="gamepad-2">Close The Sims 4 before each step</Fact>
          <Fact icon="undo-2">Put everything back at any time</Fact>
          <Fact icon="save">Your progress is kept if you close Stella</Fact>
        </Column>
        <Row>
          <Button variant="primary" icon="split" disabled={busy} onPress={props.onStart}>Start the test</Button>
        </Row>
      </Column>
    );
  if (b.phase === "notMods")
    return (
      <Column gap={14}>
        <Text variant="title">It isn't your mods</Text>
        <Text color="muted">The problem happened with every mod taken out, so a mod isn't the cause. Everything is back in Mods. Repairing the game in the EA app is a good next step.</Text>
        <Row>
          <Button variant="secondary" onPress={() => props.onEnd()}>Done</Button>
        </Row>
      </Column>
    );
  if (b.phase === "found") {
    const name = b.suspects[0] ?? "";
    return (
      <Column gap={14}>
        <Text variant="title">Found it</Text>
        <Text weight={600} lines={2}>{name}</Text>
        <Text color="muted">The problem comes and goes with this one. Everything else is back in Mods. Look for an update from its creator, or keep it out.</Text>
        <Row gap={10} wrap>
          <Button variant="primary" disabled={busy} onPress={() => props.onEnd(name)}>Move it out</Button>
          <Button variant="secondary" disabled={busy} onPress={() => props.onEnd()}>Keep it</Button>
        </Row>
      </Column>
    );
  }
  const left = b.suspects.length;
  const rounds = Math.max(1, Math.ceil(Math.log2(Math.max(2, left))));
  return (
    <Column gap={16}>
      <Text variant="title">{b.phase === "allOut" ? "First, every mod is out" : `Round ${b.round}`}</Text>
      <Text color="muted">
        {b.phase === "allOut"
          ? `All your mods are in "${props.testFolder}" for now.`
          : `${plural(b.testing.length, "suspect is", "suspects are")} out of Mods; ${plural(left - b.testing.length, "is", "are")} still in. About ${plural(rounds, "round", "rounds")} to go.`}
      </Text>
      <Column gap={6}>
        <Text>1. Start The Sims 4 and do what shows the problem.</Text>
        <Text>2. Quit the game, then answer here.</Text>
      </Column>
      <Row gap={10} wrap>
        <Button variant="primary" disabled={busy} onPress={() => props.onAnswer(true)}>Still broken</Button>
        <Button variant="secondary" disabled={busy} onPress={() => props.onAnswer(false)}>Works now</Button>
      </Row>
      <Divider />
      <Row>
        <Button variant="ghost" icon="undo-2" disabled={busy} onPress={() => props.onEnd()}>Put everything back and stop</Button>
      </Row>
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