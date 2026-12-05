const isWin = () => globalThis.__stellaNative?.core.info.platform === "win32";
export const URL = globalThis.URL;
export const URLSearchParams = globalThis.URLSearchParams;
export function fileURLToPath(url: string | URL): string {
  const u = typeof url === "string" ? new globalThis.URL(url) : url;
  if (u.protocol !== "file:") throw new TypeError("The URL must be of scheme file");
  const path = decodeURIComponent(u.pathname);
  return isWin() ? path.replace(/^\/([a-zA-Z]:)/, "$1").replace(/\//g, "\\") : path;
}
export function pathToFileURL(path: string): URL {
  const abs = isWin() ? `/${path.replace(/\\/g, "/")}` : path;
  return new globalThis.URL(`file://${encodeURI(abs).replace(/\?/g, "%3F").replace(/#/g, "%23")}`);
}
export const format = (u: URL | string) => String(u);
export const parse = (s: string) => new globalThis.URL(s);
export default { URL, URLSearchParams, fileURLToPath, pathToFileURL, format, parse };