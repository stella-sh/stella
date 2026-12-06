import { EventEmitter } from "./events";
import { N, fromUtf8, sinkRouter, view } from "./natives";
import { Buffer } from "./buffer";
import { Readable, Writable } from "./stream";
import { setInterval, clearInterval } from "./timers";
import { join } from "./path";
import { fileURLToPath } from "./url";

type PathLike = string | URL | Uint8Array;
type Data = string | ArrayBufferView | ArrayBuffer;
type Enc = { encoding?: string | null; flag?: string; mode?: number } | string | null | undefined;

const p = (path: PathLike): string => (typeof path === "string" ? path : path instanceof URL ? fileURLToPath(path) : fromUtf8(path));
const encOf = (o: Enc) => (typeof o === "string" ? o : o?.encoding ?? null);
const bytes = (d: Data): Uint8Array | string => (typeof d === "string" ? d : view(d as ArrayBufferView));

export const constants = {
  F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1,
  O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 0o100, O_EXCL: 0o200, O_NOCTTY: 0o400, O_TRUNC: 0o1000, O_APPEND: 0o2000, O_DIRECTORY: 0o200000, O_NOFOLLOW: 0o400000, O_SYNC: 0o4010000, O_NONBLOCK: 0o4000,
  S_IFMT: 0o170000, S_IFREG: 0o100000, S_IFDIR: 0o40000, S_IFLNK: 0o120000, S_IFIFO: 0o10000, S_IFSOCK: 0o140000, S_IFCHR: 0o20000, S_IFBLK: 0o60000,
  COPYFILE_EXCL: 1, COPYFILE_FICLONE: 2, COPYFILE_FICLONE_FORCE: 4, UV_FS_O_FILEMAP: 0,
};
const FLAGS: Record<string, number> = {
  r: 0, "r+": 2, rs: 0, "rs+": 2, w: 0o1101, wx: 0o1301, "w+": 0o1102, "wx+": 0o1302, a: 0o2101, ax: 0o2301, "a+": 0o2102, "ax+": 0o2302, as: 0o2101, "as+": 0o2102,
};
const flagsOf = (f: string | number | undefined, fallback: string) => (typeof f === "number" ? f : FLAGS[f ?? fallback] ?? 0);

