import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, renameSync } from "node:fs";
import path from "node:path";
import { writePrivateFileSync } from "@stella/node-shared/shared/private-fs.js";

export const OTHER_ACCOUNT_MESSAGE =
  "This was started from another Stella account. Sign back in to that account to continue it.";

/** Tells the command line which chat it was started from (see `cli-broker-client`). */
export const WORK_CHAT_ENV = "STELLA_CHAT_ID";

export class OtherAccountError extends Error {
  constructor() {
    super(OTHER_ACCOUNT_MESSAGE);
    this.name = "OtherAccountError";
  }
}

/** One tool call, or one request a chat's work makes. `account` is known where it came with the request. */
export type Work = { readonly conversationId?: string; readonly account?: string };

const current = new AsyncLocalStorage<Work | undefined>();

/** Runs something for a chat: a sign-in handed out meanwhile is only the one of the account the chat's work belongs to. */
export const inWorkOf = <T>(conversationId: string | undefined, run: () => T): T =>
  current.run(conversationId ? { conversationId } : undefined, run);

/** Runs something handed over by work of that account. */
export const inWorkAs = <T>(account: string | undefined, run: () => T): T =>
  current.run(account === undefined ? undefined : { account }, run);

/** The same functions, each run for that chat. */
export const workOf = <T extends object>(conversationId: string | undefined, target: T, before?: () => unknown): T =>
  Object.fromEntries(
    Object.entries(target).map(([name, value]) => [
      name,
      typeof value === "function"
        ? async (...args: unknown[]) =>
            await inWorkOf(conversationId, async () => {
              before?.();
              return await (value as (...args: unknown[]) => unknown)(...args);
            })
        : value,
    ]),
  ) as T;

export const currentWorkChat = (): string | undefined => current.getStore()?.conversationId;

/** Which account a token is for, the same after every renewal. Null for a guest: nobody is signed in then. */
export const accountOfToken = (token: string | null | undefined): string | null => {
  try {
    const claims = JSON.parse(Buffer.from(token?.split(".")[1] ?? "", "base64url").toString("utf8")) as {
      sub?: unknown;
      anon?: unknown;
    };
    return typeof claims.sub === "string" && claims.sub && claims.anon !== true ? claims.sub : null;
  } catch {
    return null;
  }
};

let file: string | undefined;
let accounts = new Map<string, string>();
/** Chats with work under way that was started signed out: the first account that signs in is the one it belongs to. */
let waiting = new Set<string>();
/** Chats that got their account that way, not from someone of it writing there. */
let claimed = new Set<string>();
/** When a chat's work last went from one account to another. */
let since = new Map<string, number>();

const waitingFile = () => file && path.join(path.dirname(file), "work-accounts-waiting.json");
/** Only while the file is there and couldn't be read: what is noted meanwhile, added once it can be. Nothing is written until then. */
let unread: Map<string, string | undefined> | undefined;
let unreadSince = 0;
let readAgainAt = 0;
const READ_AGAIN_MS = 250;
const UNREAD_MAX_MS = 5_000;

/** Whose work each chat holds, kept over a restart. A chat that isn't in it uses whoever is signed in. */
export const openWorkAccounts = (dataDir: string): void => {
  const at = path.join(dataDir, "agent", "work-accounts.json");
  if (file === at) return;
  file = at;
  accounts = new Map();
  waiting = new Set();
  claimed = new Set();
  since = new Map();
  try {
    const held = JSON.parse(readFileSync(waitingFile()!, "utf8")) as {
      waiting?: unknown;
      claimed?: unknown;
      since?: unknown;
    } | null;
    const ids = (value: unknown) => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
    waiting = new Set(ids(held?.waiting));
    claimed = new Set(ids(held?.claimed));
    since = new Map(
      Object.entries(held?.since ?? {}).filter((entry): entry is [string, number] => typeof entry[1] === "number"),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[work-accounts] could not be read:", (error as Error).message);
  }
  unread = new Map();
  unreadSince = Date.now();
  readAgainAt = 0;
  read();
};

const read = (): void => {
  if (!file || !unread || Date.now() < readAgainAt) return;
  // After that nobody waits for it any longer: a chat not noted since uses whoever is signed in.
  const givesUp = Date.now() - unreadSince > UNREAD_MAX_MS;
  const later = (what: string, error: unknown) => {
    if (readAgainAt === 0) console.warn(`[work-accounts] could not be ${what}:`, (error as Error).message);
    readAgainAt = Date.now() + READ_AGAIN_MS;
  };
  let text: string | undefined = "{}";
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      if (!givesUp) return later("read", error);
      text = undefined;
    }
  }
  let held: unknown;
  try {
    held = JSON.parse(text ?? "");
  } catch {}
  if (!held || typeof held !== "object" || Array.isArray(held)) {
    const aside = `${file}.unreadable-${Date.now()}`;
    try {
      renameSync(file, aside);
      console.warn(`[work-accounts] ${text === undefined ? "stayed unreadable" : `was damaged (${text.length} bytes)`} and is kept as ${path.basename(aside)}`);
    } catch (error) {
      if (!givesUp) return later("put aside", error);
      console.warn("[work-accounts] stays as it is, and nothing is noted on the disk until the next start:", (error as Error).message);
      file = undefined;
    }
    held = {};
  }
  accounts = new Map(Object.entries(held as object).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const meanwhile = unread;
  unread = undefined;
  for (const [id, account] of meanwhile) {
    if (account === undefined) accounts.delete(id);
    // An account's chat stays that account's. One kept on this computer goes to whoever wrote there last.
    else if (id.startsWith("local_") || !accounts.has(id)) accounts.set(id, account);
  }
  if (meanwhile.size > 0) save();
};

