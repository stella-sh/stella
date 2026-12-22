import { savedAgeMs } from "@stella/contracts/server-clock";
import { readFileSync, rmSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import path from "node:path";
import { ANTIGRAVITY_APP_DATA_DIR, antigravityAccountEpoch, writeAntigravityJson } from "./antigravity-cli-status.js";
import { antigravityRecentSteps } from "./antigravity-session-fork.js";

/**
 * Google can hold an account until its owner verifies it (403 VALIDATION_REQUIRED). Over ACP the CLI says only
 * "Verification Required"; the page to verify on stays in Google's error, which the CLI keeps with the conversation and
 * in its log (seen on 1.6.1 and 1.6.2).
 */
const VERIFY_LINK = /"validation_url"\s*:\s*("https:\/\/accounts\.google\.com\/(?:[^"\\\s]|\\u[0-9a-f]{4}|\\\/)+")/giu;
const LINK_FRESH_MS = 24 * 60 * 60_000;
const LOG_TAIL_BYTES = 256 * 1024;

const lastLink = (text: string): string | undefined => {
  const quoted = [...text.matchAll(VERIFY_LINK)].at(-1)?.[1];
  if (!quoted) return undefined;
  try {
    const url = new URL(JSON.parse(quoted) as string);
    return url.protocol === "https:" && url.hostname === "accounts.google.com" ? url.href : undefined;
  } catch {
    return undefined;
  }
};

const logTail = async (home: string): Promise<string> => {
  const directory = path.join(home, ANTIGRAVITY_APP_DATA_DIR, "log");
  const newest = (await readdir(directory)).filter((name) => name.startsWith("acp-server-")).sort().at(-1);
  if (!newest) return "";
  const file = await open(path.join(directory, newest));
  try {
    const { size } = await file.stat();
    const length = Math.min(size, LOG_TAIL_BYTES);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
};

// Without a connection the CLI can't load the account's models, and says only that the model is unknown.
const UNREACHED =
  /cloudcode-pa\.googleapis\.com[^\n]*(?:dial tcp|proxyconnect|connection (?:refused|reset)|no such host|network is unreachable|timeout|deadline exceeded|x509|\bEOF\b)/iu;

/** Whether the CLI's own log says it couldn't reach Google. */
export const antigravityCouldNotReachGoogle = async (home: string): Promise<boolean> => {
  try {
    return UNREACHED.test(await logTail(home));
  } catch {
    return false;
  }
};

const recordFile = (home: string): string => path.join(home, "stella-verification.json");

/** Keeps the page Google wants the account verified on, for the button in the chat. */
export const noteAntigravityVerification = async (home: string, conversationHome: string, sessionId: string): Promise<void> => {
  let url: string | undefined;
  try {
    url = lastLink(antigravityRecentSteps(conversationHome, sessionId)) ?? lastLink(await logTail(conversationHome));
  } catch (error) {
    console.warn("[antigravity-cli] couldn't read Google's verification page", { error: String(error) });
  }
  if (url) writeAntigravityJson(recordFile(home), { url, at: Date.now() });
  else clearAntigravityVerification(home);
};

export const clearAntigravityVerification = (home: string): void => rmSync(recordFile(home), { force: true });

export const antigravityVerificationUrl = (home: string): string | undefined => {
  try {
    const saved = JSON.parse(readFileSync(recordFile(home), "utf8")) as { url?: unknown; at?: unknown };
    if (typeof saved.url !== "string" || typeof saved.at !== "number") return undefined;
    return saved.at >= antigravityAccountEpoch(home) && savedAgeMs(saved.at) < LINK_FRESH_MS ? saved.url : undefined;
  } catch {
    return undefined;
  }
};