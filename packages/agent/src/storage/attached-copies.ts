import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, readlink, realpath, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ROOT_CONVERSATION_ID, UserEntry } from "@earendil-works/pi-durable";
import { piJournalUserMessage, piUserView, type PiContentBlock, type PiUserMessage } from "@stella/contracts/pi-chat";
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
import { DRIVE_TRANSFERS_ROOT } from "@stella/contracts/drive-hidden-paths";
import { latestStates, openChatFile } from "./account-copy.ts";

const QUOTED = String.raw`("(?:[^"\\]|\\.)*")`;
/** What `attachmentNotice` (runtime/worker/server/pi-chat-input.ts) tells the model of an attachment. */
const NOTICE = new RegExp(String.raw`^The user attached (a file|an image): .*? (?:available|saved) locally at ${QUOTED}(?:.*? attached it from ${QUOTED})?`);

/** Only a still picture is in the account as it is here: what it gets of one that moves or has pages is a single picture. */
const isStill = (picture: Buffer): boolean => {
  if (picture.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return true;
  if (picture.toString("latin1", 1, 4) === "PNG") return !picture.subarray(0, Math.max(0, picture.indexOf("IDAT"))).includes("acTL");
  return picture.toString("latin1", 0, 4) === "RIFF" && picture.toString("latin1", 8, 12) === "WEBP" && !picture.includes("ANIM");
};

/** Long side first, so a picture stored turned compares like the one that is shown. */
const sidesOf = async (picture: Uint8Array): Promise<[number, number] | undefined> => {
  try {
    const { width, height } = await new Bun.Image(picture).metadata();
    return width > 0 && height > 0 ? [Math.max(width, height), Math.min(width, height)] : undefined;
  } catch {
    return undefined;
  }
};

/** Beside copies: the note, a download that never finished, and what the system leaves in a folder somebody looked into. */
const NOT_COPIES = new Set([COPIES_NOTE, ".DS_Store", "Thumbs.db", "desktop.ini"]);
const isNotACopy = (name: string) => NOT_COPIES.has(name) || /^\.[0-9a-f-]{36}\.part$/.test(name);
const isThere = async (dataDir: string, copy: string) => (await lstat(path.join(attachedCopiesDir(dataDir), copy)).catch(() => undefined)) !== undefined;
/**
 * What the account stores in one piece (MAX_ROW_BYTES in workers/cloud-builder/src/conversation-types.ts is 1 MiB). Of a
 * bigger message it may keep a shortened one without its pictures, and doesn't say so.
 */
const STORED_WHOLE_BYTES = 1_000_000;

/** A copy as a file: the one in an `attached` folder, which holds just that. Links aren't followed. */
const fileOf = async (dataDir: string, copy: string): Promise<string | undefined> => {
  const at = path.join(attachedCopiesDir(dataDir), copy);
  const info = await lstat(at).catch(() => undefined);
  if (!copy.startsWith("attached/")) return info?.isFile() ? at : undefined;
  const names = info?.isDirectory() ? (await readdir(at)).filter((name) => !isNotACopy(name)) : [];
  const file = path.join(at, names[0] ?? "");
  return names.length === 1 && (await lstat(file)).isFile() ? file : undefined;
};

const hasNoSmaller = async (dataDir: string, copies: readonly string[], sent: string | undefined): Promise<boolean> => {
  const there = sent ? await sidesOf(Buffer.from(sent, "base64")) : undefined;
  if (!there) return false;
  for (const copy of copies) {
    const file = await fileOf(dataDir, copy);
    if (!file) {
      if (await isThere(dataDir, copy)) return false;
      continue;
    }
    const picture = await readFile(file);
    const here = isStill(picture) ? await sidesOf(picture) : undefined;
    if (!here || here[0] > there[0] || here[1] > there[1]) return false;
    // Of other proportions it is another picture. Making one smaller rounds a side by up to a pixel.
    if (Math.abs((there[0] * here[1]) / here[0] - there[1]) > 1) return false;
  }
  return true;
};

/**
 * This account's Drive has exactly this content: drive-sync.ts notes a file's checksum only once the server confirmed it.
 * That it lies in the Drive folder says nothing yet. What is in `.transfers` expires.
 */
const isInDriveOf = async (dataDir: string, account: string | undefined, copies: readonly string[]): Promise<boolean> => {
  const state = path.join(dataDir, "state", "drive-sync", "state.sqlite");
  if (!account || !existsSync(state)) return false;
  // A copy Stella made smaller goes with the one it was made from.
  const taken = copies.filter((copy) => copy.startsWith("attached/"));
  const files = (await Promise.all((taken.length > 0 ? taken : copies).map((copy) => fileOf(dataDir, copy)))).filter((file) => file !== undefined);
  if (files.length === 0) return false;
  const db = new Database(state, { readwrite: true, create: false });
  try {
    db.run("PRAGMA query_only = ON");
    const ofSize = db.query<{ sha256: string }, [string, number, string]>(
      "SELECT sha256 FROM base JOIN meta ON meta.key = 'account:' || base.owner WHERE meta.value = ? AND size = ? AND sha256 != '' AND path NOT LIKE ?",
    );
    for (const file of files) {
      const there = ofSize.all(account, (await stat(file)).size, `${DRIVE_TRANSFERS_ROOT}/%`);
      if (there.length === 0) return false;
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
      const here = hash.digest("hex");
      if (!there.some(({ sha256 }) => sha256 === here)) return false;
    }
    return true;
  } finally {
    db.close();
  }
};

/**
 * The copies that belong to a chat, read from its file and from the note beside them, before the file goes. Its account
 * confirmed every message in it by then, but not that it stored the pictures: that takes the message's number there. Of a
 * picture it got at most what the message shows, of a file only the name.
 */
export const copiesOfChat = async (dataDir: string, conversationId: string, chatFile: string, account?: string): Promise<LeavingCopy[]> => {
  const own = chatCopiesName(conversationId);
  const found: Array<LeavingCopy & { sent?: string }> = await readAttachedCopies(dataDir, own);
  const add = (copy: string, said: { from?: string; sent?: string; sentAt?: number } = {}) => {
    const known = found.find(({ copies }) => copies.includes(copy));
    if (known) Object.assign(known, said, known.from ? { from: known.from } : {});
    else found.push({ copies: [copy], ...said });
  };
  if (existsSync(chatFile)) {
    const db = openChatFile(chatFile);
    try {
      // A local chat goes only once all of it is in the account.
      const isLocal = conversationId.startsWith("local_");
      const numbers = latestStates<{ ids?: Record<string, number> }>(db, "stella.message-ids").find(({ owner }) => owner === ROOT_CONVERSATION_ID)?.state.ids ?? {};
      const isStored = (id: string | undefined) => isLocal || (id !== undefined && (numbers[id] ?? -1) >= 0);
      for (const { record } of db
        .query<{ record: string }, [number]>(
          `SELECT record FROM entries WHERE conversation_id = ? AND json_extract(record, '$.kind') = '${UserEntry.kind}' AND instr(record, 'chat-attachments') > 0`,
        )
        .iterate(ROOT_CONVERSATION_ID)) {
        const entry = JSON.parse(record) as { model?: PiUserMessage[]; data?: { localOnly?: unknown; localLog?: unknown } };
        const message = entry.model?.[0];
        if (message?.role !== "user" || typeof message.content === "string") continue;
        const shown = piUserView(message).display?.attachments ?? [];
        const told = message.content.flatMap((part) => (part.type === "text" && part.stella?.hidden ? part.text.split("\n") : [])).flatMap((line) => {
          const [, kind, at, from] = NOTICE.exec(line) ?? [];
          const copy = at ? copiesIn(JSON.parse(at) as string)[0] : undefined;
          return copy ? [{ copy, picture: kind === "an image", from: from ? (JSON.parse(from) as string) : undefined }] : [];
        });
        const sentToAccount = piJournalUserMessage(message);
        const pictures = (sentToAccount.message.content as PiContentBlock[]).flatMap((part) => (part.type === "image" ? [part.data] : []));
        // Both are in the order they were attached. One that couldn't be read, or wasn't sent, is missing in only some of them.
        const matched =
          entry.data?.localOnly !== true &&
          (isLocal || entry.data?.localLog === undefined) &&
          isStored(sentToAccount.clientMsgId) &&
          Buffer.byteLength(JSON.stringify(sentToAccount.message)) <= STORED_WHOLE_BYTES &&
          [told.filter(({ picture }) => picture), shown.filter(({ kind }) => kind === "image")].every(({ length }) => length === pictures.length);
        let at = 0;
        for (const { copy, picture, from } of told) {
          const sent = picture && matched ? pictures[at++] : undefined;
          add(copy, { sentAt: message.timestamp, ...(from ? { from } : {}), ...(sent ? { sent } : {}) });
        }
        for (const { path: shownPath } of shown) for (const copy of copiesIn(shownPath ?? "")) add(copy);
      }
    } finally {
      db.close();
    }
  }
  // Whatever else is in its folder is its own too, but nothing says what it was made from.
  for (const name of await readdir(path.join(attachedCopiesDir(dataDir), own)).catch(() => [] as string[])) if (!isNotACopy(name)) add(`${own}/${name}`);
  const leaving: LeavingCopy[] = [];
  // One that can't be read just now can't be compared, and that is no reason to give up the others.
  for (const { sent, ...copy } of found) {
    const has = (await hasNoSmaller(dataDir, copy.copies, sent).catch(() => false)) || (await isInDriveOf(dataDir, account, copy.copies).catch(() => false));
    leaving.push({ ...copy, ...(has ? { has: true as const } : {}) });
  }
  return leaving;
};

const isInside = (child: string, parent: string): boolean => {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

/** What the system or a program clears by itself. In any language of the system these folders keep their names. */
const NOT_KEPT = new Set([".trash", ".trashes", "trash", "$recycle.bin", ".cache", "cache", "caches", "inetcache", "temp", "tmp"]);
const isNotKept = (name: string) => NOT_KEPT.has(name.toLowerCase()) || name.toLowerCase().startsWith(".trash-");
/** Temporary folders, and where other volumes and network drives appear. */
const ELSEWHERE = ["/private/var/folders", "/var/folders", "/dev", "/run", "/Volumes", "/System/Volumes", "/mnt", "/media", "/net", "/Network"];
/** Outside Linux a folder answers to its name in any case. */
const isWithin = (child: string, parent: string) => (process.platform === "linux" ? isInside(child, parent) : isInside(child.toLowerCase(), parent.toLowerCase()));

/**
 * By the path alone, without touching it: may a file attached from there be looked at? Not on the network or another
 * drive, which may answer late or never, not in Stella's own folders, and nowhere files don't stay.
 */
const mayLookAt = (dataDir: string, from: string): boolean => {
  if (!path.isAbsolute(from)) return false;
  const file = path.resolve(from);
  if (process.platform === "win32") {
    const drive = (of: string) => /^[a-z]:[\\/]/i.exec(of)?.[0][0]!.toLowerCase();
    if (!drive(file) || drive(file) !== drive(path.resolve(dataDir))) return false;
  } else if (ELSEWHERE.some((folder) => isWithin(file, folder))) return false;
  if (file.split(/[\\/]/).some(isNotKept)) return false;
  return ![dataDir, path.join(os.homedir(), ".stella"), os.tmpdir(), process.env.XDG_CACHE_HOME].some((folder) => folder && isWithin(file, path.resolve(folder)));
};

/** macOS asks the person before an app reads in these, unless it has Full Disk Access. Opening this database says which, silently. */
const macAsksFor = async (file: string): Promise<boolean> => {
  if (process.platform !== "darwin") return false;
  const home = os.homedir();
  const asks = ["Desktop", "Documents", "Downloads", "Library", "Pictures", "Movies", "Music"].some((name) => isWithin(file, path.join(home, name)));
  if (!asks) return false;
  const database = await open("/Library/Application Support/com.apple.TCC/TCC.db", "r").catch(() => undefined);
  await database?.close();
  return database === undefined;
};

/** The person's own file, if it can be read without asking anyone and is there to stay. */
const originalAt = async (dataDir: string, from: string): Promise<string | undefined> => {
  const own = await realpath(dataDir);
  const mayTouch = async (at: string) => mayLookAt(dataDir, at) && mayLookAt(own, at) && !(await macAsksFor(at));
  let file = path.resolve(from);
  if (!path.isAbsolute(from) || !(await mayTouch(file))) return undefined;
  // One folder after the other: one on the way may be a link to where nothing may be touched.
  for (let at = path.parse(file).root, links = 0; at !== file; ) {
    const next = path.join(at, path.relative(at, file).split(path.sep)[0]!);
    if (!(await lstat(next)).isSymbolicLink()) {
      at = next;
      continue;
    }
    // The file itself is a link: not the content that was attached, only where it is now.
    if (next === file || (links += 1) > 40) return undefined;
    file = path.resolve(at, await readlink(next), path.relative(next, file));
    if (!(await mayTouch(file))) return undefined;
    at = path.parse(file).root;
  }
  const info = await lstat(file);
  // Another volume may be unplugged. A file without blocks or permissions is one whose content is only online.
  if (!info.isFile() || info.dev !== (await stat(own)).dev || (info.size > 0 && info.blocks === 0) || (info.mode & 0o777) === 0) return undefined;
  return file;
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
 * Whether deleting these copies of one attachment loses nothing for good: the account has it, or the file it was attached
 * from is still in its place with the same content. A copy Stella made smaller goes with the one it was made from.
 */
const nothingIsLost = async (dataDir: string, { copies, from, has }: LeavingCopy): Promise<boolean> => {
  if (has) return true;
  try {
    const original = from ? await originalAt(dataDir, from) : undefined;
    if (!original) return false;
    const files = (await Promise.all(copies.map((copy) => fileOf(dataDir, copy)))).filter((file) => file !== undefined);
    const taken = copies.findIndex((copy) => copy.startsWith("attached/"));
    const first = taken < 0 ? undefined : await fileOf(dataDir, copies[taken]!);
    if (first) return await sameContent(original, first);
    for (const file of files) if (!(await sameContent(original, file))) return false;
    return true;
  } catch {
    return false;
  }
};

/** Why one of them can't be read just now, like one that another program has open and shares with nobody. */
const unreadable = async (dataDir: string, copies: readonly string[]): Promise<unknown> => {
  try {
    for (const copy of copies) {
      const file = await fileOf(dataDir, copy);
      if (file) await (await open(file, "r")).close();
    }
  } catch (error) {
    return error;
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

/** For all originals together: the start waits for them. */
const ORIGINALS_MS = 15_000;

/**
 * Older messages don't say which `attached` copy a picture had: it has the original's name, its content or that of the
 * copy they do name, and was there before the message. One taken later is in the message field, or was.
 */
const withUnnotedCopies = async (dataDir: string, leaving: LeavingCopy, alsoFrom: ReadonlySet<string>): Promise<LeavingCopy> => {
  if (!leaving.from || leaving.sentAt === undefined || alsoFrom.has(leaving.from) || leaving.copies.some((copy) => copy.startsWith("attached/"))) return leaving;
  const known = (await Promise.all([originalAt(dataDir, leaving.from), ...leaving.copies.map((copy) => fileOf(dataDir, copy))].map((file) => file.catch(() => undefined)))).filter((file) => file !== undefined);
  const attached = path.join(attachedCopiesDir(dataDir), "attached");
  const copies = [...leaving.copies];
  for (const name of await readdir(attached).catch(() => [] as string[])) {
    const [copy] = copiesIn(`chat-attachments/attached/${name}`);
    const file = copy === `attached/${name}` ? await fileOf(dataDir, copy).catch(() => undefined) : undefined;
    if (!copy || !file || path.basename(file) !== path.basename(withPlainSlashes(leaving.from))) continue;
    if ((await stat(path.join(attached, name))).mtimeMs > leaving.sentAt) continue;
    for (const other of known) {
      if (!(await sameContent(other, file).catch(() => false))) continue;
      copies.push(copy);
      break;
    }
  }
  return { ...leaving, copies };
};

const noteStays = async (dataDir: string, conversationId: string, stays: readonly LeavingCopy[]): Promise<void> => {
  const folder = path.join(attachedCopiesDir(dataDir), chatCopiesName(conversationId));
  // A chat may only have had copies under `attached`.
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writeFile(path.join(folder, COPIES_NOTE), stays.map(({ copies, from }) => `${JSON.stringify({ copies, ...(from ? { from } : {}) })}\n`).join(""), { mode: 0o600 });
};

/** For copies that can't be judged: they stay, noted beside them for the next removal of their chat. */
export const keepCopies = async (dataDir: string, chats: Readonly<Record<string, readonly LeavingCopy[]>>, isGone: (conversationId: string) => boolean): Promise<void> => {
  for (const [id, copies] of Object.entries(chats)) if (isGone(id)) await noteStays(dataDir, id, copies);
};

/**
 * One copy, the folder that holds just that, or a chat's emptied folder: really in there, whatever a note or a link says.
 * Never what lies deeper. Nothing puts anything there, so it is somebody else's.
 */
const removeCopy = async (root: string, target: string): Promise<void> => {
  const at = path.resolve(root, target);
  const holder = await realpath(path.dirname(at)).catch(() => undefined);
  if (!holder) return;
  if (at === path.resolve(root) || !isInside(at, path.resolve(root)) || !isInside(holder, await realpath(root))) throw new Error("Not one of Stella's copies of attachments.");
  const info = await lstat(at).catch(() => undefined);
  if (!info) return;
  if (!info.isDirectory()) return await unlink(at);
  for (const name of await readdir(at)) await unlink(path.join(at, name));
  await rmdir(at);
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
  if (gone.length === 0) return stayed;
  const goneFolders = new Set(gone.map(([id]) => chatCopiesName(id)));
  const used = await usedElsewhere(dataDir, (folder) => goneFolders.has(folder), gone.flatMap(([, copies]) => copies).flatMap(({ from }) => (from ? [from] : [])));
  // What doesn't answer in time stays.
  const late = new Promise<undefined>((resolve) => void setTimeout(resolve, ORIGINALS_MS, undefined).unref());
  const limited = <T>(work: Promise<T>): Promise<T | undefined> => Promise.race([work, late]);
  let failed: unknown;
  for (const [id, list] of gone) {
    const folder = path.join(root, chatCopiesName(id));
    if ((await lstat(folder).catch(() => undefined))?.isSymbolicLink()) throw new Error("A chat's copies of attachments are behind a link, so they stay.");
    const stays: LeavingCopy[] = [];
    for (const entry of list) {
      const all = await limited(withUnnotedCopies(dataDir, entry, used.from));
      const leaving = all ?? entry;
      const odd = await Promise.all(leaving.copies.map(async (copy) => (await isThere(dataDir, copy)) && !(await fileOf(dataDir, copy).catch(() => undefined))));
      const isKept = !all || odd.includes(true) || leaving.copies.some((copy) => used.copies.has(copy));
      const locked = isKept ? undefined : await unreadable(dataDir, leaving.copies);
      failed ??= locked;
      if (isKept || locked || !(await limited(nothingIsLost(dataDir, leaving)))) {
        if ((await Promise.all(leaving.copies.map((copy) => isThere(dataDir, copy)))).includes(true)) stays.push(leaving);
        continue;
      }
      try {
        for (const copy of leaving.copies) await removeCopy(root, copy);
      } catch (error) {
        // Open in another program, or locked like the file it was made from. The others go all the same.
        failed ??= error;
        stays.push(leaving);
      }
    }
    // Anything else in there was put there by nobody Stella knows.
    for (const name of await readdir(folder).catch(() => [] as string[])) {
      const copy = `${chatCopiesName(id)}/${name}`;
      if (!isNotACopy(name) && !stays.some(({ copies }) => copies.includes(copy))) stays.push({ copies: [copy] });
    }
    if (stays.length > 0) {
      stayed[id] = stays.length;
      await noteStays(dataDir, id, stays);
      continue;
    }
    // Only what isn't a copy is left.
    await removeCopy(root, chatCopiesName(id));
  }
  // Tried again at the next start.
  if (failed) throw failed;
  return stayed;
};