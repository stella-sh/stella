import {
  MAIN_MEMORY_RELATIVE_PATH,
  MEMORIES_DIR,
  RULES_MEMORY_MAX_CHARS,
  RULES_MEMORY_RELATIVE_PATH,
} from "./memory-layout.js";

export const MEMORY_LAYOUT_VERSION = 2;
export const MEMORY_LAYOUT_MARKER = "<!-- stella-memory-layout: 2 -->";
export const MEMORY_LAYOUT_BACKUP_DIR = "backups/memory-layout-2";
export const MEMORY_SUBTOPICS_HEADING = "## Sub-topics";
export const RULES_COMPAT_HEADER =
  "Copy of main.md's preferences for older Stella versions; edit main.md.";
export const MEMORY_DRAFT_NOTE = "<!-- draft -->";
/** The section a legacy rules.md folds into, and the one the compatibility copy carries. */
export const STANDING_RULES_HEADING = "## Standing rules";
/** Which generator wrote a compatibility copy; a copy without the current mark is regenerated. */
export const RULES_COMPAT_MARK = "<!-- stella-rules-compat: 2 -->";

const AREAS_DIR = `${MEMORIES_DIR}/areas/`;
const MARKER_RE = /^<!--\s*stella-memory-layout:\s*2\s*-->\s*$/mu;
const AREAS_HEADING_RE = /^##\s+areas\b/iu;
const OPEN_HEADING_RE = /^##\s+open\b/iu;
const PREFS_HEADING_RE = /how .*want|preferen|rules/iu;
const STANDING_RULES_HEADING_RE = /^##\s+(?:standing\s+)?rules\b/iu;
const COMMENT_LINE_RE = /^<!--[\s\S]*-->$/u;
const COMPAT_MORE_RE = /^- \(\d+ more lines? in main\.md under "[^"]*"\)$/u;
const SUBTOPICS_HEADING_RE = /^##\s+Sub-topics\b/iu;
const DEFAULT_PREFS_HEADING = "## How the user wants things done";
const MIN_DESCRIPTION = 24;
const MAIN_FILL = 0.98;

export const memoryLayoutOf = (main: string | null | undefined): 1 | 2 =>
  main && MARKER_RE.test(main) ? 2 : 1;

export const isRulesCompatCopy = (text: string | null | undefined): boolean =>
  !!text && firstContentLine(text) === RULES_COMPAT_HEADER;

const firstContentLine = (text: string): string | undefined =>
  text.replace(/\r\n/gu, "\n").split("\n").map((line) => line.trim()).find(Boolean);

const codePoints = (text: string): number => {
  let count = 0;
  for (const _ of text.replace(/<!--[\s\S]*?-->/gu, "")) count += 1;
  return count;
};

const natural = (left: string, right: string): number =>
  left.localeCompare(right, "en", { numeric: true });

const trimBlank = (lines: readonly string[]): string[] => {
  const out = [...lines];
  while (out.length && !out[0]!.trim()) out.shift();
  while (out.length && !out[out.length - 1]!.trim()) out.pop();
  return out;
};

const normalize = (text: string): string => text.replace(/\r\n/gu, "\n");

export type MainSection = { heading: string; kind: "general" | "areas" | "open"; lines: string[] };

export const parseMainMemory = (text: string): { pre: string[]; sections: MainSection[] } => {
  const pre: string[] = [];
  const sections: MainSection[] = [];
  for (const line of normalize(text).split("\n")) {
    if (/^##\s/u.test(line)) {
      const kind = AREAS_HEADING_RE.test(line) ? "areas" : OPEN_HEADING_RE.test(line) ? "open" : "general";
      sections.push({ heading: line, kind, lines: [] });
    } else if (sections.length) sections[sections.length - 1]!.lines.push(line);
    else pre.push(line);
  }
  return { pre, sections };
};

const renderSection = (section: MainSection): string =>
  [section.heading, ...trimBlank(section.lines)].join("\n");

/** main.md without its `## Areas` and `## Open` sections: who the user is and how they want things done. */
export const memoryGeneralPart = (main: string | null | undefined): string => {
  if (!main) return "";
  const { pre, sections } = parseMainMemory(main);
  return [trimBlank(pre).join("\n"), ...sections.filter((section) => section.kind === "general").map(renderSection)]
    .filter((part) => part.trim())
    .join("\n\n");
};

const withoutMarker = (lines: readonly string[]): string[] => lines.filter((line) => !MARKER_RE.test(line));

const prefsHeading = (headings: readonly string[]): string | undefined =>
  headings.find((heading) => STANDING_RULES_HEADING_RE.test(heading)) ??
  headings.find((heading) => PREFS_HEADING_RE.test(heading)) ??
  headings[headings.length - 1];

/** The general section that holds the standing rules: `## Standing rules` when there is one, else the preferences. */
const prefsSection = (sections: MainSection[]): MainSection | undefined => {
  const general = sections.filter((section) => section.kind === "general");
  const heading = prefsHeading(general.map((section) => section.heading));
  return general.find((section) => section.heading === heading);
};

