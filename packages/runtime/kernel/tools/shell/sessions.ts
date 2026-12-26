import { steadyNow } from "@stella/contracts/server-clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { signalOwnChild } from "@stella/node-shared/shared/process-identity.js";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type {
  ShellRecord,
  ToolContext,
  ToolProcessIdentity,
} from "../types.js";
import {
  HeadTailOutputBuffer,
  RAW_SHELL_OUTPUT_MAX_BYTES,
} from "../head-tail-output-buffer.js";
import { runToolEffect } from "../effect-runtime.js";
import { acquireAbortLatch } from "../../agent-core/abort-bridge.js";
import { watchChildStdio } from "../../shared/child-stdio.js";
import { shellOwners } from "../../shared/shell-owners.js";
import { sanitizeToolVisibleText } from "../safety.js";
import { ShellChannelCapture, type ShellChannel } from "./channel-capture.js";
import {
  applyLoginShellSnapshot,
  type LoginShellSnapshot,
} from "./login-snapshot.js";
import {
  buildShellEnv,
  describeShellSpawnFailure,
  maybeSweepDeferredDeletes,
  resolveStateShellLaunch,
  type ShellLaunchOptions,
} from "./launch.js";
import {
  PTY_OUTPUT_MAX_SETTLE_MS,
  PTY_OUTPUT_SETTLE_MS,
  spawnPtyShellProcess,
  spawnShellProcess,
  terminatePtyShellProcess,
  terminateShellProcess,
  type SpawnedPtyShell,
  type SpawnedShell,
} from "./process.js";
import {
  ensureNodeShim,
  heavyShimDirOf,
  ensureWindowsCliShims,
  type ShellStateOptions,
} from "./shims.js";

export type ShellState = {
  shells: Map<string, ManagedShellRecord>;
  keepers?: import("./keeper.js").ShellKeepers;
  foregroundShells: Set<SpawnedShell>;
  workerGeneration: string;
  prunedSessions: Map<string, PrunedShellSession>;
  secretStateRoot: string;
  stellaBrowserBinPath?: string;
  stellaOfficeBinPath?: string;
  stellaComputerCliPath?: string;
  stellaMediaCliPath?: string;
  stellaXApiCliPath?: string;
  nodeShimDir?: string;
  /** Where the heavy-build lease shims are (heavy-lease.ts), first on PATH for task-shell commands. */
  heavyShimDir?: string;
  windowsCliShimDir?: string;
  getStellaSiteAuth?: () => { baseUrl: string; authToken: string } | null;
  getCloudBackendAuth?: () => { baseUrl: string; authToken: string } | null;
  cliBridgeSocketPath?: string;
  shellsEndWithTurn: boolean;
  lastDeferredDeleteSweepAt: number;
  onTaskShellsChanged?: () => void;
};

export type ShellSessionOwner = {
  conversationId: string;
  agentId?: string;
  agentType?: string;
  runId?: string;
  rootRunId?: string;
};

export type ShellSessionAccess = {
  conversationId: string;
  agentId?: string;
};

export type ShellExitSnapshot = {
  sessionId: string;
  command: string;
  cwd: string;
  exitCode: number | null;
  startedAt: number;
  completedAt: number;
  output: string;
  stoppedWithTask?: boolean;
  owner?: ShellSessionOwner;
  account?: string | null;
};

export type ManagedShellRecord = ShellRecord & {
  outputBuffer: HeadTailOutputBuffer;
  unreadOutputBuffer: HeadTailOutputBuffer;
  outputVersion: number;
  waiters: Set<() => void>;
  exitWatchers: Set<() => void>;
  child?: SpawnedShell;
  keeper?: import("./keeper.js").KeptShell;
  capturedOutput?: string;
  completedUnread?: DrainedOutput;
  completedChannels?: import("../types.js").ShellChannels;
  pty?: SpawnedPtyShell;
  stdinOpen: boolean;
  owner?: ShellSessionOwner;
  /** The account signed in when it was started, null for nobody. */
  account?: string | null;
  exitLatch: Deferred.Deferred<void>;
  outputCursorBytes: number;
  unreadCursorStart: number;
  chunkSequence: number;
  interactionSequence: number;
  activeInteractionSequence: number | null;
  activeInteractionReceipt?: ShellInteractionReceipt;
  pendingInteractions: number;
  interactionTail: Promise<void>;
  acceptedWriteIds: Map<string, { fingerprint: string; acceptedAt: number }>;
  untold?: boolean;
  claimed?: boolean;
  stoppedWithTask?: boolean;
  /** stdout and stderr kept apart for the call that started it (pipe launches that asked for them). */
  channels?: ShellChannelCapture;
};

