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

/**
 * What each agent last saw of each memory file: the version (null: it saw the file missing) and whether it saw
 * all of it. Only a whole view of the current version lets the agent replace the whole file.
 */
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

/**
 * A Read of a memory file. It records the version as seen in part; `shownBody` (the rows the Read rendered for every
 * line, unaltered) makes it whole only once the text the model was given is known to hold all of it.
 */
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

/** A Read that found the memory file missing: the agent may create it from here on. */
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

/**
 * Checks a whole-file replacement of a memory file against the version this agent last read, so a rewrite
 * composed from an old or partial read can't erase a change another writer made since, and a file deleted after
 * the agent read it isn't recreated from that read. Called inside the path's write lock.
 */
export const assertMemoryRewriteFresh = (
  context: ToolContext | undefined,
  filePath: string,
  current: string | null,
): void => {
  const entry = keyFor(context, filePath);
  if (!entry) return;
  const read = seen.get(entry.key);
  if (current === null) {
    // Creating a memory file needs this agent to have seen it missing: a version it read means the file was deleted
    // since, and no record at all (never read, or read before a restart) proves nothing about why it is missing.
    if (read === undefined) throw new MemoryAbsenceNotSeenError(filePath);
    if (read.version !== null) throw new MemoryDeletedError(filePath);
    return;
  }
  if (read === undefined) throw new MemoryNotReadError(filePath);
  if (read.version !== sha256(current)) throw new FileChangedError(filePath);
  if (!read.whole) throw new MemoryPartlyReadError(filePath);
};

/**
 * A memory merge agent writes its merged file beside the saved copies, and the app puts it in place under its own
 * account and erase fence; it never changes a memory file itself, so one that outlives its job changes nothing.
 */
export const assertMemoryWriter = (context: ToolContext | undefined, filePath: string): void => {
  if (!context?.agentId?.startsWith(MEMORY_MERGE_AGENT_PREFIX)) return;
  if (!memoryPathForFile(filePath, context.stellaDataDir)) return;
  throw new Error(
    `${filePath} is a memory file, and a memory merge never changes one itself: write the merged file to the path your brief names; nothing was written.`,
  );
};

/** Refuses a tool write that grows a capped memory file past the memory API's limit. */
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

/**
 * After a tool wrote a memory file: the agent knows the result only when it had seen the version it changed,
 * so an edit made on top of someone else's newer change leaves its next whole-file rewrite needing a fresh Read.
 */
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

/** After a tool deleted a memory file: the agent knows it is gone. */
export const recordMemoryDelete = (
  context: ToolContext | undefined,
  filePath: string,
): void => recordMemoryAbsent(context, filePath);
