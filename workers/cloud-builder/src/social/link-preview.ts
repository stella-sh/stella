import { checkPublicHop } from "../http/view-fetch.js";
import type { HubLinkPreview } from "./protocol.js";
import { shrinkImage, sniffImage, type SniffedImage } from "./pictures.js";

const PAGE_TIMEOUT_MS = 6_000;
const IMAGE_TIMEOUT_MS = 6_000;
const PAGE_MAX_BYTES = 512 * 1024;
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_EDGE = 800;
const IMAGE_KEEP_BYTES = 400 * 1024;
const MAX_REDIRECTS = 4;
const USER_AGENT = "Mozilla/5.0 (compatible; StellaLinkPreview/1.0; +https://stella.sh)";
const REDIRECT = new Set([301, 302, 303, 307, 308]);

const LINK = /<?\bhttps:\/\/[^\s<>"'`]+>?/giu;

/** The first HTTPS link in a message, unless it is written `<https://…>` to suppress its preview. */
export const firstLink = (text: string): string | null => {
  for (const match of text.matchAll(LINK)) {
    const raw = match[0];
    if (raw.startsWith("<") && raw.endsWith(">")) continue;
    let link = raw.replace(/^</u, "").replace(/>$/u, "");
    for (;;) {
      const trimmed = link.replace(/[.,;:!?'"*_~]+$/u, "");
      const opens = (trimmed.match(/\(/gu) ?? []).length;
      const closes = (trimmed.match(/\)/gu) ?? []).length;
      const next = trimmed.endsWith(")") && closes > opens ? trimmed.slice(0, -1) : trimmed;
      if (next === link) break;
      link = next;
    }
    try {
      const url = new URL(link);
      if (url.protocol === "https:" && url.hostname.includes(".")) return url.toString();
    } catch {
      continue;
    }
  }
  return null;
};

export type FetchedPreview = {
  preview: Omit<HubLinkPreview, "imageAttachmentId">;
  image: { bytes: Uint8Array; image: SniffedImage } | null;
};

type Guard = { ownHosts: readonly string[] };

const fetchPublic = async (start: URL, guard: Guard, accept: string, signal: AbortSignal): Promise<{ response: Response; url: URL }> => {
  let url = start;
  for (let hop = 0; ; hop += 1) {
    // Enforce before even a DNS lookup, including previously queued jobs and every redirect.
    if (url.protocol !== "https:") throw new Error("Previews require HTTPS.");
    await checkPublicHop(url, { ownHosts: guard.ownHosts }, signal);
    const response = await fetch(url.toString(), {
      method: "GET",
      headers: { "user-agent": USER_AGENT, accept, "accept-language": "en;q=0.9, *;q=0.5" },
      redirect: "manual",
      signal,
    });
    const location = response.headers.get("location");
    if (!REDIRECT.has(response.status) || !location) return { response, url };
    await response.body?.cancel().catch(() => undefined);
    if (hop >= MAX_REDIRECTS) throw new Error("too many redirects");
    url = new URL(location, url);
  }
};

const readUpTo = async (response: Response, max: number, strict: boolean): Promise<Uint8Array | null> => {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (strict && Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > max) {
      await reader.cancel().catch(() => undefined);
      if (strict) return null;
      chunks.push(value.subarray(0, max - size));
      size = max;
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

const decodeEntities = (value: string): string =>
  value.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8}|#39);/giu, (whole, name: string) => {
    const lower = name.toLowerCase();
    if (lower.startsWith("#x")) return safeCodePoint(Number.parseInt(lower.slice(2), 16)) ?? whole;
    if (lower.startsWith("#")) return safeCodePoint(Number.parseInt(lower.slice(1), 10)) ?? whole;
    return ENTITIES[lower] ?? whole;
  });

const safeCodePoint = (code: number): string | null => (Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : null);

const clean = (value: string | undefined, max: number): string => {
  const text = decodeEntities(value ?? "").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/gu, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

const charsetOf = (contentType: string, head: Uint8Array): string => {
  const fromHeader = /charset=["']?([\w-]+)/iu.exec(contentType)?.[1];
  if (fromHeader) return fromHeader;
  const sniff = new TextDecoder("latin1").decode(head.subarray(0, 4096));
  return /<meta[^>]+charset=["']?([\w-]+)/iu.exec(sniff)?.[1] ?? "utf-8";
};

const decodeHtml = (bytes: Uint8Array, contentType: string): string => {
  try {
    return new TextDecoder(charsetOf(contentType, bytes)).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
};

type PageMeta = Record<string, string>;

const readMeta = async (html: string): Promise<PageMeta> => {
  const meta: PageMeta = {};
  let title = "";
  let inTitle = false;
  const rewriter = new HTMLRewriter()
    .on("meta", {
      element(element) {
        const key = (element.getAttribute("property") ?? element.getAttribute("name") ?? element.getAttribute("itemprop") ?? "").trim().toLowerCase();
        const content = element.getAttribute("content");
        if (key && content !== null && meta[key] === undefined) meta[key] = content;
      },
    })
    .on("title", {
      element(element) {
        if (title) return;
        inTitle = true;
        element.onEndTag(() => {
          inTitle = false;
        });
      },
      text(chunk) {
        if (inTitle && title.length < 1_000) title += chunk.text;
      },
    })
    .on("link[rel~='image_src']", {
      element(element) {
        const href = element.getAttribute("href");
        if (href && meta["image_src"] === undefined) meta["image_src"] = href;
      },
    });
  await rewriter.transform(new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })).arrayBuffer();
  if (title) meta["<title>"] = title;
  return meta;
};

const siteNameOf = (url: URL): string => url.hostname.replace(/^www\./u, "");

const fetchImage = async (
  env: Pick<Cloudflare.Env, "IMAGES">,
  url: URL,
  guard: Guard,
  preloaded?: { response: Response },
): Promise<{ bytes: Uint8Array; image: SniffedImage } | null> => {
  const signal = AbortSignal.timeout(IMAGE_TIMEOUT_MS);
  try {
    const response = preloaded?.response ?? (await fetchPublic(url, guard, "image/webp,image/png,image/jpeg,image/gif;q=0.9", signal)).response;
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const bytes = await readUpTo(response, IMAGE_MAX_BYTES, true);
    if (!bytes) return null;
    const image = sniffImage(bytes.subarray(0, 256 * 1024));
    if (!image) return null;
    if (image.width > IMAGE_EDGE || image.height > IMAGE_EDGE || bytes.byteLength > IMAGE_KEEP_BYTES) {
      const shrunk = await shrinkImage(env, bytes, IMAGE_EDGE);
      if (shrunk) return shrunk;
      if (bytes.byteLength > IMAGE_KEEP_BYTES * 4) return null;
    }
    return { bytes, image };
  } catch {
    return null;
  }
};

const httpsUrl = (value: string | undefined, base: URL): URL | null => {
  if (!value) return null;
  try {
    const url = new URL(decodeEntities(value.trim()), base);
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
};

/**
 * Fetches what a link shows (title, description, site, one image) server-side, on the public web only:
 * every hop, redirects included, goes through the same guard as a view's relayed fetch.
 */
export const fetchLinkPreview = async (
  env: Pick<Cloudflare.Env, "IMAGES">,
  link: string,
  guard: Guard,
): Promise<FetchedPreview | null> => {
  const signal = AbortSignal.timeout(PAGE_TIMEOUT_MS);
  let fetched: { response: Response; url: URL };
  try {
    fetched = await fetchPublic(new URL(link), guard, "text/html,application/xhtml+xml;q=0.9,image/*;q=0.8,*/*;q=0.5", signal);
  } catch {
    return null;
  }
  const { response, url } = fetched;
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.startsWith("image/")) {
    const image = await fetchImage(env, url, guard, { response });
    if (!image) return null;
    const file = decodeURIComponent(url.pathname.split("/").pop() ?? "").trim();
    return { preview: { url: link, title: clean(file || siteNameOf(url), 200), description: "", siteName: siteNameOf(url) }, image };
  }
  if (!contentType.includes("html")) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  let meta: PageMeta;
  try {
    const bytes = await readUpTo(response, PAGE_MAX_BYTES, false);
    if (!bytes) return null;
    meta = await readMeta(decodeHtml(bytes, contentType));
  } catch {
    return null;
  }
  const title = clean(meta["og:title"] ?? meta["twitter:title"] ?? meta["<title>"], 200);
  const description = clean(meta["og:description"] ?? meta["twitter:description"] ?? meta["description"], 300);
  const siteName = clean(meta["og:site_name"] ?? meta["application-name"], 80) || siteNameOf(url);
  const imageUrl = httpsUrl(meta["og:image:secure_url"] ?? meta["og:image"] ?? meta["og:image:url"] ?? meta["twitter:image"] ?? meta["twitter:image:src"] ?? meta["image_src"], url);
  const image = imageUrl ? await fetchImage(env, imageUrl, guard) : null;
  if (!title && !description && !image) return null;
  return { preview: { url: link, title, description, siteName }, image };
};