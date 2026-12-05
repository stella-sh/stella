import path from "node:path";

import { sleep } from "./effect-timers.js";
import { releaseOwnerLock, tryAcquireOwnerLock, type LockOwner } from "./owner-lock.js";
import { ensurePrivateDir } from "./private-fs.js";

const ACQUIRE_TIMEOUT_MS = 30_000;
const RETRY_MIN_MS = 5;
const RETRY_MAX_MS = 50;

const queues = new Map<string, Promise<void>>();

const acquireAcrossProcesses = async (lockFile: string): Promise<LockOwner> => {
  await ensurePrivateDir(path.dirname(lockFile));
  const deadline = performance.now() + ACQUIRE_TIMEOUT_MS;
  for (let delay = RETRY_MIN_MS; ; delay = Math.min(RETRY_MAX_MS, delay * 2)) {
    const result = tryAcquireOwnerLock(lockFile);
    if (result.acquired) return result.owner;
    if (performance.now() >= deadline) {
      throw new Error(
        `${path.basename(lockFile)} is held by process ${result.holder?.pid ?? "unknown"}.`,
      );
    }
    await sleep(delay);
  }
};

export const withFileMutex = async <T>(
  lockFile: string,
  run: () => Promise<T>,
): Promise<T> => {
  const previous = queues.get(lockFile) ?? Promise.resolve();
  let releaseTurn!: () => void;
  const turn = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  const tail = previous.then(() => turn);
  queues.set(lockFile, tail);
  await previous;
  try {
    const owner = await acquireAcrossProcesses(lockFile);
    try {
      return await run();
    } finally {
      releaseOwnerLock(lockFile, owner);
    }
  } finally {
    releaseTurn();
    if (queues.get(lockFile) === tail) queues.delete(lockFile);
  }
};
