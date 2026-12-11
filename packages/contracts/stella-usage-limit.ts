import { CONNECT_PLAN_FREE_ALLOWANCE_MESSAGE, CONNECT_PLAN_OFFER_ENABLED } from "./connect-plan-offer.js";
import { GATEWAY_BYOK_RELAY_PREFIX } from "./gateway/api.js";

export const STELLA_USAGE_LIMIT_CODE = "usage_limit" as const;

export type StellaUsageLimitReason = "free_allowance" | "plan_limit";

export type StellaUsageLimit = {
  reason: StellaUsageLimitReason;
  message: string;
  retryAfterMs?: number;
};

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

/** The gateway's own refusal codes that mean a Stella plan limit (never an upstream provider's). */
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

/** Which Stella limit a refusal from Stella's own gateway or backend (already known to be one by its code) is. */
export const stellaUsageLimitReasonOfRefusal = (message: string | null | undefined): StellaUsageLimitReason => {
  const normalized = (message ?? "").toLowerCase();
  return FREE_ALLOWANCE_WORDING.some((pattern) => normalized.includes(pattern)) ? "free_allowance" : "plan_limit";
};

export const stripStellaUsageLimitMark = (text: string): string =>
  text.replace(STELLA_USAGE_LIMIT_MARK, " ").replace(/\s+/g, " ").trim();

/** `message` marked as Stella's own plan limit; only Stella's own hosted path calls this. */
export const markStellaUsageLimit = (reason: StellaUsageLimitReason, message: string): string =>
  `${STELLA_USAGE_LIMIT_MARKS[reason]} ${stripStellaUsageLimitMark(message)}`.trim();

/** Stella's own plan limit, read only from its mark: any other text, however it is worded, is not one. */
export const stellaUsageLimitOf = (text: string | null | undefined): StellaUsageLimitReason | null => {
  const normalized = (text ?? "").toLowerCase();
  if (!normalized) return null;
  if (normalized.includes(STELLA_USAGE_LIMIT_MARKS.free_allowance)) return "free_allowance";
  if (normalized.includes(STELLA_USAGE_LIMIT_MARKS.plan_limit)) return "plan_limit";
  return null;
};

/**
 * A turn's notice for a Stella plan limit, still marked so every client that
 * reads it from the journal knows it for one (`stripStellaUsageLimitMark`
 * before showing it as text); null for anything else.
 */
export const stellaUsageLimitText = (text: string | null | undefined): string | null => {
  const reason = stellaUsageLimitOf(text);
  if (!reason) return null;
  if (reason === "free_allowance" && CONNECT_PLAN_OFFER_ENABLED) {
    return markStellaUsageLimit(reason, CONNECT_PLAN_FREE_ALLOWANCE_MESSAGE);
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

/**
 * Marks a refusal from Stella's own managed relay as a Stella plan limit, by
 * its gateway code alone. Own-key (BYOK) relay responses are left as they are:
 * they carry the provider's own refusal.
 */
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

/**
 * A journal turn's Stella plan-limit notice (marked), from its `stellaLimit`
 * field (the cloud's plan refusal) or its notice's own mark (a desktop turn
 * through Stella's managed relay); null for every other turn.
 */
export const stellaLimitNoticeOfTurn = (turn: {
  notice?: string | null;
  stellaLimit?: StellaUsageLimitReason;
}): string | null =>
  turn.stellaLimit
    ? stellaUsageLimitText(
        markStellaUsageLimit(turn.stellaLimit, turn.notice?.trim() || STELLA_USAGE_LIMIT_MESSAGES[turn.stellaLimit]),
      )
    : stellaUsageLimitText(turn.notice);

/**
 * A refusal from Stella's own backend (a dispatch or request refused with
 * Stella's `usage_limit` code), marked as the Stella plan limit it is; any other
 * code or message is returned as it is.
 */
export const stellaRefusalText = (
  code: string | null | undefined,
  message: string | null | undefined,
): string | null => {
  if (code !== STELLA_USAGE_LIMIT_CODE) return message ?? null;
  const reason = stellaUsageLimitReasonOfRefusal(message);
  return markStellaUsageLimit(reason, message?.trim() || STELLA_USAGE_LIMIT_MESSAGES[reason]);
};
