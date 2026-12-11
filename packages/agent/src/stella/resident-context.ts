/**
 * pi-ai sends a system message in the middle of a conversation only to models
 * flagged for it, and merges every other one into the leading system prompt,
 * so any change there would rewrite the top of the request and miss the
 * provider prompt cache for the whole conversation. The CLI engines (Claude
 * Code, Antigravity) always send the merged prompt, so they would too.
 *
 * So every part of the prompt that changes after the baseline reaches the
 * model as a change note at the end of the conversation: the resident parts
 * (memory, devices…) and the instructions themselves (the agent prompt,
 * its identity). The system prompt keeps its baseline wording until the next
 * compaction or handoff writes a fresh baseline.
 */
import { GenerationTask, hook } from "@earendil-works/pi-durable";
import type { Message, ModelThinkingLevel, SystemMessage, UserMessage } from "@earendil-works/pi-ai";
import { SYSTEM_REMINDER_TAG, wrapSystemReminder } from "@stella/contracts/system-reminders";
import { ANTIGRAVITY_CLI_PROVIDER_ID, CLAUDE_CODE_PROVIDER_ID } from "../engine/selection.ts";
import { accountProviderOfRegistryId } from "../provider/account-byok-ids.ts";
import { CHATGPT_PROVIDER_ID } from "../provider/chatgpt.ts";
import { LOCAL_MODEL_PROVIDER_ID } from "@stella/contracts/local-model";
import { parseStellaModelId, STELLA_PROVIDER_ID } from "../provider/stella.ts";

export const RESIDENT_SECTION_KEYS: ReadonlySet<string> = new Set([
  "personality",
  "main-memory",
  "standing-rules",
  "skills",
  "execution-devices",
  "execution-destination",
  "account",
  "engine-model",
  "built-in-model",
  "working-directory",
  "media-access",
  "email",
  "emotes",
  "always-on",
  "response-language",
  // The conversation board's section, gone since the board was removed: kept so stored turns from
  // before still read as resident context, and its removal shows once as "No longer applies".
  "conversation-board",
]);

export const ENGINE_MODEL_SECTION = "engine-model";

export const SYSTEM_PROMPT_SECTION = "preamble";

export type RunsOn = { engine: "Stella" | "Claude Code" | "Google Antigravity"; model: string; reasoning?: string };

const CLAUDE_CODE_ALIASES = ["opus", "sonnet", "haiku", "fable"];

const describeRunsOn = (run: RunsOn): string =>
  `${run.engine}, model ${run.model}${run.reasoning ? `, reasoning ${run.reasoning}` : ""}`;

export const engineModelText = (run: RunsOn): string => `You run on ${describeRunsOn(run)}.`;

export const BUILT_IN_MODEL_SECTION = "built-in-model";

export const isBuiltInStellaModel = (provider: string, modelId: string): boolean =>
  provider === STELLA_PROVIDER_ID && (parseStellaModelId(modelId)?.alias ?? modelId).startsWith("stella/");

export const BUILT_IN_MODEL_TEXT = [
  "This conversation runs on Stella's built-in AI, which Stella chooses for the user's plan. It does everyday and concrete work well: downloads, files, conversions, and setups with known steps and tools.",
  "Claude, ChatGPT and Gemini do better at open-ended technical work: research where the facts are recent or murky, long debugging, reverse engineering, game ports and mods, emulator and sideloading chains.",
  "The user can connect a Claude, ChatGPT or Gemini plan they already pay for (about $20 a month, no extra cost from Stella) through `connect_plan`, which puts connect buttons under your reply; once they connect, the request continues on that AI by itself.",
  "When a request is genuinely beyond you, or an attempt is going badly, the user is better served hearing that and seeing the buttons before more of their time goes in. Work you can do, you just do.",
].join("\n");

const sectionRunsOn = (text: string | undefined): RunsOn | undefined => {
  const match = text?.match(/You run on (Stella|Claude Code|Google Antigravity), model (.+?)(?:, reasoning (\w+))?\.\n?<\/engine-model>/);
  if (!match) return undefined;
  return { engine: match[1] as RunsOn["engine"], model: match[2]!, ...(match[3] ? { reasoning: match[3] } : {}) };
};

