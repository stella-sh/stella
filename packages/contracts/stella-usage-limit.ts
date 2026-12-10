import { CONNECT_PLAN_FREE_ALLOWANCE_MESSAGE, CONNECT_PLAN_OFFER_ENABLED } from "./connect-plan-offer.js";
import { GATEWAY_BYOK_RELAY_PREFIX } from "./gateway/api.js";

export const STELLA_USAGE_LIMIT_CODE = "usage_limit" as const;

export type StellaUsageLimitReason = "free_allowance" | "plan_limit";

/**
 * Why a `free_allowance` refusal happened. "computer": another account used this computer's allowance (accounts from
 * before hosted models were retired). "own_ai": the account has no hosted models at all (Free and Stella Cloud since
 * Stella runs on the user's own AI), so the answer is to connect one, not to wait or buy a plan.
 */
export type StellaUsageLimitCause = "computer" | "own_ai";

export type StellaUsageLimit = {
  reason: StellaUsageLimitReason;
  message: string;
  retryAfterMs?: number;
  cause?: StellaUsageLimitCause;
};

export const isStellaUsageLimitCause = (value: unknown): value is StellaUsageLimitCause =>
  value === "computer" || value === "own_ai";

/**
 * What an account without hosted models is told when something asks for one. Says "free Stella allowance" so desktops
 * and phones from before the change read it as the free allowance having ended and offer to connect a plan, instead
 * of a plan limit that "resets". Newer ones tell it apart by `OWN_AI_NEEDED_WORDING` or the `own_ai` cause.
 */
export const STELLA_OWN_AI_NEEDED_MESSAGE =
  "Stella now runs on your own AI, and the free Stella allowance has ended. Connect your ChatGPT, Claude or Gemini plan, an API key or a local model to keep going.";

const OWN_AI_NEEDED_WORDING = "stella now runs on your own ai";

export const stellaOwnAiNeeded = (text: string | null | undefined): boolean =>
  (text ?? "").toLowerCase().includes(OWN_AI_NEEDED_WORDING);

export const STELLA_OWN_AI_NEEDED_TITLE = "Connect your AI";

export const STELLA_OWN_AI_NEEDED_DESCRIPTION =
  "Stella runs on your own AI: your ChatGPT, Claude or Gemini plan, an API key or a local model.";

/**
 * A Free account whose computer's free allowance another account already used.
 * Says "free Stella allowance" so desktops and phones from before it recognise
 * it as the free allowance (and offer plans); newer ones tell it apart by
 * `FREE_ALLOWANCE_COMPUTER_WORDING`.
 */
export const STELLA_FREE_ALLOWANCE_COMPUTER_MESSAGE =
  "Another account already used the free Stella allowance on your computer. Choose a Stella plan to keep going, or connect your ChatGPT, Claude or Gemini plan.";

const FREE_ALLOWANCE_COMPUTER_WORDING = "free stella allowance on your computer";

export const stellaUsageLimitMessage = (reason: StellaUsageLimitReason, cause?: StellaUsageLimitCause): string =>
  reason === "free_allowance" && cause === "own_ai"
    ? STELLA_OWN_AI_NEEDED_MESSAGE
    : reason === "free_allowance" && cause === "computer"
      ? STELLA_FREE_ALLOWANCE_COMPUTER_MESSAGE
      : STELLA_USAGE_LIMIT_MESSAGES[reason];

export const stellaFreeAllowanceOnOtherAccount = (text: string | null | undefined): boolean =>
  (text ?? "").toLowerCase().includes(FREE_ALLOWANCE_COMPUTER_WORDING);

export const STELLA_USAGE_LIMIT_TITLES: Record<StellaUsageLimitReason, string> = {
  free_allowance: "You've used your free usage",
  plan_limit: "You've reached your limit for now",
};

export const STELLA_USAGE_LIMIT_DESCRIPTIONS: Record<StellaUsageLimitReason, string> = {
  free_allowance: "Choose a Stella plan to keep going, or connect a ChatGPT, Claude or Gemini plan you already have.",
  plan_limit: "Stella pauses until your limit resets. Add extra credit or upgrade to keep going now.",
};

export const STELLA_USAGE_LIMIT_MESSAGES: Record<StellaUsageLimitReason, string> = {
  free_allowance: CONNECT_PLAN_OFFER_ENABLED
    ? CONNECT_PLAN_FREE_ALLOWANCE_MESSAGE
    : "You've used your free Stella allowance. Choose a plan or add credit to keep going.",
  // "plan's usage limit" is what clients from before 2026-12-01 recognise a plan limit by.
  plan_limit: "You've reached your plan's usage limit for now. Add extra credit or upgrade to keep going, or wait until it resets.",
};

export const isStellaUsageLimitReason = (value: unknown): value is StellaUsageLimitReason =>
  value === "free_allowance" || value === "plan_limit";

export const BILLING_UNAVAILABLE_CODE = "billing_unavailable" as const;
export const BILLING_UNAVAILABLE_MESSAGE =
  "Stella can't check your plan right now. We've been alerted and are fixing it; try again a little later.";

/**
 * Stella's own plan limits are told apart from every other limit only by these
 * marks, which only Stella's own hosted path adds: its model gateway's managed
 * relay (a `usage_limit` or `tier_paused` refusal), its session capability
 * exchange, and the cloud's plan refusal notice. A Claude, ChatGPT or Gemini
 * plan, an own API key or a local model never carries one, so no wording of
 * theirs ("usage limit reached", "quota", a 402 or 429) can ever be read as a
 * Stella plan limit and offer a Stella plan.
 */
