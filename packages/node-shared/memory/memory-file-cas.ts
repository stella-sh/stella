import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * Compare-and-swap writes to a memory file, shared by every process that writes Stella's memory (the desktop's
 * memory sync and the runtime's memory tool) so two of them can never overwrite each other's file unseen.
 *
 * A write never replaces a name. The live file is renamed aside to a hidden intent file (taking exactly the inode
 * the writer checked), checked against the expected digest, and the new bytes are then hard-linked into place,
 * which fails if any other writer put a file there meanwhile. Whatever was taken aside and not meant to be
 * replaced is kept: restored to its name when that is free, otherwise handed to `keep` (the desktop makes it a
 * conflict copy) or, in a process that can't, left as an "orphan" intent that the desktop's recovery always keeps.
 *
 * Intent names carry a time-ordered id, so recovery only touches intents old enough that their writer is gone.
 */

export const MEMORY_INTENT_TAG = "stella-sync";
const NO_SHA = "0".repeat(32);
export type MemoryIntentKind = "staged" | "hold" | "deleting" | "orphan";
export const MEMORY_INTENT_PATTERN =
  /^\.(.+)\.stella-sync\.([0-9a-f]{32})\.([0-9a-f-]{36})\.(staged|hold|deleting|orphan)$/u;

/** An intent younger than this may belong to a write still running in another process. */
export const MEMORY_INTENT_SETTLE_MS = 2 * 60_000;

export type MemoryFileMutation =
  | { status: "done" }
  | { status: "moved" }
  | { status: "displaced" };

/** Keeps bytes another writer's file displaced from the live name. Null: leave them as an orphan intent. */
export type KeepDisplaced = ((bytes: Uint8Array) => Promise<void>) | null;

export const memoryFileSha = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

const errorCode = (error: unknown): string | undefined =>
  error && typeof error === "object" && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;

/** A UUIDv7-shaped id: its first 48 bits are the creation time in milliseconds. */
const timedId = (now = Date.now()): string => {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(now, 0, 6);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/** When the intent's id says it was made, or null for ids without a time (made before ids carried one). */
export const memoryIntentMadeAt = (id: string): number | null =>
  id.length === 36 && id[14] === "7" ? Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16) : null;

/** An intent file beside `file`. One write's staged copy and the version it moves aside share `id`. */
export const memoryIntentPath = (
  file: string,
  expectSha: string | null,
  kind: MemoryIntentKind,
  id = timedId(),
): string =>
  path.join(
    path.dirname(file),
    `.${path.basename(file)}.${MEMORY_INTENT_TAG}.${(expectSha ?? NO_SHA).slice(0, 32)}.${id}.${kind}`,
  );

export type MemoryIntent = { intent: string; expected: string; id: string; kind: MemoryIntentKind };

export const parseMemoryIntent = (directory: string, name: string): (MemoryIntent & { base: string }) | null => {
  const match = MEMORY_INTENT_PATTERN.exec(name);
  if (!match) return null;
  const [, base, expected, id, kind] = match as unknown as [string, string, string, string, MemoryIntentKind];
  return { base, intent: path.join(directory, name), expected, id, kind };
};

const sameInode = async (a: string, b: string): Promise<boolean> => {
  const [x, y] = await Promise.all([
    fs.stat(a, { bigint: true }).catch(() => null),
    fs.stat(b, { bigint: true }).catch(() => null),
  ]);
  return x !== null && y !== null && x.dev === y.dev && x.ino === y.ino;
};

const readOrNull = async (file: string): Promise<Uint8Array | null> => {
  try {
    return new Uint8Array(await fs.readFile(file));
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "EISDIR") return null;
    throw error;
  }
};

const keepDisplaced = async (
  file: string,
  held: string,
  bytes: Uint8Array,
  keep: KeepDisplaced,
): Promise<void> => {
  if (keep) {
    await keep(bytes);
    await fs.rm(held, { force: true });
    return;
  }
  await fs.rename(held, memoryIntentPath(file, memoryFileSha(bytes), "orphan"));
};

/**
 * Puts `held` back at `file`. When another writer has put a file there meanwhile, `held` is kept as displaced
 * instead and true is returned.
 */
export const restoreHeldMemoryFile = async (
  file: string,
  held: string,
  bytes: Uint8Array,
  keep: KeepDisplaced,
): Promise<boolean> => {
  try {
    await fs.link(held, file);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    await keepDisplaced(file, held, bytes, keep);
    return true;
  }
  await fs.rm(held, { force: true });
  return false;
};

/**
 * Replaces `file` with `bytes` only while it still holds `expectSha` (null: only while absent).
 *
 * "done": `bytes` is in place over exactly `expectSha`.
 * "moved": `bytes` is not in place: the file didn't hold `expectSha`, or another writer got in first. Nothing of
 *   theirs was replaced; anything taken aside was put back or kept.
 * "displaced": `bytes` is in place, and a version another writer saved meanwhile was kept through `keep`.
 */
