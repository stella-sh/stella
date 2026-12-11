// Stella's processes reach the internet the way the OS does. Without this, Bun trusts only its bundled roots and
// ignores the OS proxy, so HTTPS-scanning antivirus (Avast, AVG, Kaspersky, ESET), company TLS inspection and
// networks that only work through the system proxy (Clash/V2Ray "system proxy", PAC) fail every call with a
// certificate or connection error, Stella's own counts included.
//
// Bun fixes its certificate store when a process starts (NODE_USE_SYSTEM_CA / --use-system-ca), and setting the
// variable later does nothing for that process. So this runs first in the host and:
// - sets NODE_USE_SYSTEM_CA=1 for every process the host starts (the runtime worker, Claude Code and other CLIs),
//   which keep Bun's bundled roots and add the OS store;
// - when the host itself started without it, gives its own fetch, WebSocket and node:tls the bundled roots plus the
//   OS store;
// - maps the OS proxy (Windows WinINET settings with their PAC file, macOS `scutil --proxy`) to HTTPS_PROXY,
//   HTTP_PROXY and NO_PROXY, which Bun's fetch reads on each call and children read at start. A proxy already set
//   in the environment always wins. Bun's WebSocket doesn't read those variables, so it gets the proxy here.
// Not covered: WPAD auto-detect without a PAC address, SOCKS-only proxies, macOS PAC files, bypass entries that
// NO_PROXY can't express (IP wildcards like 10.*).
import { dlopen, FFIType, ptr, read } from "bun:ffi";
import tls from "node:tls";

type ProxySettings = { http?: string; https?: string; noProxy: string[]; source: string };

const LOOPBACK = ["localhost", "127.0.0.1", "::1"];
const PROXY_NAMES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
// PAC files route per address; the providers Stella answers through are what has to get out.
const PAC_PROBE_URL = "https://api.anthropic.com/";
const PAC_TIMEOUT_MS = 2_500;

const envValue = (name: string): string | undefined => process.env[name]?.trim() || undefined;

const setEnv = (name: string, value: string) => {
  process.env[name] = value;
  // Windows environment names ignore case; elsewhere curl and git read only the lowercase http_proxy.
  if (process.platform !== "win32") process.env[name.toLowerCase()] = value;
};

const startedWithSystemCa = (): boolean => {
  const named = envValue("NODE_USE_SYSTEM_CA");
  return (named !== undefined && named !== "0") || process.execArgv.includes("--use-system-ca");
};

const asProxyUrl = (entry: string): string | undefined => {
  const value = entry.trim();
  if (!value) return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return /^https?:\/\//i.test(value) ? value : undefined;
  return `http://${value}`;
};

// WinINET's ProxyServer: "host:port" for every scheme, or "http=host:port;https=host:port;socks=host:port".
const parseWindowsProxyServer = (server: string): Pick<ProxySettings, "http" | "https"> => {
  const entries = server.split(/[;\s]+/).filter(Boolean);
  const named = new Map<string, string>();
  let any: string | undefined;
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq < 0) any ??= entry;
    else named.set(entry.slice(0, eq).toLowerCase(), entry.slice(eq + 1));
  }
  const http = asProxyUrl(named.get("http") ?? any ?? "");
  const https = asProxyUrl(named.get("https") ?? named.get("http") ?? any ?? "");
  return { http, https };
};

// WinINET's ProxyOverride: "<local>;*.corp.example;intranet;10.*".
const parseWindowsBypass = (bypass: string): string[] => {
  const out: string[] = [];
  for (const raw of bypass.split(/[;\s,]+/)) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "<local>") continue; // plain host names have no NO_PROXY form; loopback is always added
    if (/^[\d.]*\*[\d.*]*$/.test(entry)) continue; // IP wildcards have no NO_PROXY form
    if (entry.startsWith("*.")) out.push(entry.slice(1));
    else if (!entry.includes("*")) out.push(entry);
  }
  return out;
};

