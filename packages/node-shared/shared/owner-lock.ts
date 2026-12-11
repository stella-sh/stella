import { savedAgeMs } from "@stella/contracts/server-clock";
import {
  type BigIntStats,
  closeSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tryHoldKernelLock, type KernelLockHold } from "./kernel-lock.js";
import {
  processIdentityIsLive,
  readProcessIdentity,
} from "./process-identity.js";

export type LockOwner = Readonly<{
  pid: number;
  identity: string | null;
  nonce?: string;
}>;

export type OwnerLockResult =
  | { readonly acquired: true; readonly owner: LockOwner }
  | { readonly acquired: false; readonly holder: LockOwner | null };

const UNREADABLE_LOCK_STALE_MS = 5_000;
const PUBLISH_ATTEMPTS = 3;

const parseOwner = (raw: string): LockOwner | null => {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) return { pid: Number(trimmed), identity: null };
  try {
    const parsed = JSON.parse(trimmed) as {
      pid?: unknown;
      identity?: unknown;
      nonce?: unknown;
    };
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return {
        pid: parsed.pid,
        identity: typeof parsed.identity === "string" ? parsed.identity : null,
        ...(typeof parsed.nonce === "string" ? { nonce: parsed.nonce } : {}),
      };
    }
  } catch {
  }
  return null;
};

const readOwner = (file: string): { owner: LockOwner | null } | null => {
  try {
    return { owner: parseOwner(readFileSync(file, "utf8")) };
  } catch {
    return null;
  }
};

const removeQuietly = (file: string) => {
  try {
    unlinkSync(file);
  } catch {
  }
};

const createWithContent = (lockFile: string, content: string): boolean => {
  const temp = `${lockFile}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(temp, content, { mode: 0o600 });
  try {
    linkSync(temp, lockFile);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    removeQuietly(temp);
  }
};

let ownIdentity: string | null | undefined;

const identityOfThisProcess = () => {
  if (ownIdentity === undefined) ownIdentity = readProcessIdentity(process.pid);
  return ownIdentity;
};

const isThisProcess = (owner: LockOwner) =>
  owner.pid === process.pid && owner.identity === identityOfThisProcess();

type Published = { published: true } | { published: false; holder: LockOwner | null };

/**
 * Writes the owner record readers and earlier Stella versions look at. Only
 * the holder of the kernel lock calls this, so the only other writers of the
 * path are versions that predate the kernel lock and claim it by creating the
 * file. A record is never moved or unlinked here: an absent one is created
 * exclusively, and one left by a dead owner is overwritten in place through a
 * single descriptor and counts only while that file is still the one at the
 * path. A live record of another process is an earlier version's holder.
 */
const publishOwnerRecord = (lockFile: string, content: string): Published => {
  for (let attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt += 1) {
    if (createWithContent(lockFile, content)) return { published: true };
    let fd: number;
    try {
      fd = openSync(lockFile, "r+");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    try {
      const existing = parseOwner(readFileSync(fd, "utf8"));
      const opened = fstatSync(fd, { bigint: true });
      if (existing) {
        if (!isThisProcess(existing) && processIdentityIsLive(existing.pid, existing.identity)) {
          return { published: false, holder: existing };
        }
      } else if (savedAgeMs(Number(opened.mtimeMs)) <= UNREADABLE_LOCK_STALE_MS) {
        return { published: false, holder: null };
      }
      ftruncateSync(fd, 0);
      writeSync(fd, content, 0, "utf8");
      fsyncSync(fd);
      let atPath: BigIntStats | undefined;
      try {
        atPath = statSync(lockFile, { bigint: true });
      } catch {
        atPath = undefined;
      }
      if (atPath && atPath.ino === opened.ino && atPath.dev === opened.dev) {
        return { published: true };
      }
    } finally {
      closeSync(fd);
    }
  }
  return { published: false, holder: readOwner(lockFile)?.owner ?? null };
};

export const readLiveLockOwner = (lockFile: string): LockOwner | null => {
  const owner = readOwner(lockFile)?.owner;
  return owner && processIdentityIsLive(owner.pid, owner.identity) ? owner : null;
};

const holds = new Map<string, KernelLockHold>();

const holdKey = (lockFile: string, nonce: string | undefined) => `${lockFile}\0${nonce ?? ""}`;

/**
 * Exclusivity comes from a kernel lock beside `lockFile` that the operating
 * system releases when its holder exits or is killed, so a dead holder never
 * needs recovering and no contender displaces another's claim. `lockFile`
 * itself holds the owner record for readers (`readLiveLockOwner`) and for
 * earlier versions that only know the record.
 */
export const tryAcquireOwnerLock = (lockFile: string): OwnerLockResult => {
  const hold = tryHoldKernelLock(lockFile);
  if (!hold) return { acquired: false, holder: readLiveLockOwner(lockFile) };
  try {
    const owner: LockOwner = {
      pid: process.pid,
      identity: identityOfThisProcess(),
      nonce: `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`,
    };
    const published = publishOwnerRecord(lockFile, JSON.stringify(owner));
    if (!published.published) {
      hold.release();
      return { acquired: false, holder: published.holder };
    }
    holds.set(holdKey(lockFile, owner.nonce), hold);
    return { acquired: true, owner };
  } catch (error) {
    hold.release();
    throw error;
  }
};

/** Clears this owner's record while still holding the kernel lock, then lets it go. */
export const releaseOwnerLock = (lockFile: string, owner: LockOwner): void => {
  const key = holdKey(lockFile, owner.nonce);
  const hold = holds.get(key);
  try {
    const read = readOwner(lockFile);
    if (
      read?.owner?.pid === owner.pid &&
      read.owner.identity === owner.identity &&
      read.owner.nonce === owner.nonce
    ) {
      removeQuietly(lockFile);
    }
  } finally {
    if (hold) {
      holds.delete(key);
      hold.release();
    }
  }
};
