import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Stella's own copies of what was attached: `attached/<uuid>/<name>`, taken as a file is attached, and
 * `<chat>/<file>`, what a chat's messages were given.
 */
export const attachedCopiesDir = (dataDir: string) => path.join(dataDir, "cache", "chat-attachments");
export const chatCopiesName = (conversationId: string) => conversationId.replace(/[^a-zA-Z0-9_-]/g, "-");
export const chatCopiesDir = (dataDir: string, conversationId: string) => path.join(attachedCopiesDir(dataDir), chatCopiesName(conversationId));

/** Beside a chat's copies: which copies belong to its messages. The chat itself doesn't say it of a picture's `attached` copy. */
export const COPIES_NOTE = ".attached.jsonl";

/** One attachment: its copies, each as `attached/<uuid>` or `<chat>/<file>`, and the file it was attached from. */
export type AttachedCopy = { copies: string[]; from?: string };

const COPY = /chat-attachments\/(?:attached\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})|(?!attached\/)([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-][a-zA-Z0-9._-]*))/g;

/** Backslashes are gone afterwards, however often a Windows path was escaped. */
export const withPlainSlashes = (text: string) => text.replace(/\\+/g, "/");

/** Every copy a text names. A full stop after one ends the sentence. */
export const copiesIn = (text: string): string[] =>
  [...withPlainSlashes(text).matchAll(COPY)].map(([, attached, chat, file]) => (attached ? `attached/${attached}` : `${chat}/${file!.replace(/\.+$/, "")}`));

export const noteAttachedCopies = async (dataDir: string, conversationId: string, attached: readonly AttachedCopy[]): Promise<void> => {
  const lines = attached.filter(({ copies }) => copies.length > 0).map((entry) => `${JSON.stringify(entry)}\n`);
  if (lines.length === 0) return;
  const folder = chatCopiesDir(dataDir, conversationId);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await appendFile(path.join(folder, COPIES_NOTE), lines.join(""), { mode: 0o600 });
};

/** What a note says of one attachment, if it says it right: its copies become paths to delete. */
export const attachedCopyOf = (value: unknown): AttachedCopy | undefined => {
  const { copies, from } = (value ?? {}) as { copies?: unknown; from?: unknown };
  // Named the way `copiesIn` reads them, or it isn't one.
  const named = Array.isArray(copies) ? copies.filter((copy): copy is string => typeof copy === "string" && copiesIn(`chat-attachments/${copy}`)[0] === copy) : [];
  return named.length > 0 ? { copies: named, ...(typeof from === "string" ? { from } : {}) } : undefined;
};

export const readAttachedCopies = async (dataDir: string, folder: string): Promise<AttachedCopy[]> => {
  const text = await readFile(path.join(attachedCopiesDir(dataDir), folder, COPIES_NOTE), "utf8").catch((error: NodeJS.ErrnoException) => {
    // Not a folder: a file the system put beside the chats' folders.
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return "";
    throw error;
  });
  return text.split("\n").flatMap((line) => {
    try {
      return attachedCopyOf(JSON.parse(line)) ?? [];
    } catch {
      return [];
    }
  });
};
