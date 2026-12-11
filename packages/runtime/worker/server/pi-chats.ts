import { steadyNow } from "@stella/contracts/server-clock";
import { parseHandoffTokens } from "@stella/contracts/context-handoff";
import { REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import { AGENT_REPORT_MAX_CHARS, agentReportBody } from "@stella/contracts/backend/agent-reports";
import { AGENT_STOPPED_REASON, isAgentStopReason } from "@stella/contracts/agent-status";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { STELLA_UPDATES_FILE } from "@stella/contracts/stella-updates";
import os from "node:os";
import path from "node:path";
import type { PiChatAgent, PiChatRequest, PiChatUsageRequest, PiJournalRequest } from "@stella/contracts/pi-chat";
import type { P2pTurnWithdrawn } from "@stella/contracts/p2p";
import {
  METHOD_NAMES,
  NOTIFICATION_NAMES,
  type RuntimeChatPayload,
} from "@stella/contracts/protocol";
import { CLIENT_MSG_ID_PATTERN, parseCloudTurnContext } from "@stella/contracts/turn-plane/turn-start";
import {
  getAgentRuntimeEngine,
  getModelOverride,
  getReasoningEffort,
  loadLocalPreferences,
  updateLocalModelPreferences,
  conversationModelPatch,
} from "@stella/node-shared/preferences/local-preferences.js";
import {
  getAccessibleLocalLlmApiKey,
  getAccessibleLocalLlmOAuthApiKey,
} from "../../kernel/storage/local-llm-credential-access.js";
import {
  getPlacementCancellation,
  persistPlacementCancellation,
  type PlacementLocalExecutionKind,
} from "../../kernel/runner/execution-placement-local-ownership.js";
import type { PiReportDelivery, RunnerPublicApi } from "../../kernel/runner/types.js";
import type { AgentRecord } from "@stella/agent/host/desktop-chats";
import type { LocalCronJobRecord } from "@stella/contracts/scheduling";
import { forkDelayed, sleepMs } from "../effect-runtime.js";
import { scheduleWaker, UNLISTED_SCHEDULES_WAKER } from "@stella/contracts/agent-waiting";
import { pidIsAlive, readProcessCommand, readProcessIdentity } from "@stella/node-shared/shared/process-identity.js";
import { terminateProcessTree } from "@stella/node-shared/shared/process-tree.js";
import { prepareStoredLocalChatPayload } from "../../kernel/storage/local-chat-payload.js";
import { prepareChatInput } from "./chat-input.js";
import { piUserContent } from "./pi-chat-input.js";
import { brainFor } from "./pi-brain.js";
import { cloudJournalFor } from "./pi-journal.js";
import { localJournalRequest, localJournalsFor, noteLocalChatEvents } from "./pi-local-journal.js";
import {
  claudeCodeBackgroundOf,
  claudeCodeBackgroundStartedSince,
  takeStoppedClaudeCodeBackground,
  type StoppedClaudeCodeBackground,
} from "./claude-code-background.js";
import { clearClaudeCodeQuitting, markClaudeCodeQuitting } from "../../kernel/integrations/claude-code-quitting.js";
import { piModelUsage } from "./pi-usage.js";
import {
  createRemoteDeviceSigner,
  HOST_DEVICE_SIGNING_METHOD,
} from "../../host/device-signing-method.js";
import type * as HostBus from "./host-bus.js";
import { noteTaskStarted, type TaskStatusHere } from "../../kernel/upkeep/computer-cleanup.js";
import type { OpenSession } from "./sessions.js";
import { tokenSubject } from "../../kernel/runner/backend-session.js";

type DesktopChats = import("@stella/agent/host/desktop-chats").DesktopChats;

const PI_LOG_ROW = "pi:";
const PI_WRITER = "pi";
const AGENT_DIRECTORY_SESSIONS = 12;

const piLocalLog = (
  session: OpenSession,
  conversationId: string,
): import("@stella/agent/host/desktop-local-log").DesktopLocalLog => {
  const rowId = (key: string) => `${PI_LOG_ROW}${conversationId}:${key}`;
  const userRowId = (replyTo: string) => (/^\d+:\d+$/.test(replyTo) ? rowId(replyTo) : replyTo);
  return {
    read: async (afterSeq, limit) => {
      const page = session.storage.chatStore.chat.listMessagesAfterSeq(conversationId, afterSeq, limit);
      return {
        ...page,
        messages: page.messages.filter((message) => !message.id.startsWith(PI_LOG_ROW) && message.writer !== PI_WRITER),
      };
    },
    hide: async ({ keys, clientMsgIds }) => {
      const hidden = session.storage.chatStore.chat.hideEvents(
        conversationId,
        [...clientMsgIds.filter((id) => CLIENT_MSG_ID_PATTERN.test(id)), ...keys.map(rowId)],
        keys.map((key) => `${rowId(key)}:`),
      );
      if (hidden > 0) session.storage.notifyLocalChatUpdated(conversationId);
    },
    write: async (message) => {
      const written = (eventId: string) => {
        if (message.role !== "user") return { id: eventId };
        const seq = session.storage.chatStore.chat.getEventCursor(conversationId, eventId)?.sequence;
        return { id: eventId, ...(typeof seq === "number" ? { seq } : {}) };
      };
      const eventId =
        message.role === "user" && message.clientMsgId && CLIENT_MSG_ID_PATTERN.test(message.clientMsgId)
          ? message.clientMsgId
          : rowId(message.key);
      if (message.role === "reaction") {
        const reacted = session.storage.chatStore.chat.reactToUserMessage({
          conversationId,
          sequence: message.sequence,
          emoji: message.emoji,
          at: message.timestamp,
        });
        if (reacted) session.storage.notifyLocalChatUpdated(conversationId, reacted);
        return { id: reacted?._id ?? eventId };
      }
      if (session.storage.chatStore.chat.hasEvent(conversationId, eventId)) return written(eventId);
      const writer = { writer: PI_WRITER };
      if (message.role === "lifecycle") {
        session.storage.appendChatEventAndNotify({
          conversationId,
          eventId,
          type: message.type,
          requestId: message.agentId,
          timestamp: message.timestamp,
          payload: { ...message.payload, metadata: writer },
        });
        return written(eventId);
      }
      if (message.role === "tool_request" || message.role === "tool_result") {
        const details =
          message.role === "tool_result" && message.details && typeof message.details === "object"
            ? (message.details as Record<string, unknown>)
            : undefined;
        session.storage.appendChatEventAndNotify({
          conversationId,
          eventId,
          type: message.role,
          requestId: message.toolCallId,
          timestamp: message.timestamp,
          payload:
            message.role === "tool_request"
              ? { toolName: message.toolName, ...(message.args ? { args: message.args } : {}), metadata: writer }
              : {
                  ...(details ?? {}),
                  toolName: message.toolName,
                  agentType: "orchestrator",
                  result: details ?? message.text,
                  resultPreview: message.text,
                  ...(message.isError ? { error: message.text || "Tool failed." } : {}),
                  metadata: writer,
                },
        });
        return written(eventId);
      }
      const type = message.role === "user" ? "user_message" : "assistant_message";
      const userMessageId = message.role === "assistant" && message.replyTo ? userRowId(message.replyTo) : undefined;
      const attachments =
        message.role === "user"
          ? (message.display?.attachments ?? []).map((attachment) => ({
              ...(attachment.url ? { url: attachment.url } : {}),
              ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
              ...(attachment.name ? { name: attachment.name } : {}),
              ...(attachment.path ? { path: attachment.path } : {}),
              ...(typeof attachment.size === "number" ? { size: attachment.size } : {}),
              kind: attachment.kind,
            }))
          : [];
      session.storage.appendChatEventAndNotify({
        conversationId,
        eventId,
        type,
        timestamp: message.timestamp,
        ...(userMessageId ? { requestId: userMessageId } : {}),
        payload: prepareStoredLocalChatPayload({
          type,
          payload: {
            text: message.text,
            ...(userMessageId ? { userMessageId } : {}),
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(message.role === "assistant" && message.notice ? { source: "pi-turn-notice" } : {}),
            metadata:
              message.role === "user"
                ? {
                    ...writer,
                    ui: { visibility: "visible" },
                    ...(message.display?.context ? { context: message.display.context } : {}),
                  }
                : {
                    ...writer,
                    runtime: {
                      streamStartedAtMs: message.timestamp,
                      ...(message.followedByToolCall ? { followedByToolCall: true } : {}),
                    },
                    ...(message.welcome ? { welcome: message.welcome } : {}),
                  },
          },
          timestamp: message.timestamp,
        }),
      });
      return written(eventId);
    },
  };
};

const cloudAgentThreadsFor = (
  session: OpenSession,
  conversationId: string,
): import("@stella/agent/host/desktop-chats").DesktopEngineAgents | undefined => {
  if (conversationId.startsWith("local_")) return undefined;
  const threads = () => {
    const runner = session.runnerCell.get();
    if (!runner?.getStellaSiteAuth()) throw new Error("Sign in to Stella to run agents in the cloud.");
    return runner.piCloudAgentThreads;
  };
  const requestId = (key: string) => `pi:${conversationId}:${key}`.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 128);
  return {
    start: async ({ key, description, prompt, model, parentThreadId, workspace }) =>
      await threads().start({
        conversationId,
        requestId: requestId(`start:${key}`),
        description,
        prompt,
        model,
        ...(parentThreadId ? { parentThreadId } : {}),
        ...(workspace ? { workspace } : {}),
      }),
    message: async ({ key, threadId, description, message, framed, model }) =>
      await threads().message({
        conversationId,
        threadId,
        requestId: requestId(`message:${key}`),
        description,
        message,
        ...(framed ? { framed } : {}),
        ...(model ? { model } : {}),
      }),
    stop: async (threadId) => await threads().stop({ conversationId, threadId, requestId: requestId(`stop:${threadId}:${Date.now()}`) }),
  };
};

