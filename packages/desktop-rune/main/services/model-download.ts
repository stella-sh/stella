import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { type BigIntStats, existsSync, promises as fs, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { releaseFetch } from "./app-source/release-fetch.js";
import { t } from "./i18n-service.js";

export type ModelFileSpec = {
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
};

export class ModelDownloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelDownloadError";
  }
}

export class DownloadLockedError extends ModelDownloadError {
  constructor(message = t("desktop.modelDownload.locked")) {
    super(message);
    this.name = "DownloadLockedError";
  }
}

export const installRoot = (): string => {
  const launcher = process.env.STELLA_LAUNCHER_DATA_DIR?.trim() || process.env.STELLA_LAUNCHER_ROOT?.trim();
  if (launcher) return path.resolve(launcher.replace(/^~(?=$|[\\/])/, os.homedir()));
  if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Stella");
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "Stella");
  const xdg = process.env.XDG_DATA_HOME?.trim();
  return path.join(xdg || path.join(os.homedir(), ".local", "share"), "stella");
};

type Sha256Hasher = {
  update(data: Uint8Array): void;
  digest(encoding: "hex"): string;
};

type BunGlobal = {
  CryptoHasher?: new (algorithm: "sha256") => Sha256Hasher;
};

export const createSha256 = (): Sha256Hasher => {
  const BunCryptoHasher = (globalThis as { Bun?: BunGlobal }).Bun?.CryptoHasher;
  if (typeof BunCryptoHasher === "function") {
    return new BunCryptoHasher("sha256");
  }
  return createHash("sha256");
};

const HASH_CHUNK_BYTES = 4 * 1024 * 1024;

const updateHashFromHandle = async (
  fh: fs.FileHandle,
  hash: Sha256Hasher,
  signal?: AbortSignal,
): Promise<void> => {
  const buf = new Uint8Array(HASH_CHUNK_BYTES);
  let pos = 0;
  for (;;) {
    signal?.throwIfAborted();
    const { bytesRead } = await fh.read(buf, 0, buf.byteLength, pos);
    if (bytesRead <= 0) break;
    pos += bytesRead;
    hash.update(bytesRead === buf.byteLength ? buf : buf.subarray(0, bytesRead));
  }
};

export const updateHashFromFile = async (
  filePath: string,
  hash: Sha256Hasher,
  signal?: AbortSignal,
): Promise<void> => {
  const fh = await fs.open(filePath, "r");
  try {
    await updateHashFromHandle(fh, hash, signal);
  } finally {
    await fh.close();
  }
};

export const hashFileAsync = async (filePath: string, signal?: AbortSignal): Promise<string> => {
  const hash = createSha256();
  await updateHashFromFile(filePath, hash, signal);
  return hash.digest("hex");
};

export const stampPath = (file: string): string => `${file}.verified`;

export const identityOf = (stat: BigIntStats): string =>
  `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

export const pathIdentity = async (file: string): Promise<string | null> => {
  try {
    return identityOf(await fs.stat(file, { bigint: true }));
  } catch {
    return null;
  }
};

export const installedWithSize = (file: string, bytes: number): boolean => {
  try {
    return statSync(file).size === bytes;
  } catch {
    return false;
  }
};

type VerificationStamp = { sha256: string; identity: string };

const readStamp = async (file: string): Promise<VerificationStamp | null> => {
  try {
    const parsed = JSON.parse(await fs.readFile(stampPath(file), "utf8")) as Record<string, unknown>;
    if (typeof parsed.sha256 === "string" && typeof parsed.identity === "string") {
      return { sha256: parsed.sha256, identity: parsed.identity };
    }
  } catch {
    // Missing or unreadable stamp: fall back to hashing.
  }
  return null;
};

export const writeStamp = async (file: string, spec: ModelFileSpec, identity: string): Promise<void> => {
  const target = stampPath(file);
  const tmp = `${target}.${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify({ sha256: spec.sha256, identity }), "utf8");
    await renameWithRetry(tmp, target);
  } catch {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
  }
};

