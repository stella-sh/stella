import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** What a chat's files are named after. */
export const chatFileStem = (conversationId: string): string => {
  const safe = conversationId.replace(/[^A-Za-z0-9_.-]/g, "_");
  if (!safe || safe.startsWith(".")) throw new Error(`Invalid conversation id: ${conversationId}`);
  return safe;
};

/** Whose work is under way in each chat kept on this computer only. */
export const localWorkDir = (dataDir: string) => path.join(dataDir, "agent", "local-work");

const hasLocalWorkNotes = (dataDir: string): boolean => {
  try {
    return readdirSync(localWorkDir(dataDir)).length > 0;
  } catch {
    return false;
  }
};

/** One of the lists the schedules read: "damaged" also when it can't be read or isn't a list of its kind. */
const listState = (dataDir: string, name: string, array: boolean): "empty" | "filled" | "damaged" => {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path.join(dataDir, "agent", name), "utf8"));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "empty" : "damaged";
  }
  if (!value || typeof value !== "object" || Array.isArray(value) !== array) return "damaged";
  return Object.keys(value).length > 0 ? "filled" : "empty";
};

/**
 * Whether a start has to load the chats: work is under way, a note was left behind, or one of the lists the schedules
 * read is damaged. Nothing else would put those right, and the schedules would wait for good.
 */
export const chatsNeedStart = (dataDir: string): boolean =>
  listState(dataDir, "active.json", true) !== "empty" || listState(dataDir, "owners.json", false) === "damaged" || hasLocalWorkNotes(dataDir);
