// A web view's `fetch`, relayed (`views.fetch`, VIEW_FETCH_LIMITS): the desktop and phone fetch any
// public URL themselves, but a browser can't read a site that sends no CORS headers, so the web asks
// Stella's backend to fetch it instead. This runs in the Worker (not the owner's Durable Object) and
// reaches the public internet only:
//
// - http(s) on the usual web ports, with no username or password in the URL;
// - the host must be a public name or a public IP literal (no loopback, private, CGNAT, link-local,
//   unique-local or documentation ranges, no `localhost`/`.local`/`.internal`, no cloud metadata
//   names, and never Stella's own backend), and every address the name resolves to (DNS over HTTPS,
//   following CNAMEs) must be public too;
// - redirects are followed here, one hop at a time, and every hop is checked the same way; a hop that
//   leaves the origin drops the view's own credentials (Authorization), as browsers do;
// - the request is built fresh from what the view gave: Stella's own credentials, the user's cookies
//   and the caller's IP never ride along, and hop-by-hop, cookie, forwarding and Cloudflare headers
//   are dropped both ways (Set-Cookie never reaches the view);
// - the whole fetch has 30 s, and the body stops at 8 MB.
//
// The name is resolved before each hop and Workers then resolve it again to connect, so a name that
// changes its answer in between (DNS rebinding) isn't caught by the lookup. It can't reach anything
// private either way: a Worker's fetch leaves from Cloudflare's network, which has no route to
// anyone's private ranges, loopback or a cloud metadata service. The lookup keeps every refusal
// explicit and the relay correct if it ever runs somewhere that has such routes.
import { VIEW_FETCH_LIMITS, type ViewFetchArgs, type ViewFetchResult } from "@stella/contracts/backend/views";
import { isIpLiteral, isPublicAddress, mayBePublicHost } from "@stella/views/network";
import { RpcError } from "../owner-store/errors.js";

const REDIRECT = new Set([301, 302, 303, 307, 308]);
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
/** The usual web ports: a relay to any port would let a view scan services that aren't web sites. */
const PORTS = new Set(["", "80", "443", "8000", "8080", "8443"]);
/** Names for cloud metadata services and other never-public hosts the general rules don't already catch. */
const BLOCKED_NAMES = /(^|\.)(metadata|metadata\.google\.internal|instance-data|kubernetes\.default(\.svc)?|localhost)\.?$/iu;
const DROPPED_REQUEST = new Set([
  "cookie",
  "cookie2",
  "host",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-authenticate",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "expect",
  "forwarded",
  "via",
  "x-real-ip",
  "true-client-ip",
  "origin",
  "referer",
]);
const DROPPED_REQUEST_PREFIXES = ["x-forwarded-", "cf-", "proxy-", "sec-", "x-stella"];
const DROPPED_RESPONSE = new Set(["set-cookie", "set-cookie2", "connection", "keep-alive", "proxy-authenticate", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "alt-svc"]);
const DROPPED_RESPONSE_PREFIXES = ["cf-"];
const CREDENTIAL_HEADERS = ["authorization"];
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/u;
const MAX_HEADER_VALUE = 8 * 1024;
const DOH_URL = "https://cloudflare-dns.com/dns-query";
const DOH_TIMEOUT_MS = 5_000;
const USER_AGENT = "Mozilla/5.0 (compatible; StellaViews/1.0; +https://stella.sh)";

export type ViewFetchEnv = {
  ownHosts: readonly string[];
  fetch?: typeof fetch;
};

const blocked = (host: string) => new RpcError("FORBIDDEN", `fetch can't reach ${host}: views reach only the public internet`);

