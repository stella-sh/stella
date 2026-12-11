/**
 * Answers to account-wide one-time prompts (opt-ins, announcements, heads-ups about the account): kept on the account, so
 * answering on one device closes the prompt on every other device and keeps it from coming back there.
 *
 * They live in the account's view storage under a reserved id. Every Stella server has view storage, its reads are live
 * across devices, and an account reset purges it, so the record needs no backend change of its own.
 *
 * Prompts about one computer stay on that computer: OS permissions, letting other devices run tasks on this computer,
 * this computer's browser and Claude Code sign-ins, and the What's New of an update that arrived here.
 */
export const ACCOUNT_PROMPTS_VIEW_ID = "stella:account/prompts";

export const ACCOUNT_PROMPT_IDS = [
  /** "Turn on Always-On Stella": "on" or "off". */
  "always-on-opt-in",
  /** "Your Claude sign-in syncs to your account": "seen". */
  "claude-sync-notice",
  /** The "Connect your plan" pill over the composer: "dismissed". */
  "connect-plan-pill",
  /** The near-allowance heads-up in the bell: "shown". */
  "connect-plan-near",
  /** The cloud Claude login heads-up: the dismissed notice's key, so a new login ending asks again. */
  "claude-cloud-login-heads-up",
  /** The one-time "use your plans together" tip once two or more AI subscriptions are connected: "seen". */
  "multi-plan-tip",
  /** The one-time "Change Stella in any way" tip after someone first tries a look: "seen". */
  "self-mod-tip",
] as const;

export type AccountPromptId = (typeof ACCOUNT_PROMPT_IDS)[number];

export type AccountPromptRecord = { answer: string; at: number };

export const ACCOUNT_PROMPT_ANSWER_MAX = 300;

export const accountPromptRecordOf = (value: unknown): AccountPromptRecord | null => {
  const record = value as Partial<AccountPromptRecord> | null;
  if (!record || typeof record !== "object") return null;
  const { answer, at } = record;
  return typeof answer === "string" && answer.length > 0 && answer.length <= ACCOUNT_PROMPT_ANSWER_MAX && typeof at === "number" && Number.isFinite(at)
    ? { answer, at }
    : null;
};