const deviceAgentThreadsFor = (
  session: OpenSession,
  conversationId: string,
): import("@stella/agent/host/desktop-chats").DesktopDeviceAgents | undefined => {
  if (conversationId.startsWith("local_")) return undefined;
  const threads = () => {
    const runner = session.runnerCell.get();
    if (!runner?.getStellaSiteAuth()) throw new Error("Sign in to Stella to run agents on your other computers.");
    return runner.piCloudAgentThreads;
  };
  const requestId = (key: string) => `pi:${conversationId}:${key}`.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 128);
  return {
    start: async ({ key, deviceId, description, prompt, model, parentThreadId }) =>
      await threads().startOnDevice({
        conversationId,
        requestId: requestId(`device:${key}`),
        description,
        prompt,
        targetDeviceId: deviceId,
        ...(model ? { model } : {}),
        ...(parentThreadId ? { parentThreadId } : {}),
      }),
    message: async ({ key, threadId, description, message, framed, model }) =>
      await threads().message({
        conversationId,
        threadId,
        requestId: requestId(`message:${key}`),
        description,
        message,
        ...(framed ? { framed } : {}),
        ...(model ? { model } : {}),
      }),
    stop: async (threadId) => await threads().stop({ conversationId, threadId, requestId: requestId(`stop:${threadId}:${Date.now()}`) }),
  };
};

const HANDOFF_COMMAND_MAX_CHARS = 300;
const handoffAtTokens = parseHandoffTokens(process.env.STELLA_HANDOFF_AT_TOKENS);

/** The cloud record of how a task's attempt ended. */
const computerAgentEnd = (record: AgentRecord) => {
  switch (record.kind) {
    case "waiting":
      return {
        status: "completed" as const,
        waitingFor: record.waitingFor,
        ...(record.wakers ? { wakers: record.wakers.map((waker) => waker.slice(0, 300)) } : {}),
        ...(record.text.trim() ? { result: record.text.slice(0, AGENT_REPORT_MAX_CHARS) } : {}),
      };
    // The task had already finished, and this attempt adds nothing (no report, no wait). A backend from before this
    // refuses `finished`, so the end is retried until it is live rather than filed as a report.
    case "finished":
      return { status: "completed" as const, finished: true as const };
    case "ended":
      return record.outcome === "completed"
        ? { status: "completed" as const, ...(record.text ? { result: record.text.slice(0, AGENT_REPORT_MAX_CHARS) } : {}), done: true as const }
        : record.outcome === "failed"
          ? { status: "error" as const, error: (record.text || "The agent failed.").slice(0, 10_000) }
          : { status: "canceled" as const, error: (record.text || AGENT_STOPPED_REASON).slice(0, 10_000) };
    case "reported": {
      const body = agentReportBody(record.report);
      const status = record.status === "failed" ? ("error" as const) : record.status;
      return {
        status,
        ...(body ? (status === "completed" ? { result: body } : { error: body }) : {}),
        ...(status === "completed" ? { done: true as const } : {}),
        fallback: { conversationId: record.conversationId, report: record.report },
      };
    }
    case "stopped":
      return { status: "canceled" as const, error: AGENT_STOPPED_REASON };
  }
};

/** This device's cloud owner generation; `patient` looks it up again (backing off) until its cloud sign-in is ready. */
const ownerGenerationOf = async (runner: RunnerPublicApi, patient: boolean): Promise<string> => {
  for (let tries = 0; ; tries += 1) {
    try {
      return await runner.cloudJournal.ownerGeneration();
    } catch (error) {
      if (!patient || tries >= 12) throw error;
      await sleepMs(Math.min(2_000 * 2 ** tries, 60_000));
    }
  }
};
const chatsBySession = new WeakMap<OpenSession, Promise<DesktopChats>>();
const loadedBySession = new WeakMap<OpenSession, DesktopChats>();

export const piChatsBusy = (session: OpenSession): boolean => loadedBySession.get(session)?.busy() ?? false;

export const piChatsReplying = async (session: OpenSession): Promise<boolean> =>
  (await loadedBySession.get(session)?.replying().catch(() => false)) ?? false;

export const closePiChats = async (session: OpenSession): Promise<void> => {
  stopStellaUpdateWatch(session);
  const chats = chatsBySession.get(session);
  chatsBySession.delete(session);
  loadedBySession.delete(session);
  await (await chats?.catch(() => undefined))?.close();
};

const pausedShellsFile = (session: OpenSession) =>
  path.join(session.config.get().stellaDataDirPath, "agent", "stopped-shells.json");

/** Where a worker from before per-worker ledgers recorded its commands: one file for every worker. */
const legacyTaskShellsFile = (session: OpenSession) =>
  path.join(session.config.get().stellaDataDirPath, "agent", "task-shells.json");
/** Each worker's own record of its running task commands, so runtimes sharing a data folder never touch another's. */
const taskShellsDir = (session: OpenSession) =>
  path.join(session.config.get().stellaDataDirPath, "agent", "task-shells");
const SHELLS_WORKER = `${process.pid}:${Date.now()}`;
const ownTaskShellsFile = (session: OpenSession) =>
  path.join(taskShellsDir(session), `${SHELLS_WORKER.replace(":", "-")}.json`);
/** This worker's process start identity, so another runtime can tell it is still alive (`shellsOwner`). */
let shellsWorkerIdentity: string | null | undefined;
const SHELLS_WORKER_IDENTITY = () => (shellsWorkerIdentity ??= readProcessIdentity(process.pid));

type ShellsLedger = { worker?: string; workerIdentity?: string | null; at?: number; shells?: unknown[]; ended?: unknown[] };

/** A background command or code job that ended before its task was told; a restart still reports how it ended. */
type EndedUntold = { sessionId: string; command: string; cwd: string; exitCode: number | null; startedAt: number; completedAt: number; output: string; agentId: string };
const ENDED_OUTPUT_CHARS = 1_500;
const endedUntold = async (runner: Pick<RunnerPublicApi, "untoldTaskExits">): Promise<EndedUntold[]> =>
  (await runner.untoldTaskExits())
    .filter((exit) => exit.owner?.agentId && !exit.stoppedWithTask)
    .map((exit) => ({
      sessionId: exit.sessionId,
      command: exit.command,
      cwd: exit.cwd,
      exitCode: exit.exitCode,
      startedAt: exit.startedAt,
      completedAt: exit.completedAt,
      output: exit.output.length > ENDED_OUTPUT_CHARS ? `…${exit.output.slice(-ENDED_OUTPUT_CHARS)}` : exit.output,
      agentId: exit.owner!.agentId!,
    }));

/** What a runtime worker's command line looks like: the bundled worker binary or the worker entry run by Bun. */
const RUNTIME_WORKER_COMMAND = /runtime-aot[\\/]worker-|runtime[\\/]worker[\\/]entry\.ts/;

/**
 * Who a commands ledger belongs to. `dead`: its worker is gone (a crash), so its commands are this worker's to end and
 * tell their tasks of. `live`: another runtime sharing this data folder still runs them. `unknown`: its pid is alive but
 * can't be proven to be that worker or someone else (Windows has no start identity; a ledger from before identities
 * were recorded): nothing is ended, removed or announced, as the commands may still report to a live worker.
 */
const shellsOwner = (ledger: ShellsLedger): "self" | "live" | "unknown" | "dead" => {
  if (ledger.worker === SHELLS_WORKER) return "self";
  const pid = Number(ledger.worker?.split(":")[0]);
  // No owner can be running: a ledger with no worker, or one of an earlier worker whose pid this worker now has.
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || !pidIsAlive(pid)) return "dead";
  const identity = ledger.workerIdentity ? readProcessIdentity(pid) : null;
  if (ledger.workerIdentity && identity) return identity === ledger.workerIdentity ? "live" : "dead";
  const command = readProcessCommand(pid);
  if (command !== null && !RUNTIME_WORKER_COMMAND.test(command)) return "dead";
  return "unknown";
};
const quittingSessions = new WeakSet<OpenSession>();