/** How a trusted caller (a `code` cell's `sh`) shapes one launch; never from tool arguments. */
export type ShellStartInternals = {
  /** Keep stdout and stderr apart in `record.channels` (pipe launches only). */
  channels?: boolean;
  /** Only the desktop worker forwards a fully resolved launch to its shell owner. */
  launch?: import("./launch.js").ResolvedShellLaunch;
  id?: string;
  keeper?: import("./keeper.js").KeeperConnection;
  /** The environment buildShellEnv already produced for this launch. */
  env?: NodeJS.ProcessEnv;
  /** Start from this proven login-shell replay with a plain `-c` instead of sourcing the profile. */
  loginSnapshot?: LoginShellSnapshot;
};

type PrunedShellSession = {
  id: string;
  command: string;
  cwd: string;
  exitCode: number | null;
  completedAt: number;
  prunedAt: number;
  owner?: ShellSessionOwner;
};

export const MAX_RETAINED_COMPLETED_SHELLS = 64;
export const UNTOLD_EXIT_KEPT_MS = 2 * 60 * 60_000;
const MAX_PRUNED_SESSION_RECEIPTS = 16;
export const COMPLETED_SHELL_TTL_MS = 30 * 60_000;
export const PRUNED_SHELL_RECEIPT_TTL_MS = 10 * 60_000;
const MAX_ACCEPTED_WRITE_IDS = 256;
const ACCEPTED_WRITE_ID_TTL_MS = 10 * 60_000;

const retainPrunedSessionReceipt = (
  state: ShellState,
  record: ManagedShellRecord,
  prunedAt: number,
): void => {
  state.prunedSessions.set(record.id, {
    id: record.id,
    command: record.command,
    cwd: record.cwd,
    exitCode: record.exitCode,
    completedAt: record.completedAt ?? Date.now(),
    prunedAt,
    ...(record.owner ? { owner: record.owner } : {}),
  });
  while (state.prunedSessions.size > MAX_PRUNED_SESSION_RECEIPTS) {
    const oldestId = state.prunedSessions.keys().next().value as
      | string
      | undefined;
    if (!oldestId) break;
    state.prunedSessions.delete(oldestId);
  }
};

export const pruneCompletedShellSessions = (
  state: ShellState,
  now = Date.now(),
): void => {
  if (state.prunedSessions.size > 0) {
    for (const [id, receipt] of state.prunedSessions) {
      if (now - receipt.prunedAt >= PRUNED_SHELL_RECEIPT_TTL_MS) {
        state.prunedSessions.delete(id);
      }
    }
  }

  let completedCount = 0;
  let hasExpired = false;
  for (const record of state.shells.values()) {
    if (record.running) continue;
    completedCount += 1;
    if (now - (record.completedAt ?? record.startedAt) >= COMPLETED_SHELL_TTL_MS) {
      hasExpired = true;
    }
  }
  if (!hasExpired && completedCount <= MAX_RETAINED_COMPLETED_SHELLS) return;

  const completed: ManagedShellRecord[] = [];
  for (const record of state.shells.values()) {
    if (!record.running) completed.push(record);
  }
  completed.sort(
    (left, right) =>
      (left.completedAt ?? left.startedAt) -
      (right.completedAt ?? right.startedAt),
  );
  let retainedCompleted = completed.length;

  for (const record of completed) {
    const completedAt = record.completedAt ?? record.startedAt;
    const expired = now - completedAt >= COMPLETED_SHELL_TTL_MS;
    if (!expired && retainedCompleted <= MAX_RETAINED_COMPLETED_SHELLS) break;
    if (record.pendingInteractions > 0) continue;
    if ((record.untold || record.claimed) && now - completedAt < UNTOLD_EXIT_KEPT_MS) continue;

    retainPrunedSessionReceipt(state, record, now);
    record.keeper?.release();
    state.shells.delete(record.id);
    retainedCompleted -= 1;
  }
};

export const cleanupShellSessions = (
  state: ShellState,
  now = Date.now(),
): void => pruneCompletedShellSessions(state, now);

export function createShellState(
  secretStateRoot: string,
  options?: ShellStateOptions,
): ShellState {
  if (!secretStateRoot.trim()) {
    throw new Error("createShellState requires a secretStateRoot.");
  }

  const shimsEnabled = options?.enableShellShims !== false;
  let nodeShimResolved = false;
  let cachedNodeShimDir: string | undefined;
  let windowsCliShimResolved = false;
  let cachedWindowsCliShimDir: string | undefined;

  return {
    shells: new Map(),
    foregroundShells: new Set(),
    workerGeneration: crypto.randomUUID().slice(0, 8),
    prunedSessions: new Map(),
    secretStateRoot,
    stellaBrowserBinPath: options?.stellaBrowserBinPath,
    stellaOfficeBinPath: options?.stellaOfficeBinPath,
    stellaComputerCliPath: options?.stellaComputerCliPath,
    stellaMediaCliPath: options?.stellaMediaCliPath,
    stellaXApiCliPath: options?.stellaXApiCliPath,
    get nodeShimDir(): string | undefined {
      if (!shimsEnabled) return undefined;
      if (!nodeShimResolved) {
        nodeShimResolved = true;
        cachedNodeShimDir = ensureNodeShim(secretStateRoot, options);
      }
      return cachedNodeShimDir;
    },
    get heavyShimDir(): string | undefined {
      return heavyShimDirOf(this.nodeShimDir);
    },
    getStellaSiteAuth: options?.getStellaSiteAuth,
    getCloudBackendAuth: options?.getCloudBackendAuth,
    get windowsCliShimDir(): string | undefined {
      if (!shimsEnabled || process.platform !== "win32") return undefined;
      if (!windowsCliShimResolved) {
        windowsCliShimResolved = true;
        cachedWindowsCliShimDir = ensureWindowsCliShims(secretStateRoot, options);
      }
      return cachedWindowsCliShimDir;
    },
    cliBridgeSocketPath: options?.cliBridgeSocketPath,
    shellsEndWithTurn: options?.shellsEndWithTurn === true,
    lastDeferredDeleteSweepAt: 0,
  };
}

