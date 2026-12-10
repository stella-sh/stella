import { randomUUID } from "node:crypto";
import { copyFile, mkdir, open, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const SNAPSHOT_MAX_BYTES = 128 * 1024 * 1024;

export type KeptPath = { path: string; originalPath?: string };

export type KeptPaths = {
  kept: KeptPath[];
  folders: string[];
  unreadable: string[];
};

const snapshotRoot = () =>
  join(process.env.STELLA_DATA_DIR?.trim() || join(homedir(), ".stella"), "cache", "chat-attachments", "attached");

/** A fresh place among the kept attachments for a file made from clipboard data. */
export const keptPathFor = (name: string): string => join(snapshotRoot(), randomUUID(), name);

export const attachedName = (filePath: string): string => filePath.split(/[\\/]/).pop() || filePath;

type Probe = { kind: "file"; size: number } | { kind: "folder" } | { kind: "unreadable" };

const probe = async (filePath: string): Promise<Probe> => {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, "r");
    const info = await handle.stat();
    if (info.isDirectory()) return { kind: "folder" };
    return info.isFile() ? { kind: "file", size: info.size } : { kind: "unreadable" };
  } catch {
    const info = await stat(filePath).catch(() => null);
    return info?.isDirectory() ? { kind: "folder" } : { kind: "unreadable" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
};

const snapshot = async (filePath: string): Promise<KeptPath> => {
  const folder = join(snapshotRoot(), randomUUID());
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const copy = join(folder, attachedName(filePath));
    await copyFile(filePath, copy);
    return { path: copy, originalPath: filePath };
  } catch {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    return { path: filePath };
  }
};

export const keepAttachedPaths = async (paths: readonly string[]): Promise<KeptPaths> => {
  const result: KeptPaths = { kept: [], folders: [], unreadable: [] };
  const probed = await Promise.all(paths.map(async (filePath) => ({ filePath, found: await probe(filePath) })));
  const kept = await Promise.all(
    probed.map(async ({ filePath, found }) => {
      if (found.kind === "folder") {
        result.folders.push(filePath);
        return null;
      }
      if (found.kind === "unreadable") {
        result.unreadable.push(filePath);
        return null;
      }
      return found.size > SNAPSHOT_MAX_BYTES ? { path: filePath } : await snapshot(filePath);
    }),
  );
  result.kept = kept.filter((entry): entry is KeptPath => entry !== null);
  return result;
};