type CrashedShell = { sessionId?: string; pid?: number; identity?: string; command?: string };
const crashEndings = new WeakMap<OpenSession, Promise<Set<string>>>();

/**
 * A crash leaves a task's background commands running with no one reading
 * them: their output pipes belonged to the worker that died, so what they
 * write is lost and their exit goes to no one. They cannot be reattached, so
 * they are ended like a quit ends them: each one's process group, while its
 * leader is provably the process recorded (same start time), or, the leader
 * gone, while its group still exists (a group id is not reused while any
 * member lives). Returns the sessions that could not be ended.
 */
const endCrashedShells = async (shells: readonly CrashedShell[]): Promise<Set<string>> => {
  const left = new Set<string>();
  await Promise.all(
    shells.map(async (shell) => {
      const { pid, identity, sessionId } = shell;
      if (!sessionId || pid === undefined) return;
      if (process.platform === "win32" || !identity) {
        if (pidIsAlive(pid)) left.add(sessionId);
        return;
      }
      const isRoot = () => readProcessIdentity(pid) === identity;
      await terminateProcessTree(pid, {
        isRootRunning: isRoot,
        reason: "Stella restarted after a crash: this task's background command can no longer report to it",
        forceAfterMs: 1_000,
      });
      const groupLives = (() => {
        try {
          process.kill(-pid, 0);
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException)?.code === "EPERM";
        }
      })();
      if (isRoot() || groupLives) left.add(sessionId);
    }),
  );
  return left;
};

/**
 * Add stopped commands to the list their tasks are told of at the next resume, keeping what is listed already (another
 * runtime's, or an earlier stop's not told yet) and its earliest stop time.
 */
const addPausedShells = (
  session: OpenSession,
  stoppedAt: number,
  shells: readonly unknown[],
  ended: readonly unknown[] = [],
): void => {
  if (shells.length === 0 && ended.length === 0) return;
  const paused = pausedShellsFile(session);
  const earlier = existsSync(paused)
    ? (JSON.parse(readFileSync(paused, "utf8")) as { stoppedAt?: number; shells?: unknown[]; ended?: unknown[] })
    : undefined;
  mkdirSync(path.dirname(paused), { recursive: true });
  const tmp = `${paused}.${process.pid}.tmp`;
  const fresh = (before: readonly unknown[] | undefined, next: readonly unknown[]) => {
    const listed = new Set((before ?? []).map((item) => (item as { sessionId?: string }).sessionId));
    return [...(before ?? []), ...next.filter((item) => !listed.has((item as { sessionId?: string }).sessionId))];
  };
  writeFileSync(
    tmp,
    JSON.stringify({
      stoppedAt: earlier?.stoppedAt ?? stoppedAt,
      shells: fresh(earlier?.shells, shells),
      ended: fresh(earlier?.ended, ended),
    }),
  );
  renameSync(tmp, paused);
};

