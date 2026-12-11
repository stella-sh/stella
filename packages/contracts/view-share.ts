// A Stella View shared by link. It lives at the same `/c/<slug>` URLs as a shared canvas, with the
// same private/public visibility, owner grants, expiry and revoke (backend/shares.ts): its object in
// the shares bucket is this payload (JSON) tagged `kind: view` instead of a page. The share Worker
// serves the view page (built by packages/desktop-rune/web/share/build.ts into the Worker's static
// assets under VIEW_SHARE_ASSET_PREFIX) with the payload written into it, and the page runs the view
// in PsychoScript's WebAssembly for anyone who opens the link, with no Stella account.

export const VIEW_SHARE_KIND = "view";

/** Where the view page's files are served on the share origin. */
export const VIEW_SHARE_ASSET_PREFIX = "/_view/";
/** The picture a public shared view's link preview shows (outside the immutable asset folder: it may change). */
export const VIEW_SHARE_OG_IMAGE_PATH = "/og-view.png";
/** The page template the Worker fills in for each shared view. */
export const VIEW_SHARE_PAGE_PATH = `${VIEW_SHARE_ASSET_PREFIX}page.html`;
/** Replaced in the template with the payload's `<script type="application/json">`. */
export const VIEW_SHARE_PAYLOAD_MARKER = "<!--stella-shared-view-->";
/** Replaced in the template with the view's title, escaped (every place it appears). */
export const VIEW_SHARE_TITLE_MARKER = "__STELLA_SHARED_VIEW_TITLE__";
/** Replaced in the template with the link preview's tags (`sharedViewMetaTags`); a capture leaves it empty. */
export const VIEW_SHARE_META_MARKER = "<!--stella-shared-view-meta-->";
export const VIEW_SHARE_PAYLOAD_ELEMENT_ID = "stella-shared-view";

export type SharedViewPayload = {
  v: 1;
  title: string;
  source: string;
  data?: unknown;
  /** The list it's kept in: an app (a tool to use) or a view (to read). Older payloads have none: a view. */
  kind?: "app" | "view";
  /** When this version was written. */
  createdAt: number;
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

/**
 * A line about the view for its link preview: the first sentence-like text written in its source
 * (a JSX text or a Markdown string) that isn't its title, or null. Only literal text counts, never
 * an expression, so nothing computed from a visitor's data ends up in a preview.
 */
export const sharedViewSummary = (source: string, title: string): string | null => {
  const seen = title.trim().toLowerCase();
  // Comments are notes to whoever edits the file, never shown: block comments, and line comments
  // that start their line (a `//` mid-line may be inside a string, such as a URL).
  const shown = source.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/^[ \t]*\/\/.*$/gmu, "");
  const candidates: Array<[number, string]> = [];
  // JSX text between tags, with no braces: `<Text>Six days of temples…</Text>`.
  for (const match of shown.matchAll(/>([^<>{}]{24,400})</gu)) candidates.push([match.index, match[1]!]);
  // A Markdown body as one string: `<Markdown>{"Six days of **temples**…"}</Markdown>`; a template
  // with `${…}` in it is computed, so it doesn't count.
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
    // A sentence: words with spaces between them, starting a line of its own, not code, a kicker
    // ("Research · December 2, 2026") or a shouted label.
    // Scripts written without spaces (Chinese, Japanese, Thai) count by length instead of words.
    const spaced = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]/u.test(text);
    if (text.length < 24 || (spaced ? text.split(" ").length < 4 : text.length < 16)) continue;
    // It starts a line of its own: not mid-sentence (lowercase) or after punctuation, bar an opening quote.
    const first = text.charAt(0);
    if (/\p{Ll}/u.test(first) || (/\p{P}/u.test(first) && !/["“‘'«„]/u.test(first))) continue;
    if (/[;=]|=>|\(\)| [·/|] /u.test(text) || text.toLowerCase() === seen) continue;
    const letters = text.replace(/[^\p{L}]/gu, "");
    if (letters.length < 10 || letters.replace(/[^\p{Lu}]/gu, "").length > letters.length / 2) continue;
    return clip(text, 180);
  }
  return null;
};

/** Set by the share Worker on the page's payload when only the owner may open it (never stored). */
export const isPrivateSharedViewPage = (raw: unknown): boolean => isRecord(raw) && raw.private === true;

/**
 * The tags a link preview (iMessage, X, Slack, WhatsApp) reads for a shared view at `pageUrl`.
 * `imageUrl` is its picture; the summary comes from the view's own text.
 */
export const sharedViewMetaTags = (
  payload: Pick<SharedViewPayload, "title" | "source" | "kind">,
  pageUrl: string,
  imageUrl: string | null,
): string => {
  const title = payload.title.trim() || "Stella View";
  const what = payload.kind === "app" ? "An app" : "A view";
  const description = sharedViewSummary(payload.source, title) ?? `${what} made with Stella. Open it in any browser, no sign-up needed.`;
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
