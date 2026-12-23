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
  memoryFileMaxChars,
  memorySyncTooLargeMessage,
  prepareMemorySync,
} from "@stella/node-shared/memory/memory-client.js";
import {
  MAIN_MEMORY_RELATIVE_PATH,
  MEMORIES_DIR,
  PERSONALITY_FILE,
} from "@stella/node-shared/memory/memory-layout.js";
import { writeMemoryErasedAt } from "@stella/node-shared/memory/memory-erased.js";
import { tokenSubject } from "../engine-account-access.js";
import {
  LocalMemoryFiles,
  MemoriesRootChanged,
  sameMemoriesRoot,
  sha256Hex,
  type MemoriesRoot,
} from "./local-memory-files.js";
import { mergeLines } from "./memory-line-merge.js";
import {
  backupLocalMemories,
  eraseLayoutBackups,
  hasLayoutBackup,
  migrateLocalMemoryLayout,
} from "./memory-layout-local.js";
import { memoryMergePrompt, readMergedFile, type MemoryMerge } from "./memory-merge-prompt.js";
import { watchProbation } from "@stella/node-shared/storage-formats/probation.js";
import {
  planMemorySync,
  type MemorySyncAction,
  type SyncedPair,
} from "./memory-sync-plan.js";
import { t } from "../i18n-service.js";
import { isFromThisServer, keepForThisServer } from "../content-server.js";

const STATE_DIR = "memory-sync";
const STATE_FILE = "state.json";
const CONFLICTS_DIR = "conflicts";
const ANCESTORS_DIR = "ancestors";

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
const UNLISTED_COPY_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const STATE_BACKUP_FILE = "state.prev.json";
const ORIGIN_FILE = ".origin.json";
const MERGED_DIR = "merged";
const BASE_DIR = "base";
const RUNNER_SETTLE_MS = 60 * 60_000;
const REFUSED_RETRY_MS = 6 * 60 * 60_000;
/**
 * A merge run started by this build: one model call made here, never an agent, so it leaves no conversation,
 * report, agent thread or log. Runner ids starting with MEMORY_MERGE_AGENT_PREFIX are merge agents older builds
 * started; they are still stopped as agents.
 */
const MERGE_CALL_PREFIX = "merge-call-";
const isMergeCall = (runner: string): boolean => runner.startsWith(MERGE_CALL_PREFIX);
const MERGE_CALL_MAX_OUTPUT_TOKENS = 32_000;
const INPUT_DIR = "input";
const EVIDENCE_DIR = "evidence";
const ACCOUNT_DIR = "account";
/** Written in a merge's folder before its result is put in place: the bytes about to be installed. */
const INSTALL_FILE = ".installing.json";
const RESOLVED_DIR = "resolved";
const RESOLVED_KEEP_MS = 30 * 24 * 60 * 60_000;
/** Prefix of a cloud base no listed sha ever equals: the cloud side always reads as changed. */
const UNSETTLED_CLOUD = "unsettled:";

type Refusal = { sha: string; at: number; reason: string };

type Origin = { owner: string | null; epoch: string | null };

/**
 * One merge run (a model call, or an agent from an older build). It gets its own copy of the displaced version
 * (`input/<runner>/`), the live file it started from (`base/<runner>/`, digest kept here), and writes
 * `merged/<runner>/`; deleting its own input after writing the output in full is its completion receipt, so runs
 * never share one.
 */
type Generation = { base: string };

type PendingMerge = MemoryMerge &
  Origin & {
    dispatchedAt: number | null;
    attempts?: number;
    runners: string[];
    generations?: Record<string, Generation>;
    /** Earlier versions of this computer's file, kept beside the copy when an upload couldn't be confirmed. */
    evidence?: string[];
    /** Finished, but its folder couldn't be archived yet: kept as is and archived on a later pass. */
    archiving?: true;
  };

/**
 * A cloud write that may have happened, journaled before it is sent. `mine` is the local file it was decided
 * from (null: a delete), `wrote` the local bytes it sends (= mine for a plain push, the line merge for an
 * automatic merge), `cloud` the sha the cloud will list for them, `expect` the CAS precondition, and `acked`
 * whether the cloud confirmed it. Until a pass settles it, the file's sync pair can't be trusted on its own.
 */
type SentWrite = {
  mine: string | null;
  wrote: string | null;
  cloud: string | null;
  expect: string | null;
  acked: boolean;
  /** An acknowledged automatic merge this computer's file had moved on from before it could be put in place. */
  skipped?: boolean;
  /** The unsettled write this one was decided over: if this one didn't land, that one's lineage still holds. */
  previous?: SentWrite;
  /** The cloud memory epoch it was sent to (journaled with it, so a first sync's writes survive a restart). */
  epoch?: string;
};

/** Past this many unsettled writes stacked on one file, it is settled as a conflict rather than reasoned about. */
const MAX_SENT_DEPTH = 4;

const sentDepth = (sent: SentWrite | undefined): number => (sent ? 1 + sentDepth(sent.previous) : 0);

const parseSent = (value: unknown, depth = 0): SentWrite | null => {
  const sent = value as Partial<SentWrite> | null;
  if (
    !sent ||
    typeof sent !== "object" ||
    !shaOrNull(sent.mine) ||
    !shaOrNull(sent.wrote) ||
    !shaOrNull(sent.cloud) ||
    !shaOrNull(sent.expect) ||
    typeof sent.acked !== "boolean"
  ) {
    return null;
  }
  const previous = depth < MAX_SENT_DEPTH && sent.previous ? parseSent(sent.previous, depth + 1) : null;
  return {
    mine: sent.mine,
    wrote: sent.wrote,
    cloud: sent.cloud,
    expect: sent.expect,
    acked: sent.acked,
    ...(sent.skipped === true ? { skipped: true } : {}),
    ...(previous ? { previous } : {}),
    ...(typeof sent.epoch === "string" ? { epoch: sent.epoch } : {}),
  };
};

/** A sync base: what both sides last agreed on, and the ancestor (by sha) a line merge starts from. */
type SyncBasis = { local: string | null; cloud: string | null; ancestor: string | null };

const NO_BASIS: SyncBasis = { local: null, cloud: null, ancestor: null };

const basisOf = (pair: SyncedPair | undefined): SyncBasis =>
  pair ? { local: pair.local, cloud: pair.cloud, ancestor: pair.local === pair.cloud ? pair.local : null } : NO_BASIS;

/**
 * The sync bases a journaled write leaves possible. One basis when it is known how the write ended; two when
 * the cloud never confirmed it (it landed, or it didn't), or when an acknowledged automatic merge may or may not
 * have been put in place on this computer before Stella stopped.
 */
const sentBases = (
  sent: SentWrite,
  pair: SyncedPair | undefined,
  here: string | null,
  there: string | null,
): SyncBasis[] => {
  const unique = (bases: SyncBasis[]) =>
    bases.filter((basis, index) => bases.findIndex((other) => JSON.stringify(other) === JSON.stringify(basis)) === index);
  return unique(sentBasesOf(sent, pair, here, there));
};

const sentBasesOf = (
  sent: SentWrite,
  pair: SyncedPair | undefined,
  here: string | null,
  there: string | null,
): SyncBasis[] => {
  const landed = sent.acked || there === sent.cloud;
  const unlanded = (): SyncBasis[] =>
    sent.previous ? sentBasesOf(sent.previous, pair, here, there) : [basisOf(pair)];
  const committed: SyncBasis =
    sent.wrote === null
      ? NO_BASIS
      : { local: sent.wrote, cloud: sent.cloud, ancestor: sent.wrote === sent.cloud ? sent.wrote : null };
  if (sent.wrote === sent.mine) return landed ? [committed] : [...unlanded(), committed];
  const uninstalled: SyncBasis = {
    local: sent.mine,
    cloud: `${UNSETTLED_CLOUD}${sent.cloud}`,
    ancestor: sent.mine,
  };
  if (landed && here === sent.wrote) return [committed];
  if (sent.acked && !sent.skipped) return [committed, uninstalled];
  return landed ? [uninstalled] : [...unlanded(), uninstalled];
};

