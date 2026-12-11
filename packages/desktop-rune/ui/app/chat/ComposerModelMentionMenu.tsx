// The @-mention engine menu's options, matching and ranking. The menu itself is ui/chat/ComposerModelMentionMenu.tsx.
import type { KeyboardEvent as ReactKeyboardEvent } from "react";

export type ComposerModelMentionTrigger = {
  start: number;
  end: number;
  query: string;
};

export type ComposerModelMentionOption = {
  value: "stella" | "chatgpt" | "claude-code" | "antigravity" | "xai";
  label: string;
  brand: string;
  searchTerms: readonly string[];
};

export type RankedComposerModelMentionOption = ComposerModelMentionOption;

export type ComposerModelMentionMenuHandle = {
  handleKeyDown: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => boolean;
};

type EngineMentionPreferences = {
  agentRuntimeEngine: "default" | "claude_code_local" | "codex_cli";
  modelOverrides: Record<string, string>;
};

const TOKEN_CHARACTER_PATTERN = /[A-Za-z0-9._-]/;

export const COMPOSER_ENGINE_MENTION_OPTIONS: readonly ComposerModelMentionOption[] =
  [
    {
      value: "stella",
      label: "Stella",
      brand: "stella",
      searchTerms: ["default", "native", "built in"],
    },
    {
      value: "chatgpt",
      label: "ChatGPT",
      brand: "openai",
      searchTerms: ["codex", "chatgpt", "openai", "gpt"],
    },
    {
      value: "claude-code",
      label: "Claude Code",
      brand: "anthropic",
      searchTerms: ["claude", "anthropic"],
    },
    {
      value: "antigravity",
      label: "Gemini",
      brand: "antigravity",
      searchTerms: ["gemini", "neon", "google", "antigravity"],
    },
    {
      value: "xai",
      label: "xAI",
      brand: "xai",
      searchTerms: ["grok", "grok 4.5"],
    },
  ];

export function resolveCurrentModelMentionValue(
  preferences: EngineMentionPreferences | null,
): ComposerModelMentionOption["value"] | null {
  if (preferences?.agentRuntimeEngine === "default") {
    const selectedModel =
      preferences.modelOverrides.orchestrator ??
      preferences.modelOverrides.general ??
      "";
    if (selectedModel.startsWith("antigravity/")) return "antigravity";
    return selectedModel === "xai/grok-4.5" ? "xai" : "stella";
  }
  if (preferences?.agentRuntimeEngine === "codex_cli") return "chatgpt";
  if (preferences?.agentRuntimeEngine === "claude_code_local") {
    return "claude-code";
  }
  return null;
}

function normalizeRecentMentionValue(value: string): string {
  if (value === "default") return "stella";
  if (value === "codex" || value === "codex-cli") return "chatgpt";
  if (value === "claude") return "claude-code";
  if (value === "gemini") return "antigravity";
  return value;
}

