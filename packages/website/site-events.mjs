const PHONE_EVENTS = new Set(["app-store", "play-store", "send-link", "copy-link", "clip-play"]);
const INVITE_POSTED = new Set(["invite/open-app", "invite/install", "invite/accept", "invite/join"]);
const INVITE_KINDS = new Set(["friend", "group", "team"]);
const INVITE_CODE = /^(?:[a-z2-7]{12}|[a-z2-7]{16})$/;
const DOWNLOAD = /^\/download\/([a-z0-9-]{1,32})\/?$/;
const GUIDE = /^[a-z0-9-]{1,40}\/[a-z0-9-]{1,100}$/;
const BOT = /bot|crawl|spider|slurp|curl|wget|python|go-http|headless|axios|okhttp|powershell|winhttp|libwww|java\/|node-fetch|undici|preview/i;
const TABLET = /iPad|Tablet/i;
const ANDROID = /Android/i;
const MOBILE = /Mobile/i;
const PHONE = /iPhone|iPod|Android|Mobile/i;
const IOS = /iPhone|iPad|iPod/i;
const CHROMEOS = /CrOS/i;
const WINDOWS = /Windows/i;
const MAC = /Mac OS X|Macintosh/i;
const LINUX = /Linux|X11/i;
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

const deviceOf = (request, ua) => {
  if (!ua || BOT.test(ua) || request.cf?.verifiedBotCategory) return "bot";
  if (TABLET.test(ua) || (ANDROID.test(ua) && !MOBILE.test(ua))) return "tablet";
  if (PHONE.test(ua)) return "phone";
  return "desktop";
};

const osOf = (ua) => {
  if (ANDROID.test(ua)) return "android";
  if (IOS.test(ua)) return "ios";
  if (CHROMEOS.test(ua)) return "chromeos";
  if (WINDOWS.test(ua)) return "windows";
  if (MAC.test(ua)) return "mac";
  if (LINUX.test(ua)) return "linux";
  return "other";
};

const sanitizePath = (rawPath) => {
  const path = rawPath.replace(/\/+$/, "").toLowerCase() || "/";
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

const write = (env, request, event, detail, page, guide) => {
  try {
    const ua = request.headers.get("User-Agent") ?? "";
    env?.SITE_EVENTS?.writeDataPoint({
      indexes: [event],
      blobs: [event, detail, page, deviceOf(request, ua), guide, String(request.cf?.country ?? ""), osOf(ua)],
      doubles: [1],
    });
  } catch {
  }
};

export const recordDownload = (request, env, response, parsedUrl) => {
  if (request.method !== "GET" || response.status !== 302) return;
  const url = parsedUrl ?? new URL(request.url);
  const match = DOWNLOAD.exec(url.pathname);
  if (!match) return;
  const guide = url.searchParams.get("from")?.trim().toLowerCase() ?? "";
  const page = sitePath(request.headers.get("Referer"), url.origin);
  write(env, request, "installer", match[1], page, GUIDE.test(guide) ? guide : "");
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
      } else if (PHONE_EVENTS.has(event)) {
        write(env, request, event, VALID_DETAIL.test(detail) ? detail : "", sitePath(body?.page, url.origin), GUIDE.test(guide) ? guide : "");
      }
    } catch {
    }
  }
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
};
