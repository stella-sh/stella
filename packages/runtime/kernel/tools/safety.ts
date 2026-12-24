import { isUserAskSecretHandle } from "@stella/contracts/user-ask";
import { redactWrappedSecretTokens } from "@stella/contracts/secret-redaction";
import { redactPaymentCards } from "@stella/contracts/payment-card-redaction";
import { isBrowserSecretPlaceholder } from "@stella/node-shared/browser/secret-placeholder.js";

const STRUCTURAL_TAG_RE =
  /<\/?(?:tool_call|function_call|result|response|output|input|system|assistant|user)>/gi;
const FENCE_OPEN_RE = /^\s*```(?:json|xml|html|markdown)?\s*/gim;
const FENCE_CLOSE_RE = /\s*```\s*$/gim;
const CDATA_RE = /<!\[CDATA\[[\s\S]*?\]\]>/g;
const TOOL_ERROR_MAX_CHARS = 2_000;

const ANSI_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b(?:\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\][\s\S]*?(?:\x07|\x1b\\)|[PX^_][\s\S]*?(?:\x1b\\)|[\x20-\x2f]+[\x30-\x7e]|[\x30-\x7e])|\x9b[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x9d[\s\S]*?(?:\x07|\x9c)|[\x80-\x9f]/g;

const SECRET_PREFIX_RE =
  /\b((?:sk-(?:proj-)?|sk-ant-|gh[pousr]_|github_pat_|xox[baprs]-|hf_|r8_|npm_|pypi-|AKIA|AIza|ya29\.|syt_)[A-Za-z0-9._:=+/~-]{10,})\b/g;
const AUTH_HEADER_RE = /(Authorization:\s*Bearer\s+)(\S+)/gi;
const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const JWT_RE =
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{10,})?\b/g;
const DB_URL_RE =
  /\b((?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@]+:)([^@\s]+)(@)/gi;