export const trackTaskShells = (
  session: OpenSession,
  runner: Pick<RunnerPublicApi, "runningTaskShells" | "onTaskShellsChanged" | "untoldTaskExits">,
): void => {
  const own = ownTaskShellsFile(session);
  const ledgers: string[] = [legacyTaskShellsFile(session)];
  try {
    for (const name of readdirSync(taskShellsDir(session))) {
      if (name.endsWith(".json")) ledgers.push(path.join(taskShellsDir(session), name));
    }
  } catch {}
  const crashed: CrashedShell[] = [];
  const endedBeforeCrash: unknown[] = [];
  const consumed: string[] = [];
  let crashedAt: number | undefined;
  for (const file of ledgers) {
    try {
      if (file === own || !existsSync(file)) continue;
      const left = JSON.parse(readFileSync(file, "utf8")) as ShellsLedger;
      const owner = shellsOwner(left);
      if (owner === "live" || owner === "unknown" || owner === "self") {
        if (owner !== "self") {
          console.warn("[pi-chat] another Stella runtime may be running on this data folder; its background commands are left alone", {
            worker: left.worker,
            owner,
          });
        }
        continue;
      }
      if (Array.isArray(left.shells) && left.shells.length > 0) {
        crashed.push(...(left.shells as CrashedShell[]));
        crashedAt = Math.min(crashedAt ?? Infinity, left.at ?? Date.now());
      }
      if (Array.isArray(left.ended) && left.ended.length > 0) {
        endedBeforeCrash.push(...left.ended);
        crashedAt = Math.min(crashedAt ?? Infinity, left.at ?? Date.now());
      }
      consumed.push(file);
    } catch (error) {
      console.warn("[pi-chat] reading the commands a crash stopped failed", error);
    }
  }
  if (crashed.length > 0 || endedBeforeCrash.length > 0) {
    try {
      if (crashed.length > 0) crashEndings.set(session, endCrashedShells(crashed));
      addPausedShells(session, crashedAt ?? Date.now(), crashed, endedBeforeCrash);
      // Only now, with what they held recorded for the next resume, do the crashed runtimes' ledgers go.
      for (const file of consumed) rmSync(file, { force: true });
    } catch (error) {
      console.warn("[pi-chat] recording the commands a crash stopped failed", error);
    }
  } else {
    for (const file of consumed) rmSync(file, { force: true });
  }
  const identities = new Map<string, string | null>();
  let writing: Promise<void> = Promise.resolve();
  const record = async () => {
    if (quittingSessions.has(session)) return;
    try {
      const shells = runner.runningTaskShells().map((shell) => {
        if (shell.pid !== undefined && !identities.has(shell.sessionId)) {
          identities.set(shell.sessionId, readProcessIdentity(shell.pid));
        }
        const identity = identities.get(shell.sessionId);
        return identity ? { ...shell, identity } : shell;
      });
      const live = new Set(shells.map((shell) => shell.sessionId));
      for (const id of identities.keys()) if (!live.has(id)) identities.delete(id);
      const ended = await endedUntold(runner);
      if (quittingSessions.has(session)) return;
      if (shells.length === 0 && ended.length === 0) {
        rmSync(own, { force: true });
        return;
      }
      mkdirSync(path.dirname(own), { recursive: true });
      const tmp = `${own}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify({ worker: SHELLS_WORKER, workerIdentity: SHELLS_WORKER_IDENTITY(), at: Date.now(), shells, ended }),
      );
      renameSync(tmp, own);
    } catch (error) {
      console.warn("[pi-chat] recording task commands failed", error);
    }
  };
  // One write at a time, in order, so an older snapshot never lands over a newer one.
  runner.onTaskShellsChanged(() => {
    writing = writing.then(record, record);
  });
};

export const quitPiChats = async (session: OpenSession, stop: () => Promise<unknown> | undefined): Promise<void> => {
  stopStellaUpdateWatch(session);
  markClaudeCodeQuitting();
  quittingSessions.add(session);
  try {
    const runner = session.runnerCell.get();
    const shells = runner?.runningTaskShells() ?? [];
    addPausedShells(session, Date.now(), shells, runner ? await endedUntold(runner) : []);
    // Only this worker's own record: another runtime on this data folder keeps its own.
    rmSync(ownTaskShellsFile(session), { force: true });
  } catch (error) {
    console.warn("[pi-chat] remembering stopped background commands failed", error);
  }
  const chats = chatsBySession.get(session);
  chatsBySession.delete(session);
  loadedBySession.delete(session);
  const loaded = await chats?.catch(() => undefined);
  const closing = loaded?.close();
  await Promise.allSettled([loaded?.terminateCommands(), stop()]);
  await closing;
};

/**
 * The shutdown `quitPiChats` began was abandoned (an app attached again, or work keeps the worker up):
 * the session records its commands again and Claude Code turns retry failures instead of holding for
 * a restart that is no longer coming.
 */
export const cancelPiChatsQuit = (session: OpenSession): void => {
  quittingSessions.delete(session);
  clearClaudeCodeQuitting();
};

export const terminatePiChatCommands = async (session: OpenSession): Promise<void> => {
  const chats = await chatsBySession.get(session)?.catch(() => undefined);
  await chats?.terminateCommands();
};

const UPKEEP_STATUS: Record<PiChatAgent["status"], TaskStatusHere> = {
  running: "running",
  waiting: "waiting",
  completed: "finished",
  error: "finished",
};

const computerCleanupAfter = (
  session: OpenSession,
  hostBus: HostBus.Interface,
  agent: { conversationId: string; description: string },
): Promise<void> =>
  noteTaskStarted(
    {
      dataDir: session.config.get().stellaDataDirPath,
      now: () => Date.now(),
      ownPlanProblem: async () => await (await piChatsFor(session, hostBus)).ownPlanProblem(),
      taskStatuses: async (threadIds) => {
        const chats = await piChatsFor(session, hostBus);
        const { agents } = await chats.agents(agent.conversationId);
        const statuses = new Map<string, TaskStatusHere>(
          agents.map((task) => [task.threadId, task.waitingFor ? "waiting" : UPKEEP_STATUS[task.status]] as const),
        );
        for (const threadId of threadIds) {
          if (statuses.has(threadId)) continue;
          const here = await chats.agentStatus(threadId).catch(() => undefined);
          if (here) statuses.set(threadId, here.status === "running" || here.status === "waiting" ? here.status : "finished");
        }
        return statuses;
      },
      start: async (brief) =>
        await (await piChatsFor(session, hostBus)).startAgent(agent.conversationId, {
          key: `upkeep:cleanup:${crypto.randomUUID()}`,
          ...brief,
          ownPlan: true,
        }),
      log: (event, data) => console.info(`[${event}]`, data ?? {}),
    },
    agent,
  );

export const piChatsFor = (
  session: OpenSession,
  hostBus: HostBus.Interface,
): Promise<DesktopChats> => {
  let chats = chatsBySession.get(session);
  if (chats) return chats;
  let signer: ReturnType<typeof createRemoteDeviceSigner> | undefined;
  chats = Promise.all([
    import("@stella/agent/host/desktop-chats"),
    import("../../kernel/model-routing.js"),
    import("../../kernel/integrations/claude-code-agent-runtime.js"),
    import("./claude-code-engine.js").then(({ claudeCodeEngineFor }) => claudeCodeEngineFor(session)),
    import("@stella/agent/host/desktop-execution"),
    import("../../kernel/model-runtime.js"),
    import("./antigravity-cli-engine.js").then(async (module) => ({ module, engine: await module.antigravityCliEngineFor(session) })),
  ]).then(([{ desktopChats }, { resolveDirectLlmRoute }, { getClaudeCodeAgentModelId }, claudeCodeEngine, { httpDevices }, { modelRuntime }, antigravity]) =>
    desktopChats({
      dataDir: session.config.get().stellaDataDirPath,
      placementSettled: () => placementReconciled(RESTART_NOTE_WAIT_MS),
      deviceId: session.config.deviceId,
      computerName: os.hostname().trim().slice(0, 96) || "this computer",
      workspace: os.homedir(),
      siteAuth: () => session.runnerCell.get()?.getStellaSiteAuth() ?? null,
      trialSite: () => session.runnerCell.get()?.getStellaTrialSite() ?? null,
      memoryEnabled: () => loadLocalPreferences(session.config.get().stellaDataDirPath).memoryEnabled,
      executionContext: async () => await session.runnerCell.get()?.loadExecutionContext(),
      stellaModel: () => {
        const dataDir = session.config.get().stellaDataDirPath;
        return getAgentRuntimeEngine(dataDir) === "claude_code_local"
          ? getClaudeCodeAgentModelId(dataDir, undefined, "orchestrator")
          : getModelOverride(dataDir, "orchestrator");
      },
      claudeCodeEngine,
      claudeCodeProblem: async () => {
        const { checkClaudeCodeAuth } = await import("../../kernel/integrations/claude-code-session-runtime.js");
        const auth = await checkClaudeCodeAuth();
        return auth.status === "ok" ? undefined : auth.message;
      },
      antigravityCliEngine: antigravity.engine,
      antigravityCliProblem: async () => antigravity.module.antigravityCliProblemFor(session),
      shellEnv: (target) => session.runnerCell.get()?.piTools.shellEnvironment(target),
      credentials: {
        apiKey: (provider) => getAccessibleLocalLlmApiKey(session.config.get().stellaDataDirPath, provider),
        oauthToken: (provider) => getAccessibleLocalLlmOAuthApiKey(session.config.get().stellaDataDirPath, provider),
      },
      resolveDirectModel: (reference) =>
        resolveDirectLlmRoute({ stellaAppDir: session.config.get().stellaDataDirPath, modelName: reference }),
      listedModel: (provider, modelId) =>
        modelRuntime.getModel(provider, modelId) ?? modelRuntime.getModel(provider, modelId.replace(/\./g, "-")),
      thinkingLevel: () => getReasoningEffort(session.config.get().stellaDataDirPath, "orchestrator"),
      refreshAuthToken: async () => {
        const result = (await hostBus.request(
          METHOD_NAMES.HOST_RUNTIME_AUTH_REFRESH,
          { source: "stella_provider" },
          { retryOnDisconnect: true, timeoutMs: REQUEST_BUDGET_MS.call },
        )) as { authenticated?: boolean; token?: string } | null;
        return result?.authenticated ? (result.token ?? null) : null;
      },
      getDeviceSigner: () => {
        const pending =
          signer ??
          createRemoteDeviceSigner((input) =>
            hostBus.request(HOST_DEVICE_SIGNING_METHOD, { input }, { retryOnDisconnect: true }),
          );
        signer = pending;
        void pending.catch(() => {
          if (signer === pending) signer = undefined;
        });
        return pending;
      },
      tools: (conversationId) => ({
        specs: (role) => session.runnerCell.get()?.piTools.specs(role) ?? [],
        readsImages: true,
        run: async (call, context, onHeld) => {
          const runner = session.runnerCell.get();
          if (!runner) throw new Error("Stella's runtime is restarting; try again.");
          const result = await runner.piTools.run({
            agentType: call.role,
            name: call.name,
            callId: call.callId,
            args: call.args,
            conversationId,
            ...(call.threadId ? { agentId: call.threadId } : {}),
            ...(call.cwd ? { cwd: call.cwd } : {}),
            ...(call.withheld ? { withheld: call.withheld } : {}),
            ...(context.abortSignal ? { signal: context.abortSignal } : {}),
            ...(onHeld ? { onHeld } : {}),
          });
          return {
            content: result.content,
            details: result.details,
            ...(result.isError ? { isError: true } : {}),
          };
        },
      }),
      localSessions: () =>
        session.storage.runtimeStore.chat
          .listConversationSummaries({ limit: AGENT_DIRECTORY_SESSIONS })
          .conversations.map(({ conversationId, title, updatedAt }) => ({ conversationId, title, updatedAt })),
      agentThreads: {
        directory: async (conversationId, threadIds) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) throw new Error("Not signed in to Stella.");
          return await runner.agentThreads.directory(conversationId, threadIds);
        },
        message: async (args) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) throw new Error("Sign in to Stella to message agents and sessions in the cloud.");
          return await runner.agentThreads.message(args);
        },
        stop: async (args) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) throw new Error("Sign in to Stella to stop agents running in the cloud or on your other devices.");
          return await runner.agentThreads.stop(args);
        },
        note: async (args) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) throw new Error("Sign in to Stella to send Stella a note from an agent.");
          await runner.agentThreads.note(args);
        },
        move: async (args) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) throw new Error("Sign in to Stella to move agents to the cloud or your other computers.");
          return await runner.agentThreads.move(args);
        },
        settleMove: async (args) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) throw new Error("Sign in to Stella to settle an agent's move.");
          return await runner.agentThreads.settleMove(args);
        },
      },
      usageLimits: {
        note: async (args) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) return;
          await runner.usageLimits.note(args);
        },
        resume: async (args) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) throw new Error("Sign in to Stella to resume work paused in the cloud or on your other devices.");
          return await runner.usageLimits.resume(args);
        },
      },
      signInAlert: async (args) => {
        const runner = session.runnerCell.get();
        if (!runner?.getStellaSiteAuth()) return;
        await runner.signInAlert(args);
      },
      simulateSafeguardBlocks: process.env.STELLA_DEV_HARNESS === "1",
      ...(handoffAtTokens !== undefined ? { handoffAtTokens } : {}),
      safeguards: {
        resolve: async (args) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) throw new Error("Sign in to Stella to change this conversation.");
          return await runner.safeguards.resolve(args);
        },
      },
      setStellaModel: (pick) => {
        const dataDir = session.config.get().stellaDataDirPath;
        updateLocalModelPreferences(dataDir, (current) => conversationModelPatch(current, pick));
      },
      agentLogs: {
        append: async (args) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) throw new Error("Not signed in to Stella.");
          return await runner.agentLogs.append(args);
        },
        read: async (args) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) throw new Error("Not signed in to Stella.");
          return await runner.agentLogs.read(args);
        },
      },
      agentHandoff: async (args) => {
        const runner = session.runnerCell.get();
        if (!runner?.getStellaSiteAuth()) throw new Error("Sign in to Stella to move agents to your other computers.");
        return await runner.agentThreads.handoff(args);
      },
      agentSettleMove: async (args) => {
        const runner = session.runnerCell.get();
        if (!runner?.getStellaSiteAuth()) throw new Error("Sign in to Stella to settle an agent's move.");
        return await runner.agentThreads.settleMove(args);
      },
      flushClaudeSessions: async () => {
        await session.runnerCell.get()?.flushClaudeSessionSync(15_000);
      },
      account: () => {
        const auth = session.runnerCell.get()?.getStellaSiteAuth();
        return auth ? tokenSubject(auth.authToken) : null;
      },
      journal: (conversationId) =>
        conversationId.startsWith("local_")
          ? localJournalsFor(session, hostBus).journal(conversationId)
          : cloudJournalFor(session, conversationId),
      cloudThreads: (conversationId) => cloudAgentThreadsFor(session, conversationId),
      deviceAgents: (conversationId) => deviceAgentThreadsFor(session, conversationId),
      devices: (conversationId) =>
        httpDevices(
          conversationId,
          () => session.runnerCell.get()?.getStellaSiteAuth(),
          () => session.runnerCell.get()?.pushedDevices(),
        ),
      brain: (conversationId) => brainFor(session, hostBus, conversationId),
      agentRunEnded: ({ conversationId, threadId, interrupted, waiting, finished, report }) => {
        const runner = session.runnerCell.get();
        if (!runner) return;
        runner.piTools.agentBrowserEnded(threadId, waiting, report);
        void runner.piTools
          .releaseAgentComputerUse(threadId)
          .catch((error) => console.warn("[pi-chat] stopping the agent's computer-use helper failed", error));
        // A finished task isn't woken by what it left running (that keeps running); a later turn still hears how it ended.
        if (finished && !interrupted) {
          runner.backgroundExits.disarm({ conversationId, agentId: threadId });
          return;
        }
        const sessionIds = runner.backgroundExits
          .untold(threadId)
          .filter((shell) => waiting || !shell.stoppedWithTask)
          .map((shell) => shell.sessionId);
        if (sessionIds.length === 0) return;
        runner.backgroundExits.arm({ conversationId, agentId: threadId, sessionIds, ...(interrupted ? { interrupted: true } : {}) });
      },
      endAgentShells: async (threadId) =>
        (await session.runnerCell.get()?.backgroundExits.endAgentSessions(threadId)) ?? 0,
      endedCommands: async (threadId) => await session.runnerCell.get()?.backgroundExits.takeEnded(threadId),
      runningCommands: async (threadId) =>
        (session.runnerCell.get()?.runningTaskShells() ?? [])
          .filter((shell) => shell.agentId === threadId)
          .map((shell) => ({ id: shell.sessionId, command: shell.command.slice(0, HANDOFF_COMMAND_MAX_CHARS) })),
      wakeSources: (threadId) => taskWakeSources(session, hostBus, threadId),
      startedWakeSince: (threadId, since) => taskStartedWakeSince(session, hostBus, threadId, since),
      agentStarted: (agent) => {
        session.runnerCell.get()?.backgroundExits.disarm({ conversationId: agent.conversationId, agentId: agent.threadId });
        session.runnerCell.get()?.piTools.agentBrowserStarted(agent.threadId);
        if (agent.attempt === 1) void computerCleanupAfter(session, hostBus, agent);
        if (agent.conversationId.startsWith("local_")) return;
        void (async () => {
          const runner = session.runnerCell.get();
          if (!runner) return;
          await runner.computerAgents.start({
            agentId: agent.threadId,
            conversationId: agent.conversationId,
            description: agent.description,
            agentType: "general",
            attemptGeneration: agent.attempt,
            ownerGeneration: await runner.cloudJournal.ownerGeneration(),
            ...(agent.parentThreadId ? { parentAgentId: agent.parentThreadId } : {}),
          });
        })().catch((error) => console.warn("[pi-chat] computer thread start failed", error));
      },
      agentRecord: (record) => {
        if (record.conversationId.startsWith("local_")) return;
        void (async () => {
          const runner = session.runnerCell.get();
          if (!runner) return;
          await runner.computerAgents.complete({
            agentId: record.threadId,
            attemptGeneration: record.attempt,
            // A finished end can be settled as a chat opens, before this device's cloud sign-in is ready.
            ownerGeneration: await ownerGenerationOf(runner, record.kind === "finished"),
            ...computerAgentEnd(record),
          });
        })().catch((error) => console.warn(`[pi-chat] computer thread ${record.kind} record failed`, error));
      },      localLog: (conversationId) =>
        conversationId.startsWith("local_") ? piLocalLog(session, conversationId) : undefined,
      emit: (payload) => {
        hostBus.notify(NOTIFICATION_NAMES.PI_CHAT_EVENTS, payload);
        noteLocalChatEvents(session, hostBus, chatsBySession.get(session), payload.conversationId);
      },
      report: (error) => console.error("[pi-chat]", error),
    }),
  );
  void chats.then(
    (loaded) => {
      if (chatsBySession.get(session) === chats) loadedBySession.set(session, loaded);
    },
    () => chatsBySession.delete(session),
  );
  chatsBySession.set(session, chats);
  return chats;
};

export const piBackgroundExitTarget = (
  session: OpenSession,
  hostBus: HostBus.Interface,
): import("../../kernel/runner/types.js").BackgroundExitTarget => ({
  status: async (agentId) => (await (await piChatsFor(session, hostBus)).agentStatus(agentId))?.status ?? "canceled",
  deliver: async ({ agentId, eventId, text }) =>
    (await (await piChatsFor(session, hostBus)).deliverAgentMessage(agentId, text, eventId)) !== "not_found",
});

export const resumePiChats = async (
  session: OpenSession,
  hostBus: HostBus.Interface,
): Promise<void> => {
  const stoppedClaudeCode = takeStoppedClaudeCodeBackground(session.config.get().stellaDataDirPath);
  const stoppedShells = existsSync(pausedShellsFile(session));
  const file = path.join(session.config.get().stellaDataDirPath, "agent", "active.json");
  let active = false;
  try {
    const ids = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as unknown) : [];
    active = Array.isArray(ids) && ids.length > 0;
  } catch {
    active = false;
  }
  if (!active && !stoppedShells && stoppedClaudeCode.length === 0) return;
  const chats = await piChatsFor(session, hostBus);
  const at = Date.now();
  const resumed = active ? await chats.resumeActive() : [];
  const reconciledHere = placementReconciled(RESTART_NOTE_WAIT_MS);
  void reconciledHere
    .then(() => tellTasksOfStoppedClaudeCodeBackground(stoppedClaudeCode, chats))
    .catch((error: unknown) => console.warn("[pi-chat] telling tasks of stopped Claude Code background work failed", error));
  void reconciledHere
    .then(() => signedIn(session, SIGN_IN_WAIT_MS))
    .then(() =>
      tellTasksOfStoppedShells(session, chats).catch((error: unknown) =>
        console.warn("[pi-chat] telling tasks of stopped background commands failed", error),
      ),
    )
    .then(() =>
      resumed.length === 0
        ? undefined
        : chats.noteRestart(
            resumed,
            { name: os.hostname().trim().slice(0, 96) || "this computer", deviceId: session.config.deviceId },
            at,
          ),
    )
    .catch((error: unknown) => console.warn("[pi-chat] restart note failed", error));
};

const RESTART_NOTE_WAIT_MS = 60_000;

const STELLA_UPDATES_CHECK_MS = 15_000;
/** Asked again this often while an update is news, for conversations whose turns moved elsewhere since. */
const STELLA_UPDATES_RECHECK_MS = 5 * 60_000;
const stellaUpdateWatches = new WeakMap<OpenSession, { cancel(): void }>();

const stopStellaUpdateWatch = (session: OpenSession) => {
  stellaUpdateWatches.get(session)?.cancel();
  stellaUpdateWatches.delete(session);
};

/**
 * Stella's updates on this computer (recorded by the host in `<data>/state/stella-updates.json`) reach the account's
 * conversations whose turns run elsewhere as a hidden note: checked at start and whenever the record changes. Those
 * whose turns run here get theirs with their next input, signed in or not.
 */
export const watchStellaUpdates = (session: OpenSession, hostBus: HostBus.Interface): void => {
  if (stellaUpdateWatches.has(session)) return;
  const file = path.join(session.config.get().stellaDataDirPath, "state", STELLA_UPDATES_FILE);
  let told = "";
  let toldAt = 0;
  let timer: { cancel(): void } | undefined;
  let stopped = false;
  const check = async () => {
    let signature: string;
    try {
      const info = statSync(file);
      signature = `${info.mtimeMs}:${info.size}`;
    } catch {
      return;
    }
    if (signature === told && steadyNow() - toldAt < STELLA_UPDATES_RECHECK_MS) return;
    if (!session.runnerCell.get()?.getStellaSiteAuth()) return;
    const complete = await (await piChatsFor(session, hostBus)).noteStellaUpdates();
    told = complete ? signature : "";
    toldAt = steadyNow();
  };
  const next = (delayMs: number) => {
    timer = forkDelayed(delayMs, () => {
      void check()
        .catch((error: unknown) => console.warn("[pi-chat] noting Stella's updates failed", error))
        .finally(() => {
          if (!stopped) next(STELLA_UPDATES_CHECK_MS);
        });
    });
  };
  stellaUpdateWatches.set(session, {
    cancel: () => {
      stopped = true;
      timer?.cancel();
    },
  });
  next(0);
};
const SIGN_IN_WAIT_MS = 10 * 60_000;

const signedIn = async (session: OpenSession, maxMs: number): Promise<void> => {
  const until = performance.now() + maxMs;
  while (!session.runnerCell.get()?.getStellaSiteAuth() && performance.now() < until) {
    await sleepMs(2_000);
  }
};

const tellTasksOfStoppedShells = async (
  session: OpenSession,
  chats: Awaited<ReturnType<typeof piChatsFor>>,
): Promise<void> => {
  const file = pausedShellsFile(session);
  if (!existsSync(file)) return;
  const saved = JSON.parse(readFileSync(file, "utf8")) as {
    stoppedAt?: number;
    shells?: Array<{ sessionId: string; command: string; cwd: string; startedAt: number; agentId: string }>;
    ended?: EndedUntold[];
  };
  const ending = crashEndings.get(session);
  crashEndings.delete(session);
  const stillRunning = (await ending?.catch(() => new Set<string>())) ?? new Set<string>();
  const byAgent = new Map<string, NonNullable<typeof saved.shells>>();
  for (const shell of saved.shells ?? []) byAgent.set(shell.agentId, [...(byAgent.get(shell.agentId) ?? []), shell]);
  const endedByAgent = new Map<string, EndedUntold[]>();
  // A command the quit itself ended is listed as stopped, not as finished.
  const stopped = new Set((saved.shells ?? []).map((shell) => shell.sessionId));
  for (const exit of saved.ended ?? []) {
    if (stopped.has(exit.sessionId)) continue;
    endedByAgent.set(exit.agentId, [...(endedByAgent.get(exit.agentId) ?? []), exit]);
  }
  for (const agentId of endedByAgent.keys()) if (!byAgent.has(agentId)) byAgent.set(agentId, []);
  const describeEnded = (exit: EndedUntold) =>
    [
      `- \`${exit.command}\` (cwd: ${exit.cwd}) ${exit.exitCode === 0 ? "succeeded" : exit.exitCode === null ? "ended without an exit code" : `failed with exit code ${exit.exitCode}`} before the restart.`,
      ...(exit.output.trim() ? ["", exit.output.trim(), ""] : []),
    ].join("\n");
  const told = new Set<string>();
  for (const [agentId, shells] of byAgent) {
    const ended = endedByAgent.get(agentId) ?? [];
    const text = [
      shells.length > 0
        ? "[wake: Stella restarted on this computer (an update, restart, quit or crash), and that stopped background work you had started before it finished, so it will not report.]"
        : "[wake: Stella restarted on this computer (an update, restart, quit or crash) before you were told how background work you had started ended.]",
      ...(ended.length > 0 ? ["", "Finished before the restart:", ...ended.map(describeEnded)] : []),
      ...(shells.length > 0 ? ["", "Stopped by the restart, so it did not finish:"] : []),
      ...shells.map(
        (shell) =>
          `- \`${shell.command}\` (cwd: ${shell.cwd}, session ${shell.sessionId})${
            stillRunning.has(shell.sessionId)
              ? ": Stella could not end it, so it may still be running, but its output and exit can no longer reach you"
              : ""
          }`,
      ),
      "",
      shells.length > 0
        ? "If you were working, you have picked up where you were. If you were waiting on one of them, check directly whether what it was for has happened. Start again any you still need (a code cell's variables are gone too); their earlier sessions and output are gone."
        : "Carry on from these results.",
    ].join("\n");
    await chats.deliverAgentMessage(agentId, text, `restart-shells:${saved.stoppedAt ?? 0}:${agentId}`).then(
      () => {
        for (const shell of shells) told.add(shell.sessionId);
        for (const exit of ended) told.add(exit.sessionId);
      },
      (error: unknown) => {
        // Kept for the next resume (the same delivery id, so a task is told once), whoever runs it.
        console.warn("[pi-chat] telling a task of its stopped commands failed", error);
      },
    );
  }
  // Drop only what reached its task, re-reading the record so anything added meanwhile stays.
  try {
    const now = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as typeof saved) : {};
    const left = {
      stoppedAt: now.stoppedAt ?? saved.stoppedAt,
      shells: (now.shells ?? []).filter((shell) => !told.has(shell.sessionId)),
      ended: (now.ended ?? []).filter((exit) => !told.has(exit.sessionId)),
    };
    if (left.shells.length === 0 && left.ended.length === 0) rmSync(file, { force: true });
    else {
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(left));
      renameSync(tmp, file);
    }
  } catch (error) {
    console.warn("[pi-chat] updating the stopped commands record failed", error);
  }
};
const WAKE_SOURCE_LIST_MS = 15_000;

