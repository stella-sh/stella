import { posix, win32 } from "./path";

const isWin = () => globalThis.__stellaNative?.core.info.platform === "win32";
export const URL = globalThis.URL;
export const URLSearchParams = globalThis.URLSearchParams;

const urlError = (code: string, message: string) => Object.assign(new TypeError(message), { code });
const fileUrlPath = (detail: string) => urlError("ERR_INVALID_FILE_URL_PATH", `File URL path ${detail}`);

/** Node's url.fileURLToPath: a UNC path for a URL with a host on Windows (an error elsewhere), a drive path on Windows, and encoded separators refused before decoding. */
export function fileURLToPath(url: string | URL, options?: { windows?: boolean }): string {
  const u = typeof url === "string" ? new globalThis.URL(url) : url;
  if (u.protocol !== "file:") throw urlError("ERR_INVALID_URL_SCHEME", "The URL must be of scheme file");
  const hostname = u.hostname === "localhost" ? "" : u.hostname;
  if (options?.windows ?? isWin()) {
    if (/%(2f|5c)/i.test(u.pathname)) throw fileUrlPath("must not include encoded \\ or / characters");
    const pathname = decodeURIComponent(u.pathname.replace(/\//g, "\\"));
    if (hostname) return `\\\\${hostname}${pathname}`;
    if (!/^\\[a-zA-Z]:/.test(pathname)) throw fileUrlPath("must be absolute");
    return pathname.slice(1);
  }
  if (hostname) throw urlError("ERR_INVALID_FILE_URL_HOST", `File URL host must be "localhost" or empty on ${globalThis.__stellaNative?.core.info.platform ?? "linux"}`);
  if (/%2f/i.test(u.pathname)) throw fileUrlPath("must not include encoded / characters");
  return decodeURIComponent(u.pathname);
}

/** A path as URL path characters: the WHATWG path percent-encode set plus `%`, and a backslash wherever it is a file name character (not Windows). */
const encodePath = (path: string, windows: boolean) =>
  path.replace(/[\x00-\x20"#%<>?`{}\x7f]|[^\x00-\x7f]+/gu, (c) => (c.charCodeAt(0) < 0x80 ? `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}` : encodeURIComponent(c))).replace(/\\/g, windows ? "/" : "%5C");

/** Node's url.pathToFileURL: resolves `path` for the platform, keeps a trailing separator, and makes `\\server\share\…` a URL with that host. */
export function pathToFileURL(path: string, options?: { windows?: boolean }): URL {
  const windows = options?.windows ?? isWin();
  const unc = windows && path.startsWith("\\\\");
  let resolved = unc ? path : windows ? win32.resolve(path) : posix.resolve(path);
  if (unc || (windows && resolved.startsWith("\\\\"))) {
    const prefix = resolved.startsWith("\\\\?\\UNC\\") ? 8 : 2;
    const hostEnd = resolved.indexOf("\\", prefix);
    if (hostEnd === -1) throw urlError("ERR_INVALID_ARG_VALUE", `The argument 'path' Missing UNC resource path. Received '${resolved}'`);
    if (hostEnd === 2) throw urlError("ERR_INVALID_ARG_VALUE", `The argument 'path' Empty UNC servername. Received '${resolved}'`);
    return new globalThis.URL(`file://${resolved.slice(prefix, hostEnd).toLowerCase()}${encodePath(resolved.slice(hostEnd), true)}`);
  }
  const last = path[path.length - 1];
  if ((last === "/" || (windows && last === "\\")) && resolved[resolved.length - 1] !== (windows ? "\\" : "/")) resolved += "/";
  return new globalThis.URL(`file://${windows ? "/" : ""}${encodePath(resolved, windows)}`);
}
export const format = (u: URL | string) => String(u);
export const parse = (s: string) => new globalThis.URL(s);
export default { URL, URLSearchParams, fileURLToPath, pathToFileURL, format, parse };