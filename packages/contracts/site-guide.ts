export const SITE_GUIDE_BASE_PATH = "/api/site-guide/v1" as const;
export const SITE_GUIDE_COMPLETIONS_PATH = `${SITE_GUIDE_BASE_PATH}/chat/completions` as const;
export const SITE_GUIDE_WARM_PATH = `${SITE_GUIDE_BASE_PATH}/warm` as const;

export const SITE_GUIDE_AGENT_TYPE = "site_guide" as const;

export const SITE_GUIDE_MODEL = "stella/meta/muse-ember-1.1" as const;

export const SITE_GUIDE_CONVERSATION_HEADER = "x-stella-site-conversation" as const;

export const SITE_GUIDE_PAGE_HEADER = "x-stella-site-page" as const;

export const SITE_GUIDE_SUBJECT_PREFIX = "site:" as const;

export const isSiteGuideSubject = (subject: string): boolean => subject.startsWith(SITE_GUIDE_SUBJECT_PREFIX);

export const SITE_GUIDE_TOOLS = {
  search: "search_site",
  read: "read_page",
} as const;

export const SITE_GUIDE_LIMITS = {
  requestsPerNetworkPerDay: 150,
  requestsPerNetworkPer10Min: 40,
  requestsPerConversation: 40,
  messageChars: 2_000,
  toolResultChars: 12_000,
  requestChars: 80_000,
  messages: 60,
  maxOutputTokens: 1_500,
  dailySpendUsd: 25,
} as const;

export type SiteGuideRefusalCode =
  | "off"
  | "bad_request"
  | "rate_limited"
  | "conversation_limit"
  | "paused"
  | "unavailable";

export type SiteGuideRefusalBody = {
  error: { code: SiteGuideRefusalCode; message: string };
};

export const SITE_GUIDE_REFUSAL_MESSAGES: Record<SiteGuideRefusalCode, string> = {
  off: "I'm not taking questions here right now. Download Stella and ask it there.",
  bad_request: "I couldn't read that message. Try sending it again.",
  rate_limited: "That's a lot of questions from one place. Give it a few minutes, or download Stella and keep going there.",
  conversation_limit: "We've covered a lot here. Download Stella and pick this up in the app, where it can actually do the work.",
  paused: "I've answered a lot of questions here today. Download Stella and ask it there.",
  unavailable: "I couldn't answer just now. Try again in a moment.",
};