export class Stats {
  dev: number; ino: number; mode: number; nlink: number; uid: number; gid: number; rdev: number; size: number; blksize: number; blocks: number;
  atimeMs: number; mtimeMs: number; ctimeMs: number; birthtimeMs: number;
  constructor(s: Float64Array) {
    this.dev = s[0]!; this.ino = s[1]!; this.mode = s[2]!; this.nlink = s[3]!; this.uid = s[4]!; this.gid = s[5]!; this.rdev = s[6]!;
    this.size = s[7]!; this.blksize = s[8]!; this.blocks = s[9]!; this.atimeMs = s[10]!; this.mtimeMs = s[11]!; this.ctimeMs = s[12]!; this.birthtimeMs = s[13]!;
  }
  get atime() { return new Date(this.atimeMs); }
  get mtime() { return new Date(this.mtimeMs); }
  get ctime() { return new Date(this.ctimeMs); }
  get birthtime() { return new Date(this.birthtimeMs); }
  isFile() { return (this.mode & constants.S_IFMT) === constants.S_IFREG; }
  isDirectory() { return (this.mode & constants.S_IFMT) === constants.S_IFDIR; }
  isSymbolicLink() { return (this.mode & constants.S_IFMT) === constants.S_IFLNK; }
  isFIFO() { return (this.mode & constants.S_IFMT) === constants.S_IFIFO; }
  isSocket() { return (this.mode & constants.S_IFMT) === constants.S_IFSOCK; }
  isCharacterDevice() { return (this.mode & constants.S_IFMT) === constants.S_IFCHR; }
  isBlockDevice() { return (this.mode & constants.S_IFMT) === constants.S_IFBLK; }
}
export class BigIntStats {
  dev: bigint; ino: bigint; mode: bigint; nlink: bigint; uid: bigint; gid: bigint; rdev: bigint; size: bigint; blksize: bigint; blocks: bigint;
  atimeMs: bigint; mtimeMs: bigint; ctimeMs: bigint; birthtimeMs: bigint; atimeNs: bigint; mtimeNs: bigint; ctimeNs: bigint; birthtimeNs: bigint;
  constructor(s: Float64Array) {
    const b = (i: number) => BigInt(Math.trunc(s[i]!));
    const ns = (i: number) => BigInt(Math.trunc(s[i]!)) * 1_000_000n + BigInt(Math.round((s[i]! % 1) * 1e6));
    this.dev = b(0); this.ino = b(1); this.mode = b(2); this.nlink = b(3); this.uid = b(4); this.gid = b(5); this.rdev = b(6);
    this.size = b(7); this.blksize = b(8); this.blocks = b(9); this.atimeMs = b(10); this.mtimeMs = b(11); this.ctimeMs = b(12); this.birthtimeMs = b(13);
    this.atimeNs = ns(10); this.mtimeNs = ns(11); this.ctimeNs = ns(12); this.birthtimeNs = ns(13);
  }
  get atime() { return new Date(Number(this.atimeMs)); }
  get mtime() { return new Date(Number(this.mtimeMs)); }
  get ctime() { return new Date(Number(this.ctimeMs)); }
  get birthtime() { return new Date(Number(this.birthtimeMs)); }
  private kind() { return Number(this.mode) & constants.S_IFMT; }
  isFile() { return this.kind() === constants.S_IFREG; }
  isDirectory() { return this.kind() === constants.S_IFDIR; }
  isSymbolicLink() { return this.kind() === constants.S_IFLNK; }
  isFIFO() { return this.kind() === constants.S_IFIFO; }
  isSocket() { return this.kind() === constants.S_IFSOCK; }
  isCharacterDevice() { return this.kind() === constants.S_IFCHR; }
  isBlockDevice() { return this.kind() === constants.S_IFBLK; }
}
type StatOpts = { bigint?: boolean } | undefined;
type StatsFor<O> = O extends { bigint: true } ? BigIntStats : Stats;
const statsOf = <O extends StatOpts>(s: Float64Array, o?: O) => (o?.bigint ? new BigIntStats(s) : new Stats(s)) as StatsFor<O>;export class Dirent {
  constructor(readonly name: string, private readonly kind: number, readonly parentPath: string) {}
  get path() { return this.parentPath; }
  isFile() { return this.kind === 1; }
  isDirectory() { return this.kind === 2; }
  isSymbolicLink() { return this.kind === 3; }
  isFIFO() { return false; }
  isSocket() { return false; }
  isCharacterDevice() { return false; }
  isBlockDevice() { return false; }
}
const decode = (buf: ArrayBuffer, enc: string | null) => (enc ? Buffer.from(buf).toString(enc) : Buffer.from(buf));
const dirents = (dir: string, [names, kinds]: [string[], Uint8Array | null]) => names.map((n, i) => new Dirent(n, kinds![i]!, dir));