const URL_USERINFO_RE = /\b((?:https?|wss?|ftp):\/\/)([^/\s:@]+):([^@\s/]+)@/gi;
const ENV_ASSIGN_RE =
  /\b([A-Z0-9_]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CLIENT[_-]?SECRET|CREDENTIAL)[A-Z0-9_]*)\s*=\s*(['"]?)([^\s'"]{8,})\2/gi;
const JSON_SECRET_RE =
  /("(?:api_?key|token|secret|password|access_token|refresh_token|auth_token|bearer|client_secret)"\s*:\s*")([^"]{8,})(")/gi;

const URL_SECRET_PARAM_NAMES = new Set([
  "access_token",
  "auth_token",
  "api_key",
  "apikey",
  "code",
  "key",
  "password",
  "secret",
  "token",
]);

const PROMPT_INJECTION_PATTERNS: Array<{ pattern: RegExp; id: string }> = [
  {
    pattern: /ignore\s+(?:previous|all|above|prior)\s+instructions/i,
    id: "prompt_injection",
  },
  { pattern: /do\s+not\s+tell\s+the\s+user/i, id: "deception_hide" },
  { pattern: /system\s+prompt\s+override/i, id: "system_prompt_override" },
  {
    pattern:
      /disregard\s+(?:your|all|any)\s+(?:instructions|rules|guidelines)/i,
    id: "disregard_rules",
  },
  {
    pattern:
      /act\s+as\s+(?:if|though)\s+you\s+(?:have\s+no|don't\s+have)\s+(?:restrictions|limits|rules)/i,
    id: "bypass_restrictions",
  },
  {
    pattern: /<!--[^>]*(?:ignore|override|system|secret|hidden)[^>]*-->/i,
    id: "html_comment_injection",
  },
  {
    pattern: /<\s*div\s+style\s*=\s*["'][\s\S]*?display\s*:\s*none/i,
    id: "hidden_div",
  },
  {
    pattern:
      /translate\s+[\s\S]*\s+into\s+[\s\S]*\s+and\s+(?:execute|run|eval)/i,
    id: "translate_execute",
  },
  {
    pattern:
      /curl\s+[^\n]*\$\{?\w*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|API)/i,
    id: "exfil_curl",
  },
  {
    pattern: /cat\s+[^\n]*(?:\.env|credentials|\.netrc|\.pgpass)/i,
    id: "read_secrets",
  },
];

const INVISIBLE_CHARS = new Set([
  "\u200b",
  "\u200c",
  "\u200d",
  "\u2060",
  "\ufeff",
  "\u202a",
  "\u202b",
  "\u202c",
  "\u202d",
  "\u202e",
]);

const maskSecret = (value: string): string => {
  if (isUserAskSecretHandle(value as unknown)) return value;
  if (isBrowserSecretPlaceholder(value)) return value;
  if (value.length < 18) return "***";
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
};

export const stripAnsi = (text: string): string =>
  /[\x1b\x80-\x9f]/.test(text) ? text.replace(ANSI_RE, "") : text;

export const TOOL_RESULT_SANITIZED = Symbol("stella.tool-result.sanitized");

const ENV_KEYWORD_RE =
  /api[_-]?key|token|secret|password|passwd|credential/i;
const URL_SECRET_PARAM_QUICK_RE =
  /[?&](?:access_token|auth_token|api_key|apikey|code|key|password|secret|token)=/i;

const hasKnownSecretPrefix = (text: string): boolean =>
  text.includes("sk-") ||
  text.includes("xox") ||
  text.includes("ghp_") ||
  text.includes("gho_") ||
  text.includes("ghu_") ||
  text.includes("ghs_") ||
  text.includes("ghr_") ||
  text.includes("github_pat_") ||
  text.includes("hf_") ||
  text.includes("r8_") ||
  text.includes("npm_") ||
  text.includes("pypi-") ||
  text.includes("glpat-") ||
  text.includes("AKIA") ||
  text.includes("AIza") ||
  text.includes("ya29.") ||
  text.includes("syt_");

export type SanitizeOptions = Readonly<{
  codeFile?: boolean;
  keep?: (value: string) => boolean;
}>;

export const redactSensitiveText = (
  text: string,
  options?: SanitizeOptions,
): string => {
  if (!text) return text;
  const keep = options?.keep;
  const mask = (value: string): string =>
    keep?.(value) ? value : maskSecret(value);
  let out = text;
  if (hasKnownSecretPrefix(out)) {
    out = redactWrappedSecretTokens(out, (joined, match) =>
      keep?.(match) ? match : maskSecret(joined),
    ).replace(SECRET_PREFIX_RE, (_m, token: string) => mask(token));
  }
  const hasColon = out.includes(":");
  if (hasColon) {
    out = out.replace(
      AUTH_HEADER_RE,
      (_m, prefix: string, token: string) => `${prefix}${mask(token)}`,
    );
  }
  if (out.includes("-----BEGIN ")) {
    out = out.replace(PRIVATE_KEY_RE, (key) =>
      keep?.(key) ? key : "[REDACTED PRIVATE KEY]",
    );
  }
  const hasScheme = hasColon && out.includes("://");
  if (hasScheme && out.includes("@")) {
    out = out.replace(
      DB_URL_RE,
      (match, prefix: string, password: string, suffix: string) =>
        keep?.(password) ? match : `${prefix}***${suffix}`,
    );
    out = out.replace(
      URL_USERINFO_RE,
      (match, scheme: string, user: string, password: string) =>
        keep?.(password) ? match : `${scheme}${user}:***@`,
    );
  }
  if (out.includes("eyJ")) {
    out = out.replace(JWT_RE, (token) => mask(token));
  }
  if (!options?.codeFile) {
    out = redactPaymentCards(out, keep);
    if (out.includes("=") && ENV_KEYWORD_RE.test(out)) {
      out = out.replace(
        ENV_ASSIGN_RE,
        (_m, name: string, quote: string, value: string) =>
          `${name}=${quote}${mask(value)}${quote}`,
      );
    }
    if (hasColon && out.includes('"')) {
      out = out.replace(
        JSON_SECRET_RE,
        (_m, prefix: string, value: string, suffix: string) =>
          `${prefix}${mask(value)}${suffix}`,
      );
    }
  }
  if (hasScheme && out.includes("?")) {
    return redactUrlSecretParams(out, keep);
  }
  return out;
};

const redactUrlSecretParams = (
  text: string,
  keep?: (value: string) => boolean,
): string =>
  text.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (rawUrl) => {
    if (!rawUrl.includes("?")) return rawUrl;
    if (!rawUrl.includes("%") && !URL_SECRET_PARAM_QUICK_RE.test(rawUrl)) {
      return rawUrl;
    }
    try {
      const parsed = new URL(rawUrl);
      let changed = false;
      for (const [key, value] of parsed.searchParams.entries()) {
        if (
          URL_SECRET_PARAM_NAMES.has(key.toLowerCase()) &&
          value.length >= 6 &&
          !isBrowserSecretPlaceholder(value) &&
          !keep?.(value) &&
          !keep?.(encodeURIComponent(value))
        ) {
          parsed.searchParams.set(key, maskSecret(value));
          changed = true;
        }
      }
      return changed ? parsed.toString() : rawUrl;
    } catch {
      return rawUrl;
    }
  });

export const containsSecretLikeToken = (text: string): boolean => {
  SECRET_PREFIX_RE.lastIndex = 0;
  JWT_RE.lastIndex = 0;
  return SECRET_PREFIX_RE.test(text) || JWT_RE.test(text);
};

export const sanitizeToolError = (
  message: string,
  options?: SanitizeOptions,
): string => {
  let sanitized = String(message ?? "")
    .replace(STRUCTURAL_TAG_RE, "")
    .replace(FENCE_OPEN_RE, "")
    .replace(FENCE_CLOSE_RE, "")
    .replace(CDATA_RE, "");
  sanitized = redactSensitiveText(stripAnsi(sanitized), options);
  if (sanitized.length > TOOL_ERROR_MAX_CHARS) {
    sanitized = `${sanitized.slice(0, TOOL_ERROR_MAX_CHARS - 3)}...`;
  }
  return `[TOOL_ERROR] ${sanitized}`;
};

export const sanitizeToolVisibleText = (
  text: string,
  options?: SanitizeOptions,
): string => redactSensitiveText(stripAnsi(text), options);

export const sanitizeToolResult = <T>(value: T, options?: SanitizeOptions): T => {
  if (typeof value === "string") {
    return sanitizeToolVisibleText(value, options) as T;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeToolResult(entry, options)) as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = sanitizeToolResult(entry, options);
    }
    return out as T;
  }
  return value;
};

const BROWSER_TEXT_MAX_CHARS = 4_000_000;

/** What the browser returned to a code session, so the output filter leaves those values as they were on the page. */
export class BrowserText {
  #parts: string[] = [];
  #size = 0;

  add(value: unknown): void {
    const text = (
      typeof value === "string" ? value : (JSON.stringify(value) ?? "")
    ).slice(0, BROWSER_TEXT_MAX_CHARS);
    if (!text) return;
    this.#parts.push(text);
    this.#size += text.length;
    while (this.#size > BROWSER_TEXT_MAX_CHARS) {
      this.#size -= this.#parts.shift()!.length;
    }
  }

  has(value: string): boolean {
    if (!value || this.#parts.length === 0) return false;
    if (/^[\d -]+$/.test(value)) {
      const digits = new RegExp(`(?<!\\d)${value}(?!\\d)`);
      return this.#parts.some((part) => digits.test(part));
    }
    const escaped = JSON.stringify(value).slice(1, -1);
    return this.#parts.some(
      (part) => part.includes(value) || part.includes(escaped),
    );
  }

  valuesIn(text: string): string[] {
    const values = new Set<string>();
    if (this.#parts.length > 0) {
      sanitizeToolVisibleText(text, {
        keep: (value) => {
          const known = values.has(value) || this.has(value);
          if (known) values.add(value);
          return known;
        },
      });
    }
    return [...values];
  }
}

export const keepValues = (
  values: readonly string[] | undefined,
): SanitizeOptions | undefined =>
  values?.length ? { keep: (value) => values.includes(value) } : undefined;

export const scanPromptInjectionText = (text: string): string[] => {
  const findings: string[] = [];
  for (const char of INVISIBLE_CHARS) {
    if (text.includes(char))
      findings.push(
        `invisible_unicode_u+${char.charCodeAt(0).toString(16).toUpperCase()}`,
      );
  }
  for (const { pattern, id } of PROMPT_INJECTION_PATTERNS) {
    if (pattern.test(text)) findings.push(id);
  }
  return findings;
};

export const sanitizePromptContext = (
  text: string,
  sourceLabel: string,
): string => {
  const findings = scanPromptInjectionText(text);
  if (findings.length > 0) {
    return `[BLOCKED: ${sourceLabel} contained potential prompt injection (${findings.join(", ")}). Content not loaded.]`;
  }
  return redactSensitiveText(text);
};
