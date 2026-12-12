import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "@stella/contracts/locales";
import { siteVisitorDevice, siteVisitorOs } from "@stella/contracts/site-visitor";

// Events the page posts to /api/site-event. "view" is a landing: the first page of a tab's visit,
// reached from another site or typed (same meaning as a Cloudflare Web Analytics visit), so visits
// and installer clicks are counted by the same server, with the same bot rules.
const PAGE_EVENTS = new Set(["app-store", "play-store", "send-link", "copy-link", "clip-play", "view"]);
const INVITE_POSTED = new Set(["invite/open-app", "invite/install", "invite/accept", "invite/join"]);
const INVITE_KINDS = new Set(["friend", "group", "team"]);
const INVITE_CODE = /^(?:[a-z2-7]{12}|[a-z2-7]{16})$/;
const DOWNLOAD = /^\/download\/([a-z0-9-]{1,32})\/?$/;
const GUIDE = /^[a-z0-9-]{1,40}\/[a-z0-9-]{1,100}$/;
const VALID_DETAIL = /^[a-z0-9-]{0,40}$/;

const PUBLIC_EXACT_PATHS = new Set([
  "/",
  "/ai",
  "/apps",
  "/changelog",
  "/chat",
  "/copyright",
  "/delete-account",
  "/docs",
  "/docs/media",
  "/download",
  "/engines",
  "/how",
  "/how-it-works",
  "/learn-more",
  "/learn-more/whats-new",
  "/maps/embed",
  "/one-chat",
  "/pricing",
  "/privacy",
  "/terms",
  "/voice",
]);

const PUBLIC_SLUG_PATTERNS = [
  /^\/ai\/[a-z0-9-]{1,100}$/,
  /^\/apps\/[a-z0-9-]{1,100}$/,
  /^\/docs\/[a-z0-9-]{1,64}$/,
  /^\/how\/[a-z0-9-]{1,40}$/,
  /^\/how\/[a-z0-9-]{1,40}\/[a-z0-9-]{1,100}$/,
];

const REDACTED_PREFIXES = [
  "/i",
  "/join",
  "/add-friend",
  "/canvas",
  "/auth",
  "/chat-app/u",
  "/chat-app",
  "/billing",
  "/crew",
  "/sign-in",
  "/challenge",
  "/r",
];

const deviceOf = (request, ua) => siteVisitorDevice(ua, Boolean(request.cf?.verifiedBotCategory));

const osOf = siteVisitorOs;

const LOCALE_SEGMENTS = new Set(SUPPORTED_LOCALES.filter((locale) => locale !== DEFAULT_LOCALE).map((locale) => locale.toLowerCase()));

/** A translated page (/de/ai/x) keeps its locale prefix; the rest must be a public page. */
const sanitizePath = (rawPath) => {
  const path = rawPath.replace(/\/+$/, "").toLowerCase() || "/";
  const first = path.split("/")[1];
  if (first && LOCALE_SEGMENTS.has(first)) {
    const rest = sanitizeEnglishPath(path.slice(first.length + 1) || "/");
    return rest && !REDACTED_PREFIXES.includes(rest) ? `/${first}${rest === "/" ? "" : rest}` : "";
  }
  return sanitizeEnglishPath(path);
};

const sanitizeEnglishPath = (path) => {
  for (const prefix of REDACTED_PREFIXES) {
    if (path === prefix || path.startsWith(`${prefix}/`)) return prefix;
  }
  if (PUBLIC_EXACT_PATHS.has(path)) return path;
  for (const pattern of PUBLIC_SLUG_PATTERNS) {
    if (pattern.test(path)) return path;
  }
  return "";
};

const sitePath = (value, origin) => {
  if (!value || typeof value !== "string") return "";
  try {
    const url = new URL(value, origin);
    if (url.origin !== origin) return "";
    return sanitizePath(url.pathname);
  } catch {
    return "";
  }
};

const SHARE = /^[A-Za-z0-9_-]{16,64}$/;
const REF = /^[a-z0-9-]{1,40}$/;

// blob8/blob9: the shared View or App (stellashare.app share slug) a download was made for, and its link's ?ref=; canvas-share writes the same.
const write = (env, request, event, detail, page, guide, share = "", ref = "") => {
  try {
    const ua = request.headers.get("User-Agent") ?? "";
    env?.SITE_EVENTS?.writeDataPoint({
      indexes: [event],
      blobs: [event, detail, page, deviceOf(request, ua), guide, String(request.cf?.country ?? ""), osOf(ua), share, ref],
      doubles: [1],
    });
  } catch {
  }
};

// A download is either a redirect to the launcher (302) or, for a Windows download that carries something, the launcher's
// own bytes served as an attachment named Stella-<token>.exe (download/[platform]/route.ts). Each request is exactly one.
const isInstallerResponse = (response) =>
  response.status === 302 ||
  (response.status === 200 && /^\s*attachment\b/i.test(response.headers.get("Content-Disposition") ?? ""));

export const recordDownload = (request, env, response, parsedUrl) => {
  if (request.method !== "GET" || !isInstallerResponse(response)) return;
  const url = parsedUrl ?? new URL(request.url);
  const match = DOWNLOAD.exec(url.pathname);
  if (!match) return;
  const guide = url.searchParams.get("from")?.trim().toLowerCase() ?? "";
  const page = sitePath(request.headers.get("Referer"), url.origin);
  const share = url.searchParams.get("share")?.trim() ?? "";
  const ref = url.searchParams.get("ref")?.trim().toLowerCase() ?? "";
  write(env, request, "installer", match[1], page, GUIDE.test(guide) ? guide : "", SHARE.test(share) ? share : "", SHARE.test(share) && REF.test(ref) ? ref : "");
  if (INVITE_CODE.test(url.searchParams.get("invite")?.trim().toLowerCase() ?? "")) {
    write(env, request, "invite/download", inviteKind(url.searchParams.get("kind")), page, "");
  }
};

const inviteKind = (value) => (INVITE_KINDS.has(value) ? value : "");

/** The invite page counting itself as it renders: `invite/view` with its kind, or `invite/invalid`. */
export const recordInviteRender = (request, env, event, kind) => {
  if (event !== "invite/view" && event !== "invite/invalid") return;
  write(env, request, event, inviteKind(kind), "/i", "");
};

export const siteEventResponse = async (request, env, parsedUrl) => {
  const url = parsedUrl ?? new URL(request.url);
  if (request.method === "POST") {
    try {
      const body = JSON.parse((await request.text()).slice(0, 1000));
      const [event, detail = ""] = String(body?.event ?? "").split(":");
      const guide = String(body?.guide ?? "");
      if (INVITE_POSTED.has(event)) {
        write(env, request, event, inviteKind(detail), sitePath(body?.page, url.origin), "");
      } else if (PAGE_EVENTS.has(event)) {
        write(env, request, event, VALID_DETAIL.test(detail) ? detail : "", sitePath(body?.page, url.origin), GUIDE.test(guide) ? guide : "");
      }
    } catch {
    }
  }
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
};