export const runsOn = (provider: string, modelId: string, thinkingLevel?: ModelThinkingLevel): RunsOn => {
  const reasoning = thinkingLevel === undefined || thinkingLevel === "off" ? {} : { reasoning: thinkingLevel };
  if (provider === CLAUDE_CODE_PROVIDER_ID) return { engine: "Claude Code", model: modelId, ...reasoning };
  if (provider === ANTIGRAVITY_CLI_PROVIDER_ID) return { engine: "Google Antigravity", model: modelId, ...reasoning };
  const model =
    provider === STELLA_PROVIDER_ID
      ? (parseStellaModelId(modelId)?.alias ?? modelId)
      : `${accountProviderOfRegistryId(provider) ?? provider}/${modelId}`;
  return { engine: "Stella", model, ...reasoning };
};

const replyRunsOn = (message: Message): RunsOn | undefined => {
  if (message.role !== "assistant" || message.api.startsWith("stella")) return undefined;
  if (message.api.startsWith("claude-code")) return { engine: "Claude Code", model: message.model };
  return runsOn(message.provider, message.model);
};

const LOCAL_PREFIX = `${LOCAL_MODEL_PROVIDER_ID}/`;

const localRoute = (model: string): string => {
  const rest = model.slice(LOCAL_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || !/^https?%3A/i.test(rest.slice(0, slash))) return model;
  return `${LOCAL_PREFIX}${rest.slice(slash + 1)}`;
};

// A ChatGPT-plan reply is stamped with pi-ai's own "openai" provider: the plan adapter calls the model as OpenAI.
const routeOf = (model: string): string =>
  model.startsWith(`${CHATGPT_PROVIDER_ID}/`)
    ? `openai/${model.slice(CHATGPT_PROVIDER_ID.length + 1)}`
    : model.startsWith(LOCAL_PREFIX)
      ? localRoute(model)
      : model;

const sameRun = (a: RunsOn, b: RunsOn): boolean => {
  if (a.engine !== b.engine) return false;
  if (routeOf(a.model) === routeOf(b.model)) return true;
  if (a.engine !== "Claude Code") return false;
  const alias = (model: string) => CLAUDE_CODE_ALIASES.find((name) => model.includes(name));
  return alias(a.model) !== undefined && alias(a.model) === alias(b.model);
};

const PATCH_MAX_SHARE = 0.6;
const PATCH_MAX_CELLS = 4_000_000;
const SHORTENED_PREFIX_CHARS = 40;
const SHORTENED_PREFIX_STEP = 20;
const SHORTENED_MIN_SAVED = 20;

type DiffLine = { kind: "same" | "removed" | "added"; text: string };

// Edit scripts within this many inserted/deleted lines take the bounded Myers path below; larger ones the packed table.
const MYERS_MAX_EDITS = 64;

/**
 * `F[d][k]`: the furthest reversed old-line count `x` on diagonal `k = x - y` reachable from the ends of
 * `a`/`b` with at most `d` insertions/deletions (layers keep their own parity; -1 = unreachable), so
 * `covers(d, rx, ry)` says whether the suffixes `a[n-rx..]`/`b[m-ry..]` are within `d` edits. Stops at
 * the first layer that reaches `(n, m)`, or returns undefined past `MYERS_MAX_EDITS`.
 */
