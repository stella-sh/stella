/** For log lines only: what a page shows reaches the agent as it is. */
export const redactForLog = (value: string): string =>
  value
    .replace(
      /[A-Z0-9._%+-]+(@[A-Z0-9.-]+\.[A-Z]{2,})?/giu,
      (run, domain) => (domain ? "[redacted-email]" : run),
    )
    .replace(
      /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]{10,})?\b/gu,
      "[redacted-token]",
    )
    .replace(
      /\b(?:bearer|authorization)\s+[A-Za-z0-9._~+/-]{12,}\b/giu,
      "[redacted-token]",
    )
    .replace(
      /\b(password|passwd|secret|api[_ -]?key)\s*[:=]\s*\S+/giu,
      "$1: [redacted]",
    )
    .replace(/\b(?:\+?1[ .-]?)?(?:\d{3}[ .-]?){2}\d{4}\b/gu, "[redacted-phone]")
    .slice(0, 12_000);

export const UNRENDERED_OBSERVATION_SELECTOR = "script,style,template,noscript";
