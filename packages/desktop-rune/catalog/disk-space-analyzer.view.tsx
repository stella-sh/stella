import { useState, useEffect, useRef, useCallback, memo, Column, Row, Text, Button, Progress, Pressable, Icon, Tabs, List, Canvas, Modal, Spacer, useViewport, useInterval, stella } from "@stella/view";
import type { Folder, FolderEntry, Graphics, PointerEvent } from "@stella/view";

// ---------- file kinds ----------
type Cat = { id: string; label: string; icon: string; color: string };
const CATS: Cat[] = [
  { id: "video", label: "Videos", icon: "film", color: "#E8684A" },
  { id: "games", label: "Games", icon: "gamepad-2", color: "#36B37E" },
  { id: "installers", label: "Installers & disk images", icon: "package", color: "#D9579B" },
  { id: "archives", label: "Archives", icon: "archive", color: "#B98A5E" },
  { id: "pictures", label: "Pictures", icon: "image", color: "#F0B03A" },
  { id: "music", label: "Music & audio", icon: "music", color: "#9B6EE8" },
  { id: "documents", label: "Documents", icon: "file-text", color: "#4C8DF6" },
  { id: "apps", label: "Apps & libraries", icon: "app-window", color: "#3FB4D4" },
  { id: "other", label: "Other", icon: "file", color: "#98A0A8" },
];
const NCAT = CATS.length;
const CAT_INDEX: Record<string, number> = {};
CATS.forEach((c, i) => (CAT_INDEX[c.id] = i));
const EXT: Record<string, string> = {};
const addExt = (cat: string, list: string) => list.split(" ").forEach((e) => (EXT[e] = cat));
addExt("video", "mp4 mkv avi mov wmv flv webm m4v mpg mpeg m2ts mts ts vob 3gp ogv rmvb divx");
addExt("pictures", "jpg jpeg png gif bmp webp heic heif tif tiff raw cr2 cr3 nef arw dng orf rw2 psd svg ico avif jxl");
addExt("music", "mp3 flac wav aac m4a ogg opus wma aiff aif alac mid midi ape");
addExt("documents", "pdf doc docx xls xlsx ppt pptx odt ods odp txt rtf md csv epub mobi pages key numbers one pst ost");
addExt("archives", "zip rar 7z tar gz tgz bz2 xz zst cab lz lzma");
addExt("installers", "exe msi msix msixbundle appx appxbundle dmg pkg iso img deb rpm apk xapk appimage vhd vhdx vmdk vdi qcow2 esd wim");
addExt("games", "pak vpk bsa ba2 upk uasset ucas utoc forge wad gcf bik pck rpf");
addExt("apps", "dll sys so dylib jar lib node pdb");
const GAME_DIRS = /(^|\/)(steamapps|steamlibrary|epic games|riot games|gog games|gog galaxy|ubisoft game launcher|origin games|ea games|battle\.net|xboxgames|minecraft|\.minecraft|rockstar games)(\/|$)/i;
const extOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
};
const catOf = (path: string, name: string): number => {
  if (GAME_DIRS.test(path)) return CAT_INDEX.games;
  const c = EXT[extOf(name)];
  return c ? CAT_INDEX[c] : CAT_INDEX.other;
};

// ---------- scan model ----------
// The tree is kept as flat columns indexed by folder number (the runtime keeps values free of cycles, and columns stay
// small and fast with hundreds of thousands of folders). Folder 0 is the picked folder.
type Tree = {
  name: string[];
  path: string[]; // relative to the picked folder, "" for the root
  parent: number[]; // -1 for the root
  kids: number[][];
  size: number[]; // bytes below it, files included
  own: number[]; // bytes of files directly inside
  files: number[]; // files below it
  folders: number[]; // folders below it
  cat: number[]; // bytes per kind below it, NCAT per folder
  listed: boolean[];
  skipped: boolean[]; // a link back to a folder above it
  sig: string[];
};
type BigFile = { path: string; name: string; size: number; cat: number; dir: number };
type Scan = {
  folder: Folder;
  t: Tree;
  queue: number[];
  head: number;
  active: number;
  cancelled: boolean;
  running: boolean;
  started: number;
  elapsed: number;
  current: string;
  unreadable: number;
  top: BigFile[];
  topMin: number;
  exts: Record<string, { bytes: number; count: number; cat: number }>;
};
const newTree = (): Tree => ({ name: [], path: [], parent: [], kids: [], size: [], own: [], files: [], folders: [], cat: [], listed: [], skipped: [], sig: [] });
const addDir = (t: Tree, name: string, path: string, parent: number): number => {
  const i = t.name.length;
  t.name.push(name);
  t.path.push(path);
  t.parent.push(parent);
  t.kids.push([]);
  t.size.push(0);
  t.own.push(0);
  t.files.push(0);
  t.folders.push(0);
  for (let c = 0; c < NCAT; c++) t.cat.push(0);
  t.listed.push(false);
  t.skipped.push(false);
  t.sig.push("");
  return i;
};
const PARALLEL = 6;
const LIST_MAX = 50_000;
const TOP_KEEP = 1500;