export const verifyInstalledFile = async (
  file: string,
  spec: ModelFileSpec,
  signal?: AbortSignal,
): Promise<{ ok: boolean; identity: string | null; hashed: boolean; ms: number }> => {
  const started = performance.now();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fh: fs.FileHandle;
    try {
      fh = await fs.open(file, "r");
    } catch {
      return { ok: false, identity: null, hashed: false, ms: 0 };
    }
    let beforeId: string;
    let hashed = false;
    let actual: string | null = null;
    try {
      const before = await fh.stat({ bigint: true });
      beforeId = identityOf(before);
      if (Number(before.size) !== spec.bytes) {
        return { ok: false, identity: beforeId, hashed: false, ms: Math.round(performance.now() - started) };
      }
      const stamp = await readStamp(file);
      if (stamp && stamp.sha256 === spec.sha256 && stamp.identity === beforeId) {
        return { ok: true, identity: beforeId, hashed: false, ms: Math.round(performance.now() - started) };
      }
      hashed = true;
      const hash = createSha256();
      await updateHashFromHandle(fh, hash, signal);
      actual = hash.digest("hex");
      const afterHandle = identityOf(await fh.stat({ bigint: true }));
      if (afterHandle !== beforeId) {
        continue;
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      return { ok: false, identity: null, hashed, ms: Math.round(performance.now() - started) };
    } finally {
      await fh.close();
    }
    const currentPathId = await pathIdentity(file);
    if (currentPathId !== beforeId) {
      continue;
    }
    if (actual !== spec.sha256) {
      return { ok: false, identity: beforeId, hashed: true, ms: Math.round(performance.now() - started) };
    }
    await writeStamp(file, spec, beforeId);
    return { ok: true, identity: beforeId, hashed: true, ms: Math.round(performance.now() - started) };
  }
  const finalId = await pathIdentity(file);
  return { ok: false, identity: finalId, hashed: true, ms: Math.round(performance.now() - started) };
};

/** Windows: an antivirus scanning the file it just saw written holds it for a moment. */
export const renameWithRetry = async (from: string, to: string): Promise<void> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      if (attempt >= 5 || process.platform !== "win32") throw error;
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
};

const heldLockTokens = ((globalThis as Record<symbol, unknown>)[Symbol.for("stella.modelDownload.heldLocks")] ??=
  new Set<string>()) as Set<string>;

const pidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
};

const isStaleLock = async (lockFile: string): Promise<boolean> => {
  let content: string;
  try {
    content = await fs.readFile(lockFile, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT";
  }
  let pid: number | null = null;
  let token: string | null = null;
  try {
    const parsed = JSON.parse(content) as { pid?: unknown; token?: unknown };
    if (typeof parsed.pid === "number") pid = parsed.pid;
    if (typeof parsed.token === "string") token = parsed.token;
  } catch {
    const parsed = Number.parseInt(content.trim(), 10);
    if (Number.isInteger(parsed) && parsed > 0) pid = parsed;
  }
  if (pid === null) {
    const stat = await fs.stat(lockFile).catch(() => null);
    return stat !== null && Date.now() - stat.mtimeMs > 5_000;
  }
  if (pid === process.pid) {
    if (token !== null) return !heldLockTokens.has(token);
    const stat = await fs.stat(lockFile).catch(() => null);
    return stat !== null && Date.now() - stat.mtimeMs > 5_000;
  }
  return !pidAlive(pid);
};

export const isLockHeld = async (lockFile: string): Promise<boolean> => !(await isStaleLock(lockFile));

const tryReclaimStaleLock = async (lockFile: string, staged: string): Promise<boolean> => {
  const reclaimFile = `${lockFile}.reclaim`;
  const reclaimStaged = `${reclaimFile}.${process.pid}.${randomUUID().slice(0, 8)}`;
  const reclaimToken = randomUUID();
  const reclaimPayload = JSON.stringify({ pid: process.pid, token: reclaimToken });
  await fs.writeFile(reclaimStaged, reclaimPayload, "utf8");
  heldLockTokens.add(reclaimToken);
  let hasReclaim = false;
  try {
    try {
      await fs.link(reclaimStaged, reclaimFile);
      hasReclaim = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST" && (await isStaleLock(reclaimFile))) {
        await fs.rm(reclaimFile, { force: true }).catch(() => undefined);
        try {
          await fs.link(reclaimStaged, reclaimFile);
          hasReclaim = true;
        } catch {
          return false;
        }
      } else {
        return false;
      }
    }
    if (!hasReclaim) return false;
    if (!(await isStaleLock(lockFile))) return false;
    await fs.rm(lockFile, { force: true }).catch(() => undefined);
    try {
      await fs.link(staged, lockFile);
      return true;
    } catch {
      return false;
    }
  } finally {
    await fs.rm(reclaimStaged, { force: true }).catch(() => undefined);
    if (hasReclaim) {
      const held = await fs.readFile(reclaimFile, "utf8").catch(() => "");
      if (held === reclaimPayload) await fs.rm(reclaimFile, { force: true }).catch(() => undefined);
    }
    heldLockTokens.delete(reclaimToken);
  }
};