export const writeMemoryFileCas = async (
  file: string,
  bytes: Uint8Array,
  expectSha: string | null,
  keep: KeepDisplaced,
): Promise<MemoryFileMutation> => {
  const current = await readOrNull(file);
  if ((current === null ? null : memoryFileSha(current)) !== expectSha) return { status: "moved" };
  await fs.mkdir(path.dirname(file), { recursive: true });
  const mode =
    expectSha === null
      ? 0o644
      : ((await fs.stat(file).catch(() => null))?.mode ?? 0o644) & 0o777;
  const id = timedId();
  const staged = memoryIntentPath(file, expectSha, "staged", id);
  try {
    const handle = await fs.open(staged, "wx", mode);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (expectSha === null) {
      try {
        await fs.link(staged, file);
      } catch (error) {
        if (errorCode(error) === "EEXIST") return { status: "moved" };
        throw error;
      }
      return { status: "done" };
    }
    const held = memoryIntentPath(file, expectSha, "hold", id);
    try {
      await fs.rename(file, held);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return { status: "moved" };
      throw error;
    }
    let original: Uint8Array;
    try {
      original = new Uint8Array(await fs.readFile(held));
    } catch (error) {
      await fs.link(held, file).then(
        () => fs.rm(held, { force: true }),
        () => undefined,
      );
      throw error;
    }
    if (memoryFileSha(original) !== expectSha) {
      // Not ours to replace: put it back (or keep it, when its name was taken meanwhile). Our bytes aren't in place.
      await restoreHeldMemoryFile(file, held, original, keep);
      return { status: "moved" };
    }
    try {
      await fs.link(staged, file);
    } catch (error) {
      if (errorCode(error) === "EEXIST") {
        // Another writer created the file while it was aside, without seeing what it held: keep that too.
        await keepDisplaced(file, held, original, keep);
        return { status: "moved" };
      }
      await restoreHeldMemoryFile(file, held, original, keep);
      throw error;
    }
    const last = new Uint8Array(await fs.readFile(held));
    if (memoryFileSha(last) !== expectSha) {
      await keepDisplaced(file, held, last, keep);
      return { status: "displaced" };
    }
    await fs.rm(held, { force: true });
    return { status: "done" };
  } finally {
    await fs.rm(staged, { force: true }).catch(() => undefined);
  }
};

/**
 * Settles intents a crashed or stopped writer left beside `file` (only those older than MEMORY_INTENT_SETTLE_MS).
 * Returns how many were settled.
 */
export const recoverMemoryFileIntents = async (
  file: string,
  keep: KeepDisplaced,
  now = Date.now(),
): Promise<number> => {
  let names: string[];
  try {
    names = await fs.readdir(path.dirname(file));
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return 0;
    throw error;
  }
  const intents = names
    .map((name) => parseMemoryIntent(path.dirname(file), name))
    .filter((intent): intent is MemoryIntent & { base: string } => intent !== null && intent.base === path.basename(file))
    .filter((intent) => {
      const madeAt = memoryIntentMadeAt(intent.id);
      return madeAt === null || now - madeAt >= MEMORY_INTENT_SETTLE_MS;
    });
  return await settleMemoryIntents(file, intents, keep);
};

/**
 * Settles one file's intents, all old enough that their writer is gone.
 *
 * A version a write moved aside is dropped only when the write provably finished: its staged copy (same id) is
 * still there and is the very inode now at the name, and the version is exactly what the write expected to
 * replace. Otherwise it is put back if the name is free and kept if not (through `keep`, or as an orphan): a file
 * another writer created while it was aside never makes it vanish. A staged copy is always dropped. An orphan is
 * kept (a process without `keep` leaves it for one with). A version moved aside for a delete is dropped when it
 * is what the delete expected.
 */
export const settleMemoryIntents = async (
  file: string,
  intents: readonly MemoryIntent[],
  keep: KeepDisplaced,
): Promise<number> => {
  const staged = new Map(intents.filter((intent) => intent.kind === "staged").map((intent) => [intent.id, intent]));
  let settled = 0;
  for (const intent of intents) {
    if (intent.kind === "staged") continue;
    const pair = intent.kind === "hold" ? staged.get(intent.id) ?? null : null;
    if (await settleMemoryIntent(file, intent, pair?.intent ?? null, keep)) settled += 1;
    if (pair) {
      staged.delete(intent.id);
      await fs.rm(pair.intent, { force: true });
    }
  }
  for (const intent of staged.values()) {
    await fs.rm(intent.intent, { force: true });
    settled += 1;
  }
  return settled;
};

const settleMemoryIntent = async (
  file: string,
  { intent, expected, kind }: MemoryIntent,
  staged: string | null,
  keep: KeepDisplaced,
): Promise<boolean> => {
  const bytes = await readOrNull(intent);
  if (bytes === null) return false;
  const live = (await readOrNull(file)) !== null;
  if (kind === "orphan") {
    if (!keep) return false;
    if (live) {
      await keep(bytes);
      await fs.rm(intent, { force: true });
    } else {
      await restoreHeldMemoryFile(file, intent, bytes, keep);
    }
    return true;
  }
  const asExpected = memoryFileSha(bytes).startsWith(expected);
  if (!live) {
    if (asExpected && kind === "deleting") await fs.rm(intent, { force: true });
    else await restoreHeldMemoryFile(file, intent, bytes, keep);
    return true;
  }
  const finished =
    asExpected && (kind === "deleting" || (staged !== null && (await sameInode(staged, file))));
  if (finished) await fs.rm(intent, { force: true });
  else await keepDisplaced(file, intent, bytes, keep);
  return true;
};