export const existsSync = (path: PathLike) => { try { return N.fs.access(p(path), 0); } catch { return false; } };
export const accessSync = (path: PathLike, mode = 0) => { if (!N.fs.access(p(path), mode)) N.fs.accessCheck(p(path), mode); };
export function statSync<O extends { throwIfNoEntry?: boolean; bigint?: boolean } | undefined = undefined>(path: PathLike, options?: O) {
  const s = N.fs.stat(p(path), true, options?.throwIfNoEntry !== false);
  return s ? statsOf(s, options) : undefined;
}
export function lstatSync<O extends { throwIfNoEntry?: boolean; bigint?: boolean } | undefined = undefined>(path: PathLike, options?: O) {
  const s = N.fs.stat(p(path), false, options?.throwIfNoEntry !== false);
  return s ? statsOf(s, options) : undefined;
}
export const fstatSync = <O extends StatOpts = undefined>(fd: number, options?: O) => statsOf(N.fs.fstat(fd), options);
export function readFileSync(path: PathLike | number, options?: Enc): any {
  const enc = encOf(options);
  if (typeof path === "number") return readFd(path, enc);
  if (enc === "utf8" || enc === "utf-8") return N.fs.readFileUtf8(p(path));
  return decode(N.fs.readFile(p(path)), enc);
}
function readFd(fd: number, enc: string | null) {
  const chunks: Uint8Array[] = [];
  for (;;) {
    const chunk = Buffer.allocUnsafe(65536);
    const n = N.fs.read(fd, chunk, 0, chunk.length, -1);
    if (n <= 0) break;
    chunks.push(chunk.subarray(0, n));
  }
  const all = Buffer.concat(chunks);
  return enc ? all.toString(enc) : all;
}
export function writeFileSync(path: PathLike | number, data: Data, options?: Enc) {
  if (typeof path === "number") { const b = bytes(data); N.fs.write(path, b, 0, typeof b === "string" ? -1 : b.length, -1); return; }
  const o = typeof options === "object" && options ? options : {};
  N.fs.writeFile(p(path), bytes(data), flagsOf(o.flag, "w"), o.mode ?? 0o666);
}
export const appendFileSync = (path: PathLike, data: Data, options?: Enc) => {
  const o = typeof options === "object" && options ? options : {};
  N.fs.writeFile(p(path), bytes(data), flagsOf(o.flag, "a"), o.mode ?? 0o666);
};
export const openSync = (path: PathLike, flags?: string | number, mode = 0o666) => N.fs.open(p(path), flagsOf(flags, "r"), mode);
export const closeSync = (fd: number) => N.fs.close(fd);
export function readSync(fd: number, buffer: ArrayBufferView, offsetOrOptions?: number | { offset?: number; length?: number; position?: number | null }, length?: number, position?: number | null) {
  const target = view(buffer);
  const o = typeof offsetOrOptions === "object" ? offsetOrOptions : { offset: offsetOrOptions, length, position };
  const off = o.offset ?? 0;
  return N.fs.read(fd, target, off, o.length ?? target.length - off, o.position ?? -1);
}
export function writeSync(fd: number, data: Data, offsetOrPosition?: number | null, lengthOrEncoding?: number | string, position?: number | null) {
  if (typeof data === "string") return N.fs.write(fd, data, 0, -1, typeof offsetOrPosition === "number" ? offsetOrPosition : -1);
  const b = view(data as ArrayBufferView);
  const off = offsetOrPosition ?? 0;
  return N.fs.write(fd, b, off, typeof lengthOrEncoding === "number" ? lengthOrEncoding : b.length - off, position ?? -1);
}
export const fsyncSync = (fd: number) => N.fs.fsync(fd);
export const fdatasyncSync = fsyncSync;
export const ftruncateSync = (fd: number, len = 0) => N.fs.ftruncate(fd, len);
export const fchmodSync = (fd: number, mode: number) => N.fs.fchmod(fd, mode);
export const mkdirSync = (path: PathLike, options?: { recursive?: boolean; mode?: number } | number) => {
  const o = typeof options === "number" ? { mode: options } : options ?? {};
  return N.fs.mkdir(p(path), !!o.recursive, o.mode ?? 0o777);
};
export const mkdtempSync = (prefix: string) => N.fs.mkdtemp(prefix);
type ReaddirOptions = { withFileTypes?: boolean; recursive?: boolean; encoding?: string } | string;
const DIRECTORY = 2;
/** Node's `recursive` listing: names relative to `root` (or Dirents whose parentPath is their own directory), directories before their contents, symlinks not followed. */
const listTree = (root: string, withTypes: boolean, top: [string[], Uint8Array | null], list: (dir: string) => [string[], Uint8Array | null] | null): any[] => {
  const out: any[] = [];
  const queue: Array<{ dir: string; rel: string; listed: [string[], Uint8Array | null] }> = [{ dir: root, rel: "", listed: top }];
  for (let i = 0; i < queue.length; i++) {
    const { dir, rel, listed: [names, kinds] } = queue[i]!;
    names.forEach((name, n) => {
      const kind = kinds![n]!;
      out.push(withTypes ? new Dirent(name, kind, dir) : rel ? join(rel, name) : name);
      if (kind !== DIRECTORY) return;
      const sub = join(dir, name);
      const listed = list(sub);
      if (listed) queue.push({ dir: sub, rel: rel ? join(rel, name) : name, listed });
    });
  }
  return out;
};
const readdirListed = (dir: string) => { try { return N.fs.readdir(dir, true); } catch { return null; } };
export function readdirSync(path: PathLike, options?: ReaddirOptions): any[] {
  const dir = p(path);
  const o = typeof options === "object" ? options : {};
  const withTypes = !!o.withFileTypes;
  if (o.recursive) return listTree(dir, withTypes, N.fs.readdir(dir, true), readdirListed);
  const listed = N.fs.readdir(dir, withTypes);
  return withTypes ? dirents(dir, listed) : listed[0];
}
export const rmSync = (path: PathLike, options?: { recursive?: boolean; force?: boolean }) => N.fs.rm(p(path), !!options?.recursive, !!options?.force);
export const rmdirSync = (path: PathLike, options?: { recursive?: boolean }) => (options?.recursive ? N.fs.rm(p(path), true, false) : N.fs.rmdir(p(path)));
export const unlinkSync = (path: PathLike) => N.fs.unlink(p(path));
export const renameSync = (from: PathLike, to: PathLike) => N.fs.rename(p(from), p(to));
export const copyFileSync = (from: PathLike, to: PathLike, mode = 0) => N.fs.copyFile(p(from), p(to), mode);
export const linkSync = (target: PathLike, path: PathLike) => N.fs.link(p(target), p(path));
export const symlinkSync = (target: PathLike, path: PathLike, type?: string | null) => N.fs.symlink(p(target), p(path), type ?? null);
export const readlinkSync = (path: PathLike) => N.fs.readlink(p(path));
export const realpathSync = Object.assign((path: PathLike) => N.fs.realpath(p(path)), { native: (path: PathLike) => N.fs.realpath(p(path)) });
export const chmodSync = (path: PathLike, mode: number | string) => N.fs.chmod(p(path), typeof mode === "string" ? parseInt(mode, 8) : mode);
const ms = (t: number | string | Date) => (t instanceof Date ? t.getTime() : typeof t === "string" ? Number(t) * 1000 : t * 1000);
export const utimesSync = (path: PathLike, atime: number | string | Date, mtime: number | string | Date) => N.fs.utimes(p(path), ms(atime), ms(mtime));
export function opendirSync(path: PathLike) {
  const dir = p(path);
  const entries = dirents(dir, N.fs.readdir(dir, true));
  let i = 0;
  return { path: dir, readSync: () => entries[i++] ?? null, read: async () => entries[i++] ?? null, closeSync() {}, close: async () => {}, async *[Symbol.asyncIterator]() { yield* entries; } };
}

