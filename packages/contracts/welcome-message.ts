// Stella's first message in a new chat. Stored as a mark (a journal card in
// the cloud, a marked assistant row on a computer-only chat), so every client
// draws the current wording with the Meet Stella guide under it, and the
// model reads the text below as Stella's opening turn.

import { parseInstallGuide, type InstallGuide, type InstallSourcePlan } from "./install-source.js";

export const WELCOME_CARD_TYPE = "welcome";
export const WELCOME_VERSION = 1;

// `guide`: the stella.sh guide this install was downloaded from. The welcome
// then names that task, says which AI it goes best on, and offers to start it
// (clients without guide support draw the plain welcome).
export type WelcomeCard = { type: typeof WELCOME_CARD_TYPE; version: number; guide?: InstallGuide };
export type WelcomeMark = { version: number; guide?: InstallGuide };

// The guide under the welcome: a built-in Stella View every Rune desktop, web
// and mobile client carries with it (./meet-stella-guide-view), with an HTML
// fallback for Electron (./meet-stella-guide).
export const MEET_STELLA_GUIDE_SLUG = "meet-stella";
export const MEET_STELLA_GUIDE_TITLE = "Meet Stella";
// Where a client that opens files by path (the phone) finds the guide.
export const MEET_STELLA_GUIDE_PATH = "stella-guide:meet-stella";
// The guide's built-in view file.
export const MEET_STELLA_GUIDE_VIEW_PATH = "stella-guide/meet-stella.view.tsx";

export const WELCOME_TEXT = [
  "Hey, I'm Stella. Unlike a normal chatbot, I can actually do things on your computer and the web for you while we talk.",
  "Tell me whatever you want off your plate, or open the guide below to see what I can do.",
].join("\n\n");

// The web chat (stella.sh/chat) runs in the cloud with no computer of the person's own behind it,
// so it opens without the "on your computer" promise. Picked where the welcome is drawn: one
// account's welcome card shows on the desktop, the web and the phone alike.
export const WELCOME_TEXT_WEB = [
  "Hey, I'm Stella. Unlike a normal chatbot, I can actually get things done for you while we talk, from research and plans to documents and small apps.",
  "Tell me whatever you want off your plate, or open the guide below to see what I can do.",
].join("\n\n");

/** Where the welcome is drawn: a computer of the person's own (desktop, phone), or the web chat. */
export type WelcomeSurface = "computer" | "web";

export const PLAN_NAMES: Record<InstallSourcePlan, string> = {
  claude: "Claude",
  chatgpt: "ChatGPT",
  gemini: "Gemini",
};

/** What Stella opens with: the guide's task when the install came from one, else the plain welcome. */
export const welcomeText = (mark?: WelcomeMark | null, surface: WelcomeSurface = "computer"): string => {
  const guide = mark?.guide;
  if (!guide) return surface === "web" ? WELCOME_TEXT_WEB : WELCOME_TEXT;
  if (guide.ask) {
    return "Hey, I'm Stella. Here's what you asked me on stella.sh. Tap it and I'll get started, or tell me more first.";
  }
  const opening = `Hey, I'm Stella. You came from the “${guide.title}” guide, and I can take care of that for you right here on your computer.`;
  if (!guide.needsTopModel) {
    return [opening, "Tap below to start, or tell me what you want in your own words."].join("\n\n");
  }
  const best = guide.recommended ? PLAN_NAMES[guide.recommended] : "a top AI like Claude, ChatGPT or Gemini";
  return [
    opening,
    `Jobs like this go best on ${best}. If you already pay for Claude, ChatGPT or Gemini (about $20 a month), connect it below and I'll run on it at no extra cost. Or start now on my built-in AI.`,
  ].join("\n\n");
};

const guideOf = (raw: Record<string, unknown>): { guide?: InstallGuide } => {
  const guide = parseInstallGuide(raw.guide);
  return guide ? { guide } : {};
};

export const welcomeCard = (guide?: InstallGuide | null): WelcomeCard => ({
  type: WELCOME_CARD_TYPE,
  version: WELCOME_VERSION,
  ...(guide ? { guide } : {}),
});

export const parseWelcomeCard = (value: unknown): WelcomeCard | null => {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.type !== WELCOME_CARD_TYPE) return null;
  const version = typeof raw.version === "number" && Number.isFinite(raw.version) ? raw.version : WELCOME_VERSION;
  return { type: WELCOME_CARD_TYPE, version, ...guideOf(raw) };
};

export const parseWelcomeMark = (value: unknown): WelcomeMark | null => {
  if (value === true) return { version: WELCOME_VERSION };
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const version = raw.version;
  return { version: typeof version === "number" && Number.isFinite(version) ? version : WELCOME_VERSION, ...guideOf(raw) };
};

export const welcomeMarkOf = (card: WelcomeCard): WelcomeMark => ({
  version: card.version,
  ...(card.guide ? { guide: card.guide } : {}),
});

// The model's copy: a plain assistant message carrying the mark, like a fired
// reminder, so it knows what it opened with when the user answers.
export const welcomeAssistantMessage = (createdAtMs: number, mark: WelcomeMark = { version: WELCOME_VERSION }) => ({
  role: "assistant" as const,
  content: [{ type: "text" as const, text: welcomeText(mark) }],
  api: "stella-welcome",
  provider: "stella",
  model: "welcome",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop" as const,
  timestamp: createdAtMs,
  welcome: mark,
});

export const isWelcomeAssistantMessage = (message: unknown): boolean =>
  Boolean(message && typeof message === "object" && "welcome" in message && parseWelcomeMark((message as { welcome?: unknown }).welcome));
