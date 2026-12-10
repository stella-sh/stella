// Ren'Py Extractor's helper: finds a Ren'Py game's .rpa archives, reads their index (a zlib-compressed
// Python pickle, read here by a small pickle reader of its own; RPA-3.x XORs offsets and lengths with a
// key in the header) and unpacks them into a new folder inside the game's folder, with progress.
// It never runs anything from the game and only writes inside the folder it unpacks to.
// It answers only the App (x-stella-helper-token).
import { closeSync, existsSync, mkdirSync, openSync, readSync, readdirSync, statSync, writeSync, fstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { inflateSync } from "node:zlib";

const TOKEN = process.env.STELLA_HELPER_TOKEN ?? "";
const HOME = homedir();
const WIN = process.platform === "win32";
const HOMES = [...new Set([HOME, (() => { try { return realpathSync(HOME); } catch { return HOME; } })()])];
const shown = (p: string) => { for (const h of HOMES) if (p.startsWith(h + sep)) return `~${p.slice(h.length)}`; return p; };

// ───────── a pickle reader: the opcodes Ren'Py's index uses (protocols 0–5, Python 2 and 3) ─────────
const MARK = Symbol("mark");
class Bytes { constructor(readonly b: Uint8Array) {} }
type Py = null | boolean | number | bigint | string | Bytes | Py[] | Map<string, Py> | { global: string };

function unpickle(data: Uint8Array): Py {
  let i = 0;
  const stack: unknown[] = [];
  const memo = new Map<number, unknown>();
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const need = (n: number) => { if (i + n > data.length) throw new Error("The archive's index ends early."); };
  const u8 = () => { need(1); return data[i++]!; };
  const u16 = () => { need(2); const v = dv.getUint16(i, true); i += 2; return v; };
  const i32 = () => { need(4); const v = dv.getInt32(i, true); i += 4; return v; };
  const u32 = () => { need(4); const v = dv.getUint32(i, true); i += 4; return v; };
  const u64 = () => { need(8); const v = Number(dv.getBigUint64(i, true)); i += 8; return v; };
  const take = (n: number) => { need(n); const v = data.subarray(i, i + n); i += n; return v; };
  const line = () => { const at = data.indexOf(10, i); if (at < 0) throw new Error("The archive's index ends early."); const v = new TextDecoder("latin1").decode(data.subarray(i, at)); i = at + 1; return v; };
  const utf8 = (b: Uint8Array) => new TextDecoder().decode(b);
  const long = (b: Uint8Array): number | bigint => {
    if (!b.length) return 0;
    let v = 0n;
    for (let k = b.length - 1; k >= 0; k--) v = (v << 8n) | BigInt(b[k]!);
    if (b[b.length - 1]! & 0x80) v -= 1n << BigInt(8 * b.length);
    return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
  };
  const popMark = () => { const out: unknown[] = []; for (;;) { const v = stack.pop(); if (v === MARK) return out.reverse(); if (stack.length === 0 && v === undefined) throw new Error("Damaged index (no mark)."); out.push(v); } };
  const top = () => stack[stack.length - 1];
  const key = (k: unknown) => (k instanceof Bytes ? utf8(k.b) : String(k));
  const setItems = (d: unknown, kv: unknown[]) => { if (!(d instanceof Map)) throw new Error("Damaged index (not a dict)."); for (let k = 0; k + 1 < kv.length; k += 2) d.set(key(kv[k]), kv[k + 1] as Py); };
  // _codecs.encode(text, "latin1") is how Python 3 pickles bytes at protocol 2
  const call = (fn: unknown, args: unknown): unknown => {
    const name = (fn as { global?: string })?.global;
    const a = args as unknown[];
    if (name === "_codecs encode" && typeof a?.[0] === "string") return new Bytes(Uint8Array.from(a[0], (c) => c.charCodeAt(0) & 0xff));
    if (name === "__builtin__ bytes" || name === "builtins bytes") return new Bytes(new Uint8Array());
    if (name === "__builtin__ set" || name === "builtins set" || name === "__builtin__ frozenset" || name === "builtins frozenset") return a?.[0] ?? [];
    throw new Error(`This archive's index uses ${name?.replace(" ", ".") ?? "an object"}, which a standard Ren'Py archive doesn't.`);
  };
  for (;;) {
    const op = u8();
    switch (op) {
      case 0x80: u8(); break; // PROTO
      case 0x95: take(8); break; // FRAME
      case 0x2e: return stack.pop() as Py; // STOP
      case 0x28: stack.push(MARK); break;
      case 0x4e: stack.push(null); break;
      case 0x88: stack.push(true); break;
      case 0x89: stack.push(false); break;
      case 0x4a: stack.push(i32()); break; // BININT
      case 0x4b: stack.push(u8()); break; // BININT1
      case 0x4d: stack.push(u16()); break; // BININT2
      case 0x8a: stack.push(long(take(u8()))); break; // LONG1
      case 0x8b: stack.push(long(take(i32()))); break; // LONG4
      case 0x49: { const s = line(); stack.push(s === "01" ? true : s === "00" ? false : Number(s)); break; } // INT
      case 0x4c: { const s = line().replace(/L$/, ""); const b = BigInt(s); stack.push(b >= BigInt(Number.MIN_SAFE_INTEGER) && b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : b); break; } // LONG
      case 0x47: { need(8); stack.push(dv.getFloat64(i, false)); i += 8; break; } // BINFLOAT
      case 0x46: stack.push(Number(line())); break; // FLOAT
      case 0x58: stack.push(utf8(take(u32()))); break; // BINUNICODE
      case 0x8c: stack.push(utf8(take(u8()))); break; // SHORT_BINUNICODE
      case 0x8d: stack.push(utf8(take(u64()))); break; // BINUNICODE8
      case 0x56: stack.push(line().replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))); break; // UNICODE
      case 0x54: stack.push(new Bytes(take(i32()))); break; // BINSTRING
      case 0x55: stack.push(new Bytes(take(u8()))); break; // SHORT_BINSTRING
      case 0x53: { // STRING: a quoted Python 2 literal
        const s = line().trim().slice(1, -1);
        const out: number[] = [];
        for (let k = 0; k < s.length; k++) {
          const c = s[k]!;
          if (c !== "\\") { out.push(c.charCodeAt(0) & 0xff); continue; }
          const n = s[++k]!;
          if (n === "x") { out.push(parseInt(s.slice(k + 1, k + 3), 16)); k += 2; }
          else if (/[0-7]/.test(n)) { const m = /^[0-7]{1,3}/.exec(s.slice(k))![0]; out.push(parseInt(m, 8)); k += m.length - 1; }
          else out.push(({ n: 10, r: 13, t: 9, "0": 0 } as Record<string, number>)[n] ?? n.charCodeAt(0));
        }
        stack.push(new Bytes(Uint8Array.from(out)));
        break;
      }
      case 0x42: stack.push(new Bytes(take(u32()))); break; // BINBYTES
      case 0x43: stack.push(new Bytes(take(u8()))); break; // SHORT_BINBYTES
      case 0x8e: stack.push(new Bytes(take(u64()))); break; // BINBYTES8
      case 0x96: stack.push(new Bytes(take(u64()))); break; // BYTEARRAY8
      case 0x7d: stack.push(new Map()); break; // EMPTY_DICT
      case 0x64: { const kv = popMark(); const d = new Map(); setItems(d, kv); stack.push(d); break; } // DICT
      case 0x73: { const v = stack.pop(); const k = stack.pop(); setItems(top(), [k, v]); break; } // SETITEM
      case 0x75: { const kv = popMark(); setItems(top(), kv); break; } // SETITEMS
      case 0x5d: stack.push([]); break; // EMPTY_LIST
      case 0x6c: stack.push(popMark()); break; // LIST
      case 0x61: { const v = stack.pop(); (top() as unknown[]).push(v); break; } // APPEND
      case 0x65: { const vs = popMark(); (top() as unknown[]).push(...vs); break; } // APPENDS
      case 0x29: stack.push([]); break; // EMPTY_TUPLE
      case 0x74: stack.push(popMark()); break; // TUPLE
      case 0x85: stack.push([stack.pop()]); break; // TUPLE1
      case 0x86: { const b = stack.pop(); const a = stack.pop(); stack.push([a, b]); break; }
      case 0x87: { const c = stack.pop(); const b = stack.pop(); const a = stack.pop(); stack.push([a, b, c]); break; }
      case 0x8f: stack.push([]); break; // EMPTY_SET
      case 0x90: { const vs = popMark(); (top() as unknown[]).push(...vs); break; } // ADDITEMS
      case 0x91: stack.push(popMark()); break; // FROZENSET
      case 0x70: memo.set(Number(line()), top()); break; // PUT
      case 0x71: memo.set(u8(), top()); break; // BINPUT
      case 0x72: memo.set(u32(), top()); break; // LONG_BINPUT
      case 0x94: memo.set(memo.size, top()); break; // MEMOIZE
      case 0x67: stack.push(memo.get(Number(line()))); break; // GET
      case 0x68: stack.push(memo.get(u8())); break; // BINGET
      case 0x6a: stack.push(memo.get(u32())); break; // LONG_BINGET
      case 0x63: { const mod = line(); const name = line(); stack.push({ global: `${mod} ${name}` }); break; } // GLOBAL
      case 0x93: { const name = stack.pop(); const mod = stack.pop(); stack.push({ global: `${mod} ${name}` }); break; } // STACK_GLOBAL
      case 0x52: { const args = stack.pop(); const fn = stack.pop(); stack.push(call(fn, args)); break; } // REDUCE
      case 0x30: stack.pop(); break; // POP
      case 0x31: popMark(); break; // POP_MARK
      case 0x32: stack.push(top()); break; // DUP
      default: throw new Error(`This archive's index isn't a standard Ren'Py one (pickle opcode 0x${op.toString(16)}).`);
    }
  }
}

