import { savedAgeMs, steadyNow } from "@stella/contracts/server-clock";
import {
  promises as fs,
  unwatchFile,
  watch,
  watchFile,
  type FSWatcher,
  type Stats,
} from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

import {
  BackendClient,
  BackendRequestError,
} from "@stella/contracts/backend/client";
import type { MemorySyncListing } from "@stella/contracts/backend/home";
import type {
  MemorySyncEraseResult,
  MemorySyncFailure,
  MemorySyncStatus,
} from "@stella/contracts/desktop/memory-sync";
import {
  MEMORY_MERGE_AGENT_PREFIX,
  MEMORY_SYNC_MAX_BYTES,
  isSyncedMemoryPath,
  memorySyncTooLargeMessage,
} from "@stella/node-shared/memory/memory-client.js";
import {
  MEMORIES_DIR,
  PERSONALITY_FILE,
} from "@stella/node-shared/memory/memory-layout.js";
import { tokenSubject } from "../engine-account-access.js";
import {
  LocalMemoryFiles,
  MemoriesRootChanged,
  sameMemoriesRoot,
  sha256Hex,
  type MemoriesRoot,
} from "./local-memory-files.js";
import { memoryMergeBrief, type MemoryMerge } from "./memory-merge-brief.js";
import {
  planMemorySync,
  type MemorySyncAction,
  type SyncedPair,
} from "./memory-sync-plan.js";

const STATE_DIR = "memory-sync";
const STATE_FILE = "state.json";
const CONFLICTS_DIR = "conflicts";

const PERIODIC_MS = 3 * 60_000;
const FOCUS_MIN_GAP_MS = 30_000;
const LOCAL_DEBOUNCE_MS = 1_500;
const POLL_MS = 2_000;
const SIGN_IN_DELAY_MS = 1_000;
const UNSETTLED_RETRY_MS = 5_000;
const UNSETTLED_RETRIES = 3;
const ERROR_RETRY_MIN_MS = 60_000;
const ERROR_RETRY_MAX_MS = 30 * 60_000;
const NOT_READY_RETRY_MS = 30_000;
const MERGE_SHOWN_MS = 24 * 60 * 60_000;
const MERGE_ATTEMPTS = 3;
/** Saved copies no merge job lists are taken up again when this recent: what a crash could have left unlisted. */
const UNLISTED_COPY_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const STATE_BACKUP_FILE = "state.prev.json";
/** Beside each saved copy, in its stamp folder: the account and memory epoch the copy was taken in. */
const ORIGIN_FILE = ".origin.json";
/** In a stamp folder: the merged file each agent writes, and the account's version it was given to merge with. */
const MERGED_DIR = "merged";
const BASE_DIR = "base";
/** An ended job's agent is asked to stop after this long, until it is confirmed to have ended. */
const RUNNER_SETTLE_MS = 60 * 60_000;
const REFUSED_RETRY_MS = 6 * 60 * 60_000;

type Refusal = { sha: string; at: number; reason: string };

/**
 * The account and memory epoch a saved copy was taken in. An epoch ends when that account's memory is erased, so a copy
 * is merged only for its own account, and only in its own epoch unless this computer's memory is being imported.
 */
type Origin = { owner: string | null; epoch: string | null };

/**
 * One saved copy of an edit and the job of merging it. The copy is the job's identity and its receipt: the merge agent
 * writes the merged file beside it and then deletes it, and until then the job stays listed, dispatched again when an
 * attempt ends without merging. The app itself puts the merged file in place, only while the job's account and epoch
 * are current and the live file still holds the version the agent was given (`base`).
 *
 * `runners` names every agent dispatched for the job, chosen and saved before each dispatch, so each can be stopped.
 */
type PendingMerge = MemoryMerge &
  Origin & {
    dispatchedAt: number | null;
    attempts?: number;
    runners: string[];
    base?: string | null;
  };

/** An agent dispatched for a job that has ended, kept until it is known not to be running. */
type RunnerDebt = { id: string; at: number };

type SyncState = {
  version: 1;
  owner: string | null;
  epoch: string | null;
  files: Record<string, SyncedPair>;
  /**
   * The memories/ folder the memories/ pairs in `files` were verified against. Only that folder
   * may turn a missing file into an account deletion; `undefined` (a state written before folders
   * were identified) and `null` authorize none.
   */
  memoriesRoot?: MemoriesRoot | null;
  refused: Record<string, string>;
  refusals?: Record<string, Omit<Refusal, "sha">>;
  merges: PendingMerge[];
  runnerDebt: RunnerDebt[];
  lastSyncedAt: number | null;
};

const emptyState = (): SyncState => ({
  version: 1,
  owner: null,
  epoch: null,
  files: {},
  memoriesRoot: null,
  refused: {},
  refusals: {},
  merges: [],
  runnerDebt: [],
  lastSyncedAt: null,
});

const isPair = (value: unknown): value is SyncedPair =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as SyncedPair).local === "string" &&
  typeof (value as SyncedPair).cloud === "string";

const parseRoot = (value: unknown): MemoriesRoot | null => {
  if (typeof value !== "object" || value === null) return null;
  const root = value as Partial<MemoriesRoot>;
  return typeof root.dev === "string" &&
    typeof root.ino === "string" &&
    (typeof root.generation === "string" || root.generation === null)
    ? { dev: root.dev, ino: root.ino, generation: root.generation }
    : null;
};

