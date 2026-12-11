/**
 * The marks Stella's own engines put in front of a failure's text,
 * "[<engine>/<reason>] …". Only these exact pairs are trusted: a provider's
 * or a tool's own text can start with something that looks like one, and it
 * must never be read as Stella's mark or copied into an anonymous count.
 */
export const ENGINE_FAILURE_MARKS = {
  "claude-code": [
    "login-required",
    "usage-limit",
    "keychain-unreachable",
    "not-installed",
    "cli-unusable",
    "safeguard-block",
    "session-lost",
    "spawn-failed",
    "process-ended",
    "result-error",
    "empty-result",
    "compaction-loop",
    "idle-timeout",
    "failed",
  ],
  antigravity: ["login-required", "usage-limit", "safeguard-block", "failed"],
  "local-model": ["unreachable", "missing"],
  stella: ["free-allowance", "plan-limit"],
} as const satisfies Record<string, readonly string[]>;

const MARK = /^\s*\[([a-z-]+)\/([a-z-]+)\]/;

/** Stella's own mark at the start of `text`, or null when it has none (or only a look-alike). */
export const engineFailureMarkOf = (text: string): { engine: string; reason: string } | null => {
  const match = MARK.exec(text.toLowerCase());
  if (!match) return null;
  // Own keys only: an engine name like "constructor" must not reach the object's prototype.
  const reasons = Object.hasOwn(ENGINE_FAILURE_MARKS, match[1]!)
    ? (ENGINE_FAILURE_MARKS as Record<string, readonly string[]>)[match[1]!]
    : undefined;
  return Array.isArray(reasons) && reasons.includes(match[2]!) ? { engine: match[1]!, reason: match[2]! } : null;
};
