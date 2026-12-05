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

const isWinSep = (c: string) => c === "\\" || c === "/";
const driveRoot = (p: string): { root: string; device: string; absolute: boolean } => {
  if (/^[a-zA-Z]:/.test(p)) return { device: p.slice(0, 2), root: isWinSep(p[2] ?? "") ? p.slice(0, 3) : p.slice(0, 2), absolute: isWinSep(p[2] ?? "") };
  const unc = /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.exec(p);
  if (unc) return { device: unc[0], root: unc[0] + (isWinSep(p[unc[0].length] ?? "") ? "\\" : ""), absolute: true };
  if (isWinSep(p[0] ?? "")) return { device: "", root: "\\", absolute: true };
  return { device: "", root: "", absolute: false };
};
export const win32 = {
  sep: "\\",
  delimiter: ";",
  normalize(p: string): string {
    if (!p) return ".";
    const { device, absolute } = driveRoot(p);
    const rest = p.slice(device.length);
    const trailing = isWinSep(p[p.length - 1] ?? "");
    let tail = normalizeSegments(rest.replace(/\//g, "\\"), !absolute, "\\", isWinSep);
    if (!tail && !absolute) tail = ".";
    if (tail && trailing) tail += "\\";
    return `${device.replace(/\//g, "\\")}${absolute ? "\\" : ""}${tail}`;
  },
  isAbsolute: (p: string) => driveRoot(p).absolute,
  join(...args: string[]): string {
    const parts = args.map(String).filter(Boolean);
    return parts.length ? win32.normalize(parts.join("\\")) : ".";
  },
  resolve(...args: string[]): string {
    let resolved = "";
    for (let i = args.length - 1; i >= -1; i--) {
      const p = i >= 0 ? String(args[i]) : cwd();
      if (!p) continue;
      resolved = resolved ? `${p}\\${resolved}` : p;
      if (driveRoot(resolved).absolute && driveRoot(resolved).device) break;
    }
    return win32.normalize(resolved);
  },
  relative(from: string, to: string): string {
    const f = win32.resolve(from).split("\\").filter(Boolean), t = win32.resolve(to).split("\\").filter(Boolean);
    if (f[0]?.toLowerCase() !== t[0]?.toLowerCase()) return win32.resolve(to);
    let i = 0;
    while (i < f.length && i < t.length && f[i]!.toLowerCase() === t[i]!.toLowerCase()) i++;
    return [...f.slice(i).map(() => ".."), ...t.slice(i)].join("\\");
  },
  toNamespacedPath: (p: string) => (/^[a-zA-Z]:\\/.test(p) ? `\\\\?\\${p}` : p),
  dirname(p: string): string {
    const { root } = driveRoot(p);
    const rest = p.slice(root.length).replace(/[\\/]+$/, "");
    const at = Math.max(rest.lastIndexOf("\\"), rest.lastIndexOf("/"));
    if (at < 0) return root || ".";
    return root + rest.slice(0, at).replace(/[\\/]+$/, "");
  },
  basename(p: string, suffix?: string): string {
    const rest = p.slice(driveRoot(p).device.length).replace(/[\\/]+$/, "");
    const base = rest.slice(Math.max(rest.lastIndexOf("\\"), rest.lastIndexOf("/")) + 1);
    return suffix !== undefined && base !== suffix && base.toLowerCase().endsWith(suffix.toLowerCase()) ? base.slice(0, base.length - suffix.length) : base;
  },
  extname(p: string): string {
    const base = win32.basename(p);
    const dot = base.lastIndexOf(".");
    return dot <= 0 ? "" : base.slice(dot);
  },
  parse(p: string): Parsed {
    const { root } = driveRoot(p);
    const base = win32.basename(p), ext = win32.extname(p);
    const dir = win32.dirname(p);
    return { root, dir: dir === "." && !/[\\/]/.test(p) ? "" : dir, base, ext, name: ext ? base.slice(0, -ext.length) : base };
  },
  format(o: Partial<Parsed>): string {
    const dir = o.dir || o.root;
    const base = o.base || `${o.name ?? ""}${o.ext ?? ""}`;
    return !dir ? base : dir === o.root ? `${dir}${base}` : `${dir}\\${base}`;
  },
  matchesGlob: undefined as undefined,
  posix: undefined as unknown,
  win32: undefined as unknown,
};
posix.posix = win32.posix = posix;
posix.win32 = win32.win32 = win32;

const platformPath = (globalThis.__stellaNative?.core.info.platform === "win32" ? win32 : posix) as typeof posix;
export default platformPath;
export const { sep, delimiter, resolve, normalize, isAbsolute, join, relative, toNamespacedPath, dirname, basename, extname, parse, format } = platformPath;