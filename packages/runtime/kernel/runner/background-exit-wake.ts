import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { redactSecureValuesInText } from "../shared/secure-value-redaction.js";
import type { RunningShellSnapshot, ShellExitSnapshot, UntoldTaskShell } from "../tools/shell.js";
import { commandIdleWakeLines, type CommandIdleNotice } from "../shared/command-idle-watch.js";

type WriteExitLog = (
  sessionId: string,
  contents: string,
) => Promise<string | null> | string | null;
type WakeOwner = { conversationId: string; agentId: string };
type WakeIdentity = WakeOwner | string;
type WakeBatch = { exits: ShellExitSnapshot[]; eventId: string };
type WakeEntry = WakeOwner & {
  disposers: Map<string, () => void>;
  idle: Map<string, () => void>;
  collected: string[];
  timer: ReturnType<typeof setTimeout> | null;
  firstExitAt: number | null;
  deliveryFailures: number;
  flushPromise: Promise<void> | null;
  pendingDelivery: WakeBatch | null;
};
export type BackgroundExitWakeDeps = {
  serializeExits?: boolean;
  watchShellExit: (sessionId: string, listener: () => void) => () => void;
  claimShellExit: (sessionId: string) => ShellExitSnapshot | null;
  releaseShellExit: (sessionId: string) => void;
  watchShellIdle?: (sessionId: string, onIdle: (notice: CommandIdleNotice) => void) => () => void;
  readRunningShell?: (sessionId: string) => RunningShellSnapshot | null;
  ackShellExit: (sessionId: string) => void;
  getThreadStatus?: (
  agentId: string,
  conversationId: string,
) => Promise<string>;
  writeExitLog?: WriteExitLog;
  deliver: (
    args: WakeOwner & {
      eventId: string;
      isCurrent: () => boolean;
      text: string;
    },
  ) => Promise<boolean>;
  now?: () => number;
};
export type BackgroundExitWake = ReturnType<typeof createBackgroundExitWake>;
/**
 * Thread statuses that end what a task's leftover background work may do: it finished (sent its done report), failed
 * or was stopped. Its exits are settled as told rather than reopening it; a message from someone starts it again.
 */