const readWindowsProxy = (): ProxySettings | undefined => {
  const winhttp = dlopen("winhttp.dll", {
    WinHttpGetIEProxyConfigForCurrentUser: { args: [FFIType.ptr], returns: FFIType.i32 },
    WinHttpOpen: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.ptr },
    WinHttpSetTimeouts: { args: [FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    WinHttpGetProxyForUrl: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    WinHttpCloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
  });
  const kernel32 = dlopen("kernel32.dll", { GlobalFree: { args: [FFIType.ptr], returns: FFIType.ptr } });
  const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");
  // Reads and frees a string WinHTTP allocated.
  const takeString = (at: number | null): string | undefined => {
    if (!at) return undefined;
    let length = 0;
    while (read.u16(at as never, length * 2) !== 0) length++;
    const chars: number[] = [];
    for (let i = 0; i < length; i++) chars.push(read.u16(at as never, i * 2));
    kernel32.symbols.GlobalFree(at as never);
    return String.fromCharCode(...chars);
  };
  try {
    // WINHTTP_CURRENT_USER_IE_PROXY_CONFIG: BOOL fAutoDetect; LPWSTR lpszAutoConfigUrl, lpszProxy, lpszProxyBypass.
    const config = new BigUint64Array(4);
    if (!winhttp.symbols.WinHttpGetIEProxyConfigForCurrentUser(ptr(config))) return undefined;
    const pointerAt = (index: number) => Number(config[index]) || null;
    const autoConfigUrl = takeString(pointerAt(1));
    const manualServer = takeString(pointerAt(2));
    const manualBypass = takeString(pointerAt(3));
    if (autoConfigUrl) {
      const session = winhttp.symbols.WinHttpOpen(ptr(wide("Stella")), 1 /* NO_PROXY */, null, null, 0);
      if (session) {
        try {
          winhttp.symbols.WinHttpSetTimeouts(session, PAC_TIMEOUT_MS, PAC_TIMEOUT_MS, PAC_TIMEOUT_MS, PAC_TIMEOUT_MS);
          // WINHTTP_AUTOPROXY_OPTIONS: DWORD dwFlags, dwAutoDetectFlags; LPCWSTR lpszAutoConfigUrl; LPVOID lpvReserved;
          // DWORD dwReserved; BOOL fAutoLogonIfChallenged.
          const pacUrl = wide(autoConfigUrl);
          const options = new ArrayBuffer(32);
          const view = new DataView(options);
          view.setUint32(0, 2 /* WINHTTP_AUTOPROXY_CONFIG_URL */, true);
          view.setBigUint64(8, BigInt(ptr(pacUrl)), true);
          view.setUint32(28, 1, true);
          // WINHTTP_PROXY_INFO: DWORD dwAccessType; LPWSTR lpszProxy, lpszProxyBypass.
          const info = new BigUint64Array(3);
          const target = wide(PAC_PROBE_URL);
          if (winhttp.symbols.WinHttpGetProxyForUrl(session, ptr(target), ptr(new Uint8Array(options)), ptr(info))) {
            const accessType = Number(info[0] & 0xffffffffn);
            const proxy = takeString(Number(info[1]) || null);
            const bypass = takeString(Number(info[2]) || null);
            if (accessType === 3 /* NAMED_PROXY */ && proxy) {
              const first = proxy.split(/[;\s]+/).find(Boolean) ?? "";
              const url = asProxyUrl(first);
              if (url) return { http: url, https: url, noProxy: parseWindowsBypass(bypass ?? manualBypass ?? ""), source: "pac" };
            }
            if (accessType === 1 /* NO_PROXY */) return undefined;
          }
        } finally {
          winhttp.symbols.WinHttpCloseHandle(session);
        }
      }
    }
    if (!manualServer) return undefined;
    const { http, https } = parseWindowsProxyServer(manualServer);
    if (!http && !https) return undefined;
    return { http, https, noProxy: parseWindowsBypass(manualBypass ?? ""), source: "system" };
  } finally {
    winhttp.close();
    kernel32.close();
  }
};

const readMacProxy = (): ProxySettings | undefined => {
  const result = Bun.spawnSync(["/usr/sbin/scutil", "--proxy"], { stdout: "pipe", stderr: "ignore", timeout: 2_000 });
  if (!result.success) return undefined;
  const text = result.stdout.toString();
  const field = (name: string) => text.match(new RegExp(`^\\s*${name} : (.+)$`, "m"))?.[1]?.trim();
  const proxyOf = (kind: "HTTP" | "HTTPS") =>
    field(`${kind}Enable`) === "1" && field(`${kind}Proxy`)
      ? asProxyUrl(`${field(`${kind}Proxy`)}${field(`${kind}Port`) ? `:${field(`${kind}Port`)}` : ""}`)
      : undefined;
  const http = proxyOf("HTTP");
  const https = proxyOf("HTTPS") ?? http;
  if (!http && !https) return undefined;
  const exceptions = text.match(/ExceptionsList : <array> \{([^}]*)\}/)?.[1] ?? "";
  const noProxy = [...exceptions.matchAll(/^\s*\d+ : (.+)$/gm)]
    .map((match) => match[1]!.trim().toLowerCase())
    .flatMap((entry) => (entry.startsWith("*.") ? [entry.slice(1)] : entry.includes("*") || entry.includes("/") ? [] : [entry]));
  return { http, https, noProxy, source: "system" };
};

const redact = (url: string | undefined) => url?.replace(/\/\/[^/@]*@/, "//…@");

// Bun sends even loopback addresses through a proxy unless NO_PROXY names them, and no proxy reaches this computer's
// own servers.
const keepLoopbackDirect = () => {
  const given = envValue("NO_PROXY") ?? envValue("no_proxy");
  const entries = given ? given.split(",").map((entry) => entry.trim()).filter(Boolean) : [];
  if (entries.includes("*") || LOOPBACK.every((entry) => entries.includes(entry))) return;
  setEnv("NO_PROXY", [...new Set([...entries, ...LOOPBACK])].join(","));
};

