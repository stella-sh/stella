import { createHash, randomUUID } from "crypto";
import { promises as fs } from "fs";
import path from "path";

const queues = new Map<string, Promise<void>>();

const errorCode = (error: unknown): string | undefined =>
  error && typeof error === "object" && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;

const canonicalPath = async (filePath: string): Promise<string> => {
  const resolved = path.resolve(filePath);
  try {
    return await fs.realpath(resolved);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  const parent = path.dirname(resolved);
  if (parent === resolved) return resolved;
  return path.join(await canonicalPath(parent), path.basename(resolved));
};

const withLockKey = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
  const prev = queues.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) {
      queues.delete(key);
    }
  });
  return run;
};

export const withFileWriteLock = async <T>(
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> => withLockKey(await canonicalPath(filePath), fn);

export const withFileWriteLocks = async <T>(
  filePaths: string[],
  fn: () => Promise<T>,
): Promise<T> => {
  const keys = [
    ...new Set(await Promise.all(filePaths.map(canonicalPath))),
  ].sort();
  const run = keys.reduceRight<() => Promise<T>>(
    (inner, key) => () => withLockKey(key, inner),
    fn,
  );
  return run();
};

export class FileChangedError extends Error {
  constructor(filePath: string) {
    super(
      `${filePath} changed on disk after it was read, so nothing was written. Read it again and redo the edit.`,
    );
    this.name = "FileChangedError";
  }
}

const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * Replaces a file's contents only while it still holds what the caller expects: `expected` text, or the
 * `expectedSha` of its bytes (null for either: only while absent). Callers hold `withFileWriteLock` for the
 * path, so every writer in this process compares and commits as one step.
 */
export const replaceFileText = async (
  filePath: string,
  content: string | Uint8Array,
  options: {
    expected?: string | null;
    expectedSha?: string | null;
    exclusive?: boolean;
  } = {},
): Promise<void> => {
  const target = await canonicalPath(filePath);
  const existing = await fs.stat(target).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });
  if (!existing) {
    await fs.mkdir(path.dirname(target), { recursive: true });
  }
  const temporary = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${randomUUID()}.tmp`,
  );
  await fs.writeFile(temporary, content, {
    ...(typeof content === "string" ? { encoding: "utf-8" as const } : {}),
    flag: "wx",
    ...(existing ? { mode: existing.mode & 0o7777 } : {}),
  });
  let renamed = false;
  try {
    if (options.exclusive) {
      await fs.link(temporary, target);
      return;
    }
    if (options.expected !== undefined) {
      const current = await fs
        .readFile(target, "utf-8")
        .catch((error: unknown) => {
          if (errorCode(error) === "ENOENT") return null;
          throw error;
        });
      if (current !== options.expected) throw new FileChangedError(filePath);
    }
    if (options.expectedSha !== undefined) {
      const current = await fs.readFile(target).catch((error: unknown) => {
        if (errorCode(error) === "ENOENT") return null;
        throw error;
      });
      const currentSha = current === null ? null : sha256(current);
      if (currentSha !== options.expectedSha) throw new FileChangedError(filePath);
    }
    await fs.rename(temporary, target);
    renamed = true;
  } finally {
    if (!renamed) {
      await fs.rm(temporary, { force: true });
    }
  }
};
