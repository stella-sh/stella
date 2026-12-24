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

/** For all of them together: every chat waits for this. */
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

/** Why the account doesn't have all of a chat: these are never sent by themselves, the others are once it is signed in. */
const STUCK = ["lost", "relayFailed", "dead", "helper"] as const;
export type UnsentReason = (typeof STUCK)[number] | "queued" | "beginning" | "held" | "behind" | "outbox";
const isStuck = (reason: UnsentReason | undefined) => (STUCK as readonly (string | undefined)[]).includes(reason);

/** What of a chat's file its account never got: what `journalMirror` and `agentLogSync` still have to send. */
const holdsUnsent = (file: string): UnsentReason | undefined => {
  if (!existsSync(file)) return undefined;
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
    const turns = mirrorTurnsOf(root);
    if (turns.some((turn) => turn.s === "lost" && !IN_ACCOUNT.has(turn.reason))) return "lost";
    if (root.relayFailed?.length) return "relayFailed";
    if (statesOf<AgentLogState>("stella.agent-log").some(({ owner, state }) => !state.released && goesOn(owner, state.mirrored ?? 0))) return "helper";
    if (
      db
        .query("SELECT 1 FROM submissions WHERE status = 'queued' AND conversation_id = ? AND json_extract(record, '$.type') = 'input' LIMIT 1")
        .get(ROOT_CONVERSATION_ID)
    )
      return "queued";
    if (turns.some((turn) => turn.s === "beginning")) return "beginning";
    if (turns.some((turn) => turn.s === "held")) return "held";
    return goesOn(ROOT_CONVERSATION_ID, root.mirrored ?? 0) ? "behind" : undefined;
  } finally {
    db.close();
  }
};

/** `left`: couldn't be removed, and is tried again at the next start. `unsent`: stays, because the account doesn't have all of it. */
export type ForgottenChats = { gone: string[]; left: string[]; unsent: Record<string, UnsentReason> };

/** Removes the chats `forgetChatsOf` noted. Runs before anything here opens a chat. */
export async function sweepForgottenChats(options: {
  dataDir: string;
  fileName(conversationId: string): string;
  /** What of this chat is still in the app database: "outbox" is being sent, "dead" was given up. */
  waiting(conversationId: string): "outbox" | "dead" | undefined;
  /** Takes the removed chats out of the lists kept beside the files. */
  dropped(conversationIds: readonly string[]): Promise<void>;
  /** What the app database sent for them leaves its file too. */
  eraseSentRows(): void;
  report(error: unknown): void;
}): Promise<ForgottenChats> {
  const result: ForgottenChats = { gone: [], left: [], unsent: {} };
  const directory = path.join(options.dataDir, "agent");
  const ids = await readForgottenChats(options.dataDir);
  if (ids.length === 0) return result;
  const lockedUntil = performance.now() + LOCK_WAIT_MS;
  for (const id of ids) {
    try {
      const name = options.fileName(id);
      const file = path.join(directory, name);
      const unlock = await takeWriterLock(file, Math.max(0, lockedUntil - performance.now()));
      try {
        const inApp = options.waiting(id);
        const inFile = holdsUnsent(file);
        const unsent = isStuck(inFile) ? inFile : (inApp ?? inFile);
        if (unsent) {
          result.unsent[id] = unsent;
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
    if (result.gone.length > 0) {
      try {
        options.eraseSentRows();
      } catch (error) {
        // Their text is still in there: they stay noted, and the next start tries again.
        options.report(error);
        result.left.push(...result.gone.splice(0));
      }
    }
    // Read again: an account may have been noted, or have signed in again, meanwhile.
    const done = new Set([...result.gone, ...Object.keys(result.unsent)]);
    await writeForgottenChats(options.dataDir, (await readForgottenChats(options.dataDir)).filter((id) => !done.has(id)));
  } catch (error) {
    options.report(error);
  }
  console.info("[pi-chat] removed chats of a signed-out account", { gone: result.gone.length, left: result.left.length, unsent: Object.values(result.unsent) });
  return result;
}