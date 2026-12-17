export type ViewEdit = { oldString: string; newString: string; replaceAll?: boolean };

export type ViewEditsResult = {
  source: string;
  snippets: string[];
  counts: number[];
  authored?: (start: number, end: number) => boolean;
};

export class ViewEditError extends Error {}

const MAX_EDITS = 50;
const SNIPPET_CONTEXT = 2;
const SNIPPET_BUDGET = 3_000;

const pick = (entry: Record<string, unknown>, keys: string[]): unknown => {
  for (const key of keys) if (key in entry) return entry[key];
  return undefined;
};

export function viewEditsOf(raw: unknown): ViewEdit[] {
  const list = typeof raw === "string" ? parseJsonList(raw) : raw;
  if (!Array.isArray(list) || list.length === 0) throw new ViewEditError("edits must be a non-empty list of { oldString, newString }");
  if (list.length > MAX_EDITS) throw new ViewEditError(`edits takes up to ${MAX_EDITS} edits at once; send the whole source instead`);
  return list.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new ViewEditError(`edit ${index + 1} must be { oldString, newString }`);
    const record = entry as Record<string, unknown>;
    const oldString = pick(record, ["oldString", "old_string", "old", "search", "find", "from"]);
    const newString = pick(record, ["newString", "new_string", "new", "replace", "replacement", "to"]);
    if (typeof oldString !== "string") throw new ViewEditError(`edit ${index + 1} needs oldString, the exact text to replace`);
    if (typeof newString !== "string") throw new ViewEditError(`edit ${index + 1} needs newString, the text to put in its place ("" to delete it)`);
    const replaceAll = pick(record, ["replaceAll", "replace_all", "all"]) === true;
    return { oldString, newString, ...(replaceAll ? { replaceAll } : {}) };
  });
}

const parseJsonList = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ViewEditError("edits must be a list of { oldString, newString }");
  }
};

const lineOf = (text: string, index: number): number => {
  let line = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < index; i = text.indexOf("\n", i + 1)) line += 1;
  return line;
};

const numbered = (lines: string[], from: number, to: number): string =>
  lines
    .slice(from - 1, to)
    .map((line, offset) => `${String(from + offset).padStart(4)}  ${line}`)
    .join("\n");

const occurrences = (text: string, search: string): number[] => {
  const found: number[] = [];
  for (let at = text.indexOf(search); at !== -1; at = text.indexOf(search, at + search.length)) found.push(at);
  return found;
};

const closest = (source: string, search: string): string => {
  const lines = source.split("\n");
  const wanted = search.split("\n").map((line) => line.trim()).filter(Boolean);
  if (!wanted.length || !lines.length) return "";
  const first = wanted[0]!;
  const score = (line: string): number => {
    const have = line.trim();
    if (!have) return 0;
    if (have === first) return 1;
    const a = new Set(first.split(/[^\w$]+/u).filter(Boolean));
    const b = new Set(have.split(/[^\w$]+/u).filter(Boolean));
    if (!a.size || !b.size) return 0;
    let shared = 0;
    for (const token of a) if (b.has(token)) shared += 1;
    return 0.8 * (shared / a.size) + 0.2 * (shared / b.size);
  };
  let best = -1;
  let bestScore = 0;
  lines.forEach((line, index) => {
    const value = score(line);
    if (value > bestScore) {
      bestScore = value;
      best = index;
    }
  });
  if (best < 0 || bestScore < 0.5) return "";
  const from = Math.max(1, best + 1 - SNIPPET_CONTEXT);
  const to = Math.min(lines.length, best + 1 + Math.max(wanted.length, 1) + SNIPPET_CONTEXT);
  return numbered(lines, from, to);
};