const taskWakeSources = async (session: OpenSession, hostBus: HostBus.Interface, threadId: string): Promise<string[]> => {
  const clip = (text: string) => {
    const line = text.replace(/\s+/g, " ").trim();
    return line.length > 100 ? `${line.slice(0, 100)}…` : line;
  };
  const found: string[] = [];
  for (const shell of session.runnerCell.get()?.runningTaskShells() ?? []) {
    if (shell.agentId === threadId) found.push(`your background command \`${clip(shell.command)}\``);
  }
  for (const shell of session.runnerCell.get()?.backgroundExits.untold(threadId) ?? []) {
    if (shell.ended) found.push(`your background command \`${clip(shell.command)}\`, which just ended`);
  }
  for (const task of claudeCodeBackgroundOf(threadId)) {
    found.push(`your ${/monitor/i.test(task.kind ?? "") ? "monitor" : "background command"} "${clip(task.description)}"`);
  }
  const listed = await listWakeJobs(hostBus);
  let aimed = false;
  for (const job of listed?.jobs ?? []) {
    const payload = job.payload;
    if (!job.enabled || (payload.kind !== "task" && payload.kind !== "watch") || payload.threadId !== threadId) continue;
    aimed = true;
    found.push(scheduleWaker(job.name, job.nextRunAtMs));
  }
  if (!aimed && !listed?.complete) {
    found.push(UNLISTED_SCHEDULES_WAKER);
    recheckOnceListed(session, hostBus, threadId);
  }
  return found;
};

