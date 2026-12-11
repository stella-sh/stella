// The Phonon-2.5 speech model that local dictation runs (engine/phonon, Linux and Windows).
//
// One immutable file, named by its SHA-256 on dl.stella.sh (scripts/publish-dictation-model.mjs puts
// it there). It downloads in the background a while after launch, so the first window and first-run
// setup never wait on it, and at once when someone dictates before it's here. The download resumes
// from what an earlier one left (an HTTP Range request onto `<file>.partial`), is checked against its
// size and SHA-256, and becomes the model only by a rename, so a half-written model never loads.
//
// The SHA-256 is checked once, when the file arrives (or when a model of unknown origin is first
// used), and recorded beside it (`<file>.verified`: the hash and the identity of the file that had it:
// volume, file id, size, modified and changed times). Later launches trust that record while the same
// file is there unchanged, so the first dictation after a launch never re-reads 173 MB before it can
// start (a fraction of a second to over a second on a laptop, plus 173 MB of file cache).
//
// When upgrading from v1 (`PHONON_MODEL_V1`) to v2 (`PHONON_MODEL`), an existing v1 file stays ready
// and usable for dictation the entire time v2 downloads in the background. v1 is only removed after
// v2 is SHA-256 verified on disk AND successfully loaded by the engine.

import { createHash, randomUUID } from "node:crypto";
import { type BigIntStats, createReadStream, existsSync, promises as fs, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getFileLogger } from "@stella/node-shared/observability/file-logger";

export type PhononModelSpec = {
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
};

/** v2 streaming-layer Phonon-2.5 model (<=100 MB RAM, <0.05 s cold start, <1 ms key-up). */
export const PHONON_MODEL: PhononModelSpec = {
  name: "phonon-2.5",
  bytes: 173_342_720,
  sha256: "07f59019121857fee19e07398356e6c9ce4051f6b6b00bf69b64e13469ca7955",
} as const;

/** Previous v1 resident Phonon-2.5 model — kept working during background upgrade to v2. */
export const PHONON_MODEL_V1: PhononModelSpec = {
  name: "phonon-2.5",
  bytes: 155_821_949,
  sha256: "c7d89b708051ca9a6cf0c82b4d7a96843570b32871b0e7f8e1952660fb275c3c",
} as const;

const engineSupportsV2 = (): boolean =>
  (process.env.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/).includes("local-dictation-v2");

const activeTargetSpec = (): PhononModelSpec => (engineSupportsV2() ? PHONON_MODEL : PHONON_MODEL_V1);

const fileNameOf = (spec: PhononModelSpec): string => `${spec.name}-${spec.sha256.slice(0, 12)}.sphn`;

/** Where a published model lives: `<releases>/models/dictation/<name>/<sha256>/<name>.sphn`. */
export const phononModelUrl = (spec: PhononModelSpec = activeTargetSpec()): string => {
  const explicit = process.env.STELLA_DICTATION_MODEL_URL?.trim();
  if (explicit) return explicit;
  const base = (process.env.STELLA_RELEASES_URL?.trim() || "https://dl.stella.sh").replace(/\/+$/, "");
  return `${base}/models/dictation/${spec.name}/${spec.sha256}/${spec.name}.sphn`;
};

/** The launchers' install root (STELLA_LAUNCHER_DATA_DIR, as chrome-runtime.ts reads it), else where it would be: local, never roaming. */
const installRoot = (): string => {
  const launcher = process.env.STELLA_LAUNCHER_DATA_DIR?.trim() || process.env.STELLA_LAUNCHER_ROOT?.trim();
  if (launcher) return path.resolve(launcher.replace(/^~(?=$|[\\/])/, os.homedir()));
  if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Stella");
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "Stella");
  const xdg = process.env.XDG_DATA_HOME?.trim();
  return path.join(xdg || path.join(os.homedir(), ".local", "share"), "stella");
};