export type ShellOutputDelta = {
  text: string;
  cursorStart: number;
  cursorEnd: number;
  sanitized?: boolean;
};

export type DrainedOutput = {
  text: string;
  originalLength: number;
  rawOmittedBytes: number;
  presentationOmittedBytes: number;
  cursorStart: number;
  cursorEnd: number;
  receiptKind: "stream_delta" | "terminal" | "interaction_result";
};

export const drainUnreadOutput = (
  record: ManagedShellRecord,
): DrainedOutput => {
  if (record.completedUnread) {
    const result = record.completedUnread;
    delete record.completedUnread;
    record.unreadCursorStart = result.cursorEnd;
    return result;
  }
  const unread = record.unreadOutputBuffer.drain();
  const cursorStart = record.unreadCursorStart;
  const cursorEnd = record.outputCursorBytes;
  record.unreadCursorStart = cursorEnd;
  return {
    text: unread.text,
    originalLength: unread.totalBytes,
    rawOmittedBytes: unread.omittedBytes,
    presentationOmittedBytes: 0,
    cursorStart,
    cursorEnd,
    receiptKind: "interaction_result",
  };
};

const appendShellOutput = (
  record: ManagedShellRecord,
  text: string,
  sanitized?: boolean,
): ShellOutputDelta | undefined => {
  if (!text) return undefined;
  const cursorStart = record.outputCursorBytes;
  const chunk = Buffer.from(text, "utf8");
  const cursorEnd = cursorStart + chunk.length;
  record.outputBuffer.push(chunk);
  record.unreadOutputBuffer.push(chunk);
  record.outputCursorBytes = cursorEnd;
  return sanitized ? { text, cursorStart, cursorEnd, sanitized: true } : { text, cursorStart, cursorEnd };
};

export const notifyShellActivity = (record: ManagedShellRecord) => {
  record.outputVersion += 1;
  if (record.waiters.size === 0) return;
  const waiters = [...record.waiters];
  record.waiters.clear();
  for (const waiter of waiters) {
    waiter();
  }
};

const notifyShellExit = (record: ManagedShellRecord) => {
  if (record.exitWatchers.size === 0) return;
  const watchers = [...record.exitWatchers];
  record.exitWatchers.clear();
  for (const watcher of watchers) {
    try {
      watcher();
    } catch {
    }
  }
};

export const readShellExitSnapshot = (
  state: ShellState,
  sessionId: string,
): ShellExitSnapshot | null => {
  cleanupShellSessions(state);
  const record = state.shells.get(sessionId);
  if (!record || record.running) return null;
  return {
    sessionId: record.id,
    command: record.command,
    cwd: record.cwd,
    exitCode: record.exitCode,
    startedAt: record.startedAt,
    completedAt: record.completedAt ?? Date.now(),
    output: sanitizeToolVisibleText(record.output),
    ...(record.stoppedWithTask ? { stoppedWithTask: true } : {}),
    ...(record.owner ? { owner: record.owner } : {}),
    ...(record.account !== undefined ? { account: record.account } : {}),
  };
};

export const watchShellExit = (
  state: ShellState,
  sessionId: string,
  listener: () => void,
): (() => void) => {
  const record = state.shells.get(sessionId);
  if (!record) return () => {};
  if (!record.running) {
    let disposed = false;
    queueMicrotask(() => {
      if (!disposed) listener();
    });
    return () => {
      disposed = true;
    };
  }
  record.exitWatchers.add(listener);
  return () => {
    record.exitWatchers.delete(listener);
  };
};

export type UntoldTaskShell = {
  sessionId: string;
  command: string;
  startedAt: number;
  ended: boolean;
  stoppedWithTask?: boolean;
};

export const listUntoldTaskShells = (
  state: ShellState,
  agentId: string,
): UntoldTaskShell[] =>
  [...state.shells.values()]
    .filter((shell) => shell.untold && shell.owner?.agentId === agentId)
    .map((shell) => ({
      sessionId: shell.id,
      command: shell.command,
      startedAt: shell.startedAt,
      ended: !shell.running && shell.pendingInteractions === 0,
      ...(shell.stoppedWithTask ? { stoppedWithTask: true } : {}),
    }));

