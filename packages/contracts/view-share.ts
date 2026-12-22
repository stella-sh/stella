export const VIEW_SHARE_KIND = "view";

export const VIEW_SHARE_ASSET_PREFIX = "/_view/";
export const VIEW_SHARE_OG_IMAGE_PATH = "/og-view.png";
export const VIEW_SHARE_PAGE_PATH = `${VIEW_SHARE_ASSET_PREFIX}page.html`;
export const VIEW_SHARE_PAYLOAD_MARKER = "<!--stella-shared-view-->";
export const VIEW_SHARE_TITLE_MARKER = "__STELLA_SHARED_VIEW_TITLE__";
export const VIEW_SHARE_META_MARKER = "<!--stella-shared-view-meta-->";
export const VIEW_SHARE_PAYLOAD_ELEMENT_ID = "stella-shared-view";

export type SharedViewPayload = {
  v: 1;
  title: string;
  source: string;
  data?: unknown;
  kind?: "app" | "view";
  createdAt: number;
  /** Set on a link people use together: where the page joins the App's one shared copy. */
  together?: { socket: string };
};

const togetherOf = (raw: unknown): { together?: { socket: string } } => {
  if (!raw || typeof raw !== "object") return {};
  const { socket } = raw as { socket?: unknown };
  return typeof socket === "string" && /^wss?:\/\//u.test(socket) ? { together: { socket } } : {};
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export const parseSharedViewPayload = (raw: unknown): SharedViewPayload | null => {
  if (!isRecord(raw) || raw.v !== 1) return null;
  if (typeof raw.title !== "string" || typeof raw.source !== "string" || !raw.source) return null;
  const createdAt = typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : 0;
  return {
    v: 1,
    title: raw.title,
    source: raw.source,
    ...(raw.data !== undefined ? { data: raw.data } : {}),
    ...(raw.kind === "app" || raw.kind === "view" ? { kind: raw.kind } : {}),
    createdAt,
    ...togetherOf(raw.together),
  };
};

const escapeAttribute = (value: string): string =>
  value.replace(/[&<>"']/gu, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

const clip = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–—-]+$/u, "")}…`;
};

export const sharedViewSummary = (source: string, title: string): string | null => {
  const seen = title.trim().toLowerCase();
  const shown = source.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/^[ \t]*\/\/.*$/gmu, "");
  const candidates: Array<[number, string]> = [];
  for (const match of shown.matchAll(/>([^<>{}]{24,400})</gu)) candidates.push([match.index, match[1]!]);
  for (const match of shown.matchAll(/<Markdown[^>]*>\s*\{\s*(["'`])((?:(?!\1)[^\\]|\\.){24,600})\1/gu)) {
    if (match[1] === "`" && match[2]!.includes("${")) continue;
    candidates.push([match.index, match[2]!.replace(/\\n/gu, " ")]);
  }
  candidates.sort((a, b) => a[0] - b[0]);
  for (const [, raw] of candidates) {
    const text = raw
      .replace(/\\(["'`\\])/gu, "$1")
      .replace(/[*_`#>]+/gu, "")
      .replace(/\s+/gu, " ")
      .trim();
    const spaced = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]/u.test(text);
    if (text.length < 24 || (spaced ? text.split(" ").length < 4 : text.length < 16)) continue;
    const first = text.charAt(0);
    if (/\p{Ll}/u.test(first) || (/\p{P}/u.test(first) && !/["“‘'«„]/u.test(first))) continue;
    if (/[;=]|=>|\(\)| [·/|] /u.test(text) || text.toLowerCase() === seen) continue;
    const letters = text.replace(/[^\p{L}]/gu, "");
    if (letters.length < 10 || letters.replace(/[^\p{Lu}]/gu, "").length > letters.length / 2) continue;
    return clip(text, 180);
  }
  return null;
};

export const isPrivateSharedViewPage = (raw: unknown): boolean => isRecord(raw) && raw.private === true;

export const sharedViewMetaTags = (
  payload: Pick<SharedViewPayload, "title" | "source" | "kind" | "together">,
  pageUrl: string,
  imageUrl: string | null,
): string => {
  const title = payload.title.trim() || "Stella View";
  const what = payload.kind === "app" ? "An app" : "A view";
  const description = sharedViewSummary(payload.source, title) ?? (payload.together ? "Use this app together: everyone with the link sees and changes the same one. No sign-up needed." : `${what} made with Stella. Open it in any browser, no sign-up needed.`);
  const tags: Array<[string, string, string]> = [
    ["name", "description", description],
    ["property", "og:type", "website"],
    ["property", "og:site_name", "Stella"],
    ["property", "og:title", title],
    ["property", "og:description", description],
    ["property", "og:url", pageUrl],
    ["name", "twitter:card", imageUrl ? "summary_large_image" : "summary"],
    ["name", "twitter:title", title],
    ["name", "twitter:description", description],
  ];
  if (imageUrl) {
    tags.push(
      ["property", "og:image", imageUrl],
      ["property", "og:image:width", "1200"],
      ["property", "og:image:height", "630"],
      ["property", "og:image:alt", title],
      ["name", "twitter:image", imageUrl],
    );
  }
  return tags.map(([attr, name, content]) => `<meta ${attr}="${name}" content="${escapeAttribute(content)}" />`).join("\n    ");
};

/** The payload as an inline JSON script, safe inside HTML (no `</script>`, no `<!--`). */
export const sharedViewPayloadScript = (payloadJson: string): string =>
  `<script type="application/json" id="${VIEW_SHARE_PAYLOAD_ELEMENT_ID}">${payloadJson
    .replace(/</gu, "\\u003c")
    .replace(/\u2028/gu, "\\u2028")
    .replace(/\u2029/gu, "\\u2029")}</script>`;

export const SHARED_VIEW_SLUG_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export const isSharedViewSlug = (value: unknown): value is string => typeof value === "string" && SHARED_VIEW_SLUG_PATTERN.test(value);

/** `GET /c/<slug>/view.json`: the payload of a public, live view share, for a Stella taking it in. */
export const SHARED_VIEW_JSON_SUFFIX = "/view.json";
/** `GET /c/<slug>/open[?ask=<request>]`: open it in Stella, or get Stella with it. */
export const SHARED_VIEW_OPEN_SUFFIX = "/open";
/** `GET /c/<slug>/og.png`: the link preview card of a public, live view share. */
export const SHARED_VIEW_OG_IMAGE_SUFFIX = "/og.png";
/** Optional picture of the view in the share's folder, composed into its link preview card. */
export const SHARED_VIEW_PICTURE_FILE = "picture.png";

export const SHARED_VIEW_REF_PATTERN = /^[a-z0-9-]{1,40}$/;

export const sharedViewJsonUrl = (baseUrl: string, slug: string, ref?: string | null): string =>
  `${baseUrl.replace(/\/+$/u, "")}/c/${slug}${SHARED_VIEW_JSON_SUFFIX}${ref && SHARED_VIEW_REF_PATTERN.test(ref) ? `?ref=${ref}` : ""}`;

/** The share link's `?ref=` a stella.sh download address carries beside `share=`, so a first launch's take counts for it. */
export const sharedViewRefFromUrl = (raw: string | null | undefined): string | null => {
  if (!sharedViewFromUrl(raw)) return null;
  const ref = new URL(raw!.trim()).searchParams.get("ref")?.trim().toLowerCase();
  return ref && SHARED_VIEW_REF_PATTERN.test(ref) ? ref : null;
};

/** Install-source guide id of a download made for a shared View or App; no /how niche is named `fork`. */
export const FORK_GUIDE_PREFIX = "fork/";
export const forkGuideId = (kind: SharedViewPayload["kind"]): string => `${FORK_GUIDE_PREFIX}${kind === "app" ? "app" : "view"}`;
export const isForkGuideId = (value: unknown): boolean => typeof value === "string" && value.startsWith(FORK_GUIDE_PREFIX);

export const SHARED_VIEW_PARAM = "share";

const STELLA_SITE_HOSTS = new Set(["stella.sh", "www.stella.sh", "dl.stella.sh"]);

export const sharedViewFromUrl = (raw: string | null | undefined): string | null => {
  if (!raw) return null;
  try {
    const url = new URL(raw.trim());
    if (!STELLA_SITE_HOSTS.has(url.hostname)) return null;
    const slug = url.searchParams.get(SHARED_VIEW_PARAM)?.trim();
    return isSharedViewSlug(slug) ? slug : null;
  } catch {
    return null;
  }
};

/** `stella://ask?text=<request>&share=<slug>`: Stellas before #104 read only `text` and put the request in the composer. */
export const sharedViewFromLink = (raw: string, protocol = "stella"): string | null => {
  try {
    const url = new URL(raw.trim());
    if (url.protocol.toLowerCase() !== `${protocol.toLowerCase()}:`) return null;
    const host = url.hostname.toLowerCase();
    if (host !== "ask" && host !== "view") return null;
    const slug = url.searchParams.get(SHARED_VIEW_PARAM)?.trim();
    return isSharedViewSlug(slug) ? slug : null;
  } catch {
    return null;
  }
};

export const sharedViewDeepLink = (slug: string, ask: string | null, protocol = "stella"): string =>
  `${protocol}://ask?${ask ? `text=${encodeURIComponent(ask)}&` : ""}${SHARED_VIEW_PARAM}=${encodeURIComponent(slug)}`;

export const sharedViewDownloadUrl = (site: string, slug: string, kind: SharedViewPayload["kind"], ask: string | null): string => {
  const url = new URL("/download", site);
  url.searchParams.set(SHARED_VIEW_PARAM, slug);
  url.searchParams.set("from", forkGuideId(kind));
  if (ask) url.searchParams.set("ask", ask);
  return url.toString();
};