/** Text the way layout-1 readers measure rules.md: HTML comments stripped, trimmed, in code points. */
const oldReaderChars = (text: string): number => {
  let count = 0;
  for (const _ of text.replace(/<!--[\s\S]*?-->/gu, "").replace(/\n{3,}/gu, "\n\n").trim()) count += 1;
  return count;
};

export const hasCurrentRulesCompatMark = (text: string | null | undefined): boolean =>
  !!text && text.includes(RULES_COMPAT_MARK);

/** rules.md as old Stella versions read it: a visible pointer line, then main.md's standing rules section (what a
 *  layout-1 rules.md held), whole bullets up to the 6,000 characters old versions keep, then a line counting any that
 *  did not fit (they stay in main.md, which old versions also read). Ends with the generator's mark. */
export const generateRulesCompat = (main: string): string => {
  const prefs = prefsSection(parseMainMemory(main).sections);
  const lines = prefs ? trimBlank(prefs.lines) : [];
  const blocks: string[][] = [];
  for (const line of lines) {
    if (/^\s/u.test(line) && line.trim() && blocks.length) blocks[blocks.length - 1]!.push(line);
    else blocks.push([line]);
  }
  const render = (kept: readonly string[][], omitted: number) => {
    const body = prefs ? [prefs.heading, ...kept.flat()] : [];
    const heading = prefs?.heading.replace(/^#+\s*/u, "") ?? "";
    if (omitted) body.push(`- (${omitted} more line${omitted === 1 ? "" : "s"} in main.md under "${heading}")`);
    return `${[RULES_COMPAT_HEADER, trimBlank(body).join("\n"), RULES_COMPAT_MARK].filter((part) => part.trim()).join("\n\n")}\n`;
  };
  const bulletsIn = (kept: readonly string[][]) => kept.filter((block) => block[0]!.trim()).length;
  const all = bulletsIn(blocks);
  let kept = blocks;
  while (kept.length && oldReaderChars(render(kept, all - bulletsIn(kept))) > RULES_MEMORY_MAX_CHARS) {
    kept = kept.slice(0, -1);
  }
  return render(kept, all - bulletsIn(kept));
};

const assembleMain = (pre: readonly string[], sections: readonly MainSection[]): string => {
  const parts = [trimBlank(pre).join("\n"), ...sections.map(renderSection)].filter((part) => part.trim());
  return `${parts.join("\n\n")}\n`;
};

const withMarker = (main: string): string =>
  memoryLayoutOf(main) === 2 ? main : `${MEMORY_LAYOUT_MARKER}\n${main.replace(/^\n+/u, "")}`;

/** Keep the layout marker on a main.md write that dropped it. */
export const keepMemoryLayoutMarker = (before: string | null | undefined, after: string): string =>
  memoryLayoutOf(before) === 2 && memoryLayoutOf(after) !== 2 ? withMarker(after) : after;

const lcsKeep = (left: readonly string[], right: readonly string[]): { left: boolean[]; right: boolean[] } => {
  const n = left.length;
  const m = right.length;
  const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i]![j] = left[i] === right[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const keepLeft = new Array<boolean>(n).fill(false);
  const keepRight = new Array<boolean>(m).fill(false);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (left[i] === right[j]) {
      keepLeft[i] = true;
      keepRight[j] = true;
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) i += 1;
    else j += 1;
  }
  return { left: keepLeft, right: keepRight };
};

const contentLines = (text: string): string[] =>
  normalize(text)
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed && trimmed !== RULES_COMPAT_HEADER && !COMMENT_LINE_RE.test(trimmed) && !COMPAT_MORE_RE.test(trimmed);
    });

