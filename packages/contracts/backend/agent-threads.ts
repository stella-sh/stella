import { serverNow } from "../server-clock.js";
import type { SafeguardAction, SafeguardCard } from "../safeguard-block.js";
import type { CloudExecutionSelection } from "../agent-engine.js";
import type { AgentWorkspaceSize } from "../turn-plane/turn-start.js";
import type {
  AgentDirectoryAgentRow,
  AgentDirectorySessionRow,
  AgentMessageSender,
} from "../agent-directory.js";
import { agentAttemptOutcomeOf, type AgentAttemptOutcome, type AgentStatus } from "../agent-status.js";
import { deviceLastSeenText } from "../device-offline.js";

export type AgentMessageDelivery = {
  outcome: "steered" | "resumed" | "queued" | "held";
  threadId: string;
  note?: string;
};

export const readAgentMessageDelivery = (
  value: AgentMessageDelivery | (Omit<AgentMessageDelivery, "outcome"> & { delivered: AgentMessageDelivery["outcome"] }),
): AgentMessageDelivery => {
  if ("outcome" in value) return value;
  const { delivered, ...rest } = value;
  return { ...rest, outcome: delivered };
};

export const agentThreadTerminalStatus = (status: string): AgentAttemptOutcome => agentAttemptOutcomeOf({ status });

export type AgentStopResult = {
  threadId: string;
  outcome: "stopped" | "held" | "not_running";
  where: string;
  note?: string;
  descendants?: Array<{ threadId: string; outcome: "stopped" | "held" | "not_running"; where: string }>;
  /** Agents below whose stop was never sent, refused, or not answered: none of them is known to have stopped. */
  missed?: AgentStopMiss[];
};

/**
 * `superseded`: a newer message or move took it over before its stop landed, so it runs on. `pending`: its stop was
 * recorded but has no outcome yet. Older readers show any kind they don't know as "may still be running".
 */
export type AgentStopMiss = {
  threadId: string;
  sent: "no" | "refused" | "unconfirmed" | "superseded" | "pending";
  detail?: string;
};

export const agentStopMissText = (missed: readonly AgentStopMiss[]): string =>
  missed.length === 0
    ? ""
    : `Not known to have stopped: ${missed
        .map(
          (miss) =>
            `${miss.threadId} (${
              miss.sent === "no"
                ? "its stop was never sent"
                : miss.sent === "refused"
                  ? "its stop was refused"
                  : miss.sent === "superseded"
                    ? "a newer message or move took it over before its stop landed, so it runs on"
                    : miss.sent === "pending"
                      ? "its stop is recorded but not yet carried out"
                      : "its stop got no answer, so it may still be running"
            }${miss.detail ? `: ${miss.detail}` : ""})`,
        )
        .join("; ")}. Check agent_status, then stop it again.`;

/** What Stella's cloud says of a move id: carried out (`where` it runs now), or never and now never will be. */
export type AgentMoveSettlement = { outcome: "moved"; where: string } | { outcome: "refused"; reason: string };

/** A move id Stella's cloud fenced when asked to settle it: no request under it is carried out any more. */
export const AGENT_MOVE_FENCED = "agent_move_fenced";

/** The id was used before for a request with other content: that earlier one was carried out, not this one. */
export const AGENT_REQUEST_ID_MISMATCH = "agent_request_id_mismatch";

/** The cloud already holds an attempt under this request id: the request it names was carried out. */
export const AGENT_REQUEST_ID_USED = "agent_request_id_used";

export const readAgentStopResult = (result: AgentStopResult | (Omit<AgentStopResult, "outcome"> & { outcome: string })): AgentStopResult => ({
  ...result,
  outcome: result.outcome === "held" || result.outcome === "not_running" ? result.outcome : "stopped",
});

export const agentStopText = (raw: AgentStopResult): string => {
  const result = readAgentStopResult(raw);
  const head =
    result.outcome === "stopped"
      ? `Stopped ${result.threadId}, which runs ${result.where}.`
      : result.outcome === "held"
        ? `The stop for ${result.threadId}, which runs ${result.where}, is recorded.`
        : `${result.threadId}, which runs ${result.where}, was not running.`;
  const below = (result.descendants ?? []).filter((agent) => agent.outcome !== "not_running");
  return [
    head,
    result.note,
    below.length ? `Stopped with it: ${below.map((agent) => `${agent.threadId} (${agent.where}${agent.outcome === "held" ? ", once it reconnects" : ""})`).join(", ")}.` : "",
    agentStopMissText(result.missed ?? []),
    "Each keeps its history; send_message resumes it.",
  ]
    .filter(Boolean)
    .join(" ");
};