const ENDED_STATUSES = new Set(["canceled", "finished", "error"]);
const EXIT_LOG_DIRNAME = "background-exits";
const EXIT_LOG_TTL_MS = 24 * 60 * 60 * 1000;
const COALESCE_WINDOW_MS = 2_000;
const MAX_COALESCE_MS = 15_000;
const DELIVERY_RETRY_BASE_MS = 1_000;
const DELIVERY_RETRY_MAX_MS = 30_000;
const INLINE_OUTPUT_CHARS = 2_000;
const HEAD_SHARE = 0.3;
const formatDuration = (ms: number) => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 90) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes}m`;
  return `${(minutes / 60).toFixed(1)}h`;
};
export const truncateMiddle = (value: string, max = INLINE_OUTPUT_CHARS) => {
  if (value.length <= max) return value;
  const headChars = Math.floor(max * HEAD_SHARE);
  const tailChars = max - headChars;
  const dropped = value.length - max;
  return [
    value.slice(0, headChars),
    `\n… [${dropped} characters omitted] …\n`,
    value.slice(value.length - tailChars),
  ].join("");
};
const describeExit = (exit: ShellExitSnapshot, logPath: string | null) => {
  const outcome = exit.stoppedWithTask
    ? "was stopped when you were stopped,"
    : exit.exitCode === 0
      ? "succeeded"
      : exit.exitCode === null
        ? "ended without an exit code"
        : `failed with exit code ${exit.exitCode}`;
  const lines = [
    `$ ${exit.command}`,
    `  ${outcome} after ${formatDuration(exit.completedAt - exit.startedAt)} (cwd: ${exit.cwd})`,
  ];
  const output = exit.output.trim();
  if (!output) {
    lines.push("  (no output captured)");
    return lines.join("\n");
  }
  lines.push("", truncateMiddle(output));
  if (output.length > INLINE_OUTPUT_CHARS && logPath) {
    lines.push("", `Full captured output: ${logPath}`);
  }
  return lines.join("\n");
};
const finishedLine = (exits: ShellExitSnapshot[]) =>
  exits.length === 1
    ? "a command you left running in the background has finished."
    : `${exits.length} commands you left running in the background have finished.`;
const describeExits = async (
  exits: ShellExitSnapshot[],
  writeExitLog: WriteExitLog | undefined,
): Promise<string> => {
  const described: string[] = [];
  for (const raw of exits) {
    const exit = { ...raw, command: await redactSecureValuesInText(raw.command), output: await redactSecureValuesInText(raw.output) };
    let logPath: string | null = null;
    if (exit.output.length > INLINE_OUTPUT_CHARS && writeExitLog) {
      try {
        logPath = await writeExitLog(exit.sessionId, exit.output);
      } catch {
        logPath = null;
      }
    }
    described.push(describeExit(exit, logPath));
  }
  return await redactSecureValuesInText(described.join("\n\n"));
};
const buildWakeText = async (
  exits: ShellExitSnapshot[],
  writeExitLog: WriteExitLog | undefined,
) =>
  [
    `[wake: ${finishedLine(exits)}]`,
    "",
    await describeExits(exits, writeExitLog),
    "",
    "You were resumed for this. Continue the work that was waiting on it, or send what you found with send_message.",
  ].join("\n");
export const takeEndedCommands = async (
  shells: {
    listUntoldTaskShells: (agentId: string) => UntoldTaskShell[];
    claimShellExit: (sessionId: string) => ShellExitSnapshot | null;
    ackShellExit: (sessionId: string) => void;
  },
  agentId: string,
  writeExitLog?: WriteExitLog,
): Promise<string | undefined> => {
  const exits = shells
    .listUntoldTaskShells(agentId)
    .filter((session) => session.ended)
    .map((session) => shells.claimShellExit(session.sessionId))
    .filter((exit) => exit !== null);
  if (exits.length === 0) return undefined;
  const text = `While you worked, ${finishedLine(exits)}\n\n${await describeExits(exits, writeExitLog)}`;
  for (const exit of exits) shells.ackShellExit(exit.sessionId);
  return text;
};
const buildIdleWakeText = async (shell: RunningShellSnapshot, notice: CommandIdleNotice, now: number) =>
  await redactSecureValuesInText(
    [
      "[wake: a command you left running in the background looks stuck.]",
      "",
      `$ ${shell.command}`,
      `  running for ${formatDuration(now - shell.startedAt)} (cwd: ${shell.cwd}, session_id: ${shell.sessionId})`,
      ...commandIdleWakeLines(notice, `end it with write_stdin (session_id ${shell.sessionId}, operation "terminate")`).map(
        (line) => `  ${line}`,
      ),
      "",
      shell.tail.trim() ? `Last output:\n${shell.tail}` : "It has printed nothing.",
      "",
      "You were resumed for this. Decide whether to wait, stop it, or work around it, then carry on.",
    ].join("\n"),
  );
const buildWakeEventId = (entry: WakeOwner, exits: ShellExitSnapshot[]) => {
  const completionIdentity = exits
    .map((exit) => [exit.sessionId, exit.completedAt, exit.exitCode])
    .sort((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right)),
    );
  const digest = createHash("sha256")
    .update(
      JSON.stringify([entry.conversationId, entry.agentId, completionIdentity]),
    )
    .digest("hex");
  return `background-exit:${digest}`;
};
export const writeBackgroundExitLog = (
  stellaDataDir: string,
  sessionId: string,
  contents: string,
): string | null => {
  try {
    const dir = path.join(stellaDataDir, EXIT_LOG_DIRNAME);
    fs.mkdirSync(dir, { recursive: true });
    const cutoff = Date.now() - EXIT_LOG_TTL_MS;
    for (const name of fs.readdirSync(dir)) {
      const stale = path.join(dir, name);
      try {
        if (fs.statSync(stale).mtimeMs < cutoff)
          fs.rmSync(stale, { force: true });
      } catch {
      }
    }
    const logPath = path.join(dir, `${sessionId}.log`);
    fs.writeFileSync(logPath, contents, "utf-8");
    return logPath;
  } catch {
    return null;
  }
};
export const createBackgroundExitWake = (deps: BackgroundExitWakeDeps) => {
  const now = deps.now ?? (() => Date.now());
  let disposed = false;
  const armed = new Map<string, WakeEntry>();
  const ownerKey = (conversationId: string, agentId: string) =>
    JSON.stringify([conversationId, agentId]);
  const keysFor = (identity: WakeIdentity) => {
    if (typeof identity !== "string") {
      return [ownerKey(identity.conversationId, identity.agentId)];
    }
    return [...armed.entries()]
      .filter(([, entry]) => entry.agentId === identity)
      .map(([key]) => key);
  };
  const clearEntry = (key: string, entry: WakeEntry) => {
    if (armed.get(key) !== entry) return;
    for (const dispose of entry.disposers.values()) dispose();
    entry.disposers.clear();
    for (const dispose of entry.idle.values()) dispose();
    entry.idle.clear();
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    armed.delete(key);
    if (!entry.flushPromise) {
      for (const exit of entry.pendingDelivery?.exits ?? []) deps.releaseShellExit(exit.sessionId);
    }
  };
  const disarm = (identity: WakeIdentity) => {
    for (const key of keysFor(identity)) {
      const entry = armed.get(key);
      if (entry) clearEntry(key, entry);
    }
  };
  const scheduleTimer = (key: string, entry: WakeEntry, delay: number) => {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      void flush(key);
    }, delay);
    entry.timer.unref?.();
  };
  const scheduleRetry = (key: string, entry: WakeEntry) => {
    if (armed.get(key) !== entry || disposed) return;
    const exponent = Math.min(Math.max(0, entry.deliveryFailures - 1), 10);
    const delay = Math.min(
      DELIVERY_RETRY_BASE_MS * 2 ** exponent,
      DELIVERY_RETRY_MAX_MS,
    );
    scheduleTimer(key, entry, delay);
  };
  const flushEntry = async (key: string, entry: WakeEntry): Promise<void> => {
    if (armed.get(key) !== entry) return;
    const batch =
      entry.pendingDelivery ??
      ((): WakeBatch | null => {
        const exits = entry.collected
          .splice(0)
          .map((sessionId) => deps.claimShellExit(sessionId))
          .filter((exit) => exit !== null);
        if (exits.length === 0) return null;
        return {
          exits,
          eventId: buildWakeEventId(entry, exits),
        };
      })();
    if (batch && !entry.pendingDelivery) entry.pendingDelivery = batch;
    const exits = batch?.exits ?? [];
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    entry.firstExitAt = null;
    if (exits.length === 0) {
      if (entry.disposers.size === 0) clearEntry(key, entry);
      return;
    }
    const isCurrent = () => !disposed && armed.get(key) === entry;
    const release = () => {
      for (const exit of exits) deps.releaseShellExit(exit.sessionId);
    };
    if (deps.getThreadStatus) {
      try {
        const status = await deps.getThreadStatus(
          entry.agentId,
          entry.conversationId,
        );
        if (!isCurrent()) {
          release();
          return;
        }
        if (status === "held") {
          // Untold until then, for whoever asks what the task still waits for.
          release();
          entry.collected.push(...exits.map((exit) => exit.sessionId));
          entry.pendingDelivery = null;
          entry.deliveryFailures += 1;
          scheduleRetry(key, entry);
          return;
        }
        if (ENDED_STATUSES.has(status)) {
          console.info(`[background-wake] not waking ${entry.agentId}: it has ended (${status}); ${exits.length} background exit(s) settled`);
          for (const exit of exits) deps.ackShellExit(exit.sessionId);
          entry.pendingDelivery = null;
          clearEntry(key, entry);
          return;
        }
      } catch {
      }
    }
    if (!isCurrent()) {
      release();
      return;
    }
    const text = await buildWakeText(exits, deps.writeExitLog);
    if (!isCurrent()) {
      release();
      return;
    }
    try {
      const delivered = await deps.deliver({
        conversationId: entry.conversationId,
        agentId: entry.agentId,
        eventId: batch!.eventId,
        isCurrent,
        text,
      });
      if (!isCurrent()) {
        // Another message can start the agent while its wake is on the way, which takes this entry out. A delivered
        // result is told all the same: left claimed, the next quit would record it as untold and tell it again.
        if (delivered) for (const exit of exits) deps.ackShellExit(exit.sessionId);
        else release();
        return;
      }
      if (!delivered) {
        entry.deliveryFailures += 1;
        scheduleRetry(key, entry);
        return;
      }
      for (const exit of exits) deps.ackShellExit(exit.sessionId);
      entry.pendingDelivery = null;
      entry.deliveryFailures = 0;
      if (entry.collected.length > 0) {
        scheduleFlush(key);
        return;
      }
      if (
        entry.disposers.size === 0 &&
        entry.collected.length === 0 &&
        entry.timer === null
      ) {
        clearEntry(key, entry);
      }
    } catch (error) {
      if (isCurrent()) {
        entry.deliveryFailures += 1;
        scheduleRetry(key, entry);
      } else release();
      console.warn(
        `[background-wake] failed to deliver exit wake to ${entry.agentId}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  };
  const deliverIdle = async (key: string, entry: WakeEntry, sessionId: string, notice: CommandIdleNotice): Promise<void> => {
    const isCurrent = () => !disposed && armed.get(key) === entry && entry.idle.has(sessionId);
    if (!isCurrent()) return;
    const shell = deps.readRunningShell?.(sessionId);
    if (!shell) return;
    if (deps.getThreadStatus) {
      const status = await deps.getThreadStatus(entry.agentId, entry.conversationId).catch(() => undefined);
      if ((status !== undefined && (status === "held" || ENDED_STATUSES.has(status))) || !isCurrent()) return;
    }
    const text = await buildIdleWakeText(shell, notice, now());
    if (!isCurrent()) return;
    const eventId = `background-idle:${createHash("sha256")
      .update(JSON.stringify([entry.conversationId, entry.agentId, sessionId, shell.startedAt, notice.quietSince, notice.wake]))
      .digest("hex")}`;
    try {
      if (await deps.deliver({ conversationId: entry.conversationId, agentId: entry.agentId, eventId, isCurrent, text })) {
        console.info(`[background-wake] woke ${entry.agentId} about a stuck background command ${sessionId}`);
      }
    } catch (error) {
      console.warn(
        `[background-wake] failed to deliver an idle wake to ${entry.agentId}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  };
  let exitTail = Promise.resolve();
  const flush = (key: string): Promise<void> => {
    const entry = armed.get(key);
    if (!entry) return Promise.resolve();
    if (entry.flushPromise) return entry.flushPromise;
    const run = () => flushEntry(key, entry);
    const delivery = deps.serializeExits ? exitTail.then(run, run) : run();
    if (deps.serializeExits) exitTail = delivery;
    const attempt = delivery.finally(() => {
      if (entry.flushPromise === attempt) entry.flushPromise = null;
    });
    entry.flushPromise = attempt;
    return attempt;
  };
  const scheduleFlush = (key: string) => {
    const entry = armed.get(key);
    if (!entry) return;
    const startedAt = entry.firstExitAt ?? now();
    entry.firstExitAt = startedAt;
    const remaining = Math.max(0, startedAt + MAX_COALESCE_MS - now());
    const delay = Math.min(COALESCE_WINDOW_MS, remaining);
    scheduleTimer(key, entry, delay);
  };
  return {
    arm: (args: {
      conversationId: string;
      agentId?: string | null;
      sessionIds: string[];
      interrupted?: boolean;
    }): string[] => {
      const { agentId } = args;
      if (!agentId || disposed) {
        return [];
      }
      const identity = {
        conversationId: args.conversationId,
        agentId,
      };
      const key = ownerKey(identity.conversationId, identity.agentId);
      disarm(identity);
      if (args.interrupted || args.sessionIds.length === 0) return [];
      const entry: WakeEntry = {
        conversationId: args.conversationId,
        agentId,
        disposers: new Map(),
        idle: new Map(),
        collected: [],
        timer: null,
        firstExitAt: null,
        deliveryFailures: 0,
        flushPromise: null,
        pendingDelivery: null,
      };
      armed.set(key, entry);
      for (const sessionId of new Set(args.sessionIds)) {
        try {
          const dispose = deps.watchShellExit(sessionId, () => {
            const live = armed.get(key);
            if (live !== entry) return;
            entry.idle.get(sessionId)?.();
            entry.idle.delete(sessionId);
            entry.disposers.delete(sessionId);
            entry.collected.push(sessionId);
            scheduleFlush(key);
          });
          entry.disposers.set(sessionId, dispose);
          if (deps.watchShellIdle && deps.readRunningShell?.(sessionId)) {
            entry.idle.set(
              sessionId,
              deps.watchShellIdle(sessionId, (notice) => void deliverIdle(key, entry, sessionId, notice)),
            );
          }
        } catch {
        }
      }
      if (entry.disposers.size === 0) clearEntry(key, entry);
      return [...entry.disposers.keys()];
    },
    disarm,
    flushNow: async (identity: WakeIdentity) => {
      await Promise.all(keysFor(identity).map((key) => flush(key)));
    },
    armedThreadIds: () => [...armed.values()].map((entry) => entry.agentId),
    armedOwners: () =>
      [...armed.values()].map((entry) => ({
        conversationId: entry.conversationId,
        agentId: entry.agentId,
      })),
    dispose: () => {
      disposed = true;
      for (const [key, entry] of [...armed.entries()]) clearEntry(key, entry);
    },
  };
};