// ───────── archives ─────────
type Chunk = [offset: number, length: number, prefix: Uint8Array];
type Entry = { name: string; size: number; chunks: Chunk[] };
type Archive = { path: string; name: string; size: number; version: string; entries: Entry[]; error?: string; index?: string };

const num = (v: Py): number => (typeof v === "bigint" ? Number(v) : typeof v === "number" ? v : NaN);

function readHeader(fd: number): string {
  const buf = Buffer.alloc(80);
  const n = readSync(fd, buf, 0, 80, 0);
  const s = buf.subarray(0, n).toString("latin1");
  return s.split("\n")[0] ?? "";
}

function readIndex(path: string, fd: number, offset: number, end: number): Map<string, Py> {
  const len = end - offset;
  if (!(offset >= 0) || len <= 0 || len > 512 * 1024 * 1024) throw new Error("Its index isn't where the header says.");
  const buf = Buffer.alloc(len);
  readSync(fd, buf, 0, len, offset);
  let raw: Uint8Array;
  try { raw = inflateSync(buf); } catch { throw new Error("Its index isn't compressed the way Ren'Py does it. The game may use its own archive format."); }
  const idx = unpickle(raw);
  if (!(idx instanceof Map)) throw new Error("Its index isn't a list of files.");
  return idx;
}