export const modelDir = (): string => path.join(installRoot(), "models", "dictation");
export const modelPath = (spec: PhononModelSpec = activeTargetSpec()): string => path.join(modelDir(), fileNameOf(spec));

/** How long after launch the background download starts: setup and the first window come first. */
const BACKGROUND_DELAY_MS = 45_000;
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;
/** Nothing arrived for this long: the connection is dead even if the socket isn't. */
const STALL_MS = 60_000;
/** Another Stella on this computer holds the download; look again after this. */
const LOCK_RETRY_MS = 15_000;
/** Someone is waiting on the model (a dictation): retry this soon, and give up on their behalf after this many failures in a row. */
const WAITED_RETRY_MS = 5_000;
const WAITER_FAILURES = 3;

/** Download locks this process holds now, by token: shared by every host generation in it (a host swap
 * reloads this module), so a lock with this process's pid is stale only when no generation holds it. */
const heldLocks: Set<string> = ((globalThis as Record<symbol, unknown>)[Symbol.for("stella.localDictation.heldLocks")] ??= new Set<string>()) as Set<string>;

/** The installed model for `spec`, if it is there whole (a short file never counts). */
const installedSpec = (spec: PhononModelSpec): string | null => {
  const file = modelPath(spec);
  try {
    return statSync(file).size === spec.bytes ? file : null;
  } catch {
    return null;
  }
};

export type ModelState =
  | { phase: "ready"; path: string }
  | { phase: "missing" }
  | { phase: "downloading"; receivedBytes: number; totalBytes: number }
  | { phase: "failed"; receivedBytes: number; totalBytes: number; error: string };

class ModelDownloadError extends Error {}

const note = (event: string, fields: Record<string, unknown>, warn = false): void => {
  const logger = getFileLogger();
  if (warn) logger?.warn(`local-dictation.${event}`, fields);
  else logger?.process(`local-dictation.${event}`, fields);
  console.error(`[local-dictation] ${event}`, JSON.stringify(fields));
};

const pidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const hashFile = (file: string, hash: ReturnType<typeof createHash>): Promise<void> =>
  new Promise((resolve, reject) => {
    const stream = createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve());
  });

type VerifiedStamp = { sha256: string; identity: string };

const stampPath = (file: string): string => `${file}.verified`;

/** Which file this is, and whether it changed: replacing, rewriting or restoring it changes one of these. */
const identityOf = (st: BigIntStats): string => [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");

const pathIdentity = async (file: string): Promise<string | null> => {
  try {
    return identityOf(await fs.stat(file, { bigint: true }));
  } catch {
    return null;
  }
};

/** `identity` is a file that hashed to `spec`: one launch records it, so later ones needn't read it again. */
const writeStamp = async (file: string, spec: PhononModelSpec, identity: string): Promise<void> => {
  const staged = `${stampPath(file)}.${process.pid}.${randomUUID().slice(0, 8)}`;
  try {
    const stamp: VerifiedStamp = { sha256: spec.sha256, identity };
    await fs.writeFile(staged, JSON.stringify(stamp));
    // One try: a scanner holding the record only means the next launch hashes the file again.
    await fs.rename(staged, stampPath(file));
  } catch {
    await fs.rm(staged, { force: true }).catch(() => undefined);
  }
};

/** The file now at `file` is the very one whose hash was recorded: its identity, if so. */
const stampedIdentity = async (file: string, spec: PhononModelSpec): Promise<string | null> => {
  try {
    const [identity, raw] = await Promise.all([pathIdentity(file), fs.readFile(stampPath(file), "utf8")]);
    const stamp = JSON.parse(raw) as Partial<VerifiedStamp>;
    return identity !== null && stamp.sha256 === spec.sha256 && stamp.identity === identity ? identity : null;
  } catch {
    return null;
  }
};

/** `ok`: the file at `file` (`identity`) has `spec`'s hash. `identity` is null when there was no file, or it
 * changed while it was read (the result says nothing then). */
type Check = { ok: boolean; identity: string | null };

/** Hashes one open file, and counts the result only if that same file, unchanged, is still at `file`. */
const hashCheck = async (file: string, spec: PhononModelSpec): Promise<Check> => {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(file, "r");
  } catch {
    return { ok: false, identity: null };
  }
  try {
    const before = identityOf(await handle.stat({ bigint: true }));
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1 << 20);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      total += bytesRead;
    }
    const after = identityOf(await handle.stat({ bigint: true }));
    if (after !== before || (await pathIdentity(file)) !== before) return { ok: false, identity: null };
    return { ok: total === spec.bytes && hash.digest("hex") === spec.sha256, identity: before };
  } catch {
    return { ok: false, identity: null };
  } finally {
    await handle.close().catch(() => undefined);
  }
};

