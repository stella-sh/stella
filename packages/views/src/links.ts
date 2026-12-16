// Which links leave a view, the same on every platform: a text's `href` (and a `<Markdown>` link)
// opens web links, and Drive files as `stella://drive/<path>` in the owner's own Stella (its file
// preview, like a Drive link in chat); `stella.openUrl` opens web, mail, phone and message links.
// Nothing else (file:, javascript:, other stella:// actions, app or OS handler schemes) is handed to
// the browser or the system.

import { DRIVE_LINK_SCHEME, driveLinkPath } from "@stella/contracts/cloud-world-paths";

const HREF_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);
const OPEN_URL_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:", "mailto:", "tel:", "sms:"]);

const parse = (url: unknown, allowed: ReadonlySet<string>): URL | null => {
  try {
    const parsed = new URL(String(url ?? "").trim());
    return allowed.has(parsed.protocol) ? parsed : null;
  } catch {
    return null;
  }
};

/** A text `href` a view may open as a web page, or null. */
export const viewHrefUrl = (href: unknown): URL | null => parse(href, HREF_PROTOCOLS);

// Control characters and backslashes never name a Drive file; `driveLinkPath` already refuses
// empty, `.`, `..` and `.stella` segments (also when percent-encoded).
const UNSAFE_DRIVE_PATH = /[\u0000-\u001f\u007f\\]/u;

/** The Drive path a `stella://drive/<path>` href names, or null for anything else. */
export const viewDriveHrefPath = (href: unknown): string | null => {
  if (typeof href !== "string") return null;
  const trimmed = href.trim();
  if (trimmed.slice(0, DRIVE_LINK_SCHEME.length).toLowerCase() !== DRIVE_LINK_SCHEME) return null;
  const path = driveLinkPath(trimmed);
  return path && !UNSAFE_DRIVE_PATH.test(path) ? path : null;
};

/** The Drive file `stella.openDrive` names, as a `stella://drive/<path>` link or a plain path inside Drive, with the same checks as a link; or null. */
export const viewDriveTargetPath = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.slice(0, DRIVE_LINK_SCHEME.length).toLowerCase() === DRIVE_LINK_SCHEME) return viewDriveHrefPath(trimmed);
  if (!trimmed || /^[a-z][a-z0-9+.-]*:/iu.test(trimmed)) return null;
  return viewDriveHrefPath(DRIVE_LINK_SCHEME + trimmed.replace(/^\/+/u, "").split("/").map(encodeURIComponent).join("/"));
};

const PICTURE_FILE = /\.(?:png|jpe?g|gif|webp|avif|svg|bmp|ico|heic|heif)$/iu;

/**
 * The Drive picture an HTML view's `<img src="stella://drive/<path>">` names, or null. Only pictures: the page can read
 * back the link it is given, so a page never gets one for a document or any other file.
 */
export const viewDrivePicturePath = (src: unknown): string | null => {
  const path = viewDriveHrefPath(src);
  return path && PICTURE_FILE.test(path) ? path : null;
};

/** Only non-hidden audio files, never a page-supplied URL or a private Drive namespace. */
export const viewDriveAudioPath = (src: unknown): string | null => {
  const path = viewDriveHrefPath(src);
  return path && !path.split("/").some((part) => part.startsWith(".")) && /\.(?:mp3|m4a|wav|flac|aac|ogg|opus|oga|webm|aiff?)$/iu.test(path) ? path : null;
};

/** Only visible media files can become page-local Drive sources. */
export const viewDriveMediaPath = (src: unknown): string | null => {
  const path = viewDriveHrefPath(src);
  if (!path || path.split("/").some((part) => part.startsWith("."))) return null;
  return PICTURE_FILE.test(path) || /\.(?:mp4|m4v|mov|webm|ogv|mp3|m4a|wav|flac|aac|ogg|opus|oga|aiff?)$/iu.test(path) ? path : null;
};

export type ViewHrefTarget = { kind: "web"; url: URL } | { kind: "drive"; path: string };

/** Where a text `href` or `<Markdown>` link goes: a web page, a Drive file, or nowhere (null). */
export const viewHrefTarget = (href: unknown): ViewHrefTarget | null => {
  const url = viewHrefUrl(href);
  if (url) return { kind: "web", url };
  const path = viewDriveHrefPath(href);
  return path ? { kind: "drive", path } : null;
};

/** Why a literal `href` would be a dead link, or null when a view can open it. */
export const viewHrefProblem = (href: string): string | null => {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("{")) return null;
  if (viewHrefTarget(trimmed)) return null;
  if (trimmed.slice(0, DRIVE_LINK_SCHEME.length).toLowerCase() === DRIVE_LINK_SCHEME) {
    return `href "${trimmed.slice(0, 80)}" isn't a Drive file a view can open: give its path inside Drive, like stella://drive/Documents/report.pdf (no "..", "." or empty parts).`;
  }
  return `href "${trimmed.slice(0, 80)}" won't open: a view's links open only https:// pages and Drive files (stella://drive/<path>). Leave other text unlinked, or use stella.openUrl for mail, phone and message links.`;
};

/** A URL `stella.openUrl` (and the web host's link opening) may open, or null. */
export const viewOpenableUrl = (url: unknown): URL | null => parse(url, OPEN_URL_PROTOCOLS);

export const requireViewOpenableUrl = (url: unknown): URL => {
  const parsed = viewOpenableUrl(url);
  if (parsed) return parsed;
  let protocol = "that kind of link";
  try {
    protocol = new URL(String(url ?? "")).protocol;
  } catch {
    // Not a URL at all.
  }
  throw new Error(`openUrl opens web, mail and phone links, not ${protocol}`);
};

// A Markdown link `[label](target)` whose target has a scheme. Links with no scheme (relative
// paths, #fragments) aren't flagged, and autolinks aren't looked for (in a whole source file they
// can't be told from JSX).
const MARKDOWN_LINK = /\]\(\s*<?([a-z][a-z0-9+.-]*:[^\s)>]*)/giu;

/** Dead links among the Markdown links in `text` (same rule as `href`), with their offsets. */
export const markdownLinkProblems = (text: string): { at: number; message: string }[] => {
  const out: { at: number; message: string }[] = [];
  if (text.indexOf("](") < 0) return out;
  for (const match of text.matchAll(MARKDOWN_LINK)) {
    // `![alt](data:…)` pictures are fine; only links are pressed.
    if (/^data:/iu.test(match[1]!)) continue;
    const problem = viewHrefProblem(match[1]!);
    if (problem) out.push({ at: match.index!, message: problem.replace(/^href/u, "Markdown link") });
  }
  return out;
};

/** Markdown with its Drive links turned to plain text, for surfaces that can't open Drive files (a public share page). */
export const markdownWithoutDriveLinks = (text: string): string =>
  text.indexOf(":") < 0 ? text : text.replace(/\[([^\]\n]*)\]\(\s*<?stella:\/\/drive\/[^)\n]*\)/giu, "$1").replace(/<stella:\/\/drive\/[^\s>]*>/giu, "");