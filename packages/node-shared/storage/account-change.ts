import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { writePrivateFileSync } from "../shared/private-fs.js";

/**
 * When another account signed in: from then on what appears in the Drive folder isn't the earlier account's. Written by
 * the app at the sign-in itself, read by the Drive sync, which removes it once the folder is the new account's.
 */
export type AccountChange = { at: number; to: string };
const fileOf = (stellaDataDir: string) => path.join(stellaDataDir, "state", "drive-sync", "account-change.json");

export const readAccountChange = (stellaDataDir: string): AccountChange | null => {
  try {
    const { at, to } = JSON.parse(readFileSync(fileOf(stellaDataDir), "utf8")) as Partial<AccountChange>;
    return typeof at === "number" && typeof to === "string" && at <= Date.now() ? { at, to } : null;
  } catch {
    return null;
  }
};
/** The first time counts while the same sign-in is told more than once. */
export const noteAccountChange = (stellaDataDir: string, to: string): void => {
  if (readAccountChange(stellaDataDir)?.to === to) return;
  try {
    writePrivateFileSync(fileOf(stellaDataDir), JSON.stringify({ at: Date.now(), to } satisfies AccountChange));
  } catch (error) {
    console.warn("[account-change] the time of the sign-in could not be noted:", (error as Error).message);
  }
};
export const forgetAccountChange = (stellaDataDir: string): void => rmSync(fileOf(stellaDataDir), { force: true });

/**
 * From an account's sign-out until its last command has ended. What appears in the Drive in that time can be its, so it
 * doesn't go to anyone else who signs in next.
 */
export type SignedOutPeriod = { by: string; from: number; until?: number };
const periodFile = (stellaDataDir: string) => path.join(stellaDataDir, "state", "drive-sync", "signed-out-period.json");

export const readSignedOutPeriod = (stellaDataDir: string): SignedOutPeriod | null => {
  try {
    const { by, from, until } = JSON.parse(readFileSync(periodFile(stellaDataDir), "utf8")) as Partial<SignedOutPeriod>;
    return typeof by === "string" && typeof from === "number" ? { by, from, ...(typeof until === "number" && { until }) } : null;
  } catch {
    return null;
  }
};
const writePeriod = (stellaDataDir: string, period: SignedOutPeriod): void => {
  try {
    writePrivateFileSync(periodFile(stellaDataDir), JSON.stringify(period));
  } catch (error) {
    console.warn("[account-change] the time after the sign-out could not be noted:", (error as Error).message);
  }
};
export const openSignedOutPeriod = (stellaDataDir: string, by: string): void => writePeriod(stellaDataDir, { by, from: Date.now() });
export const closeSignedOutPeriod = (stellaDataDir: string): void => {
  const period = readSignedOutPeriod(stellaDataDir);
  if (period && period.until === undefined) writePeriod(stellaDataDir, { ...period, until: Date.now() });
};
/** Signed in again: all of it goes to that account. Anyone else's sign-in ends the time. */
export const endSignedOutPeriod = (stellaDataDir: string, account: string): void => {
  if (readSignedOutPeriod(stellaDataDir)?.by !== account) return closeSignedOutPeriod(stellaDataDir);
  try {
    rmSync(periodFile(stellaDataDir), { force: true });
  } catch (error) {
    // Still this account's, so it changes nothing for it.
    console.warn("[account-change] the time after the sign-out could not be cleared:", (error as Error).message);
    closeSignedOutPeriod(stellaDataDir);
  }
};
export const inPeriod = (period: SignedOutPeriod, at: number): boolean => at >= period.from && at <= (period.until ?? Number.POSITIVE_INFINITY);