export const withDownloadLock = async <T>(
  lockFile: string,
  fn: () => Promise<T>,
  lockedMessage?: string,
): Promise<T> => {
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token });
  await fs.mkdir(path.dirname(lockFile), { recursive: true });
  const staged = `${lockFile}.${process.pid}.${randomUUID().slice(0, 8)}`;
  await fs.writeFile(staged, payload, "utf8");
  heldLockTokens.add(token);
  let acquired = false;
  try {
    try {
      await fs.link(staged, lockFile);
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      if (await isStaleLock(lockFile)) {
        acquired = await tryReclaimStaleLock(lockFile, staged);
      }
      if (!acquired) throw new DownloadLockedError(lockedMessage);
    }
  } catch (error) {
    heldLockTokens.delete(token);
    throw error;
  } finally {
    await fs.rm(staged, { force: true }).catch(() => undefined);
  }
  try {
    return await fn();
  } finally {
    heldLockTokens.delete(token);
    const held = await fs.readFile(lockFile, "utf8").catch(() => "");
    if (held === payload) await fs.rm(lockFile, { force: true }).catch(() => undefined);
  }
};

type RangeSegment = { start: number; end: number; done: number };
type RangeResumeState = { bytes: number; sha256: string; segments: RangeSegment[] };

const PARALLEL_MIN_BYTES = 8 * 1024 * 1024;
const DEFAULT_STREAMS = 4;
const WRITE_BUFFER_BYTES = 2 * 1024 * 1024;
const STATE_SAVE_INTERVAL_BYTES = 4 * 1024 * 1024;
const PROGRESS_INTERVAL_BYTES = 1 * 1024 * 1024;

class RangeUnsupportedError extends Error {
  constructor() {
    super("Server did not return HTTP 206 Partial Content");
    this.name = "RangeUnsupportedError";
  }
}

const rangeStatePath = (partial: string): string => `${partial}.ranges.json`;

const loadRangeState = async (partial: string, spec: ModelFileSpec): Promise<RangeSegment[] | null> => {
  try {
    const stat = await fs.stat(partial);
    if (stat.size !== spec.bytes) return null;
    const raw = JSON.parse(await fs.readFile(rangeStatePath(partial), "utf8")) as Partial<RangeResumeState>;
    if (raw.bytes !== spec.bytes || raw.sha256 !== spec.sha256 || !Array.isArray(raw.segments) || raw.segments.length === 0) {
      return null;
    }
    let expectedStart = 0;
    const segments: RangeSegment[] = [];
    for (const seg of raw.segments) {
      if (
        typeof seg?.start !== "number" ||
        typeof seg?.end !== "number" ||
        typeof seg?.done !== "number" ||
        seg.start !== expectedStart ||
        seg.end < seg.start ||
        seg.done < 0 ||
        seg.done > seg.end - seg.start + 1
      ) {
        return null;
      }
      segments.push({ start: seg.start, end: seg.end, done: seg.done });
      expectedStart = seg.end + 1;
    }
    if (expectedStart !== spec.bytes) return null;
    return segments;
  } catch {
    return null;
  }
};