/** Line indexes of main.md's preferences section (the one `prefsSection` picks). */
const prefsLineIndexes = (lines: readonly string[]): number[] => {
  const headings = lines.filter((line) => /^##\s/u.test(line));
  const general = headings.filter((line) => !AREAS_HEADING_RE.test(line) && !OPEN_HEADING_RE.test(line));
  const prefs = prefsHeading(general);
  const out: number[] = [];
  let inside = false;
  lines.forEach((line, index) => {
    if (/^##\s/u.test(line)) inside = line === prefs;
    else if (inside) out.push(index);
  });
  return out;
};

const appendToPrefs = (main: string, lines: readonly string[]): string => {
  if (!lines.length) return main;
  const { pre, sections } = parseMainMemory(main);
  let prefs = prefsSection(sections);
  if (!prefs) {
    prefs = { heading: DEFAULT_PREFS_HEADING, kind: "general", lines: [] };
    const firstOther = sections.findIndex((section) => section.kind !== "general");
    sections.splice(firstOther < 0 ? sections.length : firstOther, 0, prefs);
  }
  prefs.lines = [...trimBlank(prefs.lines), ...lines];
  return assembleMain(pre, sections);
};

const hasStandingRules = (sections: readonly MainSection[]): boolean =>
  sections.some((section) => section.kind === "general" && STANDING_RULES_HEADING_RE.test(section.heading));

/** Adds legacy rule lines to main.md's `## Standing rules` section, created before the preferences when missing (the
 *  compatibility copy carries that section first). */
const appendToRules = (main: string, lines: readonly string[]): string => {
  if (!lines.length) return main;
  const { pre, sections } = parseMainMemory(main);
  let rules = sections.find((section) => section.kind === "general" && STANDING_RULES_HEADING_RE.test(section.heading));
  if (!rules) {
    rules = { heading: STANDING_RULES_HEADING, kind: "general", lines: [] };
    const prefsAt = sections.findIndex((section) => section.kind === "general" && PREFS_HEADING_RE.test(section.heading));
    const firstOther = sections.findIndex((section) => section.kind !== "general");
    sections.splice(prefsAt >= 0 ? prefsAt : firstOther < 0 ? sections.length : firstOther, 0, rules);
  }
  rules.lines = [...trimBlank(rules.lines), ...lines];
  return assembleMain(pre, sections);
};

export type RulesFold = { main: string; rules: string; added: string[]; removed: string[]; changed: boolean };

/** An older Stella edited the generated rules.md: carry its added lines into main.md's general part (a line already
 *  in main.md is not added twice) and, when it is still the compatibility copy, the preference lines it removed;
 *  then regenerate rules.md from the result. A rules.md without the copy's pointer line is an old one coming back
 *  (another computer, a merge): its lines are added and nothing is removed. */
export const foldLegacyRules = (input: { main: string; rules: string | null; lastGenerated: string | null }): RulesFold => {
  const current = generateRulesCompat(input.main);
  if (input.rules === null || input.rules === current || input.rules === input.lastGenerated) {
    return { main: input.main, rules: current, added: [], removed: [], changed: false };
  }
  const base = contentLines(input.lastGenerated ?? current);
  const incoming = contentLines(input.rules);
  const keep = lcsKeep(base.map((line) => line.trim()), incoming.map((line) => line.trim()));
  const removed = isRulesCompatCopy(input.rules) ? base.filter((_, index) => !keep.left[index]) : [];
  const lines = normalize(input.main).replace(/\n$/u, "").split("\n");
  const removedNow: string[] = [];
  for (const line of removed) {
    if (/^#{1,6}\s/u.test(line.trim())) continue;
    if (incoming.some((other) => other.trim() === line.trim())) continue;
    const at = prefsLineIndexes(lines).find((index) => lines[index]!.trim() === line.trim());
    if (at === undefined) continue;
    lines.splice(at, 1);
    removedNow.push(line);
  }
  const present = new Set(lines.map((line) => line.trim()).filter(Boolean));
  // An old rules.md coming back (not the copy) into a main.md without a standing rules section: its new lines start
  // that section rather than joining the preferences.
  const intoRules = !isRulesCompatCopy(input.rules) && !hasStandingRules(parseMainMemory(input.main).sections);
  const addedNow: string[] = [];
  const tail: string[] = [];
  let anchor: string | undefined;
  incoming.forEach((line, index) => {
    if (keep.right[index]) {
      anchor = line.trim();
      return;
    }
    if (present.has(line.trim())) {
      anchor = line.trim();
      return;
    }
    const at = anchor === undefined || intoRules ? undefined : prefsLineIndexes(lines).find((i) => lines[i]!.trim() === anchor);
    if (at !== undefined && !/^#\s/u.test(lines[at]!.trim())) lines.splice(at + 1, 0, line);
    else tail.push(line);
    present.add(line.trim());
    addedNow.push(line);
    anchor = line.trim();
  });
  const main = keepMemoryLayoutMarker(
    input.main,
    (intoRules ? appendToRules : appendToPrefs)(`${lines.join("\n")}\n`, tail),
  );
  const changed = addedNow.length > 0 || removedNow.length > 0;
  return { main: changed ? main : input.main, rules: generateRulesCompat(changed ? main : input.main), added: addedNow, removed: removedNow, changed };
};

/** A main.md write from an older Stella that dropped preference lines still in the generated rules.md moved them
 *  there (its prompt keeps rules in rules.md): keep them in main.md. */
export const keepRulesOnLegacyMainWrite = (input: {
  before: string | null;
  incoming: string;
  generatedRules: string | null;
}): { main: string; kept: string[] } => {
  if (!input.before || !input.generatedRules) {
    return { main: keepMemoryLayoutMarker(input.before, input.incoming), kept: [] };
  }
  const incoming = new Set(normalize(input.incoming).split("\n").map((line) => line.trim()).filter(Boolean));
  // The copy may hold only the first rules (old versions' cap); the rest of the section was out of that client's view.
  const rules = new Set(
    [...contentLines(input.generatedRules), ...(prefsSection(parseMainMemory(input.before).sections)?.lines ?? [])]
      .map((line) => line.trim())
      .filter(Boolean),
  );
  const kept = memoryGeneralPart(input.before)
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed && !/^#{1,6}\s/u.test(trimmed) && !MARKER_RE.test(trimmed) && !incoming.has(trimmed) && rules.has(trimmed);
    });
  // Lines from before's standing rules section go back into one (created ahead of the preferences when the older
  // client's main.md has none), so the copy keeps leading with them; any others rejoin the preferences.
  const beforeRules = new Set(
    parseMainMemory(input.before)
      .sections.filter((section) => section.kind === "general" && STANDING_RULES_HEADING_RE.test(section.heading))
      .flatMap((section) => section.lines.map((line) => line.trim()))
      .filter(Boolean),
  );
  const toRules = kept.filter((line) => beforeRules.has(line.trim()));
  const toPrefs = kept.filter((line) => !beforeRules.has(line.trim()));
  return { main: keepMemoryLayoutMarker(input.before, appendToRules(appendToPrefs(input.incoming, toPrefs), toRules)), kept };
};

/** A memory the first layout-2 migration moved: the legacy rules.md's lines were appended to the end of main.md's
 *  preferences. Moves exactly those lines (found there, in their rules.md order) into a `## Standing rules` section
 *  placed before the preferences, so the compatibility copy carries them first. Null when there is nothing to move or
 *  main.md already has a standing rules section. */
export const repairStandingRules = (main: string, legacyRules: string | null | undefined): string | null => {
  if (!legacyRules?.trim()) return null;
  const { pre, sections } = parseMainMemory(main);
  const general = sections.filter((section) => section.kind === "general");
  if (general.some((section) => STANDING_RULES_HEADING_RE.test(section.heading))) return null;
  const prefs = prefsSection(sections);
  if (!prefs) return null;
  const source = isRulesCompatCopy(legacyRules)
    ? contentLines(legacyRules).filter((line) => !/^#{1,6}\s/u.test(line.trim()))
    : normalize(legacyRules).split("\n");
  const wanted = new Set(source.map((line) => line.trim()).filter(Boolean));
  const moved: string[] = [];
  const stay: string[] = [];
  for (const line of prefs.lines) {
    const trimmed = line.trim();
    if (trimmed && wanted.has(trimmed)) {
      wanted.delete(trimmed);
      moved.push(line.trimEnd());
    } else stay.push(line);
  }
  if (!moved.length) return null;
  prefs.lines = stay;
  const rulesSection: MainSection = { heading: STANDING_RULES_HEADING, kind: "general", lines: moved };
  sections.splice(sections.indexOf(prefs), 0, rulesSection);
  const kept = sections.filter((section) => section !== prefs || trimBlank(section.lines).length);
  return keepMemoryLayoutMarker(main, assembleMain(pre, kept));
};

type OldIndexItem = { head: string; members: string[]; annotations: string[]; label?: string; raw: string };

const splitParenGroups = (body: string): { kind: "paren" | "ref" | "text"; s: string }[] => {
  const REF = /(?:areas\/)?-?[A-Za-z0-9][\w.…-]*?\.md\b/gu;
  const tokens: { kind: "paren" | "ref" | "text"; s: string }[] = [];
  let text = "";
  const flush = () => {
    if (!text) return;
    let last = 0;
    for (const match of text.matchAll(REF)) {
      if (match.index! > last) tokens.push({ kind: "text", s: text.slice(last, match.index) });
      tokens.push({ kind: "ref", s: match[0] });
      last = match.index! + match[0].length;
    }
    if (last < text.length) tokens.push({ kind: "text", s: text.slice(last) });
    text = "";
  };
  let i = 0;
  while (i < body.length) {
    if (body[i] === "(") {
      flush();
      let depth = 0;
      let j = i;
      for (; j < body.length; j += 1) {
        if (body[j] === "(") depth += 1;
        else if (body[j] === ")" && --depth === 0) break;
      }
      tokens.push({ kind: "paren", s: body.slice(i, j + 1) });
      i = j + 1;
    } else text += body[i++];
  }
  flush();
  return tokens;
};

const expandRange = (token: string): string[] => {
  const range = /^(.*?)(\d+)(?:…|\.\.\.?)(\d+)$/u.exec(token);
  if (!range) return [token];
  const [, base, from, to] = range;
  const out: string[] = [];
  for (let n = Number(from); n <= Number(to) && out.length < 500; n += 1) out.push(`${base}${n}`);
  return out;
};

/** Today's `## Areas` lines, any style the model wrote them in: every file ref becomes an item, and every bit of
 *  text that is not a ref (a description, a parenthetical, a status) is a note on the ref it belongs to. */
const parseOldIndex = (lines: readonly string[], stems: readonly string[]): OldIndexItem[] => {
  const exists = new Set(stems);
  const items: OldIndexItem[] = [];
  const resolve = (token: string, previous: string | undefined): string[] => {
    const bare = token.replace(/^areas\//u, "").replace(/\.md$/u, "");
    const expanded = expandRange(bare);
    if (!bare.startsWith("-")) return expanded;
    return expanded.map((rel) => {
      if (!previous) return rel.slice(1);
      let base = previous;
      for (;;) {
        if (exists.has(base + rel) || !base.includes("-")) return base + rel;
        base = base.slice(0, base.lastIndexOf("-"));
      }
    });
  };
  for (const raw of lines) {
    const body = raw.trim().replace(/^[-*]\s+/u, "");
    if (!body) continue;
    const tokens = splitParenGroups(body);
    const firstRef = tokens.findIndex((token) => token.kind === "ref");
    if (firstRef < 0) continue;
    let label: string | undefined;
    let pendingLead: string | undefined;
    const lead = tokens.slice(0, firstRef).map((token) => token.s).join("").trim();
    if (lead) {
      if (lead.endsWith(":")) label = lead;
      else pendingLead = lead.replace(/[\s,;:]+$/u, "");
    }
    let previous: string | undefined;
    let run: OldIndexItem[] = [];
    let current: OldIndexItem | undefined;
    const note = (text: string, onRun = false) => {
      const cleaned = text.trim().replace(/^[\s,;:—–-]+/u, "").replace(/[\s,;:—–-]+$/u, "").trim();
      if (!cleaned || !current) return;
      for (const item of onRun && run.length > 1 && run.length <= 4 ? run : [current]) item.annotations.push(cleaned);
    };
    for (let k = firstRef; k < tokens.length; k += 1) {
      const token = tokens[k]!;
      if (token.kind === "ref") {
        const resolved = resolve(token.s, previous);
        if (!token.s.replace(/^areas\//u, "").startsWith("-")) previous = resolved[0];
        const between = k > 0 && tokens[k - 1]!.kind === "text" ? tokens[k - 1]!.s.trim() : "";
        const item: OldIndexItem = { head: resolved[0]!, members: resolved.slice(1), annotations: [], ...(label ? { label } : {}), raw };
        items.push(item);
        if (!(between === "," || (current && between === ""))) run = [];
        run.push(item);
        current = item;
        if (pendingLead) {
          item.annotations.push(pendingLead);
          pendingLead = undefined;
        }
      } else if (token.kind === "paren") {
        // A sub-topic count ("(+2)") an earlier layout-2 index carried: derived, so it is dropped.
        if (/^\(\+\d+\)$/u.test(token.s)) continue;
        if (token.s.startsWith("(+")) {
          const inner = token.s.slice(2, -1);
          const colon = inner.search(/:\s/u);
          const refsPart = colon >= 0 ? inner.slice(0, colon) : inner;
          const refItems = refsPart.split(",").map((part) => part.trim()).filter(Boolean);
          if (refItems.every((part) => /^[\w.…-]+(\.md)?$/u.test(part))) {
            for (const part of refItems) {
              const ref = part.endsWith(".md") ? part : `${part}.md`;
              for (const stem of resolve(ref, current?.head)) current?.members.push(stem);
            }
            if (colon >= 0) note(inner.slice(colon + 1));
          } else note(token.s);
        } else note(token.s);
      } else {
        const text = token.s.trim();
        if (text && text !== "," && text !== ";") note(text, text.startsWith(":"));
        if (text.includes(";")) run = [];
      }
    }
  }
  return items;
};

/** stem -> its area. Today's `## Areas` grouping comes first: each file it lists as an item is an area and the files
 *  listed with it are its sub-topics. Any other file goes under the longest such area its name extends
 *  (`<area>-<topic>`), else under the shortest head-file prefix (a file with children `<head>-*`, trailing -<n>
 *  stripped), else it is its own area. Headless groups are never merged. */
export const assignMemoryAreas = (
  stems: readonly string[],
  grouping: readonly { head: string; members: readonly string[] }[] = [],
): Map<string, string> => {
  const set = new Set(stems);
  const out = new Map<string, string>();
  const areas = new Set(grouping.map((item) => item.head).filter((head) => set.has(head)));
  for (const head of areas) out.set(head, head);
  for (const item of grouping) {
    if (!areas.has(item.head)) continue;
    for (const member of item.members) if (set.has(member) && !out.has(member)) out.set(member, item.head);
  }
  const isHead = (prefix: string) => set.has(prefix) && stems.some((other) => other !== prefix && other.startsWith(`${prefix}-`));
  for (const stem of stems) {
    if (out.has(stem)) continue;
    const segments = stem.replace(/-\d+[a-z]?$/u, "").split("-");
    const prefixes = segments.map((_, i) => segments.slice(0, i + 1).join("-")).filter((prefix) => prefix !== stem);
    const known = prefixes.filter((prefix) => areas.has(prefix));
    out.set(stem, known[known.length - 1] ?? prefixes.find(isHead) ?? stem);
  }
  for (const [stem, owner] of out) if (owner !== stem && out.get(owner) !== owner) out.set(stem, out.get(owner)!);
  return out;
};

/** Lines of a file's `## Sub-topics` section, keyed by the file each names. */
export const memorySubtopicLines = (text: string): Map<string, string> => {
  const out = new Map<string, string>();
  let on = false;
  for (const line of normalize(text).split("\n")) {
    if (/^##\s/u.test(line)) on = SUBTOPICS_HEADING_RE.test(line);
    const match = on ? line.match(/^\s*[-*]\s+`?(?:areas\/)?([\w.-]+?\.md)`?/u) : null;
    if (match) out.set(match[1]!, line);
  }
  return out;
};

const withSubtopics = (head: string, lines: readonly string[]): string => {
  const have = memorySubtopicLines(head);
  const add = lines.filter((line) => {
    const match = line.match(/^- ([\w.-]+?\.md)\b/u);
    return !match || !have.has(match[1]!);
  });
  if (!add.length) return head;
  const all = head.replace(/\s+$/u, "").split("\n");
  const at = all.findIndex((line) => SUBTOPICS_HEADING_RE.test(line));
  if (at < 0) return `${all.join("\n")}\n\n${MEMORY_SUBTOPICS_HEADING}\n${add.join("\n")}\n`;
  let end = at + 1;
  while (end < all.length && !/^#{1,2}\s/u.test(all[end]!)) end += 1;
  while (end > at + 1 && !all[end - 1]!.trim()) end -= 1;
  all.splice(end, 0, ...add);
  return `${all.join("\n")}\n`;
};

const firstHeading = (text: string): string | undefined =>
  normalize(text).split("\n").find((line) => /^#\s/u.test(line))?.replace(/^#+\s*/u, "").trim() || undefined;

const humanize = (slug: string): string => slug.replace(/-/gu, " ").replace(/^./u, (c) => c.toUpperCase());

const shortenTo = (text: string, max: number): string => {
  if (codePoints(text) <= max) return text;
  const cut = text.slice(0, max).replace(/\s+\S*$/u, "").replace(/[\s,;:.(–—-]+$/u, "");
  return `${cut || text.slice(0, max)}…`;
};

const fitEvenly = (longest: number, size: (max: number) => number, cap: number): number | null => {
  if (size(longest) <= cap) return longest;
  if (size(MIN_DESCRIPTION) > cap) return null;
  let low = MIN_DESCRIPTION;
  let high = longest;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (size(mid) <= cap) low = mid;
    else high = mid - 1;
  }
  return low;
};

const bare = (note: string): string => (/^\(.*\)$/su.test(note) ? note.slice(1, -1) : note);

export type MemoryLayoutMigration = {
  writes: Record<string, string>;
  deletes: string[];
  manifest: {
    version: typeof MEMORY_LAYOUT_VERSION;
    areas: number;
    subtopicFiles: number;
    rulesLinesFolded: number;
    draftDescriptions: number;
    linesIn: number;
    linesOut: number;
    overLimit: string[];
    mainChars: number;
    mainOverCap: boolean;
  };
};

export type MemoryLayoutLimits = { mainChars: number; fileChars: number };

/** Moves memory to layout 2. `files` maps paths relative to ~/.stella ("memories/main.md") to text. Pure and
 *  deterministic; throws rather than drop a line. rules.md is folded into main.md's preferences and then either
 *  regenerated as the compatibility copy (`rules: "compat"`) or deleted (`rules: "delete"`). Returns null when the
 *  memory is already on layout 2 or holds nothing to move. */
export const migrateMemoryLayout = (
  files: Readonly<Record<string, string>>,
  options: { rules: "compat" | "delete"; limits: MemoryLayoutLimits },
): MemoryLayoutMigration | null => {
  const mainSrc = normalize(files[MAIN_MEMORY_RELATIVE_PATH] ?? "");
  const rulesRaw = files[RULES_MEMORY_RELATIVE_PATH];
  if (memoryLayoutOf(mainSrc) === 2) return null;
  // A compatibility copy is folded too (minus its pointer line and headings): main.md may have lost its lines.
  const rulesSrc = isRulesCompatCopy(rulesRaw) ? contentLines(rulesRaw!).filter((line) => !/^#{1,6}\s/u.test(line.trim()) && !MARKER_RE.test(line)).join("\n") : normalize(rulesRaw ?? "");
  const areaPaths = Object.keys(files)
    .filter((path) => path.startsWith(AREAS_DIR) && path.endsWith(".md") && !path.slice(AREAS_DIR.length).includes("/"))
    .sort();
  if (!mainSrc.trim() && !rulesSrc.trim() && !areaPaths.length) return null;
  const stems = areaPaths.map((path) => path.slice(AREAS_DIR.length, -3));
  const areaText = (stem: string) => normalize(files[`${AREAS_DIR}${stem}.md`] ?? "");
    const { pre, sections } = parseMainMemory(mainSrc);
  const general = sections.filter((section) => section.kind === "general");
  const areasSections = sections.filter((section) => section.kind === "areas");
  const openSections = sections.filter((section) => section.kind === "open");

  const oldLines = areasSections.flatMap((section) => section.lines).filter((line) => line.trim());
  const old = parseOldIndex(oldLines, stems);
  const area = assignMemoryAreas(stems, old);
  const refLines = new Set(old.map((item) => item.raw));
  const keptOldLines = oldLines.filter((line) => !refLines.has(line));
  const areaNotes = new Map<string, string[]>();
  const subNotes = new Map<string, string[]>();
  const labelOf = new Map<string, string>();
  const push = (map: Map<string, string[]>, key: string, value: string) => {
    const list = map.get(key) ?? [];
    if (!list.includes(value)) list.push(value);
    map.set(key, list);
  };
  const stale: string[] = [];
  for (const item of old) {
    const owner = area.get(item.head);
    if (!owner) {
      stale.push(item.annotations.length ? `${item.head}.md: ${item.annotations.map(bare).join("; ")}` : `${item.head}.md`);
      continue;
    }
    for (const n of item.annotations) push(owner === item.head ? areaNotes : subNotes, item.head, n);
    if (item.label && !labelOf.has(owner)) labelOf.set(owner, item.label);
  }
  const areas = [...new Set(stems.map((stem) => area.get(stem)!))];
  const order = new Map<string, number>();
  old.forEach((item, index) => {
    const owner = area.get(item.head);
    if (owner && !order.has(owner)) order.set(owner, index);
  });
  areas.sort((left, right) => (order.get(left) ?? 1e9) - (order.get(right) ?? 1e9) || natural(left, right));
  const subsOf = new Map<string, string[]>();
  for (const stem of stems) {
    const owner = area.get(stem)!;
    if (owner !== stem) subsOf.set(owner, [...(subsOf.get(owner) ?? []), stem].sort(natural));
  }

  let drafts = 0;
  const describe = (stem: string, notes: readonly string[]) => {
    const plain = notes.filter((n) => !/^\(.*\)$/su.test(n));
    const parens = notes.filter((n) => /^\(.*\)$/su.test(n));
    if (plain.length) {
      return { text: [plain.join("; "), ...parens.map((n) => `(${bare(n)})`)].join(" "), draft: false, fixed: true };
    }
    const title = firstHeading(areaText(stem)) ?? humanize(stem);
    return { text: title, draft: true, fixed: false, parens: parens.map(bare).filter((n) => !title.includes(n)) };
  };
  const line = (name: string, prefix: string, stem: string, notes: readonly string[], max: number) => {
    const d = describe(stem, notes);
    const text = d.fixed ? d.text : shortenTo(d.text, max);
    const parens = "parens" in d && d.parens?.length ? ` (${d.parens.join("; ")})` : "";
    return `${prefix}- ${name}: ${text}${parens}${d.draft ? ` ${MEMORY_DRAFT_NOTE}` : ""}`;
  };

  const writes: Record<string, string> = {};
  const overLimit: string[] = [];
  for (const stem of stems) {
    const subs = subsOf.get(stem);
    if (!subs?.length) continue;
    const text = areaText(stem);
    const build = (max: number) => withSubtopics(text, subs.map((sub) => line(`${sub}.md`, "", sub, subNotes.get(sub) ?? [], max)));
    const longest = Math.max(MIN_DESCRIPTION, ...subs.map((sub) => codePoints(describe(sub, []).text)));
    const max = codePoints(text) > options.limits.fileChars
      ? MIN_DESCRIPTION
      : (fitEvenly(longest, (m) => codePoints(build(m)), options.limits.fileChars) ?? MIN_DESCRIPTION);
    const next = build(max);
    if (next !== text) writes[`${AREAS_DIR}${stem}.md`] = next;
    if (codePoints(next) > options.limits.fileChars) overLimit.push(`${AREAS_DIR}${stem}.md`);
  }

  const seen = new Set(mainSrc.split("\n").map((l) => l.trim()).filter(Boolean));
  const ruleLines: string[] = [];
  for (const ruleLine of rulesSrc.split("\n")) {
    const trimmed = ruleLine.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    ruleLines.push(ruleLine.trimEnd());
  }
  if (ruleLines.length) {
    // The legacy rules get their own section ahead of the preferences: the compatibility copy carries it, first.
    let rulesSection = general.find((section) => STANDING_RULES_HEADING_RE.test(section.heading));
    if (!rulesSection) {
      rulesSection = { heading: STANDING_RULES_HEADING, kind: "general", lines: [] };
      const at = general.findIndex((section) => PREFS_HEADING_RE.test(section.heading));
      general.splice(at < 0 ? general.length : at, 0, rulesSection);
    }
    rulesSection.lines = [...trimBlank(rulesSection.lines), ...ruleLines];
  }
  const generalText = [MEMORY_LAYOUT_MARKER, trimBlank(pre).join("\n"), ...general.map(renderSection)].filter((part) => part.trim()).join("\n\n");
  const openText = openSections.length ? openSections.map(renderSection).join("\n\n") : "## Open";
  const areasHeading = areasSections[0]?.heading ?? "## Areas";
  const buildIndex = (max: number) => {
    const out: string[] = [...keptOldLines];
    const unlabelled = areas.filter((a) => !labelOf.has(a));
    const labelled = areas.filter((a) => labelOf.has(a));
    let currentLabel: string | undefined;
    for (const a of [...unlabelled, ...labelled]) {
      const label = labelOf.get(a);
      if (label && label !== currentLabel) {
        out.push(`- ${label}`);
        currentLabel = label;
      }
      out.push(line(`${a}.md`, label ? "  " : "", a, areaNotes.get(a) ?? [], max));
    }
    if (stale.length) out.push("- Listed before but not found:", ...stale.map((s) => `  - ${s}`));
    return out;
  };
  const assemble = (index: readonly string[]) =>
    `${[generalText, [areasHeading, ...index, ...areasSections.slice(1).map((s) => s.heading)].join("\n"), openText].filter((part) => part.trim()).join("\n\n")}\n`;
  const longest = Math.max(MIN_DESCRIPTION, ...areas.map((a) => codePoints(describe(a, []).text)));
  const fit = fitEvenly(longest, (m) => codePoints(assemble(buildIndex(m))), Math.floor(options.limits.mainChars * MAIN_FILL));
  const index = buildIndex(fit ?? MIN_DESCRIPTION);
  const main = assemble(index);
  writes[MAIN_MEMORY_RELATIVE_PATH] = main;
  for (const text of Object.values(writes)) drafts += text.split("\n").filter((l) => l.endsWith(MEMORY_DRAFT_NOTE)).length;
  const deletes: string[] = [];
  if (rulesRaw !== undefined) {
    if (options.rules === "compat") writes[RULES_MEMORY_RELATIVE_PATH] = generateRulesCompat(main);
    else deletes.push(RULES_MEMORY_RELATIVE_PATH);
  }

  const output = new Map<string, string>();
  for (const path of [MAIN_MEMORY_RELATIVE_PATH, ...areaPaths]) {
    const text = writes[path] ?? files[path];
    if (text !== undefined) output.set(path, normalize(text));
  }
  const outLines = new Set<string>();
  let linesOut = 0;
  for (const text of output.values()) {
    for (const l of text.split("\n")) {
      const t = l.trim();
      if (!t) continue;
      outLines.add(t);
      linesOut += 1;
    }
  }
  const all = [...output.values()].join("\n");
  const replaced = new Map<string, string[]>();
  for (const l of oldLines) {
    if (!refLines.has(l)) continue;
    const notes = [...new Set(old.filter((item) => item.raw === l).flatMap((item) => [...item.annotations, ...(item.label ? [item.label] : [])]))];
    replaced.set(l.trim(), notes.map(bare));
  }
  const lost: string[] = [];
  let linesIn = 0;
  const sources: [string, string][] = [[MAIN_MEMORY_RELATIVE_PATH, mainSrc], [RULES_MEMORY_RELATIVE_PATH, rulesSrc], ...areaPaths.map((p): [string, string] => [p, normalize(files[p]!)])];
  for (const [path, text] of sources) {
    for (const l of text.split("\n")) {
      const t = l.trim();
      if (!t) continue;
      linesIn += 1;
      if (outLines.has(t)) continue;
      const notes = replaced.get(t);
      if (notes) {
        const missing = notes.filter((n) => !all.includes(n));
        if (!missing.length) continue;
      }
      lost.push(`${path}: ${t}`);
    }
  }
  for (const a of areas) if (!index.some((l) => l.trim().startsWith(`- ${a}.md`))) lost.push(`${AREAS_DIR}${a}.md: [area missing from ## Areas]`);
  for (const [owner, subs] of subsOf) {
    const listed = memorySubtopicLines(output.get(`${AREAS_DIR}${owner}.md`) ?? "");
    for (const sub of subs) if (!listed.has(`${sub}.md`)) lost.push(`${AREAS_DIR}${sub}.md: [not under ${MEMORY_SUBTOPICS_HEADING} in ${owner}.md]`);
  }
  if (lost.length) throw new Error(`Memory layout migration would lose ${lost.length} line(s); first: ${lost[0]}`);
  return {
    writes,
    deletes,
    manifest: {
      version: MEMORY_LAYOUT_VERSION,
      areas: areas.length,
      subtopicFiles: [...subsOf.values()].reduce((n, subs) => n + subs.length, 0),
      rulesLinesFolded: ruleLines.length,
      draftDescriptions: drafts,
      linesIn,
      linesOut,
      overLimit,
      mainChars: codePoints(main),
      mainOverCap: fit === null,
    },
  };
};