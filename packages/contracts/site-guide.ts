/**
 * Ask Stella on stella.sh: a signed-out visitor chats with Stella about
 * Stella. The agent loop runs in the visitor's browser (pi-durable, with
 * tools that search and read stella.sh's own pages); each model request goes
 * through the backend, which owns the system prompt, the tools the model is
 * offered and the limits, and sends it on to Stella's model gateway on Muse
 * Ember. Turned off with `STELLA_SITE_GUIDE=off` on cloud-builder.
 */

/** The chat-completions base a browser's model requests go to (OpenAI chat completions shape). */
export const SITE_GUIDE_BASE_PATH = "/api/site-guide/v1" as const;
export const SITE_GUIDE_COMPLETIONS_PATH = `${SITE_GUIDE_BASE_PATH}/chat/completions` as const;
/** POST when the chat opens: readies the docs and the model's prompt cache while the visitor types. */
export const SITE_GUIDE_WARM_PATH = `${SITE_GUIDE_BASE_PATH}/warm` as const;

/** The gateway agent type its requests run as. */
export const SITE_GUIDE_AGENT_TYPE = "site_guide" as const;

/** Stella's model id for Muse Ember, which the gateway serves with its usual host fallback. */
export const SITE_GUIDE_MODEL = "stella/meta/muse-ember" as const;

/** The id the browser gives one conversation (a random UUID it keeps with the chat). */
export const SITE_GUIDE_CONVERSATION_HEADER = "x-stella-site-conversation" as const;

/** The stella.sh path the chat was opened on (market research: which page raised the question). */
export const SITE_GUIDE_PAGE_HEADER = "x-stella-site-page" as const;

/** Gateway capability subjects of site-guide conversations; real owner ids never start with it. */
export const SITE_GUIDE_SUBJECT_PREFIX = "site:" as const;

export const isSiteGuideSubject = (subject: string): boolean => subject.startsWith(SITE_GUIDE_SUBJECT_PREFIX);

/** Tools the model is offered. The browser runs them; the backend only names them. */
export const SITE_GUIDE_TOOLS = {
  search: "search_site",
  read: "read_page",
} as const;

export const SITE_GUIDE_LIMITS = {
  /** Model requests one network (hashed IP) may make in a day. A conversation takes 1–3 per question. */
  requestsPerNetworkPerDay: 150,
  /** Model requests one network may make in ten minutes. */
  requestsPerNetworkPer10Min: 40,
  /** Model requests in one conversation: past it the visitor is pointed at the app. */
  requestsPerConversation: 40,
  /** Characters of one visitor message. */
  messageChars: 2_000,
  /** Characters of one tool result the browser sends back. */
  toolResultChars: 12_000,
  /** Characters of a whole request's messages. */
  requestChars: 80_000,
  /** Messages in one request. */
  messages: 60,
  /** Output tokens of one answer. */
  maxOutputTokens: 1_500,
  /** Provider cost of every conversation together in a day, in USD: past it the chat pauses until tomorrow. */
  dailySpendUsd: 25,
} as const;

/** Why a request was refused. Every refusal is JSON `{ error: { code, message } }`. */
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

/** What the visitor sees for each refusal. Short, in Stella's voice. */
export const SITE_GUIDE_REFUSAL_MESSAGES: Record<SiteGuideRefusalCode, string> = {
  off: "I'm not taking questions here right now. Download me and ask me there.",
  bad_request: "I couldn't read that message. Try sending it again.",
  rate_limited: "That's a lot of questions from one place. Give me a few minutes, or download me and keep going there.",
  conversation_limit: "We've covered a lot here. Download me and pick this up in the app, where I can actually do it.",
  paused: "I've answered a lot of questions here today. Download me and ask me there.",
  unavailable: "I couldn't answer just now. Try again in a moment.",
};