function entriesOf(idx: Map<string, Py>, key: number, size: number): Entry[] | null {
  const out: Entry[] = [];
  for (const [name, list] of idx) {
    if (!Array.isArray(list)) continue;
    const chunks: Chunk[] = [];
    let total = 0;
    for (const t of list) {
      if (!Array.isArray(t) || t.length < 2) continue;
      const off = num(t[0]!), ln = num(t[1]!);
      const o = key ? Number(BigInt(off) ^ BigInt(key)) : off;
      const l = key ? Number(BigInt(ln) ^ BigInt(key)) : ln;
      const p = t[2] instanceof Bytes ? t[2].b : typeof t[2] === "string" ? Uint8Array.from(t[2] as string, (c) => c.charCodeAt(0) & 0xff) : new Uint8Array();
      if (!(o >= 0 && l >= 0 && o + l <= size)) return null;
      chunks.push([o, l, p]);
      total += l + p.length;
    }
    out.push({ name, size: total, chunks });
  }
  return out;
}

function openArchive(path: string): Archive {
  const size = statSync(path).size;
  const a: Archive = { path, name: basename(path), size, version: "", entries: [] };
  const rpi = path.replace(/\.rpa$/i, ".rpi");
  let fd = -1;
  try {
    fd = openSync(path, "r");
    const head = readHeader(fd);
    const parts = head.trim().split(/\s+/);
    const hex = (s?: string) => (s && /^[0-9a-f]+$/i.test(s) ? parseInt(s, 16) : NaN);
    if (/^RPA-[234]\.\d$/.test(parts[0] ?? "") || parts[0] === "ALT-1.0") {
      a.version = parts[0]!;
      const offset = a.version === "ALT-1.0" ? hex(parts[2]) : hex(parts[1]);
      const idx = readIndex(path, fd, offset, size);
      if (a.version === "RPA-2.0") { a.entries = entriesOf(idx, 0, size) ?? []; }
      else {
        // the key: RPA-3.0 keeps it in the third field; variants spread it over the fields after the offset
        const fields = (a.version === "ALT-1.0" ? [parts[1]] : parts.slice(2)).map(hex).filter((n) => !Number.isNaN(n));
        const keys = [fields[0], fields.reduce((x, y) => x ^ y, 0), fields[fields.length - 1], a.version === "ALT-1.0" ? (fields[0]! ^ 0xdabe8df0) >>> 0 : undefined].filter((k): k is number => k !== undefined && !Number.isNaN(k));
        let got: Entry[] | null = null;
        for (const k of [...new Set(keys)]) if ((got = entriesOf(idx, k, size))) break;
        if (!got) throw new Error("Its file list doesn't fit the archive. The game may use its own variant of the format.");
        a.entries = got;
      }
    } else if (existsSync(rpi)) {
      a.version = "RPA-1.0";
      const ifd = openSync(rpi, "r");
      try { a.entries = entriesOf(readIndex(rpi, ifd, 0, statSync(rpi).size), 0, size) ?? []; } finally { closeSync(ifd); }
      a.index = rpi;
    } else {
      a.version = (head.split(/\s/)[0] ?? "").replace(/[^\x20-\x7e]/g, "").slice(0, 12) || "unknown";
      throw new Error(head.startsWith("RPA-") ? `${head.slice(0, 7)} is a version this doesn't know.` : "It doesn't start like a Ren'Py archive. The game may hide its files with its own format.");
    }
  } catch (e) {
    a.error = (e as Error).message;
  } finally {
    if (fd >= 0) closeSync(fd);
  }
  return a;
}

