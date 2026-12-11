import { useState, useEffect, useMemo, useRef, memo, Column, Row, Text, Button, Progress, Pressable, Icon, List, TextField, Checkbox, Select, Segmented, Divider, Scroll, Modal, useViewport, useStorage, stella } from "@stella/view";
import type { Folder, FolderEntry } from "@stella/view";

// ---------- rules ----------
type Pos = "start" | "end" | "replace";
type Rule =
  | { id: string; kind: "replace"; on: boolean; find: string; replace: string; regex: boolean; matchCase: boolean }
  | { id: string; kind: "add"; on: boolean; prefix: string; suffix: string }
  | { id: string; kind: "number"; on: boolean; position: Pos; start: string; step: string; pad: string; sep: string }
  | { id: string; kind: "case"; on: boolean; mode: string }
  | { id: string; kind: "remove"; on: boolean; mode: string; count: string; from: string; chars: string }
  | { id: string; kind: "date"; on: boolean; source: string; format: string; position: Pos; sep: string }
  | { id: string; kind: "ext"; on: boolean; mode: string; value: string };
type Kind = Rule["kind"];

const KINDS: { kind: Kind; label: string; icon: string }[] = [
  { kind: "replace", label: "Replace text", icon: "replace" },
  { kind: "add", label: "Add text", icon: "text-cursor-input" },
  { kind: "number", label: "Numbers", icon: "list-ordered" },
  { kind: "case", label: "Change case", icon: "case-sensitive" },
  { kind: "remove", label: "Remove", icon: "eraser" },
  { kind: "date", label: "Date", icon: "calendar" },
  { kind: "ext", label: "Extension", icon: "file-type" },
];
const kindLabel = (k: Kind) => KINDS.find((x) => x.kind === k)!.label;

let idSeq = 0;
const newId = () => `r${Date.now().toString(36)}${(idSeq++).toString(36)}`;
function newRule(kind: Kind): Rule {
  const id = newId();
  switch (kind) {
    case "replace":
      return { id, kind, on: true, find: "", replace: "", regex: false, matchCase: false };
    case "add":
      return { id, kind, on: true, prefix: "", suffix: "" };
    case "number":
      return { id, kind, on: true, position: "end", start: "1", step: "1", pad: "3", sep: " " };
    case "case":
      return { id, kind, on: true, mode: "title" };
    case "remove":
      return { id, kind, on: true, mode: "spaces", count: "1", from: "1", chars: "" };
    case "date":
      return { id, kind, on: true, source: "modified", format: "YYYY-MM-DD", position: "start", sep: " " };
    case "ext":
      return { id, kind, on: true, mode: "lower", value: "" };
  }
}

const int = (s: string, d: number) => {
  const n = parseInt(String(s).trim(), 10);
  return Number.isFinite(n) ? n : d;
};
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pad2 = (n: number) => (n < 10 ? "0" : "") + n;
function fmtDate(ms: number, format: string): string {
  const d = new Date(ms);
  const Y = String(d.getFullYear());
  const M = pad2(d.getMonth() + 1);
  const D = pad2(d.getDate());
  const h = pad2(d.getHours());
  const m = pad2(d.getMinutes());
  const s = pad2(d.getSeconds());
  switch (format) {
    case "YYYYMMDD":
      return Y + M + D;
    case "YYYY-MM-DD HH-mm-ss":
      return `${Y}-${M}-${D} ${h}-${m}-${s}`;
    case "YYYYMMDD_HHmmss":
      return `${Y}${M}${D}_${h}${m}${s}`;
    case "DD-MM-YYYY":
      return `${D}-${M}-${Y}`;
    case "MM-DD-YYYY":
      return `${M}-${D}-${Y}`;
    case "YYYY-MM":
      return `${Y}-${M}`;
    default:
      return `${Y}-${M}-${D}`;
  }
}
const SEPARATORS = " _-.([";
function titleCase(s: string): string {
  let out = "";
  let up = true;
  for (const ch of s.toLowerCase()) {
    out += up ? ch.toUpperCase() : ch;
    up = SEPARATORS.includes(ch);
  }
  return out;
}
function sentenceCase(s: string): string {
  const lower = s.toLowerCase();
  for (let i = 0; i < lower.length; i++) {
    const ch = lower[i];
    if (ch.toUpperCase() !== ch) return lower.slice(0, i) + ch.toUpperCase() + lower.slice(i + 1);
    if (/[0-9]/.test(ch)) return lower;
  }
  return lower;
}
function placed(base: string, piece: string, position: Pos, sep: string): string {
  if (position === "replace") return piece;
  if (!base) return piece;
  return position === "start" ? piece + sep + base : base + sep + piece;
}

type Compiled = { rule: Rule; re?: RegExp; error?: string };
function compile(rules: Rule[]): Compiled[] {
  return rules
    .filter((r) => r.on)
    .map((rule) => {
      if (rule.kind !== "replace" || !rule.find) return { rule };
      try {
        const flags = "g" + (rule.matchCase ? "" : "i");
        return { rule, re: new RegExp(rule.regex ? rule.find : escapeRe(rule.find), flags) };
      } catch (e) {
        return { rule, error: "That pattern isn't valid" };
      }
    });
}

