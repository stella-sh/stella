import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import { isSyncedMemoryPath } from "@stella/node-shared/memory/memory-client.js";
import {
  MEMORIES_DIR,
  PERSONALITY_FILE,
} from "@stella/node-shared/memory/memory-layout.js";

const MAX_WALK_ENTRIES = 5_000;
const ROOT_MARKER = ".stella-sync-root";
const INTENT_TAG = "stella-sync";
const NO_SHA = "0".repeat(32);
type IntentKind = "staged" | "hold" | "deleting";
const INTENT_PATTERN = /^\.(.+)\.stella-sync\.([0-9a-f]{32})\.[0-9a-f-]{36}\.(staged|hold|deleting)$/u;

/**
 * Which memories/ folder a scan saw: the folder's own file identity plus a random generation
 * kept inside it, so a folder that was moved, replaced or recreated is never mistaken for the
 * one the sync base describes.
 */
export type MemoriesRoot = { dev: string; ino: string; generation: string | null };

export const sameMemoriesRoot = (
  a: MemoriesRoot | null,
  b: MemoriesRoot | null,
): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.generation === b.generation);

export class MemoriesRootChanged extends Error {
  constructor() {
    super("memories/ was moved or replaced while it was being read.");
  }
}

export const sha256Hex = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

const errorCode = (error: unknown): string | undefined =>
  error && typeof error === "object" && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;

type CachedHash = { mtimeMs: number; size: number; ino: number; sha: string };

export type LocalMutation =
  | { status: "done" }
  | { status: "moved" }
  | { status: "displaced" };

export type PreserveDisplaced = (
  relative: string,
  bytes: Uint8Array,
) => Promise<void>;

export type LocalScan = { files: Map<string, string>; root: MemoriesRoot | null };

export class LocalMemoryFiles {
  private readonly hashes = new Map<string, CachedHash>();

  constructor(
    private readonly stellaDataDir: string,
    private readonly preserve: PreserveDisplaced,
  ) {}

  absolute(relative: string): string {
    return path.join(this.stellaDataDir, ...relative.split("/"));
  }

  async root(): Promise<MemoriesRoot | null> {
    const dir = this.absolute(MEMORIES_DIR);
    let stat;
    try {
      stat = await fs.stat(dir, { bigint: true });
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return null;
      throw error;
    }
    if (!stat.isDirectory()) return null;
    let generation: string | null = null;
    try {
      const raw = (await fs.readFile(path.join(dir, ROOT_MARKER), "utf8")).trim();
      generation = /^[0-9a-f-]{36}$/.test(raw) ? raw : null;
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EISDIR") throw error;
    }
    return { dev: stat.dev.toString(), ino: stat.ino.toString(), generation };
  }

