import { useSyncExternalStore } from "react";
import { uiState } from "@/platform/ui-state";
import {
  isDisplayTabPayload,
  type DisplayTabPayload,
} from "@stella/contracts/desktop/display-payload";
import type { DisplayTabKind } from "./types";

export type FileEntrySource = "canvas" | "media" | "artifact";

export type FileEntry = {
  source: FileEntrySource;
  id: string;
  kind: DisplayTabKind;
  title: string;
  filePath?: string;
  createdAt: number;
  payload: DisplayTabPayload;
};

const STORAGE_KEY = "stella-display-artifact-file-entries";
const REMOVED_KEY = "stella-display-artifact-file-entries-removed";
const MAX_ARTIFACT_ENTRIES = 200;

const bySource = new Map<FileEntrySource, ReadonlyArray<FileEntry>>();
const listeners = new Set<() => void>();

let snapshot: ReadonlyArray<FileEntry> = [];
let snapshotById = new Map<string, FileEntry>();

const compareEntries = (a: FileEntry, b: FileEntry): number =>
  b.createdAt - a.createdAt || a.id.localeCompare(b.id);

const emit = (): void => {
  const merged = new Map<string, FileEntry>();
  for (const entries of bySource.values()) {
    for (const entry of entries) {
      const existing = merged.get(entry.id);
      if (existing && existing.createdAt >= entry.createdAt) continue;
      merged.set(entry.id, entry);
    }
  }
  snapshotById = merged;
  snapshot = Array.from(merged.values()).sort(compareEntries);
  for (const listener of listeners) listener();
};

const readJsonArray = <T>(key: string): T[] => {
  try {
    const parsed = JSON.parse(uiState.getItem(key) || "[]");
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
};

const writeJsonArray = <T>(key: string, value: ReadonlyArray<T>): void => {
  uiState.setItem(key, JSON.stringify(value));
};

const isPersistedEntry = (entry: unknown): entry is FileEntry => {
  if (!entry || typeof entry !== "object") return false;
  const record = entry as Partial<FileEntry>;
  return (
    typeof record.id === "string" &&
    typeof record.kind === "string" &&
    typeof record.title === "string" &&
    typeof record.createdAt === "number" &&
    isDisplayTabPayload(record.payload)
  );
};

const removedIds = new Set(
  readJsonArray<unknown>(REMOVED_KEY).filter(
    (id): id is string => typeof id === "string",
  ),
);

const persistRemovedIds = (): void =>
  writeJsonArray(REMOVED_KEY, Array.from(removedIds));

const artifactEntries: FileEntry[] = readJsonArray<unknown>(STORAGE_KEY)
  .filter(isPersistedEntry)
  .filter((entry) => !removedIds.has(entry.id))
  .map((entry) => ({ ...entry, source: "artifact" as const }))
  .slice(-MAX_ARTIFACT_ENTRIES);

const artifactEntriesById = new Map(
  artifactEntries.map((entry) => [entry.id, entry]),
);

const persistArtifactEntries = (): void =>
  writeJsonArray(STORAGE_KEY, artifactEntries.slice(-MAX_ARTIFACT_ENTRIES));

const publishArtifactEntries = (): void => {
  bySource.set("artifact", artifactEntries.slice());
  emit();
};

/** Forgets every artifact this device lists (a phone's account change: the next account never sees the last one's files). */
export const forgetArtifactFileEntries = (): void => {
  artifactEntries.length = 0;
  artifactEntriesById.clear();
  removedIds.clear();
  persistArtifactEntries();
  persistRemovedIds();
  publishArtifactEntries();
};

export const setFileEntries = (
  source: FileEntrySource,
  entries: ReadonlyArray<FileEntry>,
): void => {
  if (bySource.get(source) === entries) return;
  bySource.set(source, entries);
  emit();
};

export const recordArtifactFileEntry = (
  entry: Omit<FileEntry, "source">,
): void => {
  const removedCleared = removedIds.delete(entry.id);
  if (removedCleared) persistRemovedIds();
  const existing = artifactEntriesById.get(entry.id);
  if (
    !removedCleared &&
    existing &&
    existing.kind === entry.kind &&
    existing.title === entry.title &&
    existing.filePath === entry.filePath &&
    existing.createdAt === entry.createdAt &&
    existing.payload === entry.payload
  ) {
    return;
  }
  const next: FileEntry = { ...entry, source: "artifact" };
  if (existing) {
    const index = artifactEntries.indexOf(existing);
    if (index >= 0) artifactEntries[index] = next;
    else artifactEntries.push(next);
  } else {
    artifactEntries.push(next);
  }
  artifactEntriesById.set(entry.id, next);
  persistArtifactEntries();
  publishArtifactEntries();
};

export const forgetArtifactFileEntry = (id: string): void => {
  const existing = artifactEntriesById.get(id);
  if (!existing) return;
  artifactEntries.splice(artifactEntries.indexOf(existing), 1);
  artifactEntriesById.delete(id);
  removedIds.add(id);
  persistRemovedIds();
  persistArtifactEntries();
  publishArtifactEntries();
};

/**
 * Drops historical open-file artifact entries whose Drive file or folder was just deleted, so a
 * previously opened file cannot resurface as a ghost row after live deletion.
 */
export const forgetArtifactFileEntriesByDrive = (
  deleted: ReadonlyArray<{ path: string; kind: "file" | "folder" }>,
  owner: string | null,
): void => {
  if (deleted.length === 0) return;
  const toRemove: string[] = [];
  for (const entry of artifactEntries) {
    const entryOwner = entry.payload?.cloudDriveOwner ?? null;
    if (entryOwner !== owner) continue;
    const raw = entry.payload?.cloudDrivePath;
    if (!raw) continue;
    const isFolder = entry.kind === "folder" || entry.payload?.kind === "folder" || raw.endsWith("/");
    const clean = raw.trim().replace(/^\/+/, "").replace(/\/+$/, "");
    const hit = deleted.some((item) =>
      item.kind === "file"
        ? !isFolder && clean === item.path
        : (isFolder && clean === item.path) || clean.startsWith(`${item.path}/`),
    );
    if (hit) toRemove.push(entry.id);
  }
  if (toRemove.length === 0) return;
  for (const id of toRemove) {
    const existing = artifactEntriesById.get(id);
    if (!existing) continue;
    artifactEntries.splice(artifactEntries.indexOf(existing), 1);
    artifactEntriesById.delete(id);
    removedIds.add(id);
  }
  persistRemovedIds();
  persistArtifactEntries();
  publishArtifactEntries();
};

export const getFileEntries = (): ReadonlyArray<FileEntry> => snapshot;

export const getFileEntryById = (id: string): FileEntry | undefined =>
  snapshotById.get(id);

export const subscribeFileEntries = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useFileEntries = (): ReadonlyArray<FileEntry> =>
  useSyncExternalStore(subscribeFileEntries, getFileEntries, getFileEntries);

publishArtifactEntries();