const suffixEditFrontier = (
  a: readonly string[],
  b: readonly string[],
): { distance: number; frontier: Int32Array } | undefined => {
  const n = a.length;
  const m = b.length;
  const frontier = new Int32Array(((MYERS_MAX_EDITS + 1) * (MYERS_MAX_EDITS + 2)) / 2).fill(-1);
  const slot = (d: number, k: number) => (d * (d + 1)) / 2 + (k + d) / 2;
  const at = (d: number, k: number) => (d < 0 || k < -d || k > d ? -1 : frontier[slot(d, k)]!);
  const goal = n - m;
  for (let d = 0; d <= MYERS_MAX_EDITS; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      const low = Math.max(0, k);
      const high = Math.min(n, m + k);
      let x = -1;
      if (low <= high) {
        // A deletion from diagonal k-1 (old line consumed), clipped to the grid: prefix-closed diagonals mean
        // every point before a reachable extent is reachable too.
        const fromDelete = at(d - 1, k - 1);
        if (fromDelete >= 0) {
          const candidate = Math.min(fromDelete + 1, high);
          if (candidate >= low && candidate - 1 >= Math.max(0, k - 1)) x = Math.max(x, candidate);
        }
        // An insertion from diagonal k+1 (new line consumed).
        const fromInsert = at(d - 1, k + 1);
        if (fromInsert >= 0) {
          const candidate = Math.min(fromInsert, high);
          if (candidate >= low && candidate >= Math.max(0, k + 1)) x = Math.max(x, candidate);
        }
        if (d === 0) x = 0;
        x = Math.max(x, at(d - 2, k));
        if (x >= 0) {
          let y = x - k;
          while (x < n && y < m && a[n - 1 - x] === b[m - 1 - y]) {
            x += 1;
            y += 1;
          }
        }
      }
      frontier[slot(d, k)] = x;
    }
    if (Math.abs(goal) <= d && ((d - goal) & 1) === 0 && at(d, goal) >= n) {
      return { distance: d, frontier };
    }
  }
  return undefined;
};

const lineDiff = (before: readonly string[], after: readonly string[]): DiffLine[] | undefined => {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1;
    endAfter -= 1;
  }
  const a = before.slice(start, endBefore);
  const b = after.slice(start, endAfter);
  if (a.length * b.length > PATCH_MAX_CELLS) return undefined;
  const n = a.length;
  const m = b.length;
  const middle: DiffLine[] = [];
  if (n === 0 || m === 0) {
    for (const text of b) middle.push({ kind: "added", text });
    for (const text of a) middle.push({ kind: "removed", text });
  } else {
    // The script the suffix-LCS table always chose: equal lines pair up; otherwise a line is added whenever
    // adding it still leaves an optimal script (LCS(i, j+1) >= LCS(i+1, j)), else one is removed.
    const bounded = suffixEditFrontier(a, b);
    if (bounded) {
      const { frontier } = bounded;
      const covers = (d: number, rx: number, ry: number): boolean => {
        const k = rx - ry;
        if (d < 0 || Math.abs(k) > d) return false;
        const layer = ((d - k) & 1) === 0 ? d : d - 1;
        if (Math.abs(k) > layer) return false;
        return frontier[(layer * (layer + 1)) / 2 + (k + layer) / 2]! >= rx;
      };
      let i = 0;
      let j = 0;
      let remaining = bounded.distance;
      while (i < n || j < m) {
        if (i < n && j < m && a[i] === b[j]) {
          middle.push({ kind: "same", text: a[i]! });
          i += 1;
          j += 1;
        } else if (j < m && (i === n || covers(remaining - 1, n - i, m - j - 1))) {
          middle.push({ kind: "added", text: b[j]! });
          j += 1;
          remaining -= 1;
        } else {
          middle.push({ kind: "removed", text: a[i]! });
          i += 1;
          remaining -= 1;
        }
      }
    } else {
      // Many edits: the same suffix-LCS recurrence with two rolling score rows, keeping only the one bit
      // the walk reads at each cell (LCS(i, j+1) >= LCS(i+1, j)).
      const addFirst = new Uint8Array(Math.ceil((n * m) / 8));
      let next = new Uint32Array(m + 1);
      let row = new Uint32Array(m + 1);
      for (let i = n - 1; i >= 0; i -= 1) {
        row[m] = 0;
        const base = i * m;
        for (let j = m - 1; j >= 0; j -= 1) {
          const right = row[j + 1]!;
          const down = next[j]!;
          if (a[i] === b[j]) {
            row[j] = next[j + 1]! + 1;
          } else {
            row[j] = right >= down ? right : down;
            if (right >= down) {
              const cell = base + j;
              addFirst[cell >> 3] = addFirst[cell >> 3]! | (1 << (cell & 7));
            }
          }
        }
        const swap = next;
        next = row;
        row = swap;
      }
      let i = 0;
      let j = 0;
      while (i < n || j < m) {
        if (i < n && j < m && a[i] === b[j]) {
          middle.push({ kind: "same", text: a[i]! });
          i += 1;
          j += 1;
        } else if (j < m && (i === n || (addFirst[(i * m + j) >> 3]! & (1 << ((i * m + j) & 7))) !== 0)) {
          middle.push({ kind: "added", text: b[j]! });
          j += 1;
        } else {
          middle.push({ kind: "removed", text: a[i]! });
          i += 1;
        }
      }
    }
  }
  return [
    ...before.slice(0, start).map((text): DiffLine => ({ kind: "same", text })),
    ...middle,
    ...before.slice(endBefore).map((text): DiffLine => ({ kind: "same", text })),
  ];
};
const PATCH_LEAD = (name: string) =>
  `Changed lines of ${name} only (- old line, cut to its start where it ends in …; + new line; a leading space marks an unchanged line, for place).`;