export const AGENT_MOVE_REASON_TEXT: Record<AgentMoveReason, string> = {
  offline: "is offline",
  not_ready: "isn't ready to take work",
  declined: "doesn't take work from other devices",
  usage_limit: "hit a usage limit",
  gone: "is no longer connected to Stella",
};

const utcMinute = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export const agentMoveText = (result: AgentMoveResult, now = serverNow()): string => {
  const from = result.from.name;
  const destination = result.to.kind === "cloud" ? "Stella's cloud" : result.where.replace(/^on /, "");
  return [
    `Moved ${result.threadId} to ${destination}, because ${from} ${AGENT_MOVE_REASON_TEXT[result.from.why]}${deviceLastSeenText(result.from.lastSeenAt, now)}. It continues there with your message as its instruction, and its report comes back to you as usual.`,
    result.history.entries > 0
      ? `Traveled: its conversation history as last synced to Stella's cloud (${result.history.entries} entries${result.history.syncedAt ? `, the last at ${utcMinute(result.history.syncedAt)}` : ""}).`
      : "Traveled: none of its history. Nothing of it had synced to Stella's cloud, so it starts there from your message alone.",
    `Did not travel: files only on ${from} (uncommitted work in its folder), processes it had running there, and any steps it took on ${from} after that last sync.`,
    result.cwd
      ? result.to.kind === "cloud"
        ? `Its folder was ${result.cwd} on ${from}; Stella's cloud doesn't have it.`
        : `Its folder was ${result.cwd} on ${from}; ${destination} may not have that path, and if it does, it holds that computer's own files.`
      : "",
    result.stoppedThere ? `Its run on ${from} is canceled, so ${from} won't carry it on when it comes back.` : "",
  ]
    .filter(Boolean)
    .join("\n");
};

export type AgentControlCommand =
  | { kind: "message"; text: string; from: AgentMessageSender }
  | { kind: "resume"; text?: string; from: AgentMessageSender }
  | { kind: "stop" };

export type AgentControlExecutor = "cloud" | "harness" | "dispatch" | "local";

export type AgentControlOutcome =
  | "steered"
  | "resumed"
  | "queued"
  | "held"
  | "stopped"
  | "not_running"
  | "running";

export type AgentControlResult = {
  threadId: string;
  command: AgentControlCommand["kind"];
  outcome: AgentControlOutcome;
  status?: string;
  attemptGeneration?: number;
  executor?: AgentControlExecutor;
  where?: string;
  note?: string;
  /** A stop's agents below the one it was asked of, as where it ran reported them. */
  descendants?: AgentStopResult["descendants"];
  missed?: AgentStopMiss[];
};

export const agentMessageDelivery = (result: AgentControlResult): AgentMessageDelivery => ({
  outcome:
    result.outcome === "resumed" || result.outcome === "held"
      ? result.outcome
      : result.outcome === "queued" && result.executor === undefined
        ? "queued"
        : "steered",
  threadId: result.threadId,
  ...(result.note ? { note: result.note } : {}),
});

export type AgentTaskMessageResult = { text: string; starter: boolean };

/**
 * What can still wake a task whose turn ends with no report: its helpers and the teammates it messaged that are still
 * at work, and schedules aimed at it. `startedWork`: the asking turn started one of its helpers or schedules.
 */
export type AgentTaskWakersResult = { wakers: string[]; startedWork?: true };

export type AgentThreadPlacement = "cloud" | "computer";

export type AgentThreadSummary = {
  ownerId: string;
  threadId: string;
  conversationId: string;
  parentTurnId?: string;
  parentThreadId?: string;
  executorDeviceId?: string;
  runsOnDeviceId?: string;
  description: string;
  placement: AgentThreadPlacement;
  agentType: string;
  status: string;
  attemptGeneration: number;
  resultJson?: string;
  errorMessage?: string;
  createdAt: number;
  updatedAt: number;
};

export type DeviceAgentThread = AgentThreadSummary & {
  originDeviceId: string;
  originConversationId: string;
  ownerGeneration: string;
};

