/**
 * What a running reply waits on that only the person can give. The computer running the turn sets
 * it on the turn's live state, and every device showing that chat (over the cloud's conversation
 * socket or a computer's device link) names it instead of a generic working status.
 */
export type TurnHold =
  | { reason: "sign-in"; provider: string; computer?: string; cause?: "keychain" }
  | { reason: "usage-limit"; until?: number; monthly?: true; computer?: string };

const PROVIDER = /^[a-z][a-z0-9-]{0,31}$/;
const COMPUTER_MAX_CHARS = 80;

const computerOf = (value: unknown): { computer?: string } => {
  const name = typeof value === "string" ? value.trim().slice(0, COMPUTER_MAX_CHARS) : "";
  return name ? { computer: name } : {};
};

export const parseTurnHold = (value: unknown): TurnHold | null => {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.reason === "sign-in") {
    if (typeof raw.provider !== "string" || !PROVIDER.test(raw.provider)) return null;
    return {
      reason: "sign-in",
      provider: raw.provider,
      ...computerOf(raw.computer),
      ...(raw.cause === "keychain" ? { cause: "keychain" as const } : {}),
    };
  }
  if (raw.reason === "usage-limit") {
    return {
      reason: "usage-limit",
      ...(typeof raw.until === "number" && Number.isFinite(raw.until) && raw.until > 0 ? { until: raw.until } : {}),
      ...(raw.monthly === true ? { monthly: true as const } : {}),
      ...computerOf(raw.computer),
    };
  }
  return null;
};

export const sameTurnHold = (a: TurnHold | null | undefined, b: TurnHold | null | undefined): boolean => {
  if (!a || !b) return !a && !b;
  if (a.reason === "sign-in" && b.reason === "sign-in") {
    return a.provider === b.provider && a.computer === b.computer && a.cause === b.cause;
  }
  if (a.reason === "usage-limit" && b.reason === "usage-limit") {
    return a.until === b.until && a.monthly === b.monthly && a.computer === b.computer;
  }
  return false;
};

const PROVIDER_NAMES: Record<string, string> = { claude: "Claude", chatgpt: "ChatGPT", antigravity: "Gemini" };

export type TurnHoldCopy =
  | { key: "signIn"; values: { provider: string; computer: string } }
  | { key: "signInNoComputer"; values: { provider: string } }
  | { key: "keychain"; values: { provider: string; computer: string } }
  | { key: "usageLimitMonthly"; values: Record<string, never> }
  | { key: "usageLimitUntil"; values: { time: string } }
  | { key: "usageLimit"; values: Record<string, never> };

/** Which of each client's `chat.turnHold.*` strings names this hold, and its values. */
export const turnHoldCopy = (hold: TurnHold, formatTime: (at: number) => string, now = Date.now()): TurnHoldCopy => {
  if (hold.reason === "sign-in") {
    const provider = PROVIDER_NAMES[hold.provider] ?? hold.provider;
    if (!hold.computer) return { key: "signInNoComputer", values: { provider } };
    return { key: hold.cause === "keychain" ? "keychain" : "signIn", values: { provider, computer: hold.computer } };
  }
  if (hold.monthly) return { key: "usageLimitMonthly", values: {} };
  if (hold.until !== undefined && hold.until > now) return { key: "usageLimitUntil", values: { time: formatTime(hold.until) } };
  return { key: "usageLimit", values: {} };
};