export const listUntoldTaskExits = (state: ShellState): ShellExitSnapshot[] =>
  [...state.shells.values()]
    .filter((shell) => (shell.untold || shell.claimed) && !shell.running && shell.pendingInteractions === 0 && shell.owner?.agentId)
    .map((shell) => readShellExitSnapshot(state, shell.id))
    .filter((exit): exit is ShellExitSnapshot => exit !== null);

export const claimShellExit = (
  state: ShellState,
  sessionId: string,
): ShellExitSnapshot | null => {
  const record = state.shells.get(sessionId);
  if (!record?.untold || record.pendingInteractions > 0) return null;
  const snapshot = readShellExitSnapshot(state, sessionId);
  if (snapshot) {
    record.untold = false;
    record.claimed = true;
  }
  return snapshot;
};

export const releaseShellExit = (
  state: ShellState,
  sessionId: string,
): void => {
  const record = state.shells.get(sessionId);
  if (!record) return;
  record.untold = true;
  record.claimed = false;
};

export const ackShellExit = (state: ShellState, sessionId: string): void => {
  const record = state.shells.get(sessionId);
  if (record) {
    record.claimed = false;
    record.keeper?.release();
  }
};

export type RunningShellSnapshot = {
  sessionId: string;
  command: string;
  cwd: string;
  startedAt: number;
  pid?: number;
  printed: number;
  tail: string;
};

const SHELL_TAIL_LINES = 15;
const SHELL_TAIL_CHARS = 1_500;

export const readRunningShell = (
  state: ShellState,
  sessionId: string,
): RunningShellSnapshot | null => {
  const record = state.shells.get(sessionId);
  if (!record?.running) return null;
  const pid = shellPid(record);
  const lines = sanitizeToolVisibleText(record.output).trimEnd().split("\n");
  const tail = lines.slice(-SHELL_TAIL_LINES).join("\n");
  return {
    sessionId: record.id,
    command: record.command,
    cwd: record.cwd,
    startedAt: record.startedAt,
    ...(pid ? { pid } : {}),
    printed: record.outputCursorBytes,
    tail: tail.length > SHELL_TAIL_CHARS ? tail.slice(-SHELL_TAIL_CHARS) : tail,
  };
};

export type RunningTaskShell = {
  sessionId: string;
  command: string;
  cwd: string;
  startedAt: number;
  conversationId: string;
  agentId: string;
  /** The launch has returned a running session, so its exit now needs a separate notification. */
  background: boolean;
  pid?: number;
  account?: string | null;
};

export const shellPid = (shell: ManagedShellRecord) => shell.keeper?.pid ?? shell.child?.pid ?? shell.pty?.process.pid;

export const listRunningTaskShells = (state: ShellState): RunningTaskShell[] => {
  const running: RunningTaskShell[] = [];
  for (const shell of state.shells.values()) {
    if (!shell.running || !shell.owner?.agentId) continue;
    running.push({
      sessionId: shell.id,
      command: shell.command,
      cwd: shell.cwd,
      startedAt: shell.startedAt,
      conversationId: shell.owner.conversationId,
      agentId: shell.owner.agentId,
      background: shell.untold === true,
      ...(shellPid(shell) ? { pid: shellPid(shell) } : {}),
      ...(shell.account !== undefined ? { account: shell.account } : {}),
    });
  }
  return running;
};

export const noteTaskShellsChanged = (state: ShellState): void => {
  try {
    state.onTaskShellsChanged?.();
  } catch (error) {
    console.warn("[shell] recording task commands failed", error);
  }
};

export const setShellOwner = (
  record: Pick<ShellRecord, "id">,
  context?: ToolContext,
): void => {
  if (!context?.conversationId) return;
  (record as ManagedShellRecord).owner = {
    conversationId: context.conversationId,
    ...(context.agentId ? { agentId: context.agentId } : {}),
    ...(context.agentType ? { agentType: context.agentType } : {}),
    ...(context.runId ? { runId: context.runId } : {}),
    ...(context.rootRunId ? { rootRunId: context.rootRunId } : {}),
  };
};

const shellOwnerMatchesAccess = (
  owner: ShellSessionOwner | undefined,
  access: ShellSessionAccess | null,
): boolean => {
  if (!owner) return access === null;
  return (
    access !== null &&
    owner.conversationId === access.conversationId &&
    owner.agentId === access.agentId
  );
};

export const shellOwnerMatchesContext = (
  owner: ShellSessionOwner | undefined,
  context?: ToolContext,
): boolean =>
  shellOwnerMatchesAccess(
    owner,
    context?.conversationId
      ? {
          conversationId: context.conversationId,
          ...(context.agentId ? { agentId: context.agentId } : {}),
        }
      : null,
  );