/** Verified without reading the file when its record matches; otherwise hashed, and recorded if it matches. */
const verifyInstalled = async (file: string, spec: PhononModelSpec): Promise<Check> => {
  const stamped = await stampedIdentity(file, spec);
  if (stamped) return { ok: true, identity: stamped };
  // A file replaced while it was read (another Stella installing it) is read again.
  let check: Check = { ok: false, identity: null };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    check = await hashCheck(file, spec);
    if (check.identity !== null || !existsSync(file)) break;
  }
  if (check.ok && check.identity) await writeStamp(file, spec, check.identity);
  else if (check.identity) await fs.rm(stampPath(file), { force: true }).catch(() => undefined);
  return check;
};

/** Windows: an antivirus scanning the file it just saw written holds it for a moment, and the rename fails until it lets go. */
const renameWithRetry = async (from: string, to: string): Promise<void> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 20 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
};

const isLockHeld = async (lockFile: string): Promise<boolean> => {
  const owner = await fs.readFile(lockFile, "utf8").catch(() => "");
  if (!owner) return false;
  const pid = Number.parseInt(owner.split(":")[0] ?? "", 10);
  return pid === process.pid ? heldLocks.has(owner) : pidAlive(pid);
};

export class PhononModel {
  private readonly target: PhononModelSpec;
  /** Explicitly older superseded specs (empty when running on a v1-only engine so newer models are never touched). */
  private readonly superseded: readonly PhononModelSpec[];
  private readonly fallback: PhononModelSpec | null;
  private state: ModelState;
  /** The target file this process has seen pass its check (by identity), and the one it last judged. */
  private verifiedIdentity: string | null = null;
  private checkedIdentity: string | null = null;
  private verifying: Promise<Check> | null = null;
  private lastReceivedBytes = 0;
  private running: Promise<string> | null = null;
  private waiters: Array<{ resolve: (file: string) => void; reject: (error: Error) => void; failures: number }> = [];
  private abort: AbortController | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private backgroundTimer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private disposed = false;
  private readonly listeners = new Set<(state: ModelState) => void>();

  constructor() {
    this.target = activeTargetSpec();
    const isV2 = this.target.sha256 !== PHONON_MODEL_V1.sha256;
    this.superseded = isV2 ? [PHONON_MODEL_V1] : [];
    this.fallback = isV2 ? PHONON_MODEL_V1 : null;
    const ready = this.installedBest();
    this.state = ready ? { phase: "ready", path: ready } : { phase: "missing" };
  }

  /** Expected size of the target model (used for setup progress before download starts). */
  targetBytes(): number {
    return this.target.bytes;
  }

  /** Expected path of the target model on disk. */
  targetPath(): string {
    return modelPath(this.target);
  }

  /** True when the target (latest supported) model file is present on disk with the expected size. */
  hasTarget(): boolean {
    return installedSpec(this.target) !== null;
  }

  /** True when `file` is the target model path (not an older fallback like v1). */
  isTargetPath(file: string | null | undefined): boolean {
    return file === modelPath(this.target);
  }

