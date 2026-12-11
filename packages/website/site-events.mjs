// Anonymous counts of what visitors do to get Stella: installer clicks (/download/<platform>) and the
// phone choices (app store links, sending the link to a computer). One Analytics Engine data point
// per event, no identifiers: the stella.sh page it happened on, the device class and the country.
//
// Dataset schema (SITE_EVENTS): index1 = event; blob1 = event, blob2 = detail (platform, store or
// action), blob3 = page path on stella.sh ("" when unknown), blob4 = device (desktop | phone |
// tablet | bot), blob5 = guide (`niche/slug` from ?from=, else ""), blob6 = country,
// blob7 = os (windows | mac | linux | android | ios | chromeos | other); double1 = 1.

const PHONE_EVENTS = new Set(["app-store", "play-store", "send-link", "copy-link", "clip-play"]);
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
  "/changelog",
  "/chat",
  "/copyright",
  "/delete-account",
  "/docs",
  "/docs/media",
  "/download",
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
  /^\/docs\/[a-z0-9-]{1,64}$/,
  /^\/how\/[a-z0-9-]{1,40}$/,
  /^\/how\/[a-z0-9-]{1,40}\/[a-z0-9-]{1,100}$/,
];

// Private, invite, and user-scoped routes collapse to their prefix so invite codes,
// usernames, canvas IDs, auth paths, and fork/tree IDs never reach Analytics Engine.
const REDACTED_PREFIXES = [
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

/** The identifier-free stella.sh page path from a same-origin URL (Referer, or beacon page). */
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

/** Records an installer click once the site has answered /download/<platform> with a redirect. */
export const recordDownload = (request, env, response, parsedUrl) => {
  if (request.method !== "GET" || response.status !== 302) return;
  const url = parsedUrl ?? new URL(request.url);
  const match = DOWNLOAD.exec(url.pathname);
  if (!match) return;
  const guide = url.searchParams.get("from")?.trim().toLowerCase() ?? "";
  write(env, request, "installer", match[1], sitePath(request.headers.get("Referer"), url.origin), GUIDE.test(guide) ? guide : "");
};

/** POST /api/site-event {event, page, guide}: a phone visitor's choice, sent with sendBeacon. */
export const siteEventResponse = async (request, env, parsedUrl) => {
  const url = parsedUrl ?? new URL(request.url);
  if (request.method === "POST") {
    try {
      const body = JSON.parse((await request.text()).slice(0, 1000));
      const [event, detail = ""] = String(body?.event ?? "").split(":");
      const guide = String(body?.guide ?? "");
      if (PHONE_EVENTS.has(event)) {
        write(env, request, event, VALID_DETAIL.test(detail) ? detail : "", sitePath(body?.page, url.origin), GUIDE.test(guide) ? guide : "");
      }
    } catch {
    }
  }
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
};