const partName = (key: string, text: string): string =>
  key === SYSTEM_PROMPT_SECTION ? "your system prompt" : (text.match(/<startup_doc path="([^"]+)">/)?.[1] ?? `<${key}>`);

const wholePart = (key: string, text: string): string =>
  key === SYSTEM_PROMPT_SECTION ? `<system-prompt>\n${text}\n</system-prompt>` : text;

const wrapperOf = (lines: readonly string[]): { open: string; close: string } | undefined => {
  const open = lines[0];
  const close = lines[lines.length - 1];
  const tag = open?.match(/^<([a-z_-]+)[ >]/)?.[1];
  return tag && lines.length >= 2 && close === `</${tag}>` ? { open: open!, close: close! } : undefined;
};

type LinePatchCacheEntry = {
  key: string;
  before: string;
  text: string;
  result: string | undefined;
};

const LINE_PATCH_CACHE_MAX = 64;
const linePatchCache = new Map<string, LinePatchCacheEntry>();

const linePatch = (key: string, text: string, before: string): string | undefined => {
  const cacheKey = `${key}\0${before.length}:${text.length}`;
  const cached = linePatchCache.get(cacheKey);
  if (cached && cached.key === key && cached.before === before && cached.text === text) {
    return cached.result;
  }
  const result = computeLinePatch(key, text, before);
  linePatchCache.delete(cacheKey);
  linePatchCache.set(cacheKey, { key, before, text, result });
  while (linePatchCache.size > LINE_PATCH_CACHE_MAX) {
    const oldest = linePatchCache.keys().next().value;
    if (oldest === undefined) break;
    linePatchCache.delete(oldest);
  }
  return result;
};

