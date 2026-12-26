import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { AssistantEntry, ROOT_CONVERSATION_ID, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import { PI_BRAIN_ELSEWHERE_CODE } from "@stella/contracts/turn-plane/pi-brain";
import {
  hasSchedule,
  ownerOfChat,
  readForgottenAttached,
  readForgottenChats,
  readForgottenCopies,
  readForgottenReminders,
  writeForgottenAttached,
  writeForgottenChats,
  writeForgottenCopies,
  writeForgottenReminders,
} from "@stella/node-shared/storage/forget-chats";
import type { AgentLogState } from "../stella/agent-log-sync.ts";
import { mirrorTurnsOf, type JournalSyncState } from "../stella/journal-sync.ts";
import { latestStates, localChatCopy, openChatFile, type LocalChatCopy } from "./account-copy.ts";
import { clearCopies, copiesOfChat, keepCopies } from "./attached-copies.ts";
import { takeWriterLock } from "./writer-lock.ts";

/** Copies made since then without a note of it, up to release 131, were of the one local chat there was. Before, there could be several. */
const ONE_LOCAL_CHAT_SINCE = Date.UTC(2026, 10, 26);
/** For all of them together: every chat waits for this. */
const LOCK_WAIT_MS = 2_000;
/** How many starts try to take away the copies of a chat's attachments. */
const ATTACHED_TRIES = 3;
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
export type UnsentReason = (typeof STUCK)[number] | "running" | "queued" | "beginning" | "held" | "behind" | "outbox" | "copy";
const isStuck = (reason: UnsentReason | undefined) => (STUCK as readonly (string | undefined)[]).includes(reason);

/** What of a chat's file its account never got: what `journalMirror` and `agentLogSync` still have to send. */
const holdsUnsent = (file: string): UnsentReason | undefined => {
  if (!existsSync(file)) return undefined;
  const db = openChatFile(file);
  try {
    const goesOn = (conversationId: number, after: number) =>
      db
        .query(
          `SELECT 1 FROM entries WHERE conversation_id = ? AND id > ?
             AND json_extract(record, '$.kind') IN ('${UserEntry.kind}', '${AssistantEntry.kind}', '${ToolResultEntry.kind}')
             AND json_extract(record, '$.data.journalSeq') IS NULL AND json_extract(record, '$.data.localLog') IS NULL
             AND json_extract(record, '$.data.localOnly') IS NOT 1 LIMIT 1`,
        )
        .get(conversationId, after) !== null;
    const root = latestStates<JournalSyncState>(db, "stella.journal-sync").find(({ owner }) => owner === ROOT_CONVERSATION_ID)?.state ?? {};
    const turns = mirrorTurnsOf(root);
    if (turns.some((turn) => turn.s === "lost" && !IN_ACCOUNT.has(turn.reason))) return "lost";
    if (root.relayFailed?.length) return "relayFailed";
    // Paused by the sign-out: it goes on when the account is back.
    if (db.query("SELECT 1 FROM tasks WHERE status <> 'terminal' LIMIT 1").get() !== null) return "running";
    if (latestStates<AgentLogState>(db, "stella.agent-log").some(({ owner, state }) => !state.released && goesOn(owner, state.mirrored ?? 0))) return "helper";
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

/**
 * `left`: couldn't be removed, and is tried again at the next start. `unsent`: stays, because the account doesn't have all
 * of it ("copy": a local chat that was copied there, and nothing proves that all of it arrived, or a schedule still reports to it). `copies`: local chats that went with the account's chat they are in. `attached`: how many
 * attachments of a chat that went are still here, because a copy of Stella's may be the only one.
 */
export type ForgottenChats = { gone: string[]; left: string[]; unsent: Record<string, UnsentReason>; copies: string[]; attached: Record<string, number> };

/** Removes the chats `forgetChatsOf` noted. Runs before anything here opens a chat. */
export async function sweepForgottenChats(options: {
  dataDir: string;
  fileName(conversationId: string): string;
  /** What of this chat is still in the app database: "outbox" is being sent, "dead" was given up. */
  waiting(conversationId: string): "outbox" | "dead" | undefined;
  /** Takes the removed chats out of the lists kept beside the files. */
  dropped(conversationIds: readonly string[]): Promise<void>;
  /** Nothing opens this local chat any more, and `to`, where it was copied, is on the same server. */
  isCopyLeftOver(conversationId: string, to?: string): boolean;
  /** The server confirmed each of these batches of a local chat copied to `to`. */
  gotBatches(conversationId: string, to: string, batches: number): boolean;
  /** What the app database and the journals of local chats hold of them goes too, out of the files as well. */
  eraseRows(conversationIds: readonly string[]): void;
  report(error: unknown): void;
}): Promise<ForgottenChats> {
  const result: ForgottenChats = { gone: [], left: [], unsent: {}, copies: [], attached: {} };
  const directory = path.join(options.dataDir, "agent");
  const ids = await readForgottenChats(options.dataDir);
  const noted = await readForgottenAttached(options.dataDir);
  const attached = noted.chats;
  if (ids.length === 0 && (await readForgottenCopies(options.dataDir)).length === 0 && Object.keys(attached).length === 0) return result;
  const lockedUntil = performance.now() + LOCK_WAIT_MS;
  /** False: `allowed` said no once nothing else could write in it, and it stays. */
  const removeFiles = async (id: string, allowed: () => boolean): Promise<boolean> => {
    const name = options.fileName(id);
    const file = path.join(directory, name);
    const unlock = await takeWriterLock(file, Math.max(0, lockedUntil - performance.now()));
    try {
      if (!allowed()) return false;
      try {
        // Without the file it was noted before that went.
        const copies = existsSync(file) || !attached[id] ? await copiesOfChat(options.dataDir, id, file, await ownerOfChat(options.dataDir, id)) : [];
        if (copies.length > 0) {
          attached[id] = copies;
          noted.tries = 0;
          await writeForgottenAttached(options.dataDir, noted);
        }
      } catch (error) {
        // The chat goes all the same, and its copies stay.
        options.report(error);
        result.attached[id] = 1;
      }
      for (const target of await filesOf(directory, name)) await rm(target, { recursive: true, force: true });
    } finally {
      unlock();
    }
    for (const suffix of ["", "-lock"]) await rm(`${file}.writer${suffix}`, { force: true });
    return true;
  };
  /**
   * What someone wrote before signing in, copied to a chat that just went: this computer's own copy goes with it. The
   * account's chat stays noted until these are gone too, so a removal cut short comes back to them.
   */
  const removeCopies = async (): Promise<void> => {
    const noted = await readForgottenCopies(options.dataDir);
    // `to` is gone, so nothing handed over still waits for the server. Copies from release 132 don't say that all of it was.
    const arrived = (id: string, copy: LocalChatCopy) =>
      copy.to !== undefined && copy.whole && (copy.handedOver || options.gotBatches(id, copy.to, copy.batches));
    // Without its file it was proven before that went, and only what lies beside it is left.
    const going = new Map<string, string | undefined>(noted.filter((id) => !existsSync(path.join(directory, options.fileName(id)))).map((id) => [id, undefined]));
    for (const name of result.gone.length > 0 ? await readdir(directory) : []) {
      if (!name.startsWith("local_") || !name.endsWith(".sqlite")) continue;
      const id = name.slice(0, -".sqlite".length);
      try {
        const copy = localChatCopy(path.join(directory, name));
        const mayBeCopy = copy.to ? result.gone.includes(copy.to) : copy.messages > 0 && copy.lastAt >= ONE_LOCAL_CHAT_SINCE;
        if (!mayBeCopy || !options.isCopyLeftOver(id, copy.to)) continue;
        if (arrived(id, copy) && !(await hasSchedule(options.dataDir, id))) going.set(id, copy.to);
        else result.unsent[id] = "copy";
      } catch (error) {
        options.report(error);
      }
    }
    if (going.size > 0 || noted.length > 0) await writeForgottenCopies(options.dataDir, [...going.keys()]);
    for (const [id, to] of going) {
      try {
        if (!(await removeFiles(id, () => to === undefined || arrived(id, localChatCopy(path.join(directory, options.fileName(id))))))) {
          going.delete(id);
          await writeForgottenCopies(options.dataDir, [...going.keys()]);
          result.unsent[id] = "copy";
          continue;
        }
        result.copies.push(id);
      } catch (error) {
        options.report(error);
        if (to && result.gone.includes(to)) {
          result.gone.splice(result.gone.indexOf(to), 1);
          result.left.push(to);
        }
      }
    }
  };
  /**
   * Last, when nothing of those chats names their copies any more. What fails stays noted for the next start, but not for
   * ever: something here that can't be read is read again each time.
   */
  const forgetAttached = async (): Promise<void> => {
    if (Object.keys(attached).length === 0) return;
    const isGone = (id: string) => !existsSync(path.join(directory, options.fileName(id)));
    try {
      if (noted.tries >= ATTACHED_TRIES) await keepCopies(options.dataDir, attached, isGone);
      else {
        noted.tries += 1;
        await writeForgottenAttached(options.dataDir, noted);
        Object.assign(result.attached, await clearCopies(options.dataDir, attached, isGone));
      }
      await writeForgottenAttached(options.dataDir, { tries: 0, chats: {} });
    } catch (error) {
      options.report(error);
      for (const [id, copies] of Object.entries(attached)) result.attached[id] = copies.length;
    }
  };
  for (const id of ids) {
    try {
      const removed = await removeFiles(id, () => {
        const inApp = options.waiting(id);
        const inFile = holdsUnsent(path.join(directory, options.fileName(id)));
        const unsent = isStuck(inFile) ? inFile : (inApp ?? inFile);
        if (unsent) result.unsent[id] = unsent;
        return !unsent;
      });
      if (removed) result.gone.push(id);
    } catch (error) {
      options.report(error);
      result.left.push(id);
    }
  }
  try {
    await removeCopies();
    await options.dropped([...result.gone, ...result.copies]);
    if (result.gone.length + result.copies.length > 0) {
      try {
        await writeForgottenReminders(options.dataDir, [...new Set([...(await readForgottenReminders(options.dataDir)), ...result.gone, ...result.copies])]);
        options.eraseRows([...result.gone, ...result.copies]);
        await writeForgottenCopies(options.dataDir, (await readForgottenCopies(options.dataDir)).filter((id) => !result.copies.includes(id)));
        await forgetAttached();
      } catch (error) {
        // Their text is still in there: they stay noted, and the next start tries again.
        options.report(error);
        result.left.push(...result.gone.splice(0));
      }
    }
    else await forgetAttached();
    // Read again: an account may have been noted, or have signed in again, meanwhile.
    const done = new Set([...result.gone, ...Object.keys(result.unsent)]);
    await writeForgottenChats(options.dataDir, (await readForgottenChats(options.dataDir)).filter((id) => !done.has(id)));
  } catch (error) {
    options.report(error);
  }
  console.info("[pi-chat] removed chats of a signed-out account", { gone: result.gone.length, copies: result.copies.length, left: result.left.length, unsent: Object.values(result.unsent), attached: Object.values(result.attached) });
  return result;
}