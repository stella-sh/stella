type Parsed = { root: string; dir: string; base: string; ext: string; name: string };

function normalizeSegments(path: string, allowAboveRoot: boolean, sep: string, isSep: (c: string) => boolean): string {
  let res = "";
  let lastSegmentLength = 0;
  let lastSlash = -1;
  let dots = 0;
  let code = "";
  for (let i = 0; i <= path.length; ++i) {
    if (i < path.length) code = path[i]!;
    else if (isSep(code)) break;
    else code = "/";
    if (isSep(code)) {
      if (lastSlash === i - 1 || dots === 1) {
        // empty or "." segment
      } else if (dots === 2) {
        if (res.length < 2 || lastSegmentLength !== 2 || !res.endsWith("..")) {
          if (res.length > 2) {
            const lastSlashIndex = res.lastIndexOf(sep);
            if (lastSlashIndex === -1) { res = ""; lastSegmentLength = 0; }
            else { res = res.slice(0, lastSlashIndex); lastSegmentLength = res.length - 1 - res.lastIndexOf(sep); }
            lastSlash = i; dots = 0; continue;
          } else if (res.length !== 0) {
            res = ""; lastSegmentLength = 0; lastSlash = i; dots = 0; continue;
          }
        }
        if (allowAboveRoot) { res += res.length > 0 ? `${sep}..` : ".."; lastSegmentLength = 2; }
      } else {
        if (res.length > 0) res += `${sep}${path.slice(lastSlash + 1, i)}`;
        else res = path.slice(lastSlash + 1, i);
        lastSegmentLength = i - lastSlash - 1;
      }
      lastSlash = i; dots = 0;
    } else if (code === "." && dots !== -1) ++dots;
    else dots = -1;
  }
  return res;
}

const cwd = () => (globalThis as { process?: { cwd(): string } }).process?.cwd() ?? "/";

const isPosixSep = (c: string) => c === "/";
export const posix = {
  sep: "/",
  delimiter: ":",
  resolve(...args: string[]): string {
    let resolved = "";
    let absolute = false;
    for (let i = args.length - 1; i >= -1 && !absolute; i--) {
      const p = i >= 0 ? String(args[i]) : cwd();
      if (!p) continue;
      resolved = `${p}/${resolved}`;
      absolute = p[0] === "/";
    }
    resolved = normalizeSegments(resolved, !absolute, "/", isPosixSep);
    return absolute ? `/${resolved}` : resolved || ".";
  },
  normalize(p: string): string {
    if (!p) return ".";
    const absolute = p[0] === "/";
    const trailing = p[p.length - 1] === "/";
    let out = normalizeSegments(p, !absolute, "/", isPosixSep);
    if (!out && !absolute) out = ".";
    if (out && trailing) out += "/";
    return absolute ? `/${out}` : out;
  },
  isAbsolute: (p: string) => p.length > 0 && p[0] === "/",
  join(...args: string[]): string {
    let joined: string | undefined;
    for (const a of args) { const s = String(a); if (s) joined = joined === undefined ? s : `${joined}/${s}`; }
    return joined === undefined ? "." : posix.normalize(joined);
  },
  relative(from: string, to: string): string {
    if (from === to) return "";
    from = posix.resolve(from); to = posix.resolve(to);
    if (from === to) return "";
    const f = from === "/" ? [] : from.slice(1).split("/");
    const t = to === "/" ? [] : to.slice(1).split("/");
    let i = 0;
    while (i < f.length && i < t.length && f[i] === t[i]) i++;
    return [...f.slice(i).map(() => ".."), ...t.slice(i)].join("/");
  },
  toNamespacedPath: (p: string) => p,
  dirname(p: string): string {
    if (!p) return ".";
    const hasRoot = p[0] === "/";
    let end = -1;
    let matchedSlash = true;
    for (let i = p.length - 1; i >= 1; --i) {
      if (p[i] === "/") { if (!matchedSlash) { end = i; break; } }
      else matchedSlash = false;
    }
    if (end === -1) return hasRoot ? "/" : ".";
    if (hasRoot && end === 1) return "//";
    return p.slice(0, end);
  },
  basename(p: string, suffix?: string): string {
    let start = 0, end = -1, matchedSlash = true;
    for (let i = p.length - 1; i >= 0; --i) {
      if (p[i] === "/") { if (!matchedSlash) { start = i + 1; break; } }
      else if (end === -1) { matchedSlash = false; end = i + 1; }
    }
    if (end === -1) return "";
    const base = p.slice(start, end);
    return suffix !== undefined && base !== suffix && base.endsWith(suffix) ? base.slice(0, base.length - suffix.length) : base;
  },
  extname(p: string): string {
    const base = posix.basename(p);
    const dot = base.lastIndexOf(".");
    return dot <= 0 || (dot === 1 && base === "..") ? "" : base.slice(dot);
  },
  parse(p: string): Parsed {
    const root = p[0] === "/" ? "/" : "";
    const base = posix.basename(p);
    const ext = posix.extname(p);
    const dir = posix.dirname(p);
    return { root, dir: dir === "." && !p.includes("/") ? "" : dir, base, ext, name: ext ? base.slice(0, -ext.length) : base };
  },
  format(o: Partial<Parsed>): string {
    const dir = o.dir || o.root;
    const base = o.base || `${o.name ?? ""}${o.ext ? (o.ext[0] === "." ? "" : ".") + o.ext : ""}`;
    return !dir ? base : dir === o.root ? `${dir}${base}` : `${dir}/${base}`;
  },
  matchesGlob: undefined as undefined,
  posix: undefined as unknown,
  win32: undefined as unknown,
};