const checkUrl = (url: URL, env: ViewFetchEnv): void => {
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new RpcError("BAD_REQUEST", `fetch can reach only http(s) URLs, not ${url.protocol}`);
  if (url.username || url.password) throw new RpcError("BAD_REQUEST", "fetch URLs can't carry a username or password; send an Authorization header instead");
  if (!PORTS.has(url.port)) throw new RpcError("FORBIDDEN", `fetch through Stella reaches web ports only (80, 443, 8000, 8080, 8443), not ${url.port}`);
  const host = url.hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "").toLowerCase();
  if (!mayBePublicHost(host) || BLOCKED_NAMES.test(host)) throw blocked(url.hostname);
  if (env.ownHosts.some((own) => host === own || host.endsWith(`.${own}`))) throw blocked(url.hostname);
};

type DohAnswer = { type?: number; data?: string };
type DohReply = { Status?: number; Answer?: DohAnswer[] };

const checkResolves = async (hostname: string, env: ViewFetchEnv, signal: AbortSignal): Promise<void> => {
  const host = hostname.replace(/^\[|\]$/gu, "");
  if (isIpLiteral(host)) {
    if (!isPublicAddress(host)) throw blocked(hostname);
    return;
  }
  const doFetch = env.fetch ?? fetch;
  const ask = async (type: "A" | "AAAA"): Promise<DohReply> => {
    const url = `${DOH_URL}?name=${encodeURIComponent(host)}&type=${type}`;
    const response = await doFetch(url, { headers: { accept: "application/dns-json" }, signal: AbortSignal.any([signal, AbortSignal.timeout(DOH_TIMEOUT_MS)]) });
    if (!response.ok) throw new RpcError("UNAVAILABLE", `fetch couldn't look up ${host} right now`, { retryable: false });
    return (await response.json()) as DohReply;
  };
  let replies: DohReply[];
  try {
    replies = await Promise.all([ask("A"), ask("AAAA")]);
  } catch (error) {
    if (error instanceof RpcError) throw error;
    if (signal.aborted) throw error;
    throw new RpcError("UNAVAILABLE", `fetch couldn't look up ${host} right now`, { retryable: false });
  }
  const addresses: string[] = [];
  for (const reply of replies) {
    for (const answer of reply.Answer ?? []) {
      if ((answer.type === 1 || answer.type === 28) && typeof answer.data === "string") addresses.push(answer.data.trim());
    }
  }
  if (addresses.length === 0) {
    const missing = replies.every((reply) => reply.Status === 3);
    throw new RpcError("BAD_REQUEST", missing ? `fetch couldn't find ${host}: no such site` : `fetch couldn't find an address for ${host}`);
  }
  if (addresses.some((address) => !isPublicAddress(address))) throw blocked(hostname);
};

/** One hop of a fetch the backend makes on someone's behalf: refuses anything but the public web, same rules as above. */
export const checkPublicHop = async (url: URL, env: ViewFetchEnv, signal: AbortSignal): Promise<void> => {
  checkUrl(url, env);
  await checkResolves(url.hostname, env, signal);
};

const dropped = (name: string, exact: Set<string>, prefixes: readonly string[]) => exact.has(name) || prefixes.some((prefix) => name.startsWith(prefix));

export const relayRequestHeaders = (given: Record<string, string> | undefined): Record<string, string> => {
  const headers: Record<string, string> = {};
  const entries = Object.entries(given ?? {});
  if (entries.length > VIEW_FETCH_LIMITS.maxHeaders) throw new RpcError("BAD_REQUEST", `fetch takes up to ${VIEW_FETCH_LIMITS.maxHeaders} headers`);
  for (const [rawName, rawValue] of entries) {
    if (!HEADER_NAME.test(rawName)) throw new RpcError("BAD_REQUEST", `"${rawName.slice(0, 40)}" isn't a header name`);
    const name = rawName.toLowerCase();
    const value = String(rawValue);
    if (value.length > MAX_HEADER_VALUE || /[\r\n\0]/u.test(value)) throw new RpcError("BAD_REQUEST", `The ${name} header is too long or has line breaks`);
    if (dropped(name, DROPPED_REQUEST, DROPPED_REQUEST_PREFIXES)) continue;
    headers[name] = value;
  }
  if (!headers["user-agent"]) headers["user-agent"] = USER_AGENT;
  return headers;
};

