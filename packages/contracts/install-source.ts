import { SOCIAL_INVITE_CODE_PATTERN } from "./backend/social.js";

// The stella.sh guide an install came from. The /how pages link Download to
// /download/<platform>?from=<niche>/<slug>, the site forwards `from` onto the
// launcher's download URL, and the browser records that URL on the file it
// saved (Windows Mark-of-the-Web, the macOS quarantine event, Linux
// `user.xdg.origin.url`). At first run the app reads it back from there, so
// nothing about the person travels: only which guide they were reading.

export const INSTALL_GUIDE_PATTERN = /^[a-z0-9-]{1,40}\/[a-z0-9-]{1,100}$/;

export const INSTALL_SOURCE_PLANS = ["claude", "chatgpt", "gemini"] as const;
export type InstallSourcePlan = (typeof INSTALL_SOURCE_PLANS)[number];

export const isInstallGuideId = (value: unknown): value is string =>
  typeof value === "string" && INSTALL_GUIDE_PATTERN.test(value);

const STELLA_HOSTS = new Set(["stella.sh", "www.stella.sh", "dl.stella.sh"]);

const guideFromPath = (pathname: string): string | null => {
  const match = /^\/how\/([a-z0-9-]{1,40})\/([a-z0-9-]{1,100})\/?$/.exec(pathname);
  return match ? `${match[1]}/${match[2]}` : null;
};

/**
 * The guide named by a URL the browser recorded on the download: the
 * download URL's `from` (on stella.sh or dl.stella.sh), or a referrer that is
 * itself a /how guide page. Anything else is no guide.
 */
export const installGuideFromUrl = (raw: string | null | undefined): string | null => {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (!STELLA_HOSTS.has(url.hostname)) return null;
  const from = url.searchParams.get("from")?.trim().toLowerCase();
  if (isInstallGuideId(from)) return from;
  return guideFromPath(url.pathname);
};

// A request the visitor asked Stella for in stella.sh's Ask Stella chat rides
// the same way, as the download URL's `ask`: the first run opens with it one
// tap away. Running installs get it as a `stella://ask?text=` link instead.

/** The most of a carried request kept; Ask Stella's requests are far shorter. */
export const INSTALL_ASK_MAX = 300;

/** The guide id an install from an Ask Stella request reports (anonymous counts). */
export const ASK_GUIDE_ID = "stella-sh/ask";

/** A carried request as the app keeps it: one line of plain text, or null. */
export const cleanAskText = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const text = value
    // Control characters, bidi controls and invisible format characters (zero-width spaces, word
    // joiners, tags) go, so what shows in the composer is what gets sent. The joiner and variation
    // selectors that hold emoji together stay.
    .replace(/\p{Cc}+/gu, " ")
    .replace(/[\p{Bidi_Control}\p{Default_Ignorable_Code_Point}](?<![\u200d\ufe00-\ufe0f])/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return text && text.length <= INSTALL_ASK_MAX ? text : null;
};

/** The Ask Stella request on a URL the browser recorded on the download, if any. */
export const installAskFromUrl = (raw: string | null | undefined): string | null => {
  if (!raw) return null;
  try {
    const url = new URL(raw.trim());
    return STELLA_HOSTS.has(url.hostname) ? cleanAskText(url.searchParams.get("ask")) : null;
  } catch {
    return null;
  }
};

/** The request in a `<protocol>://ask?text=…` link, if that's what the link is. */
export const askLinkText = (raw: string, protocol = "stella"): string | null => {
  try {
    const url = new URL(raw.trim());
    if (url.protocol.toLowerCase() !== `${protocol.toLowerCase()}:` || url.hostname.toLowerCase() !== "ask") return null;
    return cleanAskText(url.searchParams.get("text"));
  } catch {
    return null;
  }
};

/** What the welcome needs to know about the guide, from stella.sh's /how/<guide>/start.json. */
export type InstallGuide = {
  id: string;
  /** The guide's short task title, e.g. "Install GTA 6 mods". */
  title: string;
  /** What the person would ask Stella, in their words. */
  prompt: string;
  /** The guide's jobs go best on a top model. */
  needsTopModel: boolean;
  /** The plan the guide recommends, when it names one. */
  recommended?: InstallSourcePlan;
  /** Not a guide: `prompt` is what the visitor asked in stella.sh's Ask Stella chat. */
  ask?: true;
};

/** The welcome's "guide" for an install that carried an Ask Stella request. */
export const askInstallGuide = (text: string): InstallGuide => ({
  id: ASK_GUIDE_ID,
  title: "Ask Stella",
  prompt: text,
  needsTopModel: false,
  ask: true,
});

const TEXT_MAX = 600;

const cleanText = (value: unknown, max = TEXT_MAX): string | null =>
  typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;

export const parseInstallGuide = (value: unknown): InstallGuide | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id : null;
  const title = cleanText(raw.title, 160);
  const prompt = cleanText(raw.prompt);
  if (!isInstallGuideId(id) || !title || !prompt) return null;
  const recommended = (INSTALL_SOURCE_PLANS as readonly unknown[]).includes(raw.recommended)
    ? (raw.recommended as InstallSourcePlan)
    : undefined;
  return {
    id,
    title,
    prompt,
    needsTopModel: raw.needsTopModel === true,
    ...(recommended ? { recommended } : {}),
    ...(raw.ask === true ? { ask: true as const } : {}),
  };
};

export const installGuideUrl = (id: string, origin = "https://stella.sh"): string =>
  `${origin.replace(/\/+$/, "")}/how/${id}/start.json`;

/** A Messages invite code as it travels (`invite=` on a download, stella.sh/i/<code>), or null. */
export const cleanInviteCode = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const code = value.trim().toLowerCase();
  return SOCIAL_INVITE_CODE_PATTERN.test(code) ? code : null;
};

/** The invite steps stella.sh counts (`invite/<step>:<friend|group|team>`); the app sends the last three. */
export const INVITE_SITE_EVENTS = ["invite/view", "invite/open-app", "invite/download", "invite/invalid", "invite/install", "invite/accept", "invite/join"] as const;
export type InviteSiteEvent = (typeof INVITE_SITE_EVENTS)[number];

/** `stella://invite/<code>`: an invite opened in an installed Stella. */
export const inviteLinkCode = (raw: string, protocol = "stella"): string | null => {
  try {
    const url = new URL(raw.trim());
    if (url.protocol.toLowerCase() !== `${protocol.toLowerCase()}:` || url.hostname.toLowerCase() !== "invite") return null;
    return cleanInviteCode(url.pathname.replace(/^\/+|\/+$/g, "")) ?? cleanInviteCode(url.searchParams.get("code"));
  } catch {
    return null;
  }
};
