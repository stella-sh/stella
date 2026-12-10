import { SOCIAL_INVITE_CODE_PATTERN } from "./backend/social.js";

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

export const INSTALL_ASK_MAX = 300;

export const ASK_GUIDE_ID = "stella-sh/ask";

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

export const installAskFromUrl = (raw: string | null | undefined): string | null => {
  if (!raw) return null;
  try {
    const url = new URL(raw.trim());
    return STELLA_HOSTS.has(url.hostname) ? cleanAskText(url.searchParams.get("ask")) : null;
  } catch {
    return null;
  }
};

export const askLinkText = (raw: string, protocol = "stella"): string | null => {
  try {
    const url = new URL(raw.trim());
    if (url.protocol.toLowerCase() !== `${protocol.toLowerCase()}:` || url.hostname.toLowerCase() !== "ask") return null;
    return cleanAskText(url.searchParams.get("text"));
  } catch {
    return null;
  }
};

/** A Messages invite code as it travels (`invite=` on a download, stella.sh/i/<code>), or null. */
export const cleanInviteCode = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const code = value.trim().toLowerCase();
  return SOCIAL_INVITE_CODE_PATTERN.test(code) ? code : null;
};

/** The invite a download came from: `invite=<code>` on a stella.sh address, or the stella.sh/i/<code> page itself. */
export const installInviteFromUrl = (raw: string | null | undefined): string | null => {
  if (!raw) return null;
  try {
    const url = new URL(raw.trim());
    if (!STELLA_HOSTS.has(url.hostname)) return null;
    return cleanInviteCode(url.searchParams.get("invite")) ?? cleanInviteCode(/^\/i\/([^/]+)\/?$/.exec(url.pathname)?.[1]);
  } catch {
    return null;
  }
};

/**
 * A Windows download carrying an invite is named for it (`Stella-invite-<code>.exe`): Windows drops the download's Mark
 * of the Web (its HostUrl) when SmartScreen lets the file run, before the launcher can read it, but the name stays. A
 * browser's numbered repeat (`… (1).exe`, `…(1).exe`) still counts.
 */
const INVITE_DOWNLOAD_NAME = /^stella-invite-([a-z2-7]{16}|[a-z2-7]{12}) ?(?:\(\d{1,3}\))?\.exe$/i;

export const inviteDownloadFileName = (code: string): string => `Stella-invite-${code}.exe`;

export const installInviteFromFileName = (name: string): string | null => cleanInviteCode(INVITE_DOWNLOAD_NAME.exec(name.trim())?.[1]);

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

export type InstallGuide = {
  id: string;
  title: string;
  prompt: string;
  needsTopModel: boolean;
  recommended?: InstallSourcePlan;
  ask?: true;
  /** A catalog App this install was downloaded for (contracts/catalog-apps.ts), open beside the chat; `file` is its source here. */
  app?: { id: string; file: string };
  /** A shared View or App this install was downloaded for, taken in as the person's own copy at `file`. */
  shared?: { slug: string; file: string; kind: "app" | "view" };
};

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

const appOf = (value: unknown): InstallGuide["app"] | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" && /^[a-z0-9-]{1,100}$/.test(raw.id) ? raw.id : null;
  const file = cleanText(raw.file, 1024);
  return id && file ? { id, file } : null;
};

const sharedOf = (value: unknown): InstallGuide["shared"] | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const slug = typeof raw.slug === "string" && /^[a-z0-9-]{1,80}$/.test(raw.slug) ? raw.slug : null;
  const file = cleanText(raw.file, 1024);
  return slug && file ? { slug, file, kind: raw.kind === "app" ? "app" : "view" } : null;
};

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
    ...(appOf(raw.app) ? { app: appOf(raw.app)! } : {}),
    ...(sharedOf(raw.shared) ? { shared: sharedOf(raw.shared)! } : {}),
  };
};

export const installGuideUrl = (id: string, origin = "https://stella.sh"): string =>
  `${origin.replace(/\/+$/, "")}/how/${id}/start.json`;