export function applyViewEdits(source: string, edits: ViewEdit[], trackAuthorship = false): ViewEditsResult {
  // A replacement can shift or straddle any earlier edit. Mirror exactly
  // which code units were supplied this call, independent of snippet ranges.
  let mask = trackAuthorship ? "0".repeat(source.length) : "";
  let text = source;
  const counts: number[] = [];
  let regions: Array<[number, number]> = [];
  edits.forEach((edit, index) => {
    const label = edits.length > 1 ? `edit ${index + 1}` : "the edit";
    if (!edit.oldString) throw new ViewEditError(`${label} has an empty oldString: give the exact text to replace (to start over, send the whole source)`);
    if (edit.oldString === edit.newString) throw new ViewEditError(`${label} changes nothing: oldString and newString are the same`);
    const found = occurrences(text, edit.oldString);
    if (found.length === 0) {
      const near = closest(text, edit.oldString);
      const earlier = index > 0 ? " (after the edits before it)" : "";
      throw new ViewEditError(
        `${label}'s oldString isn't in the view's source${earlier}. It must match exactly, whitespace and quotes included.` +
          (near ? ` The closest part of the source is:\n${near}` : " Read the view's current source again before editing it."),
      );
    }
    if (found.length > 1 && !edit.replaceAll) {
      const lines = [...new Set(found.map((at) => lineOf(text, at)))];
      throw new ViewEditError(
        `${label}'s oldString is in the view's source ${found.length} times (lines ${lines.slice(0, 12).join(", ")}). ` +
          "Add lines around it so it matches once, or set replaceAll to change every one.",
      );
    }
    const delta = edit.newString.length - edit.oldString.length;
    const next: Array<[number, number]> = [];
    let shift = 0;
    let cursor = 0;
    let out = "", nextMask = "";
    for (const at of found) {
      out += text.slice(cursor, at) + edit.newString;
      if (trackAuthorship) nextMask += mask.slice(cursor, at) + "1".repeat(edit.newString.length);
      cursor = at + edit.oldString.length;
      next.push([at + shift, at + shift + edit.newString.length]);
      shift += delta;
    }
    out += text.slice(cursor);
    if (trackAuthorship) mask = nextMask + mask.slice(cursor);
    regions = regions.map(([start, end]) => {
      let moved = 0;
      for (const at of found) if (at < start) moved += delta;
      return [start + moved, Math.max(start + moved, end + moved)];
    });
    regions.push(...next);
    counts.push(found.length);
    text = out;
  });
  return { source: text, snippets: snippetsOf(text, regions), counts,
    ...(trackAuthorship ? { authored: (start: number, end: number) => !mask.slice(start, end).includes("0") } : {}),
  };
}

function snippetsOf(text: string, regions: Array<[number, number]>): string[] {
  const lines = text.split("\n");
  const spans = regions
    .map(([start, end]) => [lineOf(text, start), lineOf(text, Math.max(start, end - 1))] as [number, number])
    .map(([from, to]) => [Math.max(1, from - SNIPPET_CONTEXT), Math.min(lines.length, to + SNIPPET_CONTEXT)] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1] + 1) last[1] = Math.max(last[1], span[1]);
    else merged.push([...span]);
  }
  const out: string[] = [];
  let used = 0;
  for (const [from, to] of merged) {
    const snippet = numbered(lines, from, to);
    if (used + snippet.length > SNIPPET_BUDGET) {
      out.push(`… ${merged.length - out.length} more changed region(s)`);
      break;
    }
    out.push(snippet);
    used += snippet.length;
  }
  return out;
}

export function viewEditsSummary(edited: { counts: number[]; snippets: string[] }): string {
  const places = edited.counts.reduce((sum, count) => sum + count, 0);
  const what = `${edited.counts.length} edit${edited.counts.length === 1 ? "" : "s"}${places > edited.counts.length ? ` (${places} places)` : ""}`;
  return `\nApplied ${what}; the view keeps its saved values. Changed lines now:\n${edited.snippets.join("\n  …\n")}`;
}

export function viewSourceReadout(view: { slug: string; title: string; source: string; kind?: string | null; hasData?: boolean }): string {
  const lines = view.source.split("\n").length;
  const facts = [`${lines} lines`, ...(view.kind ? [view.kind === "app" ? "in Apps" : "in Views"] : []), ...(view.hasData ? ["has data"] : [])];
  return `View "${view.title || view.slug}" (slug "${view.slug}"; ${facts.join(", ")}), its newest source:\n\n\`\`\`tsx\n${view.source}\n\`\`\`\n\nTo change it, call view with this slug and edits copied from it.`;
}
