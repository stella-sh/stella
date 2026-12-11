import fs from "node:fs/promises";
import path from "node:path";
import { isDocumentFolderAsset } from "@stella/contracts/html-relative-assets";
import { extractLocalFileLinkPaths } from "@stella/contracts/local-file-links";
import type { LocalChatEventRecord } from "@stella/node-shared/storage/shared";

export const isPathInside = (candidate: string, base: string): boolean =>
  candidate === base || candidate.startsWith(base.endsWith(path.sep) ? base : base + path.sep);

export const localChatLinkedPaths = (
  events: ReadonlyArray<LocalChatEventRecord>,
): string[] => {
  const paths: string[] = [];
  for (const event of events) {
    const payload = event.payload;
    if (!payload || typeof payload !== "object") continue;
    const text =
      event.type === "assistant_message" && typeof payload.text === "string"
        ? payload.text
        : event.type === "agent-completed" && typeof payload.result === "string"
          ? payload.result
          : "";
    if (text) paths.push(...extractLocalFileLinkPaths(text));
  }
  return paths;
};

export const pathAndAncestors = (requested: string): string[] => {
  const out: string[] = [];
  let current = path.resolve(requested);
  for (;;) {
    out.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return out;
};

const realOrNull = async (target: string): Promise<string | null> =>
  await fs.realpath(target).catch(() => null);

const checkLinkedCandidate = async (
  requestedReal: string,
  linked: string,
): Promise<boolean> => {
  const stats = await fs.lstat(linked).catch(() => null);
  if (!stats || stats.isSymbolicLink()) return false;
  const linkedReal = await realOrNull(linked);
  if (!linkedReal) return false;
  if (stats.isFile()) {
    return requestedReal === linkedReal || isDocumentFolderAsset(linkedReal, requestedReal);
  }
  return stats.isDirectory() && isPathInside(requestedReal, linkedReal);
};

export const linkedPathsGrant = async (
  resolved: string,
  linkedPaths: readonly string[],
): Promise<boolean> => {
  const requestedReal = await realOrNull(resolved);
  if (!requestedReal) return false;
  const unique = [...new Set(linkedPaths.map((entry) => path.resolve(entry)))];
  if (unique.length === 0) return false;

  // Check lexical exact/ancestor/asset matches first so common grants settle in 1–2 syscalls,
  // then check remaining paths (symlinked ancestor cases) in bounded parallel batches.
  const priority: string[] = [];
  const rest: string[] = [];
  for (const linked of unique) {
    if (
      linked === requestedReal ||
      linked === resolved ||
      isPathInside(requestedReal, linked) ||
      isPathInside(resolved, linked) ||
      isDocumentFolderAsset(linked, requestedReal)
    ) {
      priority.push(linked);
    } else {
      rest.push(linked);
    }
  }
  for (const linked of priority) {
    if (await checkLinkedCandidate(requestedReal, linked)) return true;
  }
  const BATCH = 8;
  for (let i = 0; i < rest.length; i += BATCH) {
    const hits = await Promise.all(
      rest.slice(i, i + BATCH).map((linked) => checkLinkedCandidate(requestedReal, linked)),
    );
    if (hits.some(Boolean)) return true;
  }
  return false;
};