const write = (at: string | undefined, held: unknown) => {
  if (!at) return;
  try {
    writePrivateFileSync(at, JSON.stringify(held));
  } catch (error) {
    // It still holds until the next start.
    console.warn("[work-accounts] could not be written:", (error as Error).message);
  }
};
const save = () => write(file, Object.fromEntries(accounts));
const saveWaiting = () =>
  write(waitingFile(), { waiting: [...waiting], claimed: [...claimed], since: Object.fromEntries(since) });

export const workAccountOf = (conversationId: string): string | undefined => {
  read();
  return (unread ?? accounts).get(conversationId);
};

export const noteWorkAccount = (conversationId: string, account: string | undefined): void => {
  const before = workAccountOf(conversationId);
  const unwaited = account !== undefined && waiting.delete(conversationId);
  const unclaimed = claimed.delete(conversationId);
  const moved = before !== undefined && before !== account;
  if (moved) since.set(conversationId, Date.now());
  if (unwaited || unclaimed || moved) saveWaiting();
  if (unread) {
    unread.set(conversationId, account);
    return;
  }
  if (before === account) return;
  if (account === undefined) accounts.delete(conversationId);
  else accounts.set(conversationId, account);
  save();
};

/** Whether work is under way in a chat nobody has signed in for yet. */
export const noteWorkWaits = (conversationId: string, waits: boolean): void => {
  if (waits && accounts.has(conversationId)) return;
  if (waiting.has(conversationId) === waits) return;
  if (waits) waiting.add(conversationId);
  else waiting.delete(conversationId);
  saveWaiting();
};

/** Called with every new sign-in before anything can use it. */
export const claimWaitingWork = (account: string | null): void => {
  if (account === null || waiting.size === 0) return;
  for (const id of waiting) {
    if (workAccountOf(id) !== undefined) continue;
    (unread ?? accounts).set(id, account);
    claimed.add(id);
  }
  waiting = new Set();
  if (!unread) save();
  saveWaiting();
};

export const workWasClaimed = (conversationId: string): boolean => claimed.has(conversationId);

/** When this chat's work became the account's that has it now. */
export const workAccountSince = (conversationId: string): number => since.get(conversationId) ?? 0;

export const forgetWorkAccounts = (conversationIds: readonly string[]): void => {
  read();
  if (unread) for (const id of conversationIds) unread.set(id, undefined);
  else if (conversationIds.filter((id) => accounts.delete(id)).length > 0) save();
  const held = conversationIds.filter((id) => [waiting.delete(id), claimed.delete(id), since.delete(id)].includes(true));
  if (held.length > 0) saveWaiting();
};

/** The account the running work belongs to, if it was noted. */
export const currentWorkAccount = (): string | undefined => {
  const work = current.getStore();
  if (work?.account !== undefined) return work.account;
  return work?.conversationId === undefined ? undefined : workAccountOf(work.conversationId);
};

/** Whose work it is may be noted, in the file that can't be read right now. */
const unknownYet = (): boolean => {
  const chat = currentWorkChat();
  return chat !== undefined && unread !== undefined && !unread.has(chat);
};

/** Whether this token is another account's than the running work's, or that can't be ruled out yet. Read from the very token that is about to be used. */
export const isOtherAccounts = (token: string | null | undefined, account = currentWorkAccount()): boolean => {
  if (account === undefined && !unknownYet()) return false;
  const signedIn = accountOfToken(token);
  return signedIn !== null && signedIn !== account;
};

/** Every sign-in handed to a tool goes through here. */
export const signInForWork = <T extends { authToken: string } | null>(signIn: T): T => {
  if (signIn && isOtherAccounts(signIn.authToken)) throw new OtherAccountError();
  return signIn;
};