/** Whether the task started something that can wake it (a background command, monitor or schedule) at or after `since`. */
const taskStartedWakeSince = async (session: OpenSession, hostBus: HostBus.Interface, threadId: string, since: number): Promise<boolean> => {
  const runner = session.runnerCell.get();
  if (runner?.runningTaskShells().some((shell) => shell.agentId === threadId && shell.startedAt >= since)) return true;
  if (runner?.backgroundExits.untold(threadId).some((shell) => shell.startedAt >= since)) return true;
  if (claudeCodeBackgroundStartedSince(threadId, since)) return true;
  const listed = await listWakeJobs(hostBus);
  return (listed?.jobs ?? []).some(
    (job) =>
      job.enabled &&
      (job.payload.kind === "task" || job.payload.kind === "watch") &&
      job.payload.threadId === threadId &&
      job.createdAt >= since,
  );
};

const listWakeJobs = async (hostBus: HostBus.Interface): Promise<{ jobs: LocalCronJobRecord[]; complete: boolean } | undefined> =>
  (await hostBus
    .request(METHOD_NAMES.INTERNAL_SCHEDULE_LIST_WAKE_JOBS, undefined, { timeoutMs: WAKE_SOURCE_LIST_MS })
    .catch(() => undefined)) as { jobs: LocalCronJobRecord[]; complete: boolean } | undefined;

const RECHECK_EVERY_MS = 60_000;
const RECHECK_FOR_MS = 24 * 60 * 60_000;
const unlistedWaits = new WeakMap<OpenSession, { threads: Map<string, number>; running: boolean }>();