// ───────── finding the game ─────────
const SKIP = new Set(["node_modules", ".git", "saves", "cache", "__pycache__", "extracted"]);
function walk(dir: string, depth: number, out: { rpa: string[]; rpyc: number; rpy: number; seen: number }) {
  if (depth < 0 || out.seen > 40000) return;
  let names: import("node:fs").Dirent[];
  try { names = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const d of names) {
    out.seen++;
    const p = join(dir, d.name);
    if (d.isDirectory()) { if (!SKIP.has(d.name.toLowerCase())) walk(p, depth - 1, out); continue; }
    const ext = extname(d.name).toLowerCase();
    if (ext === ".rpa") out.rpa.push(p);
    else if (ext === ".rpyc") out.rpyc++;
    else if (ext === ".rpy") out.rpy++;
  }
}

const KINDS: Record<string, string> = {};
for (const e of ["png", "jpg", "jpeg", "webp", "avif", "gif", "bmp", "svg"]) KINDS[e] = "Images";
for (const e of ["ogg", "opus", "mp3", "wav", "flac", "m4a", "aac"]) KINDS[e] = "Audio";
for (const e of ["webm", "mp4", "mkv", "ogv", "avi", "mov", "m4v"]) KINDS[e] = "Video";
for (const e of ["rpy", "rpyc", "rpym", "rpymc", "py", "pyc", "pyo"]) KINDS[e] = "Scripts";
for (const e of ["ttf", "otf", "ttc", "woff", "woff2"]) KINDS[e] = "Fonts";
const kindOf = (n: string) => KINDS[extname(n).slice(1).toLowerCase()] ?? "Other";