const isWinSep = (c: string | undefined) => c === "\\" || c === "/";
const isDriveLetter = (c: string | undefined) => !!c && ((c >= "A" && c <= "Z") || (c >= "a" && c <= "z"));
const hasDrive = (p: string) => isDriveLetter(p[0]) && p[1] === ":";
const env = () => (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

/** Where a win32 path's root ends: `\\server\share` (with the separator after it when `withSep`), `C:` / `C:\`, or a leading separator. */
const uncRootEnd = (p: string): { end: number; host: string; share: string } | null => {
  if (!(isWinSep(p[0]) && isWinSep(p[1]))) return null;
  const len = p.length;
  let j = 2;
  let last = j;
  while (j < len && !isWinSep(p[j])) j++;
  if (j >= len || j === last) return null;
  const host = p.slice(last, j);
  last = j;
  while (j < len && isWinSep(p[j])) j++;
  if (j >= len || j === last) return null;
  last = j;
  while (j < len && !isWinSep(p[j])) j++;
  if (j !== len && j === last) return null;
  return { end: j, host, share: p.slice(last, j) };
};

/** Node's path.win32, algorithm for algorithm: devices, UNC roots, drive-relative paths and per-drive working directories. */
export const win32 = {
  sep: "\\",
  delimiter: ";",
  resolve(...args: string[]): string {
    let resolvedDevice = "";
    let resolvedTail = "";
    let resolvedAbsolute = false;
    for (let i = args.length - 1; i >= -1; i--) {
      let path: string;
      if (i >= 0) {
        path = String(args[i]);
        if (!path) continue;
      } else if (!resolvedDevice) {
        path = cwd();
      } else {
        path = env()[`=${resolvedDevice}`] || cwd();
        if (path.slice(0, 2).toLowerCase() !== resolvedDevice.toLowerCase() && path[2] === "\\") path = `${resolvedDevice}\\`;
      }
      const len = path.length;
      let rootEnd = 0;
      let device = "";
      let isAbsolute = false;
      if (len === 1) {
        if (isWinSep(path[0])) { rootEnd = 1; isAbsolute = true; }
      } else if (isWinSep(path[0])) {
        isAbsolute = true;
        const unc = uncRootEnd(path);
        if (unc) { device = `\\\\${unc.host}\\${unc.share}`; rootEnd = unc.end; }
        else if (!isWinSep(path[1])) rootEnd = 1;
      } else if (hasDrive(path)) {
        device = path.slice(0, 2);
        rootEnd = 2;
        if (len > 2 && isWinSep(path[2])) { isAbsolute = true; rootEnd = 3; }
      }
      if (device) {
        if (resolvedDevice) { if (device.toLowerCase() !== resolvedDevice.toLowerCase()) continue; }
        else resolvedDevice = device;
      }
      if (resolvedAbsolute) {
        if (resolvedDevice) break;
      } else {
        resolvedTail = `${path.slice(rootEnd)}\\${resolvedTail}`;
        resolvedAbsolute = isAbsolute;
        if (isAbsolute && resolvedDevice) break;
      }
    }
    resolvedTail = normalizeSegments(resolvedTail, !resolvedAbsolute, "\\", isWinSep);
    return resolvedAbsolute ? `${resolvedDevice}\\${resolvedTail}` : `${resolvedDevice}${resolvedTail}` || ".";
  },
  normalize(path: string): string {
    const len = path.length;
    if (len === 0) return ".";
    let rootEnd = 0;
    let device: string | undefined;
    let isAbsolute = false;
    if (len === 1) return path === "/" ? "\\" : path;
    if (isWinSep(path[0])) {
      isAbsolute = true;
      if (isWinSep(path[1])) {
        const unc = uncRootEnd(path);
        if (unc && unc.end === len) return `\\\\${unc.host}\\${unc.share}\\`;
        if (unc) { device = `\\\\${unc.host}\\${unc.share}`; rootEnd = unc.end; }
      } else rootEnd = 1;
    } else if (hasDrive(path)) {
      device = path.slice(0, 2);
      rootEnd = 2;
      if (len > 2 && isWinSep(path[2])) { isAbsolute = true; rootEnd = 3; }
    }
    let tail = rootEnd < len ? normalizeSegments(path.slice(rootEnd), !isAbsolute, "\\", isWinSep) : "";
    if (!tail && !isAbsolute) tail = ".";
    if (tail && isWinSep(path[len - 1])) tail += "\\";
    // Node: a relative path must not normalize into a drive path, which Windows would open as absolute.
    if (!isAbsolute && device === undefined && hasDrive(tail)) return `.\\${tail}`;
    if (device === undefined) return isAbsolute ? `\\${tail}` : tail;
    return isAbsolute ? `${device}\\${tail}` : `${device}${tail}`;
  },
  isAbsolute: (path: string) => path.length > 0 && (isWinSep(path[0]) || (path.length > 2 && hasDrive(path) && isWinSep(path[2]))),
  join(...args: string[]): string {
    let joined: string | undefined;
    let firstPart = "";
    for (const a of args) {
      const s = String(a);
      if (!s) continue;
      if (joined === undefined) joined = firstPart = s;
      else joined += `\\${s}`;
    }
    if (joined === undefined) return ".";
    let needsReplace = true;
    let slashCount = 0;
    if (isWinSep(firstPart[0])) {
      ++slashCount;
      if (firstPart.length > 1 && isWinSep(firstPart[1])) {
        ++slashCount;
        if (firstPart.length > 2) {
          if (isWinSep(firstPart[2])) ++slashCount;
          else needsReplace = false;
        }
      }
    }
    if (needsReplace) {
      while (slashCount < joined.length && isWinSep(joined[slashCount])) slashCount++;
      if (slashCount >= 2) joined = `\\${joined.slice(slashCount)}`;
    }
    return win32.normalize(joined);
  },
  relative(from: string, to: string): string {
    if (from === to) return "";
    const fromOrig = win32.resolve(from);
    const toOrig = win32.resolve(to);
    if (fromOrig === toOrig) return "";
    from = fromOrig.toLowerCase();
    to = toOrig.toLowerCase();
    if (from === to) return "";
    let fromStart = 0;
    while (fromStart < from.length && from[fromStart] === "\\") fromStart++;
    let fromEnd = from.length;
    while (fromEnd - 1 > fromStart && from[fromEnd - 1] === "\\") fromEnd--;
    const fromLen = fromEnd - fromStart;
    let toStart = 0;
    while (toStart < to.length && to[toStart] === "\\") toStart++;
    let toEnd = to.length;
    while (toEnd - 1 > toStart && to[toEnd - 1] === "\\") toEnd--;
    const toLen = toEnd - toStart;
    const length = fromLen < toLen ? fromLen : toLen;
    let lastCommonSep = -1;
    let i = 0;
    for (; i < length; i++) {
      const c = from[fromStart + i];
      if (c !== to[toStart + i]) break;
      if (c === "\\") lastCommonSep = i;
    }
    if (i !== length) {
      if (lastCommonSep === -1) return toOrig;
    } else {
      if (toLen > length) {
        if (to[toStart + i] === "\\") return toOrig.slice(toStart + i + 1);
        if (i === 2) return toOrig.slice(toStart + i);
      }
      if (fromLen > length) {
        if (from[fromStart + i] === "\\") lastCommonSep = i;
        else if (i === 2) lastCommonSep = 3;
      }
      if (lastCommonSep === -1) lastCommonSep = 0;
    }
    let out = "";
    for (i = fromStart + lastCommonSep + 1; i <= fromEnd; ++i) {
      if (i === fromEnd || from[i] === "\\") out += out.length === 0 ? ".." : "\\..";
    }
    toStart += lastCommonSep;
    if (out.length > 0) return `${out}${toOrig.slice(toStart, toEnd)}`;
    if (toOrig[toStart] === "\\") ++toStart;
    return toOrig.slice(toStart, toEnd);
  },
  toNamespacedPath(path: string): string {
    if (typeof path !== "string" || path.length === 0) return path;
    const resolved = win32.resolve(path);
    if (resolved.length <= 2) return path;
    if (resolved[0] === "\\") {
      if (resolved[1] === "\\" && resolved[2] !== "?" && resolved[2] !== ".") return `\\\\?\\UNC\\${resolved.slice(2)}`;
    } else if (hasDrive(resolved) && resolved[2] === "\\") return `\\\\?\\${resolved}`;
    return path;
  },
  dirname(path: string): string {
    const len = path.length;
    if (len === 0) return ".";
    let rootEnd = -1;
    let offset = 0;
    if (len === 1) return isWinSep(path[0]) ? path : ".";
    if (isWinSep(path[0])) {
      rootEnd = offset = 1;
      if (isWinSep(path[1])) {
        const unc = uncRootEnd(path);
        if (unc && unc.end === len) return path;
        if (unc) rootEnd = offset = unc.end + 1;
      }
    } else if (hasDrive(path)) {
      rootEnd = len > 2 && isWinSep(path[2]) ? 3 : 2;
      offset = rootEnd;
    }
    let end = -1;
    let matchedSlash = true;
    for (let i = len - 1; i >= offset; --i) {
      if (isWinSep(path[i])) { if (!matchedSlash) { end = i; break; } }
      else matchedSlash = false;
    }
    if (end === -1) {
      if (rootEnd === -1) return ".";
      end = rootEnd;
    }
    return path.slice(0, end);
  },
  basename(path: string, suffix?: string): string {
    let start = 0;
    let end = -1;
    let matchedSlash = true;
    if (path.length >= 2 && hasDrive(path)) start = 2;
    if (suffix !== undefined && suffix.length > 0 && suffix.length <= path.length) {
      if (suffix === path) return "";
      let extIdx = suffix.length - 1;
      let firstNonSlashEnd = -1;
      for (let i = path.length - 1; i >= start; --i) {
        const c = path[i]!;
        if (isWinSep(c)) {
          if (!matchedSlash) { start = i + 1; break; }
        } else {
          if (firstNonSlashEnd === -1) { matchedSlash = false; firstNonSlashEnd = i + 1; }
          if (extIdx >= 0) {
            if (c === suffix[extIdx]) { if (--extIdx === -1) end = i; }
            else { extIdx = -1; end = firstNonSlashEnd; }
          }
        }
      }
      if (start === end) end = firstNonSlashEnd;
      else if (end === -1) end = path.length;
      return path.slice(start, end);
    }
    for (let i = path.length - 1; i >= start; --i) {
      if (isWinSep(path[i])) { if (!matchedSlash) { start = i + 1; break; } }
      else if (end === -1) { matchedSlash = false; end = i + 1; }
    }
    return end === -1 ? "" : path.slice(start, end);
  },
  extname(path: string): string {
    const start = path.length >= 2 && hasDrive(path) ? 2 : 0;
    const { startDot, end, startPart, preDotState } = scanName(path, start, start);
    return startDot === -1 || end === -1 || preDotState === 0 || (preDotState === 1 && startDot === end - 1 && startDot === startPart + 1) ? "" : path.slice(startDot, end);
  },
  parse(path: string): Parsed {
    const ret: Parsed = { root: "", dir: "", base: "", ext: "", name: "" };
    const len = path.length;
    if (len === 0) return ret;
    let rootEnd = 0;
    if (len === 1) {
      if (isWinSep(path[0])) { ret.root = ret.dir = path; return ret; }
      ret.base = ret.name = path;
      return ret;
    }
    if (isWinSep(path[0])) {
      rootEnd = 1;
      if (isWinSep(path[1])) {
        const unc = uncRootEnd(path);
        if (unc) rootEnd = unc.end === len ? unc.end : unc.end + 1;
      }
    } else if (hasDrive(path)) {
      if (len <= 2) { ret.root = ret.dir = path; return ret; }
      rootEnd = 2;
      if (isWinSep(path[2])) {
        if (len === 3) { ret.root = ret.dir = path; return ret; }
        rootEnd = 3;
      }
    }
    if (rootEnd > 0) ret.root = path.slice(0, rootEnd);
    const { startDot, end, startPart, preDotState } = scanName(path, rootEnd, rootEnd);
    if (end !== -1) {
      if (startDot === -1 || preDotState === 0 || (preDotState === 1 && startDot === end - 1 && startDot === startPart + 1)) ret.base = ret.name = path.slice(startPart, end);
      else { ret.name = path.slice(startPart, startDot); ret.base = path.slice(startPart, end); ret.ext = path.slice(startDot, end); }
    }
    ret.dir = startPart > 0 && startPart !== rootEnd ? path.slice(0, startPart - 1) : ret.root;
    return ret;
  },
  format(o: Partial<Parsed>): string {
    const dir = o.dir || o.root;
    const base = o.base || `${o.name ?? ""}${o.ext ? (o.ext[0] === "." ? "" : ".") + o.ext : ""}`;
    return !dir ? base : dir === o.root ? `${dir}${base}` : `${dir}\\${base}`;
  },
  matchesGlob: undefined as undefined,
  posix: undefined as unknown,
  win32: undefined as unknown,
};

/** The last component's extent and its dot, as Node's extname/parse scan it from the end down to `stop`. */
function scanName(path: string, stop: number, startPartInit: number) {
  let startDot = -1, startPart = startPartInit, end = -1, matchedSlash = true, preDotState = 0;
  for (let i = path.length - 1; i >= stop; --i) {
    const c = path[i];
    if (isWinSep(c)) {
      if (!matchedSlash) { startPart = i + 1; break; }
      continue;
    }
    if (end === -1) { matchedSlash = false; end = i + 1; }
    if (c === ".") {
      if (startDot === -1) startDot = i;
      else if (preDotState !== 1) preDotState = 1;
    } else if (startDot !== -1) preDotState = -1;
  }
  return { startDot, end, startPart, preDotState };
}posix.posix = win32.posix = posix;
posix.win32 = win32.win32 = win32;

const platformPath = (globalThis.__stellaNative?.core.info.platform === "win32" ? win32 : posix) as typeof posix;
export default platformPath;
export const { sep, delimiter, resolve, normalize, isAbsolute, join, relative, toNamespacedPath, dirname, basename, extname, parse, format } = platformPath;