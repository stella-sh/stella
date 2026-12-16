import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, statfs, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SerializedAgentToolResult } from "./attached-tool-protocol.js";
import { CLOUD_HOST_STATE } from "./cloud-process-isolation.js";

// /run is a separate ~104 MiB tmpfs. Keep *only* the once-only fence there.
// Short symlinks on Linux tmpfs use the inode, not a data block. Creation is
// exclusive and atomic even at zero free blocks; never follow these links.
const CLAIMS = "/run/stella-attached-calls";
const RESULTS = path.join(CLOUD_HOST_STATE, "attached-results");
const KEEP_MS = 6 * 60 * 60 * 1000;
const CACHE_COUNT = 512;
const CACHE_BYTES = 128 * 1024 * 1024;
const HEADROOM = 256 * 1024 * 1024;
const unavailable = {
  state: "lost",
  error: "This call finished but its cached output is unavailable. Check its effects before repeating it.",
} as const;

type Terminal =
  | { state: "done"; result: SerializedAgentToolResult }
  | { state: "lost"; error: string };
export type CallLedgerEntry = { state: "running"; pid: number } | Terminal;
const nameOf = (key: string) => `${createHash("sha256").update(key).digest("hex")}.json`;
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;

export const claimLedger = async (key: string): Promise<boolean> => {
  await mkdir(CLAIMS, { recursive: true, mode: 0o700 });
  try {
    await symlink(`running:${process.pid}`, path.join(CLAIMS, nameOf(key)));
    return true;
  } catch (error) {
    if (errno(error) === "EEXIST") return false;
    throw error;
  }
};

export const readLedger = async (key: string): Promise<CallLedgerEntry | null> => {
  const name = nameOf(key);
  const claim = path.join(CLAIMS, name);
  let marker: string;
  try {
    marker = await readlink(claim);
  } catch (error) {
    if (errno(error) === "ENOENT") return null;
    // A warm sandbox may still have old, inline JSON records.
    if (errno(error) === "EINVAL") return JSON.parse(await readFile(claim, "utf8")) as CallLedgerEntry;
    throw error;
  }
  if (marker.startsWith("running:")) return { state: "running", pid: Number(marker.slice(8)) };
  if (marker !== "cached") return unavailable;
  try {
    return JSON.parse(await readFile(path.join(RESULTS, name), "utf8")) as Terminal;
  } catch (error) {
    if (errno(error) === "ENOENT") return unavailable;
    throw error;
  }
};

// Evict only result bodies, never their fences. A duplicate after eviction
// must fail closed, not dispatch again. Do not compete with a full workspace.
const cacheResult = async (name: string, entry: Terminal): Promise<boolean> => {
  await mkdir(RESULTS, { recursive: true, mode: 0o700 });
  const body = JSON.stringify(entry);
  const bytes = Buffer.byteLength(body);
  const disk = await statfs(RESULTS);
  let needed = HEADROOM + bytes - disk.bavail * disk.bsize;
  const files = [];
  let total = bytes;
  for (const existing of await readdir(RESULTS)) {
    const file = path.join(RESULTS, existing);
    const info = await lstat(file).catch(() => null);
    if (!info) continue;
    files.push({ file, size: info.size, time: info.mtimeMs });
    total += info.size;
  }
  const cutoff = Date.now() - KEEP_MS;
  let count = files.length;
  for (const old of files.sort((a, b) => a.time - b.time)) {
    if (old.time >= cutoff && count < CACHE_COUNT && total <= CACHE_BYTES && needed <= 0) break;
    await rm(old.file, { force: true });
    count--;
    total -= old.size;
    needed -= old.size;
  }
  if (needed > 0 || total > CACHE_BYTES) return false;
  const file = path.join(RESULTS, name);
  try {
    await writeFile(file, body, { mode: 0o600 });
    return true;
  } catch (error) {
    await rm(file, { force: true }).catch(() => undefined);
    throw error;
  }
};

let writes = Promise.resolve();
export const writeLedger = async (key: string, entry: Terminal): Promise<void> => {
  const name = nameOf(key);
  const storing = writes.then(() => cacheResult(name, entry)).catch(() => false);
  writes = storing.then(() => undefined);
  const cached = await storing;
  const target = path.join(CLAIMS, name);
  const temporary = `${target}.${process.pid}.tmp`;
  await symlink(cached ? "cached" : "unavailable", temporary);
  await rename(temporary, target);
};

export const pruneClaims = async (): Promise<void> => {
  const cutoff = Date.now() - KEEP_MS;
  for (const name of await readdir(CLAIMS).catch(() => [] as string[])) {
    const file = path.join(CLAIMS, name);
    const info = await lstat(file).catch(() => null);
    if (info && info.mtimeMs < cutoff) await rm(file, { force: true }).catch(() => undefined);
  }
};