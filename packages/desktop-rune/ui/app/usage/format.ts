import { translateNow } from "@/shared/i18n";
import { executionLabel } from "./usage-data";

const MAX_INTL_CACHE_ENTRIES = 64;

let cachedSystemEnv: { locale: string; timeZone: string; tzOffset: number; checkedAt: number } | null = null;

export function currentIntlEnv(explicitLocale?: string): { locale: string; timeZone: string } {
  const now = Date.now();
  const tzOffset = new Date(now).getTimezoneOffset();
  if (
    !cachedSystemEnv ||
    cachedSystemEnv.tzOffset !== tzOffset ||
    now - cachedSystemEnv.checkedAt > 5_000
  ) {
    const resolved = new Intl.DateTimeFormat().resolvedOptions();
    cachedSystemEnv = {
      locale: resolved.locale,
      timeZone: resolved.timeZone,
      tzOffset,
      checkedAt: now,
    };
  }
  return {
    locale: explicitLocale || cachedSystemEnv.locale,
    timeZone: cachedSystemEnv.timeZone,
  };
}

const dateTimeFormatCache = new Map<string, Intl.DateTimeFormat>();
const numberFormatCache = new Map<string, Intl.NumberFormat>();
const relativeTimeFormatCache = new Map<string, Intl.RelativeTimeFormat>();

function putBounded<T>(cache: Map<string, T>, key: string, value: T): T {
  if (cache.size >= MAX_INTL_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
  return value;
}

export function getCachedDateTimeFormat(
  locale: string | undefined,
  optionsKey: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const env = currentIntlEnv(locale);
  const key = `${env.locale}|${env.timeZone}|${optionsKey}`;
  const existing = dateTimeFormatCache.get(key);
  if (existing) return existing;
  return putBounded(
    dateTimeFormatCache,
    key,
    new Intl.DateTimeFormat(env.locale, { timeZone: env.timeZone, ...options }),
  );
}

export function getCachedNumberFormat(
  locale: string | undefined,
  optionsKey: string,
  options: Intl.NumberFormatOptions,
): Intl.NumberFormat {
  const env = currentIntlEnv(locale);
  const key = `${env.locale}|${optionsKey}`;
  const existing = numberFormatCache.get(key);
  if (existing) return existing;
  return putBounded(numberFormatCache, key, new Intl.NumberFormat(env.locale, options));
}

export function getCachedRelativeTimeFormat(
  locale: string | undefined,
  optionsKey: string,
  options: Intl.RelativeTimeFormatOptions,
): Intl.RelativeTimeFormat {
  const env = currentIntlEnv(locale);
  const key = `${env.locale}|${optionsKey}`;
  const existing = relativeTimeFormatCache.get(key);
  if (existing) return existing;
  return putBounded(relativeTimeFormatCache, key, new Intl.RelativeTimeFormat(env.locale, options));
}

const COMPACT_TOKENS_OPTS: Intl.NumberFormatOptions = {
  notation: "compact",
  maximumFractionDigits: 1,
};
const STANDARD_TOKENS_OPTS: Intl.NumberFormatOptions = {
  notation: "standard",
  maximumFractionDigits: 1,
};
const CALL_TIME_OPTS: Intl.DateTimeFormatOptions = {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
};

export const formatTokens = (value: number) =>
  (value >= 10_000
    ? getCachedNumberFormat(undefined, "tokens:compact", COMPACT_TOKENS_OPTS)
    : getCachedNumberFormat(undefined, "tokens:standard", STANDARD_TOKENS_OPTS)
  ).format(value);

export const formatCost = (value: number) => {
  if (value === 0) return "$0.00";
  if (value < 0.01) return `$${value.toFixed(5)}`;
  return `$${value.toFixed(3)}`;
};

export const formatPercent = (value: number) => `${(value * 100).toFixed(1)}%`;

export const formatCallTime = (timestamp: number) =>
  getCachedDateTimeFormat(undefined, "usage:callTime", CALL_TIME_OPTS).format(timestamp);

export const shortId = (value: string) =>
  value.length > 20 ? `${value.slice(0, 9)}…${value.slice(-7)}` : value;

export const threadLabel = (record: {
  threadName: string;
  agentType: string;
  agentDepth?: number;
}) =>
  record.threadName ||
  translateNow("app.usage.threadFallback", { execution: executionLabel(record), agentType: record.agentType || translateNow("app.usage.unknownAgentType") });