export type AgentThreadControl = {
  threadId: string;
  conversationId: string;
  attemptGeneration: number;
  threadUpdatedAt: number;
  status: string;
  waitingForDevice?: boolean;
  delivery?: AgentMessageDelivery;
};

type Origin = { originDeviceId: string; originConversationId: string };

export type AgentMoveReason = "offline" | "not_ready" | "declined" | "usage_limit" | "gone";

export type AgentMoveResult = AgentThreadControl & {
  where: string;
  to: { kind: "cloud" } | { kind: "device"; deviceId: string };
  from: { name: string; why: AgentMoveReason; lastSeenAt?: number };
  history: { entries: number; syncedAt?: number };
  stoppedThere: boolean;
  cwd?: string;
};

export type AgentInvariantKind =
  | "report_to_stella_not_lead"
  | "report_lost"
  | "stopped_task_took_input"
  | "two_hosts_one_attempt";

export type AgentInvariantReport = {
  since: number;
  checks: Array<{ kind: AgentInvariantKind; count: number; examples: string[] }>;
  hostedTurns: { recorded: number; withoutStart: number };
};

export type AgentThreadCalls = {
  "agentThreads.spawnFromDesktop": {
    args: Origin & {
      ownerGeneration: string;
      clientMsgId: string;
      description: string;
      prompt: string;
      conversationId?: string;
      execution?: CloudExecutionSelection;
      targetDeviceId?: string;
      model?: string;
      parentThreadId?: string;
      workspace?: AgentWorkspaceSize;
    };
    result: AgentThreadControl;
  };
  "agentThreads.directory": {
    args: { conversationId: string; threadIds?: string[] };
    result: {
      agents: AgentDirectoryAgentRow[];
      sessions: AgentDirectorySessionRow[];
    };
  };
  "agentThreads.message": {
    args: {
      ownerGeneration: string;
      messageId: string;
      to: string;
      text: string;
      from: AgentMessageSender;
      framed?: boolean;
      /** From the agent's starter: the model it runs on from this message on, as for spawn_agent. */
      model?: string;
    };
    result: AgentMessageDelivery;
  };
  "agentThreads.stop": {
    args: {
      ownerGeneration: string;
      conversationId: string;
      threadId: string;
      controlRequestId: string;
      requesterThreadId?: string;
    };
    result: AgentStopResult;
  };
  "agentThreads.pause": {
    args: {
      ownerGeneration: string;
      conversationId: string;
      threadId: string;
      controlRequestId: string;
    };
    result: Omit<AgentStopResult, "outcome"> & { outcome: "paused" | "held" | "not_running" };
  };
  "agentThreads.control": {
    args: {
      ownerGeneration: string;
      conversationId: string;
      threadId: string;
      commandId: string;
      command: AgentControlCommand;
    };
    result: AgentControlResult;
  };
  "agentThreads.handoff": {
    args: {
      ownerGeneration: string;
      handoffId: string;
      threadId: string;
      conversationId: string;
      fromDeviceId: string;
      targetDeviceId: string;
      prompt: string;
      model?: string;
      cwd?: string;
      execution?: CloudExecutionSelection;
    };
    result: AgentThreadControl & { where: string };
  };
  /**
   * Settles a move whose answer was lost: whether the move under `moveId` (a handoff's `handoffId` or an outside
   * move's `moveId`) was carried out, and if it was not, fences that id so no copy of the request still on its way
   * can carry it out later. Either answer is final for that id.
   */
  "agentThreads.settleMove": {
    args: { ownerGeneration: string; moveId: string; threadId: string };
    result: AgentMoveSettlement;
  };
  "agentThreads.move": {
    args: {
      ownerGeneration: string;
      moveId: string;
      conversationId: string;
      threadId: string;
      targetDeviceId: string;
      prompt: string;
      requesterThreadId?: string;
      execution?: CloudExecutionSelection;
      /** The model it runs on where it moves, as for spawn_agent. */
      model?: string;
    };
    result: AgentMoveResult;
  };
  "agentThreads.cancel": {
    args: Origin & {
      ownerGeneration: string;
      threadId: string;
      expectedAttemptGeneration: number;
      expectedThreadUpdatedAt: number;
      controlRequestId: string;
    };
    result: { canceled: boolean; control: AgentThreadControl };
  };
  "agentThreads.acknowledgeDelivery": {
    args: {
      threadId: string;
      originDeviceId: string;
      ownerGeneration: string;
      attemptGeneration: number;
      terminalUpdatedAt: number;
    };
    result: { acknowledged: boolean; superseded: boolean };
  };
  "computerThreads.start": {
    args: {
      threadId: string;
      ownerGeneration: string;
      conversationId: string;
      originDeviceId: string;
      description: string;
      agentType: string;
      attemptGeneration: number;
      parentThreadId?: string;
    };
    result: { threadId: string };
  };
  "computerThreads.complete": {
    args: {
      threadId: string;
      ownerGeneration: string;
      originDeviceId: string;
      attemptGeneration: number;
      status: AgentAttemptOutcome | "paused";
      result?: string;
      error?: string;
      waitingFor?: string;
      wakers?: string[];
      done?: true;
      /** The task had already finished, and this attempt added nothing: no report, no wait. */
      finished?: true;
    };
    result: { updated: boolean; status: string };
  };
  "computerThreads.cancel": {
    args: {
      threadId: string;
      ownerGeneration: string;
      originDeviceId: string;
      attemptGeneration: number;
      reason?: string;
    };
    result: { canceled: boolean; status: string };
  };
  "computerThreads.get": {
    args: { threadId: string; originDeviceId: string; ownerGeneration: string };
    result: ComputerThreadRecord | null;
  };
  "computerThreads.running": {
    args: { originDeviceId: string; ownerGeneration: string };
    result: Array<{ threadId: string; conversationId: string; attemptGeneration: number }>;
  };
  "agentThreads.invariants": {
    args: { days?: number };
    result: AgentInvariantReport;
  };
  "usageLimits.note": {
    args: {
      conversationId: string;
      ownerGeneration: string;
      originDeviceId: string;
      holdId: string;
      state: "held" | "resumed";
      threadId?: string;
      until?: number;
      monthly?: boolean;
    };
    result: { posted: boolean };
  };
  "usageLimits.resume": {
    args: { conversationId: string; requestId: string };
    result: { cloud: number };
  };
  "safeguards.resolve": {
    args: { conversationId: string; action: SafeguardAction; requestId: string };
    result: { card: SafeguardCard };
  };
};

