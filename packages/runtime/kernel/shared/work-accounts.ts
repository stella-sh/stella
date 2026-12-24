import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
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

/** One tool call, or one request a chat's work makes. */
export type Work = { readonly conversationId: string; refused?: boolean };

const current = new AsyncLocalStorage<Work | undefined>();

/** Runs something for a chat: a sign-in handed out meanwhile is only the one of the account the chat's work belongs to. */
export const inWorkOf = <T>(conversationId: string | undefined, run: (work: Work | undefined) => T): T => {
  const work = conversationId ? { conversationId } : undefined;
  return current.run(work, () => run(work));
};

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

/** Whose work each chat holds, kept over a restart. A chat that isn't in it uses whoever is signed in. */
export const openWorkAccounts = (dataDir: string): void => {
  const at = path.join(dataDir, "agent", "work-accounts.json");
  if (file === at) return;
  file = at;
  accounts = new Map();
  try {
    const held = JSON.parse(readFileSync(at, "utf8")) as unknown;
    if (held && typeof held === "object" && !Array.isArray(held)) {
      accounts = new Map(Object.entries(held).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[work-accounts] could not be read:", (error as Error).message);
  }
};

const save = () => {
  if (!file) return;
  try {
    writePrivateFileSync(file, JSON.stringify(Object.fromEntries(accounts)));
  } catch (error) {
    // It still holds until the next start.
    console.warn("[work-accounts] could not be written:", (error as Error).message);
  }
};

export const workAccountOf = (conversationId: string): string | undefined => accounts.get(conversationId);

export const noteWorkAccount = (conversationId: string, account: string | undefined): void => {
  if (accounts.get(conversationId) === account) return;
  if (account === undefined) accounts.delete(conversationId);
  else accounts.set(conversationId, account);
  save();
};

export const forgetWorkAccounts = (conversationIds: readonly string[]): void => {
  if (conversationIds.filter((id) => accounts.delete(id)).length > 0) save();
};

/** The account the running work belongs to, if it was noted. */
export const currentWorkAccount = (): string | undefined => {
  const chat = currentWorkChat();
  return chat === undefined ? undefined : accounts.get(chat);
};

/** Whether this token is another account's than the running work's. Read from the very token that is about to be used. */
export const isOtherAccounts = (token: string | null | undefined): boolean => {
  const account = currentWorkAccount();
  if (account === undefined) return false;
  const signedIn = accountOfToken(token);
  if (signedIn === null || signedIn === account) return false;
  current.getStore()!.refused = true;
  return true;
};

/** Every sign-in handed to a tool goes through here. */
export const signInForWork = <T extends { authToken: string } | null>(signIn: T): T => {
  if (signIn && isOtherAccounts(signIn.authToken)) throw new OtherAccountError();
  return signIn;
};