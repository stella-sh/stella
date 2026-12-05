import { createHash } from "node:crypto";
import path from "node:path";

import {
  MEMORY_MERGE_AGENT_PREFIX,
  memoryFileLimitError,
} from "@stella/node-shared/memory/memory-client.js";

import { memoryPathForFile } from "../memory/memory-sync-note.js";
import { FileChangedError } from "./file-write-lock.js";
import type { ToolContext } from "./types.js";

const MAX_ENTRIES = 2_000;

type Seen = { version: string | null; whole: boolean };

const seen = new Map<string, Seen>();

const sha256 = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

const scopeOf = (context: ToolContext | undefined): string | null => {
  if (!context?.conversationId) return null;
  const agentId = context.agentId?.trim();
  return (
    agentId ||
    `${context.conversationId}:${context.agentType?.trim() || "unknown"}`
  );
};

const keyFor = (
  context: ToolContext | undefined,
  filePath: string,
): { key: string; memoryPath: string } | null => {
  const memoryPath = memoryPathForFile(filePath, context?.stellaDataDir);
  if (!memoryPath) return null;
  const scope = scopeOf(context);
  return scope
    ? { key: `${scope}\u0000${path.resolve(filePath)}`, memoryPath }
    : null;
};

const remember = (key: string, entry: Seen): void => {
  seen.delete(key);
  seen.set(key, entry);
  while (seen.size > MAX_ENTRIES) {
    const oldest = seen.keys().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
};

export const recordMemoryRead = (
  context: ToolContext | undefined,
  filePath: string,
  content: string,
  shownBody: string | null,
): ((deliveredText: string) => void) | undefined => {
  const entry = keyFor(context, filePath);
  if (!entry) return undefined;
  const version = sha256(content);
  remember(entry.key, { version, whole: false });
  if (shownBody === null) return undefined;
  return (deliveredText) => {
    const current = seen.get(entry.key);
    if (current?.version !== version || !deliveredText.includes(shownBody)) return;
    remember(entry.key, { version, whole: true });
  };
};

export const recordMemoryAbsent = (
  context: ToolContext | undefined,
  filePath: string,
): void => {
  const entry = keyFor(context, filePath);
  if (entry) remember(entry.key, { version: null, whole: true });
};

export const isLedgeredMemoryFile = (
  context: ToolContext | undefined,
  filePath: string,
): boolean => keyFor(context, filePath) !== null;

export class MemoryNotReadError extends Error {
  constructor(filePath: string) {
    super(
      `${filePath} is a memory file other agents also change. Read it first, then write the whole file from what you read; nothing was written.`,
    );
    this.name = "MemoryNotReadError";
  }
}

export class MemoryAbsenceNotSeenError extends Error {
  constructor(filePath: string) {
    super(
      `${filePath} is a memory file path you haven't read. Read it first: if it shows the file doesn't exist, create it then; nothing was written.`,
    );
    this.name = "MemoryAbsenceNotSeenError";
  }
}

export class MemoryPartlyReadError extends Error {
  constructor(filePath: string) {
    super(
      `${filePath} is a memory file other agents also change, and your last Read showed only part of it (a line range, cut long lines or hidden values), so writing the whole file could drop what you didn't see. Read the whole file, or change it with Edit; nothing was written.`,
    );
    this.name = "MemoryPartlyReadError";
  }
}

export class MemoryDeletedError extends Error {
  constructor(filePath: string) {
    super(
      `${filePath} is a memory file that was deleted after you read it, so it was erased or moved on purpose. Don't bring back what it held; nothing was written. If a new file is still needed there, Read the path first, then write only new content.`,
    );
    this.name = "MemoryDeletedError";
  }
}

export const assertMemoryRewriteFresh = (
  context: ToolContext | undefined,
  filePath: string,
  current: string | null,
): void => {
  const entry = keyFor(context, filePath);
  if (!entry) return;
  const read = seen.get(entry.key);
  if (current === null) {
    if (read === undefined) throw new MemoryAbsenceNotSeenError(filePath);
    if (read.version !== null) throw new MemoryDeletedError(filePath);
    return;
  }
  if (read === undefined) throw new MemoryNotReadError(filePath);
  if (read.version !== sha256(current)) throw new FileChangedError(filePath);
  if (!read.whole) throw new MemoryPartlyReadError(filePath);
};

export const assertMemoryWriter = (context: ToolContext | undefined, filePath: string): void => {
  if (!context?.agentId?.startsWith(MEMORY_MERGE_AGENT_PREFIX)) return;
  if (!memoryPathForFile(filePath, context.stellaDataDir)) return;
  throw new Error(
    `${filePath} is a memory file, and a memory merge never changes one itself: write the merged file to the path your brief names; nothing was written.`,
  );
};

export const assertMemoryWithinLimit = (
  context: ToolContext | undefined,
  filePath: string,
  before: string | null,
  after: string,
): void => {
  const memoryPath = memoryPathForFile(filePath, context?.stellaDataDir);
  if (!memoryPath) return;
  const error = memoryFileLimitError(memoryPath, before, after);
  if (error) throw new Error(error);
};

export const recordMemoryWrite = (
  context: ToolContext | undefined,
  filePath: string,
  before: string | null,
  after: string,
): void => {
  const entry = keyFor(context, filePath);
  if (!entry) return;
  const read = seen.get(entry.key);
  if (before === null) {
    remember(entry.key, { version: sha256(after), whole: true });
  } else if (read !== undefined && read.version === sha256(before)) {
    remember(entry.key, { version: sha256(after), whole: read.whole });
  } else {
    seen.delete(entry.key);
  }
};

export const recordMemoryDelete = (
  context: ToolContext | undefined,
  filePath: string,
): void => recordMemoryAbsent(context, filePath);