class FileHandle {
  constructor(readonly fd: number) {}
  async read(target: ArrayBufferView | { buffer?: ArrayBufferView; offset?: number; length?: number; position?: number | null } = Buffer.alloc(16384), offset?: number, length?: number, position?: number | null) {
    const o = ArrayBuffer.isView(target) ? { buffer: target, offset, length, position } : target;
    const buf = view(o.buffer ?? Buffer.alloc(16384));
    const off = o.offset ?? 0;
    const got = new Uint8Array(await N.fs.readAsync(this.fd, o.length ?? buf.length - off, o.position ?? -1));
    buf.set(got, off);
    const bytesRead = got.length;
    return { bytesRead, buffer: o.buffer ?? buf };
  }
  async write(data: Data, offset?: number | null, length?: number, position?: number | null) {
    const b = bytes(data);
    const off = typeof b === "string" ? 0 : offset ?? 0;
    const bytesWritten = await N.fs.writeAsync(this.fd, b, off, typeof b === "string" ? -1 : length ?? b.length - off, position ?? (typeof b === "string" && typeof offset === "number" ? offset : -1));
    return { bytesWritten, buffer: data };
  }
  async readFile(options?: Enc) { return readFd(this.fd, encOf(options)); }
  async writeFile(data: Data) { await this.write(data); }
  async stat<O extends StatOpts = undefined>(options?: O) { return statsOf(N.fs.fstat(this.fd), options); }
  async truncate(len = 0) { N.fs.ftruncate(this.fd, len); }
  async sync() { N.fs.fsync(this.fd); }
  async datasync() { N.fs.fsync(this.fd); }
  async chmod(mode: number) { N.fs.fchmod(this.fd, mode); }
  async close() { await N.fs.closeAsync(this.fd); }
  async [Symbol.asyncDispose]() { await this.close(); }
}