const saveRangeState = async (partial: string, spec: ModelFileSpec, segments: readonly RangeSegment[]): Promise<void> => {
  const payload: RangeResumeState = {
    bytes: spec.bytes,
    sha256: spec.sha256,
    segments: segments.map((s) => ({ start: s.start, end: s.end, done: s.done })),
  };
  await fs.writeFile(rangeStatePath(partial), JSON.stringify(payload), "utf8").catch(() => undefined);
};

const buildSegments = (totalBytes: number, streams: number): RangeSegment[] => {
  const count = Math.max(1, Math.min(streams, Math.ceil(totalBytes / (1024 * 1024))));
  const chunkSize = Math.ceil(totalBytes / count);
  const segments: RangeSegment[] = [];
  for (let i = 0; i < count; i += 1) {
    const start = i * chunkSize;
    const end = Math.min(totalBytes - 1, (i + 1) * chunkSize - 1);
    if (start <= end) segments.push({ start, end, done: 0 });
  }
  return segments;
};

export type DownloadVerifiedOptions = {
  url: string;
  target: string;
  spec: ModelFileSpec;
  signal: AbortSignal;
  stallMs?: number;
  streams?: number;
  label?: string;
  onProgress?: (receivedBytes: number) => void;
  onNote?: (event: string, data: Record<string, unknown>) => void;
};

const writeAllAt = async (
  fh: fs.FileHandle,
  buf: Uint8Array,
  length: number,
  position: number,
): Promise<void> => {
  for (let offset = 0; offset < length; ) {
    const { bytesWritten } = await fh.write(buf, offset, length - offset, position + offset);
    if (bytesWritten <= 0) throw new ModelDownloadError("Writing the model file failed.");
    offset += bytesWritten;
  }
};

export async function downloadVerifiedFile(options: DownloadVerifiedOptions): Promise<{
  path: string;
  streams: number;
  resumedBytes: number;
}> {
  const { url, target, spec, signal, onProgress, onNote } = options;
  const label = options.label ?? "model";
  const stallMs = options.stallMs ?? 60_000;
  const requestedStreams = spec.bytes >= PARALLEL_MIN_BYTES ? (options.streams ?? DEFAULT_STREAMS) : 1;
  const partial = `${target}.partial`;

  await fs.mkdir(path.dirname(target), { recursive: true });
  signal.throwIfAborted();

  if (requestedStreams > 1) {
    try {
      return await downloadParallel({ url, target, partial, spec, signal, stallMs, streams: requestedStreams, label, onProgress, onNote });
    } catch (error) {
      if (!(error instanceof RangeUnsupportedError)) throw error;
      await fs.rm(rangeStatePath(partial), { force: true }).catch(() => undefined);
      await fs.rm(partial, { force: true }).catch(() => undefined);
    }
  }

  return await downloadSingle({ url, target, partial, spec, signal, stallMs, label, onProgress, onNote });
}

async function finalizePartial(
  partial: string,
  target: string,
  spec: ModelFileSpec,
  actualSha256: string,
  label: string,
): Promise<string> {
  const onDisk = (await fs.stat(partial)).size;
  if (onDisk !== spec.bytes) {
    await fs.rm(partial, { force: true }).catch(() => undefined);
    await fs.rm(rangeStatePath(partial), { force: true }).catch(() => undefined);
    throw new ModelDownloadError(`The ${label} file is ${onDisk} bytes, not ${spec.bytes}.`);
  }
  if (actualSha256 !== spec.sha256) {
    await fs.rm(partial, { force: true }).catch(() => undefined);
    await fs.rm(rangeStatePath(partial), { force: true }).catch(() => undefined);
    throw new ModelDownloadError(`The ${label} download was corrupted (sha256 ${actualSha256.slice(0, 12)}…).`);
  }
  await fs.rm(rangeStatePath(partial), { force: true }).catch(() => undefined);
  await fs.rm(stampPath(target), { force: true }).catch(() => undefined);
  const hashed = await fs.stat(partial, { bigint: true });
  await renameWithRetry(partial, target);
  const placed = await fs.stat(target, { bigint: true }).catch(() => null);
  if (
    placed &&
    placed.dev === hashed.dev &&
    placed.ino === hashed.ino &&
    placed.size === hashed.size &&
    placed.mtimeNs === hashed.mtimeNs
  ) {
    await writeStamp(target, spec, identityOf(placed));
  }
  return target;
}

