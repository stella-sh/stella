import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { AssistantEntry, ROOT_CONVERSATION_ID, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import { PI_BRAIN_ELSEWHERE_CODE } from "@stella/contracts/turn-plane/pi-brain";
import { readForgottenChats, writeForgottenChats } from "@stella/node-shared/storage/forget-chats";
import type { AgentLogState } from "../stella/agent-log-sync.ts";
import { mirrorTurnsOf, type JournalSyncState } from "../stella/journal-sync.ts";
import { materialize, type Revision } from "./agent-thread-scrub.ts";
import { takeWriterLock } from "./writer-lock.ts";

const LOCK_WAIT_MS = 2_000;
/** The account has these turns although this computer lost them: another one took them on. */
const IN_ACCOUNT = new Set<string>([PI_BRAIN_ELSEWHERE_CODE, "turn_finished"]);

/** Everything that holds a chat's text under `agent/`, its own file first: a removal cut short then finds the rest without it. */
const filesOf = async (directory: string, name: string): Promise<string[]> => {
  const beside = (await readdir(directory)).filter((entry) => entry.startsWith(`${name}-`) || entry.startsWith(`${name}.`));
  const indexes = path.join(directory, "history-index");
  const stem = name.slice(0, -"sqlite".length);
  const indexed = (await readdir(indexes).catch(() => [] as string[])).filter((entry) => entry.startsWith(stem));
  return [
    path.join(directory, name),
    ...beside.filter((entry) => !entry.startsWith(`${name}.writer`)).map((entry) => path.join(directory, entry)),
    path.join(directory, "format-snapshots", name),
    ...indexed.map((entry) => path.join(indexes, entry)),
  ];
};

/** Whether a chat's file holds messages its account never got: what `journalMirror` and `agentLogSync` still have to send. */
const holdsUnsent = (file: string): boolean => {
  if (!existsSync(file)) return false;
  const db = new Database(file, { readonly: true, create: false });
  try {
    const statesOf = <T>(kind: string) =>
      db
        .query<{ id: number; owner: number }, [string, string]>(
          "SELECT id, owner_id AS owner FROM documents WHERE kind IN (?, ?) AND scope_kind = 'conversation' AND retired_at IS NULL",
        )
        .all(kind, JSON.stringify(kind))
        .map(({ id, owner }) => ({
          owner,
          state: (materialize(
            db
              .query<Revision, [number]>("SELECT document_id, seq, kind, version, content FROM document_revisions WHERE document_id = ? ORDER BY seq")
              .all(id),
          ) ?? {}) as T,
        }));
    const goesOn = (conversationId: number, after: number) =>
      db
        .query(
          `SELECT 1 FROM entries WHERE conversation_id = ? AND id > ?
             AND json_extract(record, '$.kind') IN ('${UserEntry.kind}', '${AssistantEntry.kind}', '${ToolResultEntry.kind}')
             AND json_extract(record, '$.data.journalSeq') IS NULL AND json_extract(record, '$.data.localLog') IS NULL
             AND json_extract(record, '$.data.localOnly') IS NOT 1 LIMIT 1`,
        )
        .get(conversationId, after) !== null;
    const root = statesOf<JournalSyncState>("stella.journal-sync").find(({ owner }) => owner === ROOT_CONVERSATION_ID)?.state ?? {};
    return (
      (root.relayFailed?.length ?? 0) > 0 ||
      mirrorTurnsOf(root).some(
        (turn) => turn.s === "beginning" || turn.s === "held" || (turn.s === "lost" && !IN_ACCOUNT.has(turn.reason)),
      ) ||
      goesOn(ROOT_CONVERSATION_ID, root.mirrored ?? 0) ||
      statesOf<AgentLogState>("stella.agent-log").some(({ owner, state }) => !state.released && goesOn(owner, state.mirrored ?? 0))
    );
  } finally {
    db.close();
  }
};

/** `left`: couldn't be removed, and is tried again at the next start. `unsent`: stays, because the account doesn't have all of it. */
export type ForgottenChats = { gone: string[]; left: string[]; unsent: string[] };

/** Removes the chats `forgetChatsOf` noted. Runs before anything here opens a chat. */
export async function sweepForgottenChats(options: {
  dataDir: string;
  fileName(conversationId: string): string;
  /** Whether something of this chat still waits in the app database to be sent. */
  waiting(conversationId: string): boolean;
  /** Takes the removed chats out of the lists kept beside the files. */
  dropped(conversationIds: readonly string[]): Promise<void>;
  report(error: unknown): void;
}): Promise<ForgottenChats> {
  const result: ForgottenChats = { gone: [], left: [], unsent: [] };
  const directory = path.join(options.dataDir, "agent");
  const ids = await readForgottenChats(options.dataDir);
  if (ids.length === 0) return result;
  for (const id of ids) {
    try {
      const name = options.fileName(id);
      const file = path.join(directory, name);
      const unlock = await takeWriterLock(file, LOCK_WAIT_MS);
      try {
        if (options.waiting(id) || holdsUnsent(file)) {
          result.unsent.push(id);
          continue;
        }
        for (const target of await filesOf(directory, name)) await rm(target, { recursive: true, force: true });
      } finally {
        unlock();
      }
      for (const suffix of ["", "-lock"]) await rm(`${file}.writer${suffix}`, { force: true });
      result.gone.push(id);
    } catch (error) {
      options.report(error);
      result.left.push(id);
    }
  }
  try {
    await options.dropped(result.gone);
    await writeForgottenChats(options.dataDir, result.left);
  } catch (error) {
    options.report(error);
  }
  console.info("[pi-chat] removed chats of a signed-out account", { gone: result.gone.length, left: result.left.length, unsent: result.unsent.length });
  return result;
}