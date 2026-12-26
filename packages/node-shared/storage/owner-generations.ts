import { readFileSync } from "node:fs";
import path from "node:path";
import { writePrivateFileSync } from "../shared/private-fs.js";

const fileIn = (dataDir: string) => path.join(dataDir, "agent", "owner-generations.json");

const read = (dataDir: string): Record<string, string> => {
  try {
    const value: unknown = JSON.parse(readFileSync(fileIn(dataDir), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, string>) : {};
  } catch {
    return {};
  }
};

const noted = new Map<string, string>();

/**
 * The generation each account had when it was last signed in here. What is written for it while another one is signed in
 * is stamped with that, so it goes up once the account is back, and never after "Delete data" gave it a new one.
 */
export const noteOwnerGeneration = (dataDir: string, account: string, generation: string): void => {
  if (noted.get(account) === generation) return;
  try {
    const all = read(dataDir);
    if (all[account] !== generation) writePrivateFileSync(fileIn(dataDir), JSON.stringify({ ...all, [account]: generation }));
    noted.set(account, generation);
  } catch (error) {
    console.warn("[owner-generations] could not be written:", (error as Error).message);
  }
};

export const lastOwnerGeneration = (dataDir: string, account: string): string | undefined => read(dataDir)[account];

/** At a sign-out that takes the account's chats along. */
export const forgetOwnerGeneration = (dataDir: string, account: string): void => {
  const { [account]: known, ...rest } = read(dataDir);
  noted.delete(account);
  if (known !== undefined) writePrivateFileSync(fileIn(dataDir), JSON.stringify(rest));
};