/** Why a computer settles a task it can't find running there: a guess, which that computer's own later outcome replaces. */
export const INTERRUPTED_AGENT_REASON = "Interrupted: this computer is no longer running this agent.";

export type ComputerThreadRecord = {
  threadId: string;
  status: "running" | "completed" | "error" | "canceled";
  agentStatus?: AgentStatus;
  description: string;
  attemptGeneration: number;
  startedAt: number;
  completedAt: number | null;
  result: string | null;
  error: string | null;
};

export type AgentThreadLink = { threadId: string; parentThreadId?: string };

export type AgentThreadViews = {
  "agentThreads.running": {
    args: { conversationId: string };
    result: AgentThreadSummary[];
  };
  /**
   * Whole on every change to any of the conversation's threads: a phone or computer that keeps it open
   * pulls all of it again each time (500 threads with their reports is megabytes). Clients use
   * `agentThreads.recent` and `agentThreads.links`, which go as row changes; this stays for older clients.
   */
  "agentThreads.forConversation": {
    args: { conversationId: string; limit?: number };
    result: { threads: AgentThreadSummary[]; hasMore: boolean };
  };
  /**
   * The conversation's most recently updated threads, newest first, as a keyed list: a change sends only
   * the thread that changed. Ask for one more than you show to learn whether there are older ones.
   */
  "agentThreads.recent": {
    args: { conversationId: string; limit: number };
    result: AgentThreadSummary[];
  };
  /** Which thread started which, for the conversation's most recently updated threads (ids only, keyed). */
  "agentThreads.links": {
    args: { conversationId: string; limit?: number };
    result: AgentThreadLink[];
  };
  "agentThreads.get": {
    args: { conversationId: string; threadId: string };
    result: AgentThreadSummary | null;
  };
  "agentThreads.forDevice": {
    args: { originDeviceId: string; ownerGeneration: string; limit?: number };
    result: DeviceAgentThread[];
  };
};

export const RUNNING_AGENT_THREADS_LIMIT = 64;
export const CONVERSATION_AGENT_THREADS_MAX = 500;
export const AGENT_PROMPT_MAX_CHARS = 8_000;

export const newAgentThreadId = (): string =>
  `thr-${crypto.randomUUID().replace(/-/g, "").slice(0, 18)}`;