const computeLinePatch = (key: string, text: string, before: string): string | undefined => {
  const was = before.split("\n");
  const now = text.split("\n");
  const wrapper = wrapperOf(was);
  const inner = wrapper && wrapperOf(now)?.open === wrapper.open && wrapperOf(now)?.close === wrapper.close;
  const a = inner ? was.slice(1, -1) : was;
  const b = inner ? now.slice(1, -1) : now;
  const diff = lineDiff(a, b);
  if (!diff) return undefined;
  const counts = new Map<string, number>();
  for (const line of a) counts.set(line, (counts.get(line) ?? 0) + 1);
  const once = (line: string) => counts.get(line) === 1;
  const prefixOnce = (prefix: string) => {
    let matches = 0;
    for (let k = 0; k < a.length; k += 1) {
      if (a[k]!.startsWith(prefix)) {
        matches += 1;
        if (matches > 1) return false;
      }
    }
    return matches === 1;
  };
  const shown = (line: string) => {
    for (let length = SHORTENED_PREFIX_CHARS; length + SHORTENED_MIN_SAVED < line.length; length += SHORTENED_PREFIX_STEP) {
      const prefix = line.slice(0, length);
      if (prefixOnce(prefix)) return `${prefix}…`;
    }
    return line;
  };
  const out: string[] = [];
  let index = 0;
  while (index < diff.length) {
    if (diff[index]!.kind === "same") {
      index += 1;
      continue;
    }
    let end = index;
    while (end < diff.length && diff[end]!.kind !== "same") end += 1;
    let allBlank = true;
    let anchoredByRemoval = false;
    for (let k = index; k < end; k += 1) {
      const line = diff[k]!;
      if (line.text.trim() !== "") {
        allBlank = false;
        if (line.kind === "removed") {
          if (!once(line.text)) return undefined;
          anchoredByRemoval = true;
        }
      }
    }
    if (allBlank) {
      index = end;
      continue;
    }
    let placeBefore: DiffLine | undefined;
    for (let k = index - 1; k >= 0; k -= 1) {
      const candidate = diff[k]!;
      if (candidate.kind === "same" && candidate.text.trim() !== "") {
        placeBefore = candidate;
        break;
      }
    }
    let placeAfter: DiffLine | undefined;
    if (!placeBefore) {
      for (let k = end; k < diff.length; k += 1) {
        const candidate = diff[k]!;
        if (candidate.kind === "same" && candidate.text.trim() !== "") {
          placeAfter = candidate;
          break;
        }
      }
    }
    const place = placeBefore ?? placeAfter;
    if (!anchoredByRemoval && place && !once(place.text)) return undefined;
    if (!anchoredByRemoval && place === placeBefore && placeBefore) out.push(` ${shown(placeBefore.text)}`);
    for (let k = index; k < end; k += 1) {
      const line = diff[k]!;
      if (line.kind === "removed" && line.text.trim() !== "") out.push(`-${shown(line.text)}`);
    }
    for (let k = index; k < end; k += 1) {
      const line = diff[k]!;
      if (line.kind === "added" && line.text.trim() !== "") out.push(`+${line.text}`);
    }
    if (!anchoredByRemoval && place === placeAfter && placeAfter && !placeBefore) out.push(` ${shown(placeAfter.text)}`);
    index = end;
  }
  const body = [PATCH_LEAD(partName(key, text)), ...out];
  const patch = inner ? [wrapper!.open, ...body, wrapper!.close].join("\n") : body.join("\n");
  return patch.length < text.length * PATCH_MAX_SHARE ? patch : undefined;
};

const changedText = (key: string, text: string, before: string | undefined, ranOn: RunsOn | undefined): string => {
  if (key !== ENGINE_MODEL_SECTION) return (before === undefined ? undefined : linePatch(key, text, before)) ?? wholePart(key, text);
  const now = sectionRunsOn(text);
  const told = sectionRunsOn(before);
  const was = ranOn && !(told && sameRun(told, ranOn)) ? ranOn : told;
  if (was && now && sameRun(was, now) && (was.reasoning === undefined || was.reasoning === now.reasoning)) return text;
  return was && now ? `<${key}>\nChanged: your last reply ran on ${describeRunsOn(was)}; you now run on ${describeRunsOn(now)}.\n</${key}>` : text;
};

const BASELINE_HEADER = "Context about the user and where this conversation runs. A later update replaces a part of it by name.";
const CHANGE_HEADER = "This context changed. Each part below replaces its earlier copy or lists its changed lines; the rest still holds.";

export const residentContextKind = (message: Message): "baseline" | "change" | undefined => {
  if (message.role !== "user") return undefined;
  const text =
    typeof message.content === "string"
      ? message.content
      : message.content.length === 1 && message.content[0]!.type === "text"
        ? message.content[0]!.text
        : "";
  if (text.startsWith(`<${SYSTEM_REMINDER_TAG}>${BASELINE_HEADER}`)) return "baseline";
  if (text.startsWith(`<${SYSTEM_REMINDER_TAG}>${CHANGE_HEADER}`)) return "change";
  return undefined;
};