const recheckOnceListed = (session: OpenSession, hostBus: HostBus.Interface, threadId: string): void => {
  let state = unlistedWaits.get(session);
  if (!state) {
    state = { threads: new Map(), running: false };
    unlistedWaits.set(session, state);
  }
  if (!state.threads.has(threadId)) state.threads.set(threadId, steadyNow());
  if (state.running) return;
  state.running = true;
  const pending = state;
  void (async () => {
    try {
      while (pending.threads.size > 0) {
        await sleepMs(RECHECK_EVERY_MS);
        for (const [id, since] of pending.threads) if (steadyNow() - since > RECHECK_FOR_MS) pending.threads.delete(id);
        if (!(await listWakeJobs(hostBus))?.complete) continue;
        const chats = await piChatsFor(session, hostBus);
        for (const id of [...pending.threads.keys()]) {
          const outcome = await chats.recheckWaiting(id).catch((error: unknown) => {
            console.warn("[pi-chat] checking a waiting task again failed", { threadId: id, error });
            return "unknown" as const;
          });
          if (outcome !== "unknown") pending.threads.delete(id);
          console.info("[pi-chat] checked a waiting task again once its schedules could be listed", { threadId: id, outcome });
        }
      }
    } finally {
      pending.running = false;
    }
  })();
};

const tellTasksOfStoppedClaudeCodeBackground = async (
  stopped: readonly StoppedClaudeCodeBackground[],
  chats: Awaited<ReturnType<typeof piChatsFor>>,
): Promise<void> => {
  const byThread = new Map<string, StoppedClaudeCodeBackground[]>();
  for (const entry of stopped) byThread.set(entry.threadId, [...(byThread.get(entry.threadId) ?? []), entry]);
  for (const [threadId, entries] of byThread) {
    const tasks = entries.flatMap((entry) => entry.tasks);
    const text = [
      "[wake: Stella restarted on this computer (an update, restart, quit or crash), and that stopped background work you had left running before it finished, so it will not report.]",
      "",
      ...tasks.map((task) => `- ${/monitor/i.test(task.kind ?? "") ? "Monitor" : "Background command"} "${task.description}"`),
      "",
      "You were resumed for this. If you were waiting on it, check directly whether what it was for has happened; if you still need to wait, start it again or schedule a check aimed at you.",
    ].join("\n");
    const at = Math.max(...entries.map((entry) => entry.at));
    const outcome = await chats
      .deliverAgentMessage(threadId, text, `restart-shells:claude-code:${at}:${threadId}`)
      .catch((error: unknown) => {
        console.warn("[pi-chat] telling a task of its stopped Claude Code background work failed", error);
        return undefined;
      });
    console.info("[pi-chat] told a task the restart stopped its Claude Code background work", { threadId, tasks: tasks.length, outcome });
  }
};

const reconciled = { done: false, wake: new Set<() => void>() };

export const markPlacementReconciled = (): void => {
  reconciled.done = true;
  for (const wake of reconciled.wake) wake();
  reconciled.wake.clear();
};

const placementReconciled = (maxMs: number): Promise<void> => {
  const state = reconciled;
  if (state.done) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = forkDelayed(maxMs, done);
    function done() {
      timer.cancel();
      state.wake.delete(done);
      resolve();
    }
    state.wake.add(done);
  });
};

const piAgentStanding = async (
  session: OpenSession,
  hostBus: HostBus.Interface,
  threadId: string,
): Promise<import("../../kernel/runner/computer-agent-reconcile.js").ComputerAgentStanding | "missing" | undefined> => {
  const file = path.join(session.config.get().stellaDataDirPath, "agent", "threads.json");
  if (!existsSync(file)) return "missing";
  try {
    const index = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (typeof index[threadId] !== "string") return "missing";
  } catch {
    return undefined;
  }
  const status = await (await piChatsFor(session, hostBus)).agentStatus(threadId);
  if (!status) return "missing";
  return {
    status: status.status,
    attempt: status.attempt,
    ...(status.status === "canceled" ? { error: AGENT_STOPPED_REASON } : status.status === "error" && status.error ? { error: status.error } : {}),
    ...(status.lastText ? { lastText: status.lastText } : {}),
    ...(status.waitingFor ? { waitingFor: status.waitingFor } : {}),
  };
};

const reconciling = new WeakMap<OpenSession, Promise<void>>();

export const reconcileComputerAgents = (
  session: OpenSession,
  hostBus: HostBus.Interface,
): Promise<void> => {
  const pending = reconciling.get(session);
  if (pending) return pending;
  const run = (async () => {
    const runner = session.runnerCell.get();
    if (!runner) return;
    const { settled } = await runner.computerAgents.reconcile((threadId) =>
      piAgentStanding(session, hostBus, threadId),
    );
    if (settled.length > 0) {
      console.info("[runtime-worker] settled agents no longer running here:", settled.join(", "));
    }
  })().finally(() => reconciling.delete(session));
  reconciling.set(session, run);
  return run;
};

/** A turn sent from elsewhere (placed through the cloud, or from a paired device) as this computer's prompt. */
const placedContent = async (
  session: OpenSession,
  run: {
    conversationId: string;
    userPrompt: string;
    requestId: string;
    attachments?: RuntimeChatPayload["attachments"];
    context?: unknown;
    scheduled?: boolean;
    handoff?: boolean;
  },
) => {
  const requestId = run.requestId;
  const payload: RuntimeChatPayload = {
    conversationId: run.conversationId,
    userPrompt: run.userPrompt,
    userMessageEventId: requestId,
    platform: process.platform,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...(run.attachments?.length ? { attachments: run.attachments } : {}),
  };
  const prepared = await prepareChatInput(payload, {
    stellaDataDirPath: session.config.get().stellaDataDirPath,
    resolveImageTarget: async () => (await session.runnerCell.get()?.resolveImageTarget(undefined)) ?? undefined,
  });
  const content = piUserContent(payload, prepared);
  const context = run.context === undefined ? null : parseCloudTurnContext(run.context);
  if (context?.text) {
    const [first] = content;
    const placeholderOnly =
      content.length === 1 && first?.type === "text" && first.stella?.hidden && first.text === "(empty message)";
    const part = { type: "text" as const, text: context.text, stella: { hidden: true as const } };
    if (placeholderOnly) content[0] = { ...part, stella: { ...first.stella, ...part.stella } };
    else content.push(part);
  }
  if (context?.display) {
    const first = content[0]!;
    const display = first.stella?.display;
    content[0] = {
      ...first,
      stella: { ...first.stella, display: { ...display, context: { ...display?.context, ...context.display } } },
    } as typeof first;
  }
  content[0] = { ...content[0]!, stella: { ...content[0]!.stella, clientMsgId: requestId } } as typeof content[number];
  if (run.scheduled || run.handoff) {
    for (const [index, part] of content.entries()) {
      if (part.type !== "text") continue;
      content[index] = {
        ...part,
        stella: { ...part.stella, hidden: true, ...(run.scheduled ? { source: "schedule" } : {}) },
      } as typeof part;
    }
  }
  return content;
};

/**
 * Paired devices' messages being taken now, per session, by chat and message id, and those a device
 * withdrew while this runtime ran: an offer still being taken checks it last, right before submitting.
 */
type DeviceTurns = { admitting: Map<string, Promise<unknown>>; withdrawn: Set<string> };
const deviceTurnsBySession = new WeakMap<OpenSession, DeviceTurns>();
/** How many withdrawn ids are remembered: a withdrawal races an offer within moments, not days. */
const DEVICE_TURN_MEMORY = 2_000;

const deviceTurnsOf = (session: OpenSession): DeviceTurns => {
  let known = deviceTurnsBySession.get(session);
  if (!known) deviceTurnsBySession.set(session, (known = { admitting: new Map(), withdrawn: new Set() }));
  return known;
};

const deviceTurnKey = (conversationId: string, clientMsgId: string) => `${conversationId}\0${clientMsgId}`;

const rememberDeviceTurn = (set: Set<string>, key: string): void => {
  set.delete(key);
  set.add(key);
  for (const oldest of set) {
    if (set.size <= DEVICE_TURN_MEMORY) break;
    set.delete(oldest);
  }
};

const WITHDRAWN_TURN = "This message was withdrawn on the device that sent it.";

