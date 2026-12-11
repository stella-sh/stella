// What each inline view (a ```view block in a reply) last drew, kept across launches: its tree (per theme) and
// the height it took. A chat that opens again, resumes or catches up draws its widgets at once, at their size,
// while their runs restart; a block that never drew yet holds empty space instead of a placeholder.
// Held in memory, loaded once from AsyncStorage at start, written back at most every 5 s and when the app leaves.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { AppState } from "react-native";
import type { ViewChild } from "@stella/views/protocol";

const STORAGE_KEY = "stella.inlineViewMemory.v1";
/** How many inline views' trees and heights are kept (newest first out of the map's insertion order). */
const MAX_ENTRIES = 96;
/** A tree larger than this (serialized) is kept for this launch only, not written to storage. */
const MAX_STORED_TREE_CHARS = 48_000;
const WRITE_EVERY_MS = 5_000;

type Entry = { tree?: ViewChild; dark?: boolean; h?: number };

const entries = new Map<string, Entry>();
let loaded = false;
let dirty = false;
let timer: ReturnType<typeof setTimeout> | null = null;

function touch(filePath: string, update: (entry: Entry) => Entry): void {
  const prior = entries.get(filePath) ?? {};
  entries.delete(filePath);
  entries.set(filePath, update(prior));
  while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!);
  dirty = true;
  if (!timer) timer = setTimeout(flush, WRITE_EVERY_MS);
}

function flush(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!dirty || !loaded) return;
  dirty = false;
  const out: [string, Entry][] = [];
  for (const [path, entry] of entries) {
    const tree = entry.tree && JSON.stringify(entry.tree).length <= MAX_STORED_TREE_CHARS ? entry.tree : undefined;
    out.push([path, { ...(tree ? { tree, dark: entry.dark } : {}), ...(entry.h ? { h: entry.h } : {}) }]);
  }
  AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(out)).catch(() => undefined);
}

/** Loads what earlier launches kept; called once at start. What this launch drew already wins over it. */
export function loadInlineViewMemory(): void {
  if (loaded) return;
  AsyncStorage.getItem(STORAGE_KEY)
    .then((raw) => {
      if (raw) {
        const stored = JSON.parse(raw) as [string, Entry][];
        const fresh = new Map(entries);
        entries.clear();
        for (const [path, entry] of Array.isArray(stored) ? stored : []) {
          if (typeof path === "string" && entry && typeof entry === "object") entries.set(path, entry);
        }
        for (const [path, entry] of fresh) {
          entries.delete(path);
          entries.set(path, { ...entries.get(path), ...entry });
        }
        while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!);
      }
    })
    .catch(() => undefined)
    .finally(() => {
      loaded = true;
    });
  AppState.addEventListener("change", (state) => {
    if (state !== "active") flush();
  });
}

export function rememberTree(filePath: string, tree: ViewChild, dark: boolean): void {
  if (entries.get(filePath)?.tree === tree) return;
  touch(filePath, (entry) => ({ ...entry, tree, dark }));
}

/** The tree this view last drew in the same theme, or null. */
export function rememberedTree(filePath: string, dark: boolean): ViewChild | null {
  const entry = entries.get(filePath);
  return entry?.tree && entry.dark === dark ? entry.tree : null;
}

export function rememberHeight(filePath: string, h: number): void {
  const rounded = Math.round(h);
  if (!(rounded > 0) || entries.get(filePath)?.h === rounded) return;
  touch(filePath, (entry) => ({ ...entry, h: rounded }));
}

export function rememberedHeight(filePath: string): number | null {
  return entries.get(filePath)?.h ?? null;
}
loadInlineViewMemory();
