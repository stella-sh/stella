export const CLOUD_NATIVE_STATE_ANCHOR = "/home/stella-native-state";

export const CLOUD_NATIVE_STATE_ROOT_PATTERN =
  /^\/home\/stella-native-state\/anthropic-[0-9a-f]{64}$/u;

export const cloudNativeStateRoot = (threadHash: string): string => {
  if (!/^[0-9a-f]{64}$/u.test(threadHash)) {
    throw new Error("Native state thread hash is invalid.");
  }
  return `${CLOUD_NATIVE_STATE_ANCHOR}/anthropic-${threadHash}`;
};

export const CLOUD_ADOPTED_SESSION_DIR = ".adopted-session";

/** Everything staged for an owner, or for one of their conversations. */
export const claudeHydratedPrefix = (ownerId: string, conversationId?: string): string =>
  `claude-code-hydrated/v1/${encodeURIComponent(ownerId)}/${conversationId === undefined ? "" : `${encodeURIComponent(conversationId)}/`}`;

export const claudeHydratedSessionKey = (ownerId: string, conversationId: string, sessionId: string): string =>
  `${claudeHydratedPrefix(ownerId, conversationId)}${sessionId}.jsonl`;

export const CLOUD_CLAUDE_ACCOUNTS_ROOT = "/home/stella-host-state/claude-accounts";

export const CLOUD_CLAUDE_LOGINS_ROOT = "/home/stella-host-state/claude-logins";

export type CloudModelSwitch = {
  limited: "fable" | "opus";
  switchTo: "opus" | "sonnet";
  until: number;
  forDefault?: true;
};

export const parseCloudModelSwitch = (value: unknown): CloudModelSwitch | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const { limited, switchTo, until, forDefault } = value as Record<string, unknown>;
  if ((limited !== "fable" && limited !== "opus") || (switchTo !== "opus" && switchTo !== "sonnet") || limited === switchTo ||
    typeof until !== "number" || !Number.isSafeInteger(until) || until <= 0) return undefined;
  return { limited, switchTo, until, ...(forDefault === true ? { forDefault: true } : {}) };
};

export type CloudClaudeAccountRef = { switches?: CloudModelSwitch[]; key: string; email: string; plan?: string; seatTier?: string; profileAt?: number };

export const isCloudClaudeAccountKey = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);

export const CLOUD_CLAUDE_LOGIN_BACKUP_PREFIX = "claude-code-logins/v1";