const shaOrNull = (value: unknown): value is string | null =>
  typeof value === "string" || value === null;

type Probe<T> = { kind: "present"; value: T } | { kind: "absent" } | { kind: "unknown"; error: unknown };

/** Runs a file read, telling "definitely not there" (ENOENT) from every other failure. */
const probe = async <T>(work: () => Promise<T>): Promise<Probe<T>> => {
  try {
    return { kind: "present", value: await work() };
  } catch (error) {
    return error && typeof error === "object" && (error as { code?: unknown }).code === "ENOENT"
      ? { kind: "absent" }
      : { kind: "unknown", error };
  }
};

type Receipt =
  | { kind: "live" }
  | { kind: "held"; reason: string }
  | { kind: "retire" }
  | { kind: "done"; outputs: Array<{ bytes: Uint8Array; base: Uint8Array | null }> };

/** A merge agent (started by an older build) still owed a stop. `finished`: its merge was already read back (written in full or gone), so it has
 * nothing left to write; the stop only tidies it up. */
type RunnerDebt = { id: string; at: number; finished?: true };

type SyncState = {
  version: 1;
  owner: string | null;
  epoch: string | null;
  files: Record<string, SyncedPair>;
  memoriesRoot?: MemoriesRoot | null;
  refused: Record<string, string>;
  refusals?: Record<string, Omit<Refusal, "sha">>;
  merges: PendingMerge[];
  runnerDebt: RunnerDebt[];
  sent: Record<string, SentWrite>;
  lastSyncedAt: number | null;
  /** "Delete data" emptied this computer and no sync has gone through since: what is here is new, not old memory. */
  cleared?: true;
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
  sent: {},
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
          ...(typeof merge.generations === "object" && merge.generations !== null
            ? {
                generations: Object.fromEntries(
                  Object.entries(merge.generations)
                    .filter(([, generation]) => typeof generation?.base === "string")
                    .map(([id, generation]) => [id, { base: generation.base }]),
                ),
              }
            : {}),
          ...(merge.archiving === true ? { archiving: true as const } : {}),
          ...(Array.isArray(merge.evidence)
            ? { evidence: merge.evidence.filter((file): file is string => typeof file === "string") }
            : {}),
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
      ? value.runnerDebt
          .filter((debt): debt is RunnerDebt => typeof debt?.id === "string" && typeof debt.at === "number")
          .map((debt) => ({ id: debt.id, at: debt.at, ...(debt.finished === true ? { finished: true as const } : {}) }))
      : [],
    sent: Object.fromEntries(
      Object.entries(value.sent ?? {}).flatMap(([file, entry]): Array<[string, SentWrite]> => {
        const sent = parseSent(entry);
        return sent ? [[file, sent]] : [];
      }),
    ),
    lastSyncedAt:
      typeof value.lastSyncedAt === "number" ? value.lastSyncedAt : null,
    ...(value.cleared === true ? { cleared: true as const } : {}),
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
    case "unresolved":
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
const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const textOf = (bytes: Uint8Array): string | null => {
  try {
    return strictDecoder.decode(bytes);
  } catch {
    return null;
  }
};

const mergedMemory = (
  relative: string,
  base: Uint8Array,
  first: Uint8Array,
  second: Uint8Array,
): Uint8Array | null => {
  const [original, left, right] = [base, first, second].map(textOf);
  if (original == null || left == null || right == null) return null;
  const merged = mergeLines(original, left, right);
  if (merged === null) return null;
  if (
    relative === MAIN_MEMORY_RELATIVE_PATH &&
    [...merged].length > memoryFileMaxChars(relative)
  ) {
    return null;
  }
  return encoder.encode(merged);
};

/** The sha the cloud will list for `content` (it stores the redacted text). */
const cloudShaOf = async (relative: string, content: string): Promise<string> =>
  (await prepareMemorySync(relative, content).catch(() => null))?.sha ?? sha256Hex(encoder.encode(content));

/** Errors the backend raises before a write can take effect: the write certainly didn't happen. */
const NOT_APPLIED_CODES = new Set(["UNAUTHENTICATED", "FORBIDDEN", "RATE_LIMITED", "BAD_REQUEST"]);

const certainlyNotApplied = (error: unknown): boolean =>
  error instanceof PassStopped ||
  (error instanceof BackendRequestError && NOT_APPLIED_CODES.has(error.code));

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
  signedOut?: () => boolean;
  memoryEnabled?: () => boolean;
  /** One model call on the merge route; cancelled through `signal`. Throws when no model is usable. */
  completeMerge: (request: {
    requestId: string;
    systemPrompt: string;
    userText: string;
    maxOutputTokens: number;
    signal: AbortSignal;
  }) => Promise<string>;
  /** Stops a merge agent an older build started. */
  stopAgent: (threadId: string) => Promise<boolean>;
  /** Removes every trace of the agent threads whose ids start with the prefix from this computer's chats. */
  eraseAgentThreads: (threadPrefix: string) => Promise<void>;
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
  private passOrigin: Origin = { owner: null, epoch: null };
  private heldForChoice = true;
  /** Merge calls running in this process. One that isn't here isn't running: it ended, or died with the app. */
  private readonly calls = new Map<string, { abort: AbortController; done: Promise<void> }>();
  /** How finished calls that left no result ended, read (once) when their merge is next looked at. */
  private readonly callOutcomes = new Map<string, "invalid" | "error">();
  private callErrors = 0;
  private callsPausedUntil = 0;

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

  /** The person lets Memory that may come from another server go to this account. */
  async agree(): Promise<MemorySyncStatus> {
    while (this.running) await this.running.catch(() => undefined);
    if (!this.status.otherServer) return this.status;
    await this.takeOver();
    return await this.syncNow();
  }

  /** What another account synced starts over as this one's first import. */
  private async takeOver(): Promise<void> {
    const state = await this.loadState();
    if (state.owner !== this.subject) await this.saveState({ ...state, owner: null, epoch: null });
    keepForThisServer(this.options.stellaDataDir, "memory");
  }

  private layoutCurrent = false;
  private layoutHeldLogged = false;
  private stopProbationWatch: (() => void) | null = null;

  /** A layout move held by storage probation runs once the rollback target moves on (it watches the ref). */
  private watchLayoutProbation(): void {
    if (this.stopProbationWatch || this.disposed) return;
    this.stopProbationWatch = watchProbation(() => {
      if (this.disposed || this.layoutCurrent) return;
      this.layoutHeldLogged = false;
      void this.migrateSignedOutLayout();
    });
  }

  async migrateSignedOutLayout(): Promise<void> {
    if (this.layoutCurrent || !this.options.signedOut?.() || this.options.memoryEnabled?.() === false) return;
    while (this.running) await this.running.catch(() => undefined);
    if (this.layoutCurrent || !this.options.signedOut?.()) return;
    const work = this.migrateLayoutNow();
    this.running = work;
    try {
      await work;
    } finally {
      this.release(work);
    }
  }

  private async migrateLayoutNow(): Promise<void> {
    try {
      const outcome = await migrateLocalMemoryLayout(this.options.stellaDataDir, { compat: true });
      if (outcome.status === "busy") return;
      if (outcome.status === "held") {
        if (!this.layoutHeldLogged) this.log("memory_layout.held", { why: outcome.detail });
        this.layoutHeldLogged = true;
        this.watchLayoutProbation();
        return;
      }
      this.layoutCurrent = !("moved" in outcome) || outcome.moved.length === 0;
      if (outcome.status === "folded") this.log("memory_layout.rules_compat_folded", { added: outcome.added, removed: outcome.removed });
      if (outcome.status === "migrated" || outcome.status === "recovered") {
        this.log(`memory_layout.${outcome.status}`, {
          writes: outcome.writes,
          deletes: outcome.deletes,
          moved: outcome.moved,
          backup: outcome.backup,
        });
      }
    } catch (error) {
      this.log("memory_layout.failed", { message: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Signed out, or held after the account's Memory was erased. A finished merge run never holds it up. */
  async eraseLocal(): Promise<MemorySyncEraseResult> {
    while (this.running) await this.running.catch(() => undefined);
    const signedOut = this.subject === null && this.options.signedOut?.() === true;
    if (!signedOut && (this.status.phase !== "held" || this.status.heldReason !== "wiped")) {
      return {
        ok: false,
        error: t("desktop.memory.eraseAccountFirst"),
      };
    }
    try {
      await this.eraseFiles(signedOut);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (!signedOut) await this.syncNow();
    return { ok: true };
  }

  /**
   * "Delete data", once the account's own memory is gone: the files here go whatever state the sync is in. False when
   * they are another account's, which stay.
   */
  async eraseForReset(): Promise<boolean> {
    while (this.running) await this.running.catch(() => undefined);
    const { owner } = await this.loadState();
    if (this.subject !== null && owner !== null && owner !== this.subject) return false;
    await this.eraseFiles(this.subject === null);
    return true;
  }

  /** After the reset removed the sync's own state: memory written here from now on syncs without asking. */
  async startOverAfterReset(): Promise<void> {
    if (this.subject === null) return;
    while (this.running) await this.running.catch(() => undefined);
    await this.saveState({ ...emptyState(), owner: this.subject, cleared: true });
    keepForThisServer(this.options.stellaDataDir, "memory");
    await this.syncNow();
  }

  private async eraseFiles(signedOut: boolean): Promise<void> {
    const work = (async () => {
      const state = await this.loadState();
      const writing = new Set([
        ...[...state.merges, ...this.preserved].flatMap((merge) => merge.runners),
        ...state.runnerDebt.filter((debt) => !debt.finished).map((debt) => debt.id),
        ...this.calls.keys(),
      ]);
      const finished = state.runnerDebt.filter((debt) => debt.finished && !writing.has(debt.id)).map((debt) => debt.id);
      for (const runner of writing) {
        const stopped = await this.stopRunner(runner);
        if (!stopped) {
          throw new Error(
            "A memory merge that was running couldn't be stopped, so nothing was erased. Try again in a moment.",
          );
        }
      }
      for (const runner of finished) await this.stopRunner(runner);
      await this.options.eraseAgentThreads(MEMORY_MERGE_AGENT_PREFIX);
      this.preserved = [];
      await fs.rm(path.join(this.stateDir, CONFLICTS_DIR), { recursive: true, force: true });
      await fs.rm(path.join(this.stateDir, ANCESTORS_DIR), { recursive: true, force: true });
      await fs.rm(path.join(this.stateDir, RESOLVED_DIR), { recursive: true, force: true });
      const files = await this.local.erase();
      await eraseLayoutBackups(this.options.stellaDataDir);
      await writeMemoryErasedAt(this.options.stellaDataDir, Date.now());
      await this.saveState({ ...emptyState(), owner: state.owner });
      await fs.rm(path.join(this.stateDir, STATE_BACKUP_FILE), { force: true });
      this.log("memory_sync.erased_local", {
        files,
        merges: state.merges.length,
        runners: writing.size + finished.length,
        signedOut,
      });
    })();
    const running = work.catch(() => undefined);
    this.running = running;
    try {
      await work;
    } finally {
      this.release(running);
    }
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
    this.stopProbationWatch?.();
    this.stopProbationWatch = null;
    for (const call of this.calls.values()) call.abort.abort();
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
    if (!isFromThisServer(this.options.stellaDataDir, "memory")) {
      if ((await this.local.scan()).files.size > 0) {
        this.publish({ phase: "held", heldReason: "other_account", otherServer: true });
        return;
      }
      await this.takeOver();
    }
    let state = await this.loadState();
    if (state.owner !== null && state.owner !== subject) {
      this.publish({ phase: "held", heldReason: "other_account", otherServer: undefined });
      return;
    }
    this.passOrigin = { owner: subject, epoch: state.owner === subject ? state.epoch : null };
    const { recovered, busy } = await this.local.recover();
    if (recovered > 0) this.log("memory_sync.recovered_interrupted", { files: recovered });
    let scanned;
    try {
      scanned = await this.local.scan();
    } catch (error) {
      if (error instanceof MemoriesRootChanged) throw new PassStopped("MEMORIES_ROOT_CHANGED");
      throw error;
    }
    let local = scanned.files;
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
    if (listing.memoryLayout === 2 && local.size > 0 && !(await hasLayoutBackup(this.options.stellaDataDir))) {
      const backup = await backupLocalMemories(this.options.stellaDataDir);
      this.log("memory_layout.backed_up", { files: local.size, backup });
    }

    const inEpoch = state.owner === subject && state.epoch === listing.memoryEpoch;
    const importing = !inEpoch && local.size > 0 && state.cleared !== true;
    if (importing && listing.importDisposition === "explicit_required") {
      this.publish({ phase: "held", heldReason: "wiped" });
      return;
    }
    if (!inEpoch) {
      // Writes already sent to this very epoch (a first sync's, before its epoch was recorded) still count, and so
      // does the memories folder they were read from.
      const sentHere = Object.fromEntries(
        Object.entries(state.sent).filter(([, entry]) => entry.epoch === listing.memoryEpoch),
      );
      const keepRoot = Object.keys(sentHere).length > 0;
      state = {
        ...emptyState(),
        owner: subject,
        lastSyncedAt: state.lastSyncedAt,
        merges: state.merges,
        runnerDebt: state.runnerDebt,
        sent: sentHere,
        ...(keepRoot ? { memoriesRoot: state.memoriesRoot ?? null } : {}),
        ...(state.cleared ? { cleared: true as const } : {}),
      };
    }
    this.passOrigin = { owner: subject, epoch: listing.memoryEpoch };
    // A main.md still on the old layout that moved on from what this computer last synced (or was never synced)
    // is migrated here first, so it meets the cloud's layout-2 memory on the same layout rather than as a conflict.
    if (
      listing.memoryLayout === 2 &&
      local.has(MAIN_MEMORY_RELATIVE_PATH) &&
      state.files[MAIN_MEMORY_RELATIVE_PATH]?.local !== local.get(MAIN_MEMORY_RELATIVE_PATH)
    ) {
      const outcome = await migrateLocalMemoryLayout(this.options.stellaDataDir);
      if (outcome.status === "held" && !this.layoutHeldLogged) {
        this.layoutHeldLogged = true;
        this.log("memory_layout.held", { why: outcome.detail });
      }
      if (outcome.status === "migrated" || outcome.status === "recovered") {
        this.log(`memory_layout.${outcome.status}`, {
          writes: outcome.writes,
          deletes: outcome.deletes,
          moved: outcome.moved,
          backup: outcome.backup,
        });
        try {
          scanned = await this.local.scan();
        } catch (error) {
          if (error instanceof MemoriesRootChanged) throw new PassStopped("MEMORIES_ROOT_CHANGED");
          throw error;
        }
        local = scanned.files;
      }
    }

    const cloud = new Map(listing.files.map((file) => [file.path, file.sha]));
    const files: Record<string, SyncedPair> = { ...state.files };
    const sent: Record<string, SentWrite> = Object.fromEntries(
      Object.entries(state.sent).map(([file, entry]) => [file, { ...entry }]),
    );
    const overrides: Record<string, SyncBasis> = {};
    const unresolved = new Set<string>();
    // A file another process is writing right now (its intent is still young) waits for a later pass.
    const skipped = new Set<string>(busy);
    // What each unsettled file's decision was made on: an action that finds either side moved since does nothing.
    const pinned: Record<string, { here: string | null; there: string | null }> = {};
    for (const [file, entry] of Object.entries(sent)) {
      const here = local.get(file) ?? null;
      const there = cloud.get(file) ?? null;
      pinned[file] = { here, there };
      if (sentDepth(entry) > MAX_SENT_DEPTH - 1) {
        unresolved.add(file);
        this.log("memory_sync.write_unconfirmed", { path: file, depth: sentDepth(entry) });
        continue;
      }
      const bases = sentBases(entry, files[file], here, there);
      const only = bases.length === 1 ? bases[0]! : null;
      if (only !== null && !only.cloud?.startsWith(UNSETTLED_CLOUD)) {
        if (only.local === null) delete files[file];
        else files[file] = { local: only.local, cloud: only.cloud ?? "" };
        delete sent[file];
        this.log("memory_sync.write_settled", { path: file, acked: entry.acked });
        continue;
      }
      if (only !== null) {
        overrides[file] = only;
        continue;
      }
      try {
        const outcomes = await this.reconcile(file, bases, here, there, backend, listing.memoryEpoch);
        if (outcomes.every((outcome) => outcome === outcomes[0])) {
          overrides[file] = bases[0]!;
        } else {
          unresolved.add(file);
          this.log("memory_sync.write_unconfirmed", { path: file });
        }
      } catch (error) {
        if (error instanceof PassStopped) throw error;
        skipped.add(file);
        this.log("memory_sync.write_unsettled", {
          path: file,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    let root = scanned.root;
    const rootProven =
      root !== null &&
      root.generation !== null &&
      state.memoriesRoot != null &&
      sameMemoriesRoot(state.memoriesRoot, root);
    if (!rootProven) {
      const forgotten = Object.keys(files).filter(
        (file) => file.startsWith(`${MEMORIES_DIR}/`) && !local.has(file),
      );
      for (const file of forgotten) delete files[file];
      if (forgotten.length > 0 || state.memoriesRoot !== null) {
        state = { ...state, files: { ...files }, sent: { ...sent }, memoriesRoot: null };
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
    await this.keepAncestors(files, local);
    const merges = [...state.merges];
    const planned: Record<string, SyncedPair> = { ...files };
    for (const [file, basis] of Object.entries(overrides)) {
      if (basis.local === null) delete planned[file];
      else planned[file] = { local: basis.local, cloud: basis.cloud ?? UNSETTLED_CLOUD };
    }
    const actions: MemorySyncAction[] = [
      ...planMemorySync(planned, local, cloud).filter(
        (action) =>
          !unresolved.has(action.path) &&
          !skipped.has(action.path) &&
          (action.kind !== "push" ||
            refused[action.path] !== action.localSha ||
            savedAgeMs(refusals[action.path]?.at ?? 0, now) >= REFUSED_RETRY_MS),
      ),
      ...[...unresolved].map((file): MemorySyncAction => ({ kind: "unresolved", path: file })),
    ];
    if (actions.length > 0) this.publish({ phase: "syncing" });
    const context = {
      backend,
      epoch: listing.memoryEpoch,
      importing,
      layout: listing.memoryLayout,
      root: rootProven ? root : null,
      files,
      refused,
      refusals,
      merges,
      sent,
      overrides,
      pinned,
      journal: async () => {
        merges.push(...this.preserved.splice(0));
        await this.saveState({
          ...state,
          files,
          memoriesRoot: await verifiedRoot(),
          refused,
          refusals,
          merges,
          sent,
        });
      },
    };
    let settled = skipped.size === 0;
    const failed: Array<{ path: string; error: unknown }> = [];
    let failedStep: MemorySyncFailure["step"] | null = null;
    try {
      try {
        for (const action of actions) {
        if (this.heldForChoice) throw new PassStopped("HELD");
        try {
          if (!(await this.apply(action, context))) settled = false;
          // Done: the file's pair is current again, so any earlier unsettled write is settled. A refused push wrote nothing.
          else if (!(action.kind === "push" && refused[action.path] === action.localSha)) delete sent[action.path];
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
        await this.saveState({ ...state, files, memoriesRoot, refused, refusals, merges, sent });
        this.log("memory_sync.stopped", { reason: error.reason });
        this.request("full", UNSETTLED_RETRY_MS);
        return;
      }
      await this.saveState({ ...state, files, memoriesRoot, refused, refusals, merges, sent });
      throw error;
    }

    const memoriesRoot = await verifiedRoot();
    if (memoriesRoot === null && (await this.local.root().catch(() => null)) !== null) {
      settled = false;
    }
    const { cleared: _cleared, ...synced } = state;
    state = {
      ...synced,
      owner: subject,
      epoch: listing.memoryEpoch,
      files,
      memoriesRoot,
      refused,
      refusals,
      merges,
      sent,
      lastSyncedAt:
        settled && failed.length === 0 ? Date.now() : state.lastSyncedAt,
    };
    state = await this.handOffMerges(state, {
      owner: subject,
      epoch: listing.memoryEpoch,
      importing,
    });
    await this.saveState(state);
    await this.pruneAncestors(state);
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
      merging: state.merges.filter((merge) => !merge.archiving).length,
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
    if (Object.keys(state.sent).length > 0) return false;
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
      layout?: 2 | undefined;
      root: MemoriesRoot | null;
      files: Record<string, SyncedPair>;
      refused: Record<string, string>;
      refusals: Record<string, Omit<Refusal, "sha">>;
      merges: PendingMerge[];
      sent: Record<string, SentWrite>;
      overrides: Record<string, SyncBasis>;
      pinned: Record<string, { here: string | null; there: string | null }>;
      journal: () => Promise<void>;
    },
  ): Promise<boolean> {
    const { backend, epoch, files, sent } = context;
    // A file whose last cloud write is unsettled was decided on exactly these versions; if the cloud moved on
    // since, the decision is redone on the next pass rather than applied to versions it never weighed.
    const pin = context.pinned[action.path];
    const remoteMoved = (sha: string | null) => pin !== undefined && sha !== pin.there;
    // A new cloud write on top of an unsettled one keeps that one's lineage until the new one is known to land.
    const previous = sent[action.path];
    const intend = (write: SentWrite) => {
      sent[action.path] = { ...write, epoch, ...(previous ? { previous } : {}) };
    };
    const notLanded = () => {
      if (previous) sent[action.path] = previous;
      else delete sent[action.path];
    };
    const fence = { expectedMemoryEpoch: epoch };
    const writeFence = { ...fence, ...(context.layout === 2 ? { clientLayout: 2 as const } : {}) };
    switch (action.kind) {
      case "record": {
        const bytes = await this.local.read(action.path);
        if (bytes !== null && sha256Hex(bytes) === action.pair.local) await this.saveAncestor(bytes);
        files[action.path] = action.pair;
        return true;
      }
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
        const content = decoder.decode(bytes);
        await this.saveAncestor(bytes);
        intend({
          mine: action.localSha,
          wrote: action.localSha,
          cloud: await cloudShaOf(action.path, content),
          expect: action.expectCloud,
          acked: false,
        });
        await context.journal();
        try {
          const outcome = await this.callCloud(() =>
            backend.call("memory.files.write", {
              ...writeFence,
              path: action.path,
              content,
              expectSha: action.expectCloud,
              importing: context.importing,
            }),
          );
          if (outcome.status === "conflict") {
            notLanded();
            return false;
          }
          files[action.path] = { local: action.localSha, cloud: outcome.sha };
          delete sent[action.path];
          delete context.refused[action.path];
          delete context.refusals[action.path];
          return true;
        } catch (error) {
          if (certainlyNotApplied(error)) notLanded();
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
        if (remote === null || remoteMoved(remote.sha)) return false;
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
        await this.saveAncestor(bytes);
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
        intend({ mine: null, wrote: null, cloud: null, expect: action.expectCloud, acked: false });
        await context.journal();
        let outcome;
        try {
          outcome = await this.callCloud(() =>
            backend.call("memory.files.delete", {
              ...writeFence,
              path: action.path,
              expectSha: action.expectCloud,
            }),
          );
        } catch (error) {
          if (certainlyNotApplied(error)) notLanded();
          throw error;
        }
        if (outcome.status === "conflict") {
          notLanded();
          return false;
        }
        delete sent[action.path];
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
        if (remote === null || mine === null || sha256Hex(mine) !== action.localSha || remoteMoved(remote.sha)) {
          return false;
        }
        if (remote.sha === action.localSha) {
          await this.saveAncestor(mine);
          files[action.path] = { local: action.localSha, cloud: remote.sha };
          return true;
        }
        const remoteBytes = encoder.encode(remote.content);
        const ancestor =
          action.path in context.overrides
            ? context.overrides[action.path]!.ancestor
            : basisOf(files[action.path]).ancestor;
        const merged =
          ancestor === null ? null : await this.mergeLinesWith(action.path, ancestor, remoteBytes, remote.sha, mine);
        if (merged !== null) {
          if (this.heldForChoice) throw new PassStopped("HELD");
          const content = decoder.decode(merged);
          const mergedSha = sha256Hex(merged);
          await this.saveAncestor(mine);
          await this.saveAncestor(merged);
          intend({
            mine: action.localSha,
            wrote: mergedSha,
            cloud: await cloudShaOf(action.path, content),
            expect: remote.sha,
            acked: false,
          });
          const intent = sent[action.path]!;
          await context.journal();
          let outcome;
          try {
            outcome = await this.callCloud(() =>
              backend.call("memory.files.write", {
                ...writeFence,
                path: action.path,
                content,
                expectSha: remote.sha,
                importing: context.importing,
              }),
            );
          } catch (error) {
            if (certainlyNotApplied(error)) notLanded();
            if (!(error instanceof BackendRequestError && error.reason === "CLOUD_MEMORY_FILE_REFUSED")) throw error;
            outcome = null;
          }
          if (outcome?.status === "conflict") {
            notLanded();
            return false;
          }
          if (outcome) {
            sent[action.path] = { ...intent, cloud: outcome.sha, acked: true };
            await context.journal();
            this.log("memory_sync.merged_lines", { path: action.path });
            const installed = await this.local.write(action.path, merged, action.localSha);
            if (installed.status === "moved") {
              // Certainly not put in place: the next pass merges this computer's newer file into the cloud's.
              sent[action.path] = { ...sent[action.path]!, skipped: true };
              return false;
            }
            if (installed.status !== "done") return false;
            files[action.path] = { local: mergedSha, cloud: outcome.sha };
            return true;
          }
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
        const unsettled = sent[action.path];
        delete sent[action.path];
        await context.journal();
        if ((await this.local.write(action.path, remoteBytes, action.localSha)).status === "moved") {
          context.merges.splice(context.merges.indexOf(merge), 1);
          if (unsettled) sent[action.path] = unsettled;
          await context.journal();
          await this.removeStamp(merge);
          return false;
        }
        await this.saveAncestor(remoteBytes);
        files[action.path] = { local: sha256Hex(remoteBytes), cloud: remote.sha };
        this.log("memory_sync.conflict", { path: action.path });
        return true;
      }
      case "unresolved":
        return await this.settleUnconfirmed(action.path, context);
    }
  }

  /**
   * A journaled cloud write whose outcome can't be known, where landing and not landing would sync the file to
   * different results. Nothing is decided for the user: this computer's version goes to a conflict copy (with the
   * earlier versions the write was decided from, as evidence) for merging, the account's version goes in
   * place, and every input is archived when the merge finishes. With one side absent, the version that exists
   * is kept.
   */
  private async settleUnconfirmed(
    relative: string,
    context: {
      backend: BackendClient;
      epoch: string;
      files: Record<string, SyncedPair>;
      merges: PendingMerge[];
      sent: Record<string, SentWrite>;
      journal: () => Promise<void>;
    },
  ): Promise<boolean> {
    const { files, sent } = context;
    const entry = sent[relative];
    if (!entry) return false;
    const remote = await this.callCloud(() =>
      context.backend.call("memory.files.read", { expectedMemoryEpoch: context.epoch, path: relative }),
    );
    const mine = await this.local.read(relative);
    const here = mine === null ? null : sha256Hex(mine);
    if (remote === null) {
      delete files[relative];
      this.log("memory_sync.unconfirmed_kept", { path: relative, side: mine === null ? "none" : "local" });
      return true;
    }
    const remoteBytes = encoder.encode(remote.content);
    if (mine !== null) {
      const origin = { owner: this.passOrigin.owner, epoch: context.epoch };
      const copy = await this.saveConflictCopy(relative, mine, origin);
      const stamp = this.stampOf(copy)!;
      const evidence: string[] = [];
      // Only versions this computer itself held: a line in one of them that its current version lacks was removed
      // here. (An automatic merge's result also held the account's lines, so it isn't one of them.)
      const earlier = new Set([entry.mine, files[relative]?.local].filter((sha): sha is string => !!sha));
      earlier.delete(here ?? "");
      for (const sha of earlier) {
        const bytes = await fs.readFile(this.ancestorFile(sha)).catch(() => null);
        if (bytes === null || sha256Hex(bytes) !== sha) continue;
        const file = path.join(stamp, EVIDENCE_DIR, String(evidence.length), ...relative.split("/"));
        await fs.mkdir(path.dirname(file), { recursive: true });
        await writeDurably(file, bytes);
        evidence.push(file);
      }
      const account = path.join(stamp, ACCOUNT_DIR, ...relative.split("/"));
      await fs.mkdir(path.dirname(account), { recursive: true });
      await writeDurably(account, remoteBytes);
      const merge: PendingMerge = {
        path: relative,
        copy,
        ...origin,
        dispatchedAt: null,
        attempts: 0,
        runners: [],
        ...(evidence.length > 0 ? { evidence } : {}),
      };
      context.merges.push(merge);
      delete sent[relative];
      await context.journal();
      if ((await this.local.write(relative, remoteBytes, here)).status === "moved") {
        context.merges.splice(context.merges.indexOf(merge), 1);
        sent[relative] = entry;
        await context.journal();
        await this.removeStamp(merge);
        return false;
      }
    } else if ((await this.local.write(relative, remoteBytes, null)).status === "moved") {
      return false;
    }
    await this.saveAncestor(remoteBytes);
    files[relative] = { local: sha256Hex(remoteBytes), cloud: remote.sha };
    this.log("memory_sync.unconfirmed_conflict", { path: relative, copied: mine !== null });
    return true;
  }

  /**
   * What syncing the file would end in from each basis (a sha, "absent", or a merge), as the planner and
   * the line merge would do it. Reads both versions only when a line merge decides it.
   */
  private async reconcile(
    relative: string,
    bases: readonly SyncBasis[],
    here: string | null,
    there: string | null,
    backend: BackendClient,
    epoch: string,
  ): Promise<string[]> {
    let contents: Promise<{ mine: Uint8Array; remote: Uint8Array }> | null = null;
    const load = () =>
      (contents ??= (async () => {
        const mine = await this.local.read(relative);
        if (mine === null || sha256Hex(mine) !== here) throw new Error("The file changed on this computer meanwhile.");
        const remote = await this.callCloud(() =>
          backend.call("memory.files.read", { expectedMemoryEpoch: epoch, path: relative }),
        );
        if (remote === null || remote.sha !== there) throw new Error("The file changed in the cloud meanwhile.");
        return { mine, remote: encoder.encode(remote.content) };
      })());
    const outcomes: string[] = [];
    for (const [index, basis] of bases.entries()) {
      const changedHere = here !== basis.local;
      const changedThere = there !== basis.cloud;
      if (!changedHere) outcomes.push((changedThere ? there : here) ?? "absent");
      else if (!changedThere || there === null) outcomes.push(here ?? "absent");
      else if (here === null || here === there) outcomes.push(there);
      else {
        const { mine, remote } = await load();
        const merged =
          basis.ancestor === null ? null : await this.mergeLinesWith(relative, basis.ancestor, remote, there, mine);
        outcomes.push(merged === null ? `merge-agent:${index}` : sha256Hex(merged));
      }
    }
    return outcomes;
  }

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
    await writeDurably(path.join(stamp, ORIGIN_FILE), `${JSON.stringify(origin)}\n`);
    await writeDurably(copy, bytes);
    return copy;
  }

  private async originOf(stampDir: string): Promise<Origin | null> {
    try {
      const value = JSON.parse(await fs.readFile(path.join(stampDir, ORIGIN_FILE), "utf8")) as Partial<Origin>;
      if (typeof value.owner !== "string") return null;
      return { owner: value.owner, epoch: typeof value.epoch === "string" ? value.epoch : null };
    } catch {
      return null;
    }
  }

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

  private mergeFiles(
    merge: PendingMerge,
    runner: string,
  ): { input: string; output: string; base: string } | null {
    const stamp = this.stampOf(merge.copy);
    if (stamp === null) return null;
    const parts = merge.path.split("/");
    return {
      input: path.join(stamp, INPUT_DIR, runner, ...parts),
      output: path.join(stamp, MERGED_DIR, runner, ...parts),
      base: path.join(stamp, BASE_DIR, runner, ...parts),
    };
  }

  /**
   * Where a merge stands, read from its files. A run is complete only once its own input is gone and its output
   * is there; the newest complete run wins, with the live file it started from. Runs from before each run had its
   * own input shared the saved copy as their receipt: once it is gone, a single output is that run's, and several
   * can't be told apart, so each goes back for merging rather than one being picked. Any read that fails other
   * than "not there" leaves the merge untouched until a later pass.
   */
  private async receipt(merge: PendingMerge): Promise<Receipt> {
    const generations = merge.generations ?? {};
    const newestFirst = [...merge.runners].reverse();
    let working = false;
    for (const runner of newestFirst) {
      const generation = generations[runner];
      const files = generation ? this.mergeFiles(merge, runner) : null;
      if (!generation || files === null) continue;
      const input = await probe(() => fs.lstat(files.input));
      if (input.kind === "unknown") return { kind: "held", reason: "input unreadable" };
      if (input.kind === "present") {
        working = true;
        continue;
      }
      const output = await probe(() => fs.readFile(files.output));
      if (output.kind === "unknown") return { kind: "held", reason: "output unreadable" };
      if (output.kind === "absent") continue;
      const base = await probe(() => fs.readFile(files.base));
      if (base.kind === "unknown") return { kind: "held", reason: "base unreadable" };
      const baseBytes =
        base.kind === "present" && sha256Hex(base.value) === generation.base ? new Uint8Array(base.value) : null;
      return { kind: "done", outputs: [{ bytes: new Uint8Array(output.value), base: baseBytes }] };
    }
    const copy = await probe(() => fs.lstat(merge.copy));
    if (copy.kind === "unknown") return { kind: "held", reason: "copy unreadable" };
    if (copy.kind === "present" || working) return { kind: "live" };
    const legacy: Array<{ bytes: Uint8Array; base: Uint8Array | null }> = [];
    for (const runner of newestFirst) {
      const files = generations[runner] ? null : this.mergeFiles(merge, runner);
      if (files === null) continue;
      const output = await probe(() => fs.readFile(files.output));
      if (output.kind === "unknown") return { kind: "held", reason: "output unreadable" };
      if (output.kind === "absent") continue;
      const bytes = new Uint8Array(output.value);
      if (legacy.some((seen) => sha256Hex(seen.bytes) === sha256Hex(bytes))) continue;
      const base = await probe(() => fs.readFile(files.base));
      if (base.kind === "unknown") return { kind: "held", reason: "base unreadable" };
      legacy.push({ bytes, base: base.kind === "present" ? new Uint8Array(base.value) : null });
    }
    if (legacy.length === 0) return { kind: "retire" };
    return {
      kind: "done",
      outputs: legacy.length === 1 ? legacy : legacy.map((output) => ({ bytes: output.bytes, base: null })),
    };
  }

  private async install(relative: string, bytes: Uint8Array, expect: string | null): Promise<boolean> {
    const wrote = await this.local.write(relative, bytes, expect);
    if (wrote.status !== "displaced") return wrote.status === "done";
    const live = await this.local.read(relative);
    return live !== null && sha256Hex(live) === sha256Hex(bytes);
  }

  /** Puts a finished merge in place against the live file it started from, merging in what changed since. */
  private async installMerged(
    relative: string,
    output: { bytes: Uint8Array; base: Uint8Array | null },
    mark: (target: Uint8Array) => Promise<void>,
  ): Promise<boolean> {
    if (output.base === null) return false;
    await mark(output.bytes);
    if (await this.install(relative, output.bytes, sha256Hex(output.base))) return true;
    const current = await this.local.read(relative);
    if (current === null) return false;
    const rebased = mergedMemory(relative, output.base, current, output.bytes);
    if (rebased === null) return false;
    await mark(rebased);
    return await this.install(relative, rebased, sha256Hex(current));
  }

  /**
   * Keeps a finished merge's folder (copy, runs, evidence) for RESOLVED_KEEP_MS instead of deleting it. False when
   * it couldn't be moved: the folder then stays where it is, and the caller keeps the merge to try again.
   */
  private async archiveStamp(merge: PendingMerge): Promise<boolean> {
    const stamp = this.stampOf(merge.copy);
    if (stamp === null) return true;
    const archived = path.join(this.stateDir, RESOLVED_DIR, path.basename(stamp));
    try {
      await fs.mkdir(path.dirname(archived), { recursive: true });
      await fs.rename(stamp, archived);
    } catch (error) {
      const gone = await probe(() => fs.lstat(stamp));
      if (gone.kind === "absent" && (await probe(() => fs.lstat(archived))).kind === "present") return true;
      this.log("memory_sync.merge_archive_failed", {
        path: merge.path,
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    const now = new Date();
    await fs.utimes(archived, now, now).catch(() => undefined);
    return true;
  }

  private async pruneResolved(now: number): Promise<void> {
    const dir = path.join(this.stateDir, RESOLVED_DIR);
    for (const name of await fs.readdir(dir).catch(() => [])) {
      const stat = await fs.stat(path.join(dir, name)).catch(() => null);
      if (stat && now - stat.mtimeMs > RESOLVED_KEEP_MS) {
        await fs.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  private ancestorFile(sha: string): string {
    return path.join(this.stateDir, ANCESTORS_DIR, sha);
  }

  private async mergeLinesWith(
    relative: string,
    ancestorSha: string,
    remote: Uint8Array,
    remoteSha: string,
    mine: Uint8Array,
  ): Promise<Uint8Array | null> {
    if (sha256Hex(remote) !== remoteSha) return null;
    const ancestor = await fs.readFile(this.ancestorFile(ancestorSha)).catch(() => null);
    if (ancestor === null || sha256Hex(ancestor) !== ancestorSha) return null;
    const merged = mergedMemory(relative, new Uint8Array(ancestor), remote, mine);
    return merged !== null && merged.byteLength <= MEMORY_SYNC_MAX_BYTES ? merged : null;
  }

  private async saveAncestor(bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength > MEMORY_SYNC_MAX_BYTES) return;
    const file = this.ancestorFile(sha256Hex(bytes));
    try {
      if (await fs.stat(file).then(() => true, () => false)) return;
      await fs.mkdir(path.dirname(file), { recursive: true });
      await writeDurably(file, bytes, true);
    } catch (error) {
      this.log("memory_sync.ancestor_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async keepAncestors(
    files: Readonly<Record<string, SyncedPair>>,
    local: ReadonlyMap<string, string>,
  ): Promise<void> {
    const kept = new Set(await fs.readdir(path.join(this.stateDir, ANCESTORS_DIR)).catch(() => []));
    for (const [file, pair] of Object.entries(files)) {
      if (kept.has(pair.local) || local.get(file) !== pair.local) continue;
      const bytes = await this.local.read(file).catch(() => null);
      if (bytes !== null && sha256Hex(bytes) === pair.local) await this.saveAncestor(bytes);
    }
  }

  private async pruneAncestors(state: SyncState): Promise<void> {
    const dir = path.join(this.stateDir, ANCESTORS_DIR);
    const wanted = new Set([
      ...Object.values(state.files).map((pair) => pair.local),
      ...Object.values(state.sent).flatMap((sent) => [sent.mine, sent.wrote].filter((sha): sha is string => sha !== null)),
    ]);
    for (const name of await fs.readdir(dir).catch(() => [])) {
      if (!wanted.has(name)) await fs.rm(path.join(dir, name), { force: true }).catch(() => undefined);
    }
  }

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

  /**
   * Stops one merge run. A call is cancelled and waited out, so it writes nothing afterwards; one not running here
   * is already over. A merge agent from an older build is stopped as an agent.
   */
  private async stopRunner(id: string): Promise<boolean> {
    if (!isMergeCall(id)) return await this.options.stopAgent(id).catch(() => false);
    const call = this.calls.get(id);
    if (!call) return true;
    call.abort.abort();
    await call.done;
    return true;
  }

  /**
   * Clears the merge calls that are over without a result: failed, stopped, refused, or cut off when Stella
   * quit mid-call. Their files go, so a new call starts on this pass instead of the merge waiting out
   * MERGE_SHOWN_MS for a run that will never finish. Only an answer the model got wrong counts as an attempt.
   * False when a run's files couldn't be read or cleared: the merge then waits for a later pass.
   */
  private async reapCalls(merge: PendingMerge): Promise<boolean> {
    let reaped = false;
    let readable = true;
    for (const runner of [...merge.runners]) {
      if (!isMergeCall(runner) || this.calls.has(runner)) continue;
      const files = this.mergeFiles(merge, runner);
      if (files !== null) {
        const input = await probe(() => fs.lstat(files.input));
        const output = await probe(() => fs.lstat(files.output));
        if (input.kind === "unknown" || output.kind === "unknown") {
          readable = false;
          continue;
        }
        if (input.kind === "absent" && output.kind === "present") continue;
        try {
          await fs.rm(files.input, { force: true });
          await fs.rm(files.output, { force: true });
          await fs.rm(files.base, { force: true });
        } catch {
          readable = false;
          continue;
        }
      }
      const outcome = this.callOutcomes.get(runner);
      this.callOutcomes.delete(runner);
      merge.runners = merge.runners.filter((id) => id !== runner);
      const { [runner]: _over, ...generations } = merge.generations ?? {};
      merge.generations = generations;
      if (outcome !== "invalid") merge.attempts = Math.max(0, (merge.attempts ?? 1) - 1);
      reaped = true;
    }
    // Past MERGE_ATTEMPTS wrong answers the merge stays as it is, as a merge agent's unfinished runs did.
    if (reaped && (merge.attempts ?? 0) < MERGE_ATTEMPTS && !merge.runners.some((id) => this.calls.has(id))) {
      merge.dispatchedAt = null;
    }
    return readable;
  }

  private async askModel(
    requestId: string,
    prompt: { systemPrompt: string; userText: string },
    signal: AbortSignal,
  ): Promise<string> {
    signal.throwIfAborted();
    let onAbort = () => {};
    const stopped = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error("The merge was stopped."));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const answer = this.options.completeMerge({
      requestId,
      ...prompt,
      maxOutputTokens: MERGE_CALL_MAX_OUTPUT_TOKENS,
      signal,
    });
    answer.catch(() => undefined);
    try {
      return await Promise.race([answer, stopped]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Runs one merge as a model call in this process and writes its result where a merge agent would have: the
   * merged file in full first, then its own input deleted as the receipt. A stopped call writes neither.
   */
  private startMergeCall(run: {
    runner: string;
    path: string;
    input: string;
    output: string;
    base: string;
    evidence: readonly string[];
  }): void {
    const abort = new AbortController();
    const signal = abort.signal;
    const done = (async () => {
      let outcome: "merged" | "skipped" | "stopped" | "invalid" | "error" = "skipped";
      try {
        const mine = await fs.readFile(run.input, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error?.code === "ENOENT") return null;
          throw error;
        });
        // Its input is gone: erased, or retired, before the call began. Nothing of it comes back.
        if (mine === null) return;
        const account = await fs.readFile(run.base, "utf8");
        const earlier: string[] = [];
        for (const file of run.evidence) {
          const text = await fs.readFile(file, "utf8").catch(() => null);
          if (text !== null) earlier.push(text);
        }
        const limit = memoryFileMaxChars(run.path);
        const endsWithNewline = mine.endsWith("\n") || account.endsWith("\n");
        let merged: string | null = null;
        let tooLong: { text: string; chars: number } | undefined;
        for (let round = 0; round < 2 && merged === null; round += 1) {
          const answer = await this.askModel(
            `${run.runner}:${round}`,
            memoryMergePrompt({ path: run.path, account, mine, earlier, ...(tooLong ? { tooLong } : {}) }),
            signal,
          );
          const text = readMergedFile(answer, endsWithNewline);
          if (text === null) break;
          if (text.length > limit || encoder.encode(text).byteLength > MEMORY_SYNC_MAX_BYTES) {
            tooLong = { text, chars: text.length };
            continue;
          }
          merged = text;
        }
        if (merged === null) {
          outcome = "invalid";
          return;
        }
        if (signal.aborted) {
          outcome = "stopped";
          return;
        }
        await fs.mkdir(path.dirname(run.output), { recursive: true });
        await writeDurably(run.output, merged, true);
        if (signal.aborted) {
          outcome = "stopped";
          return;
        }
        await fs.rm(run.input);
        outcome = "merged";
      } catch (error) {
        outcome = signal.aborted ? "stopped" : "error";
        if (outcome === "error") {
          this.log("memory_sync.merge_call_failed", {
            path: run.path,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        if (outcome === "invalid" || outcome === "error") this.callOutcomes.set(run.runner, outcome);
        // A failed call, or an answer that held no usable file, waits before the next try, longer each time.
        this.calls.delete(run.runner);
        if (outcome !== "error") this.log("memory_sync.merge_call_ended", { path: run.path, outcome });
        if (outcome === "error" || outcome === "invalid") {
          this.callErrors += 1;
          const wait = Math.min(ERROR_RETRY_MIN_MS * 2 ** (this.callErrors - 1), ERROR_RETRY_MAX_MS);
          this.callsPausedUntil = steadyNow() + wait;
          this.request("full", wait);
        } else {
          if (outcome === "merged") this.callErrors = 0;
          if (outcome !== "stopped") this.request("full", 0);
        }
      }
    })();
    this.calls.set(run.runner, { abort, done });
  }

  /** Stops each runner; true only when every one is confirmed stopped. The rest stay owed a stop. */
  private async stopRunners(runners: readonly string[], debt: RunnerDebt[], now: number): Promise<boolean> {
    let all = true;
    for (const id of runners) {
      const stopped = await this.stopRunner(id);
      const owed = debt.findIndex((entry) => entry.id === id);
      if (stopped && owed !== -1) debt.splice(owed, 1);
      if (!stopped && owed === -1) debt.push({ id, at: now });
      if (!stopped) all = false;
    }
    return all;
  }

  private async handOffMerges(
    state: SyncState,
    fence: { owner: string; epoch: string; importing: boolean },
  ): Promise<SyncState> {
    const now = Date.now();
    const debt = [...state.runnerDebt];
    // A call whose receipt was read has ended; only an older build's agent is owed a stop.
    const owe = (runners: readonly string[]) => {
      for (const id of runners) {
        if (isMergeCall(id)) continue;
        const owed = debt.find((entry) => entry.id === id);
        if (owed) owed.finished = true;
        else debt.push({ id, at: now, finished: true });
      }
    };
    const live: PendingMerge[] = [];
    const blocked = new Set<PendingMerge>();
    for (const candidate of [...state.merges, ...(await this.unlistedCopies(state.merges, fence.owner))]) {
      let merge = candidate;
      if (merge.owner !== fence.owner) {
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
      if (merge.archiving) {
        if (!(await this.archiveStamp(merge))) {
          live.push(merge);
          blocked.add(merge);
        }
        continue;
      }
      if (merge.runners.some(isMergeCall) && !(await this.reapCalls(merge))) {
        live.push(merge);
        blocked.add(merge);
        continue;
      }
      const attempts = merge.attempts ?? (merge.dispatchedAt === null ? 0 : 1);
      merge.attempts = attempts;
      // A new run starts only after every earlier run is confirmed stopped, and the receipt is read after the
      // stop, so a run that finished meanwhile is used instead of competing with a new one.
      const overdue =
        merge.dispatchedAt !== null &&
        savedAgeMs(merge.dispatchedAt, now) > MERGE_SHOWN_MS &&
        attempts < MERGE_ATTEMPTS;
      const stopped =
        overdue || (merge.dispatchedAt === null && merge.runners.length > 0)
          ? await this.stopRunners(merge.runners, debt, now)
          : true;
      const receipt = await this.receipt(merge);
      if (receipt.kind === "held") {
        this.log("memory_sync.merge_held", { path: merge.path, reason: receipt.reason });
        live.push(merge);
        blocked.add(merge);
        continue;
      }
      if (receipt.kind === "live") {
        if (overdue && stopped) {
          this.log("memory_sync.merge_unfinished", { path: merge.path, attempts });
          merge.dispatchedAt = null;
        }
        if (!stopped) blocked.add(merge);
        live.push(merge);
        continue;
      }
      if (receipt.kind === "done") {
        // A result is put in place at most once. Its bytes are recorded in the merge's folder first; finding that
        // record means Stella stopped mid-install, and the result is in place only if the file holds exactly those
        // bytes. Anything else (never installed, or installed and edited since, even back to how it was) can't be
        // told apart, so the result goes back for merging instead of being put in place a second time.
        const stamp = this.stampOf(merge.copy);
        const marker = stamp === null ? null : path.join(stamp, INSTALL_FILE);
        const record = marker === null ? ({ kind: "absent" } as const) : await probe(() => fs.readFile(marker, "utf8"));
        if (record.kind === "unknown") {
          this.log("memory_sync.merge_held", { path: merge.path, reason: "install record unreadable" });
          live.push(merge);
          blocked.add(merge);
          continue;
        }
        owe(merge.runners);
        const origin = { owner: fence.owner, epoch: fence.epoch };
        const requeue = async (bytes: Uint8Array) => {
          const copy = await this.saveConflictCopy(merge.path, bytes, origin);
          live.push({ path: merge.path, copy, ...origin, dispatchedAt: null, attempts: 0, runners: [] });
        };
        if (record.kind === "present") {
          const target = (() => {
            try {
              const value = JSON.parse(record.value) as { target?: unknown };
              return typeof value.target === "string" ? value.target : null;
            } catch {
              return null;
            }
          })();
          const installedNow = await this.local.read(merge.path);
          if (target === null || installedNow === null || sha256Hex(installedNow) !== target) {
            for (const output of receipt.outputs) await requeue(output.bytes);
            this.log("memory_sync.merge_install_uncertain", { path: merge.path });
          } else {
            this.log("memory_sync.merged", { path: merge.path, recovered: true });
          }
        } else {
          for (const output of receipt.outputs) {
            const mark = async (target: Uint8Array) => {
              if (marker !== null) {
                await writeDurably(marker, `${JSON.stringify({ target: sha256Hex(target) })}\n`, true);
              }
            };
            if (await this.installMerged(merge.path, output, mark)) {
              this.log("memory_sync.merged", { path: merge.path });
              this.request("local", 0);
              continue;
            }
            await requeue(output.bytes);
            this.log("memory_sync.merge_rebased", { path: merge.path });
          }
        }
      } else {
        owe(merge.runners);
        this.log("memory_sync.merge_retired", { path: merge.path, reason: "copy_gone" });
      }
      if (!(await this.archiveStamp(merge))) {
        const archiving: PendingMerge = { ...merge, archiving: true };
        live.push(archiving);
        blocked.add(archiving);
      }
    }

    const due = debt.filter((entry) => savedAgeMs(entry.at, now) > RUNNER_SETTLE_MS).map((entry) => entry.id);
    if (due.length > 0) {
      const stillOwed = debt.filter((entry) => !due.includes(entry.id));
      const finished = new Set(debt.filter((entry) => entry.finished).map((entry) => entry.id));
      const retried: RunnerDebt[] = [];
      await this.stopRunners(due, retried, now);
      for (const entry of retried) if (finished.has(entry.id)) entry.finished = true;
      debt.splice(0, debt.length, ...stillOwed, ...retried);
    }

    const referenced = new Set(live.flatMap((merge) => this.stampOf(merge.copy) ?? []));
    for (const { stamp, copies } of await this.stamps()) {
      if (copies.length === 0 && !referenced.has(stamp)) {
        await fs.rm(stamp, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    await this.pruneResolved(now);

    let next: SyncState = { ...state, merges: live, runnerDebt: debt };
    const waiting = live.filter((merge) => merge.dispatchedAt === null && !blocked.has(merge));
    if (waiting.length === 0 || steadyNow() < this.callsPausedUntil) return next;
    const started: Array<Parameters<MemorySyncService["startMergeCall"]>[0]> = [];
    for (const merge of waiting) {
      const runner = `${MERGE_CALL_PREFIX}${randomUUID()}`;
      const files = this.mergeFiles(merge, runner);
      const current = await this.local.read(merge.path).catch(() => null);
      if (files === null || current === null) {
        this.log("memory_sync.merge_target_missing", { path: merge.path });
        continue;
      }
      try {
        const copy = await fs.readFile(merge.copy);
        await fs.mkdir(path.dirname(files.base), { recursive: true });
        await writeDurably(files.base, current);
        await fs.mkdir(path.dirname(files.input), { recursive: true });
        await writeDurably(files.input, copy);
      } catch (error) {
        this.log("memory_sync.merge_base_failed", {
          path: merge.path,
          message: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      merge.generations = { ...merge.generations, [runner]: { base: sha256Hex(current) } };
      merge.runners = [...merge.runners, runner];
      merge.dispatchedAt = now;
      merge.attempts = (merge.attempts ?? 0) + 1;
      started.push({
        runner,
        path: merge.path,
        input: files.input,
        output: files.output,
        base: files.base,
        evidence: merge.evidence ?? [],
      });
    }
    if (started.length === 0) return next;
    next = { ...next, merges: live };
    // Recorded before any call starts: a call cut off by a restart is then found and run again.
    await this.saveState(next);
    for (const run of started) this.startMergeCall(run);
    this.log("memory_sync.merge_started", { files: started.length });
    return next;
  }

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
    if (next.heldReason !== "other_account") delete next.otherServer;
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