  /** True if any older superseded model (e.g. v1) is still present on disk. */
  hasSuperseded(): boolean {
    return this.superseded.some((spec) => existsSync(modelPath(spec)));
  }

  /** Verifies the on-disk target model: by its record from an earlier hash when the file is unchanged,
   * else by hashing it (cached once verified in this process). */
  async verifyTargetOnDisk(): Promise<boolean> {
    const file = modelPath(this.target);
    const now = await pathIdentity(file);
    if (now !== null && now === this.verifiedIdentity) {
      this.checkedIdentity = now;
      return true;
    }
    // A hover, the press and the upgrade check can all ask at once: they share one check.
    const verifying = (this.verifying ??= verifyInstalled(file, this.target).finally(() => {
      if (this.verifying === verifying) this.verifying = null;
    }));
    const check = await verifying;
    this.checkedIdentity = check.identity;
    if (check.ok) this.verifiedIdentity = check.identity;
    else if (check.identity === this.verifiedIdentity) this.verifiedIdentity = null;
    return check.ok;
  }

  /** Rejects a corrupted or unloadable target model file, falls back to v1 if present, and schedules re-download. */
  async invalidateTarget(reason: string): Promise<void> {
    const target = modelPath(this.target);
    const judged = this.checkedIdentity;
    this.verifiedIdentity = null;
    this.checkedIdentity = null;
    // Only the file that was judged goes: another Stella may have put a good one in its place since.
    const replaced = judged !== null && (await pathIdentity(target)) !== judged;
    note("model-target-invalidated", { path: target, reason, replaced }, true);
    if (!replaced) {
      await fs.rm(target, { force: true }).catch(() => undefined);
      await fs.rm(stampPath(target), { force: true }).catch(() => undefined);
    }
    const fallbackPath = this.installedFallback();
    if (fallbackPath) {
      this.set({ phase: "ready", path: fallbackPath });
      this.scheduleBackground();
    } else {
      this.set({ phase: "missing" });
    }
  }

  private installedFallback(): string | null {
    return this.fallback ? installedSpec(this.fallback) : null;
  }

  private installedBest(): string | null {
    return installedSpec(this.target) ?? this.installedFallback();
  }

  current(): ModelState {
    if (this.state.phase === "ready") {
      if (!existsSync(this.state.path)) {
        this.verifiedIdentity = null;
        const best = this.installedBest();
        if (best) {
          this.state = { phase: "ready", path: best };
        } else if (this.running) {
          this.state = { phase: "downloading", receivedBytes: this.lastReceivedBytes, totalBytes: this.target.bytes };
        } else {
          this.state = { phase: "missing" };
        }
      }
      return this.state;
    }
    // Peer process may have finished installing the model while we were waiting or failed.
    const best = this.installedBest();
    if (best) {
      this.state = { phase: "ready", path: best };
    }
    return this.state;
  }