type FileRow = { path: string; dir: string; name: string; size: number; modified: number; created: number; nat: string; dirNat: string };
/** A key that sorts "img 2" before "img 10" with a plain string compare (digit runs padded). */
const natKey = (s: string) => s.toLowerCase().replace(/\d+/g, (m) => (m.length >= 16 ? m : "0".repeat(16 - m.length) + m));
/** Lets the screen breathe between slices of a long job (a view may compute ~100 ms at a time). */
const breathe = () => new Promise<void>((r) => setTimeout(r, 0));
/** A clock for long loops: `await pace()` yields once ~10 ms of work has gone by (views stop past 100 ms without waiting). */
const pacer = () => {
  let since = Date.now();
  return async (): Promise<boolean> => {
    if (Date.now() - since < 10) return false;
    await breathe();
    since = Date.now();
    return true;
  };
};
const SHOW_MAX = 2000;
const NO_RULES: Rule[] = [];
/** The most files one batch takes (a folder with more is refused before anything is shown). */
const MAX_FILES = 10_000;
function splitName(name: string, keepExt: boolean): [string, string] {
  if (!keepExt) return [name, ""];
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return [name, ""];
  return [name.slice(0, dot), name.slice(dot)];
}
function applyRules(f: FileRow, index: number, compiled: Compiled[], keepExt: boolean): string {
  let [base, ext] = splitName(f.name, keepExt);
  for (const c of compiled) {
    const r = c.rule;
    switch (r.kind) {
      case "replace":
        if (c.re) {
          c.re.lastIndex = 0;
          base = r.regex ? base.replace(c.re, r.replace) : base.replace(c.re, () => r.replace);
        }
        break;
      case "add":
        base = r.prefix + base + r.suffix;
        break;
      case "number": {
        const n = int(r.start, 1) + index * int(r.step, 1);
        const digits = String(Math.abs(n));
        const p = Math.max(0, Math.min(12, int(r.pad, 0)));
        const num = (n < 0 ? "-" : "") + (digits.length < p ? "0".repeat(p - digits.length) + digits : digits);
        base = placed(base, num, r.position, r.sep);
        break;
      }
      case "case":
        base = r.mode === "lower" ? base.toLowerCase() : r.mode === "upper" ? base.toUpperCase() : r.mode === "sentence" ? sentenceCase(base) : titleCase(base);
        break;
      case "remove": {
        const chars = Array.from(base);
        if (r.mode === "first") base = chars.slice(Math.max(0, int(r.count, 0))).join("");
        else if (r.mode === "last") base = chars.slice(0, Math.max(0, chars.length - Math.max(0, int(r.count, 0)))).join("");
        else if (r.mode === "range") {
          const from = Math.max(1, int(r.from, 1)) - 1;
          base = chars.slice(0, from).join("") + chars.slice(from + Math.max(0, int(r.count, 0))).join("");
        } else if (r.mode === "chars") {
          if (r.chars) base = chars.filter((ch) => !r.chars.includes(ch)).join("");
        } else if (r.mode === "digits") base = base.replace(/[0-9]/g, "");
        else if (r.mode === "brackets") base = base.replace(/\s*[\[(][^\])]*[\])]\s*/g, " ");
        if (r.mode === "spaces" || r.mode === "brackets") base = base.replace(/[ \t]+/g, " ").trim();
        break;
      }
      case "date": {
        const ms = r.source === "created" && f.created ? f.created : f.modified;
        base = placed(base, fmtDate(ms, r.format), r.position, r.sep);
        break;
      }
      case "ext":
        if (keepExt) {
          if (r.mode === "lower") ext = ext.toLowerCase();
          else if (r.mode === "upper") ext = ext.toUpperCase();
          else if (r.mode === "remove") ext = "";
          else if (r.mode === "set") {
            const v = r.value.trim().replace(/^\.+/, "");
            ext = v ? "." + v : "";
          }
        }
        break;
    }
  }
  return base + ext;
}