export function findComposerModelMentionTrigger(
  value: string,
  caret: number | null,
): ComposerModelMentionTrigger | null {
  if (caret === null || caret < 0 || caret > value.length) return null;

  let start = caret - 1;
  while (start >= 0 && TOKEN_CHARACTER_PATTERN.test(value[start])) {
    start -= 1;
  }
  if (start < 0 || value[start] !== "@") return null;
  if (start > 0 && !/\s|\(|\[|\{/.test(value[start - 1])) return null;

  let end = caret;
  while (end < value.length && TOKEN_CHARACTER_PATTERN.test(value[end])) {
    end += 1;
  }

  return {
    start,
    end,
    query: value.slice(start + 1, caret),
  };
}

export function applyComposerModelMention(
  value: string,
  trigger: ComposerModelMentionTrigger,
  mention: string,
): { value: string; caret: number } {
  const before = value.slice(0, trigger.start);
  const after = value.slice(trigger.end);
  const needsTrailingSpace = after.length === 0 || !/^\s/.test(after);
  const inserted = `@${mention}${needsTrailingSpace ? " " : ""}`;
  return {
    value: `${before}${inserted}${after}`,
    caret: before.length + inserted.length,
  };
}

function normalizeSearchText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function compactSearchText(value: string): string {
  return normalizeSearchText(value).replace(/[^a-z0-9]+/g, "");
}

type PreparedSearchTerm = {
  normalized: string;
  words: string[];
  compact: string;
};

type PreparedOption = {
  normalizedValue: string;
  terms: PreparedSearchTerm[];
};

const preparedOptionCache = new WeakMap<ComposerModelMentionOption, PreparedOption>();

function getPreparedOption(option: ComposerModelMentionOption): PreparedOption {
  let prepared = preparedOptionCache.get(option);
  if (prepared) return prepared;
  const searchable = [option.label, option.value, ...option.searchTerms];
  const terms: PreparedSearchTerm[] = [];
  for (let i = 0; i < searchable.length; i += 1) {
    const normalized = normalizeSearchText(searchable[i]!);
    if (!normalized) continue;
    terms.push({
      normalized,
      words: normalized.split(/[^a-z0-9]+/),
      compact: normalized.replace(/[^a-z0-9]+/g, ""),
    });
  }
  prepared = {
    normalizedValue: option.value.toLowerCase(),
    terms,
  };
  preparedOptionCache.set(option, prepared);
  return prepared;
}

function scorePreparedMatch(
  term: PreparedSearchTerm,
  needle: string,
  compactNeedle: string,
): number {
  const haystack = term.normalized;
  if (!haystack || !needle) return 0;
  if (haystack === needle) return 1_200;
  if (haystack.startsWith(needle)) return 1_050 - needle.length;

  const words = term.words;
  for (let i = 0; i < words.length; i += 1) {
    if (words[i]!.startsWith(needle)) return 950 - i * 4;
  }

  const substringIndex = haystack.indexOf(needle);
  if (substringIndex >= 0) return 850 - Math.min(substringIndex, 120);

  if (!compactNeedle) return 0;
  const compactHaystack = term.compact;
  const compactIndex = compactHaystack.indexOf(compactNeedle);
  if (compactIndex >= 0) return 760 - Math.min(compactIndex, 120);

  let queryIndex = 0;
  let firstMatch = -1;
  let lastMatch = -1;
  for (
    let index = 0;
    index < compactHaystack.length && queryIndex < compactNeedle.length;
    index += 1
  ) {
    if (compactHaystack[index] !== compactNeedle[queryIndex]) continue;
    if (firstMatch < 0) firstMatch = index;
    lastMatch = index;
    queryIndex += 1;
  }
  if (queryIndex !== compactNeedle.length) return 0;
  const span = lastMatch - firstMatch + 1;
  const gaps = span - compactNeedle.length;
  return Math.max(1, 520 - gaps * 12 - firstMatch * 3);
}

export function scoreComposerModelMentionMatch(
  text: string,
  query: string,
): number {
  const normalized = normalizeSearchText(text);
  const needle = normalizeSearchText(query);
  if (!normalized || !needle) return 0;
  return scorePreparedMatch(
    {
      normalized,
      words: normalized.split(/[^a-z0-9]+/),
      compact: normalized.replace(/[^a-z0-9]+/g, ""),
    },
    needle,
    compactSearchText(needle),
  );
}

type EngineMentionRankingSignals = {
  currentValue?: string | null;
  recentValues?: readonly string[];
};

export function filterComposerModelMentionOptions(
  options: readonly ComposerModelMentionOption[],
  query: string,
  signals: EngineMentionRankingSignals = {},
): RankedComposerModelMentionOption[] {
  const normalizedQuery = normalizeSearchText(query);
  const compactQuery = normalizedQuery ? normalizedQuery.replace(/[^a-z0-9]+/g, "") : "";
  const normalizedCurrent = signals.currentValue?.toLowerCase() ?? null;
  const recentOrder = new Map(
    (signals.recentValues ?? []).map((value, index) => [
      normalizeRecentMentionValue(value).toLowerCase(),
      index,
    ]),
  );

  const ranked: Array<
    ComposerModelMentionOption & {
      index: number;
      matchScore: number;
      priority: number;
    }
  > = [];

  for (let index = 0; index < options.length; index += 1) {
    const option = options[index]!;
    const prepared = getPreparedOption(option);
    let matchScore = 1;
    if (normalizedQuery) {
      matchScore = 0;
      for (let t = 0; t < prepared.terms.length; t += 1) {
        const s = scorePreparedMatch(prepared.terms[t]!, normalizedQuery, compactQuery);
        if (s > matchScore) matchScore = s;
      }
      if (matchScore <= 0) continue;
    }
    const current = prepared.normalizedValue === normalizedCurrent;
    const recentIndex = recentOrder.get(prepared.normalizedValue);
    const priority =
      (current ? 10_000 : 0) +
      (recentIndex !== undefined ? 8_000 - recentIndex * 20 : 0);
    ranked.push({
      ...option,
      index,
      matchScore,
      priority,
    });
  }

  ranked.sort((a, b) => {
    if (normalizedQuery && a.matchScore !== b.matchScore) {
      return b.matchScore - a.matchScore;
    }
    if (a.priority !== b.priority) return b.priority - a.priority;
    return a.index - b.index;
  });

  return ranked;
}