  onChange(listener: (state: ModelState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Starts the download a while after launch, unless the target model is already here.
   * For existing v1 users, this silently upgrades to v2 in the background while v1 stays ready. */
  scheduleBackground(): void {
    if (this.hasTarget() || this.running || this.backgroundTimer || this.retryTimer || this.disposed) return;
    this.backgroundTimer = setTimeout(() => {
      this.backgroundTimer = null;
      if (!this.hasTarget() && !this.running && !this.disposed) this.run();
    }, BACKGROUND_DELAY_MS);
    this.backgroundTimer.unref?.();
  }

  /** Starts a silent background upgrade to the target model immediately (when running on v1). */
  triggerBackgroundUpgrade(): void {
    if (this.hasTarget() || this.running || this.disposed) return;
    if (this.backgroundTimer) {
      clearTimeout(this.backgroundTimer);
      this.backgroundTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.run();
  }

  /** The best usable model path right now. If v1 is present while v2 is not yet downloaded, returns
   * v1 immediately (dictation is never blocked) and kicks off the silent background upgrade to v2. */
  ensure(): Promise<string> {
    const state = this.current();
    if (state.phase === "ready") {
      if (!this.isTargetPath(state.path)) this.triggerBackgroundUpgrade();
      return Promise.resolve(state.path);
    }
    if (this.disposed) return Promise.reject(new Error("Stella is closing."));
    if (this.backgroundTimer) {
      clearTimeout(this.backgroundTimer);
      this.backgroundTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const waiting = new Promise<string>((resolve, reject) => this.waiters.push({ resolve, reject, failures: 0 }));
    if (!this.running) this.run();
    return waiting;
  }

  /** Removes explicitly older superseded models (e.g. v1) ONLY once the target model is verified on
   * disk and the caller has confirmed the engine successfully loaded the target model. Never touches
   * newer models or any other version's active `.partial`/`.lock` files. */
  async removeSuperseded(): Promise<void> {
    if (this.superseded.length === 0) return;
    if (!(await this.verifyTargetOnDisk())) return;
    let removed = 0;
    for (const oldSpec of this.superseded) {
      const oldFile = modelPath(oldSpec);
      const oldLock = `${oldFile}.lock`;
      if (await isLockHeld(oldLock)) continue;
      if (existsSync(oldFile)) {
        await fs.rm(oldFile, { force: true }).catch(() => undefined);
        if (!existsSync(oldFile)) removed += 1;
      }
      if (!existsSync(oldFile)) await fs.rm(stampPath(oldFile), { force: true }).catch(() => undefined);
      await fs.rm(`${oldFile}.partial`, { force: true }).catch(() => undefined);
    }
    if (removed > 0) note("model-superseded-removed", { removed, kept: fileNameOf(this.target) });
  }

  /** Stops any download and waits until it has let go of the partial file and its lock (a host swap
   * starts the next generation's downloader only after this). */
  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.backgroundTimer) clearTimeout(this.backgroundTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.backgroundTimer = null;
    this.retryTimer = null;
    this.abort?.abort(new ModelDownloadError("Stella is closing."));
    this.settleWaiters(new Error("Stella is closing."));
    await this.running?.catch(() => undefined);
  }

  private set(state: ModelState): void {
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }

  /** Updates download/failure state only when no usable fallback model (v1) is keeping dictation ready. */
  private setDownloadProgress(receivedBytes: number): void {
    this.lastReceivedBytes = receivedBytes;
    const fallbackPath = this.installedFallback();
    if (fallbackPath) {
      if (this.state.phase !== "ready" || this.state.path !== fallbackPath) {
        this.set({ phase: "ready", path: fallbackPath });
      }
      return;
    }
    this.set({ phase: "downloading", receivedBytes, totalBytes: this.target.bytes });
  }

  private settleWaiters(result: string | Error): void {
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) {
      if (typeof result === "string") waiter.resolve(result);
      else waiter.reject(result);
    }
  }

  private adoptInstalledTarget(): string | null {
    const target = installedSpec(this.target);
    if (!target) return null;
    this.failures = 0;
    this.set({ phase: "ready", path: target });
    this.settleWaiters(target);
    return target;
  }

  private run(): void {
    const started = Date.now();
    const isUpgrade = this.installedFallback() !== null;
    this.running = this.download()
      .then((file) => {
        this.failures = 0;
        note(isUpgrade ? "model-upgrade-ready" : "model-ready", { path: file, ms: Date.now() - started });
        this.set({ phase: "ready", path: file });
        this.settleWaiters(file);
        return file;
      })
      .catch((error: Error) => {
        if (this.disposed) {
          this.settleWaiters(error);
          throw error;
        }
        const locked = error instanceof LockedError;
        if (!locked) this.failures += 1;
        const fallbackPath = this.installedFallback();
        note(
          fallbackPath ? "model-upgrade-failed" : "model-download-failed",
          { error: error.message, failures: this.failures },
          true,
        );
        if (fallbackPath) {
          // Keep dictation seamlessly ready on v1 while retrying the background v2 upgrade.
          if (this.state.phase !== "ready" || this.state.path !== fallbackPath) {
            this.set({ phase: "ready", path: fallbackPath });
          }
          this.settleWaiters(fallbackPath);
        } else {
          const received =
            this.state.phase === "downloading" || this.state.phase === "failed"
              ? this.state.receivedBytes
              : this.lastReceivedBytes;
          this.set({ phase: "failed", receivedBytes: received, totalBytes: this.target.bytes, error: error.message });
          // A dictation waiting on the model rides out a blip (the download resumes in a few seconds) and
          // is told only after several failures in a row.
          if (!locked) {
            for (const waiter of this.waiters) waiter.failures += 1;
            const failed = this.waiters.filter((waiter) => waiter.failures >= WAITER_FAILURES);
            this.waiters = this.waiters.filter((waiter) => waiter.failures < WAITER_FAILURES);
            for (const waiter of failed) waiter.reject(error);
          }
        }
        const delay = locked
          ? LOCK_RETRY_MS
          : this.waiters.length > 0
            ? WAITED_RETRY_MS
            : Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.max(0, this.failures - 1));
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          if (this.disposed || this.running) return;
          // If a peer host finished installing the target while we waited on its lock, adopt & settle waiters!
          if (this.adoptInstalledTarget()) return;
          this.run();
        }, delay);
        this.retryTimer.unref?.();
        throw error;
      })
      .finally(() => {
        this.running = null;
      });
    void this.running.catch(() => undefined);
  }

  private async download(): Promise<string> {
    const dir = modelDir();
    const target = modelPath(this.target);
    const partial = `${target}.partial`;
    await fs.mkdir(dir, { recursive: true });
    const release = await this.lock(`${target}.lock`);
    try {
      if (installedSpec(this.target)) {
        if ((await verifyInstalled(target, this.target)).ok) return target;
        // On-disk target matched size but failed SHA-256: delete corrupt copy and re-download cleanly.
        await fs.rm(target, { force: true });
        await fs.rm(stampPath(target), { force: true }).catch(() => undefined);
      } else {
        await fs.rm(target, { force: true });
      }
      return await this.fetchInto(partial, target);
    } finally {
      await release();
    }
  }

  /** One downloader on this computer at a time. The lock file appears whole, with its owner, in one
   * step (a hard link of a file already written), so nobody reads it half-made. A lock whose process
   * is gone, or this process's when no host generation here holds it, is taken over. */
  private async lock(file: string): Promise<() => Promise<void>> {
    const token = `${process.pid}:${randomUUID()}`;
    const staged = `${file}.${process.pid}.${randomUUID().slice(0, 8)}`;
    await fs.writeFile(staged, token);
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await fs.link(staged, file);
          heldLocks.add(token);
          return async () => {
            heldLocks.delete(token);
            const held = await fs.readFile(file, "utf8").catch(() => "");
            if (held === token) await fs.rm(file, { force: true });
          };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          const owner = await fs.readFile(file, "utf8").catch(() => "");
          const pid = Number.parseInt(owner.split(":")[0] ?? "", 10);
          const live = pid === process.pid ? heldLocks.has(owner) : pidAlive(pid);
          if (live) throw new LockedError();
          await fs.rm(file, { force: true });
        }
      }
      throw new LockedError();
    } finally {
      await fs.rm(staged, { force: true }).catch(() => undefined);
    }
  }

  private async fetchInto(partial: string, target: string): Promise<string> {
    const spec = this.target;
    let have = await fs.stat(partial).then((s) => s.size, () => 0);
    if (have > spec.bytes) {
      await fs.rm(partial, { force: true });
      have = 0;
    }
    const url = phononModelUrl(spec);
    const abort = new AbortController();
    this.abort = abort;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const armStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => abort.abort(new ModelDownloadError("The download stalled.")), STALL_MS);
    };
    this.setDownloadProgress(have);
    note(this.installedFallback() ? "model-upgrade-download" : "model-download", { url, resumeFrom: have });
    try {
      armStall();
      const response =
        have < spec.bytes
          ? await fetch(url, { headers: have > 0 ? { Range: `bytes=${have}-` } : {}, signal: abort.signal })
          : null;
      const hash = createHash("sha256");
      if (response) {
        if (response.status === 404 || response.status === 403) {
          throw new ModelDownloadError(`The dictation model isn't available (HTTP ${response.status}).`);
        }
        if (!response.ok || !response.body) throw new ModelDownloadError(`The dictation model download failed (HTTP ${response.status}).`);
        // Append only when the server resumed exactly where the partial file ends.
        const range = response.headers.get("content-range");
        const resumed = response.status === 206 && have > 0 && range?.startsWith(`bytes ${have}-`) === true;
        if (!resumed) have = 0;
        const expected = spec.bytes - have;
        const length = Number.parseInt(response.headers.get("content-length") ?? "", 10);
        if (Number.isFinite(length) && length !== expected) {
          throw new ModelDownloadError(`The dictation model download has the wrong size (${length}, expected ${expected}).`);
        }
        if (resumed) await hashFile(partial, hash);
        const out = await fs.open(partial, resumed ? "a" : "w");
        let received = have;
        let lastReport = 0;
        try {
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            armStall();
            received += chunk.byteLength;
            if (received > spec.bytes) throw new ModelDownloadError("The dictation model download is larger than expected.");
            hash.update(chunk);
            for (let offset = 0; offset < chunk.byteLength; ) {
              const { bytesWritten } = await out.write(chunk, offset, chunk.byteLength - offset);
              if (bytesWritten <= 0) throw new ModelDownloadError("Writing the dictation model failed.");
              offset += bytesWritten;
            }
            if (received - lastReport >= 1 << 20 || received === spec.bytes) {
              lastReport = received;
              this.setDownloadProgress(received);
            }
          }
          await out.sync();
        } finally {
          await out.close();
        }
        // A clean end of stream can still be a truncated body: count it.
        if (received !== spec.bytes) throw new ModelDownloadError(`The dictation model download ended early (${received} of ${spec.bytes} bytes).`);
      } else {
        await hashFile(partial, hash);
      }
      // What is on disk, not what arrived, becomes the model.
      const onDisk = (await fs.stat(partial)).size;
      if (onDisk !== spec.bytes) {
        await fs.rm(partial, { force: true });
        throw new ModelDownloadError(`The dictation model file is ${onDisk} bytes, not ${spec.bytes}.`);
      }
      const actual = hash.digest("hex");
      if (actual !== spec.sha256) {
        await fs.rm(partial, { force: true });
        throw new ModelDownloadError(`The dictation model download was corrupted (sha256 ${actual.slice(0, 12)}…).`);
      }
      await fs.rm(stampPath(target), { force: true }).catch(() => undefined);
      const hashed = await fs.stat(partial, { bigint: true });
      await renameWithRetry(partial, target);
      // The record names the file just hashed: same volume, file id, size and contents' time (a rename
      // changes only its change time).
      const placed = await fs.stat(target, { bigint: true }).catch(() => null);
      if (placed && placed.dev === hashed.dev && placed.ino === hashed.ino && placed.size === hashed.size && placed.mtimeNs === hashed.mtimeNs) {
        await writeStamp(target, spec, identityOf(placed));
      }
      return target;
    } catch (error) {
      const reason = abort.signal.aborted ? abort.signal.reason : error;
      if (reason instanceof ModelDownloadError) throw reason;
      throw new ModelDownloadError(`The dictation model download failed: ${(reason as Error)?.message ?? String(reason)}`);
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      if (this.abort === abort) this.abort = null;
    }
  }
}

class LockedError extends ModelDownloadError {
  constructor() {
    super("Another Stella on this computer is downloading the dictation model.");
  }
}