const isWindowsPath = (p?: string) => !!p && (/^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\"));

function fmtBytes(n: number, win: boolean): string {
  const k = win ? 1024 : 1000;
  if (n < k) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let v = n / k;
  let i = 0;
  while (v >= k && i < units.length - 1) {
    v /= k;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v).toLocaleString()} ${units[i]}`;
}
const fmtCount = (n: number) => n.toLocaleString();
const plural = (n: number, one: string, many: string) => `${fmtCount(n)} ${n === 1 ? one : many}`;
const fmtSecs = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);

function addUp(t: Tree, d: number, bytes: number, files: number, folders: number, cat: number[] | null, catIndex = -1) {
  for (let at = d; at >= 0; at = t.parent[at]) {
    t.size[at] += bytes;
    t.files[at] += files;
    t.folders[at] += folders;
    if (cat) for (let i = 0; i < NCAT; i++) t.cat[at * NCAT + i] += cat[i];
    else if (catIndex >= 0) t.cat[at * NCAT + catIndex] += bytes;
  }
}

function errText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.replace(/\bview's\b/g, "this app's").replace(/\bviews\b/g, "apps");
}

// ---------- treemap ----------
type TItem = { key: string; label: string; size: number; color: string; dir?: number; own?: boolean; more?: number; kids?: TItem[] };
type TRect = { item: TItem; x: number; y: number; w: number; h: number };

function squarify(items: TItem[], x: number, y: number, w: number, h: number, out: TRect[]) {
  const list = items.filter((i) => i.size > 0);
  const total = list.reduce((s, i) => s + i.size, 0);
  if (!list.length || w < 1 || h < 1 || total <= 0) return;
  const scale = (w * h) / total;
  const areas = list.map((i) => i.size * scale);
  const worst = (sum: number, min: number, max: number, side: number) => Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min));
  let i = 0;
  while (i < list.length) {
    const side = Math.min(w, h);
    let sum = areas[i];
    let min = areas[i];
    let max = areas[i];
    let best = worst(sum, min, max, side);
    let j = i + 1;
    while (j < list.length) {
      const a = areas[j];
      const next = worst(sum + a, Math.min(min, a), Math.max(max, a), side);
      if (next > best) break;
      sum += a;
      min = Math.min(min, a);
      max = Math.max(max, a);
      best = next;
      j++;
    }
    if (w >= h) {
      const cw = sum / h;
      let cy = y;
      for (let k = i; k < j; k++) {
        const hk = areas[k] / cw;
        out.push({ item: list[k], x, y: cy, w: cw, h: hk });
        cy += hk;
      }
      x += cw;
      w -= cw;
    } else {
      const rh = sum / w;
      let cx = x;
      for (let k = i; k < j; k++) {
        const wk = areas[k] / rh;
        out.push({ item: list[k], x: cx, y, w: wk, h: rh });
        cx += wk;
      }
      y += rh;
      h -= rh;
    }
    i = j;
  }
}

const dominant = (t: Tree, d: number) => {
  let best = CATS.length - 1;
  let bytes = -1;
  for (let i = 0; i < NCAT; i++) {
    const b = t.cat[d * NCAT + i];
    if (b > bytes) ((bytes = b), (best = i));
  }
  return CATS[best].color;
};

function fitLabel(text: string, w: number, px = 6.4): string {
  const max = Math.floor((w - 10) / px);
  if (max < 3) return "";
  return text.length <= max ? text : text.slice(0, Math.max(1, max - 1)) + "…";
}

// ---------- rows ----------
type RowItem = { key: string; name: string; size: number; dir: number; path: string; cat: number; sub?: string; color: string; files?: number };

/** The most files of one folder listed by name; the rest show as one row. */
const HERE_MAX = 2000;
const REST_CAT = -2;
const breathe = () => new Promise<void>((r) => setTimeout(r, 0));
/** `await pace()` yields once ~10 ms of work has gone by (views stop past 100 ms without waiting). */
const pacer = () => {
  let since = Date.now();
  return async (): Promise<boolean> => {
    if (Date.now() - since < 10) return false;
    await breathe();
    since = Date.now();
    return true;
  };
};
const ItemRow = memo(function ItemRow(props: { item: RowItem; share: number; win: boolean; canRemove: boolean; onOpen: (d: number) => void; onRemove: (r: RowItem) => void }) {
  const { item, share, win } = props;
  const isDir = item.cat === -1;
  const isRest = item.cat === REST_CAT;
  const icon = isDir ? "folder" : isRest ? "files" : CATS[item.cat].icon;
  const body = (
    <Row gap={12} align="center" padding={[8, 8]}>
      <Icon name={icon} size={18} color={isDir ? "accent" : "muted"} />
      <Column grow gap={4}>
        <Row gap={8} align="baseline">
          <Text lines={1} grow weight={isDir ? 500 : 400}>
            {item.name}
          </Text>
          <Text mono size="sm" color="muted">
            {fmtBytes(item.size, win)}
          </Text>
        </Row>
        <Row height={4} radius="full" background="subtle">
          <Row width={`${Math.max(0.5, Math.min(100, share * 100))}%`} height={4} radius="full" background={item.color} />
        </Row>
        {item.sub ? (
          <Text size="xs" color="muted" lines={1}>
            {item.sub}
          </Text>
        ) : null}
      </Column>
      {props.canRemove && !isRest ? <Button variant="ghost" size="small" icon="trash-2" tooltip={win ? "Move to Recycle Bin" : "Move to Trash"} onPress={() => props.onRemove(item)} /> : null}
      {isDir ? <Icon name="chevron-right" size={16} color="muted" /> : null}
    </Row>
  );
  return isDir ? (
    <Pressable radius="md" hoverBackground="subtle" onPress={() => props.onOpen(item.dir)}>
      {body}
    </Pressable>
  ) : (
    body
  );
});

// ---------- the app ----------
export default function DiskSpaceAnalyzer() {
  const vp = useViewport();
  const scanRef = useRef<Scan | null>(null);
  const [phase, setPhase] = useState<"start" | "scan">("start");
  const [, setTick] = useState(0);
  const [here, setHere] = useState(0);
  const [tab, setTab] = useState("items");
  const [hover, setHover] = useState<TItem | null>(null);
  const [recent, setRecent] = useState<Folder[]>([]);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState<RowItem | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState("");
  /** Why the item asked about can't go to the Recycle Bin or Trash: then removing it deletes it for good, and the person decides. */
  const [noBinWhy, setNoBinWhy] = useState("");
  const [note, setNote] = useState("");
  const [hereFiles, setHereFiles] = useState<{ dir: number; files: FolderEntry[]; restCount: number; restBytes: number; loading: boolean; gen: number }>({ dir: -1, files: [], restCount: 0, restBytes: 0, loading: false, gen: 0 });
  const [gen, setGen] = useState(0); // a new scan or a removal
  const downRef = useRef<string | null>(null);
  const rectsRef = useRef<TRect[]>([]);

  const rerender = useCallback(() => setTick((v) => v + 1), []);

  useEffect(() => {
    stella
      .folders()
      .then((f) => setRecent(f.slice(0, 4)))
      .catch(() => undefined);
  }, []);

  const scan = scanRef.current;
  const win = isWindowsPath(scan?.folder.path) || isWindowsPath(recent[0]?.path);
  const bin = win ? "Recycle Bin" : "Trash";

  // keep the screen fresh while a scan runs
  useInterval(
    () => {
      const s = scanRef.current;
      if (s) s.elapsed = Date.now() - s.started;
      rerender();
    },
    scan?.running ? 300 : null,
  );

  // the files directly in the folder on screen
  const running = !!scan?.running;
  useEffect(() => {
    const s = scanRef.current;
    if (!s || phase !== "scan") return;
    let alive = true;
    const dir = here;
    setHereFiles((h) => ({ ...h, loading: true }));
    s.folder
      .list(s.t.path[dir], { max: LIST_MAX, hidden: true })
      .then(async (entries) => {
        // a folder can hold tens of thousands of files: keep the biggest, sum the rest, a little at a time
        const pace = pacer();
        const files: FolderEntry[] = [];
        for (let i = 0; i < entries.length; i++) {
          if ((i & 511) === 0 && (await pace()) && !alive) return;
          if (entries[i].kind === "file") files.push(entries[i]);
        }
        let top = files;
        let restCount = 0;
        let restBytes = 0;
        if (files.length > HERE_MAX) {
          // plain string keys sort natively, much faster than a compare function
          const keys: string[] = new Array(files.length);
          for (let i = 0; i < files.length; i++) {
            if ((i & 511) === 0 && (await pace()) && !alive) return;
            const s = String(Math.max(0, files[i].size));
            keys[i] = "0".repeat(Math.max(0, 16 - s.length)) + s + ":" + i;
          }
          await breathe();
          if (!alive) return;
          keys.sort();
          await breathe();
          if (!alive) return;
          top = [];
          for (let j = keys.length - 1; j >= 0; j--) {
            if ((j & 511) === 0 && (await pace()) && !alive) return;
            const f = files[Number(keys[j].slice(keys[j].indexOf(":") + 1))];
            if (top.length < HERE_MAX) top.push(f);
            else {
              restCount++;
              restBytes += f.size;
            }
          }
        }
        if (alive) setHereFiles({ dir, files: top, restCount, restBytes, loading: false, gen });
      })
      .catch(() => alive && setHereFiles({ dir, files: [], restCount: 0, restBytes: 0, loading: false, gen }));
    return () => {
      alive = false;
    };
  }, [here, gen, phase, running]);

  const pump = useCallback((s: Scan) => {
    const t = s.t;
    const visit = async (d: number) => {
      s.current = t.path[d];
      let entries: FolderEntry[];
      try {
        entries = await s.folder.list(t.path[d], { max: LIST_MAX, hidden: true });
      } catch {
        s.unreadable++;
        t.listed[d] = true;
        return;
      }
      if (s.cancelled) {
        // keep it for Continue
        s.queue.push(d);
        return;
      }
      t.listed[d] = true;
      // a link or junction that leads back to a folder above it lists the same things: count it once
      if (entries.length) {
        let sig = `${entries.length}|`;
        for (let i = 0; i < Math.min(12, entries.length); i++) sig += entries[i].name + ":" + entries[i].size + "/";
        t.sig[d] = sig;
        for (let up = t.parent[d]; up >= 0; up = t.parent[up])
          if (t.sig[up] === sig) {
            t.skipped[d] = true;
            return;
          }
      }
      let bytes = 0;
      let files = 0;
      let kids = 0;
      const cat = new Array(NCAT).fill(0);
      const isGame = GAME_DIRS.test(t.path[d]);
      const pace = pacer();
      for (let i = 0; i < entries.length; i++) {
        if ((i & 511) === 0) await pace();
        const e = entries[i];
        if (e.kind === "folder") {
          const kid = addDir(t, e.name, e.path, d);
          t.kids[d].push(kid);
          s.queue.push(kid);
          kids++;
          continue;
        }
        const ci = isGame ? CAT_INDEX.games : catOf("", e.name);
        bytes += e.size;
        files++;
        cat[ci] += e.size;
        const x = extOf(e.name);
        if (x) {
          const rec = s.exts[x] ?? (s.exts[x] = { bytes: 0, count: 0, cat: ci });
          rec.bytes += e.size;
          rec.count++;
        }
        if (e.size > s.topMin || s.top.length < TOP_KEEP) {
          s.top.push({ path: e.path, name: e.name, size: e.size, cat: ci, dir: d });
          if (s.top.length > TOP_KEEP * 2) {
            s.top.sort((a, b) => b.size - a.size);
            s.top.length = TOP_KEEP;
            s.topMin = s.top[s.top.length - 1].size;
          }
        }
      }
      t.own[d] = bytes;
      addUp(t, d, bytes, files, 0, cat);
      if (kids) addUp(t, d, 0, 0, kids, null);
    };
    return new Promise<void>((resolve) => {
      const next = () => {
        if (s.cancelled) {
          if (s.active === 0) resolve();
          return;
        }
        while (s.active < PARALLEL && s.head < s.queue.length) {
          const d = s.queue[s.head++];
          if (s.head > 50_000) {
            s.queue = s.queue.slice(s.head);
            s.head = 0;
          }
          s.active++;
          visit(d)
            .catch(() => {
              s.unreadable++;
            })
            .then(() => {
              s.active--;
              next();
            });
        }
        if (s.active === 0 && s.head >= s.queue.length) resolve();
      };
      next();
    });
  }, []);

  const finish = (s: Scan) => {
    s.running = false;
    s.elapsed = Date.now() - s.started;
    s.top.sort((a, b) => b.size - a.size);
    if (s.top.length > TOP_KEEP) s.top.length = TOP_KEEP;
    s.topMin = s.top.length >= TOP_KEEP ? s.top[s.top.length - 1].size : 0;
    rerender();
  };

  const startScan = useCallback(
    async (folder: Folder) => {
      const old = scanRef.current;
      if (old) old.cancelled = true;
      const t = newTree();
      addDir(t, folder.name, "", -1);
      const s: Scan = { folder, t, queue: [0], head: 0, active: 0, cancelled: false, running: true, started: Date.now(), elapsed: 0, current: "", unreadable: 0, top: [], topMin: 0, exts: {} };
      scanRef.current = s;
      setHere(0);
      setGen((g) => g + 1);
      setTab("items");
      setHover(null);
      setNote("");
      setError("");
      setPhase("scan");
      await pump(s);
      if (scanRef.current === s) finish(s);
    },
    [pump],
  );

  const resume = useCallback(async () => {
    const s = scanRef.current;
    if (!s) return;
    // folders a stop caught mid-way go back in the queue
    s.queue = s.queue.slice(s.head).filter((d) => !s.t.listed[d]);
    s.head = 0;
    s.cancelled = false;
    s.running = true;
    s.started = Date.now() - s.elapsed;
    rerender();
    await pump(s);
    if (scanRef.current === s) finish(s);
  }, [pump]);

  // a folder handle is looked up fresh when pressed (handles kept in state lose their methods across reloads)
  const rescanById = async (id: string) => {
    const f = (await stella.folders().catch(() => [] as Folder[])).find((x) => x.id === id);
    if (f) startScan(f);
    else setError("That folder isn't there anymore. Pick it again.");
  };

  const pick = async () => {
    setError("");
    try {
      const f = await stella.pickFolder();
      if (f) startScan(f);
    } catch (e) {
      const m = errText(e);
      setError(/whole disk/i.test(m) ? "A whole drive can't be scanned at once. Pick a folder on it, such as your user folder or a games library." : m);
    }
  };

  const stop = () => {
    const s = scanRef.current;
    if (!s) return;
    s.cancelled = true;
    rerender();
  };

  const doRemove = async (permanently = false) => {
    const s = scanRef.current;
    const item = confirm;
    if (!s || !item) return;
    const t = s.t;
    setRemoving(true);
    setRemoveError("");
    try {
      const [outcome] = await s.folder.remove([item.path], { permanently });
      if (outcome && !outcome.ok) {
        if (outcome.noTrash && !permanently) {
          setNoBinWhy(outcome.error);
          return;
        }
        throw new Error(outcome.error);
      }
      if (item.cat === -1) {
        const d = item.dir;
        const p = t.parent[d];
        t.kids[p] = t.kids[p].filter((k) => k !== d);
        const cat: number[] = [];
        for (let i = 0; i < NCAT; i++) cat.push(-t.cat[d * NCAT + i]);
        addUp(t, p, -t.size[d], -t.files[d], -(t.folders[d] + 1), cat);
        t.skipped[d] = true;
        s.top = s.top.filter((f) => !f.path.startsWith(item.path + "/"));
      } else {
        t.own[item.dir] -= item.size;
        addUp(t, item.dir, -item.size, -1, 0, null, item.cat);
        s.top = s.top.filter((f) => f.path !== item.path);
      }
      setNote(permanently ? `Deleted “${item.name}” (${fmtBytes(item.size, win)}) for good.` : `Moved “${item.name}” (${fmtBytes(item.size, win)}) to the ${bin}.`);
      setNoBinWhy("");
      setConfirm(null);
      setGen((g) => g + 1);
    } catch (e) {
      const m = errText(e);
      setRemoveError(/EBUSY|in use|being used|locked/i.test(m) ? "It's in use by another program. Close that program and try again." : m);
    } finally {
      setRemoving(false);
    }
  };

  // ---------- start screen ----------
  if (phase === "start" || !scan) {
    return (
      <Column height={vp.height} align="center" justify="center" padding={24}>
        <Column gap={24} maxWidth={520} width="full">
          <Column gap={8}>
            <Text variant="title">See what's filling your disk</Text>
            <Text color="muted">Pick a folder to find its biggest folders and files, drawn to scale.</Text>
          </Column>
          <Row>
            <Button variant="primary" size="large" icon="folder-open" onPress={pick}>
              Pick a folder
            </Button>
          </Row>
          {error ? <Text color="danger">{error}</Text> : null}
          <Column gap={10}>
            {[
              ["wifi-off", "Works offline, no account"],
              ["gauge", "Fast on folders with hundreds of thousands of files"],
              ["undo-2", "Removed items can be put back; if one can't be, it asks before deleting it"],
            ].map(([icon, text]) => (
              <Row key={icon} gap={10} align="center">
                <Icon name={icon} size={16} color="muted" />
                <Text color="muted">{text}</Text>
              </Row>
            ))}
          </Column>
          {recent.length ? (
            <Column gap={2}>
              <Text variant="label" color="muted">
                Scan again
              </Text>
              {recent.map((f) => (
                <Pressable key={f.id} radius="md" hoverBackground="subtle" padding={[6, 8]} onPress={() => rescanById(f.id)}>
                  <Row gap={10} align="center">
                    <Icon name="folder" size={16} color="accent" />
                    <Text lines={1} grow>
                      {f.path ?? f.name}
                    </Text>
                  </Row>
                </Pressable>
              ))}
            </Column>
          ) : null}
        </Column>
      </Column>
    );
  }

  // ---------- results ----------
  const t = scan.t;
  const stopped = !running && scan.cancelled;
  const wide = vp.width >= 860;
  const pad = wide ? 24 : 16;
  const sep = win ? "\\" : "/";
  const fullPath = (rel: string) => (scan.folder.path ? scan.folder.path + (rel ? sep + rel.split("/").join(sep) : "") : rel || scan.folder.name);
  const parentRel = (rel: string) => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");

  // what's inside the folder on screen
  const filesHere = hereFiles.dir === here && hereFiles.gen === gen ? hereFiles.files : hereFiles.dir === here ? hereFiles.files : [];
  const rows: RowItem[] = [];
  for (const k of t.kids[here]) {
    if (t.skipped[k]) continue;
    rows.push({ key: "d:" + t.path[k], name: t.name[k], size: t.size[k], dir: k, path: t.path[k], cat: -1, color: dominant(t, k), sub: t.listed[k] ? plural(t.files[k], "file", "files") : undefined });
  }
  const isGameHere = GAME_DIRS.test(t.path[here]);
  for (const f of filesHere) {
    const ci = isGameHere ? CAT_INDEX.games : catOf("", f.name);
    rows.push({ key: "f:" + f.path, name: f.name, size: f.size, dir: here, path: f.path, cat: ci, color: CATS[ci].color });
  }
  if (hereFiles.dir === here && hereFiles.restCount > 0)
    rows.push({ key: "rest:" + t.path[here], name: `${fmtCount(hereFiles.restCount)} smaller files`, size: hereFiles.restBytes, dir: here, path: t.path[here], cat: REST_CAT, color: "#98A0A8" });
  rows.sort((a, b) => b.size - a.size);
  const hereSize = t.size[here];
  const hereTotal = Math.max(1, hereSize);

  // treemap items (two levels)
  const tItems: TItem[] = [];
  const MAX_ITEMS = 150;
  let restSize = 0;
  let restCount = 0;
  rows.forEach((r, i) => {
    if (r.size <= 0) return;
    if (r.cat === REST_CAT) {
      restSize += r.size;
      restCount += hereFiles.restCount;
      return;
    }
    if (i >= MAX_ITEMS) {
      restSize += r.size;
      restCount++;
      return;
    }
    if (r.cat === -1) {
      // a folder that only holds one folder shows what's inside that one
      let d = r.dir;
      while (t.kids[d].length === 1 && t.own[d] === 0 && !t.skipped[t.kids[d][0]]) d = t.kids[d][0];
      const all = t.kids[d].filter((k) => t.size[k] > 0 && !t.skipped[k]).sort((a, b) => t.size[b] - t.size[a]);
      const kids: TItem[] = all.slice(0, 60).map((k) => ({ key: "d:" + t.path[k], label: t.name[k], size: t.size[k], color: dominant(t, k), dir: k }));
      let rest = 0;
      for (let i = 60; i < all.length; i++) rest += t.size[all[i]];
      if (rest > 0) kids.push({ key: "rest:" + t.path[d], label: `${fmtCount(all.length - 60)} more folders`, size: rest, color: "#98A0A8", dir: d });
      if (t.own[d] > 0) kids.push({ key: "own:" + t.path[d], label: "Files", size: t.own[d], color: t.kids[d].length ? "#98A0A8" : dominant(t, d), dir: d, own: true });
      tItems.push({ key: r.key, label: r.name, size: r.size, color: r.color, dir: r.dir, kids });
    } else tItems.push({ key: r.key, label: r.name, size: r.size, color: r.color });
  });
  if (restSize > 0) tItems.push({ key: "more", label: `${fmtCount(restCount)} smaller items`, size: restSize, color: "#98A0A8", more: restCount });
  // files not listed yet (the list arrives a moment after a folder opens)

  // sizes
  const headerH = running || stopped || note ? 104 : 96;
  const bodyH = Math.max(300, vp.height - pad * 2 - headerH - 16);
  const mapW = Math.floor(wide ? (vp.width - pad * 2 - 24) * 0.56 : vp.width - pad * 2);
  const mapH = Math.floor(wide ? bodyH - 28 : Math.max(150, Math.min(260, vp.height * 0.28)));

  const rects: TRect[] = [];
  squarify(tItems, 0, 0, mapW, mapH, rects);
  rectsRef.current = rects;
  // the canvas is drawn afresh whenever its colours change (a changed fill on its own doesn't always repaint)
  let paintSig = 5381;
  const paintText = (hover?.key ?? "") + "|" + here + "|" + rects.map((r) => r.item.key + r.item.color + (r.item.kids ? r.item.kids.map((k) => k.color).join("") : "")).join(";");
  for (let i = 0; i < paintText.length; i++) paintSig = ((paintSig * 33) ^ paintText.charCodeAt(i)) >>> 0;
  const filesPending = hereFiles.dir !== here || hereFiles.loading;

  const drawMap = (g: Graphics) => {
    g.rect(0, 0, mapW, mapH, { fill: "subtle", radius: 8 });
    for (const r of rects) {
      const { item } = r;
      const x = r.x + 1;
      const y = r.y + 1;
      const w = r.w - 2;
      const h = r.h - 2;
      if (w < 1 || h < 1) continue;
      const hot = !!hover && hover.key === item.key;
      if (item.kids && item.kids.length && w > 24 && h > 24) {
        g.rect(x, y, w, h, { fill: item.color, opacity: hot ? 0.34 : 0.22, radius: 3 });
        const strip = h > 44 && w > 50 ? 18 : 0;
        if (strip) {
          const label = fitLabel(`${item.label}  ${fmtBytes(item.size, win)}`, w);
          if (label) g.text(label, x + 6, y + 13, { color: "text", size: 11, weight: 600, align: "start" });
        }
        const inner: TRect[] = [];
        squarify(item.kids, x + 2, y + 2 + strip, w - 4, h - 4 - strip, inner);
        for (const k of inner) {
          if (k.w < 1.5 || k.h < 1.5) continue;
          g.rect(k.x + 0.5, k.y + 0.5, k.w - 1, k.h - 1, { fill: k.item.color, opacity: hot ? 0.95 : 0.78, radius: k.w > 12 && k.h > 12 ? 2 : 0 });
          if (k.w > 56 && k.h > 22) {
            const label = fitLabel(k.item.label, k.w, 6);
            if (label) g.text(label, k.x + 5, k.y + 13, { color: "#1b1b1f", size: 10, weight: 500, align: "start" });
          }
        }
      } else {
        g.rect(x, y, w, h, { fill: item.color, opacity: hot ? 1 : 0.85, radius: 3 });
        if (w > 46 && h > 20) {
          const label = fitLabel(item.label, w);
          if (label) g.text(label, x + 6, y + 14, { color: "#1b1b1f", size: 11, weight: 500, align: "start" });
          if (h > 36) {
            const sz = fitLabel(fmtBytes(item.size, win), w);
            if (sz) g.text(sz, x + 6, y + 28, { color: "#1b1b1f", size: 10, align: "start" });
          }
        }
      }
      if (hot) g.rect(x, y, w, h, { stroke: "text", width: 2, radius: 3 });
    }
    if (!rects.length && !filesPending) g.text(running ? "Measuring…" : "Nothing to draw: this folder is empty", mapW / 2, mapH / 2, { color: "muted", size: 13, align: "center" });
  };

  const hit = (x: number, y: number): TItem | null => {
    for (const r of rectsRef.current) if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) return r.item;
    return null;
  };
  const openDir = (d: number) => {
    setHere(d);
    setHover(null);
    setNote("");
  };
  const onPointer = (e: PointerEvent) => {
    const it = hit(e.x, e.y);
    if (e.type === "down") downRef.current = it?.key ?? null;
    else if (e.type === "up") {
      if (it && downRef.current === it.key && it.dir !== undefined && it.dir !== here) openDir(it.dir);
      downRef.current = null;
    }
    if ((it?.key ?? null) !== (hover?.key ?? null)) setHover(it);
  };

  // breadcrumb
  const trail: number[] = [];
  for (let at = here; at >= 0; at = t.parent[at]) trail.unshift(at);
  const crumbs: number[] = trail.length > 4 && !wide ? [trail[0], -1, ...trail.slice(-2)] : trail;

  const canRemove = !running;

  // largest files under here
  const prefix = t.path[here] ? t.path[here] + "/" : "";
  const bigFiles: RowItem[] = [];
  const topSorted = running ? [...scan.top].sort((a, b) => b.size - a.size) : scan.top;
  for (const f of topSorted) {
    if (prefix && !f.path.startsWith(prefix)) continue;
    bigFiles.push({ key: f.path, name: f.name, size: f.size, dir: f.dir, path: f.path, cat: f.cat, color: CATS[f.cat].color, sub: fullPath(parentRel(f.path)) });
    if (bigFiles.length >= 300) break;
  }

  const catRows = CATS.map((c, i) => ({ c, bytes: t.cat[here * NCAT + i] }))
    .filter((r) => r.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes);
  const extRows = here === 0 ? Object.entries(scan.exts).sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 12) : [];
  type TypeRow = { kind: "cat"; c: Cat; bytes: number } | { kind: "head" } | { kind: "ext"; x: string; bytes: number; count: number; cat: number };
  const typeRows: TypeRow[] = [
    ...catRows.map((r) => ({ kind: "cat" as const, c: r.c, bytes: r.bytes })),
    ...(extRows.length ? [{ kind: "head" as const }] : []),
    ...extRows.map(([x, r]) => ({ kind: "ext" as const, x, bytes: r.bytes, count: r.count, cat: r.cat })),
  ];

  const hoverText = hover
    ? hover.key.startsWith("rest:") || hover.key === "more" || hover.key === "own"
      ? `${hover.label} · ${fmtBytes(hover.size, win)}`
      : hover.own && hover.dir !== undefined
      ? `Files in ${t.name[hover.dir]} · ${fmtBytes(hover.size, win)}`
      : `${hover.label} · ${fmtBytes(hover.size, win)}${hover.dir !== undefined ? " · " + plural(t.files[hover.dir], "file", "files") : ""}`
    : running
      ? "Sizes grow as the scan goes"
      : "Press a folder to open it";

  const listH = wide ? bodyH - 52 : Math.max(220, vp.height - pad * 2 - headerH - mapH - 28 - 64);

  const header = (
    <Column gap={10}>
      <Row gap={12} align="center">
        {here !== 0 ? <Button variant="ghost" size="small" icon="arrow-left" tooltip="Up one folder" onPress={() => openDir(t.parent[here])} /> : null}
        <Column grow gap={2}>
          <Row gap={10} align="baseline" wrap>
            <Text variant={wide ? "title" : "heading"} lines={1}>
              {fmtBytes(hereSize, win)}
            </Text>
            <Text color="muted" lines={1}>
              {plural(t.files[here], "file", "files")} · {plural(t.folders[here], "folder", "folders")}
            </Text>
          </Row>
          <Row gap={4} align="center" wrap>
            {crumbs.map((d, i) =>
              d >= 0 ? (
                <Row key={"c" + d} gap={4} align="center">
                  {i > 0 ? <Icon name="chevron-right" size={12} color="muted" /> : null}
                  <Pressable radius="sm" padding={[2, 4]} hoverBackground="subtle" onPress={() => openDir(d)} disabled={d === here}>
                    <Text size="sm" color={d === here ? "text" : "muted"} weight={d === here ? 600 : 400} lines={1}>
                      {d === 0 ? fullPath("") : t.name[d]}
                    </Text>
                  </Pressable>
                </Row>
              ) : (
                <Row key="gap" gap={4} align="center">
                  <Icon name="chevron-right" size={12} color="muted" />
                  <Text size="sm" color="muted">
                    …
                  </Text>
                </Row>
              ),
            )}
          </Row>
        </Column>
        {running ? (
          <Button variant="secondary" icon="square" onPress={stop}>
            Stop
          </Button>
        ) : (
          <Row gap={8}>
            {stopped ? (
              <Button variant="primary" icon="play" onPress={resume}>
                Continue
              </Button>
            ) : null}
            <Button variant="ghost" icon="rotate-cw" tooltip="Scan again" onPress={() => startScan(scan.folder)} />
            <Button variant="ghost" icon="folder-open" tooltip="Pick another folder" onPress={pick} />
          </Row>
        )}
      </Row>
      {running ? (
        <Column gap={6}>
          <Progress />
          <Text size="sm" color="muted" lines={1}>
            Scanning · {fmtCount(t.files[0])} files · {fmtBytes(t.size[0], win)} · {fmtSecs(scan.elapsed)} · {scan.current || scan.folder.name}
          </Text>
        </Column>
      ) : (
        <Text size="sm" color={stopped ? "warning" : "muted"} lines={2}>
          {error
            ? error
            : stopped
              ? `Stopped early: sizes cover the ${fmtCount(t.files[0])} files counted so far.`
              : note || `Scanned ${plural(t.files[0], "file", "files")} in ${fmtSecs(scan.elapsed)}${scan.unreadable ? ` · ${plural(scan.unreadable, "folder", "folders")} couldn't be read` : ""}.`}
        </Text>
      )}
    </Column>
  );

  const mapBlock = (
    <Column gap={8} width={mapW}>
      <Canvas key={"map" + paintSig} width={mapW} height={mapH} draw={drawMap} onPointer={onPointer} />
      <Text size="sm" color="muted" lines={1}>
        {hoverText}
      </Text>
    </Column>
  );

  const empty = (text: string) => (
    <Column padding={24} align="center">
      <Text color="muted">{text}</Text>
    </Column>
  );

  const tabBlock = (
    <Column gap={8} grow>
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { value: "items", label: "Folders & files" },
          { value: "big", label: "Largest files" },
          { value: "types", label: "File types" },
        ]}
      />
      {tab === "items" ? (
        rows.length ? (
          <List
            height={listH}
            items={rows}
            itemKey={(r) => r.key}
            estimatedItemHeight={56}
            renderItem={(r) => <ItemRow item={r} share={r.size / hereTotal} win={win} canRemove={canRemove} onOpen={openDir} onRemove={setConfirm} />}
          />
        ) : (
          empty(running ? "Looking inside…" : hereFiles.loading ? "Loading…" : "This folder is empty.")
        )
      ) : null}
      {tab === "big" ? (
        bigFiles.length ? (
          <List
            height={listH}
            items={bigFiles}
            itemKey={(r) => r.key}
            estimatedItemHeight={64}
            renderItem={(r) => <ItemRow item={r} share={r.size / Math.max(1, bigFiles[0].size)} win={win} canRemove={canRemove} onOpen={openDir} onRemove={setConfirm} />}
          />
        ) : (
          empty("No files here.")
        )
      ) : null}
      {tab === "types" ? (
        typeRows.length ? (
          <List
            height={listH}
            items={typeRows}
            itemKey={(r, i) => (r.kind === "cat" ? r.c.id : r.kind === "ext" ? "x" + r.x : "head" + i)}
            renderItem={(r) =>
              r.kind === "cat" ? (
                <Row gap={12} align="center" padding={[8, 8]}>
                  <Icon name={r.c.icon} size={18} color={r.c.color} />
                  <Column grow gap={4}>
                    <Row gap={8} align="baseline">
                      <Text grow lines={1}>
                        {r.c.label}
                      </Text>
                      <Text mono size="sm" color="muted">
                        {fmtBytes(r.bytes, win)} · {Math.round((r.bytes / hereTotal) * 100)}%
                      </Text>
                    </Row>
                    <Row height={6} radius="full" background="subtle">
                      <Row width={`${Math.max(0.5, (r.bytes / hereTotal) * 100)}%`} height={6} radius="full" background={r.c.color} />
                    </Row>
                  </Column>
                </Row>
              ) : r.kind === "head" ? (
                <Column padding={[16, 8, 4, 8]}>
                  <Text variant="label" color="muted">
                    Biggest kinds of file
                  </Text>
                </Column>
              ) : (
                <Row gap={12} align="center" padding={[6, 8]}>
                  <Text mono size="sm" width={72} color={CATS[r.cat].color} lines={1}>
                    .{r.x}
                  </Text>
                  <Text grow size="sm" color="muted">
                    {plural(r.count, "file", "files")}
                  </Text>
                  <Text mono size="sm">
                    {fmtBytes(r.bytes, win)}
                  </Text>
                </Row>
              )
            }
          />
        ) : (
          empty("No files here.")
        )
      ) : null}
    </Column>
  );

  return (
    <Column height={vp.height} padding={pad} gap={16}>
      {header}
      {wide ? (
        <Row gap={24} grow align="start">
          {mapBlock}
          {tabBlock}
        </Row>
      ) : (
        <Column gap={12} grow>
          {mapBlock}
          {tabBlock}
        </Column>
      )}
      <Modal open={!!confirm} onClose={() => !removing && (setConfirm(null), setRemoveError(""), setNoBinWhy(""))} title={noBinWhy ? "Delete it for good?" : `Move to the ${bin}?`} size="sm">
        {confirm ? (
          <Column gap={16}>
            <Column gap={4}>
              <Text weight={600} lines={2}>
                {confirm.name}
              </Text>
              <Text color="muted" size="sm" lines={3}>
                {fmtBytes(confirm.size, win)}
                {confirm.cat === -1 ? ` · ${plural(t.files[confirm.dir], "file", "files")} inside` : ""} · {fullPath(confirm.path)}
              </Text>
            </Column>
            <Text size="sm">{noBinWhy ? `${noBinWhy}. Deleting it can't be undone.` : `You can put it back from the ${bin} until you empty it.`}</Text>
            {removeError ? (
              <Text color="danger" size="sm">
                {removeError}
              </Text>
            ) : null}
            <Row gap={8} justify="end">
              <Button variant="ghost" onPress={() => (setConfirm(null), setRemoveError(""), setNoBinWhy(""))} disabled={removing}>
                {noBinWhy ? "Leave it" : "Cancel"}
              </Button>
              {noBinWhy ? (
                <Button variant="danger" icon="trash-2" onPress={() => doRemove(true)} disabled={removing}>
                  {removing ? "Deleting…" : "Delete for good"}
                </Button>
              ) : (
                <Button variant="danger" icon="trash-2" onPress={() => doRemove()} disabled={removing}>
                  {removing ? "Moving…" : `Move to ${bin}`}
                </Button>
              )}
            </Row>
          </Column>
        ) : null}
      </Modal>
    </Column>
  );
}