const parseState = (raw: string): SyncState => {
  const value = JSON.parse(raw) as Partial<SyncState>;
  if (value.version !== 1) return emptyState();
  const files: Record<string, SyncedPair> = {};
  for (const [file, pair] of Object.entries(value.files ?? {})) {
    if (isPair(pair)) files[file] = { local: pair.local, cloud: pair.cloud };
  }
  const refused: Record<string, string> = {};
  const refusals: Record<string, Omit<Refusal, "sha">> = {};
  for (const [file, sha] of Object.entries(value.refused ?? {})) {
    if (typeof sha !== "string") continue;
    refused[file] = sha;
    const detail = value.refusals?.[file];
    refusals[file] = {
      at: typeof detail?.at === "number" ? detail.at : 0,
      reason: typeof detail?.reason === "string" ? detail.reason : "",
    };
  }
  return {
    version: 1,
    owner: typeof value.owner === "string" ? value.owner : null,
    epoch: typeof value.epoch === "string" ? value.epoch : null,
    files,
    ...("memoriesRoot" in value ? { memoriesRoot: parseRoot(value.memoriesRoot) } : {}),
    refused,
    refusals,
    merges: Array.isArray(value.merges)
      ? value.merges.filter(
          (merge): merge is PendingMerge =>
            typeof merge?.path === "string" && typeof merge.copy === "string",
        ).map((merge) => ({
          path: merge.path,
          copy: merge.copy,
          // A job saved before jobs carried their origin belongs to the state it was saved in.
          owner:
            typeof merge.owner === "string"
              ? merge.owner
              : "owner" in merge
                ? null
                : typeof value.owner === "string"
                  ? value.owner
                  : null,
          epoch:
            typeof merge.epoch === "string"
              ? merge.epoch
              : "epoch" in merge
                ? null
                : typeof value.epoch === "string"
                  ? value.epoch
                  : null,
          runners: [
            ...(Array.isArray(merge.runners)
              ? merge.runners.filter((id): id is string => typeof id === "string")
              : []),
            ...(typeof (merge as { runner?: unknown }).runner === "string"
              ? [(merge as { runner?: string }).runner!]
              : []),
          ],
          ...(typeof merge.base === "string" || merge.base === null ? { base: merge.base } : {}),
          dispatchedAt: typeof merge.dispatchedAt === "number" ? merge.dispatchedAt : null,
          attempts:
            typeof merge.attempts === "number"
              ? merge.attempts
              : typeof merge.dispatchedAt === "number"
                ? 1
                : 0,
        }))
      : [],
    runnerDebt: Array.isArray(value.runnerDebt)
      ? value.runnerDebt.filter(
          (debt): debt is RunnerDebt => typeof debt?.id === "string" && typeof debt.at === "number",
        )
      : [],
    lastSyncedAt:
      typeof value.lastSyncedAt === "number" ? value.lastSyncedAt : null,
  };
};

const STOP_REASONS = new Set([
  "CLOUD_MEMORY_OFF",
  "CLOUD_MEMORY_WIPE_ACTIVE",
  "CLOUD_MEMORY_EPOCH_STALE",
  "CLOUD_MEMORY_REIMPORT_REQUIRED",
  "MEMORY_POLICY_CHANGING",
]);

class PassStopped extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

type FailureDetail = Omit<MemorySyncFailure, "retryAt">;

class PassFailed extends Error {
  constructor(
    readonly failure: FailureDetail,
    readonly retryAfterMs?: number,
  ) {
    super(failure.message);
  }
}

const PASS_WIDE_CODES = new Set([
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "RATE_LIMITED",
  "UNAVAILABLE",
]);

const stepOf = (kind: MemorySyncAction["kind"]): MemorySyncFailure["step"] => {
  switch (kind) {
    case "push":
      return "write";
    case "pull":
    case "conflict":
      return "read";
    case "deleteCloud":
      return "delete";
    default:
      return "local";
  }
};

const failureOf = (
  step: MemorySyncFailure["step"],
  files: string[],
  error: unknown,
): FailureDetail => ({
  step,
  files,
  code:
    error instanceof BackendRequestError
      ? error.reason ?? error.code
      : error instanceof Error && "code" in error && typeof error.code === "string"
        ? error.code
        : null,
  message: error instanceof Error ? error.message : String(error),
});