const residentText = (
  sections: [string, string | null][],
  baseline: boolean,
  before?: ReadonlyMap<string, string>,
  ranOn?: RunsOn,
): string => {
  const shown = sections
    .filter((entry): entry is [string, string] => entry[1] !== null)
    .map(([key, text]) => (before ? changedText(key, text, before.get(key), ranOn) : text));
  const removed = sections.filter(([, text]) => text === null).map(([key]) => key);
  return contextText(baseline, shown, removed);
};

const contextText = (baseline: boolean, shown: readonly string[], removed: readonly string[]): string =>
  wrapSystemReminder(
    [
      baseline ? BASELINE_HEADER : CHANGE_HEADER,
      ...shown,
      ...(removed.length > 0 ? [`No longer applies: ${removed.join(", ")}.`] : []),
    ].join("\n\n"),
  );

const residentState = new WeakMap<Message, string>();
type StateSnapshot = { seen: ReadonlyMap<string, string>; base: ReadonlyMap<string, string> };
const residentStateSnapshots = new WeakMap<Message, StateSnapshot>();

const residentOrder = [...RESIDENT_SECTION_KEYS];
const residentOrderIndex = new Map<string, number>(residentOrder.map((key, idx) => [key, idx]));

const recordState = (message: Message, seen: ReadonlyMap<string, string>, base: ReadonlyMap<string, string>) => {
  residentStateSnapshots.set(message, { seen: new Map(seen), base });
};

export const residentContextAsOf = (messages: readonly Message[]): string | undefined => {
  const last = messages.findLast((message) => residentContextKind(message) !== undefined);
  if (last === undefined) return undefined;
  const state = residentState.get(last);
  if (state !== undefined) return state;
  const snapshot = residentStateSnapshots.get(last);
  if (snapshot !== undefined) {
    const sections = [...snapshot.seen]
      .filter(([key]) => RESIDENT_SECTION_KEYS.has(key))
      .sort(([a], [b]) => (residentOrderIndex.get(a) ?? -1) - (residentOrderIndex.get(b) ?? -1));
    const changedInstructions = [...snapshot.seen]
      .filter(([key, text]) => !RESIDENT_SECTION_KEYS.has(key) && snapshot.base.get(key) !== text)
      .map(([key, text]) => changedText(key, text, snapshot.base.get(key), undefined));
    const droppedInstructions = [...snapshot.base.keys()].filter((key) => !snapshot.seen.has(key));
    const rendered = contextText(true, [...sections.map(([, text]) => text), ...changedInstructions], droppedInstructions);
    residentState.set(last, rendered);
    return rendered;
  }
  const at = messages.findLastIndex((message) => residentContextKind(message) === "baseline");
  if (at < 0) return undefined;
  return messages
    .slice(at)
    .filter((message) => residentContextKind(message) !== undefined)
    .map((message) => (typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("")))
    .join("\n\n");
};

type ResidentCheckpoint = {
  inputPrefix: readonly Message[];
  cpInputLen: number;
  cpOut: readonly Message[];
  changed: boolean;
  baselineSeen: boolean;
  seen: ReadonlyMap<string, string>;
  base: ReadonlyMap<string, string>;
  pending: ReadonlyMap<string, string | null>;
  pendingTimestamp: number;
  forced: ReadonlySet<string>;
  ranOn: RunsOn | undefined;
  checked: RunsOn | undefined;
  lastInput: readonly Message[];
  lastOut: readonly Message[];
  lastChanged: boolean;
};

const residentCheckpoints = new WeakMap<Message, ResidentCheckpoint>();