export const STELLA_USAGE_LIMIT_MARKS: Record<StellaUsageLimitReason, string> = {
  free_allowance: "[stella/free-allowance]",
  plan_limit: "[stella/plan-limit]",
};

const STELLA_USAGE_LIMIT_MARK = /\s*\[stella\/(free-allowance|plan-limit)\]\s*/giu;

export const STELLA_GATEWAY_LIMIT_CODES: ReadonlySet<string> = new Set(["usage_limit", "tier_paused"]);

// Only ever applied to a refusal Stella's own gateway or backend sent (see
// `stellaUsageLimitReasonOfRefusal`), to tell its two limits apart.
const FREE_ALLOWANCE_WORDING = [
  "free stella allowance",
  "free stella usage",
  "used your free usage",
  "free allowance",
  "free_allowance",
  "lifetime allowance",
] as const;

export const stellaUsageLimitReasonOfRefusal = (message: string | null | undefined): StellaUsageLimitReason => {
  const normalized = (message ?? "").toLowerCase();
  return FREE_ALLOWANCE_WORDING.some((pattern) => normalized.includes(pattern)) ? "free_allowance" : "plan_limit";
};

export const stripStellaUsageLimitMark = (text: string): string =>
  text.replace(STELLA_USAGE_LIMIT_MARK, " ").replace(/\s+/g, " ").trim();

export const markStellaUsageLimit = (reason: StellaUsageLimitReason, message: string): string =>
  `${STELLA_USAGE_LIMIT_MARKS[reason]} ${stripStellaUsageLimitMark(message)}`.trim();

export const stellaUsageLimitOf = (text: string | null | undefined): StellaUsageLimitReason | null => {
  const normalized = (text ?? "").toLowerCase();
  if (!normalized) return null;
  if (normalized.includes(STELLA_USAGE_LIMIT_MARKS.free_allowance)) return "free_allowance";
  if (normalized.includes(STELLA_USAGE_LIMIT_MARKS.plan_limit)) return "plan_limit";
  return null;
};

export const stellaUsageLimitText = (text: string | null | undefined): string | null => {
  const reason = stellaUsageLimitOf(text);
  if (!reason) return null;
  if (reason === "free_allowance" && CONNECT_PLAN_OFFER_ENABLED) {
    return markStellaUsageLimit(
      reason,
      stellaOwnAiNeeded(text)
        ? STELLA_OWN_AI_NEEDED_MESSAGE
        : stellaFreeAllowanceOnOtherAccount(text)
          ? STELLA_FREE_ALLOWANCE_COMPUTER_MESSAGE
          : CONNECT_PLAN_FREE_ALLOWANCE_MESSAGE,
    );
  }
  const quoted = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text ?? "")?.[1];
  if (quoted) {
    const unquoted = quoted.replace(/\\(.)/g, "$1").trim();
    if (stellaUsageLimitOf(unquoted)) return markStellaUsageLimit(reason, unquoted);
  }
  const plain = stripStellaUsageLimitMark((text ?? "").replace(/^\s*\d{3}\s+/, ""));
  return markStellaUsageLimit(
    reason,
    plain && !/[{}]/.test(plain) && plain.length <= 240 ? plain : STELLA_USAGE_LIMIT_MESSAGES[reason],
  );
};

export const markStellaGatewayRefusal = async (response: Response, requestUrl: string): Promise<Response> => {
  if (response.ok || (response.status !== 402 && response.status !== 429 && response.status !== 403)) return response;
  try {
    if (new URL(requestUrl).pathname.startsWith(GATEWAY_BYOK_RELAY_PREFIX)) return response;
    const body = (await response.clone().json()) as { error?: { code?: unknown; message?: unknown } } | null;
    const error = body?.error;
    if (!error || typeof error.code !== "string" || !STELLA_GATEWAY_LIMIT_CODES.has(error.code)) return response;
    const message = typeof error.message === "string" ? error.message : "";
    const reason = error.code === "tier_paused" ? "plan_limit" : stellaUsageLimitReasonOfRefusal(message);
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    headers.set("content-type", "application/json; charset=utf-8");
    return new Response(
      JSON.stringify({ ...body, error: { ...error, message: markStellaUsageLimit(reason, message || STELLA_USAGE_LIMIT_MESSAGES[reason]) } }),
      { status: response.status, statusText: response.statusText, headers },
    );
  } catch {
    return response;
  }
};

export const stellaLimitNoticeOfTurn = (turn: {
  notice?: string | null;
  stellaLimit?: StellaUsageLimitReason;
}): string | null =>
  turn.stellaLimit
    ? stellaUsageLimitText(
        markStellaUsageLimit(turn.stellaLimit, turn.notice?.trim() || STELLA_USAGE_LIMIT_MESSAGES[turn.stellaLimit]),
      )
    : stellaUsageLimitText(turn.notice);

export const stellaRefusalText = (
  code: string | null | undefined,
  message: string | null | undefined,
): string | null => {
  if (code !== STELLA_USAGE_LIMIT_CODE) return message ?? null;
  const reason = stellaUsageLimitReasonOfRefusal(message);
  return markStellaUsageLimit(reason, message?.trim() || STELLA_USAGE_LIMIT_MESSAGES[reason]);
};
