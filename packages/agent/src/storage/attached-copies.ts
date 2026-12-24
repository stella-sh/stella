import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { lstat, open, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ROOT_CONVERSATION_ID, UserEntry } from "@earendil-works/pi-durable";
import { piUserView, type PiUserMessage } from "@stella/contracts/pi-chat";
import {
  attachedCopiesDir,
  chatCopiesName,
  COPIES_NOTE,
  copiesIn,
  readAttachedCopies,
  withPlainSlashes,
  type AttachedCopy,
} from "@stella/node-shared/storage/attached-copies";
import type { LeavingCopy } from "@stella/node-shared/storage/forget-chats";
import { openChatFile } from "./account-copy.ts";

const QUOTED = String.raw`("(?:[^"\\]|\\.)*")`;
/** What `attachmentNotice` (runtime/worker/server/pi-chat-input.ts) tells the model of an attachment. */
const NOTICE = new RegExp(String.raw`^The user attached (a file|an image): .*? (?:available|saved) locally at ${QUOTED}(?:.*? attached it from ${QUOTED})?`);
const DATA_URL = /^data:[^;,]+;base64,(.+)$/s;

/** Long side first, so a picture stored turned compares like the one that is shown. */
const sidesOf = async (picture: Uint8Array): Promise<[number, number] | undefined> => {
  try {
    const { width, height } = await new Bun.Image(picture).metadata();
    return width > 0 && height > 0 ? [Math.max(width, height), Math.min(width, height)] : undefined;
  } catch {
    return undefined;
  }
};

/** A copy as a file: the one in an `attached` folder, which holds just that. Links aren't followed. */
const fileOf = async (dataDir: string, copy: string): Promise<string | undefined> => {
  const at = path.join(attachedCopiesDir(dataDir), copy);
  const info = await lstat(at).catch(() => undefined);
  if (!copy.startsWith("attached/")) return info?.isFile() ? at : undefined;
  const names = info?.isDirectory() ? await readdir(at) : [];
  const file = path.join(at, names[0] ?? "");
  return names.length === 1 && (await lstat(file)).isFile() ? file : undefined;
};

const hasNoSmaller = async (dataDir: string, copies: readonly string[], sent: string | undefined): Promise<boolean> => {
  const data = DATA_URL.exec(sent ?? "")?.[1];
  const there = data ? await sidesOf(Buffer.from(data, "base64")) : undefined;
  if (!there) return false;
  for (const copy of copies) {
    const file = await fileOf(dataDir, copy);
    if (!file) continue;
    const here = await sidesOf(await readFile(file));
    if (!here || here[0] > there[0] || here[1] > there[1]) return false;
  }
  return true;
};

/**
 * The copies that belong to a chat, read from its file and from the note beside them, before the file goes. Its account
 * confirmed every message in it by then. Of a picture it got what the message shows, of a file only the name.
 */
export const copiesOfChat = async (dataDir: string, conversationId: string, chatFile: string): Promise<LeavingCopy[]> => {
  const own = chatCopiesName(conversationId);
  const found: Array<AttachedCopy & { sent?: string }> = await readAttachedCopies(dataDir, own);
  const add = (copy: string, from?: string, sent?: string) => {
    const known = found.find(({ copies }) => copies.includes(copy));
    if (!known) found.push({ copies: [copy], ...(from ? { from } : {}), ...(sent ? { sent } : {}) });
    else Object.assign(known, !known.from && from ? { from } : {}, sent ? { sent } : {});
  };
  if (existsSync(chatFile)) {
    const db = openChatFile(chatFile);
    try {
      for (const { record } of db
        .query<{ record: string }, [number]>(
          `SELECT record FROM entries WHERE conversation_id = ? AND json_extract(record, '$.kind') = '${UserEntry.kind}' AND instr(record, 'chat-attachments') > 0`,
        )
        .iterate(ROOT_CONVERSATION_ID)) {
        const entry = JSON.parse(record) as { model?: PiUserMessage[]; data?: { localOnly?: unknown } };
        const message = entry.model?.[0];
        if (message?.role !== "user" || typeof message.content === "string") continue;
        const shown = piUserView(message).display?.attachments ?? [];
        const told = message.content.flatMap((part) => (part.type === "text" && part.stella?.hidden ? part.text.split("\n") : [])).flatMap((line) => {
          const [, kind, at, from] = NOTICE.exec(line) ?? [];
          const copy = at ? copiesIn(JSON.parse(at) as string)[0] : undefined;
          return copy ? [{ copy, picture: kind === "an image", from: from ? (JSON.parse(from) as string) : undefined }] : [];
        });
        const pictures = shown.filter(({ kind }) => kind === "image");
        // Both are in the order they were attached. One that couldn't be read is missing in only one of them.
        const matched = entry.data?.localOnly !== true && told.filter(({ picture }) => picture).length === pictures.length;
        let at = 0;
        for (const { copy, picture, from } of told) add(copy, from, picture && matched ? pictures[at++]?.url : undefined);
        for (const { path: shownPath } of shown) for (const copy of copiesIn(shownPath ?? "")) add(copy);
      }
    } finally {
      db.close();
    }
  }
  // Whatever else is in its folder is its own too, but nothing says what it was made from.
  for (const name of await readdir(path.join(attachedCopiesDir(dataDir), own)).catch(() => [] as string[])) if (!name.startsWith(".")) add(`${own}/${name}`);
  const leaving: LeavingCopy[] = [];
  for (const { sent, ...copy } of found) leaving.push({ ...copy, ...((await hasNoSmaller(dataDir, copy.copies, sent)) ? { has: true as const } : {}) });
  return leaving;
};