async function downloadParallel(ctx: {
  url: string;
  target: string;
  partial: string;
  spec: ModelFileSpec;
  signal: AbortSignal;
  stallMs: number;
  streams: number;
  label: string;
  onProgress?: (receivedBytes: number) => void;
  onNote?: (event: string, data: Record<string, unknown>) => void;
}): Promise<{ path: string; streams: number; resumedBytes: number }> {
  const { url, target, partial, spec, signal, stallMs, streams, label, onProgress, onNote } = ctx;
  let segments = await loadRangeState(partial, spec);
  let resumedBytes = 0;
  if (segments) {
    resumedBytes = segments.reduce((sum, s) => sum + s.done, 0);
  } else {
    await fs.rm(rangeStatePath(partial), { force: true }).catch(() => undefined);
    const init = await fs.open(partial, "w");
    try {
      await init.truncate(spec.bytes);
    } finally {
      await init.close();
    }
    segments = buildSegments(spec.bytes, streams);
    await saveRangeState(partial, spec, segments);
  }

  let totalReceived = resumedBytes;
  let lastReported = resumedBytes;
  onProgress?.(totalReceived);
  onNote?.("download-start", { url, streams: segments.length, resumeFrom: resumedBytes, bytes: spec.bytes });

  const localAbort = new AbortController();
  const forwardAbort = () => localAbort.abort(signal.reason ?? new ModelDownloadError("Download aborted."));
  if (signal.aborted) forwardAbort();
  signal.addEventListener("abort", forwardAbort, { once: true });

  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const armStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => localAbort.abort(new ModelDownloadError("The download stalled.")), stallMs);
  };

  let saveChain: Promise<void> = Promise.resolve();
  const queueSaveState = () => {
    saveChain = saveChain.then(() => saveRangeState(partial, spec, segments!));
  };

  let firstError: unknown = null;
  const failAll = (err: unknown) => {
    if (firstError === null) firstError = err;
    if (!localAbort.signal.aborted) localAbort.abort(err);
  };

  try {
    armStall();
    const incomplete = segments.filter((s) => s.done < s.end - s.start + 1);
    const results = await Promise.allSettled(
      incomplete.map(async (seg) => {
        try {
          const reqStart = seg.start + seg.done;
          const expected = seg.end - reqStart + 1;
          const response = await releaseFetch(url, {
            headers: { Range: `bytes=${reqStart}-${seg.end}` },
            signal: localAbort.signal,
          });
          if (response.status === 404 || response.status === 403) {
            throw new ModelDownloadError(`The ${label} isn't available (HTTP ${response.status}).`);
          }
          if (response.status === 200) {
            throw new RangeUnsupportedError();
          }
          if (response.status !== 206 || !response.body) {
            throw new ModelDownloadError(`The ${label} download failed (HTTP ${response.status}).`);
          }
          const rangeHeader = response.headers.get("content-range");
          if (!rangeHeader || !rangeHeader.startsWith(`bytes ${reqStart}-${seg.end}/`)) {
            throw new ModelDownloadError(`The ${label} returned an unexpected range (${rangeHeader ?? "none"}).`);
          }
          const contentLen = Number.parseInt(response.headers.get("content-length") ?? "", 10);
          if (Number.isFinite(contentLen) && contentLen !== expected) {
            throw new ModelDownloadError(`The ${label} range has the wrong size (${contentLen}, expected ${expected}).`);
          }

          const fh = await fs.open(partial, "r+");
          const buf = new Uint8Array(WRITE_BUFFER_BYTES);
          let fill = 0;
          let writtenSinceSave = 0;
          let segReceived = 0;

          const flush = async () => {
            if (fill === 0) return;
            const pos = seg.start + seg.done;
            await writeAllAt(fh, buf, fill, pos);
            seg.done += fill;
            writtenSinceSave += fill;
            fill = 0;
            if (writtenSinceSave >= STATE_SAVE_INTERVAL_BYTES) {
              writtenSinceSave = 0;
              queueSaveState();
            }
          };

          try {
            for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
              if (localAbort.signal.aborted) throw localAbort.signal.reason ?? new ModelDownloadError("Download aborted.");
              armStall();
              segReceived += chunk.byteLength;
              if (segReceived > expected) {
                throw new ModelDownloadError(`The ${label} download is larger than expected.`);
              }
              if (chunk.byteLength >= WRITE_BUFFER_BYTES) {
                await flush();
                await writeAllAt(fh, chunk, chunk.byteLength, seg.start + seg.done);
                seg.done += chunk.byteLength;
                writtenSinceSave += chunk.byteLength;
              } else {
                if (fill + chunk.byteLength > WRITE_BUFFER_BYTES) await flush();
                buf.set(chunk, fill);
                fill += chunk.byteLength;
              }
              totalReceived += chunk.byteLength;
              if (!localAbort.signal.aborted && (totalReceived - lastReported >= PROGRESS_INTERVAL_BYTES || totalReceived === spec.bytes)) {
                lastReported = totalReceived;
                onProgress?.(totalReceived);
              }
            }
            await flush();
          } finally {
            await fh.close();
          }
          if (segReceived !== expected) {
            throw new ModelDownloadError(`The ${label} download ended early (${segReceived} of ${expected} bytes in segment).`);
          }
        } catch (err) {
          failAll(err);
          throw err;
        }
      }),
    );

    await saveChain;

    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = null;

    const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (rejected || firstError !== null) {
      throw firstError ?? rejected?.reason;
    }

    const actualSha = await hashFileAsync(partial, signal);
    await finalizePartial(partial, target, spec, actualSha, label);
    return { path: target, streams: segments.length, resumedBytes };
  } catch (error) {
    await saveChain.catch(() => undefined);
    if (existsSync(partial) && !(error instanceof RangeUnsupportedError)) {
      await saveRangeState(partial, spec, segments).catch(() => undefined);
    }
    const reason = error instanceof RangeUnsupportedError
      ? error
      : localAbort.signal.aborted
        ? localAbort.signal.reason
        : error;
    if (reason instanceof RangeUnsupportedError) throw reason;
    if (reason instanceof ModelDownloadError) throw reason;
    if (signal.aborted) throw signal.reason ?? new ModelDownloadError("Download aborted.");
    throw new ModelDownloadError(`The ${label} download failed: ${(reason as Error)?.message ?? String(reason)}`);
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    signal.removeEventListener("abort", forwardAbort);
  }
}