const applySystemProxy = (): ProxySettings | undefined => {
  if (PROXY_NAMES.some((name) => envValue(name))) {
    keepLoopbackDirect();
    return undefined;
  }
  let settings: ProxySettings | undefined;
  try {
    settings = process.platform === "win32" ? readWindowsProxy() : process.platform === "darwin" ? readMacProxy() : undefined;
  } catch (error) {
    console.error("[network] could not read the system proxy:", error instanceof Error ? error.message : String(error));
    return undefined;
  }
  if (!settings) return undefined;
  if (settings.https) setEnv("HTTPS_PROXY", settings.https);
  if (settings.http) setEnv("HTTP_PROXY", settings.http);
  const given = envValue("NO_PROXY") ?? envValue("no_proxy");
  const noProxy = [...new Set([...(given ? given.split(",").map((entry) => entry.trim()) : settings.noProxy), ...LOOPBACK])]
    .filter(Boolean)
    .join(",");
  setEnv("NO_PROXY", noProxy);
  console.error(`[network] using the ${settings.source} proxy`, { https: redact(settings.https), http: redact(settings.http), noProxy });
  return settings;
};

const bypassesProxy = (host: string, port: string): boolean => {
  const list = (envValue("NO_PROXY") ?? envValue("no_proxy") ?? "").toLowerCase();
  const name = host.toLowerCase().replace(/^\[|\]$/g, "");
  for (const raw of list.split(/[,\s]+/)) {
    if (!raw) continue;
    if (raw === "*") return true;
    const [entryHost, entryPort] = raw.startsWith("[") ? [raw.slice(1, raw.indexOf("]")), raw.split("]:")[1]] : raw.split(":");
    if (entryPort && entryPort !== port) continue;
    const bare = entryHost!.replace(/^\*?\./, "");
    if (name === bare || name.endsWith(`.${bare}`)) return true;
  }
  return false;
};

const proxyFor = (target: URL): string | undefined => {
  const secure = target.protocol === "wss:" || target.protocol === "https:";
  const port = target.port || (secure ? "443" : "80");
  if (bypassesProxy(target.hostname, port)) return undefined;
  return secure
    ? (envValue("HTTPS_PROXY") ?? envValue("https_proxy") ?? envValue("ALL_PROXY") ?? envValue("all_proxy"))
    : (envValue("HTTP_PROXY") ?? envValue("http_proxy") ?? envValue("ALL_PROXY") ?? envValue("all_proxy"));
};

const installInProcess = (needsCa: boolean) => {
  let ca: string[] | undefined;
  const roots = (): string[] => {
    if (ca) return ca;
    ca = [...new Set([...tls.getCACertificates("bundled"), ...tls.getCACertificates("system")])];
    try {
      tls.setDefaultCACertificates(ca);
    } catch {}
    return ca;
  };
  if (needsCa) {
    const fetchBefore = globalThis.fetch;
    const withRoots = ((input: Parameters<typeof fetch>[0], init?: RequestInit & { tls?: Record<string, unknown> }) =>
      init?.tls?.ca !== undefined || init?.tls?.rejectUnauthorized === false
        ? fetchBefore(input, init)
        : fetchBefore(input, { ...init, tls: { ...init?.tls, ca: roots() } } as RequestInit)) as typeof fetch;
    globalThis.fetch = Object.assign(withRoots, { preconnect: fetchBefore.preconnect?.bind(fetchBefore) });
  }
  if (!needsCa && !PROXY_NAMES.some((name) => envValue(name))) return;
  const SocketBefore = globalThis.WebSocket;
  type SocketOptions = { protocols?: string | string[]; proxy?: string; tls?: Record<string, unknown>; headers?: unknown };
  class SystemNetworkWebSocket extends SocketBefore {
    constructor(url: string | URL, protocolsOrOptions?: string | string[] | SocketOptions) {
      const options: SocketOptions =
        typeof protocolsOrOptions === "string" || Array.isArray(protocolsOrOptions)
          ? { protocols: protocolsOrOptions }
          : { ...protocolsOrOptions };
      let target: URL | undefined;
      try {
        target = new URL(String(url));
      } catch {}
      if (target && options.proxy === undefined) {
        const proxy = proxyFor(target);
        if (proxy) options.proxy = proxy;
      }
      if (needsCa && target?.protocol === "wss:" && options.tls?.ca === undefined) options.tls = { ...options.tls, ca: roots() };
      super(url, options as never);
    }
  }
  globalThis.WebSocket = SystemNetworkWebSocket as typeof WebSocket;
};

const applySystemNetwork = () => {
  if (typeof Bun === "undefined") return;
  const optedOut = envValue("NODE_USE_SYSTEM_CA") === "0";
  const needsCa = !optedOut && !startedWithSystemCa();
  if (!optedOut) process.env.NODE_USE_SYSTEM_CA = "1";
  applySystemProxy();
  installInProcess(needsCa);
};

try {
  applySystemNetwork();
} catch (error) {
  console.error("[network] could not apply the system network settings:", error instanceof Error ? error.message : String(error));
}

export {};