const isInside = (child: string, parent: string): boolean => {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

const TEMPORARY = process.platform === "win32" ? [] : ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp", "/private/var/folders", "/dev/shm", "/run"];

/** macOS asks the person before an app reads in these, unless it has Full Disk Access. Opening this database says which, silently. */
const macAsksFor = async (file: string): Promise<boolean> => {
  if (process.platform !== "darwin") return false;
  const home = os.homedir();
  const asks = ["Desktop", "Documents", "Downloads", "Library", "Pictures", "Movies", "Music"].some((name) => isInside(file, path.join(home, name)));
  if (!asks) return false;
  const database = await open("/Library/Application Support/com.apple.TCC/TCC.db", "r").catch(() => undefined);
  await database?.close();
  return database === undefined;
};

/** The person's own file, if it can be read without asking anyone and is there to stay. */
const originalAt = async (dataDir: string, from: string) => {
  if (!path.isAbsolute(from)) return undefined;
  const info = await lstat(from);
  const file = await realpath(from);
  const own = await realpath(dataDir);
  // Another volume may be unplugged. A file without blocks or permissions is one whose content is only online.
  if (!info.isFile() || info.dev !== (await stat(own)).dev || (info.size > 0 && info.blocks === 0) || (info.mode & 0o777) === 0) return undefined;
  if (isInside(file, own) || isInside(file, path.join(os.homedir(), ".stella"))) return undefined;
  if ([await realpath(os.tmpdir()), ...TEMPORARY].some((folder) => isInside(file, folder)) || (await macAsksFor(file))) return undefined;
  return { file, size: info.size };
};

const CHUNK = 1024 * 1024;
const sameContent = async (left: string, right: string): Promise<boolean> => {
  const [{ size }, other] = [await stat(left), await stat(right)];
  if (size !== other.size) return false;
  const [a, b] = [await open(left, "r"), await open(right, "r").catch(() => undefined)];
  try {
    if (!b) return false;
    const [x, y] = [Buffer.alloc(CHUNK), Buffer.alloc(CHUNK)];
    let at = 0;
    while (at < size) {
      const wanted = Math.min(CHUNK, size - at);
      if ((await a.read(x, 0, wanted, at)).bytesRead !== wanted || (await b.read(y, 0, wanted, at)).bytesRead !== wanted) return false;
      if (!x.subarray(0, wanted).equals(y.subarray(0, wanted))) return false;
      at += wanted;
    }
    return true;
  } finally {
    await a.close();
    await b?.close();
  }
};

/**
 * Whether deleting these copies of one attachment loses nothing for good: the account has the picture, or the file it was
 * attached from is still in its place with the same content. A copy Stella made smaller goes with the one it was made from.
 */
const nothingIsLost = async (dataDir: string, { copies, from, has }: LeavingCopy): Promise<boolean> => {
  if (has) return true;
  try {
    const original = from ? await originalAt(dataDir, from) : undefined;
    if (!original) return false;
    const files = (await Promise.all(copies.map((copy) => fileOf(dataDir, copy)))).filter((file) => file !== undefined);
    const taken = copies.findIndex((copy) => copy.startsWith("attached/"));
    const first = taken < 0 ? undefined : await fileOf(dataDir, copies[taken]!);
    if (first) return await sameContent(original.file, first);
    for (const file of files) if (!(await sameContent(original.file, file))) return false;
    return true;
  } catch {
    return false;
  }
};

/** Everything on this computer that may still need a copy: what it names, and which of `paths` it says something was attached from. */
const usedElsewhere = async (dataDir: string, gone: (folder: string) => boolean, paths: readonly string[]): Promise<{ copies: Set<string>; from: Set<string> }> => {
  const copies = new Set<string>();
  const from = new Set<string>();
  const wanted = paths.map((file) => [file, withPlainSlashes(file)] as const);
  const read = (text: string) => {
    for (const copy of copiesIn(text)) copies.add(copy);
    const plain = wanted.length > 0 ? withPlainSlashes(text) : "";
    for (const [file, named] of wanted) if (plain.includes(named)) from.add(file);
  };
  const readDatabase = (file: string) => {
    const db = new Database(file, { readwrite: true, create: false });
    try {
      db.run("PRAGMA query_only = ON");
      const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%'").all();
      const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
      for (const { name } of tables) {
        for (const { name: column } of db.query<{ name: string }, []>(`PRAGMA table_info(${quoted(name)})`).all()) {
          const cell = `CAST(${quoted(column)} AS TEXT)`;
          for (const { text } of db
            .query<{ text: string }, []>(`SELECT ${cell} AS text FROM ${quoted(name)} WHERE instr(${cell}, 'chat-attachments') > 0`)
            .iterate())
            read(text);
        }
      }
    } finally {
      db.close();
    }
  };
  const agent = path.join(dataDir, "agent");
  for (const name of await readdir(agent)) if (name.endsWith(".sqlite")) readDatabase(path.join(agent, name));
  for (const file of [path.join(dataDir, "stella.sqlite"), path.join(dataDir, "local-owner", "owner.sqlite")]) if (existsSync(file)) readDatabase(file);
  const journals = path.join(dataDir, "journals", "local");
  const texts = ["composer-attachments.json", "ui-state.json", "local-scheduler.json"].map((name) => path.join(dataDir, name));
  for (const name of existsSync(journals) ? await readdir(journals) : []) texts.push(path.join(journals, name));
  for (const file of texts) if (existsSync(file)) read(await readFile(file, "utf8"));
  // Another chat's note counts for as long as it is there, this one's own once the chat is back.
  for (const folder of await readdir(attachedCopiesDir(dataDir)).catch(() => [] as string[])) {
    if (folder === "attached" || gone(folder)) continue;
    for (const entry of await readAttachedCopies(dataDir, folder)) {
      for (const copy of entry.copies) copies.add(copy);
      if (entry.from && paths.includes(entry.from)) from.add(entry.from);
    }
  }
  return { copies, from };
};

/** Older messages don't say which `attached` copy a picture had: it has the original's name, and its content or that of the copy they do name. */
const withUnnotedCopies = async (dataDir: string, leaving: LeavingCopy, alsoFrom: ReadonlySet<string>): Promise<LeavingCopy> => {
  if (!leaving.from || alsoFrom.has(leaving.from) || leaving.copies.some((copy) => copy.startsWith("attached/"))) return leaving;
  const known = (await Promise.all([originalAt(dataDir, leaving.from).then((original) => original?.file), ...leaving.copies.map((copy) => fileOf(dataDir, copy))].map((file) => file.catch(() => undefined)))).filter((file) => file !== undefined);
  const attached = path.join(attachedCopiesDir(dataDir), "attached");
  const copies = [...leaving.copies];
  for (const name of await readdir(attached).catch(() => [] as string[])) {
    const [copy] = copiesIn(`chat-attachments/attached/${name}`);
    const file = copy === `attached/${name}` ? await fileOf(dataDir, copy).catch(() => undefined) : undefined;
    if (!copy || !file || path.basename(file) !== path.basename(withPlainSlashes(leaving.from))) continue;
    for (const other of known) {
      if (!(await sameContent(other, file).catch(() => false))) continue;
      copies.push(copy);
      break;
    }
  }
  return { ...leaving, copies };
};

/**
 * Deletes the copies of chats that are gone, as far as nothing is lost by it and nothing else here uses them. Answers with
 * how many of each chat's attachments stay. Those stay noted beside them, so the next removal of that chat looks again.
 */
export const clearCopies = async (
  dataDir: string,
  chats: Readonly<Record<string, readonly LeavingCopy[]>>,
  isGone: (conversationId: string) => boolean,
): Promise<Record<string, number>> => {
  const root = attachedCopiesDir(dataDir);
  const stayed: Record<string, number> = {};
  if (!existsSync(root)) return stayed;
  for (const folder of [path.dirname(root), root, path.join(root, "attached")]) {
    const info = await lstat(folder).catch(() => undefined);
    if (info && !info.isDirectory()) throw new Error("Stella's copies of attachments are behind a link, so they stay.");
  }
  // One that is back here keeps everything.
  const gone = Object.entries(chats).filter(([id]) => isGone(id));
  const goneFolders = new Set(gone.map(([id]) => chatCopiesName(id)));
  const used = await usedElsewhere(dataDir, (folder) => goneFolders.has(folder), gone.flatMap(([, copies]) => copies).flatMap(({ from }) => (from ? [from] : [])));
  for (const [id, list] of gone) {
    const folder = path.join(root, chatCopiesName(id));
    if ((await lstat(folder).catch(() => undefined))?.isSymbolicLink()) throw new Error("A chat's copies of attachments are behind a link, so they stay.");
    const stays: LeavingCopy[] = [];
    for (const entry of list) {
      const leaving = await withUnnotedCopies(dataDir, entry, used.from);
      if (leaving.copies.some((copy) => used.copies.has(copy)) || !(await nothingIsLost(dataDir, leaving))) {
        if ((await Promise.all(leaving.copies.map((copy) => fileOf(dataDir, copy).catch(() => copy)))).some(Boolean)) stays.push(leaving);
        continue;
      }
      for (const copy of leaving.copies) await rm(path.join(root, copy), { recursive: true, force: true });
    }
    if (stays.length > 0) {
      stayed[id] = stays.length;
      await writeFile(path.join(folder, COPIES_NOTE), stays.map(({ copies, from }) => `${JSON.stringify({ copies, ...(from ? { from } : {}) })}\n`).join(""), { mode: 0o600 });
      continue;
    }
    // Only hidden files are left: the note, and downloads that never finished.
    await rm(folder, { recursive: true, force: true });
  }
  return stayed;
};