import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import { isSyncedMemoryPath } from "@stella/node-shared/memory/memory-client.js";
import {
  MEMORY_INTENT_PATTERN,
  MEMORY_INTENT_SETTLE_MS,
  memoryIntentMadeAt,
  memoryIntentPath,
  restoreHeldMemoryFile,
  settleMemoryIntents,
  writeMemoryFileCas,
  type MemoryIntent,
  type MemoryIntentKind,
} from "@stella/node-shared/memory/memory-file-cas.js";
import {
  MEMORIES_DIR,
  PERSONALITY_FILE,
} from "@stella/node-shared/memory/memory-layout.js";

const MAX_WALK_ENTRIES = 5_000;
const ROOT_MARKER = ".stella-sync-root";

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

  private intent(relative: string, expectSha: string | null, kind: MemoryIntentKind): string {
    return memoryIntentPath(this.absolute(relative), expectSha, kind);
  }

  private keep(relative: string): (bytes: Uint8Array) => Promise<void> {
    return async (bytes) => await this.preserve(relative, bytes);
  }

  private async restore(relative: string, held: string, bytes: Uint8Array): Promise<boolean> {
    return await restoreHeldMemoryFile(this.absolute(relative), held, bytes, this.keep(relative));
  }

  /**
   * Replaces `relative` with `bytes` only while it still holds `expectSha` (null: only while absent), through the
   * memory CAS every memory writer shares (see memory-file-cas.ts): the live file is moved aside and the new
   * bytes linked in, which never replaces a name, so a concurrent writer's file is never overwritten unseen.
   */
  async write(
    relative: string,
    bytes: Uint8Array,
    expectSha: string | null,
  ): Promise<LocalMutation> {
    try {
      return await writeMemoryFileCas(this.absolute(relative), bytes, expectSha, this.keep(relative));
    } finally {
      this.hashes.delete(relative);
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
    await this.restore(relative, held, original);
    return { status: "moved" };
  }

  private async intents(): Promise<
    Array<{ intent: string; relative: string; expected: string; id: string; kind: MemoryIntentKind }>
  > {
    const found: Array<{ intent: string; relative: string; expected: string; id: string; kind: MemoryIntentKind }> = [];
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
        const match = MEMORY_INTENT_PATTERN.exec(entry.name);
        if (!match || !entry.isFile()) continue;
        const [, base, expected, id, kind] = match as unknown as [string, string, string, string, MemoryIntentKind];
        const relative = relativeDir === null ? base : `${relativeDir}/${base}`;
        if (!isSyncedMemoryPath(relative)) continue;
        found.push({ intent: path.join(directory, entry.name), relative, expected, id, kind });
      }
    };
    await visit(null, false);
    await visit(MEMORIES_DIR, true);
    return found;
  }

  /**
   * Settles intents a stopped writer (this app or the runtime's memory tool) left behind; see memory-file-cas.ts.
   * Files with a younger intent may be mid-write in another process: they come back as `busy`, to be left alone.
   */
  async recover(now = Date.now()): Promise<{ recovered: number; busy: Set<string> }> {
    const busy = new Set<string>();
    const byFile = new Map<string, MemoryIntent[]>();
    for (const { relative, ...intent } of await this.intents()) {
      const madeAt = memoryIntentMadeAt(intent.id);
      if (madeAt !== null && now - madeAt < MEMORY_INTENT_SETTLE_MS) {
        busy.add(relative);
        continue;
      }
      byFile.set(relative, [...(byFile.get(relative) ?? []), intent]);
    }
    let recovered = 0;
    for (const [relative, intents] of byFile) {
      if (busy.has(relative)) continue;
      recovered += await settleMemoryIntents(this.absolute(relative), intents, this.keep(relative));
      this.hashes.delete(relative);
    }
    return { recovered, busy };
  }

  async erase(): Promise<number> {
    for (const { intent } of await this.intents()) await fs.rm(intent, { force: true });
    const { files } = await this.scan();
    for (const relative of files.keys()) {
      await fs.rm(this.absolute(relative), { force: true });
      this.hashes.delete(relative);
    }
    const memories = this.absolute(MEMORIES_DIR);
    for (const name of await fs.readdir(memories).catch(() => [] as string[])) {
      if (name !== ROOT_MARKER) await fs.rm(path.join(memories, name), { recursive: true, force: true });
    }
    return files.size;
  }
}
