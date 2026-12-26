import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isSpentOneShot, type LocalCronJobRecord } from "@stella/contracts/scheduling";
import { attachedCopyOf, type AttachedCopy } from "./attached-copies.js";

/**
 * "Also remove your chat from this computer": which chats still have to go. Written before the first file goes and read
 * by the runtime as it starts, before it opens any chat, so a removal that was cut short or refused is finished then.
 */
export const forgetChatsFile = (dataDir: string) => path.join(dataDir, "agent", "forget-chats.json");

/** The local chats that go with them, because the account has all of what they hold. Noted once that is proven, before their files go. */
const forgetCopiesFile = (dataDir: string) => path.join(dataDir, "agent", "forget-copies.json");

/** Chats that went, whose reminders already shown are still in local-scheduler.json: the scheduler takes those out. */
const forgetRemindersFile = (dataDir: string) => path.join(dataDir, "agent", "forget-reminders.json");

/** Which of Stella's copies of attachments those chats had, by chat, read from a chat before its file goes. */
export const forgetAttachedFile = (dataDir: string) => path.join(dataDir, "agent", "forget-attached.json");

const isLocal = (conversationId: string) => conversationId.startsWith("local_");

const readJson = async (file: string): Promise<unknown> => {
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch {
    return undefined;
  }
};

const readIds = async (file: string): Promise<string[]> => {
  const ids = await readJson(file);
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id !== "") : [];
};

export const readForgottenChats = async (dataDir: string): Promise<string[]> => (await readIds(forgetChatsFile(dataDir))).filter((id) => !isLocal(id));
export const readForgottenCopies = async (dataDir: string): Promise<string[]> => (await readIds(forgetCopiesFile(dataDir))).filter(isLocal);

export const writeForgottenChats = async (dataDir: string, ids: readonly string[]): Promise<void> => await writeIds(forgetChatsFile(dataDir), ids);
export const writeForgottenCopies = async (dataDir: string, ids: readonly string[]): Promise<void> => await writeIds(forgetCopiesFile(dataDir), ids);

export const readForgottenReminders = async (dataDir: string): Promise<string[]> => await readIds(forgetRemindersFile(dataDir));
export const writeForgottenReminders = async (dataDir: string, ids: readonly string[]): Promise<void> => await writeIds(forgetRemindersFile(dataDir), ids);

/** A schedule on this computer still reports to this chat. Also when that can't be read. */
export const hasSchedule = async (dataDir: string, conversationId: string): Promise<boolean> => {
  try {
    const { cronJobs = [], heartbeats = [] } = JSON.parse(await readFile(path.join(dataDir, "local-scheduler.json"), "utf8")) as {
      cronJobs?: LocalCronJobRecord[];
      heartbeats?: { conversationId?: string }[];
    };
    const jobs = cronJobs.filter((job) => !isSpentOneShot(job));
    // One still to move to the account needs the chat it was made in, to know that it may.
    return jobs.some((job) => job.move?.from === conversationId) || [...jobs, ...heartbeats].some((entry) => entry.conversationId === conversationId);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
};

const writeJson = async (file: string, value: unknown): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  const staging = `${file}.${process.pid}.tmp`;
  await writeFile(staging, JSON.stringify(value));
  await rename(staging, file);
};

const writeIds = async (file: string, ids: readonly string[]): Promise<void> =>
  ids.length === 0 ? await rm(file, { force: true }) : await writeJson(file, ids);

/** `has`: the account has this picture, no smaller than any of its copies, or exactly this file in its Drive. `sentAt`: when its message was written. */
export type LeavingCopy = AttachedCopy & { has?: true; sentAt?: number };
/** `tries`: how many starts have begun to take them away. */
export type ForgottenAttached = { tries: number; chats: Record<string, LeavingCopy[]> };

export const readForgottenAttached = async (dataDir: string): Promise<ForgottenAttached> => {
  const noted = (await readJson(forgetAttachedFile(dataDir))) as { tries?: unknown; chats?: unknown } | null | undefined;
  const chats: ForgottenAttached["chats"] = {};
  for (const [id, list] of Object.entries(noted?.chats ?? {})) {
    chats[id] = (Array.isArray(list) ? list : []).flatMap((value: { has?: unknown; sentAt?: unknown } | null) => {
      const copy = attachedCopyOf(value);
      return copy ? [{ ...copy, ...(value?.has === true ? { has: true as const } : {}), ...(typeof value?.sentAt === "number" ? { sentAt: value.sentAt } : {}) }] : [];
    });
  }
  return { tries: typeof noted?.tries === "number" ? noted.tries : 0, chats };
};
export const writeForgottenAttached = async (dataDir: string, noted: ForgottenAttached): Promise<void> =>
  Object.keys(noted.chats).length === 0 ? await rm(forgetAttachedFile(dataDir), { force: true }) : await writeJson(forgetAttachedFile(dataDir), noted);

type ChatOwners = Record<string, { owner?: unknown; not?: Record<string, unknown> } | null | undefined>;
const readOwners = async (dataDir: string) =>
  ((await readJson(path.join(dataDir, "agent", "owners.json"))) ?? {}) as ChatOwners;

export const ownerOfChat = async (dataDir: string, conversationId: string): Promise<string | undefined> => {
  const owner = (await readOwners(dataDir))[conversationId]?.owner;
  return typeof owner === "string" ? owner : undefined;
};

/**
 * Notes the chats that are certainly `account`'s, except those in `waiting`, which have messages it doesn't have yet.
 * `waiting` and `unsure` count what stays: chats with such messages, and chats here that may be theirs.
 */
export const forgetChatsOf = async (
  dataDir: string,
  account: string | null,
  waiting: readonly string[],
): Promise<{ noted: string[]; waiting: number; unsure: number }> => {
  const directory = path.join(dataDir, "agent");
  const owners = await readOwners(dataDir);
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
  const unknown = (id: string) => typeof owners[id]?.owner !== "string" && !(account && owners[id]?.not?.[account]);
  const here = names.filter((name) => name.endsWith(".sqlite") && !isLocal(name)).map((name) => name.slice(0, -".sqlite".length));
  const stays = new Set(waiting);
  const noted = account ? Object.keys(owners).filter((id) => !isLocal(id) && owners[id]?.owner === account && !stays.has(id)) : [];
  const before = await readForgottenChats(dataDir);
  const after = [...new Set([...before, ...noted])].filter((id) => !stays.has(id));
  if (after.length !== before.length || after.some((id) => !before.includes(id))) await writeForgottenChats(dataDir, after);
  return {
    noted,
    waiting: account ? [...stays].filter((id) => !isLocal(id) && (owners[id]?.owner === account || unknown(id))).length : 0,
    unsure: here.filter((id) => unknown(id) && !stays.has(id)).length,
  };
};

/** `account` signed in again: what is still here of its chats stays. */
export const keepChatsOf = async (dataDir: string, account: string): Promise<void> => {
  const noted = await readForgottenChats(dataDir);
  if (noted.length === 0) return;
  const owners = await readOwners(dataDir);
  const others = noted.filter((id) => owners[id]?.owner !== account);
  if (others.length < noted.length) await writeForgottenChats(dataDir, others);
};