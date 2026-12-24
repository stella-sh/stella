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
  missed?: AgentStopMiss[];
};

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
        .join("; ")}. Read history.threads() for it, then stop it again.`;

export type AgentMoveSettlement = { outcome: "moved"; where: string } | { outcome: "refused"; reason: string };

export const AGENT_MOVE_FENCED = "agent_move_fenced";

export const AGENT_REQUEST_ID_MISMATCH = "agent_request_id_mismatch";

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

export type AgentTaskWakersResult = { wakers: string[]; startedWork?: true; owedHelpers?: true; owesStarter?: true };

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
  /** A running thread that has stopped between turns: what it waits for and what will wake it (agent-waiting's lines). */
  waitingFor?: string;
  wakers?: string[];
  /** A list preview only. Read agentThreads.get for the complete report. */
  resultDeferred?: true;
  errorMessage?: string;
  createdAt: number;
  updatedAt: number;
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
      scheduled?: true;
      /** What the computer it leaves knows it owes its starter (its own ordered ledger), carried to where it goes. */
      starterDebt?: "owed" | "settled";
      /** The starter inputs (by id) the computer's ledger says were answered there, in its own frozen order. */
      starterAnswered?: string[];
    };
    result: AgentThreadControl & { where: string };
  };
  "agentThreads.settleMove": {
    args: { ownerGeneration: string; moveId: string; threadId: string };
    result: AgentMoveSettlement;
  };
  /** An agent on this computer switched itself to another model: its later runs are asked for on it. */
  "agentThreads.noteModel": {
    args: { ownerGeneration: string; threadId: string; deviceId: string; model: string; was: string };
    result: { noted: boolean };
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
      model?: string;
    };
    result: AgentMoveResult;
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
      scheduled?: true;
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
      offer?: import("../claude-usage-limit.js").UsageLimitOffer;
    };
    result: { posted: boolean };
  };
  "usageLimits.resume": {
    args: { conversationId: string; requestId: string; switch?: true };
    result: { cloud: number };
  };
  "safeguards.resolve": {
    args: { conversationId: string; action: SafeguardAction; requestId: string };
    result: { card: SafeguardCard };
  };
};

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
    args: {
      conversationId: string;
      limit?: number;
      /** Exact reports, byte-paged. Continue strictly after the last returned row. */
      fullResults?: true;
      before?: { updatedAt: number; threadId: string };
    };
    result: {
      threads: AgentThreadSummary[];
      hasMore: boolean;
      next?: { updatedAt: number; threadId: string };
    };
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
};

export const RUNNING_AGENT_THREADS_LIMIT = 64;
export const CONVERSATION_AGENT_THREADS_MAX = 500;
export const AGENT_PROMPT_MAX_CHARS = 8_000;

export const newAgentThreadId = (): string =>
  `thr-${crypto.randomUUID().replace(/-/g, "").slice(0, 18)}`;