const readCapped = async (response: Response, max: number): Promise<Uint8Array> => {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => undefined);
    throw new RpcError("BAD_REQUEST", `The response is bigger than ${max / (1024 * 1024)} MB`);
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new RpcError("BAD_REQUEST", `The response is bigger than ${max / (1024 * 1024)} MB`);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return all;
};

export async function relayViewFetch(args: ViewFetchArgs, env: ViewFetchEnv): Promise<ViewFetchResult> {
  const { bytes, ...result } = await relayViewFetchBytes(args, env, VIEW_FETCH_LIMITS.maxResponseBytes);
  return { ...result, body: new TextDecoder().decode(bytes) };
}

export async function relayViewFetchBytes(args: ViewFetchArgs, env: ViewFetchEnv, maxBytes: number): Promise<Omit<ViewFetchResult, "body"> & { bytes: Uint8Array }> {
  let url: URL;
  try {
    url = new URL(args.url);
  } catch {
    throw new RpcError("BAD_REQUEST", "fetch needs a full http(s) URL");
  }
  let method = (args.method ?? "GET").toUpperCase();
  if (!METHODS.has(method)) throw new RpcError("BAD_REQUEST", `fetch through Stella doesn't send ${method.slice(0, 20)} requests`);
  let body = args.body;
  if (body !== undefined && (method === "GET" || method === "HEAD")) throw new RpcError("BAD_REQUEST", `A ${method} request can't have a body`);
  if (body !== undefined && new TextEncoder().encode(body).byteLength > VIEW_FETCH_LIMITS.maxRequestBodyBytes) {
    throw new RpcError("BAD_REQUEST", `fetch through Stella sends up to ${VIEW_FETCH_LIMITS.maxRequestBodyBytes / 1024} KB of body`);
  }
  const headers = relayRequestHeaders(args.headers);
  const signal = AbortSignal.timeout(VIEW_FETCH_LIMITS.timeoutMs);
  const doFetch = env.fetch ?? fetch;
  const start = url;
  try {
    for (let hop = 0; ; hop++) {
      checkUrl(url, env);
      await checkResolves(url.hostname, env, signal);
      const response = await doFetch(url.toString(), {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: "manual",
        signal,
      });
      const location = response.headers.get("location");
      if (REDIRECT.has(response.status) && location) {
        await response.body?.cancel().catch(() => undefined);
        if (hop >= VIEW_FETCH_LIMITS.maxRedirects) throw new RpcError("BAD_REQUEST", `fetch followed ${VIEW_FETCH_LIMITS.maxRedirects} redirects from ${start.host} without arriving`);
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          throw new RpcError("BAD_REQUEST", `${url.host} redirected to a URL that isn't one`);
        }
        if (next.origin !== url.origin) for (const name of CREDENTIAL_HEADERS) delete headers[name];
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
          if (method !== "HEAD") method = "GET";
          body = undefined;
          delete headers["content-type"];
        }
        url = next;
        continue;
      }
      const bytes = method === "HEAD" ? new Uint8Array() : await readCapped(response, maxBytes);
      const out: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        const name = key.toLowerCase();
        if (!dropped(name, DROPPED_RESPONSE, DROPPED_RESPONSE_PREFIXES)) out[name] = value;
      });
      return { status: response.status, statusText: response.statusText, headers: out, url: url.toString(), bytes };
    }
  } catch (error) {
    if (error instanceof RpcError) throw error;
    if (signal.aborted) throw new RpcError("UNAVAILABLE", `${url.host} didn't answer within ${VIEW_FETCH_LIMITS.timeoutMs / 1000} s`, { retryable: false });
    throw new RpcError("UNAVAILABLE", `fetch couldn't reach ${url.host}`, { retryable: false });
  }
}
