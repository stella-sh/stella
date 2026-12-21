import { fileKinds, folderOfPath, type FileCategory } from "@stella/contracts/file-categories";
import type { DisplayTabKind } from "./types";
import type { WorkFileEntry } from "./work-files";

export type WorkFileSplit = { everyday: readonly WorkFileEntry[]; other: readonly WorkFileEntry[] };
/** Each entry's type (its filter in Files) and whether it is one a person opens (not code, logs or the like). */
export type WorkFileKind = { category: FileCategory; everyday: boolean };

const KIND_CATEGORY: Partial<Record<DisplayTabKind, FileCategory>> = {
  canvas: "pages",
  url: "pages",
  markdown: "documents",
  pdf: "documents",
  "office-document": "documents",
  "office-spreadsheet": "documents",
  "office-slides": "documents",
  text: "documents",
  image: "images",
  video: "videos",
  audio: "audio",
  "source-diff": "code",
};

const isComputerPath = (path: string): boolean => path.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(path);

const splitCache = new WeakMap<readonly WorkFileEntry[], WorkFileSplit>();
const kindsCache = new WeakMap<readonly WorkFileEntry[], readonly WorkFileKind[]>();

/** One per entry, in order. */
export function workFileKinds(entries: readonly WorkFileEntry[]): readonly WorkFileKind[] {
  const cached = kindsCache.get(entries);
  if (cached) return cached;
  const kinds = fileKinds(
    entries.map((entry) => {
      const name = entry.filePath || entry.title;
      const folder = entry.source === "drive" ? entry.folder : entry.filePath && isComputerPath(entry.filePath) ? folderOfPath(entry.filePath) : null;
      return {
        name,
        folder,
        contentType: entry.source === "drive" ? entry.contentType : null,
        fallback: KIND_CATEGORY[entry.kind] ?? "other",
      };
    }),
  );
  kindsCache.set(entries, kinds);
  return kinds;
}

export function splitWorkFiles(entries: readonly WorkFileEntry[]): WorkFileSplit {
  const cached = splitCache.get(entries);
  if (cached) return cached;
  const kinds = workFileKinds(entries);
  const everyday: WorkFileEntry[] = [];
  const other: WorkFileEntry[] = [];
  entries.forEach((entry, index) => (kinds[index]!.everyday ? everyday : other).push(entry));
  const split = { everyday, other };
  splitCache.set(entries, split);
  return split;
}