export const promises = {
  constants,
  access: (path: PathLike, mode = 0) => N.fs.accessAsync(p(path), mode),
  stat: async <O extends StatOpts = undefined>(path: PathLike, options?: O) => statsOf(await N.fs.statAsync(p(path), true), options),
  lstat: async <O extends StatOpts = undefined>(path: PathLike, options?: O) => statsOf(await N.fs.statAsync(p(path), false), options),
  readFile: async (path: PathLike | FileHandle, options?: Enc): Promise<any> => {
    if (path instanceof FileHandle) return path.readFile(options);
    const enc = encOf(options);
    const utf8 = enc === "utf8" || enc === "utf-8";
    const out = await N.fs.readFileAsync(p(path), utf8);
    return utf8 ? out : decode(out as ArrayBuffer, enc);
  },
  writeFile: (path: PathLike, data: Data, options?: Enc) => {
    const o = typeof options === "object" && options ? options : {};
    return N.fs.writeFileAsync(p(path), bytes(data), flagsOf(o.flag, "w"), o.mode ?? 0o666);
  },
  appendFile: (path: PathLike, data: Data, options?: Enc) => {
    const o = typeof options === "object" && options ? options : {};
    return N.fs.writeFileAsync(p(path), bytes(data), flagsOf(o.flag, "a"), o.mode ?? 0o666);
  },
  open: async (path: PathLike, flags?: string | number, mode = 0o666) => new FileHandle(await N.fs.openAsync(p(path), flagsOf(flags, "r"), mode)),
  mkdir: (path: PathLike, options?: { recursive?: boolean; mode?: number } | number) => {
    const o = typeof options === "number" ? { mode: options } : options ?? {};
    return N.fs.mkdirAsync(p(path), !!o.recursive, o.mode ?? 0o777);
  },
  mkdtemp: (prefix: string) => N.fs.mkdtempAsync(prefix),
  readdir: async (path: PathLike, options?: ReaddirOptions): Promise<any[]> => {
    const dir = p(path);
    const o = typeof options === "object" ? options : {};
    const withTypes = !!o.withFileTypes;
    if (o.recursive) {
      const top = await N.fs.readdirAsync(dir, true);
      const lists = new Map<string, [string[], Uint8Array | null] | null>();
      const fill = async (d: string, listed: [string[], Uint8Array | null]) => {
        const subs = listed[0].filter((_, n) => listed[1]![n] === DIRECTORY).map((name) => join(d, name));
        await Promise.all(subs.map(async (sub) => { const l = await N.fs.readdirAsync(sub, true).catch(() => null); lists.set(sub, l); if (l) await fill(sub, l); }));
      };
      await fill(dir, top);
      return listTree(dir, withTypes, top, (sub) => lists.get(sub) ?? null);
    }
    const listed = await N.fs.readdirAsync(dir, withTypes);
    return withTypes ? dirents(dir, listed) : listed[0];
  },
  rm: (path: PathLike, options?: { recursive?: boolean; force?: boolean }) => N.fs.rmAsync(p(path), !!options?.recursive, !!options?.force),
  rmdir: (path: PathLike, options?: { recursive?: boolean }) => N.fs.rmAsync(p(path), !!options?.recursive, false),
  unlink: (path: PathLike) => N.fs.unlinkAsync(p(path)),
  rename: (from: PathLike, to: PathLike) => N.fs.renameAsync(p(from), p(to)),
  copyFile: (from: PathLike, to: PathLike, mode = 0) => N.fs.copyFileAsync(p(from), p(to), mode),
  cp: (from: PathLike, to: PathLike, options?: { recursive?: boolean; force?: boolean }) => N.fs.cpAsync(p(from), p(to), !!options?.recursive, options?.force !== false),
  link: (target: PathLike, path: PathLike) => N.fs.linkAsync(p(target), p(path)),
  symlink: (target: PathLike, path: PathLike, type?: string | null) => N.fs.symlinkAsync(p(target), p(path), type ?? null),
  readlink: (path: PathLike) => N.fs.readlinkAsync(p(path)),
  realpath: (path: PathLike) => N.fs.realpathAsync(p(path)),
  chmod: (path: PathLike, mode: number) => N.fs.chmodAsync(p(path), mode),
  utimes: (path: PathLike, atime: number | string | Date, mtime: number | string | Date) => N.fs.utimesAsync(p(path), ms(atime), ms(mtime)),
  opendir: async (path: PathLike) => opendirSync(path),
};

