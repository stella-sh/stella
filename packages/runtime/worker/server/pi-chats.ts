import { steadyNow } from "@stella/contracts/server-clock";
import { parseHandoffTokens } from "@stella/contracts/context-handoff";
import { REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import { AGENT_REPORT_MAX_CHARS, agentReportBody } from "@stella/contracts/backend/agent-reports";
import { AGENT_STOPPED_REASON, isAgentStopReason } from "@stella/contracts/agent-status";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { STELLA_UPDATES_FILE } from "@stella/contracts/stella-updates";
import os from "node:os";
import path from "node:path";
import type { PiChatAgent, PiChatRequest, PiChatUsageRequest, PiCopiedChatsRequest, PiJournalRequest } from "@stella/contracts/pi-chat";
import type { P2pTurnWithdrawn } from "@stella/contracts/p2p";
import {
  METHOD_NAMES,
  NOTIFICATION_NAMES,
  type RuntimeChatPayload,
} from "@stella/contracts/protocol";
import { CLIENT_MSG_ID_PATTERN, parseCloudTurnContext } from "@stella/contracts/turn-plane/turn-start";
import {
  getAgentRuntimeEngine,
  getBackgroundUpkeep,
  getModelOverride,
  getReasoningEffort,
  loadLocalPreferences,
  setBackgroundUpkeep,
  updateLocalModelPreferences,
  conversationModelPatch,
} from "@stella/node-shared/preferences/local-preferences.js";
import { chatGptSignInState } from "@stella/node-shared/storage/chatgpt-profiles.js";
import {
  getAccessibleLocalLlmApiKey,
  getAccessibleLocalLlmOAuthApiKey,
} from "../../kernel/storage/local-llm-credential-access.js";
import {
  getPlacementCancellation,
  persistPlacementCancellation,
  type PlacementLocalExecutionKind,
} from "../../kernel/runner/execution-placement-local-ownership.js";
import type { ShellHandoff } from "../../kernel/tools/shell/keeper.js";
import type { PiReportDelivery, RunnerPublicApi } from "../../kernel/runner/types.js";
import type { AgentRecord } from "@stella/agent/host/desktop-chats";
import type { LocalCronJobRecord } from "@stella/contracts/scheduling";
import { forkDelayed, sleepMs } from "../effect-runtime.js";
import { isTeammateWaker, scheduleWaker, UNLISTED_SCHEDULES_WAKER } from "@stella/contracts/agent-waiting";
import { chatsNeedStart } from "@stella/node-shared/storage/chat-files.js";
import { writePrivateFileSync } from "@stella/node-shared/shared/private-fs.js";
import { runningScheduleScripts } from "../../kernel/shared/schedule-scripts.js";
import { endNotedWindows, endOthersProcesses, othersProcesses } from "../../kernel/shared/task-processes.js";
import { forgetAttachedFile, forgetChatsFile } from "@stella/node-shared/storage/forget-chats.js";
import { pidIsAlive, readProcessCommand, readProcessIdentity } from "@stella/node-shared/shared/process-identity.js";
import { terminateProcessTree } from "@stella/node-shared/shared/process-tree.js";
import { prepareStoredLocalChatPayload } from "../../kernel/storage/local-chat-payload.js";
import { redactSecureValues } from "../../kernel/shared/secure-value-redaction.js";
import { prepareChatInput } from "./chat-input.js";
import { piUserContent } from "./pi-chat-input.js";
import { brainFor } from "./pi-brain.js";
import { claudeSessionSyncSink } from "../../kernel/integrations/claude-code-session-sync-sink.js";
import { cloudJournalFor, noteErasedEpoch } from "./pi-journal.js";
import { wipeDeletedRows } from "../../kernel/storage/maintenance.js";
import { eraseRowsCommand } from "../erase-rows.js";
import { localJournalRequest, localJournalsFor, noteLocalChatEvents } from "./pi-local-journal.js";
import {
  claudeCodeBackgroundOf,
  claudeCodeBackgroundStartedSince,
  keepStoppedClaudeCodeBackground,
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
import {
  heldCleanupConversation,
  noteTaskStarted,
  resumeHeldCleanup,
  type CleanupHost,
  type TaskStatusHere,
} from "../../kernel/upkeep/computer-cleanup.js";
import { maybeCleanDisk, watchDisk, type DiskCleanupHost, type TaskStatus } from "../../kernel/upkeep/disk-cleanup.js";
import type { LocalChatEventRecord } from "@stella/node-shared/storage/shared.js";
import type { OpenSession } from "./sessions.js";
import { tokenSubject } from "../../kernel/runner/backend-session.js";
import {
  accountOfToken,
  currentWorkAccount,
  forgetWorkAccounts,
  inWorkAs,
  inWorkOf,
  isOtherAccounts,
  noteWorkAccount,
  noteWorkWaits,
  OtherAccountError,
  signInForWork,
  workAccountOf,
  workAccountSince,
  workOf,
  workWasClaimed,
} from "../../kernel/shared/work-accounts.js";
import { DESKTOP_SERVER_ID_PATTERN } from "@stella/contracts/desktop/auth-storage";
import { CHAT_SERVERS_UNREAD_ENV, DESKTOP_HOSTED_SERVER_ID, UNKNOWN_SERVER } from "@stella/contracts/desktop/self-host";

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
  const writer = { writer: PI_WRITER };

  const writeOne = (
    message: import("@stella/agent/host/desktop-local-log").LocalLogWrite,
    notifications: LocalChatEventRecord[],
  ): { id: string; seq?: number } => {
    const written = (eventId: string, event?: LocalChatEventRecord) => {
      if (message.role !== "user") return { id: eventId };
      const seq =
        event !== undefined
          ? event.sequence
          : session.storage.chatStore.chat.getEventCursor(conversationId, eventId)?.sequence;
      return { id: eventId, ...(typeof seq === "number" ? { seq } : {}) };
    };
    const eventId =
      message.role === "user" && message.clientMsgId && CLIENT_MSG_ID_PATTERN.test(message.clientMsgId)
        ? message.clientMsgId
        : rowId(message.key);
    if (message.role === "reaction") {
      const reacted = session.storage.chatStore.chat.reactToUserMessage({
        conversationId,
        ...(message.clientMsgId && CLIENT_MSG_ID_PATTERN.test(message.clientMsgId)
          ? { eventId: message.clientMsgId }
          : { sequence: message.sequence }),
        emoji: message.emoji,
        at: message.timestamp,
      });
      if (reacted) notifications.push(reacted);
      return { id: reacted?._id ?? eventId };
    }
    if (session.storage.chatStore.chat.hasEvent(conversationId, eventId)) return written(eventId);
    if (message.role === "lifecycle") {
      const event = session.storage.chatStore.chat.appendEvent({
        conversationId,
        eventId,
        type: message.type,
        requestId: message.agentId,
        timestamp: message.timestamp,
        payload: { ...message.payload, metadata: writer },
      });
      notifications.push(event);
      return written(eventId, event);
    }
    if (message.role === "tool_request" || message.role === "tool_result") {
      const details =
        message.role === "tool_result" && message.details && typeof message.details === "object"
          ? (message.details as Record<string, unknown>)
          : undefined;
      const event = session.storage.chatStore.chat.appendEvent({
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
      notifications.push(event);
      return written(eventId, event);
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
    const event = session.storage.chatStore.chat.appendEvent({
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
          ...(message.role === "user" && message.continuesRun ? { continuesRun: true } : {}),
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
    notifications.push(event);
    return written(eventId, event);
  };

  const emitNotifications = (notifications: LocalChatEventRecord[]) => {
    for (let i = 0; i < notifications.length; i += 1) {
      session.storage.notifyLocalChatUpdated(conversationId, notifications[i]);
    }
  };

  return {
    read: async (afterSeq, limit) =>
      session.storage.chatStore.readLegacyLocalLogMessages(conversationId, afterSeq, limit, PI_LOG_ROW, PI_WRITER),
    readTail: async (afterSeq, limit) =>
      session.storage.chatStore.readLegacyLocalLogTail(conversationId, afterSeq, limit, PI_LOG_ROW, PI_WRITER),
    hide: async ({ keys, clientMsgIds }) => {
      const hidden = session.storage.chatStore.chat.hideEvents(
        conversationId,
        [...clientMsgIds.filter((id) => CLIENT_MSG_ID_PATTERN.test(id)), ...keys.map(rowId)],
        keys.map((key) => `${rowId(key)}:`),
      );
      if (hidden > 0) session.storage.notifyLocalChatUpdated(conversationId);
    },
    write: async (message) => {
      const notifications: LocalChatEventRecord[] = [];
      const result = session.storage.chatStore.withImmediateTransaction(() => {
        notifications.length = 0;
        return writeOne(message, notifications);
      });
      emitNotifications(notifications);
      return result;
    },
    writeBatch: async (messages) => {
      if (messages.length === 0) return [];
      const notifications: LocalChatEventRecord[] = [];
      const results = session.storage.chatStore.withImmediateTransaction(() => {
        notifications.length = 0;
        const out = new Array<{ id: string; seq?: number }>(messages.length);
        for (let i = 0; i < messages.length; i += 1) {
          out[i] = writeOne(messages[i]!, notifications);
        }
        return out;
      });
      emitNotifications(notifications);
      return results;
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

const handoffAtTokens = parseHandoffTokens(process.env.STELLA_HANDOFF_AT_TOKENS);

const computerAgentEnd = (record: AgentRecord) => {
  switch (record.kind) {
    case "waiting":
      return {
        status: "completed" as const,
        waitingFor: record.waitingFor,
        ...(record.wakers ? { wakers: record.wakers.map((waker) => waker.slice(0, 300)) } : {}),
        ...(record.text.trim() ? { result: record.text.slice(0, AGENT_REPORT_MAX_CHARS) } : {}),
      };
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

export const piChatsBusy = (session: OpenSession, ofAccount = false): boolean => loadedBySession.get(session)?.busy(ofAccount) ?? false;

export const piUpdateActivity = async (session: OpenSession) =>
  (await chatsBySession.get(session))?.updateActivity() ?? "ready";

export const piChatsReplying = async (session: OpenSession): Promise<boolean> =>
  (await loadedBySession.get(session)?.replying().catch(() => false)) ?? false;

export const piChatsAnswering = async (session: OpenSession): Promise<boolean> =>
  (await loadedBySession.get(session)?.answering().catch(() => false)) ?? false;

export const closePiChats = async (session: OpenSession): Promise<void> => {
  stopStellaUpdateWatch(session);
  const chats = chatsBySession.get(session);
  chatsBySession.delete(session);
  loadedBySession.delete(session);
  await (await chats?.catch(() => undefined))?.close();
};

const pausedShellsFile = (session: OpenSession) =>
  path.join(session.config.get().stellaDataDirPath, "agent", "stopped-shells.json");

const legacyTaskShellsFile = (session: OpenSession) =>
  path.join(session.config.get().stellaDataDirPath, "agent", "task-shells.json");
const taskShellsDir = (session: OpenSession) =>
  path.join(session.config.get().stellaDataDirPath, "agent", "task-shells");
const SHELLS_WORKER = `${process.pid}:${Date.now()}`;
const ownTaskShellsFile = (session: OpenSession) =>
  path.join(taskShellsDir(session), `${SHELLS_WORKER.replace(":", "-")}.json`);
let shellsWorkerIdentity: string | null | undefined;
const SHELLS_WORKER_IDENTITY = () => (shellsWorkerIdentity ??= readProcessIdentity(process.pid));

type ShellsLedger = { handoff?: boolean; worker?: string; workerIdentity?: string | null; at?: number; shells?: unknown[]; ended?: unknown[] };

type EndedUntold = { sessionId: string; command: string; cwd: string; exitCode: number | null; startedAt: number; completedAt: number; output: string; agentId: string; account?: string | null };
const ENDED_OUTPUT_CHARS = 1_500;
const endedItem = (exit: Awaited<ReturnType<RunnerPublicApi["untoldTaskExits"]>>[number]): EndedUntold => ({
  sessionId: exit.sessionId,
  command: exit.command,
  cwd: exit.cwd,
  exitCode: exit.exitCode,
  startedAt: exit.startedAt,
  completedAt: exit.completedAt,
  output: exit.output.length > ENDED_OUTPUT_CHARS ? `…${exit.output.slice(-ENDED_OUTPUT_CHARS)}` : exit.output,
  agentId: exit.owner!.agentId!,
  ...(exit.account !== undefined ? { account: exit.account } : {}),
});
const endedUntold = async (runner: Pick<RunnerPublicApi, "untoldTaskExits">): Promise<EndedUntold[]> =>
  (await runner.untoldTaskExits())
    .filter((exit) => exit.owner?.agentId && !exit.stoppedWithTask)
    .map(endedItem);

/** Whose each one is, for a worker that may do another account's work. A code cell is this worker's own. */
const withAccount = <T extends { account?: string | null }>(session: OpenSession, items: readonly T[]): T[] => {
  const { account } = session.config.get();
  return account === undefined ? [...items] : items.map((item) => (item.account === undefined ? { ...item, account } : item));
};
const isAnothers = (item: { account?: string | null }, here: string | null | undefined): boolean =>
  typeof here === "string" && typeof item.account === "string" && item.account !== here;

const RUNTIME_WORKER_COMMAND = /runtime-aot[\\/]worker-|runtime[\\/]worker[\\/]entry\.ts/;

const shellsOwner = (ledger: ShellsLedger): "self" | "live" | "unknown" | "dead" => {
  if (ledger.worker === SHELLS_WORKER) return "self";
  const pid = Number(ledger.worker?.split(":")[0]);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || !pidIsAlive(pid)) return "dead";
  const identity = ledger.workerIdentity ? readProcessIdentity(pid) : null;
  if (ledger.workerIdentity && identity) return identity === ledger.workerIdentity ? "live" : "dead";
  const command = readProcessCommand(pid);
  if (command !== null && !RUNTIME_WORKER_COMMAND.test(command)) return "dead";
  return "unknown";
};
const quittingSessions = new WeakSet<OpenSession>();
/** Its commands were handed over: a second quit of the same worker finds none, and leaves what the first one wrote. */
const handedOver = new WeakSet<OpenSession>();

type CrashedShell = { sessionId?: string; pid?: number; identity?: string; command?: string; background?: boolean; account?: string | null; why?: "account" };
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

const addPausedShells = (
  session: OpenSession,
  stoppedAt: number,
  running: readonly CrashedShell[],
  ended: readonly unknown[] = [],
): void => {
  // Track and reap every process, but only wake for work handed off to the background. A foreground
  // call already gets Pi's interrupted result (or its yielded code cell's wake). Older ledgers don't
  // distinguish them; keep their notifications rather than strand a task waiting for a real exit.
  // One in both lists ended by itself while they were taken: it keeps its result. A quit records them before it stops
  // anything, so an exit that later joins a command recorded as running came from the quit.
  const own = new Set(ended.map((item) => (item as { sessionId?: string }).sessionId));
  const shells = running.filter((shell) => shell.background !== false && !own.has(shell.sessionId));
  if (shells.length === 0 && ended.length === 0) return;
  const paused = pausedShellsFile(session);
  let earlier: { stoppedAt?: number; shells?: unknown[]; ended?: unknown[] } | undefined;
  try {
    earlier = existsSync(paused) ? (JSON.parse(readFileSync(paused, "utf8")) as typeof earlier) : undefined;
  } catch (error) {
    console.warn("[pi-chat] the stopped commands record could not be read; starting it over", error);
  }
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

export const trackTaskShells = async (
  session: OpenSession,
  runner: Pick<RunnerPublicApi, "runningTaskShells" | "onTaskShellsChanged" | "untoldTaskExits" | "shellKeepers" | "backgroundExits">,
): Promise<void> => {
  const own = ownTaskShellsFile(session);
  const ledgers: string[] = [legacyTaskShellsFile(session)];
  try {
    for (const name of readdirSync(taskShellsDir(session))) {
      if (name.endsWith(".json")) ledgers.push(path.join(taskShellsDir(session), name));
    }
  } catch {}
  const transfers: ShellHandoff[] = [];
  const crashed: CrashedShell[] = [];
  const endedBeforeCrash: unknown[] = [];
  const consumed: string[] = [];
  let crashedAt: number | undefined;
  for (const file of ledgers) {
    try {
      if (file === own || !existsSync(file)) continue;
      const left = JSON.parse(readFileSync(file, "utf8")) as ShellsLedger;
      const owner = shellsOwner(left);
      if (left.handoff && Array.isArray(left.shells) && owner !== "self") {
        transfers.push(...left.shells as ShellHandoff[]);
        consumed.push(file);
        continue;
      }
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
  if (transfers.length) {
    const adopted = await runner.shellKeepers.adopt(transfers);
    const byOwner = new Map<string, ShellHandoff[]>();
    for (const shell of transfers) {
      if (!adopted.has(shell.sessionId)) {
        crashed.push(shell);
        continue;
      }
      const key = JSON.stringify([shell.conversationId, shell.agentId]);
      const group = byOwner.get(key) ?? [];
      group.push(shell);
      byOwner.set(key, group);
    }
    for (const group of byOwner.values()) {
      const { conversationId, agentId } = group[0]!;
      if (isAnothers(group[0]!, session.config.get().account)) continue;
      runner.backgroundExits.arm({ conversationId, agentId, sessionIds: group.map((s) => s.sessionId) });
    }
  }
  if (crashed.length > 0 || endedBeforeCrash.length > 0) {
    try {
      if (crashed.length > 0) crashEndings.set(session, endCrashedShells(crashed));
      addPausedShells(session, crashedAt ?? Date.now(), crashed, endedBeforeCrash);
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
      const shells = withAccount(session, runner.runningTaskShells()).map((shell) => {
        if (shell.pid !== undefined && !identities.has(shell.sessionId)) {
          identities.set(shell.sessionId, readProcessIdentity(shell.pid));
        }
        const identity = identities.get(shell.sessionId);
        return identity ? { ...shell, identity } : shell;
      });
      const live = new Set(shells.map((shell) => shell.sessionId));
      for (const id of identities.keys()) if (!live.has(id)) identities.delete(id);
      const ended = withAccount(session, await endedUntold(runner));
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
  const changed = () => {
    writing = writing.then(record, record);
  };
  runner.onTaskShellsChanged(changed);
  // The first launch can itself have triggered lazy installation of this listener.
  changed();
};

/** A schedule's script goes on when its worker ends. Listed here, another account's worker can end it. */
const leftScriptsFile = (dataDir: string) => path.join(dataDir, "agent", "left-scripts.json");
type LeftScript = { pid: number; scriptPath: string; identity: string | null; account: string; at?: number };
const readLeftScripts = (dataDir: string): LeftScript[] => {
  try {
    const list = JSON.parse(readFileSync(leftScriptsFile(dataDir), "utf8")) as LeftScript[];
    return Array.isArray(list) ? list.filter((script) => pidIsAlive(script.pid)) : [];
  } catch {
    return [];
  }
};
const writeLeftScripts = (dataDir: string, scripts: readonly LeftScript[]): void => {
  const file = leftScriptsFile(dataDir);
  if (scripts.length === 0) rmSync(file, { force: true });
  else writePrivateFileSync(file, JSON.stringify(scripts));
};
const noteLeftScripts = (session: OpenSession): void => {
  const { account, stellaDataDirPath } = session.config.get();
  const running = runningScheduleScripts();
  if (!account || running.length === 0) return;
  const listed = new Set(running.map((script) => script.pid));
  writeLeftScripts(stellaDataDirPath, [
    ...readLeftScripts(stellaDataDirPath).filter((script) => !listed.has(script.pid)),
    ...running.map((script) => ({ ...script, identity: readProcessIdentity(script.pid), account, at: Date.now() })),
  ]);
};
const OTHERS_END_MS = 10_000;
const endOthersScripts = async (dataDir: string, here: string): Promise<LeftScript[]> => {
  const scripts = readLeftScripts(dataDir);
  const others = scripts.filter((script) => script.account !== here);
  const left: LeftScript[] = [];
  await Promise.all(
    others.map(async (script) => {
      const { pid, identity, at } = script;
      const isRoot = () => pidIsAlive(pid) && readProcessIdentity(pid) === identity;
      if (identity) {
        await terminateProcessTree(pid, { isRootRunning: isRoot, reason: "another account signed in while this schedule's script was running", forceAfterMs: 1_000 });
        if (isRoot()) left.push(script);
      } else if (process.platform === "win32" && at !== undefined) {
        if (await endNotedWindows(pid, at)) left.push(script);
      } else {
        // Nothing says whether it is still that process: it only gets the time to finish.
        for (const until = steadyNow() + OTHERS_END_MS; pidIsAlive(pid) && steadyNow() < until; ) await sleepMs(100);
      }
    }),
  );
  writeLeftScripts(dataDir, [...scripts.filter((script) => script.account === here), ...left]);
  return others;
};

/** Their tasks read that these may still be running. */
const noteStillRunning = (session: OpenSession, ids: ReadonlySet<string>): void => {
  console.warn("[pi-chat] couldn't end another account's commands", { commands: ids.size });
  const file = pausedShellsFile(session);
  const saved = JSON.parse(readFileSync(file, "utf8")) as { shells?: Array<{ sessionId: string }> };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...saved, shells: saved.shells?.map((shell) => (ids.has(shell.sessionId) ? { ...shell, stillRunning: true } : shell)) }));
  renameSync(tmp, file);
};

/**
 * What another account left running ends once this one is signed in, and its Drive opens after that. Its own account
 * coming back finds it still running. Noted before it is stopped, so the task reads why, whatever happens meanwhile.
 */
export const endOthersCommands = async (session: OpenSession): Promise<{ left: boolean }> => {
  const { account: here, stellaDataDirPath } = session.config.get();
  const runner = session.runnerCell.get();
  if (!here || !runner) return { left: false };
  const shells = runner.runningTaskShells().filter((shell) => isAnothers(shell, here));
  const ended = (await endedUntold(runner)).filter((exit) => isAnothers(exit, here));
  const ids = new Set(shells.map((shell) => shell.sessionId));
  if (shells.length > 0 || ended.length > 0) {
    addPausedShells(session, Date.now(), shells.map((shell) => ({ ...shell, why: "account" as const })), ended);
    for (const item of [...shells, ...ended]) runner.backgroundExits.disarm(item.agentId);
  }
  const scripts = endOthersScripts(stellaDataDirPath, here);
  const left = () => runner.runningTaskShells().filter((shell) => ids.has(shell.sessionId));
  for (const until = steadyNow() + OTHERS_END_MS; left().length > 0 && !quittingSessions.has(session) && steadyNow() < until; ) {
    await runner.backgroundExits.stop(left().map((shell) => shell.sessionId));
    if (left().length > 0) await sleepMs(250);
  }
  const detached = quittingSessions.has(session) ? [] : await othersProcesses(stellaDataDirPath, here);
  if (detached.length > 0) {
    addPausedShells(session, Date.now(), detached.map((one) => ({ ...one, sessionId: `left-${one.pid}-${one.startedAt}`, cwd: "", why: "account" as const })));
  }
  const tasksLeft = quittingSessions.has(session) ? 0 : await endOthersProcesses(stellaDataDirPath, here);
  const running = new Set(left().map((shell) => shell.sessionId));
  if (running.size > 0 && !quittingSessions.has(session)) noteStillRunning(session, running);
  const printed = (await runner.untoldTaskExits()).filter((exit) => ids.has(exit.sessionId));
  addPausedShells(session, Date.now(), [], printed.map((exit) => endedItem(exit)));
  runner.backgroundExits.settle([...ids, ...ended.map((exit) => exit.sessionId)]);
  const stopped = await scripts;
  if (ids.size + stopped.length + detached.length > 0) {
    console.info("[pi-chat] ended what another account had left running", { commands: ids.size, scripts: stopped.length, detached: detached.length });
  }
  return { left: running.size > 0 || tasksLeft > 0 || readLeftScripts(stellaDataDirPath).some((script) => script.account !== here) };
};

/** Whether anything an account started still runs, with nobody signed in. */
export const accountsStillRun = async (session: OpenSession): Promise<boolean> => {
  const { stellaDataDirPath } = session.config.get();
  return (
    (session.runnerCell.get()?.runningTaskShells() ?? []).some((shell) => Boolean(shell.account)) ||
    readLeftScripts(stellaDataDirPath).length > 0 ||
    (await othersProcesses(stellaDataDirPath, "")).length > 0
  );
};

const CELL_END_MS = 300;
/**
 * Stopping the commands doesn't stop a code cell. One that waited for such a command ends by itself within moments, with
 * its output; any other would run on in a worker whose quit is abandoned, and report after its task read it was cut off.
 */
const endRecordedCells = async (
  runner: Pick<RunnerPublicApi, "runningTaskShells" | "backgroundExits">,
  recorded: ReadonlySet<string>,
): Promise<void> => {
  const running = () => runner.runningTaskShells().map((shell) => shell.sessionId).filter((id) => recorded.has(id));
  const ended = async () => {
    const until = steadyNow() + CELL_END_MS;
    while (running().length > 0 && steadyNow() < until) await sleepMs(15);
  };
  await ended();
  const left = running();
  if (left.length === 0) return;
  await runner.backgroundExits.stop(left);
  await ended();
};

export const quitPiChats = async (session: OpenSession, stop: () => Promise<unknown> | undefined): Promise<void> => {
  stopStellaUpdateWatch(session);
  stopDiskWatch(session);
  markClaudeCodeQuitting();
  quittingSessions.add(session);
  // Only the chats open when the quit began are this quit's to close. An app that attaches while it runs (a relaunch
  // coming back during the interrupt that follows the old app's disconnect) opens its own, and its window's watch lives
  // there: closing that one too left the window watching nothing, so it stopped seeing runs for as long as it stayed open.
  const chats = chatsBySession.get(session);
  chatsBySession.delete(session);
  loadedBySession.delete(session);
  const runner = session.runnerCell.get();
  const stopping = new Set<string>();
  const recorded = new Set<string>();
  try {
    let transferred = false;
    runner?.shellKeepers.handoff((shells) => {
      const own = ownTaskShellsFile(session);
      mkdirSync(path.dirname(own), { recursive: true });
      writeFileSync(own + ".tmp", JSON.stringify({ worker: SHELLS_WORKER, at: Date.now(), handoff: true, shells }), { mode: 0o600 });
      renameSync(own + ".tmp", own);
      transferred = true;
      handedOver.add(session);
    });
    const shells = runner?.runningTaskShells() ?? [];
    const ended = runner ? await endedUntold(runner) : [];
    addPausedShells(session, Date.now(), withAccount(session, shells), withAccount(session, ended));
    noteLeftScripts(session);
    // A foreground call isn't in the record: its own result tells of it.
    const listed = shells.filter((shell) => shell.background !== false);
    for (const shell of listed) stopping.add(shell.sessionId);
    for (const exit of ended) stopping.delete(exit.sessionId);
    // The record tells their tasks from here on. Were this quit abandoned, this worker would otherwise also wake them
    // with the exit its own stopping gave.
    for (const item of [...listed, ...ended]) {
      recorded.add(item.sessionId);
      runner?.backgroundExits.disarm(item.agentId);
    }
    if (!transferred && !handedOver.has(session)) rmSync(ownTaskShellsFile(session), { force: true });
  } catch (error) {
    console.warn("[pi-chat] remembering stopped background commands failed", error);
  }
  const loaded = await chats?.catch(() => undefined);
  const closing = loaded?.close();
  await Promise.allSettled([loaded?.terminateCommands(), stop()]);
  if (runner) await endRecordedCells(runner, stopping).catch((error: unknown) => console.warn("[pi-chat] stopping code cells failed", error));
  try {
    // What the stopped ones had printed, for the tasks told of them.
    if (runner && stopping.size > 0 && quittingSessions.has(session)) {
      addPausedShells(session, Date.now(), [], withAccount(session, await endedUntold(runner)).filter((exit) => stopping.has(exit.sessionId)));
    }
  } catch (error) {
    console.warn("[pi-chat] keeping the output of stopped background commands failed", error);
  }
  runner?.backgroundExits.settle([...recorded]);
  await closing;
};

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

const cleanupHost = (session: OpenSession, hostBus: HostBus.Interface, conversationId: string): CleanupHost => {
  const dataDir = session.config.get().stellaDataDirPath;
  return {
    dataDir,
    conversationId,
    now: () => Date.now(),
    choice: () => getBackgroundUpkeep(dataDir),
    setChoiceWhenUndecided: (choice) => setBackgroundUpkeep(dataDir, choice, { whenUndecided: true }),
    changed: () => hostBus.notify(NOTIFICATION_NAMES.UPKEEP_CHOICE_CHANGED),
    ownPlanProblem: async () => await (await piChatsFor(session, hostBus)).ownPlanProblem(),
    taskStatuses: async (threadIds) => {
      const chats = await piChatsFor(session, hostBus);
      const { agents } = await chats.agents(conversationId);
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
      await (await piChatsFor(session, hostBus)).startAgent(conversationId, {
        key: `upkeep:cleanup:${crypto.randomUUID()}`,
        ...brief,
        ownPlan: true,
      }),
    log: (event, data) => console.info(`[${event}]`, data ?? {}),
  };
};

const computerCleanupAfter = (
  session: OpenSession,
  hostBus: HostBus.Interface,
  agent: { conversationId: string; description: string },
): Promise<void> => {
  void maybeCleanDisk(diskCleanupHost(session, hostBus));
  return noteTaskStarted(cleanupHost(session, hostBus, agent.conversationId), agent);
};

const diskCleanupHost = (session: OpenSession, hostBus: HostBus.Interface): DiskCleanupHost => {
  const dataDir = session.config.get().stellaDataDirPath;
  return {
    dataDir,
    home: os.homedir(),
    appDir: process.env.STELLA_APP_DIR?.trim() || null,
    now: () => Date.now(),
    choice: () => getBackgroundUpkeep(dataDir),
    taskStatuses: async (threadIds) => {
      const chats = await piChatsFor(session, hostBus);
      const statuses = new Map<string, TaskStatus>();
      for (const threadId of threadIds) {
        const here = await chats.agentStatus(threadId).catch(() => undefined);
        if (!here) continue;
        statuses.set(threadId, here.status === "running" ? "running" : here.status === "waiting" || here.waitingFor ? "waiting" : "finished");
      }
      return statuses;
    },
    log: (event, data) => console.info(`[${event}]`, data ?? {}),
  };
};

const diskWatches = new WeakMap<OpenSession, () => void>();
const watchDiskFor = (session: OpenSession, hostBus: HostBus.Interface) => {
  if (!diskWatches.has(session)) diskWatches.set(session, watchDisk(diskCleanupHost(session, hostBus)));
};
const stopDiskWatch = (session: OpenSession) => {
  diskWatches.get(session)?.();
  diskWatches.delete(session);
};

export const resumeComputerCleanup = async (session: OpenSession, hostBus: HostBus.Interface): Promise<void> => {
  const conversationId = heldCleanupConversation(session.config.get().stellaDataDirPath);
  if (conversationId) await resumeHeldCleanup(cleanupHost(session, hostBus, conversationId));
};

const currentServer = (): string => {
  const id = process.env.STELLA_LAUNCHER_SERVER_ID?.trim() ?? "";
  return DESKTOP_SERVER_ID_PATTERN.test(id) ? id : DESKTOP_HOSTED_SERVER_ID;
};

const chatOpensHere = (session: OpenSession, conversationId: string): boolean => {
  const { chat } = session.storage.runtimeStore;
  const server = currentServer();
  const unread = process.env[CHAT_SERVERS_UNREAD_ENV] === "1";
  if (unread && conversationId.startsWith("local_")) return chat.serverOf(conversationId) === server;
  if (conversationId.startsWith("local_") || session.runnerCell.get()?.getStellaSiteAuth()) return chat.opensHere(conversationId, server);
  // An account's chat is told apart by its account. Signed out, it opens only where it's known to have been written.
  return (chat.serverOf(conversationId) ?? (unread ? UNKNOWN_SERVER : (chat.serverOfOlderChats() ?? server))) === server;
};

export const piChatsFor = (
  session: OpenSession,
  hostBus: HostBus.Interface,
): Promise<DesktopChats> => {
  watchStellaUpdates(session, hostBus);
  watchDiskFor(session, hostBus);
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
      eraseCommand: eraseRowsCommand,
      cleanedAfterErase: () => session.storage.maintenance.truncateWalWhenIdle(),
      deviceId: session.config.deviceId,
      computerName: os.hostname().trim().slice(0, 96) || "this computer",
      workspace: os.homedir(),
      siteAuth: () => session.runnerCell.get()?.getStellaSiteAuth() ?? null,
      trialSite: () => session.runnerCell.get()?.getStellaTrialSite() ?? null,
      memoryEnabled: () => loadLocalPreferences(session.config.get().stellaDataDirPath).memoryEnabled,
      executionContext: async () => await session.runnerCell.get()?.loadExecutionContext(),
      accountStanding: async () => await session.runnerCell.get()?.loadAccountStanding(),
      topTierPlans: async () => {
        const [{ topTierPlansOnThisComputer }, { getClaudeCodeConfig }] = await Promise.all([
          import("../../kernel/always-on/top-tier-plans.js"),
          import("../../kernel/storage/local-llm-credential-access.js"),
        ]);
        const claude = await getClaudeCodeConfig({ cached: true });
        return topTierPlansOnThisComputer(session.config.get().stellaDataDirPath, claude.signedIn ? claude : null);
      },
      alwaysOn: async () => (await session.runnerCell.get()?.loadExecutionContext())?.alwaysOn === true,
      stellaModel: () => {
        const dataDir = session.config.get().stellaDataDirPath;
        return getAgentRuntimeEngine(dataDir) === "claude_code_local"
          ? getClaudeCodeAgentModelId(dataDir, undefined, "orchestrator")
          : getModelOverride(dataDir, "orchestrator");
      },
      fastMode: (provider) => {
        const prefs = loadLocalPreferences(session.config.get().stellaDataDirPath);
        return provider === "claude-code" ? prefs.claudeCodeFastMode : provider === "chatgpt" && prefs.codexServiceTier === "fast";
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
        oauthToken: (provider, options) =>
          getAccessibleLocalLlmOAuthApiKey(session.config.get().stellaDataDirPath, provider, options),
      },
      chatGptSignIn: () => chatGptSignInState(session.config.get().stellaDataDirPath),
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
          createRemoteDeviceSigner((params) =>
            hostBus.request(HOST_DEVICE_SIGNING_METHOD, params, { retryOnDisconnect: true }),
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
        bridgeScope: conversationId,
        trace: (threadId, update) => session.runnerCell.get()?.piTools.traceTask({ conversationId, agentId: threadId, ...update }),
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
            ...(call.agentTools ? { agentTools: call.agentTools } : {}),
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
          .conversations.filter(({ conversationId }) => chatOpensHere(session, conversationId))
          .map(({ conversationId, title, updatedAt }) => ({ conversationId, title, updatedAt })),
      onOtherServer: (conversationId) => !chatOpensHere(session, conversationId),
      agentThreads: {
        directory: async (conversationId, threadIds) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) throw new Error("Not signed in to Stella.");
          return await runner.agentThreads.directory(conversationId, threadIds);
        },
        history: async (args) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) throw new Error("Sign in to Stella to read threads running elsewhere.");
          return await runner.agentThreads.history(args);
        },
        sessionHistory: async (conversationId, query) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) throw new Error("Sign in to Stella to read another chat's history.");
          return await runner.agentThreads.sessionHistory(conversationId, query);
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
          await inWorkOf(args.conversationId, () => runner.agentThreads.note(args));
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
        noteModel: async (args) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) return { noted: false };
          return await runner.agentThreads.noteModel(args);
        },
      },
      usageLimits: {
        note: async (args) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) return;
          await inWorkOf(args.conversationId, () => runner.usageLimits.note(args));
        },
        resume: async (args) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) throw new Error("Sign in to Stella to resume work paused in the cloud or on your other devices.");
          return await runner.usageLimits.resume(args);
        },
      },
      signInAlert: async (args) => {
        const runner = session.runnerCell.get();
        const auth = runner?.getStellaSiteAuth();
        if (!runner || !auth) return;
        await inWorkAs(accountOfToken(auth.authToken) ?? undefined, () => runner.signInAlert(args));
      },
      notifyActivity: async (account, args) => {
        const runner = session.runnerCell.get();
        if (runner) await inWorkAs(account, () => runner.notifyActivity(args));
      },
      simulateSafeguardBlocks: process.env.STELLA_DEV_HARNESS === "1",
      ...(handoffAtTokens !== undefined ? { handoffAtTokens } : {}),
      safeguards: {
        resolve: async (args) => {
          const runner = session.runnerCell.get();
          if (!runner?.getStellaSiteAuth()) throw new Error("Sign in to Stella to change this conversation.");
          return await inWorkOf(args.conversationId, () => runner.safeguards.resolve(args));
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
        return await inWorkOf(args.conversationId, () => runner.agentThreads.handoff(args));
      },
      agentSettleMove: async (conversationId, args) => {
        const runner = session.runnerCell.get();
        if (!runner?.getStellaSiteAuth()) throw new Error("Sign in to Stella to settle an agent's move.");
        return await inWorkOf(conversationId, () => runner.agentThreads.settleMove(args));
      },
      flushClaudeSessions: async () => {
        await session.runnerCell.get()?.flushClaudeSessionSync(15_000);
      },
      account: () => {
        const auth = session.runnerCell.get()?.getStellaSiteAuth();
        return auth ? tokenSubject(auth.authToken) : null;
      },
      workAccounts: {
        now: () => accountOfToken(session.runnerCell.get()?.getStellaSiteAuth()?.authToken),
        of: workAccountOf,
        note: noteWorkAccount,
        waits: noteWorkWaits,
        claimed: workWasClaimed,
        since: workAccountSince,
        commandsRunning: (conversationId) =>
          session.runnerCell.get()?.runningTaskShells().some((shell) => shell.conversationId === conversationId) === true,
        refused: () => new OtherAccountError(),
        others: (token) => isOtherAccounts(token),
        run: inWorkOf,
        forget: forgetWorkAccounts,
        bind: workOf,
      },
      goesOn: () => void resumePiChats(session, hostBus, true).catch((error) => console.warn("[pi-chat] what waited in a private chat didn't go on:", (error as Error).message)),
      signedInAs: () => {
        const auth = session.runnerCell.get()?.getStellaSiteAuth();
        if (auth) return accountOfToken(auth.authToken);
        return session.config.get().account;
      },
      signInPending: () => !session.runnerCell.get()?.getStellaSiteAuth() && session.config.get().account === undefined,
      waitsForAccount: (conversationId) => {
        const { dead } = session.storage.db
          .prepare(
            `SELECT MAX(dead) AS dead FROM (
               SELECT dead_lettered_at IS NOT NULL AS dead FROM cloud_transcript_outbox WHERE conversation_id = ?1
               UNION ALL SELECT dead_lettered_at IS NOT NULL FROM cloud_journal_outbox WHERE conversation_id = ?1)`,
          )
          .get(conversationId) as { dead: number | null };
        return dead === null ? undefined : dead ? "dead" : "outbox";
      },
      isCopyLeftOver: (conversationId, to) => session.storage.chatStore.chat.isLeftOver(conversationId, to),
      gotBatches: (conversationId, to, batches) =>
        session.storage.chatStore.gotCloudJournalAppends(to, Array.from({ length: batches }, (_, index) => `import:${conversationId}:${index}`)),
      eraseRows: (conversationIds) => {
        const { chatStore } = session.storage;
        session.storage.maintenance.dropCompactCopy();
        for (const id of conversationIds) {
          chatStore.deleteCloudJournalReceipts(id);
          if (!id.startsWith("local_")) continue;
          chatStore.chat.deleteConversation(id);
          localJournalsFor(session, hostBus).remove(id);
        }
        wipeDeletedRows(session.storage.db);
      },
      mayFollowCopy: (conversationId) =>
        currentServer() === DESKTOP_HOSTED_SERVER_ID && chatOpensHere(session, conversationId) && !session.storage.chatStore.chat.isPrivate(conversationId),
      journal: (conversationId) =>
        conversationId.startsWith("local_")
          ? localJournalsFor(session, hostBus).journal(conversationId)
          : cloudJournalFor(session, conversationId),
      erased: (conversationId, erased) => noteErasedEpoch(conversationId, erased.epoch),
      forgetSavedSessions: (sessionKey) => claudeSessionSyncSink()?.forgetThread(sessionKey),
      cloudThreads: (conversationId) => {
        const threads = cloudAgentThreadsFor(session, conversationId);
        return threads && workOf(conversationId, threads);
      },
      deviceAgents: (conversationId) => {
        const threads = deviceAgentThreadsFor(session, conversationId);
        return threads && workOf(conversationId, threads);
      },
      devices: (conversationId) => {
        const auth = () => inWorkOf(conversationId, () => signInForWork(session.runnerCell.get()?.getStellaSiteAuth() ?? null));
        return httpDevices(conversationId, auth, () => (auth() ? session.runnerCell.get()?.pushedDevices() : undefined));
      },
      brain: (conversationId) => brainFor(session, hostBus, conversationId),
      agentRunEnded: ({ conversationId, threadId, interrupted, waiting, finished, report }) => {
        const runner = session.runnerCell.get();
        if (!runner) return;
        runner.piTools.agentBrowserEnded(threadId, waiting, report);
        void runner.piTools
          .releaseAgentComputerUse(threadId)
          .catch((error) => console.warn("[pi-chat] stopping the agent's computer-use helper failed", error));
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
      endAgentCodeRuntime: async (threadId) =>
        (await session.runnerCell.get()?.piTools.endAgentCodeRuntime(threadId)) ?? 0,
      endedCommands: async (threadId) => await session.runnerCell.get()?.backgroundExits.takeEnded(threadId),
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
          const ownerGeneration = await runner.cloudJournal.ownerGeneration();
          await inWorkOf(agent.conversationId, () =>
            runner.computerAgents.start({
              agentId: agent.threadId,
              conversationId: agent.conversationId,
              description: agent.description,
              agentType: "general",
              attemptGeneration: agent.attempt,
              ownerGeneration,
              ...(agent.parentThreadId ? { parentAgentId: agent.parentThreadId } : {}),
              ...(agent.scheduled ? { scheduled: true as const } : {}),
            }),
          );
        })().catch((error) => console.warn("[pi-chat] computer thread start failed", error));
      },
      agentRecord: (record) => {
        if (record.conversationId.startsWith("local_")) {
          if (
            record.kind === "waiting" &&
            record.wakers?.some(isTeammateWaker) &&
            record.wakers.every((waker) => isTeammateWaker(waker) || waker === UNLISTED_SCHEDULES_WAKER)
          ) {
            recheckWaitingTask(session, hostBus, record.threadId, "until-gone");
          }
          return;
        }
        void (async () => {
          const runner = session.runnerCell.get();
          if (!runner) return;
          const ownerGeneration = await ownerGenerationOf(runner, record.kind === "finished");
          await inWorkOf(record.conversationId, () =>
            runner.computerAgents.complete({
              agentId: record.threadId,
              attemptGeneration: record.attempt,
              ownerGeneration,
              ...computerAgentEnd(record),
            }),
          );
        })().catch((error) => console.warn(`[pi-chat] computer thread ${record.kind} record failed`, error));
      },      localLog: (conversationId) =>
        conversationId.startsWith("local_") ? piLocalLog(session, conversationId) : undefined,
      planReadingsChanged: () => hostBus.notify(NOTIFICATION_NAMES.PLAN_READINGS_CHANGED),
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

/**
 * A task that sent its finished report, failed or was stopped is not reopened by work it left behind (a background
 * command ending, a restart stopping one): only a message from someone starts it again.
 */
const endedForWakes = (status: { status: string; finished?: true } | undefined): boolean =>
  !status || status.status === "error" || status.status === "canceled" || status.finished === true;

/** The chat's work is an account's that isn't signed in. What would wake it waits, and whoever writes there takes it on. */
const workWaits = (session: OpenSession, conversationId: string): boolean => {
  const account = workAccountOf(conversationId);
  if (account === undefined) return false;
  const auth = session.runnerCell.get()?.getStellaSiteAuth();
  return (auth ? accountOfToken(auth.authToken) : session.config.get().account) !== account;
};

export const piBackgroundExitTarget = (
  session: OpenSession,
  hostBus: HostBus.Interface,
): import("../../kernel/runner/types.js").BackgroundExitTarget => ({
  status: async (agentId, conversationId) => {
    if (workWaits(session, conversationId)) return "held";
    const status = await (await piChatsFor(session, hostBus)).agentStatus(agentId);
    return status?.finished ? "finished" : (status?.status ?? "canceled");
  },
  deliver: async ({ conversationId, agentId, eventId, text }) =>
    !workWaits(session, conversationId) &&
    (await (await piChatsFor(session, hostBus)).deliverAgentMessage(agentId, text, eventId)) !== "not_found",
});

/** `left`: an account signed in after the start, and only what that start left for it goes on. */
export const resumePiChats = async (
  session: OpenSession,
  hostBus: HostBus.Interface,
  left = false,
): Promise<void> => {
  if (left && !chatsBySession.has(session)) return;
  const { stellaDataDirPath } = session.config.get();
  if ([forgetChatsFile, forgetAttachedFile].some((file) => existsSync(file(stellaDataDirPath)))) await piForgottenChats(session, hostBus);
  const stoppedClaudeCode = takeStoppedClaudeCodeBackground(session.config.get().stellaDataDirPath);
  const stoppedShells = existsSync(pausedShellsFile(session));
  const active = chatsNeedStart(session.config.get().stellaDataDirPath);
  rearmTeammateWaits(session, hostBus);
  if (!active && !stoppedShells && stoppedClaudeCode.length === 0) return;
  const chats = await piChatsFor(session, hostBus);
  const at = Date.now();
  const resumed = active ? await chats.resumeActive(left) : [];
  const waiting = new Set<StoppedClaudeCodeBackground>();
  for (const entry of stoppedClaudeCode) if (workWaits(session, entry.conversationId) || (await chats.waitsForItsAccount(entry.conversationId))) waiting.add(entry);
  keepStoppedClaudeCodeBackground(session.config.get().stellaDataDirPath, [...waiting]);
  const { hasConnectedAccount, authToken } = session.config.get();
  const account = hasConnectedAccount || Boolean(authToken?.trim());
  const reconciledHere = account ? placementReconciled(RESTART_NOTE_WAIT_MS) : Promise.resolve();
  void reconciledHere
    .then(() => tellTasksOfStoppedClaudeCodeBackground(stoppedClaudeCode.filter((entry) => !waiting.has(entry)), chats))
    .catch((error: unknown) => console.warn("[pi-chat] telling tasks of stopped Claude Code background work failed", error));
  void reconciledHere
    .then(() => account ? signedIn(session, SIGN_IN_WAIT_MS) : undefined)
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
const STELLA_UPDATES_RECHECK_MS = 5 * 60_000;
const stellaUpdateWatches = new WeakMap<OpenSession, { cancel(): void }>();

const stopStellaUpdateWatch = (session: OpenSession) => {
  stellaUpdateWatches.get(session)?.cancel();
  stellaUpdateWatches.delete(session);
};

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

const recordedIds = (file: string): Set<string> => {
  try {
    const now = JSON.parse(readFileSync(file, "utf8")) as { shells?: Array<{ sessionId: string }>; ended?: Array<{ sessionId: string }> };
    return new Set([...(now.shells ?? []), ...(now.ended ?? [])].map((item) => item.sessionId));
  } catch {
    return new Set();
  }
};

const tellTasksOfStoppedShells = async (
  session: OpenSession,
  chats: Awaited<ReturnType<typeof piChatsFor>>,
): Promise<void> => {
  const file = pausedShellsFile(session);
  if (!existsSync(file)) return;
  let saved: {
    stoppedAt?: number;
    shells?: Array<{ sessionId: string; command: string; cwd: string; startedAt: number; agentId: string; account?: string | null; why?: "account"; stillRunning?: true }>;
    ended?: EndedUntold[];
  };
  try {
    saved = JSON.parse(readFileSync(file, "utf8")) as typeof saved;
  } catch (error) {
    console.warn("[pi-chat] the stopped commands record could not be read; dropping it", error);
    rmSync(file, { force: true });
    return;
  }
  // What belongs to an account waits in the record until that account is signed in.
  const auth = session.runnerCell.get()?.getStellaSiteAuth();
  const here = auth ? accountOfToken(auth.authToken) : session.config.get().account;
  const tellable = (item: { account?: string | null }) => typeof item.account !== "string" || item.account === here;
  saved.shells = saved.shells?.filter(tellable);
  saved.ended = saved.ended?.filter(tellable);
  const ending = crashEndings.get(session);
  crashEndings.delete(session);
  const stillRunning = (await ending?.catch(() => new Set<string>())) ?? new Set<string>();
  const byAgent = new Map<string, NonNullable<typeof saved.shells>>();
  for (const shell of saved.shells ?? []) byAgent.set(shell.agentId, [...(byAgent.get(shell.agentId) ?? []), shell]);
  // A command still running when the quit began was cut off by it, whatever exit its stopping then gave: a code on
  // Windows, none elsewhere, success for a code cell whose command was stopped. Only its output is told.
  const stopped = new Set(saved.shells?.map((shell) => shell.sessionId));
  const stoppedOutput = new Map<string, string>();
  const endedByAgent = new Map<string, EndedUntold[]>();
  // Recorded while the app was going (or gone), the output was redacted with the fingerprints known then: values saved
  // since are taken out now, before a task reads it.
  for (const exit of await redactSecureValues(saved.ended ?? [])) {
    if (stopped.has(exit.sessionId)) {
      stoppedOutput.set(exit.sessionId, exit.output.trim());
      continue;
    }
    endedByAgent.set(exit.agentId, [...(endedByAgent.get(exit.agentId) ?? []), exit]);
  }
  for (const agentId of endedByAgent.keys()) if (!byAgent.has(agentId)) byAgent.set(agentId, []);
  const describeEnded = (exit: EndedUntold) =>
    [
      `- \`${exit.command}\` (cwd: ${exit.cwd}) ${exit.exitCode === 0 ? "succeeded" : exit.exitCode === null ? "ended without an exit code" : `failed with exit code ${exit.exitCode}`} before the restart.`,
      ...(exit.output.trim() ? ["", exit.output.trim(), ""] : []),
    ].join("\n");
  /** Out of the record as soon as each task is told: a quit in the middle of this keeps only what is still to tell. */
  const forget = (told: ReadonlySet<string>) => {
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
  for (const [agentId, all] of byAgent) {
    // An app that came back twice can have two of these under way: what the other told is out of the record.
    const waiting = recordedIds(file);
    const shells = all.filter((shell) => waiting.has(shell.sessionId));
    const ended = (endedByAgent.get(agentId) ?? []).filter((exit) => waiting.has(exit.sessionId));
    if (shells.length === 0 && ended.length === 0) continue;
    const ids = new Set([...shells, ...ended].map((item) => item.sessionId));
    const status = await chats.agentStatus(agentId).catch(() => null);
    if (status === null) continue;
    if (endedForWakes(status)) {
      console.info("[pi-chat] not telling an ended task of its background work the restart stopped", { agentId });
      forget(ids);
      continue;
    }
    const cut = shells.filter((shell) => shell.why !== "account");
    const stoppedForAccount = shells.filter((shell) => shell.why === "account");
    const describeStopped = (shell: (typeof shells)[number]) => {
      const output = stoppedOutput.get(shell.sessionId);
      return [
        `- \`${shell.command}\` (${shell.cwd ? `cwd: ${shell.cwd}, session ${shell.sessionId}` : `process ${shell.sessionId.split("-")[1]}`})${
          shell.stillRunning || stillRunning.has(shell.sessionId)
            ? ": Stella could not end it, so it may still be running, but its output and exit can no longer reach you"
            : ""
        }`,
        ...(output ? ["", "Its output until then:", output, ""] : []),
      ].join("\n");
    };
    const text = [
      stoppedForAccount.length > 0 && cut.length === 0
        ? "[wake: Another Stella account signed in on this computer, so Stella stopped background work you had started before it finished. Nobody cancelled it, and it will not report.]"
        : shells.length > 0
          ? "[wake: Stella restarted on this computer (an update, restart, quit or crash), and that stopped background work you had started before it finished, so it will not report.]"
          : "[wake: Stella restarted on this computer (an update, restart, quit or crash) before you were told how background work you had started ended.]",
      ...(ended.length > 0 ? ["", "Finished before the restart:", ...ended.map(describeEnded)] : []),
      ...(cut.length > 0 ? ["", "Cut off by Stella's restart before it finished:"] : []),
      ...cut.map(describeStopped),
      ...(stoppedForAccount.length > 0 ? ["", "Stopped by Stella because another account signed in:"] : []),
      ...stoppedForAccount.map(describeStopped),
      "",
      shells.length > 0
        ? "This is a status update, not a request to repeat work. Check what it left and what already happened, including any recovery since the restart, then run it again if that is safe. The old sessions, code cell variables and any output not shown here are gone."
        : "Carry on from these results.",
    ].join("\n");
    // Named after what it tells: a record that outlives one quit keeps its time, and a second notice under the first
    // one's id would be dropped as already delivered.
    const notice = createHash("sha256").update([...ids].sort().join("\0")).digest("hex").slice(0, 16);
    await chats.deliverAgentMessage(agentId, text, `restart-shells:${saved.stoppedAt ?? 0}:${agentId}:${notice}`).then(
      (delivered) => {
        if (delivered === "not_found") return;
        forget(ids);
      },
      (error: unknown) => {
        console.warn("[pi-chat] telling a task of its stopped commands failed", error);
      },
    );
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
    if (shell.background && shell.agentId === threadId) found.push(`your background command \`${clip(shell.command)}\``);
  }
  for (const shell of session.runnerCell.get()?.backgroundExits.untold(threadId) ?? []) {
    if (shell.ended) found.push(`your background command \`${clip(shell.command)}\`, which just ended`);
  }
  for (const task of claudeCodeBackgroundOf(threadId)) {
    found.push(`your ${/monitor/i.test(task.kind ?? "") ? "monitor" : "background command"} "${clip(task.description)}"`);
  }
  const listed = await listWakeJobs(hostBus, threadId);
  let aimed = false;
  for (const job of listed?.jobs ?? []) {
    const payload = job.payload;
    if (!job.enabled || (payload.kind !== "task" && payload.kind !== "watch") || payload.threadId !== threadId) continue;
    aimed = true;
    found.push(scheduleWaker(job.name, job.nextRunAtMs));
  }
  if (!aimed && !listed?.complete) {
    found.push(UNLISTED_SCHEDULES_WAKER);
    recheckWaitingTask(session, hostBus, threadId, "once-listed");
  }
  return found;
};

const taskStartedWakeSince = async (session: OpenSession, hostBus: HostBus.Interface, threadId: string, since: number): Promise<boolean> => {
  const runner = session.runnerCell.get();
  if (runner?.runningTaskShells().some((shell) => shell.background && shell.agentId === threadId && shell.startedAt >= since)) return true;
  if (runner?.backgroundExits.untold(threadId).some((shell) => shell.startedAt >= since)) return true;
  if (claudeCodeBackgroundStartedSince(threadId, since)) return true;
  const listed = await listWakeJobs(hostBus, threadId);
  return (listed?.jobs ?? []).some(
    (job) =>
      job.enabled &&
      (job.payload.kind === "task" || job.payload.kind === "watch") &&
      job.payload.threadId === threadId &&
      job.createdAt >= since,
  );
};

const listWakeJobs = async (hostBus: HostBus.Interface, threadId?: string): Promise<{ jobs: LocalCronJobRecord[]; complete: boolean } | undefined> =>
  (await hostBus
    .request(METHOD_NAMES.INTERNAL_SCHEDULE_LIST_WAKE_JOBS, { threadId, workAccount: currentWorkAccount() }, { timeoutMs: WAKE_SOURCE_LIST_MS })
    .catch(() => undefined)) as { jobs: LocalCronJobRecord[]; complete: boolean } | undefined;

const RECHECK_EVERY_MS = 60_000;
const RECHECK_FOR_MS = 24 * 60 * 60_000;
type RecheckUntil = "once-listed" | "until-gone";
const pendingRechecks = new WeakMap<OpenSession, { threads: Map<string, { since: number; until: RecheckUntil }>; running: boolean }>();

const teammateWaitsFile = (session: OpenSession) => path.join(session.config.get().stellaDataDirPath, "agent", "teammate-waits.json");

const saveTeammateWaits = (session: OpenSession, threads: ReadonlyMap<string, { until: RecheckUntil }>): void => {
  const file = teammateWaitsFile(session);
  const ids = [...threads].filter(([, entry]) => entry.until === "until-gone").map(([id]) => id);
  try {
    if (ids.length === 0) {
      rmSync(file, { force: true });
      return;
    }
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(ids));
    renameSync(`${file}.tmp`, file);
  } catch (error) {
    console.warn("[pi-chat] saving tasks waiting on a teammate failed", error);
  }
};

const rearmTeammateWaits = (session: OpenSession, hostBus: HostBus.Interface): void => {
  let ids: unknown;
  try {
    const file = teammateWaitsFile(session);
    ids = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  } catch {
    ids = [];
  }
  if (!Array.isArray(ids)) return;
  for (const id of ids) if (typeof id === "string" && id) recheckWaitingTask(session, hostBus, id, "until-gone");
};

const recheckWaitingTask = (session: OpenSession, hostBus: HostBus.Interface, threadId: string, until: RecheckUntil): void => {
  let state = pendingRechecks.get(session);
  if (!state) {
    state = { threads: new Map(), running: false };
    pendingRechecks.set(session, state);
  }
  const known = state.threads.get(threadId);
  if (!known || (known.until === "once-listed" && until === "until-gone")) {
    state.threads.set(threadId, { since: steadyNow(), until });
    if (until === "until-gone") saveTeammateWaits(session, state.threads);
  }
  if (state.running) return;
  state.running = true;
  const pending = state;
  void (async () => {
    try {
      while (pending.threads.size > 0) {
        await sleepMs(RECHECK_EVERY_MS);
        for (const [id, { since, until }] of pending.threads) if (until === "once-listed" && steadyNow() - since > RECHECK_FOR_MS) pending.threads.delete(id);
        if (!(await listWakeJobs(hostBus))?.complete) continue;
        const chats = await piChatsFor(session, hostBus);
        for (const [id, { until }] of [...pending.threads]) {
          const outcome = await chats.recheckWaiting(id).catch((error: unknown) => {
            console.warn("[pi-chat] checking a waiting task again failed", { threadId: id, error });
            return "unknown" as const;
          });
          if (outcome === "unknown" || (until === "until-gone" && outcome === "live")) continue;
          pending.threads.delete(id);
          if (until === "until-gone") saveTeammateWaits(session, pending.threads);
          console.info("[pi-chat] checked a waiting task again", { threadId: id, until, outcome });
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
    if (endedForWakes(await chats.agentStatus(threadId).catch(() => undefined))) {
      console.info("[pi-chat] not telling an ended task of its Claude Code background work the restart stopped", { threadId });
      continue;
    }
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
    hidden?: boolean;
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
    ...(run.hidden ? { messageMetadata: { ui: { visibility: "hidden" } } } : {}),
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

type DeviceTurns = { admitting: Map<string, Promise<unknown>>; withdrawn: Set<string> };
const deviceTurnsBySession = new WeakMap<OpenSession, DeviceTurns>();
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

export const piJournalTurn = async (
  session: OpenSession,
  hostBus: HostBus.Interface,
  turn: Extract<PiJournalRequest, { op: "journal.turn" }>,
) => {
  if (!turn.conversationId.startsWith("local_")) throw new Error("Only a chat kept on this computer takes messages over the device link.");
  if (!CLIENT_MSG_ID_PATTERN.test(turn.clientMsgId)) throw new Error("Bad message id.");
  const turns = deviceTurnsOf(session);
  const key = deviceTurnKey(turn.conversationId, turn.clientMsgId);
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
    hidden?: boolean;
    model?: string;
    failover?: boolean;
    brainEpoch?: number;
    locale?: string;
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
    visible: !run.hidden,
    ...(run.scheduled ? { background: true } : {}),
    ...(run.scheduled || run.handoff ? {} : { steers: true }),
    placementRunId: run.placementRunId,
    ...(run.handoff && run.model ? { model: run.model } : {}),
    ...(run.failover ? { failover: true } : {}),
    ...(run.failover && run.brainEpoch !== undefined ? { brainEpoch: run.brainEpoch } : {}),
    ...(run.locale ? { locale: run.locale } : {}),
  });
};

export const piDeliverAgentMessage = async (
  session: OpenSession,
  hostBus: HostBus.Interface,
  message: { threadId: string; text: string; messageId: string; sender?: "user" | "starter" | "other"; model?: string; workAccount?: string },
) =>
  (await piChatsFor(session, hostBus)).deliverAgentMessage(message.threadId, message.text, message.messageId, message.sender, message.model, message.workAccount);

export const piStopAgent = async (session: OpenSession, hostBus: HostBus.Interface, threadId: string, stopKey?: string) =>
  await (await piChatsFor(session, hostBus)).stopAgent(threadId, stopKey);

const claudeProjectsOfAgentThreads = async (dataDir: string, threadPrefix: string): Promise<string[]> => {
  const { claudeConfigRoot } = await import("../../kernel/integrations/claude-code-session-files.js");
  const accounts = path.join(dataDir, "claude-accounts");
  const roots = new Set([claudeConfigRoot(null)]);
  try {
    for (const name of readdirSync(accounts)) roots.add(path.join(accounts, name));
  } catch {}
  const slot = threadPrefix.replace(/[^A-Za-z0-9]/g, "-");
  const agentFolder = new RegExp(`-agents-\\d{4}-\\d{2}-\\d{2}-${slot}[A-Za-z0-9-]+$`, "u");
  const found: string[] = [];
  for (const root of roots) {
    const projects = path.join(root, "projects");
    let names: string[];
    try {
      names = readdirSync(projects);
    } catch {
      continue;
    }
    for (const name of names) if (agentFolder.test(name)) found.push(path.join(projects, name));
  }
  return found;
};

/** Removes the agent threads whose ids start with `threadPrefix` from every chat on this computer, with the Claude Code sessions they ran. */
export const piEraseAgentThreads = async (
  session: OpenSession,
  hostBus: HostBus.Interface,
  threadPrefix: string,
): Promise<{ chats: number; threads: string[]; claudeSessions: number }> => {
  const erased = await (await piChatsFor(session, hostBus)).eraseAgentThreads(threadPrefix);
  const projects = await claudeProjectsOfAgentThreads(session.config.get().stellaDataDirPath, threadPrefix);
  for (const project of projects) rmSync(project, { recursive: true, force: true });
  return { ...erased, claudeSessions: projects.length };
};

/** Waits for the removal of a signed-out account's chats and says what it left. */
export const piForgottenChats = async (
  session: OpenSession,
  hostBus: HostBus.Interface,
): Promise<{ left: string[]; unsent: Record<string, string>; attached: Record<string, number> }> => await (await piChatsFor(session, hostBus)).forgottenChats();

export const piAgentHistory = async (
  session: OpenSession,
  hostBus: HostBus.Interface,
  request: { conversationId: string; threadId?: string; args: Record<string, unknown> },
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
  request: PiChatRequest | PiChatUsageRequest | PiJournalRequest | PiCopiedChatsRequest,
): Promise<unknown> => {
  if (request.op === "usage") return await piModelUsage(session.config.get().stellaDataDirPath, request);
  const chats = await piChatsFor(session, hostBus);
  if (request.op === "copiedChats") return await chats.copiedChats(request.conversationIds);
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
    tellUnplaced: true,
    ...(payload.locale ? { locale: payload.locale } : {}),
    ...(payload.timezone ? { timezone: payload.timezone } : {}),
    ...(request.send.followSender ? { followSender: true } : {}),
    ...(request.send.followSender && request.send.failover ? { failover: true } : {}),
  });
};
