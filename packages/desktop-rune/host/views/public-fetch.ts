// A view's `stella.fetch` on the desktop: the public internet only. Every hop of a redirect is
// followed here, and each connection's address is checked as it is made (the socket's own DNS
// lookup), so neither a redirect nor a name that resolves (or re-resolves) to a private address
// reaches this computer, its LAN, a VPN or the cloud metadata service. A local desktop App also reaches
// its own helper: that one endpoint (http, a loopback host, its port), decided again at every hop, and
// only a hop to it carries the helper's credentials, so a redirect takes them nowhere else.
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import zlib from "node:zlib";
import { isIpLiteral, isLoopbackAddress, isLoopbackHost, isPublicAddress } from "@stella/views/network";

export type PublicFetchInit = { method?: string; headers?: Record<string, string>; body?: string };
export type PublicFetchResponse = { status: number; statusText: string; headers: Record<string, string>; url: string; body: string };

const MAX_REDIRECTS = 10;
const REDIRECT = new Set([301, 302, 303, 307, 308]);
/** Headers that carry the caller's credentials, dropped when a redirect leaves the origin. */
const CREDENTIAL_HEADERS = ["authorization", "cookie", "proxy-authorization"];

class BlockedAddress extends Error {}

const blockedMessage = (host: string) => `fetch can't reach ${host}: views reach only the public internet`;

/** Where a hop may go: the public internet, also this computer's loopback (a hop to a desktop App's own helper), or anywhere. */
export type FetchReach = "public" | "loopback" | "any";

const reachable = (address: string, reach: FetchReach): boolean => reach === "any" || isPublicAddress(address) || (reach === "loopback" && isLoopbackAddress(address));

/** The socket's lookup: resolves as usual, then refuses any address the fetch may not reach. */
const publicLookup = (host: string, reach: FetchReach): LookupFunction => (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 4);
    const list = addresses as dns.LookupAddress[];
    const blocked = list.find((a) => !reachable(a.address, reach));
    if (blocked || list.length === 0) return callback(new BlockedAddress(blockedMessage(host)), "", 4);
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
    callback(null, list[0]!.address, list[0]!.family);
  });
};

const decoded = (response: http.IncomingMessage): NodeJS.ReadableStream => {
  const encoding = String(response.headers["content-encoding"] ?? "").trim().toLowerCase();
  if (encoding === "gzip" || encoding === "x-gzip") return response.pipe(zlib.createGunzip());
  if (encoding === "deflate") return response.pipe(zlib.createInflate());
  if (encoding === "br") return response.pipe(zlib.createBrotliDecompress());
  return response;
};

type Hop = { response: http.IncomingMessage; body: Promise<Buffer> | null };

const request = (url: URL, method: string, headers: Record<string, string>, body: string | undefined, reach: FetchReach, maxBytes: number, signal: AbortSignal): Promise<Hop> =>
  new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    // An IP literal never goes through the lookup: check it here.
    const literal = url.hostname.replace(/^\[|\]$/gu, "");
    if (isIpLiteral(literal) && !reachable(literal, reach)) return reject(new BlockedAddress(blockedMessage(url.hostname)));
    // A sized body, as browsers send it: servers that don't read chunked requests (Python's http.server) get it whole.
    const sized = body !== undefined && !Object.keys(headers).some((name) => /^(content-length|transfer-encoding)$/iu.test(name));
    const req = client.request(url, {
      method,
      headers: { "accept-encoding": "gzip, deflate, br", ...(sized ? { "content-length": String(Buffer.byteLength(body)) } : {}), ...headers },
      ...(reach === "any" ? {} : { lookup: publicLookup(url.hostname, reach) }),
      signal,
    });
    req.on("error", reject);
    req.on("response", (response) => {
      if (REDIRECT.has(response.statusCode ?? 0) && response.headers.location) {
        response.resume();
        return resolve({ response, body: null });
      }
      const text = new Promise<Buffer>((done, fail) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const stream = decoded(response);
        stream.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy();
            return fail(new Error(`The response is bigger than ${Math.round(maxBytes / (1024 * 1024))} MB`));
          }
          chunks.push(chunk);
        });
        stream.on("end", () => done(Buffer.concat(chunks)));
        stream.on("error", fail);
      });
      resolve({ response, body: text });
    });
    req.end(body);
  });

/** A desktop App's own helper: its port on this computer's loopback, and the headers only a request to it carries. */
export type HelperEndpoint = { port: number; headers: Record<string, string> };

/** `allowPrivate` reaches anywhere; `helper` also that one loopback endpoint (http://127.0.0.1, [::1] or localhost at its port). */
type PublicFetchOptions = { allowPrivate: boolean; helper?: HelperEndpoint | null; timeoutMs: number; maxBytes: number };

const portOf = (url: URL): number => Number(url.port || (url.protocol === "https:" ? 443 : 80));

/** Whether this hop goes to the App's own helper. */
const toHelper = (url: URL, helper: HelperEndpoint | null | undefined): helper is HelperEndpoint =>
  Boolean(helper) && url.protocol === "http:" && isLoopbackHost(url.hostname) && portOf(url) === helper!.port;

/** `fetch` for a view: http(s) to public addresses only (unless `allowPrivate`), following up to 10 redirects itself. */
export async function publicFetch(target: URL, init: PublicFetchInit, options: PublicFetchOptions): Promise<PublicFetchResponse> {
  const { bytes, ...response } = await publicFetchBytes(target, init, options);
  return { ...response, body: new TextDecoder().decode(bytes) };
}

/** `publicFetch`, with the body as it came (an image a view's `ask` looks at). */
export async function publicFetchBytes(target: URL, init: PublicFetchInit, options: PublicFetchOptions): Promise<Omit<PublicFetchResponse, "body"> & { bytes: Uint8Array }> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  let url = target;
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(init.headers ?? {})) headers[key.toLowerCase()] = String(value);
  // The helper's credentials come only from here, per hop: never what the caller set.
  const helperHeaders = Object.entries(options.helper?.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value] as const);
  for (const [name] of helperHeaders) delete headers[name];
  try {
    for (let hop = 0; ; hop++) {
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`fetch can reach only http(s) URLs, not ${url.protocol}`);
      const helperHop = toHelper(url, options.helper);
      const reach: FetchReach = options.allowPrivate ? "any" : helperHop ? "loopback" : "public";
      const hopHeaders = helperHop ? { ...headers, ...Object.fromEntries(helperHeaders) } : headers;
      const { response, body: text } = await request(url, method, hopHeaders, body, reach, options.maxBytes, signal);
      const status = response.statusCode ?? 0;
      if (text === null) {
        if (hop >= MAX_REDIRECTS) throw new Error(`fetch followed ${MAX_REDIRECTS} redirects from ${target.host} without arriving`);
        const next = new URL(String(response.headers.location), url);
        if (next.origin !== url.origin) for (const name of CREDENTIAL_HEADERS) delete headers[name];
        if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
          if (method !== "HEAD") method = "GET";
          body = undefined;
          delete headers["content-type"];
          delete headers["content-length"];
        }
        url = next;
        continue;
      }
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(response.headers)) if (value !== undefined) out[key] = Array.isArray(value) ? value.join(", ") : value;
      return { status, statusText: response.statusMessage ?? "", headers: out, url: url.toString(), bytes: new Uint8Array(await text) };
    }
  } catch (error) {
    if (error instanceof BlockedAddress) throw new Error(error.message);
    if (signal.aborted) throw new Error(`${url.host} didn't answer within ${options.timeoutMs / 1000} s`);
    throw error;
  }
}