let opened: { root: string; archives: Archive[] } | null = null;

function scan(path: string) {
  if (!existsSync(path)) throw new Error("It isn't there anymore.");
  const st = statSync(path);
  let root = st.isDirectory() ? path : dirname(path);
  if (!st.isDirectory() && basename(root).toLowerCase() === "game") root = dirname(root);
  const found = { rpa: [] as string[], rpyc: 0, rpy: 0, seen: 0 };
  if (!st.isDirectory() && /\.rp[ai]$/i.test(path)) found.rpa.push(path.replace(/\.rpi$/i, ".rpa"));
  else walk(root, 6, found);
  found.rpa.sort((x, y) => x.localeCompare(y));
  const archives = found.rpa.filter((p) => existsSync(p)).map(openArchive);
  opened = { root, archives };
  // Later archives win when two hold the same name, as in the game.
  const files = new Map<string, [number, string, number]>();
  archives.forEach((a, ai) => a.entries.forEach((e) => files.set(e.name, [ai, e.name, e.size])));
  const kinds: Record<string, { n: number; bytes: number }> = {};
  for (const [, [, n, s]] of files) { const k = kindOf(n); (kinds[k] ??= { n: 0, bytes: 0 }).n++; kinds[k]!.bytes += s; }
  const game = basename(root).toLowerCase() === "game" ? basename(dirname(root)) : basename(root);
  return {
    root, rootShown: shown(root), game,
    out: join(root, "extracted"), outShown: shown(join(root, "extracted")),
    archives: archives.map((a) => ({ path: a.path, rel: a.path.startsWith(root + sep) ? a.path.slice(root.length + 1) : a.name, name: a.name, size: a.size, version: a.version, count: a.entries.length, bytes: a.entries.reduce((s, e) => s + e.size, 0), error: a.error })),
    files: [...files.values()],
    kinds, rpyc: found.rpyc, rpy: found.rpy,
  };
}

// ───────── unpacking ─────────
type Job = { total: number; done: number; bytes: number; totalBytes: number; current: string; out: string; finished: boolean; cancelled: boolean; error: string; failed: string[]; started: number };
let job: Job | null = null;