/** A paired device's message into one of this computer's own chats: it runs here, as a cloud-placed one does. */
export const piJournalTurn = async (
  session: OpenSession,
  hostBus: HostBus.Interface,
  turn: Extract<PiJournalRequest, { op: "journal.turn" }>,
) => {
  if (!turn.conversationId.startsWith("local_")) throw new Error("Only a chat kept on this computer takes messages over the device link.");
  if (!CLIENT_MSG_ID_PATTERN.test(turn.clientMsgId)) throw new Error("Bad message id.");
  const turns = deviceTurnsOf(session);
  const key = deviceTurnKey(turn.conversationId, turn.clientMsgId);
  // One admission of a message at a time: an offer that comes again while the first is still being
  // taken waits for it, then finds it taken, rather than both checking before either submits.
  const earlier = turns.admitting.get(key);
  const admission = (async () => {
    await earlier?.catch(() => undefined);
    const chats = await piChatsFor(session, hostBus);
    const journaled = (await chats.request({ op: "journaled", conversationId: turn.conversationId, requestId: turn.clientMsgId })) as {
      journaled?: boolean;
    };
    if (journaled.journaled) return { accepted: true as const, replayed: true };
    const content = await placedContent(session, {
      conversationId: turn.conversationId,
      userPrompt: turn.prompt,
      requestId: turn.clientMsgId,
      ...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
      ...(turn.context ? { context: turn.context } : {}),
    });
    // Checked last, right before it's taken: a withdrawal that came in meanwhile wins.
    if (turns.withdrawn.has(key)) throw new Error(WITHDRAWN_TURN);
    const submitted = await chats.submit(turn.conversationId, turn.clientMsgId, content, {
      ...(turn.locale ? { locale: turn.locale } : {}),
      ...(turn.timezone ? { timezone: turn.timezone } : {}),
    });
    if ("withdrawn" in submitted) throw new Error(WITHDRAWN_TURN);
    return { accepted: true as const, replayed: "replayed" in submitted };
  })();
  turns.admitting.set(key, admission);
  try {
    return await admission;
  } finally {
    if (turns.admitting.get(key) === admission) turns.admitting.delete(key);
  }
};

/**
 * A paired device stopped a message it offered without hearing back. Once any offer of it still being
 * taken settles, the chat's own record of that message answers, and acts on exactly it: never taken
 * (and now never will be), withdrawn from the queue, its turn stopped, or that turn had already ended.
 */
export const piJournalWithdraw = async (
  session: OpenSession,
  hostBus: HostBus.Interface,
  request: Extract<PiJournalRequest, { op: "journal.withdraw" }>,
): Promise<P2pTurnWithdrawn> => {
  if (!request.conversationId.startsWith("local_")) throw new Error("Only a chat kept on this computer takes messages over the device link.");
  if (!CLIENT_MSG_ID_PATTERN.test(request.clientMsgId)) throw new Error("Bad message id.");
  const turns = deviceTurnsOf(session);
  const key = deviceTurnKey(request.conversationId, request.clientMsgId);
  rememberDeviceTurn(turns.withdrawn, key);
  await turns.admitting.get(key)?.catch(() => undefined);
  const chats = await piChatsFor(session, hostBus);
  return await chats.withdraw(request.conversationId, request.clientMsgId);
};

export const piPlacedChat = async (
  session: OpenSession,
  hostBus: HostBus.Interface,
  run: {
    conversationId: string;
    userPrompt: string;
    placementRunId: string;
    userMessageEventId?: string;
    attachments?: RuntimeChatPayload["attachments"];
    context?: unknown;
    scheduled?: boolean;
    handoff?: boolean;
    model?: string;
    failover?: boolean;
    brainEpoch?: number;
  },
) => {
  const chats = await piChatsFor(session, hostBus);
  const requestId = run.userMessageEventId || `placement:${run.placementRunId}`;
  const content = await placedContent(session, { ...run, requestId });
  const canceled = piPlacementCanceled(session, "chat", run.placementRunId);
  if (canceled) return { status: "error" as const, finalText: "" as const, error: canceled };
  return await chats.automation(run.conversationId, {
    requestId,
    prompt: run.userPrompt,
    content,
    visible: true,
    ...(run.scheduled ? { background: true } : {}),
    ...(run.scheduled || run.handoff ? {} : { steers: true }),
    placementRunId: run.placementRunId,
    ...(run.handoff && run.model ? { model: run.model } : {}),
    ...(run.failover ? { failover: true } : {}),
    ...(run.failover && run.brainEpoch !== undefined ? { brainEpoch: run.brainEpoch } : {}),
  });
};

export const piDeliverAgentMessage = async (
  session: OpenSession,
  hostBus: HostBus.Interface,
  message: { threadId: string; text: string; messageId: string; sender?: "user" | "starter" | "other" },
) =>
  (await piChatsFor(session, hostBus)).deliverAgentMessage(message.threadId, message.text, message.messageId, message.sender);

export const piStopAgent = async (session: OpenSession, hostBus: HostBus.Interface, threadId: string, stopKey?: string) =>
  await (await piChatsFor(session, hostBus)).stopAgent(threadId, stopKey);

export const piAgentHistory = async (
  session: OpenSession,
  hostBus: HostBus.Interface,
  request: { conversationId: string; threadId: string; args: Record<string, unknown> },
): Promise<unknown> =>
  await (await piChatsFor(session, hostBus)).agentHistory(request.conversationId, request.threadId, request.args);

export const piDeliverReport = async (
  session: OpenSession,
  hostBus: HostBus.Interface,
  report: Parameters<PiReportDelivery>[0],
): Promise<void> =>
  await (await piChatsFor(session, hostBus)).deliverReport(report.conversationId, {
    requestId: report.requestId,
    text: report.text,
    ...(report.agentReport ? { agentReport: report.agentReport } : {}),
    ...(report.untilPlaced ? { untilPlaced: true as const } : {}),
  });

export const piPlacementCanceled = (
  session: OpenSession,
  kind: PlacementLocalExecutionKind,
  executionId: string,
): string | null => getPlacementCancellation({ store: session.storage.runtimeStore.chat, kind, executionId });

const persistPiCancel = (
  session: OpenSession,
  kind: PlacementLocalExecutionKind,
  executionId: string,
  reason?: string,
) => persistPlacementCancellation({ store: session.storage.runtimeStore.chat, kind, executionId, ...(reason ? { reason } : {}) });

export const cancelPiPlacement = async (session: OpenSession, placementRunId: string, reason?: string): Promise<boolean> => {
  persistPiCancel(session, "chat", placementRunId, reason);
  const chats = await chatsBySession.get(session)?.catch(() => undefined);
  await chats?.cancelPlacement(placementRunId);
  return true;
};

export const cancelPiPlacedAgent = async (
  session: OpenSession,
  cancel: { agentKey: string; runKey: string; reason?: string },
): Promise<boolean> => {
  persistPiCancel(session, "agent", cancel.runKey, cancel.reason);
  const chats = await chatsBySession.get(session)?.catch(() => undefined);
  await chats?.cancelPlacedAgent(cancel.agentKey, cancel.runKey, isAgentStopReason(cancel.reason));
  return true;
};

let p2pContractsModule: Promise<typeof import("@stella/contracts/p2p")> | undefined;
const loadP2pContracts = () => (p2pContractsModule ??= import("@stella/contracts/p2p"));

export const piChatRequest = async (
  session: OpenSession,
  hostBus: HostBus.Interface,
  request: PiChatRequest | PiChatUsageRequest | PiJournalRequest,
): Promise<unknown> => {
  if (request.op === "usage") return await piModelUsage(session.config.get().stellaDataDirPath, request);
  const chats = await piChatsFor(session, hostBus);
  if (request.op === "journal.turn") return await piJournalTurn(session, hostBus, request);
  if (request.op === "journal.withdraw") return await piJournalWithdraw(session, hostBus, request);
  if (
    request.op === "journal.head" ||
    request.op === "journal.range" ||
    request.op === "journal.cancel" ||
    request.op === "journal.watch"
  ) {
    return await localJournalRequest(session, hostBus, chats, request);
  }
  if (request.op !== "submit" || !request.send) return await chats.request(request);
  // A paired computer's chat (`local_p2p-…`) is only ever that computer's: one its device can no
  // longer reach (forgotten, say) must not start running here under its id instead.
  // Loaded here rather than at boot: the device link's contracts stay off the runtime's start path.
  const { isRemoteConversationId } = await loadP2pContracts();
  if (isRemoteConversationId(request.conversationId)) {
    throw new Error("That chat is on another computer; it can't run on this one.");
  }
  const payload: RuntimeChatPayload = {
    ...(request.send as Omit<RuntimeChatPayload, "conversationId" | "userPrompt">),
    conversationId: request.conversationId,
    userPrompt: request.text,
    userMessageEventId: request.requestId,
  };
  const prepared = await prepareChatInput(payload, {
    stellaDataDirPath: session.config.get().stellaDataDirPath,
    resolveImageTarget: async () =>
      (await session.runnerCell.get()?.resolveImageTarget(payload.agentType)) ?? undefined,
  });
  const content = piUserContent(payload, prepared);
  if (CLIENT_MSG_ID_PATTERN.test(request.requestId)) {
    const [first] = content;
    content[0] = { ...first!, stella: { ...first!.stella, clientMsgId: request.requestId } };
  }
  return await chats.submit(request.conversationId, request.requestId, content, {
    ...(payload.locale ? { locale: payload.locale } : {}),
    ...(payload.timezone ? { timezone: payload.timezone } : {}),
    ...(request.send.followSender ? { followSender: true } : {}),
    ...(request.send.followSender && request.send.failover ? { failover: true } : {}),
  });
};