export const waitForShellActivityEffect = (
  record: ManagedShellRecord,
  observedVersion: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Effect.Effect<void, unknown> =>
  Effect.scoped(
    Effect.gen(function* () {
      if (signal?.aborted) {
        yield* Effect.fail(signal.reason ?? new Error("Aborted"));
      }
      if (!record.running || record.outputVersion !== observedVersion) {
        return;
      }
      const activity = yield* Deferred.make<void>();
      const finish = () => {
        Deferred.doneUnsafe(activity, Effect.void);
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => record.waiters.add(finish)),
        () => Effect.sync(() => record.waiters.delete(finish)),
      );
      if (!record.running || record.outputVersion !== observedVersion) {
        Deferred.doneUnsafe(activity, Effect.void);
      }
      const waitActivity = Effect.raceFirst(
        Deferred.await(activity),
        Effect.sleep(timeoutMs),
      );
      if (!signal) {
        yield* waitActivity;
        return;
      }
      const abortLatch = yield* acquireAbortLatch(signal);
      yield* Effect.raceFirst(
        waitActivity,
        Deferred.await(abortLatch).pipe(
          Effect.flatMap((reason) =>
            Effect.fail(reason ?? new Error("Aborted")),
          ),
        ),
      );
    }),
  );

const waitForShellExitUntilEffect = (
  record: ManagedShellRecord,
  deadlineAt: number,
  signal?: AbortSignal,
): Effect.Effect<void, unknown> =>
  Effect.scoped(
    Effect.gen(function* () {
      if (signal?.aborted) {
        yield* Effect.fail(signal.reason ?? new Error("Aborted"));
      }
      if (!record.running) return;
      const remaining = deadlineAt - performance.now();
      if (remaining <= 0) return;
      const exitWait = Deferred.await(record.exitLatch);
      const boundedWait = Number.isFinite(remaining)
        ? Effect.raceFirst(exitWait, Effect.sleep(remaining))
        : exitWait;
      if (!signal) {
        yield* boundedWait;
        return;
      }
      const abortLatch = yield* acquireAbortLatch(signal);
      yield* Effect.raceFirst(
        boundedWait,
        Deferred.await(abortLatch).pipe(
          Effect.flatMap((reason) =>
            Effect.fail(reason ?? new Error("Aborted")),
          ),
        ),
      );
    }),
  );

export const waitForShellUntilDeadlineEffect = (
  record: ManagedShellRecord,
  deadlineAt: number,
  signal?: AbortSignal,
): Effect.Effect<void, unknown> =>
  waitForShellExitUntilEffect(record, deadlineAt, signal);

export type ShellInteractionLease = {
  sequence: number;
  release: () => void;
};

const waitForInteractionTurnEffect = (
  previous: Promise<void>,
  signal?: AbortSignal,
): Effect.Effect<void, unknown> =>
  Effect.scoped(
    Effect.gen(function* () {
      if (signal?.aborted) {
        yield* Effect.fail(signal.reason ?? new Error("Aborted"));
      }
      const abortLatch = yield* acquireAbortLatch(signal);
      yield* Effect.raceFirst(
        Effect.promise(() => previous),
        Deferred.await(abortLatch).pipe(
          Effect.flatMap((reason) =>
            Effect.fail(reason ?? new Error("Aborted")),
          ),
        ),
      );
    }),
  );

export const acquireShellInteraction = async (
  state: ShellState,
  record: ManagedShellRecord,
  signal?: AbortSignal,
): Promise<ShellInteractionLease> => {
  const uncontended = record.pendingInteractions === 0;
  if (uncontended && signal?.aborted) {
    throw signal.reason ?? new Error("Aborted");
  }
  const previous = record.interactionTail;
  let releaseGate = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  record.pendingInteractions += 1;
  record.interactionTail = uncontended
    ? gate
    : previous.catch(() => undefined).then(() => gate);

  if (!uncontended) {
    try {
      await runToolEffect(waitForInteractionTurnEffect(previous, signal));
    } catch (error) {
      record.pendingInteractions -= 1;
      releaseGate();
      pruneCompletedShellSessions(state);
      throw error;
    }
  }

  const sequence = record.interactionSequence + 1;
  record.interactionSequence = sequence;
  record.activeInteractionSequence = sequence;
  let released = false;
  return {
    sequence,
    release: () => {
      if (released) return;
      released = true;
      if (record.activeInteractionSequence === sequence) {
        record.activeInteractionSequence = null;
      }
      record.pendingInteractions -= 1;
      releaseGate();
      pruneCompletedShellSessions(state);
    },
  };
};

export const settleCompletedShellEffect = (
  record: ManagedShellRecord,
  signal?: AbortSignal,
  hardDeadlineAt = Number.POSITIVE_INFINITY,
): Effect.Effect<void, unknown> =>
  Effect.suspend(() =>
    waitForShellExitUntilEffect(
      record,
      Math.min(performance.now() + 250, hardDeadlineAt),
      signal,
    ),
  );