// ---------- checks ----------
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[<>:"\/\\|?*\u0000-\u001f]/;
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;
function nameProblem(name: string): string {
  if (!name || name === "." || name === "..") return "Empty name";
  const bad = name.match(BAD_CHARS);
  if (bad) return bad[0] < " " ? "Has a control character" : `Has ${bad[0]}, which Windows doesn't allow`;
  if (RESERVED.test(name)) return "A name Windows reserves";
  if (/[. ]$/.test(name)) return "Ends with a dot or space";
  if (name.length > 255) return "Longer than 255 characters";
  return "";
}

type Preview = { f: FileRow; next: string; problem: string; changed: boolean; skipped: boolean; target: string };

function globRe(pattern: string): RegExp | null {
  const parts = pattern
    .split(/[,;]/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return null;
  const alts = parts.map((p) => (/[*?]/.test(p) ? "^" + escapeRe(p).replace(/\\\*/g, ".*").replace(/\\\?/g, ".") + "$" : escapeRe(p)));
  return new RegExp(alts.join("|"), "i");
}

// ---------- the journal ----------
type Move = { from: string; to: string };
type Batch = { folderId: string; folderPath: string; folderName: string; at: number; moves: Move[]; stuck: Move[] };

const isWindowsPath = (p?: string) => !!p && (/^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\"));
const join = (dir: string, name: string) => (dir ? dir + "/" + name : name);
const errText = (e: unknown) => {
  const m = e instanceof Error ? e.message : String(e);
  if (/EBUSY|being used|in use|locked/i.test(m)) return "In use by another program";
  if (/already exists/i.test(m)) return "A file with that name appeared";
  if (/Nothing is at/i.test(m)) return "The file isn't there anymore";
  if (/won't let/i.test(m)) return "No permission";
  return m.replace(/\bview's\b/g, "this app's");
};

/** Runs renames safely: names other files in the batch still hold go through a temporary name first. */
async function runMoves(folder: Folder, moves: Move[], onProgress: (done: number) => void, cancelled: () => boolean): Promise<{ done: Move[]; failed: { move: Move; why: string }[]; stuck: Move[] }> {
  const holders = new Set(moves.map((m) => m.from.toLowerCase()));
  const tag = Math.random().toString(36).slice(2, 8);
  const viaTemp: { move: Move; temp: string }[] = [];
  const direct: Move[] = [];
  moves.forEach((m, i) => {
    if (holders.has(m.to.toLowerCase())) {
      const dir = m.from.includes("/") ? m.from.slice(0, m.from.lastIndexOf("/")) : "";
      viaTemp.push({ move: m, temp: join(dir, `~stella-rename-${tag}-${i}.tmp`) });
    } else direct.push(m);
  });
  const done: Move[] = [];
  const failed: { move: Move; why: string }[] = [];
  const stuck: Move[] = [];
  let count = 0;
  const tick = () => {
    count++;
    if (count % 25 === 0 || count === moves.length) onProgress(count);
  };
  const parallel = async <T,>(items: T[], fn: (item: T) => Promise<void>, stopOnCancel: boolean) => {
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        if (stopOnCancel && cancelled()) return;
        const item = items[next++];
        await fn(item);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  };
  // 1. out of the way
  const parked: { move: Move; temp: string }[] = [];
  await parallel(
    viaTemp,
    async (v) => {
      try {
        await folder.move(v.move.from, v.temp);
        parked.push(v);
      } catch (e) {
        failed.push({ move: v.move, why: errText(e) });
        tick();
      }
    },
    true,
  );
  // 2. straight renames
  await parallel(
    direct,
    async (m) => {
      try {
        await folder.move(m.from, m.to);
        done.push(m);
      } catch (e) {
        failed.push({ move: m, why: errText(e) });
      }
      tick();
    },
    true,
  );
  // 3. parked files always reach a name, even after Cancel
  await parallel(
    parked,
    async (v) => {
      try {
        await folder.move(v.temp, v.move.to);
        done.push(v.move);
      } catch (e) {
        try {
          await folder.move(v.temp, v.move.from);
          failed.push({ move: v.move, why: errText(e) });
        } catch {
          stuck.push({ from: v.move.from, to: v.temp });
          failed.push({ move: v.move, why: `Left as ${v.temp}` });
        }
      }
      tick();
    },
    false,
  );
  onProgress(moves.length);
  return { done, failed, stuck };
}

// ---------- rows ----------
const PreviewRow = memo(function PreviewRow(props: { p: Preview; next: string; problem: string; skipped: boolean; showDir: boolean; onToggle: (path: string) => void }) {
  const p = { ...props.p, next: props.next, problem: props.problem, skipped: props.skipped, changed: !props.skipped && props.next !== props.p.f.name };
  const icon = p.skipped ? "circle-slash" : p.problem ? "triangle-alert" : p.changed ? "arrow-right" : "minus";
  const color = p.skipped ? "muted" : p.problem ? "danger" : p.changed ? "accent" : "muted";
  return (
    <Pressable radius="sm" hoverBackground="subtle" onPress={() => props.onToggle(p.f.path)} tooltip={p.skipped ? "Include this file" : "Leave this file out"}>
      <Row gap={10} padding={[7, 8]} align="center" opacity={p.skipped ? 0.5 : 1}>
        <Icon name={icon} size={14} color={color} />
        <Column grow gap={2}>
          <Text size="sm" color="muted" lines={1} strike={p.changed && !p.skipped && !p.problem}>
            {props.showDir && p.f.dir ? p.f.dir + "/" : ""}
            {p.f.name}
          </Text>
          <Text lines={1} weight={p.changed ? 500 : 400} color={p.problem && !p.skipped ? "danger" : p.changed ? "text" : "muted"}>
            {p.skipped ? "Left out" : p.changed ? p.next : "No change"}
          </Text>
          {p.problem && !p.skipped ? (
            <Text size="xs" color="danger">
              {p.problem}
            </Text>
          ) : null}
        </Column>
      </Row>
    </Pressable>
  );
});

// ---------- the app ----------
export default function BulkFileRenamer() {
  const vp = useViewport();
  // the folder's handle lives in a ref (its methods don't survive being stored as state); state keeps its plain facts
  const folderRef = useRef<Folder | null>(null);
  const [folder, setFolderInfo] = useState<{ id: string; name: string; path?: string } | null>(null);
  const setFolder = (f: Folder) => {
    folderRef.current = f;
    setFolderInfo({ id: f.id, name: f.name, path: f.path });
  };
  const handle = async (): Promise<Folder | null> => {
    if (folderRef.current) return folderRef.current;
    if (!folder) return null;
    const f = (await stella.folders().catch(() => [] as Folder[])).find((x) => x.id === folder.id) ?? null;
    folderRef.current = f;
    return f;
  };
  // big lists live in refs (state copies its values on every change, which costs too much for 50,000 files)
  const filesRef = useRef<FileRow[]>([]);
  const takenRef = useRef<Record<string, string[]>>({}); // every name in each folder, lower case
  const [filesVer, setFilesVer] = useState(0);
  const files = filesRef.current;
  const setFiles = (rows: FileRow[]) => {
    filesRef.current = rows;
    setFilesVer((v) => v + 1);
  };
  const setTaken = (names: Record<string, string[]>) => {
    takenRef.current = names;
  };
  const [loading, setLoading] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState("");
  const [tooMany, setTooMany] = useState(0); // files in a folder past MAX_FILES
  const [rules, setRules] = useStorage<Rule[]>("rules", NO_RULES);
  const [keepExt, setKeepExt] = useStorage("keepExt", true);
  const [sub, setSub] = useStorage("subfolders", false);
  const [perFolder, setPerFolder] = useStorage("numberPerFolder", true);
  const [order, setOrder] = useStorage("order", "name");
  const [filter, setFilter] = useState("");
  const [left, setLeft] = useState<Record<string, boolean>>({});
  const [onlyChanges, setOnlyChanges] = useState(false);
  const [last, setLast] = useStorage<Batch | null>("lastBatch", null);
  const [run, setRun] = useState<{ label: string; done: number; total: number } | null>(null);
  const [result, setResult] = useState<{ text: string; failed: { move: Move; why: string }[] } | null>(null);
  const [confirm, setConfirm] = useState(false);
  const cancelRef = useRef(false);

  const win = isWindowsPath(folder?.path);

  async function load(f: Folder, withSub: boolean) {
    setLoading(true);
    setError("");
    setLeft({});
    setTooMany(0);
    try {
      const entries: FolderEntry[] = await f.list("", { recursive: withSub, max: 50_000, hidden: true });
      const rows: FileRow[] = [];
      const names: Record<string, string[]> = {};
      const dirNats: Record<string, string> = {};
      const pace = pacer();
      for (let i = 0; i < entries.length; i++) {
        if (i % 50 === 0) await pace();
        const e = entries[i];
        const dir = e.path.includes("/") ? e.path.slice(0, e.path.lastIndexOf("/")) : "";
        (names[dir] ?? (names[dir] = [])).push(e.name.toLowerCase());
        if (e.kind === "file" && !e.name.startsWith(".") && !/(^|\/)\./.test(dir)) {
          const dirNat = dirNats[dir] ?? (dirNats[dir] = natKey(dir));
          rows.push({ path: e.path, dir, name: e.name, size: e.size, modified: e.modified, created: e.created ?? 0, nat: natKey(e.name), dirNat });
        }
      }
      if (rows.length > MAX_FILES) {
        // past this the preview can't stay responsive: say so instead of freezing
        setTaken({});
        setFiles([]);
        setTooMany(rows.length);
        return;
      }
      setTaken(names);
      setFiles(rows);
      setTruncated(entries.length >= 50_000);
    } catch (e) {
      setError(errText(e));
      setFiles([]);
    } finally {
      setLoading(false);
    }
  }

  // the folder of the last batch comes back after a restart, so Undo still works
  useEffect(() => {
    if (folder || !last) return;
    stella
      .folders()
      .then((list) => {
        const f = list.find((x) => x.id === last.folderId) ?? list.find((x) => x.path && x.path === last.folderPath);
        if (f && !folderRef.current) {
          setFolder(f);
          load(f, sub);
        }
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (folder && !folderRef.current && !files.length) handle().then((f) => f && load(f, sub));
  }, [folder]);

  const pick = async () => {
    setError("");
    try {
      const f = await stella.pickFolder();
      if (!f) return;
      setFolder(f);
      setResult(null);
      await load(f, sub);
    } catch (e) {
      setError(errText(e));
    }
  };

  // ---------- preview ----------
  // keyed by content: a stored value can come back as a new array on every render
  const rulesKey = JSON.stringify(rules ?? NO_RULES);
  const compiled = useMemo(() => compile(rules ?? NO_RULES), [rulesKey]);
  const pvRef = useRef<{ items: Preview[]; ready: Preview[] }>({ items: [], ready: [] });
  const orderRef = useRef<{ key: string; idx: number[] }>({ key: "", idx: [] });
  const slotsRef = useRef<{ ver: number; slots: Preview[]; inBatch: Set<string>; taken: Map<string, Set<string>> }>({ ver: -1, slots: [], inBatch: new Set(), taken: new Map() });
  const [pv, setPvMeta] = useState<{ ver: number; problems: number; busy: boolean }>({ ver: 0, problems: 0, busy: false });
  const pvGen = useRef(0);
  useEffect(() => {
    const gen = ++pvGen.current;
    const stale = () => gen !== pvGen.current;
    (async () => {
      const pace = pacer();
      const files = filesRef.current;
      const taken = takenRef.current;
      if (files.length > 1000) setPvMeta((p) => ({ ...p, busy: true }));
      // the order only changes with the files, the order setting or the filter: keep it between edits
      const orderKey = filesVer + "|" + order + "|" + filter;
      if (orderRef.current.key !== orderKey) {
        const re = globRe(filter);
        const pad = (n: number) => {
          const s = String(Math.max(0, Math.round(n)));
          return s.length >= 16 ? s : "0".repeat(16 - s.length) + s;
        };
        // one plain string per file sorts them natively: folder, then the chosen order, then name
        const keys: string[] = [];
        for (let i = 0; i < files.length; i++) {
          if (i % 50 === 0 && (await pace()) && stale()) return;
          const f = files[i];
          if (re && !re.test(f.name)) continue;
          const k = order === "modified" ? pad(f.modified) : order === "size" ? pad(f.size) : "";
          keys.push(f.dirNat + "\u0001" + k + "\u0001" + f.nat + "\u0001" + i);
        }
        await breathe();
        if (stale()) return;
        keys.sort();
        await breathe();
        if (stale()) return;
        const idx: number[] = new Array(keys.length);
        for (let j = 0; j < keys.length; j++) {
          if (j % 50 === 0 && (await pace()) && stale()) return;
          idx[j] = Number(keys[j].slice(keys[j].lastIndexOf("\u0001") + 1));
        }
        orderRef.current = { key: orderKey, idx };
      }
      // one record per file, kept and updated in place
      if (slotsRef.current.ver !== filesVer) {
        const slots: Preview[] = new Array(files.length);
        const inBatch = new Set<string>();
        for (let i = 0; i < files.length; i++) {
          if (i % 50 === 0 && (await pace()) && stale()) return;
          slots[i] = { f: files[i], next: files[i].name, problem: "", changed: false, skipped: false, target: "" };
          inBatch.add(files[i].path.toLowerCase());
        }
        const takenSets = new Map<string, Set<string>>();
        for (const dir of Object.keys(taken)) {
          const set = new Set<string>();
          const list = taken[dir];
          for (let i = 0; i < list.length; i++) {
            if (i % 50 === 0 && (await pace()) && stale()) return;
            set.add(list[i]);
          }
          takenSets.set(dir, set);
        }
        slotsRef.current = { ver: filesVer, slots, inBatch, taken: takenSets };
      }
      const { idx } = orderRef.current;
      const { slots, inBatch, taken: takenSets } = slotsRef.current;
      const counters: Record<string, number> = {};
      let n = 0;
      const out: Preview[] = new Array(idx.length);
      for (let j = 0; j < idx.length; j++) {
        if (j % 50 === 0 && (await pace()) && stale()) return;
        const p = slots[idx[j]];
        const f = p.f;
        out[j] = p;
        p.skipped = !!left[f.path];
        if (p.skipped) {
          p.next = f.name;
          p.problem = "";
          p.changed = false;
          p.target = f.path.toLowerCase();
          continue;
        }
        const index = sub && perFolder ? (counters[f.dir] = (counters[f.dir] ?? -1) + 1) : n++;
        const next = applyRules(f, index, compiled, keepExt);
        p.next = next;
        p.changed = next !== f.name;
        p.problem = p.changed ? nameProblem(next) : "";
        p.target = p.changed && !p.problem ? join(f.dir, next).toLowerCase() : f.path.toLowerCase();
      }
      // the names each folder will hold, to find clashes
      const finalCount = new Map<string, number>();
      for (let j = 0; j < out.length; j++) {
        if (j % 50 === 0 && (await pace()) && stale()) return;
        const k = out[j].target;
        finalCount.set(k, (finalCount.get(k) ?? 0) + 1);
      }
      const ready: Preview[] = [];
      let problems = 0;
      for (let j = 0; j < out.length; j++) {
        if (j % 50 === 0 && (await pace()) && stale()) return;
        const p = out[j];
        if (p.changed && !p.problem) {
          if ((finalCount.get(p.target) ?? 0) > 1) p.problem = "Same as another new name";
          else if (!inBatch.has(p.target)) {
            // a file or folder outside the batch already has this name (case-insensitive, as on Windows and Mac)
            const set = takenSets.get(p.f.dir);
            if (set && set.has(p.next.toLowerCase())) p.problem = "A file or folder already has this name";
          }
        }
        if (p.problem && !p.skipped) problems++;
        else if (p.changed && !p.skipped) ready.push(p);
      }
      if (stale()) return;
      pvRef.current = { items: out, ready };
      setPvMeta((p) => ({ ver: p.ver + 1, problems, busy: false }));
    })();
  }, [filesVer, compiled, keepExt, sub, perFolder, order, filter, left]);
  const preview = pvRef.current.items;
  const ready = pvRef.current.ready;
  const problems = pv.problems;
  const shown = useMemo(() => (onlyChanges ? preview.filter((p) => p.changed || p.problem) : preview), [pv.ver, onlyChanges]);
  const shownList = useMemo(() => (shown.length > SHOW_MAX ? shown.slice(0, SHOW_MAX) : shown), [shown]);
  const ruleErrors: Record<string, string> = {};
  for (const c of compiled) if (c.error) ruleErrors[c.rule.id] = c.error;

  // ---------- run ----------
  const go = async () => {
    const folder = await handle();
    if (!folder) return;
    setConfirm(false);
    const moves: Move[] = ready.map((p) => ({ from: p.f.path, to: join(p.f.dir, p.next) }));
    cancelRef.current = false;
    setResult(null);
    setRun({ label: "Renaming", done: 0, total: moves.length });
    const r = await runMoves(
      folder,
      moves,
      (done) => setRun({ label: "Renaming", done, total: moves.length }),
      () => cancelRef.current,
    );
    setLast({ folderId: folder.id, folderPath: folder.path ?? "", folderName: folder.name, at: Date.now(), moves: r.done, stuck: r.stuck });
    setRun(null);
    const skippedByCancel = moves.length - r.done.length - r.failed.length;
    setResult({
      text: `Renamed ${r.done.length.toLocaleString()} ${r.done.length === 1 ? "file" : "files"}${r.failed.length ? ` · ${r.failed.length.toLocaleString()} couldn't be renamed` : ""}${skippedByCancel > 0 ? ` · ${skippedByCancel.toLocaleString()} left as they were` : ""}.`,
      failed: r.failed,
    });
    await load(folder, sub);
  };

  const undo = async () => {
    if (!last) return;
    const current = await handle();
    let f = current && (current.id === last.folderId || (current.path && current.path === last.folderPath)) ? current : null;
    if (!f) {
      try {
        f = (await stella.folders()).find((x) => x.id === last.folderId) ?? null;
      } catch {
        f = null;
      }
    }
    if (!f) {
      setError(`Pick “${last.folderName}” again to undo.`);
      const picked = await stella.pickFolder().catch(() => null);
      if (!picked) return;
      if (last.folderPath && picked.path && picked.path !== last.folderPath) {
        setError(`That's a different folder. The last rename was in ${last.folderPath}.`);
        return;
      }
      f = picked;
      setError("");
    }
    if (f !== current) setFolder(f);
    const back: Move[] = [...last.stuck.map((m) => ({ from: m.to, to: m.from })), ...last.moves.map((m) => ({ from: m.to, to: m.from }))];
    cancelRef.current = false;
    setResult(null);
    setRun({ label: "Undoing", done: 0, total: back.length });
    const r = await runMoves(
      f,
      back,
      (done) => setRun({ label: "Undoing", done, total: back.length }),
      () => cancelRef.current,
    );
    setRun(null);
    // what couldn't go back stays undoable
    const doneSet = new Set(r.done.map((m) => m.from));
    const remaining = last.moves.filter((m) => !doneSet.has(m.to));
    setLast(remaining.length || r.stuck.length ? { ...last, moves: remaining, stuck: r.stuck } : null);
    setResult({ text: `Put back ${r.done.length.toLocaleString()} ${r.done.length === 1 ? "name" : "names"}${r.failed.length ? ` · ${r.failed.length.toLocaleString()} couldn't be put back` : ""}.`, failed: r.failed });
    await load(f, sub);
  };

  // ---------- rule editing ----------
  const update = (id: string, patch: Record<string, unknown>) => setRules((list) => list.map((r) => (r.id === id ? ({ ...r, ...patch } as Rule) : r)));
  const moveRule = (id: string, by: number) =>
    setRules((list) => {
      const i = list.findIndex((r) => r.id === id);
      const j = i + by;
      if (i < 0 || j < 0 || j >= list.length) return list;
      const copy = [...list];
      const [r] = copy.splice(i, 1);
      copy.splice(j, 0, r);
      return copy;
    });
  const removeRule = (id: string) => setRules((list) => list.filter((r) => r.id !== id));
  const addRule = (kind: Kind) => setRules((list) => [...list, newRule(kind)]);

  const toggle = (path: string) => setLeft((m) => ({ ...m, [path]: !m[path] }));

  const wide = vp.width >= 760;
  const pad = wide ? 24 : 16;
  const busy = !!run;
  const lastWhen = last ? new Date(last.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
  const undoCount = last ? last.moves.length + last.stuck.length : 0;

  const undoLine =
    last && undoCount ? (
      <Row gap={10} align="center">
        <Icon name="history" size={16} color="muted" />
        <Text color="muted" grow size="sm">
          Last rename: {undoCount.toLocaleString()} {undoCount === 1 ? "file" : "files"} in {last.folderName} · {lastWhen}
        </Text>
        <Button variant="secondary" size="small" icon="undo-2" onPress={undo} disabled={busy}>
          Undo
        </Button>
      </Row>
    ) : null;

  // ---------- first screen ----------
  if (!folder) {
    return (
      <Column height={vp.height} align="center" justify="center" padding={24}>
        <Column gap={24} maxWidth={520} width="full">
          <Column gap={8}>
            <Text variant="title">Rename many files at once</Text>
            <Text color="muted">Pick a folder, stack simple rules, and check every new name before anything changes.</Text>
          </Column>
          <Row>
            <Button variant="primary" size="large" icon="folder-open" onPress={pick}>
              Pick a folder
            </Button>
          </Row>
          {error ? <Text color="danger">{error}</Text> : null}
          <Column gap={10}>
            {[
              ["eye", "See every new name before renaming"],
              ["undo-2", "Undo the whole batch, even after a restart"],
              ["shield-check", "Catches clashes and names Windows won't accept"],
            ].map(([icon, text]) => (
              <Row key={icon} gap={10} align="center">
                <Icon name={icon} size={16} color="muted" />
                <Text color="muted">{text}</Text>
              </Row>
            ))}
          </Column>
          {undoLine}
        </Column>
      </Column>
    );
  }

  // ---------- rules panel ----------
  const field = (label: string, value: string, onChange: (v: string) => void, opts: { width?: number; placeholder?: string; error?: string } = {}) => (
    <Column gap={4} grow={opts.width ? undefined : true} width={opts.width}>
      <Text size="xs" color="muted">
        {label}
      </Text>
      <TextField value={value} onChange={onChange} placeholder={opts.placeholder} error={opts.error} />
    </Column>
  );
  const ruleBody = (r: Rule) => {
    switch (r.kind) {
      case "replace":
        return (
          <Column gap={8}>
            <Row gap={8}>
              {field("Find", r.find, (v) => update(r.id, { find: v }), { error: ruleErrors[r.id] })}
              {field("Replace with", r.replace, (v) => update(r.id, { replace: v }), { placeholder: "nothing" })}
            </Row>
            <Row gap={16} wrap>
              <Checkbox label="Pattern (regex)" checked={r.regex} onChange={(v) => update(r.id, { regex: v })} />
              <Checkbox label="Match case" checked={r.matchCase} onChange={(v) => update(r.id, { matchCase: v })} />
            </Row>
          </Column>
        );
      case "add":
        return (
          <Row gap={8}>
            {field("Before", r.prefix, (v) => update(r.id, { prefix: v }))}
            {field("After", r.suffix, (v) => update(r.id, { suffix: v }))}
          </Row>
        );
      case "number":
        return (
          <Column gap={8}>
            <Segmented
              value={r.position}
              onChange={(v) => update(r.id, { position: v })}
              options={[
                { value: "start", label: "Before name" },
                { value: "end", label: "After name" },
                { value: "replace", label: "Instead of name" },
              ]}
            />
            <Row gap={8}>
              {field("Start", r.start, (v) => update(r.id, { start: v }), { width: 64 })}
              {field("Step", r.step, (v) => update(r.id, { step: v }), { width: 64 })}
              {field("Digits", r.pad, (v) => update(r.id, { pad: v }), { width: 64 })}
              {r.position !== "replace" ? field("Between", r.sep, (v) => update(r.id, { sep: v }), { width: 72 }) : null}
            </Row>
          </Column>
        );
      case "case":
        return (
          <Segmented
            value={r.mode}
            onChange={(v) => update(r.id, { mode: v })}
            options={[
              { value: "title", label: "Title Case" },
              { value: "sentence", label: "Sentence" },
              { value: "lower", label: "lower" },
              { value: "upper", label: "UPPER" },
            ]}
          />
        );
      case "remove":
        return (
          <Column gap={8}>
            <Select
              value={r.mode}
              onChange={(v) => update(r.id, { mode: v })}
              options={[
                { value: "spaces", label: "Extra spaces" },
                { value: "first", label: "First characters" },
                { value: "last", label: "Last characters" },
                { value: "range", label: "Characters from a position" },
                { value: "chars", label: "These characters" },
                { value: "digits", label: "All digits" },
                { value: "brackets", label: "Text in (brackets) and [brackets]" },
              ]}
            />
            {r.mode === "first" || r.mode === "last" ? <Row gap={8}>{field("How many", r.count, (v) => update(r.id, { count: v }), { width: 96 })}</Row> : null}
            {r.mode === "range" ? (
              <Row gap={8}>
                {field("From position", r.from, (v) => update(r.id, { from: v }), { width: 110 })}
                {field("How many", r.count, (v) => update(r.id, { count: v }), { width: 96 })}
              </Row>
            ) : null}
            {r.mode === "chars" ? field("Characters", r.chars, (v) => update(r.id, { chars: v }), { placeholder: "#_~" }) : null}
          </Column>
        );
      case "date":
        return (
          <Column gap={8}>
            <Row gap={8} wrap>
              <Select
                value={r.source}
                onChange={(v) => update(r.id, { source: v })}
                options={[
                  { value: "modified", label: "Date modified" },
                  { value: "created", label: "Date created" },
                ]}
              />
              <Select
                value={r.format}
                onChange={(v) => update(r.id, { format: v })}
                options={["YYYY-MM-DD", "YYYYMMDD", "YYYY-MM-DD HH-mm-ss", "YYYYMMDD_HHmmss", "DD-MM-YYYY", "MM-DD-YYYY", "YYYY-MM"]}
              />
            </Row>
            <Segmented
              value={r.position}
              onChange={(v) => update(r.id, { position: v })}
              options={[
                { value: "start", label: "Before name" },
                { value: "end", label: "After name" },
                { value: "replace", label: "Instead of name" },
              ]}
            />
            {r.position !== "replace" ? <Row gap={8}>{field("Between", r.sep, (v) => update(r.id, { sep: v }), { width: 72 })}</Row> : null}
          </Column>
        );
      case "ext":
        return (
          <Column gap={8}>
            <Segmented
              value={r.mode}
              onChange={(v) => update(r.id, { mode: v })}
              options={[
                { value: "lower", label: ".jpg" },
                { value: "upper", label: ".JPG" },
                { value: "set", label: "Change to" },
                { value: "remove", label: "Remove" },
              ]}
            />
            {r.mode === "set" ? field("New extension", r.value, (v) => update(r.id, { value: v }), { placeholder: "txt" }) : null}
            {!keepExt ? (
              <Text size="xs" color="warning">
                Turn on “Keep extensions” for this rule to apply.
              </Text>
            ) : null}
          </Column>
        );
    }
  };

  const rulesPanel = (
    <Column gap={16}>
      {rules.map((r, i) => (
        <Column key={r.id} gap={10}>
          {i > 0 ? <Divider /> : null}
          <Row gap={6} align="center">
            <Checkbox checked={r.on} onChange={(v) => update(r.id, { on: v })} />
            <Text weight={600} grow color={r.on ? "text" : "muted"}>
              {kindLabel(r.kind)}
            </Text>
            <Button variant="ghost" size="small" icon="arrow-up" tooltip="Earlier" disabled={i === 0} onPress={() => moveRule(r.id, -1)} />
            <Button variant="ghost" size="small" icon="arrow-down" tooltip="Later" disabled={i === rules.length - 1} onPress={() => moveRule(r.id, 1)} />
            <Button variant="ghost" size="small" icon="x" tooltip="Remove rule" onPress={() => removeRule(r.id)} />
          </Row>
          {r.on ? ruleBody(r) : null}
        </Column>
      ))}
      <Column gap={8}>
        {rules.length ? <Divider /> : null}
        <Text variant="label" color="muted">
          {rules.length ? "Add another rule" : "Add a rule"}
        </Text>
        <Row gap={6} wrap>
          {KINDS.map((k) => (
            <Button key={k.kind} variant="secondary" size="small" icon={k.icon} onPress={() => addRule(k.kind)}>
              {k.label}
            </Button>
          ))}
        </Row>
      </Column>
      <Divider />
      <Column gap={10}>
        <Checkbox label="Keep extensions" checked={keepExt} onChange={setKeepExt} />
        <Checkbox
          label="Include subfolders"
          checked={sub}
          onChange={(v) => {
            setSub(v);
            handle().then((f) => f && load(f, v));
          }}
        />
        {sub ? <Checkbox label="Restart numbers in each folder" checked={perFolder} onChange={setPerFolder} /> : null}
        <Row gap={8} align="center">
          <Text size="sm" color="muted">
            Order
          </Text>
          <Select
            value={order}
            onChange={setOrder}
            options={[
              { value: "name", label: "Name" },
              { value: "modified", label: "Date modified" },
              { value: "size", label: "Size" },
            ]}
          />
        </Row>
        {field("Only files matching", filter, setFilter, { placeholder: "*.jpg, *.png" })}
      </Column>
    </Column>
  );

  // ---------- preview panel ----------
  const showDir = sub;
  const summary = loading
    ? "Reading the folder…"
    : tooMany
      ? `${tooMany.toLocaleString()} files`
    : pv.busy
      ? "Updating the preview…"
    : `${ready.length.toLocaleString()} of ${preview.length.toLocaleString()} ${preview.length === 1 ? "file" : "files"} will be renamed${problems ? ` · ${problems.toLocaleString()} with problems, skipped` : ""}`;

  const more = shown.length - SHOW_MAX;
  const listHeight = wide ? Math.max(240, vp.height - pad * 2 - 150 - (last && undoCount ? 44 : 0) - (result ? 40 : 0)) : 460;
  const previewPanel = (
    <Column gap={10} grow>
      <Row gap={10} align="center" wrap>
        <Text grow weight={500}>
          {summary}
        </Text>
        <Checkbox label="Only changes" checked={onlyChanges} onChange={setOnlyChanges} />
      </Row>
      {truncated ? (
        <Text size="sm" color="warning">
          This folder holds more than 50,000 items; only the first 50,000 are shown.
        </Text>
      ) : null}
      {shown.length ? (
        <List height={listHeight} items={shownList} itemKey={(p) => p.f.path} estimatedItemHeight={50} renderItem={(p) => <PreviewRow p={p} next={p.next} problem={p.problem} skipped={p.skipped} showDir={showDir} onToggle={toggle} />} />
      ) : (
        <Column padding={24} align="center">
          <Text color="muted">{loading ? "" : tooMany ? `Bulk File Renamer works on up to ${MAX_FILES.toLocaleString()} files at a time. Pick a folder with fewer files, or move some into a subfolder first.` : files.length ? (onlyChanges ? "Nothing changes yet: add a rule." : "No files match.") : "This folder has no files."}</Text>
        </Column>
      )}
      {more > 0 ? (
        <Text size="sm" color="muted">
          The first {SHOW_MAX.toLocaleString()} are shown; all {shown.length.toLocaleString()} are checked and renamed.
        </Text>
      ) : null}
    </Column>
  );

  const header = (
    <Column gap={12}>
      <Row gap={12} align="center">
        <Icon name="folder" size={20} color="accent" />
        <Column grow gap={0}>
          <Text weight={600} lines={1}>
            {folder.name}
          </Text>
          {folder.path ? (
            <Text size="xs" color="muted" lines={1}>
              {folder.path}
            </Text>
          ) : null}
        </Column>
        <Button variant="ghost" icon="folder-open" tooltip="Pick another folder" onPress={pick} disabled={busy} />
        <Button variant="ghost" icon="rotate-cw" tooltip="Read the folder again" onPress={() => handle().then((f) => f && load(f, sub))} disabled={busy} />
        <Button variant="primary" icon="pencil-line" disabled={busy || !ready.length} onPress={() => setConfirm(true)}>
          {ready.length ? `Rename ${ready.length.toLocaleString()}` : "Rename"}
        </Button>
      </Row>
      {run ? (
        <Row gap={12} align="center">
          <Column grow gap={4}>
            <Progress value={run.total ? run.done / run.total : 0} />
            <Text size="sm" color="muted">
              {run.label} · {run.done.toLocaleString()} of {run.total.toLocaleString()}
            </Text>
          </Column>
          <Button variant="secondary" size="small" onPress={() => (cancelRef.current = true)}>
            Cancel
          </Button>
        </Row>
      ) : null}
      {result ? (
        <Column gap={4}>
          <Row gap={8} align="center">
            <Icon name={result.failed.length ? "triangle-alert" : "circle-check"} size={16} color={result.failed.length ? "warning" : "success"} />
            <Text size="sm">{result.text}</Text>
          </Row>
          {result.failed.slice(0, 5).map((f) => (
            <Text key={f.move.from} size="xs" color="muted" lines={1}>
              {f.move.from} — {f.why}
            </Text>
          ))}
        </Column>
      ) : null}
      {!run && undoLine}
      {error ? <Text color="danger">{error}</Text> : null}
    </Column>
  );

  return (
    <Column height={vp.height}>
      {wide ? (
        <Column padding={pad} gap={16} grow>
          {header}
          <Row gap={24} grow align="start">
            <Scroll width={340} height={vp.height - pad * 2 - 110}>
              <Column padding={[0, 8, 24, 0]}>{rulesPanel}</Column>
            </Scroll>
            {previewPanel}
          </Row>
        </Column>
      ) : (
        <Scroll height={vp.height}>
          <Column padding={pad} gap={20}>
            {header}
            {rulesPanel}
            {previewPanel}
          </Column>
        </Scroll>
      )}
      <Modal open={confirm} onClose={() => setConfirm(false)} title={`Rename ${ready.length.toLocaleString()} ${ready.length === 1 ? "file" : "files"}?`} size="sm">
        <Column gap={14}>
          <Column gap={6}>
            {ready.slice(0, 3).map((p) => (
              <Column key={p.f.path} gap={0}>
                <Text size="sm" color="muted" lines={1}>
                  {p.f.name}
                </Text>
                <Text size="sm" lines={1}>
                  → {p.next}
                </Text>
              </Column>
            ))}
            {ready.length > 3 ? (
              <Text size="sm" color="muted">
                and {(ready.length - 3).toLocaleString()} more
              </Text>
            ) : null}
          </Column>
          {problems ? (
            <Text size="sm" color="warning">
              {problems.toLocaleString()} {problems === 1 ? "file has a problem and stays" : "files have problems and stay"} as {problems === 1 ? "it is" : "they are"}.
            </Text>
          ) : null}
          <Text size="sm">You can undo the whole batch afterwards.</Text>
          <Row gap={8} justify="end">
            <Button variant="ghost" onPress={() => setConfirm(false)}>
              Cancel
            </Button>
            <Button variant="primary" icon="pencil-line" onPress={go}>
              Rename
            </Button>
          </Row>
        </Column>
      </Modal>
    </Column>
  );
}