async function downloadSingle(ctx: {
  url: string;
  target: string;
  partial: string;
  spec: ModelFileSpec;
  signal: AbortSignal;
  stallMs: number;
  label: string;
  onProgress?: (receivedBytes: number) => void;
  onNote?: (event: string, data: Record<string, unknown>) => void;
}): Promise<{ path: string; streams: number; resumedBytes: number }> {
  const { url, target, partial, spec, signal, stallMs, label, onProgress, onNote } = ctx;
  if (existsSync(rangeStatePath(partial))) {
    await fs.rm(rangeStatePath(partial), { force: true }).catch(() => undefined);
    await fs.rm(partial, { force: true }).catch(() => undefined);
  }

  let have = 0;
  try {
    const size = (await fs.stat(partial)).size;
    if (size > 0 && size <= spec.bytes) have = size;
    else await fs.rm(partial, { force: true });
  } catch {
    have = 0;
  }

  const localAbort = new AbortController();
  const forwardAbort = () => localAbort.abort(signal.reason ?? new ModelDownloadError("Download aborted."));
  if (signal.aborted) forwardAbort();
  signal.addEventListener("abort", forwardAbort, { once: true });

  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const armStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => localAbort.abort(new ModelDownloadError("The download stalled.")), stallMs);
  };

  onProgress?.(have);
  onNote?.("download-start", { url, streams: 1, resumeFrom: have, bytes: spec.bytes });

  try {
    armStall();
    const response =
      have < spec.bytes
        ? await releaseFetch(url, { headers: have > 0 ? { Range: `bytes=${have}-` } : {}, signal: localAbort.signal })
        : null;
    const hash = createSha256();
    let resumedBytes = 0;

    if (response) {
      if (response.status === 404 || response.status === 403) {
        throw new ModelDownloadError(`The ${label} isn't available (HTTP ${response.status}).`);
      }
      if (!response.ok || !response.body) {
        throw new ModelDownloadError(`The ${label} download failed (HTTP ${response.status}).`);
      }
      const range = response.headers.get("content-range");
      const resumed = response.status === 206 && have > 0 && range?.startsWith(`bytes ${have}-`) === true;
      if (!resumed) have = 0;
      resumedBytes = have;
      const expected = spec.bytes - have;
      const length = Number.parseInt(response.headers.get("content-length") ?? "", 10);
      if (Number.isFinite(length) && length !== expected) {
        throw new ModelDownloadError(`The ${label} download has the wrong size (${length}, expected ${expected}).`);
      }
      if (resumed) {
        await updateHashFromFile(partial, hash, localAbort.signal);
      }

      const out = await fs.open(partial, resumed ? "r+" : "w");
      const buf = new Uint8Array(WRITE_BUFFER_BYTES);
      let fill = 0;
      let writePos = have;
      let received = have;
      let lastReport = have;

      const flush = async () => {
        if (fill === 0) return;
        await writeAllAt(out, buf, fill, writePos);
        writePos += fill;
        fill = 0;
      };

      try {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          armStall();
          received += chunk.byteLength;
          if (received > spec.bytes) {
            throw new ModelDownloadError(`The ${label} download is larger than expected.`);
          }
          hash.update(chunk);
          if (chunk.byteLength >= WRITE_BUFFER_BYTES) {
            await flush();
            await writeAllAt(out, chunk, chunk.byteLength, writePos);
            writePos += chunk.byteLength;
          } else {
            if (fill + chunk.byteLength > WRITE_BUFFER_BYTES) await flush();
            buf.set(chunk, fill);
            fill += chunk.byteLength;
          }
          if (received - lastReport >= PROGRESS_INTERVAL_BYTES || received === spec.bytes) {
            lastReport = received;
            onProgress?.(received);
          }
        }
        await flush();
      } finally {
        await out.close();
      }
      if (received !== spec.bytes) {
        throw new ModelDownloadError(`The ${label} download ended early (${received} of ${spec.bytes} bytes).`);
      }
    } else {
      resumedBytes = have;
      await updateHashFromFile(partial, hash, localAbort.signal);
    }

    const actualSha = hash.digest("hex");
    await finalizePartial(partial, target, spec, actualSha, label);
    return { path: target, streams: 1, resumedBytes };
  } catch (error) {
    const reason = localAbort.signal.aborted ? localAbort.signal.reason : error;
    if (reason instanceof ModelDownloadError) throw reason;
    if (signal.aborted) throw signal.reason ?? new ModelDownloadError("Download aborted.");
    throw new ModelDownloadError(`The ${label} download failed: ${(reason as Error)?.message ?? String(reason)}`);
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    signal.removeEventListener("abort", forwardAbort);
  }
}