export const finishShell = (state: ShellState, record: ManagedShellRecord, code: number | null, at = Date.now()) => {
  if (!record.running) return;
  record.running = false;
  record.exitCode = code;
  record.completedAt = at;
  record.stdinOpen = false;
  Deferred.doneUnsafe(record.exitLatch, Effect.void);
  notifyShellActivity(record);
  notifyShellExit(record);
  pruneCompletedShellSessions(state);
  if (record.owner?.agentId) noteTaskShellsChanged(state);
};

export const newShellRecord = (id: string, command: string, cwd: string): ManagedShellRecord => {
  const record: ManagedShellRecord = {
    id,
    command,
    cwd,
    get output() {
      return this.capturedOutput ?? this.outputBuffer.snapshot().text;
    },
    outputBuffer: new HeadTailOutputBuffer(RAW_SHELL_OUTPUT_MAX_BYTES),
    running: true,
    exitCode: null,
    startedAt: Date.now(),
    completedAt: null,
    account: shellOwners.account?.(),
    unreadOutputBuffer: new HeadTailOutputBuffer(RAW_SHELL_OUTPUT_MAX_BYTES),
    outputVersion: 0,
    waiters: new Set(),
    exitWatchers: new Set(),
    stdinOpen: false,
    exitLatch: Deferred.makeUnsafe<void>(),
    kill: () => {},
    outputCursorBytes: 0,
    unreadCursorStart: 0,
    chunkSequence: 0,
    interactionSequence: 0,
    activeInteractionSequence: null,
    pendingInteractions: 0,
    interactionTail: Promise.resolve(),
    acceptedWriteIds: new Map(),
  };

  return record;
};

