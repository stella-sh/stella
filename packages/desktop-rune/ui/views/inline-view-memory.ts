// What each inline view (InlineView.tsx) last drew, kept across launches: its height and, for a view tree, the tree
// itself. A chat that opens again (a relaunch, a resume, a catch-up) draws its widgets at once, at their size, from
// here while their runs start again, so nothing stands in for them and nothing jumps when they land.
import { viewSourceHash } from "@stella/views/paths";
import type { ViewChild } from "@stella/views/protocol";

const STORAGE_KEY = "stella-inline-views";
/** How many inline views are remembered (newest first). */
const ENTRIES_MAX = 256;
/** How much of the saved state may be trees (JSON characters, newest first); a tree past it keeps only its height. */
const TREES_BUDGET = 192_000;
/** One tree bigger than this is never saved (it stays in memory for this launch). */
const TREE_MAX = 32_000;
/** Changes are written at most this often, and at once when the app goes to the background. */
const SAVE_MS = 5_000;

type Entry = {
  /** The height the view drew at (its whole inline block). */
  h?: number;
  /** An HTML page's document height (CSS px). */
  c?: number;
  tree?: ViewChild;
  /** Whether `tree` was drawn in the dark theme. */
  dark?: boolean;
  /** The width `tree` was drawn for. */
  w?: number;
  /** Which source drew `tree`. */
  s?: string;
};

export type InlineProblem = { phase: string; message: string; line?: number };

let entries: Map<string, Entry> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function storage(): Storage | null {
  try {
    return (globalThis as { localStorage?: Storage }).localStorage ?? null;
  } catch {
    return null;
  }
}

function load(): Map<string, Entry> {
  if (entries) return entries;
  entries = new Map();
  try {
    const raw = storage()?.getItem(STORAGE_KEY);
    const saved = raw ? (JSON.parse(raw) as unknown) : null;
    if (Array.isArray(saved)) {
      // Saved newest first; the map keeps the newest last.
      for (let i = saved.length - 1; i >= 0; i--) {
        const item = saved[i] as unknown;
        if (!Array.isArray(item) || typeof item[0] !== "string" || !item[1] || typeof item[1] !== "object") continue;
        entries.set(item[0], item[1] as Entry);
      }
    }
  } catch {
    // A broken save is dropped: the views draw as they start.
  }
  if (typeof document !== "undefined") {
    document.addEventListener?.("visibilitychange", () => {
      if (document.visibilityState === "hidden") save();
    });
  }
  return entries;
}

function save(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  const store = storage();
  if (!entries || !store) return;
  const out: Array<[string, Entry]> = [];
  let budget = TREES_BUDGET;
  for (const [path, entry] of [...entries].reverse()) {
    let kept: Entry = entry;
    if (entry.tree) {
      let size = Infinity;
      try {
        size = JSON.stringify(entry.tree).length;
      } catch {
        // Not saveable: its height still is.
      }
      if (size <= TREE_MAX && size <= budget) budget -= size;
      else kept = { ...(entry.h ? { h: entry.h } : {}), ...(entry.c ? { c: entry.c } : {}) };
    }
    if (kept.h || kept.c || kept.tree) out.push([path, kept]);
  }
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(out));
  } catch {
    // Storage full or gone: what is in memory still serves this launch.
  }
}

function update(path: string, change: Partial<Entry>): void {
  const map = load();
  const was = map.get(path);
  const next = { ...was, ...change };
  if (was && was.h === next.h && was.c === next.c && was.tree === next.tree && was.dark === next.dark && was.w === next.w && was.s === next.s) return;
  map.delete(path);
  map.set(path, next);
  if (map.size > ENTRIES_MAX) map.delete(map.keys().next().value!);
  if (!saveTimer) saveTimer = setTimeout(save, SAVE_MS);
}

/** The tree an inline view last drew, when it was drawn in the same theme. */
export function rememberedTree(path: string, dark: boolean): ViewChild | null {
  const entry = load().get(path);
  return entry?.tree && entry.dark === dark ? entry.tree : null;
}

/** The tree this source drew at this width and in this theme, when that is what was last drawn. */
export function drawnTree(path: string, source: string, dark: boolean, w: number): ViewChild | null {
  const entry = load().get(path);
  return entry?.tree && entry.dark === dark && entry.w === w && entry.s === viewSourceHash(source) ? entry.tree : null;
}

export function rememberTree(path: string, tree: ViewChild, dark: boolean, w: number, source: string): void {
  update(path, { tree, dark, w, s: viewSourceHash(source) });
}

/** Sources that never drew, with why; for this launch only, so a later one tries them again. */
const problems = new Map<string, { s: string; problem: InlineProblem }>();

export function rememberProblem(path: string, problem: InlineProblem, source: string): void {
  problems.set(path, { s: viewSourceHash(source), problem });
}

export function rememberedProblem(path: string, source: string): InlineProblem | null {
  const known = problems.get(path);
  return known && known.s === viewSourceHash(source) ? known.problem : null;
}

/** The height an inline view last drew at. */
export function rememberedHeight(path: string): number | null {
  return load().get(path)?.h ?? null;
}

export function rememberHeight(path: string, h: number): void {
  if (h > 0) update(path, { h: Math.round(h) });
}

/** An inline HTML page's last document height (CSS px). */
export function rememberedContent(path: string): number | null {
  return load().get(path)?.c ?? null;
}

export function rememberContent(path: string, c: number): void {
  update(path, { c });
}