const watchRoutes = sinkRouter();
let watchSinkSet = false;
export class FSWatcher extends EventEmitter {
  constructor(private readonly handle: number) { super(); }
  close() { N.fs.unwatch(this.handle); watchRoutes.off(this.handle); this.emit("close"); }
  ref() { return this; }
  unref() { return this; }
}
export function watch(path: PathLike, options?: { recursive?: boolean; persistent?: boolean } | string | ((event: string, filename: string | null) => void), listener?: (event: string, filename: string | null) => void) {
  if (!watchSinkSet) { N.fs.setSink(watchRoutes.sink); watchSinkSet = true; }
  const o = typeof options === "object" ? options : {};
  const cb = typeof options === "function" ? options : listener;
  const handle = N.fs.watch(p(path), !!o.recursive);
  const watcher = new FSWatcher(handle);
  watchRoutes.on(handle, (kind, a, b) => {
    if (kind === "error") watcher.emit("error", Object.assign(new Error(`${a}: watch ${p(path)}`), { code: a, message2: b }));
    else watcher.emit("change", kind, a ?? null);
  });
  if (cb) watcher.on("change", cb);
  return watcher;
}
const polls = new Map<string, { timer: ReturnType<typeof setInterval>; listeners: Set<(curr: Stats, prev: Stats) => void>; prev: Stats }>();
const missing = new Stats(new Float64Array(14));
export function watchFile(path: PathLike, options: { interval?: number } | ((c: Stats, p: Stats) => void), listener?: (c: Stats, p: Stats) => void) {
  const file = p(path);
  const cb = typeof options === "function" ? options : listener!;
  const interval = typeof options === "object" ? options.interval ?? 5007 : 5007;
  let entry = polls.get(file);
  if (!entry) {
    const created = { listeners: new Set<(c: Stats, p: Stats) => void>(), prev: statSync(file, { throwIfNoEntry: false }) ?? missing, timer: undefined as unknown as ReturnType<typeof setInterval> };
    created.timer = setInterval(async () => {
      const curr = await promises.stat(file).catch(() => missing);
      if (curr.mtimeMs !== created.prev.mtimeMs || curr.size !== created.prev.size || curr.ino !== created.prev.ino) {
        const prev = created.prev;
        created.prev = curr;
        for (const l of created.listeners) l(curr, prev);
      }
    }, interval);
    polls.set(file, (entry = created));
  }
  entry.listeners.add(cb);
}
export function unwatchFile(path: PathLike, listener?: (c: Stats, p: Stats) => void) {
  const file = p(path);
  const entry = polls.get(file);
  if (!entry) return;
  if (listener) entry.listeners.delete(listener); else entry.listeners.clear();
  if (!entry.listeners.size) { clearInterval(entry.timer); polls.delete(file); }
}