/** Writes a new file, synced before it returns; with `replace`, through a temporary file renamed over the old one. */
const writeDurably = async (
  file: string,
  bytes: Uint8Array | string,
  replace = false,
): Promise<void> => {
  const target = replace ? `${file}.${randomUUID()}.tmp` : file;
  try {
    const handle = await fs.open(target, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (replace) await fs.rename(target, file);
  } finally {
    if (replace) await fs.rm(target, { force: true }).catch(() => undefined);
  }
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const refusedStatus = (
  refusals: Record<string, Omit<Refusal, "sha">>,
): Pick<MemorySyncStatus, "refused" | "refusedReasons"> => {
  const refused = Object.keys(refusals).sort();
  const refusedReasons: Record<string, string> = {};
  for (const file of refused) {
    if (refusals[file]!.reason) refusedReasons[file] = refusals[file]!.reason;
  }
  return { refused, refusedReasons };
};

export type MemorySyncServiceOptions = {
  stellaDataDir: string;
  getBackendUrl: () => string | null;
  getAuthToken: () => Promise<string | null>;
  hasConnectedAccount: () => boolean;
  /** Starts the agent as `threadId`, chosen and saved here first; starting the same id again starts nothing new. */
  dispatchAgentBrief: (brief: {
    threadId: string;
    description: string;
    prompt: string;
  }) => Promise<{ threadId: string } | void>;
  /** Stops an agent this service dispatched; true once it is known not to be running. */
  stopAgent: (threadId: string) => Promise<boolean>;
  broadcast: (status: MemorySyncStatus) => void;
  log?: (event: string, data?: Record<string, unknown>) => void;
};

export class MemorySyncService {
  private readonly local: LocalMemoryFiles;
  private readonly stateDir: string;
  private client: { baseUrl: string; value: BackendClient } | null = null;
  private subject: string | null = null;
  private status: MemorySyncStatus = {
    phase: "signed_out",
    lastSyncedAt: null,
    merging: 0,
    refused: [],
  };
  private pendingMode: "full" | "local" | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dueAt = 0;
  private periodic: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private rerun = false;
  private unsettledRuns = 0;
  private failedPasses = 0;
  private retryNotBefore = 0;
  private lastFullPassAt = 0;
  private polled: Array<() => void> = [];
  private memoriesWatcher: FSWatcher | null = null;
  private disposed = false;
  private passSubject: string | null = null;
  private preserved: PendingMerge[] = [];
  /** Whose memory, in which epoch, the running pass changes: the origin of a copy a local write displaces. */
  private passOrigin: Origin = { owner: null, epoch: null };
  private heldForChoice = true;

  constructor(private readonly options: MemorySyncServiceOptions) {
    this.local = new LocalMemoryFiles(
      options.stellaDataDir,
      async (relative, bytes) => {
        const origin = { ...this.passOrigin };
        const copy = await this.saveConflictCopy(relative, bytes, origin);
        this.preserved.push({
          path: relative,
          copy,
          ...origin,
          dispatchedAt: null,
          attempts: 0,
          runners: [],
        });
        this.log("memory_sync.conflict", { path: relative, displaced: true });
      },
    );
    this.stateDir = path.join(options.stellaDataDir, STATE_DIR);
  }

  getStatus(): MemorySyncStatus {
    return this.status;
  }

  noteAuthToken(token: string | null): void {
    const next = tokenSubject(token);
    if (next === this.subject || this.disposed) return;
    this.subject = next;
    this.failedPasses = 0;
    this.retryNotBefore = 0;
    if (!next) {
      this.stop();
      this.publish({ phase: "signed_out", merging: 0, refused: [] });
      return;
    }
    if (this.heldForChoice) {
      void this.publishHeldForChoice();
      return;
    }
    this.start();
    this.request("full", SIGN_IN_DELAY_MS);
  }

  async setHeld(held: boolean): Promise<MemorySyncStatus> {
    if (this.disposed || held === this.heldForChoice) return this.status;
    this.heldForChoice = held;
    if (held) {
      this.stop();
      await this.publishHeldForChoice();
    } else if (this.subject) {
      this.start();
      this.request("full", 0);
    }
    return this.status;
  }

  private async publishHeldForChoice(): Promise<void> {
    const subject = this.subject;
    if (!subject) return;
    await this.running?.catch(() => undefined);
    let waitingFiles = 0;
    try {
      const [state, local] = await Promise.all([this.loadState(), this.local.scan()]);
      const synced = state.owner === subject ? state.files : {};
      for (const [file, sha] of local.files) {
        if (synced[file]?.local !== sha) waitingFiles += 1;
      }
    } catch (error) {
      this.log("memory_sync.held_scan_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
    if (!this.heldForChoice || this.subject !== subject) return;
    this.publish({ phase: "held", heldReason: "local_choice", waitingFiles });
  }

  noteWindowFocus(): void {
    if (!this.subject || steadyNow() - this.lastFullPassAt < FOCUS_MIN_GAP_MS) {
      return;
    }
    this.request("full", 0);
  }

  async syncNow(): Promise<MemorySyncStatus> {
    await this.running?.catch(() => undefined);
    this.request("full", 0);
    this.kick();
    await this.running?.catch(() => undefined);
    return this.status;
  }

  async eraseLocal(): Promise<MemorySyncEraseResult> {
    while (this.running) await this.running.catch(() => undefined);
    if (this.status.phase !== "held" || this.status.heldReason !== "wiped") {
      return { ok: false, error: "This computer's memory is not on hold." };
    }
    const work = (async () => {
      const state = await this.loadState();
      // Every merge agent ever dispatched and not known to have ended is stopped first: one left running could
      // carry erased facts into a later merge.
      const runners = new Set([
        ...[...state.merges, ...this.preserved].flatMap((merge) => merge.runners),
        ...state.runnerDebt.map((debt) => debt.id),
      ]);
      for (const runner of runners) {
        const stopped = await this.options.stopAgent(runner).catch(() => false);
        if (!stopped) {
          throw new Error(
            "A memory merge that was running couldn't be stopped, so nothing was erased. Try again in a moment.",
          );
        }
      }
      this.preserved = [];
      await fs.rm(path.join(this.stateDir, CONFLICTS_DIR), { recursive: true, force: true });
      const files = await this.local.erase();
      await this.saveState({ ...emptyState(), owner: state.owner });
      this.log("memory_sync.erased_local", { files, merges: state.merges.length, runners: runners.size });
    })();
    const running = work.catch(() => undefined);
    this.running = running;
    try {
      await work;
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.release(running);
    }
    await this.syncNow();
    return { ok: true };
  }

  async flush(timeoutMs: number): Promise<void> {
    if (!this.subject || this.heldForChoice || !(await this.hasUnsyncedEdits())) return;
    this.pendingMode ??= "local";
    this.kick();
    const running = this.running;
    if (!running) return;
    await Promise.race([
      running.catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  private async hasUnsyncedEdits(): Promise<boolean> {
    try {
      const [state, { files: local }] = await Promise.all([
        this.loadState(),
        this.local.scan(),
      ]);
      if (state.owner !== null && state.owner !== this.subject) return false;
      return state.epoch === null ? local.size > 0 : !this.matchesState(state, local);
    } catch {
      return true;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.client?.value.dispose();
    this.client = null;
  }

  private start(): void {
    if (!this.periodic) {
      this.periodic = setInterval(
        () => this.request("full", 0),
        PERIODIC_MS,
      );
    }
    if (this.polled.length === 0) this.watchFiles();
  }

  private stop(): void {
    if (this.periodic) clearInterval(this.periodic);
    this.periodic = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pendingMode = null;
    for (const unwatch of this.polled) unwatch();
    this.polled = [];
    this.memoriesWatcher?.close();
    this.memoriesWatcher = null;
  }

  private watchFiles(): void {
    const onChange = () => this.request("local", LOCAL_DEBOUNCE_MS);
    const memoriesDir = path.join(this.options.stellaDataDir, MEMORIES_DIR);
    const watchMemories = () => {
      if (this.memoriesWatcher) return;
      try {
        this.memoriesWatcher = watch(memoriesDir, { recursive: true }, onChange);
        this.memoriesWatcher.on("error", () => {
          this.memoriesWatcher?.close();
          this.memoriesWatcher = null;
        });
      } catch {}
    };
    const poll = (file: string, changed: (exists: boolean) => void) => {
      const listener = (current: Stats, previous: Stats) => {
        if (
          current.ino !== previous.ino ||
          current.mtimeMs !== previous.mtimeMs ||
          current.size !== previous.size
        ) {
          changed(current.ino !== 0);
        }
      };
      watchFile(file, { interval: POLL_MS, persistent: false }, listener);
      this.polled.push(() => unwatchFile(file, listener));
    };
    poll(path.join(this.options.stellaDataDir, PERSONALITY_FILE), onChange);
    poll(memoriesDir, (exists) => {
      if (exists) watchMemories();
      else {
        this.memoriesWatcher?.close();
        this.memoriesWatcher = null;
      }
      onChange();
    });
    watchMemories();
  }

  private request(mode: "full" | "local", delayMs: number): void {
    if (this.disposed || !this.subject || this.heldForChoice) return;
    if (mode === "full") {
      delayMs = Math.max(delayMs, this.retryNotBefore - steadyNow());
    }
    const due = steadyNow() + delayMs;
    const debounce = mode === "local" && this.pendingMode === "local";
    this.pendingMode =
      mode === "full" || this.pendingMode === "full" ? "full" : "local";
    if (this.timer !== null && !debounce && this.dueAt <= due) return;
    if (this.timer) clearTimeout(this.timer);
    this.dueAt = due;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.kick();
    }, delayMs);
  }

  private kick(): void {
    if (this.running) {
      this.rerun = true;
      return;
    }
    const mode = this.pendingMode;
    this.pendingMode = null;
    if (!mode || this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const running: Promise<void> = this.pass(mode)
      .catch((error: unknown) => {
        if (!(error instanceof PassStopped)) throw error;
        this.log("memory_sync.stopped", { reason: error.reason });
        this.request("full", UNSETTLED_RETRY_MS);
      })
      .catch((error: unknown) => this.failed(error))
      .finally(() => {
        this.passSubject = null;
        this.release(running);
      });
    this.running = running;
  }

  /** Ends the run that holds the slot, only if it is `running`, and starts a pass that asked to run meanwhile. */
  private release(running: Promise<void>): void {
    if (this.running !== running) return;
    this.running = null;
    if (this.rerun) {
      this.rerun = false;
      this.kick();
    }
  }

  private backend(): BackendClient | null {
    const baseUrl = this.options.getBackendUrl();
    if (!baseUrl) return null;
    if (this.client?.baseUrl !== baseUrl) {
      this.client?.value.dispose();
      this.client = {
        baseUrl,
        value: new BackendClient({
          baseUrl,
          getToken: async () => {
            const token = await this.options.getAuthToken();
            if (!this.passSubject || tokenSubject(token) !== this.passSubject) {
              throw new PassStopped("ACCOUNT_CHANGED");
            }
            return token;
          },
        }),
      };
    }
    return this.client.value;
  }

  private async pass(mode: "full" | "local"): Promise<void> {
    if (this.heldForChoice) return;
    const subject = this.subject;
    const backend = this.backend();
    if (!subject || !backend || !this.options.hasConnectedAccount()) {
      this.publish({ phase: "signed_out", merging: 0, refused: [] });
      if (subject) this.request("full", NOT_READY_RETRY_MS);
      return;
    }
    this.passSubject = subject;
    let state = await this.loadState();
    if (state.owner !== null && state.owner !== subject) {
      this.publish({ phase: "held", heldReason: "other_account" });
      return;
    }
    this.passOrigin = { owner: subject, epoch: state.owner === subject ? state.epoch : null };
    const recovered = await this.local.recover();
    if (recovered > 0) this.log("memory_sync.recovered_interrupted", { files: recovered });
    let scanned;
    try {
      scanned = await this.local.scan();
    } catch (error) {
      if (error instanceof MemoriesRootChanged) throw new PassStopped("MEMORIES_ROOT_CHANGED");
      throw error;
    }
    const local = scanned.files;
    if (
      mode === "local" &&
      state.epoch !== null &&
      this.matchesState(state, local)
    ) {
      return;
    }

    let listing: MemorySyncListing;
    try {
      listing = await backend.call("memory.files.list", {});
    } catch (error) {
      if (error instanceof PassStopped) throw error;
      const reason = error instanceof BackendRequestError ? error.reason : "";
      if (reason && STOP_REASONS.has(reason)) {
        this.publish({ phase: "off" });
        return;
      }
      throw new PassFailed(
        failureOf("list", [], error),
        error instanceof BackendRequestError ? error.retryAfterMs : undefined,
      );
    }
    this.lastFullPassAt = steadyNow();

    const inEpoch = state.owner === subject && state.epoch === listing.memoryEpoch;
    const importing = !inEpoch && local.size > 0;
    if (importing && listing.importDisposition === "explicit_required") {
      this.publish({ phase: "held", heldReason: "wiped" });
      return;
    }
    if (!inEpoch) {
      // The saved jobs stay listed for handOffMerges, which keeps or retires each by its own origin.
      state = {
        ...emptyState(),
        owner: subject,
        lastSyncedAt: state.lastSyncedAt,
        merges: state.merges,
        runnerDebt: state.runnerDebt,
      };
    }
    this.passOrigin = { owner: subject, epoch: listing.memoryEpoch };

    const cloud = new Map(listing.files.map((file) => [file.path, file.sha]));
    const files: Record<string, SyncedPair> = { ...state.files };
    let root = scanned.root;
    const rootProven =
      root !== null &&
      root.generation !== null &&
      state.memoriesRoot != null &&
      sameMemoriesRoot(state.memoriesRoot, root);
    if (!rootProven) {
      // Only the memories/ folder an earlier pass verified can turn a missing file into an account
      // deletion. A folder that is gone, moved, replaced, or never identified (a state saved before
      // folders were) proves nothing about files missing from it: their bases are forgotten, saved
      // before anything is written, so they come back from the account instead of being deleted
      // everywhere, and an interrupted restore never reads them as deletions.
      const forgotten = Object.keys(files).filter(
        (file) => file.startsWith(`${MEMORIES_DIR}/`) && !local.has(file),
      );
      for (const file of forgotten) delete files[file];
      if (forgotten.length > 0 || state.memoriesRoot !== null) {
        state = { ...state, files: { ...files }, memoriesRoot: null };
        await this.saveState(state);
        this.log("memory_sync.memories_dir_unproven", {
          files: forgotten.length,
          missing: root === null,
        });
      }
    }
    if (root !== null) {
      try {
        root = await this.local.ensureGeneration(root);
      } catch (error) {
        if (error instanceof MemoriesRootChanged) throw new PassStopped("MEMORIES_ROOT_CHANGED");
        this.log("memory_sync.root_marker_failed", {
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const verifiedRoot = async (): Promise<MemoriesRoot | null> => {
      const now = await this.local.root().catch(() => null);
      return root !== null && root.generation !== null && sameMemoriesRoot(root, now)
        ? root
        : null;
    };
    const refused: Record<string, string> = {};
    const refusals: Record<string, Omit<Refusal, "sha">> = {};
    const now = Date.now();
    for (const [file, sha] of Object.entries(state.refused)) {
      if (local.get(file) !== sha) continue;
      refused[file] = sha;
      refusals[file] = state.refusals?.[file] ?? { at: 0, reason: "" };
    }
    const merges = [...state.merges];
    const actions = planMemorySync(files, local, cloud).filter(
      (action) =>
        action.kind !== "push" ||
        refused[action.path] !== action.localSha ||
        savedAgeMs(refusals[action.path]?.at ?? 0, now) >= REFUSED_RETRY_MS,
    );
    if (actions.length > 0) this.publish({ phase: "syncing" });
    const context = {
      backend,
      epoch: listing.memoryEpoch,
      importing,
      root: rootProven ? root : null,
      files,
      refused,
      refusals,
      merges,
      journal: async () => {
        merges.push(...this.preserved.splice(0));
        await this.saveState({
          ...state,
          files,
          memoriesRoot: await verifiedRoot(),
          refused,
          refusals,
          merges,
        });
      },
    };
    let settled = true;
    const failed: Array<{ path: string; error: unknown }> = [];
    let failedStep: MemorySyncFailure["step"] | null = null;
    try {
      try {
        for (const action of actions) {
        if (this.heldForChoice) throw new PassStopped("HELD");
        try {
          if (!(await this.apply(action, context))) settled = false;
        } catch (error) {
          if (error instanceof PassStopped) throw error;
          const step = stepOf(action.kind);
          const perFile =
            step === "local" ||
            (error instanceof BackendRequestError &&
              !PASS_WIDE_CODES.has(error.code));
          if (!perFile) {
            throw new PassFailed(
              failureOf(step, [action.path], error),
              error instanceof BackendRequestError
                ? error.retryAfterMs
                : undefined,
            );
          }
          failed.push({ path: action.path, error });
          failedStep ??= step;
          const detail = failureOf(step, [], error);
          this.log("memory_sync.file_failed", {
            path: action.path,
            step,
            code: detail.code,
            message: detail.message,
          });
        }
      }
      } finally {
        merges.push(...this.preserved.splice(0));
      }
    } catch (error) {
      const memoriesRoot = await verifiedRoot();
      if (error instanceof PassStopped) {
        await this.saveState({ ...state, files, memoriesRoot, refused, refusals, merges });
        this.log("memory_sync.stopped", { reason: error.reason });
        this.request("full", UNSETTLED_RETRY_MS);
        return;
      }
      await this.saveState({ ...state, files, memoriesRoot, refused, refusals, merges });
      throw error;
    }

    const memoriesRoot = await verifiedRoot();
    if (memoriesRoot === null && (await this.local.root().catch(() => null)) !== null) {
      settled = false;
    }
    state = {
      ...state,
      owner: subject,
      epoch: listing.memoryEpoch,
      files,
      memoriesRoot,
      refused,
      refusals,
      merges,
      lastSyncedAt:
        settled && failed.length === 0 ? Date.now() : state.lastSyncedAt,
    };
    state = await this.handOffMerges(state, {
      owner: subject,
      epoch: listing.memoryEpoch,
      importing,
    });
    await this.saveState(state);
    if (failed.length > 0) {
      throw new PassFailed(
        failureOf(
          failedStep ?? "local",
          failed.map((entry) => entry.path),
          failed[0]!.error,
        ),
      );
    }
    this.failedPasses = 0;
    this.retryNotBefore = 0;
    this.publish({
      phase: "synced",
      lastSyncedAt: state.lastSyncedAt,
      merging: state.merges.length,
      ...refusedStatus(refusals),
    });
    if (settled) {
      this.unsettledRuns = 0;
    } else if (this.unsettledRuns < UNSETTLED_RETRIES) {
      this.unsettledRuns += 1;
      this.request("full", UNSETTLED_RETRY_MS);
    }
  }

  private failed(error: unknown): void {
    const detail =
      error instanceof PassFailed ? error.failure : failureOf("local", [], error);
    const backoff = Math.min(
      ERROR_RETRY_MAX_MS,
      ERROR_RETRY_MIN_MS * 2 ** Math.min(this.failedPasses, 10),
    );
    const delay = Math.max(
      backoff,
      error instanceof PassFailed ? error.retryAfterMs ?? 0 : 0,
    );
    this.failedPasses += 1;
    const retryAt = Date.now() + delay;
    this.retryNotBefore = steadyNow() + delay;
    this.log("memory_sync.failed", {
      step: detail.step,
      files: detail.files.join(","),
      code: detail.code,
      message: detail.message,
      attempt: this.failedPasses,
      retryInMs: delay,
    });
    this.publish({ phase: "error", failure: { ...detail, retryAt } });
    this.request("full", delay);
  }

  private matchesState(state: SyncState, local: Map<string, string>): boolean {
    if (Object.keys(state.files).some((file) => !local.has(file))) {
      return false;
    }
    for (const [file, sha] of local) {
      if (state.files[file]?.local !== sha && state.refused[file] !== sha) {
        return false;
      }
    }
    return true;
  }

  private async callCloud<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (
        error instanceof BackendRequestError &&
        error.reason &&
        STOP_REASONS.has(error.reason)
      ) {
        throw new PassStopped(error.reason);
      }
      throw error;
    }
  }

  private async apply(
    action: MemorySyncAction,
    context: {
      backend: BackendClient;
      epoch: string;
      importing: boolean;
      root: MemoriesRoot | null;
      files: Record<string, SyncedPair>;
      refused: Record<string, string>;
      refusals: Record<string, Omit<Refusal, "sha">>;
      merges: PendingMerge[];
      journal: () => Promise<void>;
    },
  ): Promise<boolean> {
    const { backend, epoch, files } = context;
    const fence = { expectedMemoryEpoch: epoch };
    switch (action.kind) {
      case "record":
        files[action.path] = action.pair;
        return true;
      case "forget":
        delete files[action.path];
        return true;
      case "push": {
        const bytes = await this.local.read(action.path);
        if (bytes === null || sha256Hex(bytes) !== action.localSha) return false;
        const refuse = (reason: string) => {
          context.refused[action.path] = action.localSha;
          context.refusals[action.path] = { at: Date.now(), reason };
          this.log("memory_sync.refused", {
            path: action.path,
            bytes: bytes.byteLength,
            reason,
          });
          return true;
        };
        if (bytes.byteLength > MEMORY_SYNC_MAX_BYTES) {
          return refuse(memorySyncTooLargeMessage(action.path, bytes.byteLength));
        }
        try {
          const outcome = await this.callCloud(() =>
            backend.call("memory.files.write", {
              ...fence,
              path: action.path,
              content: decoder.decode(bytes),
              expectSha: action.expectCloud,
              importing: context.importing,
            }),
          );
          if (outcome.status === "conflict") return false;
          files[action.path] = { local: action.localSha, cloud: outcome.sha };
          delete context.refused[action.path];
          delete context.refusals[action.path];
          return true;
        } catch (error) {
          if (
            error instanceof BackendRequestError &&
            error.reason === "CLOUD_MEMORY_FILE_REFUSED"
          ) {
            return refuse(error.message);
          }
          throw error;
        }
      }
      case "pull": {
        const remote = await this.callCloud(() =>
          backend.call("memory.files.read", { ...fence, path: action.path }),
        );
        if (remote === null) return false;
        const bytes = encoder.encode(remote.content);
        const renamedTo =
          action.expectLocal === null && files[action.path] !== undefined
            ? await this.local.caseVariant(action.path)
            : null;
        if (renamedTo !== null) {
          return await this.retireRenamedKey(action.path, renamedTo, bytes, remote.sha, context);
        }
        const wrote = await this.local.write(action.path, bytes, action.expectLocal);
        if (wrote.status === "moved") return false;
        files[action.path] = { local: sha256Hex(bytes), cloud: remote.sha };
        return true;
      }
      case "deleteCloud": {
        if (!(await this.local.stillAbsent(action.path, context.root))) return false;
        const renamedTo = await this.local.caseVariant(action.path);
        if (renamedTo !== null) {
          const bytes = await this.local.read(renamedTo);
          if (bytes === null || files[renamedTo]?.local !== sha256Hex(bytes)) return false;
        }
        const outcome = await this.callCloud(() =>
          backend.call("memory.files.delete", {
            ...fence,
            path: action.path,
            expectSha: action.expectCloud,
          }),
        );
        if (outcome.status === "conflict") return false;
        delete files[action.path];
        return true;
      }
      case "deleteLocal":
        if ((await this.local.remove(action.path, action.expectLocal)).status !== "done") {
          return false;
        }
        delete files[action.path];
        return true;
      case "conflict": {
        const remote = await this.callCloud(() =>
          backend.call("memory.files.read", { ...fence, path: action.path }),
        );
        const mine = await this.local.read(action.path);
        if (remote === null || mine === null || sha256Hex(mine) !== action.localSha) {
          return false;
        }
        if (remote.sha === action.localSha) {
          files[action.path] = { local: action.localSha, cloud: remote.sha };
          return true;
        }
        const origin = { owner: this.passOrigin.owner, epoch: context.epoch };
        const copy = await this.saveConflictCopy(action.path, mine, origin);
        const merge: PendingMerge = {
          path: action.path,
          copy,
          ...origin,
          dispatchedAt: null,
          attempts: 0,
          runners: [],
        };
        context.merges.push(merge);
        await context.journal();
        const bytes = encoder.encode(remote.content);
        if ((await this.local.write(action.path, bytes, action.localSha)).status === "moved") {
          context.merges.splice(context.merges.indexOf(merge), 1);
          await context.journal();
          await fs.rm(copy, { force: true }).catch(() => undefined);
          return false;
        }
        files[action.path] = { local: sha256Hex(bytes), cloud: remote.sha };
        this.log("memory_sync.conflict", { path: action.path });
        return true;
      }
    }
  }

  /**
   * The account changed a file this computer renamed by letter case only, on a volume where both spellings are one
   * file. Its version is kept as a merge job into the new spelling, then the old account key is deleted if it still
   * holds that version, so the rename finishes without dropping the other computer's edit.
   */
  private async retireRenamedKey(
    oldPath: string,
    newPath: string,
    remoteBytes: Uint8Array,
    remoteSha: string,
    context: {
      backend: BackendClient;
      epoch: string;
      files: Record<string, SyncedPair>;
      merges: PendingMerge[];
      journal: () => Promise<void>;
    },
  ): Promise<boolean> {
    const current = await this.local.read(newPath);
    if (current === null || context.files[newPath]?.local !== sha256Hex(current)) return false;
    if (sha256Hex(remoteBytes) !== sha256Hex(current)) {
      const origin = { owner: this.passOrigin.owner, epoch: context.epoch };
      const copy = await this.saveConflictCopy(newPath, remoteBytes, origin);
      context.merges.push({
        path: newPath,
        copy,
        ...origin,
        dispatchedAt: null,
        attempts: 0,
        runners: [],
      });
      await context.journal();
    }
    const outcome = await this.callCloud(() =>
      context.backend.call("memory.files.delete", {
        expectedMemoryEpoch: context.epoch,
        path: oldPath,
        expectSha: remoteSha,
      }),
    );
    if (outcome.status === "conflict") return false;
    delete context.files[oldPath];
    this.log("memory_sync.case_rename_retired", { path: oldPath, to: newPath });
    return true;
  }

  private async saveConflictCopy(
    relative: string,
    bytes: Uint8Array,
    origin: Origin,
  ): Promise<string> {
    const stamp = path.join(
      this.stateDir,
      CONFLICTS_DIR,
      `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`,
    );
    const copy = path.join(stamp, ...relative.split("/"));
    await fs.mkdir(path.dirname(copy), { recursive: true });
    // The origin is durable before the copy exists, so no copy is ever found without one.
    await writeDurably(path.join(stamp, ORIGIN_FILE), `${JSON.stringify(origin)}\n`);
    await writeDurably(copy, bytes);
    return copy;
  }

  /** The origin saved beside a copy; null for a copy saved before copies carried one, whose origin is unknown. */
  private async originOf(stampDir: string): Promise<Origin | null> {
    try {
      const value = JSON.parse(await fs.readFile(path.join(stampDir, ORIGIN_FILE), "utf8")) as Partial<Origin>;
      if (typeof value.owner !== "string") return null;
      return { owner: value.owner, epoch: typeof value.epoch === "string" ? value.epoch : null };
    } catch {
      return null;
    }
  }

  /** The stamp folder a copy was saved in, directly under conflicts/; null for a path that isn't one. */
  private stampOf(copy: string): string | null {
    const root = path.join(this.stateDir, CONFLICTS_DIR);
    const relative = path.relative(root, copy);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    const [stamp] = relative.split(path.sep);
    return stamp ? path.join(root, stamp) : null;
  }

  private async removeStamp(merge: PendingMerge): Promise<void> {
    const stamp = this.stampOf(merge.copy);
    await fs.rm(stamp ?? merge.copy, { recursive: true, force: true }).catch(() => undefined);
  }

  /** Where `runner` writes the merged file for `merge`, and where it reads the account's version it merges with. */
  private mergeFiles(merge: PendingMerge, runner: string): { output: string; base: string } | null {
    const stamp = this.stampOf(merge.copy);
    if (stamp === null) return null;
    const parts = merge.path.split("/");
    return {
      output: path.join(stamp, MERGED_DIR, runner, ...parts),
      base: path.join(stamp, BASE_DIR, runner, ...parts),
    };
  }

  /** The merged file the newest of the job's agents wrote, if any: a plain file, never a link. */
  private async mergedOutput(merge: PendingMerge): Promise<Uint8Array | null> {
    for (const runner of [...merge.runners].reverse()) {
      const files = this.mergeFiles(merge, runner);
      if (files === null) return null;
      const stat = await fs.lstat(files.output).catch(() => null);
      if (!stat?.isFile()) continue;
      return new Uint8Array(await fs.readFile(files.output));
    }
    return null;
  }

  /**
   * Saved copies under conflicts/ that no merge job lists: a crash between saving a copy and recording its job left
   * them there, so they become jobs again rather than an edit nobody looks for. Only this account's copies can be:
   * another account's stay where they are, and a copy saved with no origin can't be shown to be this account's.
   */
  private async unlistedCopies(
    merges: readonly PendingMerge[],
    owner: string,
  ): Promise<PendingMerge[]> {
    const listed = new Set(merges.map((merge) => merge.copy));
    const found: PendingMerge[] = [];
    const now = Date.now();
    for (const { stamp, origin, copies } of await this.stamps()) {
      if (origin?.owner !== owner) continue;
      for (const relative of copies) {
        const copy = path.join(stamp, ...relative.split("/"));
        if (listed.has(copy)) continue;
        const stat = await fs.stat(copy).catch(() => null);
        if (!stat || now - stat.mtimeMs > UNLISTED_COPY_MAX_AGE_MS) continue;
        found.push({ path: relative, copy, ...origin, dispatchedAt: null, attempts: 0, runners: [] });
      }
    }
    return found;
  }

  /** Every stamp folder under conflicts/, with its saved origin and the copies it holds. */
  private async stamps(): Promise<Array<{ stamp: string; origin: Origin | null; copies: string[] }>> {
    const root = path.join(this.stateDir, CONFLICTS_DIR);
    let entries;
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      return [];
    }
    const found = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const stamp = path.join(root, entry.name);
      const copies: string[] = [];
      const walk = async (relativeDir: string): Promise<void> => {
        const children = await fs
          .readdir(path.join(stamp, ...relativeDir.split("/").filter(Boolean)), { withFileTypes: true })
          .catch(() => []);
        for (const child of children) {
          const relative = relativeDir ? `${relativeDir}/${child.name}` : child.name;
          if (child.isDirectory()) await walk(relative);
          else if (child.isFile() && isSyncedMemoryPath(relative)) copies.push(relative);
        }
      };
      await walk("");
      found.push({ stamp, origin: await this.originOf(stamp), copies });
    }
    return found;
  }

  /** Stops agents best-effort, keeping each one not confirmed stopped as debt. */
  private async stopRunners(runners: readonly string[], debt: RunnerDebt[], now: number): Promise<void> {
    for (const id of runners) {
      const stopped = await this.options.stopAgent(id).catch(() => false);
      const owed = debt.findIndex((entry) => entry.id === id);
      if (stopped && owed !== -1) debt.splice(owed, 1);
      if (!stopped && owed === -1) debt.push({ id, at: now });
    }
  }

  /**
   * Settles the merge jobs after a pass: retires those that may no longer be merged, puts finished merges in place,
   * and dispatches the rest. A job is merged only for its own account, in its own epoch unless this computer's memory
   * is being imported into a new one; an erased epoch's copies go and their agents are stopped. The merged file is
   * written by this service, never by the agent, so an agent that outlives its job or its epoch changes nothing.
   */
  private async handOffMerges(
    state: SyncState,
    fence: { owner: string; epoch: string; importing: boolean },
  ): Promise<SyncState> {
    const now = Date.now();
    const debt = [...state.runnerDebt];
    const owe = (runners: readonly string[]) => {
      for (const id of runners) if (!debt.some((entry) => entry.id === id)) debt.push({ id, at: now });
    };
    const live: PendingMerge[] = [];
    for (const candidate of [...state.merges, ...(await this.unlistedCopies(state.merges, fence.owner))]) {
      let merge = candidate;
      if (merge.owner !== fence.owner) {
        // Another account's copy stays where it is, unmerged; its agents are stopped.
        await this.stopRunners(merge.runners, debt, now);
        this.log("memory_sync.merge_retired", { path: merge.path, reason: "other_account" });
        continue;
      }
      if (merge.epoch !== fence.epoch) {
        if (!fence.importing) {
          await this.stopRunners(merge.runners, debt, now);
          await this.removeStamp(merge);
          this.log("memory_sync.merge_retired", { path: merge.path, reason: "erased" });
          continue;
        }
        // This computer's memory is being imported into the account's new epoch, and its unmerged edits with it.
        const origin = { owner: fence.owner, epoch: fence.epoch };
        const stamp = this.stampOf(merge.copy);
        try {
          if (stamp === null) throw new Error("The saved copy isn't in a stamp folder.");
          await writeDurably(path.join(stamp, ORIGIN_FILE), `${JSON.stringify(origin)}\n`, true);
        } catch (error) {
          this.log("memory_sync.merge_restamp_failed", {
            path: merge.path,
            message: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        merge = { ...merge, ...origin };
      }
      const copyExists = await fs
        .stat(merge.copy)
        .then(() => true)
        .catch(() => false);
      if (copyExists) {
        live.push(merge);
        continue;
      }
      // The agent's receipt: its copy is gone. A merged file it wrote goes in place only over the version it was given.
      const merged = await this.mergedOutput(merge).catch(() => null);
      owe(merge.runners);
      if (merged !== null && merge.base !== undefined) {
        const wrote = await this.local.write(merge.path, merged, merge.base);
        if (wrote.status === "moved") {
          // The live file changed while the agent merged: what it wrote is merged again with the new version.
          const origin = { owner: fence.owner, epoch: fence.epoch };
          const copy = await this.saveConflictCopy(merge.path, merged, origin);
          live.push({ path: merge.path, copy, ...origin, dispatchedAt: null, attempts: 0, runners: [] });
          this.log("memory_sync.merge_rebased", { path: merge.path });
        } else {
          this.log("memory_sync.merged", { path: merge.path });
          this.request("local", 0);
        }
      }
      await this.removeStamp(merge);
    }

    for (const merge of live) {
      const attempts = merge.attempts ?? (merge.dispatchedAt === null ? 0 : 1);
      merge.attempts = attempts;
      if (
        merge.dispatchedAt !== null &&
        savedAgeMs(merge.dispatchedAt, now) > MERGE_SHOWN_MS &&
        attempts < MERGE_ATTEMPTS
      ) {
        this.log("memory_sync.merge_unfinished", { path: merge.path, attempts });
        // The earlier attempt is stopped before another starts; one that won't confirm stays owed.
        await this.stopRunners(merge.runners, debt, now);
        merge.dispatchedAt = null;
      }
    }

    // Agents of ended jobs that a stop hasn't confirmed: settled once they have had time to finish on their own.
    const due = debt.filter((entry) => savedAgeMs(entry.at, now) > RUNNER_SETTLE_MS).map((entry) => entry.id);
    if (due.length > 0) {
      const stillOwed = debt.filter((entry) => !due.includes(entry.id));
      const retried: RunnerDebt[] = [];
      await this.stopRunners(due, retried, now);
      debt.splice(0, debt.length, ...stillOwed, ...retried);
    }

    const referenced = new Set(live.flatMap((merge) => this.stampOf(merge.copy) ?? []));
    for (const { stamp, copies } of await this.stamps()) {
      // A stamp whose copy was merged, or erased, holds nothing a job still needs.
      if (copies.length === 0 && !referenced.has(stamp)) {
        await fs.rm(stamp, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    let next: SyncState = { ...state, merges: live, runnerDebt: debt };
    const waiting = live.filter((merge) => merge.dispatchedAt === null);
    if (waiting.length === 0) return next;
    const runner = `${MEMORY_MERGE_AGENT_PREFIX}${randomUUID()}`;
    const ready: Array<PendingMerge & { output: string; base: string }> = [];
    for (const merge of waiting) {
      const files = this.mergeFiles(merge, runner);
      const current = await this.local.read(merge.path).catch(() => null);
      if (files === null || current === null) {
        this.log("memory_sync.merge_target_missing", { path: merge.path });
        continue;
      }
      try {
        await fs.mkdir(path.dirname(files.base), { recursive: true });
        await writeDurably(files.base, current);
      } catch (error) {
        this.log("memory_sync.merge_base_failed", {
          path: merge.path,
          message: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      merge.base = sha256Hex(current);
      merge.runners = [...merge.runners, runner];
      merge.dispatchedAt = now;
      merge.attempts = (merge.attempts ?? 0) + 1;
      ready.push({ ...merge, ...files });
    }
    if (ready.length === 0) return next;
    // The agent's identity is saved before it is started, so it can always be stopped.
    next = { ...next, merges: live };
    await this.saveState(next);
    try {
      const dispatched = await this.options.dispatchAgentBrief({
        threadId: runner,
        ...memoryMergeBrief(ready),
      });
      if (dispatched && dispatched.threadId !== runner) {
        for (const merge of waiting) {
          if (merge.runners.includes(runner)) merge.runners.push(dispatched.threadId);
        }
      }
      this.log("memory_sync.merge_dispatched", { files: ready.length });
    } catch (error) {
      for (const merge of waiting) {
        if (!merge.runners.includes(runner)) continue;
        merge.dispatchedAt = null;
        merge.attempts = Math.max(0, (merge.attempts ?? 1) - 1);
      }
      this.log("memory_sync.merge_dispatch_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return next;
  }

  /**
   * The last saved state, or the one saved before it when the last is unreadable: an unreadable state must not read
   * as a first sync, which would import instead of applying the deletions the previous one recorded.
   */
  private async loadState(): Promise<SyncState> {
    for (const name of [STATE_FILE, STATE_BACKUP_FILE]) {
      let raw: string;
      try {
        raw = await fs.readFile(path.join(this.stateDir, name), "utf8");
      } catch {
        continue;
      }
      try {
        return parseState(raw);
      } catch {
        this.log("memory_sync.state_unreadable", { file: name });
      }
    }
    return emptyState();
  }

  private saving: Promise<void> = Promise.resolve();

  /** Saves one state at a time, each through its own temporary file, keeping the previous one as a fallback. */
  private saveState(state: SyncState): Promise<void> {
    const snapshot = `${JSON.stringify(state, null, 2)}\n`;
    const save = async () => {
      await fs.mkdir(this.stateDir, { recursive: true });
      const file = path.join(this.stateDir, STATE_FILE);
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        const handle = await fs.open(temporary, "wx", 0o600);
        try {
          await handle.writeFile(snapshot);
          await handle.sync();
        } finally {
          await handle.close();
        }
        const previous = await fs.readFile(file, "utf8").catch(() => null);
        if (previous !== null && (() => {
          try {
            parseState(previous);
            return true;
          } catch {
            return false;
          }
        })()) {
          await fs.copyFile(file, path.join(this.stateDir, STATE_BACKUP_FILE));
        }
        await fs.rename(temporary, file);
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => undefined);
      }
    };
    const run = this.saving.then(save, save);
    this.saving = run.catch(() => undefined);
    return run;
  }

  private publish(patch: Partial<MemorySyncStatus>): void {
    const next: MemorySyncStatus = { ...this.status, ...patch };
    if (next.phase !== "held") delete next.heldReason;
    if (next.heldReason !== "local_choice") delete next.waitingFiles;
    if (next.phase !== "error") delete next.failure;
    if (next.refused.length === 0) delete next.refusedReasons;
    if (JSON.stringify(next) === JSON.stringify(this.status)) return;
    this.status = next;
    this.options.broadcast(next);
  }

  private log(event: string, data?: Record<string, unknown>): void {
    this.options.log?.(event, data);
  }
}