  /** Gives an existing memories/ folder a generation, keeping the one it already has. */
  async ensureGeneration(seen: MemoriesRoot): Promise<MemoriesRoot> {
    if (seen.generation !== null) return seen;
    const marker = path.join(this.absolute(MEMORIES_DIR), ROOT_MARKER);
    const temporary = path.join(
      this.absolute(MEMORIES_DIR),
      `${ROOT_MARKER}.${randomUUID()}.tmp`,
    );
    try {
      const handle = await fs.open(temporary, "wx", 0o644);
      try {
        await handle.writeFile(`${randomUUID()}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(temporary, marker);
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
    }
    const now = await this.root();
    if (!now || now.dev !== seen.dev || now.ino !== seen.ino || now.generation === null) {
      throw new MemoriesRootChanged();
    }
    return now;
  }

  /**
   * Reads every synced file, and the identity of the memories/ folder they came from. A folder
   * that moves or is replaced during the read throws instead of reporting its files as gone.
   */
  async scan(): Promise<LocalScan> {
    const before = await this.root();
    const relatives = [PERSONALITY_FILE];
    let visited = 0;
    const walk = async (relativeDir: string): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(this.absolute(relativeDir), {
          withFileTypes: true,
        });
      } catch (error) {
        if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") {
          return;
        }
        throw error;
      }
      for (const entry of entries) {
        visited += 1;
        if (visited > MAX_WALK_ENTRIES) {
          throw new Error("memories/ holds more entries than sync handles.");
        }
        if (entry.name.startsWith(".")) continue;
        const relative = `${relativeDir}/${entry.name}`;
        if (entry.isDirectory()) await walk(relative);
        else if (entry.isFile() && isSyncedMemoryPath(relative)) {
          relatives.push(relative);
        }
      }
    };
    if (before) await walk(MEMORIES_DIR);
    const files = new Map<string, string>();
    for (const relative of relatives) {
      const sha = await this.sha(relative);
      if (sha !== null) files.set(relative, sha);
    }
    if (!sameMemoriesRoot(before, await this.root())) throw new MemoriesRootChanged();
    for (const relative of this.hashes.keys()) {
      if (!files.has(relative)) this.hashes.delete(relative);
    }
    return { files, root: before };
  }

  /**
   * Whether a file the scan found missing is still missing from the same folder, the condition
   * for deleting its account copy.
   */
  async stillAbsent(relative: string, scanned: MemoriesRoot | null): Promise<boolean> {
    if (relative.startsWith(`${MEMORIES_DIR}/`)) {
      if (scanned === null || !sameMemoriesRoot(scanned, await this.root())) return false;
    }
    if ((await this.listed(relative)) || (await this.caseVariant(relative)) === null) {
      if ((await this.read(relative)) !== null) return false;
    }
    return relative.startsWith(`${MEMORIES_DIR}/`)
      ? sameMemoriesRoot(scanned, await this.root())
      : true;
  }

  /** Whether the folder lists `relative` under exactly this spelling (a case-insensitive volume opens other spellings too). */
  async listed(relative: string): Promise<boolean> {
    const file = this.absolute(relative);
    try {
      return (await fs.readdir(path.dirname(file))).includes(path.basename(file));
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return false;
      throw error;
    }
  }

  /**
   * The spelling the folder lists for `relative` when that differs only in letter case (a case-only rename on a
   * case-insensitive volume, where both spellings open the same file), or null.
   */
  async caseVariant(relative: string): Promise<string | null> {
    const file = this.absolute(relative);
    const name = path.basename(file);
    let names: string[];
    try {
      names = await fs.readdir(path.dirname(file));
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return null;
      throw error;
    }
    if (names.includes(name)) return null;
    const folded = name.toLowerCase();
    const variant = names.find((candidate) => candidate.toLowerCase() === folded);
    if (variant === undefined) return null;
    const parent = relative.slice(0, relative.length - name.length);
    return `${parent}${variant}`;
  }

  private async sha(relative: string): Promise<string | null> {
    const file = this.absolute(relative);
    let stat;
    try {
      stat = await fs.stat(file);
    } catch (error) {
      // Only a file that is confirmed gone reads as deleted; any other failure fails the scan, so an
      // unreadable memory never becomes a deletion on the account and every other device.
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return null;
      throw error;
    }
    if (!stat.isFile()) return null;
    const cached = this.hashes.get(relative);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size &&
      cached.ino === stat.ino
    ) {
      return cached.sha;
    }
    const bytes = await this.read(relative);
    if (bytes === null) return null;
    const sha = sha256Hex(bytes);
    this.hashes.set(relative, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ino: stat.ino,
      sha,
    });
    return sha;
  }

  async read(relative: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await fs.readFile(this.absolute(relative)));
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "EISDIR") {
        return null;
      }
      throw error;
    }
  }

  private async currentSha(relative: string): Promise<string | null> {
    const bytes = await this.read(relative);
    return bytes === null ? null : sha256Hex(bytes);
  }

  /**
   * A file this sync stages or holds aside while it changes `relative`. Its name records the bytes
   * the change expected to replace, so an interrupted change can be finished or undone later.
   */
  private intent(relative: string, expectSha: string | null, kind: IntentKind): string {
    const file = this.absolute(relative);
    return path.join(
      path.dirname(file),
      `.${path.basename(file)}.${INTENT_TAG}.${(expectSha ?? NO_SHA).slice(0, 32)}.${randomUUID()}.${kind}`,
    );
  }

  /** Puts a held file back under its name without replacing anything there; keeps its bytes either way. */
  private async restore(relative: string, held: string, bytes: Uint8Array): Promise<boolean> {
    try {
      await fs.link(held, this.absolute(relative));
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      await this.preserve(relative, bytes);
      await fs.rm(held, { force: true });
      return true;
    }
    await fs.rm(held, { force: true });
    return false;
  }

  /**
   * Retires the original a write held aside once the new bytes are published. A writer that still had
   * the original open may have changed it since, so its bytes are compared and kept as a conflict copy
   * when they differ; an unreadable hold stays on disk for recovery rather than counting as unchanged.
   */
  private async retire(relative: string, held: string, expectSha: string): Promise<boolean> {
    const bytes = new Uint8Array(await fs.readFile(held));
    const displaced = sha256Hex(bytes) !== expectSha;
    if (displaced) await this.preserve(relative, bytes);
    await fs.rm(held, { force: true });
    return displaced;
  }

  /**
   * Replaces `relative` with `bytes` only while it still holds `expectSha` (null: only while absent).
   *
   * The live file is first moved aside and the new bytes then linked in, which never replaces a name:
   * a writer that saves the same file meanwhile (an atomic rename onto the path) keeps its file, and the
   * write reports "moved" so the next pass reconciles both. Overwriting the path instead would let a
   * concurrent save vanish with no conflict copy.
   */
  async write(
    relative: string,
    bytes: Uint8Array,
    expectSha: string | null,
  ): Promise<LocalMutation> {
    if ((await this.currentSha(relative)) !== expectSha) {
      return { status: "moved" };
    }
    const file = this.absolute(relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const mode =
      expectSha === null
        ? 0o644
        : ((await fs.stat(file).catch(() => null))?.mode ?? 0o644) & 0o777;
    const staged = this.intent(relative, expectSha, "staged");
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
        this.hashes.delete(relative);
        return { status: "done" };
      }
      const held = this.intent(relative, expectSha, "hold");
      try {
        await fs.rename(file, held);
      } catch (error) {
        if (errorCode(error) === "ENOENT") return { status: "moved" };
        throw error;
      }
      this.hashes.delete(relative);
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
      if (sha256Hex(original) !== expectSha) {
        return (await this.restore(relative, held, original))
          ? { status: "displaced" }
          : { status: "moved" };
      }
      try {
        await fs.link(staged, file);
      } catch (error) {
        if (errorCode(error) === "EEXIST") {
          await this.retire(relative, held, expectSha);
          return { status: "moved" };
        }
        await this.restore(relative, held, original);
        throw error;
      }
      return (await this.retire(relative, held, expectSha))
        ? { status: "displaced" }
        : { status: "done" };
    } finally {
      await fs.rm(staged, { force: true }).catch(() => undefined);
    }
  }

  async remove(relative: string, expectSha: string): Promise<LocalMutation> {
    const current = await this.currentSha(relative);
    if (current === null) return { status: "done" };
    if (current !== expectSha) return { status: "moved" };
    const held = this.intent(relative, expectSha, "deleting");
    try {
      await fs.rename(this.absolute(relative), held);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return { status: "done" };
      throw error;
    }
    this.hashes.delete(relative);
    let original: Uint8Array;
    try {
      original = new Uint8Array(await fs.readFile(held));
    } catch (error) {
      await fs.link(held, this.absolute(relative)).then(
        () => fs.rm(held, { force: true }),
        () => undefined,
      );
      throw error;
    }
    if (sha256Hex(original) === expectSha) {
      await fs.rm(held, { force: true });
      return { status: "done" };
    }
    return (await this.restore(relative, held, original))
      ? { status: "displaced" }
      : { status: "moved" };
  }

  /** The intent files changes left behind in the data folder and memories/, for recovery or erasure. */
  private async intents(): Promise<
    Array<{ intent: string; relative: string; expected: string; kind: IntentKind }>
  > {
    const found: Array<{ intent: string; relative: string; expected: string; kind: IntentKind }> = [];
    let visited = 0;
    const visit = async (relativeDir: string | null, recurse: boolean): Promise<void> => {
      const directory = relativeDir === null ? this.stellaDataDir : this.absolute(relativeDir);
      let entries;
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return;
        throw error;
      }
      for (const entry of entries) {
        visited += 1;
        if (visited > MAX_WALK_ENTRIES) return;
        if (recurse && entry.isDirectory() && !entry.name.startsWith(".")) {
          await visit(`${relativeDir}/${entry.name}`, true);
          continue;
        }
        const match = INTENT_PATTERN.exec(entry.name);
        if (!match || !entry.isFile()) continue;
        const [, base, expected, kind] = match as unknown as [string, string, string, IntentKind];
        const relative = relativeDir === null ? base : `${relativeDir}/${base}`;
        if (!isSyncedMemoryPath(relative)) continue;
        found.push({ intent: path.join(directory, entry.name), relative, expected, kind });
      }
    };
    await visit(null, false);
    await visit(MEMORIES_DIR, true);
    return found;
  }

  /**
   * Finishes or undoes changes a previous run was interrupted in, from the intent files they left: a
   * held original goes back under its name unless its replacement or deletion was what it expected,
   * and anything that can't go back is kept as a conflict copy. Staged bytes are never live and go.
   */
  async recover(): Promise<number> {
    let recovered = 0;
    for (const { intent, relative, expected, kind } of await this.intents()) {
      if (kind === "staged") {
        await fs.rm(intent, { force: true });
        recovered += 1;
        continue;
      }
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await fs.readFile(intent));
      } catch {
        continue;
      }
      const asExpected = sha256Hex(bytes).startsWith(expected);
      const live = (await this.read(relative)) !== null;
      if (asExpected && (kind === "deleting" || live)) {
        await fs.rm(intent, { force: true });
      } else if (live) {
        await this.preserve(relative, bytes);
        await fs.rm(intent, { force: true });
      } else {
        await this.restore(relative, intent, bytes);
      }
      this.hashes.delete(relative);
      recovered += 1;
    }
    return recovered;
  }

  /**
   * Deletes every synced file, and every held or staged copy an interrupted change left, so recovery has
   * nothing to put back afterwards.
   */
  async erase(): Promise<number> {
    for (const { intent } of await this.intents()) await fs.rm(intent, { force: true });
    const { files } = await this.scan();
    for (const relative of files.keys()) {
      await fs.rm(this.absolute(relative), { force: true });
      this.hashes.delete(relative);
    }
    return files.size;
  }
}