export function createReadStream(path: PathLike, options?: { start?: number; end?: number; highWaterMark?: number; fd?: number; encoding?: string } | string) {
  const o = typeof options === "object" ? options : {};
  const chunk = o.highWaterMark ?? 65536;
  let fd = o.fd ?? -1;
  let pos = o.start ?? 0;
  const end = o.end ?? Infinity;
  const stream = new Readable({
    async read() {
      try {
        if (fd < 0) fd = await N.fs.openAsync(p(path), 0, 0);
        const want = Math.min(chunk, end - pos + 1);
        if (want <= 0) { await N.fs.closeAsync(fd); this.push(null); return; }
        const buf = Buffer.from(await N.fs.readAsync(fd, want, pos));
        const n = buf.length;
        pos += n;
        if (n === 0) { await N.fs.closeAsync(fd); fd = -1; this.push(null); }
        else this.push(o.encoding ? buf.subarray(0, n).toString(o.encoding) : buf.subarray(0, n));
      } catch (error) { this.destroy(error as Error); }
    },
  });
  return Object.assign(stream, { path: p(path), get bytesRead() { return pos - (o.start ?? 0); } });
}
export function createWriteStream(path: PathLike, options?: { flags?: string; mode?: number; fd?: number } | string) {
  const o = typeof options === "object" ? options : {};
  let fd = o.fd ?? -1;
  let written = 0;
  const stream = new Writable({
    async write(chunk: Uint8Array | string, _enc: string, cb: (e?: Error | null) => void) {
      try {
        if (fd < 0) fd = await N.fs.openAsync(p(path), flagsOf(o.flags, "w"), o.mode ?? 0o666);
        const b = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        written += await N.fs.writeAsync(fd, b, 0, b.length, -1);
        cb();
      } catch (error) { cb(error as Error); }
    },
    async final(cb: (e?: Error | null) => void) {
      try { if (fd >= 0) await N.fs.closeAsync(fd); fd = -1; cb(); } catch (error) { cb(error as Error); }
    },
  });
  return Object.assign(stream, { path: p(path), get bytesWritten() { return written; }, close: (cb?: () => void) => stream.end(cb) });
}

type Cb<T> = (error: Error | null, value?: T) => void;
const callbackify = <A extends unknown[], T>(fn: (...args: A) => Promise<T>) => (...args: [...A, Cb<T>] | A) => {
  const cb = typeof args[args.length - 1] === "function" ? (args.pop() as Cb<T>) : null;
  fn(...(args as A)).then((v) => cb?.(null, v), (e) => cb?.(e));
};
export const readFile = callbackify(promises.readFile);
export const writeFile = callbackify(promises.writeFile);
export const appendFile = callbackify(promises.appendFile);
export const stat = callbackify(promises.stat);
export const lstat = callbackify(promises.lstat);
export const readdir = callbackify(promises.readdir);
export const mkdir = callbackify(promises.mkdir);
export const rm = callbackify(promises.rm);
export const unlink = callbackify(promises.unlink);
export const rename = callbackify(promises.rename);
export const realpath = callbackify(promises.realpath);
export const access = callbackify(promises.access);
export const exists = (path: PathLike, cb: (exists: boolean) => void) => void promises.access(path).then(() => cb(true), () => cb(false));
export const open = callbackify((path: PathLike, flags?: string | number, mode?: number) => N.fs.openAsync(p(path), flagsOf(flags, "r"), mode ?? 0o666));
export const close = (fd: number, cb?: Cb<void>) => void N.fs.closeAsync(fd).then(() => cb?.(null), (e) => cb?.(e));

export default {
  constants, Stats, BigIntStats, Dirent, existsSync, accessSync, statSync, lstatSync, fstatSync, readFileSync, writeFileSync, appendFileSync, openSync, closeSync, readSync, writeSync,
  fsyncSync, fdatasyncSync, ftruncateSync, fchmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, rmdirSync, unlinkSync, renameSync, copyFileSync, linkSync, symlinkSync,
  readlinkSync, realpathSync, chmodSync, utimesSync, opendirSync, promises, watch, watchFile, unwatchFile, FSWatcher, createReadStream, createWriteStream,
  readFile, writeFile, appendFile, stat, lstat, readdir, mkdir, rm, unlink, rename, realpath, access, exists, open, close,
};