export const startShell = (
  state: ShellState,
  command: string,
  cwd: string,
  envOverrides?: Record<string, string>,
  onClose?: () => void,
  onActivity?: (record: ManagedShellRecord, delta?: ShellOutputDelta) => void,
  launchOptions: ShellLaunchOptions = {},
  processIdentity?: ToolProcessIdentity,
  internals: ShellStartInternals = {},
) => {
  if (!internals.launch) maybeSweepDeferredDeletes(state);
  const id = internals.id ?? crypto.randomUUID();
  const loginSnapshot = launchOptions.tty ? undefined : internals.loginSnapshot;
  const launch = internals.launch ?? (loginSnapshot
    ? resolveStateShellLaunch(`${loginSnapshot.prefix}${command}`, state, {
        ...launchOptions,
        login: false,
      })
    : resolveStateShellLaunch(command, state, launchOptions));

  const failedRecord = (message: string, exitCode: number) => {
    const safeLaunchError = sanitizeToolVisibleText(message);
    const exitLatch = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(exitLatch, Effect.void);
    const record: ManagedShellRecord = {
      id,
      command,
      cwd,
      output: safeLaunchError,
      outputBuffer: new HeadTailOutputBuffer(RAW_SHELL_OUTPUT_MAX_BYTES),
      running: false,
      exitCode,
      startedAt: Date.now(),
      completedAt: Date.now(),
      unreadOutputBuffer: new HeadTailOutputBuffer(RAW_SHELL_OUTPUT_MAX_BYTES),
      outputVersion: 1,
      waiters: new Set(),
      exitWatchers: new Set(),
      stdinOpen: false,
      exitLatch,
      kill: () => {},
      outputCursorBytes: Buffer.byteLength(safeLaunchError, "utf8"),
      unreadCursorStart: 0,
      chunkSequence: 0,
      interactionSequence: 0,
      activeInteractionSequence: null,
      pendingInteractions: 0,
      interactionTail: Promise.resolve(),
      acceptedWriteIds: new Map(),
    };
    record.outputBuffer.pushText(safeLaunchError);
    record.unreadOutputBuffer.pushText(safeLaunchError);
    state.shells.set(id, record);
    pruneCompletedShellSessions(state);
    return record;
  };

  if ("error" in launch) {
    return failedRecord(launch.error, 127);
  }

  const record = newShellRecord(id, command, cwd);

  const append = (
    chunk: string,
    sanitizeImmediately: boolean,
    channel?: ShellChannel,
  ) => {
    if (!chunk) return;
    const text = sanitizeImmediately ? sanitizeToolVisibleText(chunk) : chunk;
    if (channel) record.channels?.push(channel, text);
    const delta = appendShellOutput(record, text, sanitizeImmediately);
    if (!delta) return;
    notifyShellActivity(record);
    onActivity?.(record, delta);
  };

  const finish = (exitCode: number | null) => {
    if (!record.running) return;
    finishShell(state, record, exitCode);
    onActivity?.(record);
    record.pty?.close();
    onClose?.();
  };

  const baseEnv =
    internals.env ??
    buildShellEnv(envOverrides, state, launchOptions.tty === true);
  const shellEnv = loginSnapshot
    ? applyLoginShellSnapshot(baseEnv, loginSnapshot)
    : baseEnv;
  if (internals.keeper) {
    state.shells.set(id, record);
    internals.keeper.launch(state, record, { id, command, cwd, launch, launchOptions, env: shellEnv, channels: internals.channels }, onActivity);
    return record;
  }
  if (launchOptions.tty) {
    let pendingExit: { exitCode: number | null; error?: Error } | undefined;
    let settleDeadlineAt = 0;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    // The terminal's own exit means its output has ended: Bun reports it once the PTY reads EOF, and the
    // adapter delivers it after the decoder's last chunk and every earlier data delivery (one FIFO
    // microtask queue). With it seen, a process exit has nothing left to wait for.
    let terminalOutputEnded = false;

    const finishPty = () => {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = undefined;
      if (!pendingExit) return;
      const { exitCode, error } = pendingExit;
      pendingExit = undefined;
      if (error) {
        append(
          describeShellSpawnFailure(
            error,
            launch,
            cwd,
            launchOptions,
            "bun:terminal",
          ),
          true,
        );
      }
      finish(error ? (exitCode ?? 1) : exitCode);
    };

    const schedulePtyFinish = () => {
      if (!pendingExit || !record.running) return;
      if (terminalOutputEnded) {
        finishPty();
        return;
      }
      if (settleTimer) clearTimeout(settleTimer);
      const remaining = Math.max(0, settleDeadlineAt - performance.now());
      settleTimer = setTimeout(
        finishPty,
        Math.min(PTY_OUTPUT_SETTLE_MS, remaining),
      );
      settleTimer.unref?.();
    };

    try {
      const pty = spawnPtyShellProcess(
        launch.shell,
        launch.args,
        cwd,
        shellEnv,
        launch.windowsVerbatimArguments ?? false,
        {
          onData: (chunk) => {
            append(chunk, false);
            if (pendingExit) schedulePtyFinish();
          },
          onExit: (exitCode, _signalCode, error) => {
            pendingExit = { exitCode, ...(error ? { error } : {}) };
            settleDeadlineAt = performance.now() + PTY_OUTPUT_MAX_SETTLE_MS;
            schedulePtyFinish();
          },
          onTerminalExit: (terminalExitCode) => {
            terminalOutputEnded = true;
            record.stdinOpen = false;
            notifyShellActivity(record);
            if (pendingExit) {
              finishPty();
            } else if (terminalExitCode !== 0 && record.running) {
              append("PTY stream closed unexpectedly.\n", true);
              if (record.pty) terminatePtyShellProcess(record.pty);
            }
          },
        },        processIdentity,
      );
      record.pty = pty;
      record.stdinOpen = true;
      record.kill = () => terminatePtyShellProcess(pty);
    } catch (error) {
      return failedRecord(
        describeShellSpawnFailure(
          error instanceof Error ? error : new Error(String(error)),
          launch,
          cwd,
          launchOptions,
          "bun:terminal",
        ),
        1,
      );
    }
  } else {
    let child: SpawnedShell;
    try {
      child = spawnShellProcess(
        launch.shell,
        launch.args,
        cwd,
        shellEnv,
        launch.windowsVerbatimArguments,
        processIdentity,
      );
    } catch (error) {
      return failedRecord(
        describeShellSpawnFailure(
          error instanceof Error ? error : new Error(String(error)),
          launch,
          cwd,
          launchOptions,
        ),
        1,
      );
    }
    record.child = child;
    record.stdinOpen = Boolean(child.stdin);
    record.kill = () => terminateShellProcess(child);
    if (internals.channels) record.channels = new ShellChannelCapture();

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    child.stdout?.on("data", (data: Buffer) =>
      append(stdoutDecoder.write(data), true, "stdout"),
    );
    child.stderr?.on("data", (data: Buffer) =>
      append(stderrDecoder.write(data), true, "stderr"),
    );
    child.stdout?.on("end", () => append(stdoutDecoder.end(), true, "stdout"));
    child.stderr?.on("end", () => append(stderrDecoder.end(), true, "stderr"));
    child.stdin?.on("close", () => {
      record.stdinOpen = false;
      notifyShellActivity(record);
    });
    watchChildStdio(child, `shell ${record.id}`, (stream) => {
      if (stream === "stdin") record.stdinOpen = false;
    });
    child.on("error", (error) => {
      append(
        describeShellSpawnFailure(error, launch, cwd, launchOptions),
        true,
        "stderr",
      );
      finish(record.exitCode ?? 1);
    });
    child.on("close", (code) => finish(code ?? null));
  }

  state.shells.set(id, record);
  return record;
};

export const waitForShellExit = (
  record: ManagedShellRecord,
  timeoutMs: number,
): Promise<void> =>
  runToolEffect(
    Effect.gen(function* () {
      if (!record.running) {
        return;
      }
      yield* Effect.raceFirst(
        Deferred.await(record.exitLatch),
        Effect.sleep(timeoutMs),
      );
    }),
  );

