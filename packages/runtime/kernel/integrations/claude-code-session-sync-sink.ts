import type { ClaudeSessionEngine } from "@stella/contracts/backend/claude-sessions";

export type ClaudeSessionCheckpoint = {
  threadId: string;
  conversationId: string;
  sessionId: string;
  engine: ClaudeSessionEngine;
  configDir: string | null;
  cwd: string;
  ownerScope: string;
  final?: boolean;
  journalCursor?: string;
  journalSeq?: number;
  leaseEpoch?: number;
  /** The erase its conversation had been cleaned for; kept from the session's first checkpoint. */
  erasedEpoch?: number;
};

export type RestoredClaudeSession = {
  threadId: string;
  sessionId: string;
  engine: ClaudeSessionEngine;
  cwd: string;
  cliVersion: string;
  replyHashes: ReadonlySet<string>;
};

export type ClaudeSessionSyncSink = {
  accountScope(): string | null;
  noteCheckpoint(checkpoint: ClaudeSessionCheckpoint): void;
  takeRestored(args: {
    threadId: string;
    engine: ClaudeSessionEngine;
  }): RestoredClaudeSession | null;
  consumeRestored(args: { threadId: string; sessionId: string }): void;
  /** The sessions so far hold what was erased from this thread: none is sent or picked up again. */
  forgetThread(threadId: string): void;
  /** Deletes the files on this computer of every session marked so. */
  removeForgotten(): Promise<void>;
  restoreForResume(args: {
    threadId: string;
    configDir: string | null;
    cwd: string;
    atJournalSeq?: number;
  }): Promise<"native" | "rebuild" | "none">;
  prepareLocalResume(args: {
    threadId: string;
    engine: ClaudeSessionEngine;
    configDir: string | null;
    cwd: string;
  }): Promise<boolean>;
};

let activeSink: ClaudeSessionSyncSink | null = null;

export const setClaudeSessionSyncSink = (sink: ClaudeSessionSyncSink | null): void => {
  activeSink = sink;
};

export const claudeSessionSyncSink = (): ClaudeSessionSyncSink | null => activeSink;