function safeRel(name: string): string | null {
  const parts = name.replace(/\\/g, "/").split("/").filter((s) => s && s !== "." && s !== "..").map((s) => (WIN ? s.replace(/[<>:"|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "_") : s.replace(/\x00/g, "_")));
  return parts.length ? parts.join(sep) : null;
}

async function unpack(names: string[] | null, out: string) {
  if (!opened) throw new Error("Open a game first.");
  if (job && !job.finished) throw new Error("It’s already unpacking.");
  const want = names ? new Set(names) : null;
  const pick = new Map<string, [Archive, Entry]>();
  for (const a of opened.archives) for (const e of a.entries) if (!want || want.has(e.name)) pick.set(e.name, [a, e]);
  const list = [...pick.values()];
  const base = resolve(out);
  mkdirSync(base, { recursive: true });
  const j: Job = (job = { total: list.length, done: 0, bytes: 0, totalBytes: list.reduce((s, [, e]) => s + e.size, 0), current: "", out: base, finished: false, cancelled: false, error: "", failed: [], started: Date.now() });
  const fds = new Map<string, number>();
  const BUF = 4 * 1024 * 1024;
  const buf = Buffer.alloc(BUF);
  (async () => {
    try {
      for (const [a, e] of list) {
        if (j.cancelled) break;
        j.current = e.name;
        const rel = safeRel(e.name);
        const dest = rel ? resolve(base, rel) : "";
        if (!rel || !(dest === base || dest.startsWith(base + sep))) { j.failed.push(e.name); j.done++; continue; }
        let fd = fds.get(a.path);
        if (fd === undefined) { fd = openSync(a.path, "r"); fds.set(a.path, fd); }
        let wfd = -1;
        try {
          mkdirSync(dirname(dest), { recursive: true });
          wfd = openSync(dest, "w");
          for (const [off, len, prefix] of e.chunks) {
            if (prefix.length) { writeSync(wfd, prefix); j.bytes += prefix.length; }
            let at = 0;
            while (at < len) {
              const n = readSync(fd, buf, 0, Math.min(BUF, len - at), off + at);
              if (n <= 0) throw new Error("The archive ends early.");
              writeSync(wfd, buf, 0, n);
              at += n;
              j.bytes += n;
              if (n === BUF) await new Promise((r) => setImmediate(r));
            }
          }
        } catch (err) {
          j.failed.push(`${e.name}: ${(err as Error).message}`);
        } finally {
          if (wfd >= 0) closeSync(wfd);
        }
        j.done++;
        if (j.done % 25 === 0) await new Promise((r) => setImmediate(r));
      }
    } catch (err) {
      j.error = (err as Error).message;
    } finally {
      for (const fd of fds.values()) closeSync(fd);
      j.current = "";
      j.finished = true;
    }
  })();
  return { started: true, total: j.total, out: base };
}

// ───────── decompiling scripts: unrpyc v2.0.4 (Python 3.9+), each file checked against its pinned SHA-256 ─────────
const DATA = process.env.STELLA_HELPER_DATA || join(HOME, ".stella-renpy-extractor");
const UNRPYC_COMMIT = "3ae8334ed71a05535927dcc559663d3aca51215b";
const UNRPYC: Record<string, string> = {
  "unrpyc.py": "b1b675eb1695783d610d6ed9206ff182b9a93730c07820206ce42bcdb20b2b71",
  "deobfuscate.py": "eba39393bbebf73fccbbc6ab247b4c0b973fa399921a1f8233279e858e1c7a54",
  "decompiler/__init__.py": "29a9f118e546759903d8298cbefa05ce2dcb0d56ae4988ca007dc47ce64b307f",
  "decompiler/astdump.py": "2eec53000a74694d69a0c743770c9c3fbfbde88b90c162167ad0061e3a5f31d3",
  "decompiler/atldecompiler.py": "af477495961bf966a0abfbd6260c75bd126db6e2fb560fcfd1936809c3061e06",
  "decompiler/magic.py": "358644232f0dfc37c8993135142019f734ddd6033bbdd5246d20575d71f14023",
  "decompiler/renpycompat.py": "7485333ca92e8025263dd7b8eac478d64c5a185f6327bf51a8968e64f5e005d6",
  "decompiler/sl2decompiler.py": "2ef32f573cce822ad20075f4a53d5a11d98acfd49a7c8ca8dd69629313524ed1",
  "decompiler/testcasedecompiler.py": "76672ad24bebfac5362ca3991b8c149e4672efeaae4019cb9b4a253446ee3490",
  "decompiler/translate.py": "b5678a0511179db901508bf4ae60d6086744e4b75143d074a688ee64a040bc58",
  "decompiler/util.py": "5762a72f26982ee1b6491b6b575e3bae839b08891623727f22cfd435461e2974",
  "LICENSE": "766c195777d0e687bc11ecb91a2fc8956f9dd65b804b93308684125cfe8ea5dd",
};
const UNRPYC_DIR = join(DATA, `unrpyc-${UNRPYC_COMMIT.slice(0, 10)}`);

async function runText(cmd: string[], timeoutMs = 8000): Promise<{ code: number; out: string }> {
  try {
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const timer = setTimeout(() => p.kill(), timeoutMs);
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    const code = await p.exited;
    clearTimeout(timer);
    return { code, out: out + err };
  } catch {
    return { code: -1, out: "" };
  }
}

let python: { cmd: string[]; version: string } | null | undefined;
async function findPython() {
  if (python !== undefined) return python;
  const tries: string[][] = WIN ? [["py", "-3"], ["python"], ["python3"]] : [["/opt/homebrew/bin/python3"], ["/usr/local/bin/python3"], ["python3"], ["python"]];
  for (const t of tries) {
    if (t[0]!.startsWith("/") && !existsSync(t[0]!)) continue;
    const bin = t[0]!.startsWith("/") ? t[0]! : Bun.which(t[0]!);
    if (!bin) continue;
    // macOS's /usr/bin/python3 is a stub that offers to install the developer tools when they're missing
    if (process.platform === "darwin" && bin === "/usr/bin/python3" && (await runText(["xcode-select", "-p"])).code !== 0) continue;
    const r = await runText([bin, ...t.slice(1), "-c", "import sys;print('%d.%d' % sys.version_info[:2])"]);
    const m = /^(\d+)\.(\d+)/.exec(r.out.trim());
    if (r.code === 0 && m && (Number(m[1]) > 3 || (Number(m[1]) === 3 && Number(m[2]) >= 9))) return (python = { cmd: [bin, ...t.slice(1)], version: m[0] });
  }
  return (python = null);
}

async function getUnrpyc() {
  const { createHash } = await import("node:crypto");
  const { readFileSync, writeFileSync, renameSync } = await import("node:fs");
  for (const [rel, sum] of Object.entries(UNRPYC)) {
    const dest = join(UNRPYC_DIR, rel);
    if (existsSync(dest) && createHash("sha256").update(readFileSync(dest)).digest("hex") === sum) continue;
    const res = await fetch(`https://raw.githubusercontent.com/CensoredUsername/unrpyc/${UNRPYC_COMMIT}/${rel}`, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`Couldn’t download the decompiler (${res.status}). Check the internet connection.`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== sum) throw new Error("The decompiler that downloaded doesn’t match the one this App trusts, so it wasn’t used.");
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest + ".part", bytes);
    renameSync(dest + ".part", dest);
  }
  return join(UNRPYC_DIR, "unrpyc.py");
}

type Dec = { total: number; done: number; ok: number; kept: number; unreadable: number; failed: string[]; finished: boolean; error: string; out: string; current: string };
let dec: Dec | null = null;

function listRpyc(dir: string, out: string[], skip?: string, depth = 8) {
  if (depth < 0 || out.length > 20000) return;
  let names: import("node:fs").Dirent[];
  try { names = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const d of names) {
    const p = join(dir, d.name);
    if (d.isDirectory()) { if (p !== skip && !["saves", "cache", "__pycache__"].includes(d.name.toLowerCase())) listRpyc(p, out, skip, depth - 1); }
    else if (/\.rpym?c$/i.test(d.name)) out.push(p);
  }
}

async function decompile(out: string) {
  if (!opened) throw new Error("Open a game first.");
  if (dec && !dec.finished) throw new Error("It’s already decompiling.");
  const py = await findPython();
  if (!py) throw new Error("Decompiling needs Python 3.9 or newer on this computer.");
  const base = resolve(out);
  mkdirSync(base, { recursive: true });
  const d: Dec = (dec = { total: 0, done: 0, ok: 0, kept: 0, unreadable: 0, failed: [], finished: false, error: "", out: base, current: "Getting the decompiler…" });
  (async () => {
    try {
      const script = await getUnrpyc();
      // The game's own .rpy files, where it shipped them, are kept: unrpyc skips a script whose .rpy exists.
      // scripts the game keeps outside its archives join the unpacked ones (paths as the game sees them, from game/)
      const { copyFileSync } = await import("node:fs");
      const loose: string[] = [];
      listRpyc(opened!.root, loose, base);
      for (const src of loose) {
        const rel = src.slice(opened!.root.length + 1).split(sep);
        const at = rel.findIndex((s) => s.toLowerCase() === "game");
        const dest = join(base, ...(at >= 0 ? rel.slice(at + 1) : rel));
        if (!existsSync(dest)) { mkdirSync(dirname(dest), { recursive: true }); copyFileSync(src, dest); }
      }
      const all: string[] = [];
      listRpyc(base, all);
      d.total = all.length;
      if (!all.length) { d.error = "This game has no compiled scripts (.rpyc) to decompile."; return; }
      d.current = "";
      const p = Bun.spawn([...py.cmd, "-E", "-s", script, base], { cwd: UNRPYC_DIR, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
      let tail = "";
      const read = async (stream: ReadableStream<Uint8Array>) => {
        const dec8 = new TextDecoder();
        for await (const chunk of stream) {
          tail += dec8.decode(chunk, { stream: true });
          const lines = tail.split(/\r?\n/);
          tail = lines.pop() ?? "";
          for (const l of lines) {
            const m = /^(?:Decompiling|Skipping) (.+?)(?: to |\. )/.exec(l);
            if (m) { d.done++; d.current = basename(m[1]!); }
            const f = /^Error while decompiling (.+?):?$/.exec(l.trim());
            if (f) d.failed.push(basename(f[1]!));
            const count = (re: RegExp) => Number(re.exec(l)?.[1] ?? NaN);
            const ok = count(/> (\d+) files? were successfully decompiled/);
            if (!Number.isNaN(ok)) d.ok = ok;
            const kept = count(/> (\d+) files? were skipped/);
            if (!Number.isNaN(kept)) d.kept = kept;
            const bad = count(/> (\d+) files? did not have the correct header/);
            if (!Number.isNaN(bad)) d.unreadable = bad;
          }
        }
      };
      await Promise.all([read(p.stdout), read(p.stderr), p.exited]);
      if (!d.ok && !d.kept && d.failed.length === 0 && (await p.exited) !== 0) d.error = "The decompiler stopped with an error.";
      d.failed = [...new Set(d.failed)];
    } catch (err) {
      d.error = (err as Error).message;
    } finally {
      d.current = "";
      d.finished = true;
    }
  })();
  return { started: true };
}
function reveal(path: string) {
  if (!existsSync(path)) throw new Error("That folder isn’t there anymore.");
  const cmd = WIN ? ["explorer.exe", path] : process.platform === "darwin" ? ["open", path] : ["xdg-open", path];
  Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  return { ok: true };
}

function explain(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") return "It isn’t there anymore.";
  if (code === "EACCES" || code === "EPERM") return "The system won’t let Stella use that folder. Pick another place to unpack to.";
  if (code === "ENOSPC") return "The disk is full.";
  return (error as Error)?.message || String(error);
}

Bun.serve({
  port: Number(process.env.PORT) || 0,
  hostname: "127.0.0.1",
  idleTimeout: 120,
  async fetch(req) {
    if (!TOKEN || req.headers.get("x-stella-helper-token") !== TOKEN) return new Response("forbidden", { status: 403 });
    const url = new URL(req.url);
    try {
      if (url.pathname === "/ok") return Response.json({ ok: true, version: 1 });
      const body = (req.method === "POST" ? await req.json().catch(() => ({})) : {}) as { path?: string; names?: string[] | null; out?: string };
      if (url.pathname === "/scan") { if (typeof body.path !== "string") throw new Error("Nothing picked."); return Response.json(scan(body.path)); }
      if (url.pathname === "/unpack") return Response.json(await unpack(Array.isArray(body.names) ? body.names : null, typeof body.out === "string" && body.out ? body.out : join(opened?.root ?? HOME, "extracted")));
      if (url.pathname === "/progress") return Response.json(job ? { ...job, outShown: shown(job.out), failed: job.failed.slice(0, 50), failedCount: job.failed.length } : null);
      if (url.pathname === "/cancel") { if (job) job.cancelled = true; return Response.json({ ok: true }); }
      if (url.pathname === "/python") { const p = await findPython(); return Response.json({ python: p?.version ?? null }); }
      if (url.pathname === "/decompile") return Response.json(await decompile(typeof body.out === "string" && body.out ? body.out : join(opened?.root ?? HOME, "extracted")));
      if (url.pathname === "/decompile-progress") return Response.json(dec ? { ...dec, outShown: shown(dec.out), failed: dec.failed.slice(0, 50) } : null);
      if (url.pathname === "/reveal") { if (typeof body.path !== "string") throw new Error("No folder."); return Response.json(reveal(body.path)); }
    } catch (error) {
      return Response.json({ error: explain(error) });
    }
    return new Response("not found", { status: 404 });
  },
});