export const shutdownManagedShells = (state: ShellState): Promise<void> =>
  runToolEffect(
    Effect.gen(function* () {
      const pending: ManagedShellRecord[] = [];
      for (const record of state.shells.values()) {
        if (record.running) {
          pending.push(record);
        }
      }
      const terminations: Promise<void>[] = [];
      for (const record of pending) {
        const termination = record.kill();
        if (termination) terminations.push(termination);
      }
      for (const child of state.foregroundShells) {
        terminations.push(terminateShellProcess(child));
      }
      if (pending.length === 0 && terminations.length === 0) {
        return;
      }
      const joined = yield* Effect.raceFirst(
        Effect.forEach(pending, (record) => Deferred.await(record.exitLatch), {
          concurrency: "unbounded",
          discard: true,
        }).pipe(
          Effect.andThen(
            Effect.promise(() => Promise.allSettled(terminations)),
          ),
          Effect.as("joined" as const),
        ),
        Effect.sleep(3_000).pipe(Effect.as("timeout" as const)),
      );
      if (joined === "timeout") {
        console.warn(
          "[tool-host] shell teardown exceeded the shutdown bound; SIGKILL was already dispatched",
        );
      }
    }),
  );

export type ShellInteractionOperation =
  | "exec"
  | "write"
  | "poll"
  | "terminate"
  | "close_stdin"
  | "resize";

export type ShellInteractionReceipt = {
  operation: ShellInteractionOperation;
  write_id?: string;
  write_deduplicated?: boolean;
  terminal_size?: { cols: number; rows: number };
};

export const writeToShellStdin = async (
  record: ManagedShellRecord,
  chars: string,
): Promise<void> => {
  if (!chars) return;
  if (record.keeper) return record.keeper.input({ chars });
  if (record.pty) {
    if (!record.stdinOpen) {
      throw new Error(`stdin is not available for session ${record.id}.`);
    }
    await record.pty.write(chars);
    return;
  }
  const stdin = record.child?.stdin;
  if (!stdin || !record.stdinOpen || stdin.destroyed || !stdin.writable) {
    throw new Error(`stdin is not available for session ${record.id}.`);
  }
  await new Promise<void>((resolve, reject) => {
    stdin.write(chars, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
};

export const closeShellStdin = async (
  record: ManagedShellRecord,
): Promise<void> => {
  if (record.keeper) return record.keeper.input({ close: true });
  if (record.pty) {
    throw new Error(
      `close_stdin is not independently supported for PTY session ${record.id}; use terminate or send the program's EOF/control sequence.`,
    );
  }
  if (!record.running || !record.stdinOpen) return;
  const stdin = record.child?.stdin;
  if (!stdin || stdin.destroyed) {
    record.stdinOpen = false;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => stdin.removeListener("error", onError);
    stdin.once("error", onError);
    stdin.end(() => {
      cleanup();
      resolve();
    });
  });
  record.stdinOpen = false;
  notifyShellActivity(record);
};

export const resizeShellPty = (
  record: ManagedShellRecord,
  cols: number,
  rows: number,
): void => {
  if (!record.running || !record.pty || record.pty.terminal.closed) {
    throw new Error(`resize requires a running PTY session: ${record.id}.`);
  }
  record.pty.resize(cols, rows);
  // Bun updates the PTY window size but does not consistently deliver
  // SIGWINCH to the foreground process group on Unix (notably on macOS).
  // Notify the detached group explicitly so interactive children observe the
  // new dimensions just as they do in a native terminal emulator.
  if (process.platform !== "win32") {
    signalOwnChild(record.pty.process.pid, "SIGWINCH", {
      reason: "terminal resized",
      group: true,
    });
  }
};

export const writeFingerprint = (chars: string): string =>
  createHash("sha256").update(chars, "utf8").digest("hex");

export const pruneAcceptedWriteIds = (
  record: ManagedShellRecord,
  now = steadyNow(),
): void => {
  for (const [id, receipt] of record.acceptedWriteIds) {
    if (now - receipt.acceptedAt >= ACCEPTED_WRITE_ID_TTL_MS) {
      record.acceptedWriteIds.delete(id);
    }
  }
  while (record.acceptedWriteIds.size > MAX_ACCEPTED_WRITE_IDS) {
    const oldestId = record.acceptedWriteIds.keys().next().value as
      | string
      | undefined;
    if (!oldestId) break;
    record.acceptedWriteIds.delete(oldestId);
  }
};

export const recordAcceptedWriteId = (
  record: ManagedShellRecord,
  writeId: string,
  fingerprint: string,
): void => {
  record.acceptedWriteIds.delete(writeId);
  record.acceptedWriteIds.set(writeId, {
    fingerprint,
    acceptedAt: steadyNow(),
  });
  pruneAcceptedWriteIds(record);
};