const samePrefixRefs = (a: readonly Message[], b: readonly Message[], len: number): boolean => {
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

export const withResidentContext = (messages: readonly Message[]): readonly Message[] => {
  if (messages.length === 0) return messages;
  const first = messages[0]!;
  const existing = residentCheckpoints.get(first);
  if (
    existing &&
    messages.length === existing.lastInput.length &&
    samePrefixRefs(messages, existing.lastInput, messages.length)
  ) {
    return existing.lastChanged ? existing.lastOut : messages;
  }

  const canResume =
    existing !== undefined &&
    existing.cpInputLen > 0 &&
    messages.length >= existing.cpInputLen &&
    samePrefixRefs(messages, existing.inputPrefix, existing.cpInputLen);

  let startIndex = canResume ? existing.cpInputLen : 0;
  let changed = canResume ? existing.changed : false;
  let baselineSeen = canResume ? existing.baselineSeen : false;
  const out: Message[] = canResume ? existing.cpOut.slice() : [];
  const residentMessages = new Set<Message>();
  const seen = canResume ? new Map(existing.seen) : new Map<string, string>();
  let base: ReadonlyMap<string, string> = canResume ? existing.base : new Map();
  const pending = canResume ? new Map(existing.pending) : new Map<string, string | null>();
  let pendingTimestamp = canResume ? existing.pendingTimestamp : 0;
  let pendingAt: number | undefined;
  let ranOn: RunsOn | undefined = canResume ? existing.ranOn : undefined;
  let checked: RunsOn | undefined = canResume ? existing.checked : undefined;
  const forced = canResume ? new Set(existing.forced) : new Set<string>();

  let safeInputLen = canResume ? existing.cpInputLen : 0;
  let safeOutLen = canResume ? existing.cpOut.length : 0;
  let safeChanged = changed;
  let safeBaselineSeen = baselineSeen;
  let safeBase = base;
  let safeRanOn = ranOn;
  let safeChecked = checked;
  let safeSeen: Map<string, string> | null = null;
  let safePending: Map<string, string | null> | null = null;
  let safePendingTimestamp = pendingTimestamp;
  let safeForced: Set<string> | null = null;

  const preserveSafeState = () => {
    if (safeInputLen > 0) {
      if (safeSeen === null) safeSeen = new Map(seen);
      if (safePending === null) {
        safePending = new Map(pending);
        safePendingTimestamp = pendingTimestamp;
      }
      if (safeForced === null) safeForced = new Set(forced);
    }
  };

  const hold = (sections: [string, string | null][], timestamp: number) => {
    preserveSafeState();
    for (const [key, text] of sections) {
      pending.delete(key);
      pending.set(key, text);
    }
    pendingTimestamp = timestamp;
  };
  const place = () => {
    const at = pendingAt;
    pendingAt = undefined;
    if (at === undefined) return;
    preserveSafeState();
    const sections = [...pending].filter(([key, text]) =>
      forced.has(key) || (text === null ? seen.has(key) : seen.get(key) !== text),
    );
    pending.clear();
    forced.clear();
    if (sections.length === 0) return;
    const before = new Map(seen);
    for (const [key, text] of sections) {
      if (text === null) seen.delete(key);
      else seen.set(key, text);
    }
    const user: UserMessage = { role: "user", content: residentText(sections, false, before, ranOn), timestamp: pendingTimestamp };
    out.splice(at, 0, user);
    residentMessages.add(user);
    recordState(user, seen, base);
  };
  for (let idx = startIndex; idx < messages.length; idx += 1) {
    const message = messages[idx]!;
    if (message.role === "user" && ranOn !== undefined && ranOn !== checked && baselineSeen) {
      const current = sectionRunsOn(pending.get(ENGINE_MODEL_SECTION) ?? seen.get(ENGINE_MODEL_SECTION));
      if (current) {
        checked = ranOn;
        if (!sameRun(current, ranOn) && !pending.has(ENGINE_MODEL_SECTION)) {
          hold([[ENGINE_MODEL_SECTION, seen.get(ENGINE_MODEL_SECTION)!]], message.timestamp);
          forced.add(ENGINE_MODEL_SECTION);
        }
      }
    }
    if (message.role === "user" && pending.size > 0 && pendingAt === undefined) pendingAt = out.length;
    if (message.role !== "system" && message.role !== "user") place();
    if (message.role === "assistant") ranOn = replyRunsOn(message) ?? ranOn;
    if (message.role !== "system" || message.sections === undefined) {
      out.push(message);
      if (message.role !== "system" && message.role !== "user" && pendingAt === undefined) {
        safeInputLen = idx + 1;
        safeOutLen = out.length;
        safeChanged = changed;
        safeBaselineSeen = baselineSeen;
        safeBase = base;
        safeRanOn = ranOn;
        safeChecked = checked;
        safeSeen = null;
        safePending = null;
        safePendingTimestamp = pendingTimestamp;
        safeForced = null;
      }
      continue;
    }
    const entries = Object.entries(message.sections);
    const resident = entries.filter(([key]) => RESIDENT_SECTION_KEYS.has(key));
    const instructions = entries.filter(([key]) => !RESIDENT_SECTION_KEYS.has(key));
    if (!baselineSeen && instructions.length > 0) {
      preserveSafeState();
      const next = new Map(base);
      for (const [key, text] of instructions) {
        if (text === null) {
          seen.delete(key);
          next.delete(key);
        } else {
          seen.set(key, text);
          next.set(key, text);
        }
      }
      base = next;
    }
    if (resident.length === 0 && !(baselineSeen && instructions.length > 0)) {
      out.push(message);
      continue;
    }
    changed = true;
    const staticSections = baselineSeen ? [] : instructions;
    const { sections: _sections, ...rest } = message;
    const system: SystemMessage =
      staticSections.length > 0 ? { ...rest, sections: Object.fromEntries(staticSections) } : rest;
    if (
      system.sections !== undefined ||
      system.content.length > 0 ||
      (system.toolsAdded?.length ?? 0) > 0 ||
      (system.toolsRemoved?.length ?? 0) > 0
    ) {
      out.push(system);
    }
    if (baselineSeen) {
      let end = out.length;
      while (end > 0 && out[end - 1]!.role === "system") end -= 1;
      let at = end;
      while (at > 0 && out[at - 1]!.role === "user" && !residentMessages.has(out[at - 1]!)) at -= 1;
      hold(entries, message.timestamp);
      if (at < end) pendingAt = Math.min(pendingAt ?? at, at);
      continue;
    }
    let at = 0;
    while (at < out.length && out[at]!.role === "system") at += 1;
    if (at < safeOutLen) {
      safeInputLen = 0;
      safeOutLen = 0;
    }
    preserveSafeState();
    for (const [key, text] of resident) if (text !== null) seen.set(key, text);
    const user: UserMessage = {
      role: "user",
      content: residentText(resident, true),
      timestamp: message.timestamp,
    };
    out.splice(at, 0, user);
    residentMessages.add(user);
    recordState(user, seen, base);
    baselineSeen = true;
  }
  place();
  const result = changed ? out : messages;
  const lastInput = messages.slice();
  const inputPrefix = safeInputLen === lastInput.length ? lastInput : lastInput.slice(0, safeInputLen);
  const cpOut = safeOutLen === out.length ? out : out.slice(0, safeOutLen);
  residentCheckpoints.set(first, {
    inputPrefix,
    cpInputLen: safeInputLen,
    cpOut,
    changed: safeChanged,
    baselineSeen: safeBaselineSeen,
    seen: safeInputLen > 0 ? (safeSeen ?? new Map(seen)) : new Map(),
    base: safeInputLen > 0 ? safeBase : new Map(),
    pending: safeInputLen > 0 ? (safePending ?? new Map(pending)) : new Map(),
    pendingTimestamp:
      safeInputLen > 0 ? (safePending !== null ? safePendingTimestamp : pendingTimestamp) : 0,
    forced: safeInputLen > 0 ? (safeForced ?? new Set(forced)) : new Set(),
    ranOn: safeRanOn,
    checked: safeChecked,
    lastInput,
    lastOut: result,
    lastChanged: changed,
  });
  return result;
};

export const residentContextHook = hook(GenerationTask, {
  beforeRequest: (request) => {
    const messages = withResidentContext(request.messages);
    return messages === request.messages ? undefined : { messages };
  },
});