const runCommand = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ stdout: string; code: number | null; notFound: boolean }> =>
  new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: { stdout: string; code: number | null; notFound: boolean }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    let child: ChildProcess;
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch (error) {
      finish({ stdout: "", code: null, notFound: (error as NodeJS.ErrnoException)?.code === "ENOENT" });
      return;
    }
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore kill failures on already-exited child.
      }
      finish({ stdout, code: null, notFound: false });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 16_384) stdout += chunk;
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish({ stdout: "", code: null, notFound: error?.code === "ENOENT" });
    });
    child.on("close", (code) => {
      finish({ stdout, code, notFound: false });
    });
  });

/**
 * Checks the OS metered-connection flag (Windows ConnectionCost, Linux NetworkManager Metered,
 * macOS primary interface EXPENSIVE / CONSTRAINED flags for Personal Hotspot / Low Data Mode).
 *
 * Used only to hold off speculative background model prefetch — explicit user actions (clicking
 * Dictate or enabling Wake Word) still download normally. Fails open (`false`) on error/timeout.
 */
export async function isMeteredConnection(): Promise<boolean> {
  const override = process.env.STELLA_METERED_NETWORK?.trim();
  if (override === "1" || override === "true") return true;
  if (override === "0" || override === "false") return false;

  if (process.platform === "win32") {
    const ps = [
      "$ErrorActionPreference='SilentlyContinue'",
      "$null=[Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]",
      "$p=[Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile()",
      "if($null -eq $p){'unknown';exit 0}",
      "$c=$p.GetConnectionCost()",
      "if($c.OverDataLimit -or $c.Roaming -or $c.NetworkCostType -eq 'Fixed' -or $c.NetworkCostType -eq 'Variable'){'metered'}else{'unmetered'}",
    ].join("; ");
    const res = await runCommand(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps],
      3_000,
    );
    return res.code === 0 && res.stdout.trim().toLowerCase() === "metered";
  }

  if (process.platform === "linux") {
    // NetworkManager NMMetered enum: 0=UNKNOWN, 1=YES, 2=NO, 3=GUESS_YES, 4=GUESS_NO.
    const bus = await runCommand(
      "busctl",
      ["get-property", "org.freedesktop.NetworkManager", "/org/freedesktop/NetworkManager", "org.freedesktop.NetworkManager", "Metered"],
      2_000,
    );
    if (bus.code === 0) {
      const m = bus.stdout.match(/\bu\s+(\d+)\b/);
      const val = m ? Number.parseInt(m[1], 10) : 0;
      return val === 1 || val === 3;
    }
    if (bus.notFound) {
      const gdbus = await runCommand(
        "gdbus",
        ["call", "--system", "--dest", "org.freedesktop.NetworkManager", "--object-path", "/org/freedesktop/NetworkManager", "--method", "org.freedesktop.DBus.Properties.Get", "org.freedesktop.NetworkManager", "Metered"],
        2_000,
      );
      if (gdbus.code === 0) {
        const m = gdbus.stdout.match(/uint32\s+(\d+)/);
        const val = m ? Number.parseInt(m[1], 10) : 0;
        return val === 1 || val === 3;
      }
    }
    return false;
  }

  if (process.platform === "darwin") {
    const rt4 = await runCommand("/sbin/route", ["-n", "get", "default"], 2_000);
    let iface = rt4.code === 0 ? rt4.stdout.match(/^\s*interface:\s*([a-zA-Z0-9._-]+)\s*$/m)?.[1] : undefined;
    if (!iface) {
      const rt6 = await runCommand("/sbin/route", ["-n", "get", "-inet6", "default"], 2_000);
      if (rt6.code === 0) iface = rt6.stdout.match(/^\s*interface:\s*([a-zA-Z0-9._-]+)\s*$/m)?.[1];
    }
    if (!iface) return false;
    const ifc = await runCommand("/sbin/ifconfig", ["-v", iface], 2_000);
    if (ifc.code !== 0) return false;
    // IFEF_EXPENSIVE (Personal Hotspot / Cellular) and IFXF_CONSTRAINED (Low Data Mode).
    for (const line of ifc.stdout.split("\n")) {
      if (/\b(?:eflags|xflags)=/.test(line) && /\b(?:EXPENSIVE|CONSTRAINED)\b/.test(line)) {
        return true;
      }
    }
    return false;
  }

  return false;
}
