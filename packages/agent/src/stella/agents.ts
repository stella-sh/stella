import { remoteUsageOf, taskPlanUsage, type RemoteUsage } from "./task-plan-usage.ts";
import { executionMismatchText, modelUnavailableText } from "@stella/contracts/gateway/model-unavailable";
import { SPAWN_AGENT_MODEL_DESCRIPTION, WORKER_MODEL_TOOLS } from "@stella/contracts/worker-code-mode";
import { historyReadFromEnd, historyReadRange } from "@stella/contracts/history-search";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage, ModelThinkingLevel, TextContent } from "@earendil-works/pi-ai";
import { bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { AgentDoc, AssistantEntry, configure, defineDoc, defineExtension, defineTask, defineTool, GenerationTask, hook, InboxDoc, LiveDoc, ToolTask, type ConversationHandle, type ConversationId, type EntryId, type Harness, type Tx, type LiveState, type ModelRef, type TaskRuntime, type ToolExecutionApi, type ToolRegistration, type RunFailureReason, type SettledSubmissionRecord, type SubmissionId, wrapTool } from "@earendil-works/pi-durable";
import {
  AGENT_MESSAGE_MAX_CHARS,
  buildThreadListing,
  formatAgentMessage,
  isFramedAgentMessage,
  STELLA_MESSAGE_TARGET,
  type ThreadListing,
  type AgentDirectoryAgentRow,
  type AgentDirectorySessionRow,
  type AgentMessageSender,
} from "@stella/contracts/agent-directory";
import { steadyNow } from "@stella/contracts/server-clock";
import {
  AGENT_REQUEST_ID_USED,
  agentMoveText,
  agentStopMissText,
  agentStopText,
  type AgentMessageDelivery,
  type AgentMoveResult,
  type AgentMoveSettlement,
  type AgentStopMiss,
  type AgentStopResult,
} from "@stella/contracts/backend/agent-threads";
import {
  AGENT_WORKSPACE_CHOICES,
  agentWorkspaceSize,
  type AgentWorkspaceSize,
} from "@stella/contracts/turn-plane/turn-start";
import {
  AGENT_STOPPED_REASON,
  isAgentAttemptOutcome,
  isLiveAgentStatus,
  reportStatusOf,
  type AgentAttemptOutcome,
  type AgentStatus,
} from "@stella/contracts/agent-status";
import { isPlacementThreadId, placementRemoteThreadAgentId } from "@stella/contracts/placement-thread-id";
import {
  agentInputAction,
  agentStanding as standingOf,
  deviceAgentStatus,
  type AgentInputSender,
  type AgentStanding,
} from "@stella/contracts/agent-rules";
import { helperStoppedText, helperWaker, isUnlistedWaker, quietEndVerdict, starterMessageSender, teammateWaker, transcriptPeers, UNLISTED_WORK_WAKER } from "@stella/contracts/agent-waiting";
import { AGENT_REPORT_MAX_CHARS, agentReportBody, parseAgentReportId } from "@stella/contracts/backend/agent-reports";
import { redactPaymentCards } from "@stella/contracts/payment-card-redaction";
import {
  DONE_ACCEPTED_TEXT,
  DONE_ALREADY_SENT,
  doneNotToStarterText,
  DONE_ONLY_FOR_AGENTS,
  doneWhileHelpersWaitText,
  doneWhileHelpersWorkText,
  helperWait,
  helperWaitsOnYouText,
  IDLE_STOP_NUDGE,
  idleWaitingFor,
  isIdleStopNudge,
  peerCanWake,
  QUESTION_ASKED_WAKER,
  SEND_MESSAGE_DONE_DESCRIPTION,
  silentEndReport,
  STARTER_REPLY_WAKER,
  INPUT_ON_ITS_WAY_WAKER,
  type HelperWaitingOnYou,
} from "@stella/contracts/agent-messaging";
import { isDeviceOfflineError } from "@stella/contracts/device-offline";
import {
  LONG_TOOL_CALL_MS,
  longToolCall,
  longToolCallWakeText,
  unheldToolCall,
  waitsForUser,
  type CurrentToolCall,
} from "@stella/contracts/long-tool-call";
import {
  isSafeguardBlock,
  isSafeguardBlockText,
  safeguardModelLabel,
  safeguardTaskFailure,
} from "@stella/contracts/safeguard-block";
import { takeNativeToolCall } from "../engine/native-calls.ts";
import { cliEnginePick, sameBaseModel, standardSpeed, engineExtensionChange, onClaudeCode, onCliEngine } from "../engine/selection.ts";
import { parseStellaModelId, stellaModelId, STELLA_PROVIDER_ID } from "../provider/stella.ts";
import type { StepCutCause } from "@stella/contracts/step-cuts";
import { MAX_AGENT_DEPTH, noteStepCut, StellaAgentDoc, type StellaAgentRole, type StellaPendingNote, type SwitchedRunsOn } from "./agent-doc.ts";
import { agentMoveModel } from "./agent-move-model.ts";
import { computerOnlyProviderOf } from "@stella/contracts/backend/providers";
import type { AgentLineage } from "@stella/contracts/agent-depth";
import {
  AGENT_MOVE_CLOUD,
  LEGACY_SWITCH_DESTINATION_TOOL_NAME,
  SWITCH_TO_TOOL_NAME,
  switchedAgentBrief,
  switchedByStarterNote,
  asksForSwitch,
  bringsModel,
  switchToTool,
  untilOnline,
  whileDeviceOffline,
  type AgentSwitch,
  type DeviceStanding,
  type StellaExecutionHost,
} from "./execution.ts";
import { agentToolSelection, STELLA_CODE_TOOL_NAME } from "./host-tools.ts";
import { answersAsk, stellaFirstWraps, takeStellaReply, type StellaFirstHost } from "./stella-first.ts";
import {
  describePlacement,
  parseSpawnDestination,
  placementOf,
  samePlacement,
  type SpawnDestination,
  type StellaPlacement,
} from "./placement.ts";
import { boundedReplay } from "./doc-checkpoint.ts";
import { contextGaugeOf } from "./context-gauge.ts";
import { runFailureText } from "./conversation-events.ts";
import { firstEntryAt, keptPerTranscript } from "./transcript-digests.ts";

export const STELLA_AGENTS_EXTENSION = "stella-agents";
export const STELLA_AGENT_WAITING_EXTENSION = "stella-agent-waiting";

type AgentRecord = {
  conversationId: number;
  description: string;
  placement: { kind: "local" | "cloud" | "device"; deviceId?: string };
  reported: number[];
  remote?: true;
  remoteRun?: RemoteRun;
  remoteUsage?: RemoteUsage;
  answered?: string[];
  outcome?: AgentAttemptOutcome;
  failed?: true;
  engine?: string;
  startedAt?: number;
  /** Local Pi child backing the remote engine receipt, if attached. */
  hostedConversationId?: number;
  origin?: AgentOrigin;
  held?: string[];
  relocating?: {
    key: string;
    to: string;
    message: string;
    reserved: string[];
    requesterThreadId?: string;
    model?: string;
    dispatched?: number;
  };
  sending?: Record<string, AwaySend>;
  stopped?: true;
  paused?: true;
  stops?: number;
  steers?: Array<{ key: string; message: string }>;
  /** Its placed run has looked for messages one last time. A later one would run a turn nobody ends, so it is refused and Stella's cloud gives it to the next run. */
  closing?: true;
  carried?: { runKey: string; messages: string[]; settled?: true };
  moved?: true;
  away?: true;
  placedAs?: string;
  catchUp?: true;
  waiting?: { waitingFor: string; at: number; wakers?: string[]; told?: true };
  /** A debt to the starter carried in from where the agent ran before (or an older record's): owed until any reply. */
  owesStarter?: true;
  /** The newest starter input it consumed (its entry id), and the newest entry its replies or reports answered. */
  starterInput?: number;
  starterAck?: number;
  /** Inputs from Stella's cloud this agent read, by their cloud id, with the entry each landed at (newest last). */
  starterIds?: Array<[string, number]>;
  finished?: true;
  toldWaitingAt?: number;
  scheduled?: true;
};

export type AgentOrigin = { agentThread: true };

/**
 * Older builds read and write only `remote`/`answered`/`outcome`/`failed`, so
 * every change mirrors them, and a run those builds changed since (other
 * calls or answers) is derived again from them.
 */
type RemoteRun =
  | { phase: "running"; seen: string[]; calls: number }
  | { phase: "settled"; outcome: AgentAttemptOutcome; seen: string[]; calls: number };

type RemoteEvent =
  | { kind: "started"; seen?: string[] }
  | { kind: "messaged" }
  | { kind: "reported"; requestId: string; outcome: AgentAttemptOutcome }
  | { kind: "stopped"; requestId: string };

const REMOTE_SEEN_MAX = 64;

const advanceRemote = (run: RemoteRun, event: RemoteEvent, calls: number): RemoteRun => {
  const { seen } = run;
  switch (event.kind) {
    case "started":
      return { phase: "running", seen: [...new Set([...seen, ...(event.seen ?? [])])], calls };
    case "messaged":
      return { phase: "running", seen, calls };
    case "reported":
      if (seen.includes(event.requestId)) return { ...run, calls };
      return { phase: "settled", outcome: event.outcome, seen: [...seen, event.requestId].slice(-REMOTE_SEEN_MAX), calls };
    case "stopped":
      return run.phase === "settled"
        ? { ...run, calls }
        : { phase: "settled", outcome: "canceled", seen: [...seen, event.requestId].slice(-REMOTE_SEEN_MAX), calls };
  }
};

const callsFor = (state: StellaAgents, threadId: string): number =>
  Object.values(state.calls).filter((call) => call.threadId === threadId).length;

const remoteRunOf = (agent: AgentRecord, calls: number): RemoteRun => {
  const run = agent.remoteRun;
  const answered = agent.answered ?? [];
  if (run && run.calls === calls && answered.length === run.seen.length && answered.every((id) => run.seen.includes(id))) {
    return run;
  }
  if (answered.length < calls) return { phase: "running", seen: answered, calls };
  return { phase: "settled", outcome: agent.outcome ?? (agent.failed ? "failed" : "completed"), seen: answered, calls };
};

const noteRemote = (state: StellaAgents, threadId: string, event: RemoteEvent): void => {
  const agent = state.agents[threadId];
  if (!agent) return;
  const calls = callsFor(state, threadId);
  const run = advanceRemote(
    event.kind === "started" && !agent.remote ? { phase: "running", seen: agent.answered ?? [], calls } : remoteRunOf(agent, calls),
    event,
    calls,
  );
  agent.remote = true;
  agent.remoteRun = run;
  agent.answered = run.seen;
  if (run.phase === "settled") {
    agent.outcome = run.outcome;
    delete agent.failed;
  }
};

export type StellaAgentRecord = {
  threadId: string;
  longCall?: CurrentToolCall;
  description: string;
  placement: AgentRecord["placement"];
  status: "running" | "waiting" | "completed" | "error";
  startedAt: number;
  updatedAt: number;
  assistantMessages: string[];
  error?: string;
  stopped?: true;
  agentStatus: AgentStatus;
  waitingFor?: string;
  wakers?: string[];
  helperAtWork?: { threadId: string; description: string };
};

type StellaAgents = {
  agents: Record<string, AgentRecord>;
  calls: Record<string, { threadId: string; reporter: number }>;
  spawning?: Record<string, PendingSpawn>;
  stopping?: Record<string, StopMember>;
};

const detached = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

type AwaySend = { callKey: string; text: string; reserved: string[]; model?: string; dispatched?: number };

type StopMember = { stop: number; threadId?: string; callKey?: string; missed?: true };

export type AgentStopRoot = { here: true } | { receipt: AgentStopResult } | { miss: AgentStopMiss };

export type AgentSubtreeStop = {
  root: AgentStopRoot;
  local: string[];
  elsewhere: AgentStopResult[];
  missed: AgentStopMiss[];
  endedProcesses: number;
};

type PendingSpawn = {
  request: Parameters<RemoteAgentHost["start"]>[0];
  placement: AgentRecord["placement"];
  engine?: string;
};

export const STELLA_AGENTS_DOC_KIND = "stella.agents";

export const StellaAgentsDoc = defineDoc<StellaAgents>({
  kind: STELLA_AGENTS_DOC_KIND,
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ agents: {}, calls: {} }),
  checkpointWhen: boundedReplay,
});

export const PLACED_CALL_PREFIX = "placed:";

export type AgentRun = {
  threadId: string;
  agentConversationId: ConversationId;
  parentConversationId: ConversationId;
  runId: string;
  parentThreadId?: string;
  depth: number;
  attempt: number;
  description: string;
};

export type AgentRunEnd = {
  answer?: string;
  aborted?: true;
  switched?: true;
  error?: string;
  waiting?: true;
  waitingFor?: string;
  wakers?: string[];
  finished?: true;
};

export const agentRunOutcome = (
  end: AgentRunEnd | undefined,
): { outcome: AgentAttemptOutcome; text?: string } | undefined =>
  end?.error !== undefined
    ? { outcome: "failed", text: end.error }
    : end?.aborted
      ? { outcome: "canceled", text: AGENT_STOPPED_REASON }
      : end?.answer !== undefined
        ? { outcome: "completed", text: end.answer }
        : undefined;

type AgentCalls = Record<string, { threadId: string; reporter: number }>;

const reportersByThread = new WeakMap<AgentCalls, Map<string, number[]>>();

/**
 * The reporters of one agent's calls. A conversation keeps every call it ever made, and after a restart each running
 * agent asks: scanning them all for each one held the object for 11 s with 350 agents. Counted once per version of the
 * document instead, so pass a snapshot's calls, never a transaction's, which change in place.
 */
export const agentCallReporters = (calls: AgentCalls | undefined, threadId: string): readonly number[] => {
  if (!calls) return [];
  let index = reportersByThread.get(calls);
  if (!index) {
    index = new Map();
    for (const call of Object.values(calls)) {
      const known = index.get(call.threadId);
      if (known) known.push(call.reporter);
      else index.set(call.threadId, [call.reporter]);
    }
    reportersByThread.set(calls, index);
  }
  return index.get(threadId) ?? [];
};

const attemptOf = (state: { calls: AgentCalls } | undefined, threadId: string, reporter: number): number =>
  Math.max(1, agentCallReporters(state?.calls, threadId).filter((id) => id >= 0 && id <= reporter).length);

/**
 * What a task that will wait on one helper needs from its starter's StellaAgentsDoc. Each commit to that document makes
 * a new version, hundreds of KB in a conversation that has started thousands of helpers, and an async function keeps
 * what it read for as long as it waits. So the document stays in here, and only these fields leave.
 */
const helperFacts = async (
  reader: Pick<ToolExecutionApi, "snapshot">,
  conversationId: ConversationId,
  threadId: string,
  context: Context,
  reporter = Number.POSITIVE_INFINITY,
): Promise<{ record: AgentRecord | undefined; attempt: number }> => {
  const state = await reader.snapshot(StellaAgentsDoc, conversationId, context);
  return { record: state?.agents[threadId], attempt: attemptOf(state, threadId, reporter) };
};

export type RunsOn = { model?: ModelRef; thinkingLevel?: ModelThinkingLevel };

export type AgentModelChoice = { runsOn: RunsOn } | { engine: string } | { there: true };

export type AgentReport = {
  rootConversationId: ConversationId;
  threadId: string;
  text: string;
  status?: AgentAttemptOutcome;
  requestId: string;
  origin?: AgentOrigin;
  settled?: true;
  ledger?: true;
};

export type AgentNote = {
  rootConversationId: ConversationId;
  threadId: string;
  text: string;
  requestId: string;
};

export const noteRemoteReport = async (
  tx: Pick<Tx, "doc">,
  conversationId: ConversationId,
  report: { threadId: string; requestId: string; text?: string; status?: AgentAttemptOutcome },
): Promise<boolean> => {
  const state = await tx.doc(StellaAgentsDoc, conversationId);
  if (!state.agents[report.threadId]?.remote) return false;
  if (report.text === undefined) {
    if (report.status === "canceled") noteRemote(state, report.threadId, { kind: "stopped", requestId: report.requestId });
    return true;
  }
  const usage = remoteUsageOf(agentReportBody(report.text) ?? report.text);
  if (usage) state.agents[report.threadId]!.remoteUsage = usage;
  noteRemote(state, report.threadId, { kind: "reported", requestId: report.requestId, outcome: reportStatusOf(report) });
  return true;
};

const REPORT_HEADING = /^\[Agent (completed|failed|canceled)\][^\n]*\(thread (\S+?)\)(?:\n|$)/u;

const noteReportInput = async (
  tx: Pick<Tx, "doc">,
  conversationId: ConversationId,
  inputId: string | undefined,
  text: string,
): Promise<void> => {
  if (!inputId) return;
  const heading = REPORT_HEADING.exec(text);
  const keyed = parseAgentReportId(inputId);
  if (!heading && !keyed) return;
  const status = heading?.[1];
  for (const threadId of new Set([keyed?.threadId, heading?.[2]])) {
    if (!threadId) continue;
    const noted = await noteRemoteReport(tx, conversationId, {
      threadId,
      requestId: keyed ? inputId : `input:${inputId}`,
      text,
      ...(isAgentAttemptOutcome(status) ? { status } : {}),
    });
    if (noted) return;
  }
};

/** The task a report says failed, in the cloud's wording or this computer's own (failedReport). */
const failedReportFrom = (message: string): string | undefined => {
  const heading = REPORT_HEADING.exec(message);
  if (heading) return heading[1] === "failed" ? heading[2] : undefined;
  return /^\[Task failed\]\ndescription: [^\n]*\nthread_id: (\S+)\n/u.exec(message)?.[1];
};

/** How a queued message settles when it was dropped unread because it no longer held. */
const OUTDATED_INPUT = "outdated";

/**
 * Finds the reports that `threadId` failed which still wait unread for the agents of `home`, and returns what drops
 * them: it has been given work again, or has reported since. A busy agent would otherwise read them as news and give up
 * on a task that is running. A commit reads before it writes, so find first and drop after the commit's other reads.
 */
const outdatedFailures = async (tx: Tx, home: ConversationId, threadId: string): Promise<() => void> => {
  const { agents } = await tx.doc(StellaAgentsDoc, home);
  const waiting: Array<{ conversationId: number; requestId: string; message: string; agent?: AgentRecord }> = [];
  for (const agent of Object.values(agents)) {
    for (const { key, message } of agent.steers ?? []) {
      if (failedReportFrom(message) === threadId) waiting.push({ conversationId: agent.conversationId, requestId: `steer:${key}`, message, agent });
    }
  }
  for (const { id, input } of await liveReporters(tx, home)) {
    if (!input.report || failedReportFrom(input.message) !== threadId) continue;
    waiting.push({ conversationId: input.conversationId, requestId: `agent-msg:${id}`, message: input.message });
  }
  const drops: Array<() => void> = [];
  for (const { conversationId, requestId, message, agent } of waiting) {
    const submission = await tx.submissionByRequest(conversationId as ConversationId, requestId);
    if (submission?.status !== "queued") continue;
    const { items } = await tx.doc(InboxDoc, conversationId as ConversationId);
    const at = () => items.findIndex((item) => item.id === submission.id);
    const item = items[at()];
    // Other messages can travel in the same input; those are still to be read.
    if (!item || item.mode === "write" || item.content !== message) continue;
    drops.push(() => {
      items.splice(at(), 1);
      tx.settleSubmission(submission.id, { status: "unanswered", reason: OUTDATED_INPUT });
      const left = agent?.steers?.filter((steer) => `steer:${steer.key}` !== requestId);
      if (agent && left?.length) agent.steers = left;
      else if (agent) delete agent.steers;
    });
  }
  return () => drops.forEach((drop) => drop());
};

export const remoteAgentHome = async (
  reader: Pick<ToolExecutionApi, "snapshot">,
  root: ConversationId,
  threadId: string,
  context: Context,
): Promise<ConversationId | undefined> => {
  const visit = async (conversationId: ConversationId, depth: number): Promise<ConversationId | undefined> => {
    const agents = (await reader.snapshot(StellaAgentsDoc, conversationId, context))?.agents ?? {};
    if (agents[threadId]?.remote) return conversationId;
    if (depth >= MAX_AGENT_DEPTH) return undefined;
    for (const agent of Object.values(agents)) {
      if (agent.remote || agent.conversationId < 0) continue;
      const found = await visit(agent.conversationId as ConversationId, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return await visit(root, 1);
};


export const PLACED_AGENT_STOPPED = "placed-agent-stopped";
/** A newer run of the same agent arrived here: it joins the step that is running, and the older run only stops waiting. */
export const PLACED_AGENT_JOINED = "placed-agent-joined";
/** A newer run arrived because whoever started the agent chose another model for it, which ends the running step. */
export const PLACED_AGENT_SWITCHED = "placed-agent-switched";

const stoppedPlacedRun = (threadId: string, signal: AbortSignal): PlacedAgentResult =>
  signal.reason === PLACED_AGENT_STOPPED
    ? { threadId, status: "canceled", error: AGENT_STOPPED_REASON, stopped: true }
    : { threadId, status: "canceled", error: "Canceled." };

export type PlacedAgentRun = {
  lineage?: AgentLineage;
  agentKey: string;
  runKey: string;
  threadId?: string;
  description: string;
  prompt: string;
  inputId?: string;
  runsOn?: RunsOn;
  /** The model Stella's cloud named for this run, as it named it. */
  cloudModel?: string;
  /** The model the run before this one named ("" for none), when this computer still knows. */
  earlierModel?: string;
  signal?: AbortSignal;
  scheduled?: true;
  /** It still owed its starter an answer where it ran before (Stella's cloud's ledger). */
  owesStarter?: true;
};

const STARTER_IDS_KEPT = 100;
/** The cloud input ids this record's ledger says were answered: read at or before its acknowledged entry. */
const answeredStarterIds = (record: { starterIds?: Array<[string, number]>; starterAck?: number }): string[] =>
  (record.starterIds ?? []).filter(([, entry]) => entry <= (record.starterAck ?? -1)).map(([id]) => id);

export type PlacedAgentResult = { threadId: string } & (
  | { status: "ok"; finalText: string; waitingFor?: string; wakers?: string[]; finished?: true; starterAnswered?: string[] }
  | { status: "moved"; where: string }
  | { status: "error"; error: string }
  | { status: "canceled"; error: string; stopped?: true }
);

export type RemoteAgentHost = {
  start(
    args: {
      key: string;
      description: string;
      prompt: string;
      model?: string;
      parentThreadId?: string;
      workspace?: AgentWorkspaceSize;
      threadId?: string;
    },
    context: Context,
  ): Promise<{ threadId: string; waiting?: boolean; note?: string }>;
  message(
    args: { key: string; threadId: string; message: string; framed?: boolean; model?: string },
    context: Context,
  ): Promise<AgentMessageDelivery | void>;
  stop?(threadId: string, context: Context): Promise<AgentStopResult | void>;
};

export type StellaAgentsHost = {
  place(destination: SpawnDestination, caller: StellaPlacement): StellaPlacement | { error: string };
  remote?(placement: StellaPlacement): RemoteAgentHost | undefined;
  agentModel?(
    requested: string,
    caller: RunsOn,
    placement: StellaPlacement | undefined,
    context: Context,
  ): Promise<AgentModelChoice>;
  defaultAgentModel?(caller: RunsOn): string | undefined;
  engine?(id: string): RemoteAgentHost | undefined;
  rootPlacement: StellaPlacement;
  beginAgentRun?(run: AgentRun, context: Context): Promise<void>;
  ensureModel?(model: ModelRef, context: Context): Promise<void>;
  /** `adopt` moves the agent to `model` at once, for when its previous model can't write the summary. */
  fitModel?(agentConversationId: ConversationId, model: ModelRef, adopt: () => Promise<unknown>, context: Context): Promise<void>;
  endAgentRun?(run: AgentRun, context: Context, end?: AgentRunEnd): Promise<void>;
  runNote?(run: AgentRun, context: Context): Promise<string | undefined>;
  deliverReport?(report: AgentReport, context: Context): Promise<void>;
  deliverNote?(note: AgentNote, context: Context): Promise<void>;
  reportsFromLedger?(): boolean;
  agentReported?(agent: {
    threadId: string;
    description: string;
    status: AgentAttemptOutcome;
    failed: boolean;
    report: string;
    attempt: number;
  }): void;
  agentStopped?(agent: { threadId: string; description: string }, context: Context): Promise<void>;
  endAgentProcesses?(threadId: string): Promise<number>;
  endedCommands?(threadId: string): Promise<string | undefined>;
  wakeSources?(threadId: string): Promise<string[]>;
  /** Cloud tasks only: whether the user already has this very card, and the cards they have (contracts UserAskWaiting). */
  cardIsOpen?(threadId: string, tool: string, args: Record<string, unknown>): Promise<boolean>;
  openCards?(threadId: string): Promise<readonly { kind: string; title: string }[]>;
  startedWakeSince?(threadId: string, since: number): Promise<boolean>;
  directory?: AgentDirectoryHost;
  agentDirectory?(threadId: string): string;
  directoryProblem?(directory: string): Promise<string | undefined>;
  execution?: StellaExecutionHost;
  agentLog?: {
    kick(conversationId: ConversationId): void;
    importInto(agentConversationId: ConversationId, threadId: string, context: Context): Promise<{ cwd?: string }>;
  };
};

export type ThreadHistoryOptions = {
  hosted?: (threadId: string) => ConversationId | undefined;
  agentsOnly?: boolean;
};

export type AgentDirectoryHost = {
  conversationId(context: Context): Promise<string>;
  usageLimitPaused?(threadId: string): boolean;
  claudeSignInHeld?(threadId: string): boolean;
  list(
    context: Context,
    options?: { threadIds?: string[] },
  ): Promise<{
    agents: AgentDirectoryAgentRow[];
    sessions: AgentDirectorySessionRow[];
    unavailable?: string;
  }>;
  message(
    args: { key: string; to: string; text: string; from: AgentMessageSender; remoteStella?: true; model?: string },
    context: Context,
  ): Promise<AgentMessageDelivery | undefined>;
  stop?(args: { key: string; threadId: string; requesterThreadId?: string; elsewhere?: true }, context: Context): Promise<AgentStopResult>;
  move?(
    args: { key: string; threadId: string; to: string; message: string; requesterThreadId?: string; model?: string },
    context: Context,
  ): Promise<AgentMoveResult>;
  settleMove?(args: { key: string; threadId: string }, context: Context): Promise<AgentMoveSettlement>;
  /** Tells Stella's cloud the model an agent here switched itself to; true once the cloud has it. */
  noteModel?(args: { threadId: string; model: string; was: string }): Promise<boolean>;
  history?(
    args: { threadId: string; query: Record<string, unknown> },
    context: Context,
  ): Promise<{ result: unknown; holder?: string; syncedAt?: number }>;
  sessionHistory?(args: { conversationId: string; query: Record<string, unknown> }, context: Context): Promise<unknown>;
};

const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "agent";

const AGENT_ID_TAIL_LENGTH = 6;

const agentIdTail = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(AGENT_ID_TAIL_LENGTH)), (byte) => (byte % 36).toString(36)).join("");

const mintAgentId = (description: string, taken: Readonly<Record<string, unknown>>): string => {
  for (;;) {
    const candidate = `${slug(description)}-${agentIdTail()}`;
    if (!(candidate in taken)) return candidate;
  }
};

const textOf = (message: AssistantMessage | undefined): string =>
  (message?.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("").trim();


const stoppedShort = (entries: readonly { kind: string; model?: readonly unknown[] }[]): boolean => {
  const newest = entries.find((entry) => entry.kind === "pi.assistant" || entry.kind === "pi.tool-result");
  if (!newest) return false;
  if (newest.kind !== "pi.assistant") return true;
  const stop = (newest.model?.[0] as AssistantMessage | undefined)?.stopReason;
  return stop === "aborted" || stop === "toolUse";
};

const AGENT_STOPPED_SPAWN = "You were stopped, so no agent was started.";

const stopLandedOn = async (tx: Tx, self: StellaAgentRole): Promise<boolean> => {
  if (self.parentConversationId === undefined || !self.threadId) return false;
  const record = (await tx.doc(StellaAgentsDoc, self.parentConversationId as ConversationId)).agents[self.threadId];
  return record !== undefined && wasStopped(record);
};

const admitSpawned = async (
  tx: Tx,
  home: ConversationId,
  callKey: string,
  threadId: string,
  pending: PendingSpawn,
  fence: StellaAgentRole | "stopped",
): Promise<boolean> => {
  const state = await tx.doc(StellaAgentsDoc, home);
  if (state.spawning?.[callKey]) delete state.spawning[callKey];
  const known = state.calls[callKey];
  if (known) return wasStoppedRecord(state.agents[known.threadId]);
  const stopped = fence === "stopped" || (await stopLandedOn(tx, fence));
  // Either the local thread or its remote receipt can commit first. Keep
  // the same child on both paths, even if the runtime restarts in between.
  const child = state.agents[threadId];
  const hosted = pending.engine === "agent-thread" && child?.origin?.agentThread && child.conversationId >= 0;
  state.agents[threadId] = {
    ...(hosted ? { hostedConversationId: child.conversationId } : {}),
    conversationId: -1,
    description: pending.request.description,
    placement: pending.placement,
    reported: [],
    ...(pending.engine ? { engine: pending.engine } : {}),
    startedAt: Date.now(),
    ...(stopped ? { stopped: true, stops: 1 } : {}),
  };
  state.calls[callKey] = { threadId, reporter: -1 };
  noteRemote(state, threadId, { kind: "started" });
  return stopped;
};

const wasStopped = (agent: AgentRecord): boolean => agent.stopped === true || agent.paused === true;
const wasStoppedRecord = (agent: AgentRecord | undefined): boolean => agent !== undefined && wasStopped(agent);

const heldCount = (agent: AgentRecord): number =>
  (agent.held?.length ?? 0) +
  Object.values(agent.sending ?? {}).reduce((sum, pending) => sum + pending.reserved.length + 1, 0) +
  (agent.relocating ? agent.relocating.reserved.length + 1 : 0);

const runsElsewhere = (agent: AgentRecord): boolean => agent.remote === true || agent.away === true;

const messageText = (message: { content?: unknown } | undefined): string =>
  typeof message?.content === "string"
    ? message.content
    : Array.isArray(message?.content)
      ? (message.content as Array<{ type?: string; text?: string }>).map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("")
      : "";


const currentToolCall = async (
  store: { commit<T>(change: (tx: Tx) => Promise<T>, context: Context): Promise<T> },
  live: LiveState | undefined,
  context: Context,
): Promise<(CurrentToolCall & { output?: string }) | undefined> => {
  const running = live?.tools?.filter((slot) => slot.status === "running" && slot.taskId !== undefined) ?? [];
  if (running.length === 0) return undefined;
  const started = await store.commit(
    async (tx) => await Promise.all(running.map(async (slot) => ({ slot, since: (await tx.task(slot.taskId!))?.startedAt }))),
    context,
  );
  let oldest: { slot: (typeof running)[number]; since: number } | undefined;
  for (const { slot, since: startedAt } of started) {
    const since = startedAt === undefined ? undefined : unheldToolCall(slot.name, startedAt, slot.details)?.since;
    if (since !== undefined && (oldest === undefined || since < oldest.since)) oldest = { slot, since };
  }
  if (!oldest) return undefined;
  return { tool: oldest.slot.name, since: oldest.since, ...(oldest.slot.output ? { output: oldest.slot.output } : {}) };
};

const longCallOf = async (
  store: { commit<T>(change: (tx: Tx) => Promise<T>, context: Context): Promise<T> },
  live: LiveState | undefined,
  context: Context,
): Promise<CurrentToolCall | undefined> => {
  const call = longToolCall(await currentToolCall(store, live, context).catch(() => undefined));
  return call ? { tool: call.tool, since: call.since } : undefined;
};

const MAX_REPORT_CHARS = AGENT_REPORT_MAX_CHARS;
const bounded = (text: string): string =>
  text.length <= MAX_REPORT_CHARS ? text : `${text.slice(0, MAX_REPORT_CHARS)}\n[truncated ${text.length - MAX_REPORT_CHARS} chars]`;

export const completedReport = (args: {
  threadId: string;
  description: string;
  result: string;
  toParentAgent: boolean;
  userMessage?: string;
}): string =>
  [
    "[Agent completed]",
    `description: ${args.description}`,
    `thread_id: ${args.threadId}`,
    "status: completed",
    ...(args.userMessage === undefined
      ? []
      : [`user_message: the user wrote to this agent in its thread: ${JSON.stringify(bounded(args.userMessage))}`]),
    `result: ${bounded(args.result || "(no reply)")}`,
    ...(args.toParentAgent
      ? ["routing: your subagent's report has returned. It reaches only you, not the user; continue your own task with it."]
      : []),
  ].join("\n");

const agentFailureText = (message: AssistantMessage | undefined): string =>
  message && isSafeguardBlock(message)
    ? safeguardTaskFailure(safeguardModelLabel(message.responseModel, message.model))
    : (message?.errorMessage ?? "The agent failed.");

export const unansweredText = (settled: { reason: string; detail?: unknown }): string => {
  const detail = typeof settled.detail === "string" ? settled.detail.trim() : "";
  if (detail && isSafeguardBlockText(detail)) return safeguardTaskFailure(undefined);
  const unavailable =
    settled.reason === "model_error" ? (modelUnavailableText(detail) ?? executionMismatchText(detail)) : null;
  if (unavailable) return unavailable;
  if (settled.reason !== "model_error") {
    const said = runFailureText({ reason: settled.reason as RunFailureReason, ...(detail ? { detail } : {}) });
    if (said) return said;
  }
  return detail ? detail.replace(ENGINE_ERROR_MARK, "") : settled.reason;
};
const ENGINE_ERROR_MARK = /^\s*\[[a-z-]+\/[a-z-]+\]\s*/;

export const failedReport = (args: { threadId: string; description: string; error: string }): string =>
  ["[Task failed]", `description: ${args.description}`, `thread_id: ${args.threadId}`, "status: failed", `error: ${bounded(args.error)}`].join("\n");

const roleOf = async (
  reader: Pick<TaskRuntime<unknown, { phase: string }, unknown, object>, "snapshot">,
  conversationId: ConversationId,
  context: Context,
): Promise<StellaAgentRole> => (await reader.snapshot(StellaAgentDoc, conversationId, context)) ?? { agentType: "orchestrator", depth: 0 };

const Anchor = defineTask<null, { phase: "done" }, null>({
  name: "stella.agent-anchor",
  version: 1,
  initial: () => ({ phase: "done" }),
  phases: {
    done: (_anchor, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context),
  },
  abort: (_anchor, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

type ReporterInput = {
  threadId: string;
  conversationId: number;
  message: string;
  fromUser?: true;
  report?: true;
  note?: true;
  wake?: true;
  nudge?: true;
  backstop?: true;
  after?: number;
  owed?: string[];
  stops?: number;
};

const stopsOf = (agent: AgentRecord | undefined): number => agent?.stops ?? 0;
const stoppedSince = (agent: AgentRecord, input: Pick<ReporterInput, "stops">): boolean =>
  input.stops !== undefined && stopsOf(agent) > input.stops;

const reporterSender = (input: Pick<ReporterInput, "fromUser" | "report" | "note" | "wake">): AgentInputSender =>
  input.report || input.note || input.wake ? "other" : input.fromUser ? "user" : "starter";
type ReporterState =
  | {
      phase: "deliver";
      carried?: string[];
      /** How many times it has taken up waiting on its input, which a restart makes it do again. */
      joined?: number;
    }
  | {
      phase: "report";
      report?: string;
      status?: AgentAttemptOutcome;
      stopped?: true;
      paused?: true;
      waiting?: true;
      waitingFor?: string;
      notes?: StellaPendingNote[];
    };

const REPORTER_TASK = "stella.agent-reporter";
const LIVE_TASK_STATUSES = ["pending", "running", "waiting", "sleeping", "completing"] as const;

type BusyReader = {
  agents(conversationId: ConversationId): Promise<Readonly<{ agents: Readonly<Record<string, AgentRecord>> }> | undefined>;
  running(conversationId: ConversationId): Promise<boolean>;
  reporters(conversationId: ConversationId): Promise<ReadonlyArray<{ id: number; input: ReporterInput }>>;
};

const liveReporters = async (
  tx: Pick<Tx, "scanTasks">,
  conversationId: ConversationId,
): Promise<Array<{ id: number; input: ReporterInput }>> => {
  const found: Array<{ id: number; input: ReporterInput }> = [];
  for (const status of LIVE_TASK_STATUSES) {
    let cursor: Parameters<Tx["scanTasks"]>[2];
    do {
      // Status alone: SQLite then reads only live tasks (tasks_by_status); adding the conversation makes it walk every task that conversation ever ran.
      const page = await tx.scanTasks({ status }, 100, cursor);
      for (const task of page.items) {
        if (task.conversationId !== conversationId || task.kind !== REPORTER_TASK) continue;
        found.push({ id: Number(task.id), input: task.input as unknown as ReporterInput });
      }
      cursor = page.next;
    } while (cursor !== undefined);
  }
  return found;
};

const inputComing = async (
  tx: Tx,
  home: ConversationId,
  agent: { threadId: string; conversationId: ConversationId },
  opts: { placed?: boolean; except?: number } = {},
): Promise<boolean> => {
  for (const reporter of await liveReporters(tx, home)) {
    if (reporter.input.threadId !== agent.threadId || reporter.id === opts.except) continue;
    const submission = await tx.submissionByRequest(agent.conversationId, `agent-msg:${reporter.id}`);
    if (submission === undefined || submission.status === "queued") return true;
    if (opts.placed && submission.status === "placed") return true;
  }
  return false;
};

const answerQueued = async (tx: Tx, agent: ConversationHandle, conversationId: ConversationId): Promise<void> => {
  if ((await tx.doc(LiveDoc, conversationId)).run !== undefined) return;
  if (!(await tx.doc(InboxDoc, conversationId)).items.some((item) => item.mode !== "write")) return;
  await agent.admit(tx, { type: "continue" });
};

const agentsBusy = async (read: BusyReader, conversationId: ConversationId, depth = 0): Promise<boolean> => {
  const own = Object.entries((await read.agents(conversationId))?.agents ?? {}).filter(
    ([, agent]) => !agent.remote && agent.conversationId >= 0,
  );
  if (own.length === 0) return false;
  const carrying = new Set((await read.reporters(conversationId)).map((reporter) => reporter.input.threadId));
  for (const [threadId, agent] of own) {
    if (carrying.has(threadId)) return true;
    const id = agent.conversationId as ConversationId;
    if (await read.running(id)) return true;
    if (depth + 1 < MAX_AGENT_DEPTH && (await agentsBusy(read, id, depth + 1))) return true;
  }
  return false;
};

/** Of an agent's helpers here, one with a turn running, however deep. */
const helperAtWorkOf = async (read: BusyReader, conversationId: ConversationId, depth = 0): Promise<{ threadId: string; description: string } | undefined> => {
  for (const [threadId, agent] of Object.entries((await read.agents(conversationId))?.agents ?? {})) {
    if (agent.remote || agent.conversationId < 0) continue;
    const id = agent.conversationId as ConversationId;
    if (await read.running(id)) return { threadId, description: agent.description };
    const deeper = depth + 1 < MAX_AGENT_DEPTH ? await helperAtWorkOf(read, id, depth + 1) : undefined;
    if (deeper) return deeper;
  }
  return undefined;
};

const helpersWaitingOnStarter = async (
  tx: Tx,
  conversationId: ConversationId,
  opts: { except?: number; untold?: boolean } = {},
): Promise<HelperWaitingOnYou[]> => {
  const waiting = Object.entries((await tx.doc(StellaAgentsDoc, conversationId)).agents).filter(
    ([, agent]) =>
      agent.waiting !== undefined &&
      !wasStopped(agent) &&
      !runsElsewhere(agent) &&
      agent.conversationId >= 0 &&
      !(opts.untold && agent.waiting.told) &&
      helperWait(agent.waiting).onStarter,
  );
  if (waiting.length === 0) return [];
  const carrying = new Set(
    (await liveReporters(tx, conversationId)).filter((reporter) => reporter.id !== opts.except).map((reporter) => reporter.input.threadId),
  );
  const found: HelperWaitingOnYou[] = [];
  for (const [threadId, agent] of waiting) {
    if (carrying.has(threadId)) continue;
    if ((await tx.doc(LiveDoc, agent.conversationId as ConversationId)).run !== undefined) continue;
    found.push({ threadId, description: agent.description });
  }
  return found;
};

const markHelpersTold = async (tx: Tx, conversationId: ConversationId, threadIds: readonly string[]): Promise<void> => {
  if (threadIds.length === 0) return;
  const state = await tx.doc(StellaAgentsDoc, conversationId);
  for (const threadId of threadIds) {
    const waiting = state.agents[threadId]?.waiting;
    if (waiting) waiting.told = true;
  }
};

const wakeWaitingStarter = async (
  runtime: Pick<TaskRuntime<unknown, { phase: string }, unknown, object>, "snapshot"> & { conversationId: number },
  read: BusyReader,
  starter: StellaAgentRole,
  helperThreadId: string,
  elsewhereAtWork: (helpers: ReadonlyArray<[string, AgentRecord]>) => Promise<boolean>,
  wake: (to: { threadId: string; conversationId: ConversationId; home: ConversationId }, message: string) => Promise<void>,
  context: Context,
): Promise<void> => {
  const home = starter.parentConversationId as ConversationId | undefined;
  if (starter.agentType === "orchestrator" || home === undefined || !starter.threadId) return;
  const own = runtime.conversationId as ConversationId;
  if ((await runtime.snapshot(LiveDoc, own, context))?.run !== undefined) return;
  const record = (await runtime.snapshot(StellaAgentsDoc, home, context))?.agents[starter.threadId];
  if (!record?.waiting || wasStopped(record)) return;
  const others = Object.entries((await read.agents(own))?.agents ?? {}).filter(([threadId]) => threadId !== helperThreadId);
  if (await elsewhereAtWork(others.filter(([, agent]) => runsElsewhere(agent) && !wasStopped(agent)))) return;
  const helpers = others.filter(([, agent]) => !runsElsewhere(agent) && agent.conversationId >= 0);
  const carrying = new Set((await read.reporters(own)).map((reporter) => reporter.input.threadId));
  for (const [threadId, agent] of helpers) {
    const id = agent.conversationId as ConversationId;
    if (carrying.has(threadId) || (await read.running(id)) || (await agentsBusy(read, id, 1))) return;
  }
  const description = (await runtime.snapshot(StellaAgentsDoc, own, context))?.agents[helperThreadId]?.description ?? helperThreadId;
  await wake(
    { threadId: starter.threadId, conversationId: own, home },
    `[Helper stopped]\n${helperStoppedText({ threadId: helperThreadId, description })}`,
  );
};

const taskStore = (
  runtime: Pick<TaskRuntime<unknown, { phase: string }, unknown, object>, "snapshot" | "commit">,
): Pick<ToolExecutionApi, "snapshot"> & { commit<T>(change: (tx: Tx) => Promise<T>, context: Context): Promise<T> } => ({
  snapshot: runtime.snapshot.bind(runtime),
  commit: async <T,>(change: (tx: Tx) => Promise<T>, context: Context): Promise<T> => {
    let out: T | undefined;
    await runtime.commit(async (tx) => {
      out = await change(tx);
      return undefined;
    }, context);
    return out as T;
  },
});

const busyReader = (
  store: Pick<ToolExecutionApi, "snapshot"> & { commit<T>(change: (tx: Tx) => Promise<T>, context: Context): Promise<T> },
  context: Context,
): BusyReader => ({
  agents: (id) => store.snapshot(StellaAgentsDoc, id, context),
  running: async (id) => (await store.snapshot(LiveDoc, id, context))?.run !== undefined,
  reporters: (id) => store.commit((tx) => liveReporters(tx, id), context),
});

const localView = async (
  store: Pick<ToolExecutionApi, "snapshot"> & { commit<T>(change: (tx: Tx) => Promise<T>, context: Context): Promise<T> },
  record: AgentRecord,
  context: Context,
): Promise<{
  live: LiveState | undefined;
  recent: Awaited<ReturnType<Tx["scanEntries"]>>["items"];
  latest: AssistantMessage | undefined;
  standing: AgentStanding;
}> => {
  const conversationId = record.conversationId as ConversationId;
  const [live, recent] = await Promise.all([
    store.snapshot(LiveDoc, conversationId, context),
    store.commit(async (tx) => (await tx.scanEntries({ conversationId, order: "descending" }, 40)).items, context),
  ]);
  const latest = recent.find((entry) => entry.kind === "pi.assistant")?.model?.[0] as AssistantMessage | undefined;
  const idle = live?.run === undefined;
  const stopped = idle && (wasStopped(record) || stoppedShort(recent));
  const running = !idle || (!stopped && (await agentsBusy(busyReader(store, context), conversationId).catch(() => false)));
  return {
    live,
    recent,
    latest,
    standing: standingOf({
      running,
      stopped,
      waitingFor: record.waiting?.waitingFor,
      outcome: latest?.stopReason === "error" ? "failed" : "completed",
    }),
  };
};

type TranscriptSummary = { latest: AssistantMessage | undefined; prose: string[]; stoppedShort: boolean; changedAt: number | undefined };

const timestampOf = (entry: { model?: readonly unknown[] } | undefined): number | undefined =>
  (entry?.model?.[0] as { timestamp?: number } | undefined)?.timestamp;

const transcriptSummary = (harness: Harness, conversationId: ConversationId, context: Context): Promise<TranscriptSummary> =>
  keptPerTranscript(harness, conversationId, "agent-list", async () => {
    const recent = await harness.commit(async (tx) => (await tx.scanEntries({ conversationId, order: "descending" }, 40)).items, context);
    const answers = recent
      .filter((entry) => entry.kind === "pi.assistant")
      .map((entry) => entry.model?.[0] as AssistantMessage | undefined)
      .filter((message): message is AssistantMessage => message !== undefined);
    return {
      latest: answers[0],
      prose: answers.map(textOf).filter((text) => text.trim()).reverse().slice(-5),
      stoppedShort: stoppedShort(recent),
      changedAt: timestampOf(recent[0]) ?? answers[0]?.timestamp,
    };
  });

const listedView = async (
  harness: Harness,
  record: AgentRecord,
  context: Context,
): Promise<{ live: LiveState | undefined; transcript: TranscriptSummary; standing: AgentStanding }> => {
  const conversationId = record.conversationId as ConversationId;
  const [live, transcript] = await Promise.all([harness.snapshot(LiveDoc, conversationId, context), transcriptSummary(harness, conversationId, context)]);
  const idle = live?.run === undefined;
  const stopped = idle && (wasStopped(record) || transcript.stoppedShort);
  const running = !idle || (!stopped && (await agentsBusy(busyReader(harness, context), conversationId).catch(() => false)));
  return {
    live,
    transcript,
    standing: standingOf({
      running,
      stopped,
      waitingFor: record.waiting?.waitingFor,
      outcome: transcript.latest?.stopReason === "error" ? "failed" : "completed",
    }),
  };
};

/** One line of the thread list. How an agent ended takes its last entries to tell; a working one needs only its newest. */
const threadRowView = async (
  harness: Harness,
  record: AgentRecord,
  context: Context,
): Promise<{ live: LiveState | undefined; changedAt: number | undefined; standing: AgentStanding }> => {
  const conversationId = record.conversationId as ConversationId;
  const live = await harness.snapshot(LiveDoc, conversationId, context);
  if (live?.run === undefined) {
    const { transcript, standing } = await listedView(harness, record, context);
    return { live, changedAt: transcript.changedAt, standing };
  }
  const newest = await harness.commit(async (tx) => (await tx.scanEntries({ conversationId, order: "descending" }, 1)).items[0], context);
  return {
    live,
    changedAt: timestampOf(newest),
    standing: standingOf({ running: true, stopped: false, waitingFor: record.waiting?.waitingFor, outcome: "completed" }),
  };
};

type TreeAgent = {
  threadId: string;
  record: AgentRecord;
  parentConversationId: ConversationId;
  parentThreadId?: string;
  given: number;
  reports: boolean;
};

const assertMessageSize = (message: string): void => {
  if (!message.trim()) throw new Error("The message is empty.");
  if (message.trim().length > AGENT_MESSAGE_MAX_CHARS) {
    throw new Error(`The message is over ${AGENT_MESSAGE_MAX_CHARS} characters. Send the essentials, or write the rest to a file and point to it.`);
  }
};

const senderOf = (self: StellaAgentRole, stellaThreadId: string): AgentMessageSender =>
  self.agentType === "orchestrator" || !self.threadId
    ? { threadId: stellaThreadId, label: "Stella" }
    : { threadId: self.threadId, label: self.description ?? "An agent" };

const CLAUDE_SIGN_IN_HELD_NOTE =
  "But its run is waiting for a Claude sign-in on this computer (the Claude login here ended), so it reads your message only once someone signs in to Claude here.";

const deliveredResult = (delivery: { threadId: string; outcome?: AgentMessageDelivery["outcome"] | "answered"; note?: string }) => ({
  output: [
    {
      type: "text" as const,
      text: `Delivered to ${delivery.threadId}.${
        delivery.outcome === "answered"
          ? " It was waiting on your answer to its question and has it now."
          : delivery.outcome === "steered"
          ? " It is working and reads it before its next step."
          : delivery.outcome === "resumed"
            ? " It was idle, so this started its next run."
            : delivery.outcome === "queued"
              ? " It goes to them as soon as they can take it."
              : delivery.outcome === "held"
                ? " It is held until it can take it."
                : ""
      }${delivery.note ? ` ${delivery.note}` : ""}`,
    },
  ],
});

type ThreadStore = Pick<ToolExecutionApi, "snapshot" | "conversationId"> & {
  commit<T>(change: (tx: Tx) => Promise<T>, context: Context): Promise<T>;
};

type ListedAgentRow = AgentDirectoryAgentRow & { runningTools?: string[]; heldMessages?: number };

const HISTORY_ENTRY_KINDS: ReadonlySet<string> = new Set(["pi.user", "pi.assistant", "pi.tool-result"]);

type DirectoryLedger = {
  agents: readonly AgentDirectoryAgentRow[];
  unavailable?: string;
};

const DIRECTORY_THREAD_IDS_MAX = 200;
const TURN_END_LIST_SHARED_MS = 2_000;
const SENT_TRACKED_MAX = 32;
const PEERS_TRACKED_MAX = 16;

const MOVE_RETRY_BASE_MS = 2_000;
const MOVE_WAIT_POLL_MS = 1_000;
const MOVE_RETRY_MAX_MS = 60_000;

const abortableDelay = (ms: number, context: Context): Promise<void> =>
  new Promise((resolve, reject) => {
    const signal = context.abortSignal;
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted."));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

const workerModelTools = (): ToolRegistration[] => WORKER_MODEL_TOOLS.map((name) => ({ name }) as ToolRegistration);

export function stellaAgents(host: StellaAgentsHost) {
  const execution = host.execution;
  const agentsMove = execution?.moveAgent !== undefined && execution.agentTarget !== undefined;
  const switchTo =
    execution && (execution.moveBrain || execution.switchBrainModel || agentsMove || host.agentModel)
      ? switchToTool(execution, host.rootPlacement, (args, api, context) => agentSwitch(args, api, context))
      : undefined;
  const nextTurn = async (tx: Tx, home: ConversationId, input: ReporterInput): Promise<void> => {
    const state = await tx.doc(StellaAgentsDoc, home);
    const stamped = { ...input, stops: stopsOf(state.agents[input.threadId]) };
    const reporter = await tx.createTask(Reporter, stamped, { ownership: { kind: "conversation" }, background: true, conversationId: home });
    state.calls[`turn:${reporter}`] = { threadId: input.threadId, reporter };
  };
  const remindIdleStarter = async (tx: Tx, own: ConversationId, starter: StellaAgentRole, settling: number): Promise<void> => {
    const home = starter.parentConversationId as ConversationId | undefined;
    if (starter.agentType === "orchestrator" || home === undefined || !starter.threadId) return;
    const record = (await tx.doc(StellaAgentsDoc, home)).agents[starter.threadId];
    if (!record || wasStopped(record)) return;
    if ((await tx.doc(LiveDoc, own)).run !== undefined) return;
    if (await inputComing(tx, home, { threadId: starter.threadId, conversationId: own }, { placed: true })) return;
    const waitingOnIt = await helpersWaitingOnStarter(tx, own, { except: settling, untold: true });
    if (waitingOnIt.length === 0) return;
    await markHelpersTold(tx, own, waitingOnIt.map((helper) => helper.threadId));
    await nextTurn(tx, home, {
      threadId: starter.threadId,
      conversationId: own,
      message: helperWaitsOnYouText(waitingOnIt),
      wake: true,
      owed: waitingOnIt.map((helper) => helper.threadId),
    });
  };
  const markMovedAway = async (
    tx: Tx,
    home: ConversationId,
    threadId: string,
    agentConversationId: number,
    moved: { deviceId: string },
  ): Promise<void> => {
    const state = await tx.doc(StellaAgentsDoc, home);
    const agent = state.agents[threadId];
    if (!agent || agent.moved) return;
    const given = Object.entries(state.calls).filter(([, call]) => call.threadId === threadId).map(([key]) => `moved:${key}`);
    noteRemote(state, threadId, { kind: "started", seen: given.slice(0, -1) });
    agent.moved = true;
    agent.away = true;
    delete agent.engine;
    agent.placement = moved.deviceId === AGENT_MOVE_CLOUD ? { kind: "cloud" } : { kind: "device", deviceId: moved.deviceId };
    agent.startedAt ??= Date.now();
    if (agent.held?.length) {
      await nextTurn(tx, home, { threadId, conversationId: agentConversationId, message: agent.held.join("\n\n") });
      delete agent.held;
    }
  };
  const Reporter = defineTask<ReporterInput, ReporterState, null>({
    name: "stella.agent-reporter",
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: async (reporter, runtime, context) => {
        const { threadId, message } = reporter.input;
        const agentConversationId = reporter.input.conversationId as ConversationId;
        const carried = reporter.state.checkpoint.carried;
        if (carried === undefined) {
          await runtime.commit(async (tx) => {
            const agent = (await tx.doc(StellaAgentsDoc, runtime.conversationId)).agents[threadId];
            if (
              agent &&
              wasStopped(agent) &&
              (stoppedSince(agent, reporter.input) || agentInputAction("stopped", reporterSender(reporter.input)) === "hold")
            ) {
              agent.held = [...(agent.held ?? []), message];
              return { status: "terminal", outcome: { status: "completed", result: null } };
            }
            if (!agent?.held?.length && !agent?.moved && (await takeStellaReply(tx, agentConversationId, message))) {
              return { status: "terminal", outcome: { status: "completed", result: null } };
            }
            const owed = reporter.input.owed;
            if (owed?.length) {
              const still = new Set((await helpersWaitingOnStarter(tx, agentConversationId)).map((helper) => helper.threadId));
              const helpers = (await tx.doc(StellaAgentsDoc, agentConversationId)).agents;
              const waitingOnIt = owed.some((id) => {
                const helper = helpers[id];
                return still.has(id) || (helper !== undefined && runsElsewhere(helper));
              });
              if (!waitingOnIt && !reporter.input.nudge) return { status: "terminal", outcome: { status: "completed", result: null } };
            }
            if (reporter.input.nudge) {
              const coming = await inputComing(
                tx,
                runtime.conversationId,
                { threadId, conversationId: agentConversationId },
                { placed: true, except: Number(reporter.id) },
              );
              if (coming || (await tookInputAfter(tx, agentConversationId, reporter.input.after))) {
                if (owed?.length) {
                  const helpers = (await tx.doc(StellaAgentsDoc, agentConversationId)).agents;
                  for (const id of owed) {
                    const helper = helpers[id];
                    if (helper?.waiting) delete helper.waiting.told;
                    if (helper) delete helper.toldWaitingAt;
                  }
                }
                return { status: "terminal", outcome: { status: "completed", result: null } };
              }
            }
            const held = [...(agent?.held ?? [])];
            if (agent) {
              delete agent.held;
              delete agent.stopped;
              delete agent.paused;
              delete agent.waiting;
              if (reporterSender(reporter.input) !== "other") delete agent.finished;
            }
            const role = await tx.doc(StellaAgentDoc, agentConversationId);
            if (role.waiting) delete role.waiting;
            return { status: "running", checkpoint: { phase: "deliver", carried: held } };
          }, context);
          return;
        }
        let moveFailed: string | undefined;
        for (;;) {
          const moving = (await runtime.snapshot(StellaAgentDoc, agentConversationId, context))?.moving;
          if (!moving) break;
          if (!moving.sent && (await runtime.snapshot(LiveDoc, agentConversationId, context))?.run !== undefined) {
            await abortableDelay(MOVE_WAIT_POLL_MS, context);
            continue;
          }
          const move = await takeMove(runtime, agentConversationId, context, (tx, moved) =>
            markMovedAway(tx, runtime.conversationId, threadId, reporter.input.conversationId, moved),
          );
          if (move && "failed" in move) moveFailed = moveFailedText(move.failed);
          break;
        }
        const { record: current } = await helperFacts(runtime, runtime.conversationId, threadId, context);
        if (current?.moved) {
          const remote = remoteHostOf(current);
          const text = [...carried, message].join("\n\n");
          const offline = await (async () => {
            if (remote) await remote.message({ key: `moved:${reporter.id}`, threadId, message: text, framed: true }, context);
            else await host.directory?.message({ key: `moved:${reporter.id}`, to: threadId, text, from: { threadId: STELLA_MESSAGE_TARGET, label: "Stella" } }, context);
            return false;
          })().catch((error: unknown) => {
            if (isDeviceOfflineError(error)) return true;
            throw error;
          });
          await runtime.commit(async (tx) => {
            const agent = offline ? (await tx.doc(StellaAgentsDoc, runtime.conversationId)).agents[threadId] : undefined;
            if (agent) agent.held = [...(agent.held ?? []), ...carried, message];
            return { status: "terminal", outcome: { status: "completed", result: null } };
          }, context);
          return;
        }
        const self = await roleOf(runtime, runtime.conversationId, context);
        const facts = await helperFacts(runtime, runtime.conversationId, threadId, context, Number(reporter.id));
        const run: AgentRun = {
          threadId,
          agentConversationId,
          parentConversationId: runtime.conversationId,
          runId: `agent-run:${reporter.id}`,
          ...(self.agentType !== "orchestrator" && self.parentConversationId !== undefined && self.threadId
            ? { parentThreadId: self.threadId }
            : {}),
          depth: self.depth + 1,
          attempt: facts.attempt,
          description: facts.record?.description ?? threadId,
        };
        let settled: SettledSubmissionRecord | undefined;
        let refused: string | undefined;
        let end: AgentRunEnd = {};
        const runStartedAt = Date.now();
        let submitted = false;
        let switchesAtSubmit = 0;
        let placementChanged = false;
        try {
          try {
            await host.beginAgentRun?.(run, context);
            const agent = await runtime.conversation(agentConversationId, context);
            if (!agent) throw new Error(`Agent ${threadId} no longer exists.`);
            const model = host.ensureModel ? (await runtime.snapshot(AgentDoc, agentConversationId, context))?.model : undefined;
            if (model) await host.ensureModel?.(model, context);
            if ((await helperFacts(runtime, runtime.conversationId, threadId, context)).record?.catchUp) {
              await catchUpFromLog(agentConversationId, threadId, context);
              await runtime.commit(async (tx) => {
                const current = (await tx.doc(StellaAgentsDoc, runtime.conversationId)).agents[threadId];
                if (current) delete current.catchUp;
                return undefined;
              }, context);
            }
            await switchSettled(agentConversationId);
            switchesAtSubmit = await switchesOf(runtime, agentConversationId, context);
            let admitted: SubmissionId | undefined;
            let heldByStop = false;
            await runtime.commit(async (tx) => {
              const current = (await tx.doc(StellaAgentsDoc, runtime.conversationId)).agents[threadId];
              if (current?.moved || (execution?.moveAgent && (await tx.doc(StellaAgentDoc, agentConversationId)).moving !== undefined)) {
                placementChanged = true;
                return { status: "running", checkpoint: { phase: "deliver", carried: [...(moveFailed ? [moveFailed] : []), ...carried] } };
              }
              if (current && wasStopped(current)) {
                heldByStop = true;
                if (reporter.input.report || reporter.input.note) {
                  await nextTurn(tx, runtime.conversationId, { ...reporter.input, message: [...carried, message].join("\n\n") });
                } else {
                  current.held = [...carried, message, ...(current.held ?? [])];
                }
                return { status: "running", checkpoint: { phase: "report", status: "canceled", stopped: true } };
              }
              // After a restart it runs again, and the commit that first gave it this input already dropped them. Looking
              // again reads every agent the conversation ever had, for each one that is running.
              const given = await tx.submissionByRequest(agentConversationId, `agent-msg:${reporter.id}`);
              const dropOutdated = given
                ? undefined
                : await outdatedFailures(
                    tx,
                    (self.parentConversationId as ConversationId | undefined) ?? runtime.conversationId,
                    threadId,
                  );
              admitted = await agent.admit(tx, {
                type: "input",
                content: [...(moveFailed ? [moveFailed] : []), ...carried, message].join("\n\n"),
                whenBusy: reporter.input.wake ? "followUp" : "steer",
                requestId: `agent-msg:${reporter.id}`,
              });
              await answerQueued(tx, agent, agentConversationId);
              dropOutdated?.();
              // From here it only waits, for hours at times. Waiting again after a restart is progress: without a new state
              // the fifth restart would end the task (`settings.restartLimit`), and the agent's result would go unreported.
              const { checkpoint } = reporter.state;
              return { status: "running", checkpoint: { ...checkpoint, joined: (checkpoint.joined ?? 0) + 1 } };
            }, context);
            if (placementChanged) return;
            if (heldByStop) {
              end = { aborted: true };
              return;
            }
            const submission = admitted === undefined ? undefined : await boundHarness?.submission(admitted, context);
            if (!submission) throw new Error(`Agent ${threadId}'s input was not admitted.`);
            submitted = true;
            const own = await submission.wait(context);
            settled = own;
            if (own.status === "unanswered" && own.reason === OUTDATED_INPUT) {
              end = { switched: true };
              await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
              return;
            }
            if (own.status === "unanswered" && own.reason !== "aborted") {
              await runtime
                .commit(async (tx) => {
                  await answerQueued(tx, agent, agentConversationId);
                  return undefined;
                }, context)
                .catch((error: unknown) => {
                  if (context.abortSignal?.aborted) throw error;
                  console.warn("[stella-agents] starting a task's queued input after its failed run failed", { threadId, error });
                });
            }
          } catch (error) {
            if (context.abortSignal?.aborted) throw error;
            refused = error instanceof Error ? error.message : String(error);
          }
          const withdrawn = settled?.status === "unanswered" && settled.reason === "aborted" && settled.entry === undefined;
          const switched =
            settled?.status === "unanswered" &&
            settled.reason === "aborted" &&
            (await switchesOf(runtime, agentConversationId, context)) !== switchesAtSubmit &&
            !wasStoppedRecord((await runtime.snapshot(StellaAgentsDoc, runtime.conversationId, context))?.agents[threadId]);
          if (switched) {
            end = { switched: true };
            await runtime.commit(async (tx) => {
              if (withdrawn) await nextTurn(tx, runtime.conversationId, { ...reporter.input, message: [...carried, message].join("\n\n") });
              return { status: "terminal", outcome: { status: "completed", result: null } };
            }, context);
            return;
          }
          if (settled?.status === "unanswered" && settled.reason === "aborted") end = { aborted: true };
          else if (refused !== undefined || settled === undefined) end = { error: refused ?? "The agent did not run." };
          else if (settled.status === "unanswered") end = { error: unansweredText(settled) };
          if (settled?.status === "unanswered" && settled.reason === "aborted") await dropMove(runtime, agentConversationId, context);
          const move =
            settled?.status === "done" && settled.type === "input"
              ? await takeMove(runtime, agentConversationId, context, (tx, moved) =>
                  markMovedAway(tx, runtime.conversationId, threadId, reporter.input.conversationId, moved),
                )
              : undefined;
          if (move && settled?.status === "done" && settled.type === "input") {
            const answered = settled.answer;
            for (const note of (await runtime.snapshot(StellaAgentDoc, agentConversationId, context))?.notes ?? []) {
              await deliverNote(runtime.conversationId, note, context, (id) => runtime.conversation(id, context)).catch(() => false);
            }
            await runtime.commit(async (tx) => {
              await settleNotes(tx, agentConversationId);
              const state = await tx.doc(StellaAgentsDoc, runtime.conversationId);
              const agent = state.agents[threadId];
              if (agent && !agent.reported.includes(answered)) agent.reported.push(answered);
              if ("failed" in move) {
                await nextTurn(tx, runtime.conversationId, { threadId, conversationId: reporter.input.conversationId, message: moveFailedText(move.failed) });
              }
              return { status: "terminal", outcome: { status: "completed", result: null } };
            }, context);
            return;
          }
          const ownSwitch =
            settled?.status === "done" && settled.type === "input" ? await takeSwitch(runtime, agentConversationId, { input: `agent-msg:${reporter.id}`, answer: Number(settled.answer) }, context) : undefined;
          if (ownSwitch && settled?.status === "done" && settled.type === "input") {
            const answered = settled.answer;
            for (const note of (await runtime.snapshot(StellaAgentDoc, agentConversationId, context))?.notes ?? []) {
              await deliverNote(runtime.conversationId, note, context, (id) => runtime.conversation(id, context)).catch(() => false);
            }
            await runtime.commit(async (tx) => {
              await settleNotes(tx, agentConversationId);
              const agent = (await tx.doc(StellaAgentsDoc, runtime.conversationId)).agents[threadId];
              if (agent && !agent.reported.includes(answered)) agent.reported.push(answered);
              if (ownSwitch !== "taken") {
                await switchTaken(tx, agentConversationId, `agent-msg:${reporter.id}`);
                await nextTurn(tx, runtime.conversationId, { threadId, conversationId: reporter.input.conversationId, message: ownSwitch.text, wake: true });
              }
              return { status: "terminal", outcome: { status: "completed", result: null } };
            }, context);
            return;
          }
          const answered = settled?.status === "done" && settled.type === "input" ? settled.answer : undefined;
          const stellaThread = answered !== undefined ? await host.directory?.conversationId(context).catch(() => undefined) : undefined;
          let turn: Awaited<ReturnType<typeof turnToStarter>> | undefined;
          if (answered !== undefined) {
            await runtime.commit(async (tx) => {
              turn = await turnToStarter(tx, agentConversationId, `agent-msg:${reporter.id}`, answered, stellaThread);
              return undefined;
            }, context);
          }
          const standingAtEnd =
            answered !== undefined
              ? await waitStanding(taskStore(runtime), agentConversationId, context, { atEnd: true, turn: answered }).catch((error: unknown) => {
                  console.warn("[stella-agents] checking what can wake a task failed", { threadId, error });
                  return undefined;
                })
              : undefined;
          const wakersAtEnd = standingAtEnd?.wakers;
          const wasFinished =
            answered !== undefined && (await runtime.snapshot(StellaAgentsDoc, runtime.conversationId, context))?.agents[threadId]?.finished === true;
          const startedWork =
            wasFinished && wakersAtEnd !== undefined && wakersAtEnd.length > 0
              ? await (host.startedWakeSince?.(threadId, runStartedAt) ?? Promise.resolve(false)).catch(() => false)
              : false;
          const usage = boundHarness ? await planUsage.note(boundHarness, agentConversationId, context) : undefined;
          const hostNote = usage ?? (answered !== undefined ? await host.runNote?.(run, context).catch(() => undefined) : undefined);
          await runtime.commit(async (tx) => {
            const send = await settleNotes(tx, agentConversationId);
            const next = (report?: string, status?: AgentAttemptOutcome): { status: "running"; checkpoint: ReporterState } => ({
              status: "running",
              checkpoint: {
                phase: "report",
                ...(report === undefined ? {} : { report, ...(status ? { status } : {}) }),
                ...(send.length ? { notes: send } : {}),
              },
            });
            const state = await tx.doc(StellaAgentsDoc, runtime.conversationId);
            const agent = state.agents[threadId];
            const description = agent?.description ?? threadId;
            if (agent && withdrawn && (reporter.input.report || reporter.input.note)) {
              await nextTurn(tx, runtime.conversationId, { ...reporter.input, message: [...carried, message].join("\n\n") });
            } else if (agent && (withdrawn || (!submitted && carried.length > 0))) {
              agent.held = [...carried, ...(withdrawn ? [message] : []), ...(agent.held ?? [])];
            }
            const role = await tx.doc(StellaAgentDoc, agentConversationId);
            const passOn = role.done !== undefined && answered !== undefined && (await laterInputAnswered(tx, { id: reporter.id, input: reporter.input, conversationId: runtime.conversationId }, agentConversationId, answered));
            const done = passOn ? undefined : role.done;
            if (done) delete role.done;
            const withNote = (text: string) => [text, hostNote ?? ""].filter((part) => part.trim()).join("\n\n");
            const toParentAgent = self.agentType !== "orchestrator";
            const reportDone = () => {
              const result = withNote(done!.text);
              end = { answer: result, finished: true };
              if (agent) {
                delete agent.waiting;
                answerStarterThrough(agent, answered);
                agent.finished = true;
                if (answered !== undefined && !agent.reported.includes(answered)) agent.reported.push(answered);
              }
              return next(
                completedReport({ threadId, description, result, toParentAgent, ...(reporter.input.fromUser ? { userMessage: message } : {}) }),
                "completed",
              );
            };
            if (refused !== undefined || settled === undefined) {
              if (done) return reportDone();
              return next(failedReport({ threadId, description, error: refused ?? "The agent did not run." }), "failed");
            }
            if (settled.status === "unanswered") {
              if (done) return reportDone();
              if (settled.reason === "aborted") {
                return { status: "running", checkpoint: { phase: "report", status: "canceled", stopped: true, ...(send.length ? { notes: send } : {}) } };
              }
              return next(failedReport({ threadId, description, error: unansweredText(settled) }), "failed");
            }
            if (settled.type !== "input" || !agent) return next();
            const answer = (await tx.entry(AssistantEntry, settled.answer))?.model?.[0] as AssistantMessage | undefined;
            if (done) return reportDone();
            if (answer && isSafeguardBlock(answer)) {
              const error = agentFailureText(answer);
              end = { answer: "", error };
              if (agent.reported.includes(settled.answer)) return next();
              agent.reported.push(settled.answer);
              answerStarterThrough(agent, settled.answer);
              return next(failedReport({ threadId, description, error }), "failed");
            }
            if (answer?.stopReason === "error") {
              const error = agentFailureText(answer);
              end = { answer: "", error };
              if (agent.reported.includes(settled.answer)) return next();
              agent.reported.push(settled.answer);
              answerStarterThrough(agent, settled.answer);
              return next(failedReport({ threadId, description, error: withNote(error) }), "failed");
            }
            const idle = (extraWakers: string[] = []): { status: "running"; checkpoint: ReporterState } => {
              const wakers = wakersAtEnd === undefined ? undefined : [...wakersAtEnd, ...extraWakers];
              const waitingFor = idleWaitingFor(wakers);
              end = { answer: "", waiting: true, waitingFor, ...(wakers ? { wakers } : {}) };
              agent.waiting = { waitingFor, at: Date.now(), ...(wakers ? { wakers } : {}) };
              return {
                status: "running",
                checkpoint: { phase: "report", status: "completed", waiting: true, waitingFor, ...(send.length ? { notes: send } : {}) },
              };
            };
            const finishedAgain = (): { status: "running"; checkpoint: ReporterState } => {
              delete agent.waiting;
              end = { answer: "", finished: true };
              return { status: "running", checkpoint: { phase: "report", status: "completed", ...(send.length ? { notes: send } : {}) } };
            };
            if (passOn) return idle();
            if (agent.reported.includes(settled.answer)) return agent.finished === true ? finishedAgain() : idle();
            agent.reported.push(settled.answer);
            const said = turn as Awaited<ReturnType<typeof turnToStarter>> | undefined;
            const owes = said !== undefined && (said.tookStarter || owesStarterOf(agent));
            if (startedWork) delete agent.finished;
            const finished = agent.finished === true && !owes;
            if (said) noteStarterTurn(agent, said);
            const coming = await inputComing(
              tx,
              runtime.conversationId,
              { threadId, conversationId: agentConversationId },
              { placed: true, except: Number(reporter.id) },
            );
            const waitingOnYou = coming
              ? []
              : await takeWaitingOnYou(tx, agentConversationId, standingAtEnd?.elsewhereWaitingOnYou ?? [], said?.messaged ?? []);
            const owedHelpers =
              (standingAtEnd?.elsewhereWaitingOnYou.length ?? 0) > 0 || (await helpersWaitingOnStarter(tx, agentConversationId)).length > 0;
            const verdict = quietEndVerdict({
              quiet: said !== undefined && !said.sent && !coming && !reporter.input.fromUser,
              owesStarter: owes,
              nudged: reporter.input.nudge === true || isIdleStopNudge(message),
              backstop: reporter.input.backstop === true,
              finished,
              wakers: wakersAtEnd,
              owedHelpers,
              scheduled: agent.scheduled === true,
            });
            const remind = verdict.kind === "remind";
            if (remind || waitingOnYou.length > 0) {
              await nextTurn(tx, runtime.conversationId, {
                threadId,
                conversationId: reporter.input.conversationId,
                message: [waitingOnYou.length > 0 ? helperWaitsOnYouText(waitingOnYou) : "", remind ? IDLE_STOP_NUDGE : ""].filter(Boolean).join("\n\n"),
                wake: true,
                ...(remind ? { nudge: true as const, after: settled.answer, ...(verdict.backstop ? { backstop: true as const } : {}) } : {}),
                ...(waitingOnYou.length > 0 ? { owed: waitingOnYou.map((helper) => helper.threadId) } : {}),
              });
              return idle([INPUT_ON_ITS_WAY_WAKER]);
            }
            if (verdict.kind === "silent-end") {
              const result = withNote(silentEndReport(said?.lastWords));
              end = { answer: result, finished: true };
              delete agent.waiting;
              answerStarterThrough(agent, settled.answer);
              agent.finished = true;
              return next(completedReport({ threadId, description, result, toParentAgent }), "completed");
            }
            if (verdict.kind === "finished") {
              agent.finished = true;
              return finishedAgain();
            }
            return idle();
          }, context);
        } finally {
          host.agentLog?.kick(agentConversationId);
          if (!placementChanged) await host.endAgentRun?.(run, context, end);
        }
      },
      report: async (reporter, runtime, context) => {
        const { waiting, notes } = reporter.state.checkpoint;
        let { report } = reporter.state.checkpoint;
        let stopped = reporter.state.checkpoint.stopped === true || reporter.state.checkpoint.paused === true;
        const topLevel = await roleOf(runtime, runtime.conversationId, context).then(
          (role) => role.agentType === "orchestrator" || role.parentConversationId === undefined,
        );
        const record = (await runtime.snapshot(StellaAgentsDoc, runtime.conversationId, context))?.agents[reporter.input.threadId];
        const stoppedLate = !stopped && topLevel && record !== undefined && wasStopped(record);
        if (stoppedLate && !waiting) {
          stopped = true;
          report = undefined;
        }
        for (const note of notes ?? []) {
          await deliverNote(runtime.conversationId, note, context, (id) => runtime.conversation(id, context));
        }
        if (waiting && stoppedLate && host.agentStopped) {
          const live = await runtime.snapshot(LiveDoc, reporter.input.conversationId as ConversationId, context);
          if (live?.run === undefined) {
            await host.agentStopped({ threadId: reporter.input.threadId, description: record?.description ?? reporter.input.threadId }, context);
          }
        }
        if (waiting) {
          const starter = await roleOf(runtime, runtime.conversationId, context);
          await runtime.commit(async (tx) => {
            await remindIdleStarter(tx, runtime.conversationId as ConversationId, starter, Number(reporter.id));
            return { status: "terminal", outcome: { status: "completed", result: null } };
          }, context);
          return;
        }
        const status: AgentAttemptOutcome | undefined = stopped
          ? "canceled"
          : report === undefined
            ? undefined
            : reportStatusOf({ status: reporter.state.checkpoint.status, text: report });
        const self = await roleOf(runtime, runtime.conversationId, context);
        if (stopped && report === undefined) {
          const reporters: BusyReader["reporters"] = async (id) => {
            let found: Awaited<ReturnType<BusyReader["reporters"]>> = [];
            await runtime.commit(async (tx) => {
              found = await liveReporters(tx, id);
              return undefined;
            }, context);
            return found;
          };
          await wakeWaitingStarter(
            runtime,
            {
              agents: (id) => runtime.snapshot(StellaAgentsDoc, id, context),
              running: async (id) => (await runtime.snapshot(LiveDoc, id, context))?.run !== undefined,
              reporters,
            },
            self,
            reporter.input.threadId,
            async (helpers) =>
              (await helpersElsewhere(await runtime.snapshot(StellaAgentsDoc, runtime.conversationId, context), helpers, context)).some(
                (helper) => helper.atWork,
              ),
            async (to, message) => {
              await runtime.commit(async (tx) => {
                await nextTurn(tx, to.home, { threadId: to.threadId, conversationId: to.conversationId, message, report: true });
                return undefined;
              }, context);
            },
            context,
          ).catch((error: unknown) => console.warn(`[agents] waking a waiting starter failed: ${error instanceof Error ? error.message : String(error)}`));
        }
        if (stopped && host.agentStopped && (self.agentType === "orchestrator" || self.parentConversationId === undefined)) {
          const live = await runtime.snapshot(LiveDoc, reporter.input.conversationId as ConversationId, context);
          if (live?.run === undefined) {
            const agent = (await runtime.snapshot(StellaAgentsDoc, runtime.conversationId, context))?.agents[reporter.input.threadId];
            await host.agentStopped(
              { threadId: reporter.input.threadId, description: agent?.description ?? reporter.input.threadId },
              context,
            );
          }
        }
        const origin =
          self.agentType === "orchestrator" || self.parentConversationId === undefined
            ? (await runtime.snapshot(StellaAgentsDoc, runtime.conversationId, context))?.agents[reporter.input.threadId]?.origin
            : undefined;
        if (report === undefined && origin && host.deliverReport) {
          await host.deliverReport(
            {
              rootConversationId: runtime.conversationId,
              threadId: reporter.input.threadId,
              text: "",
              requestId: `agent-report:${reporter.id}`,
              origin,
              settled: true,
              ...(stopped ? { status: "canceled" as const } : {}),
            },
            context,
          );
        }
        const fromLedger = report !== undefined && host.reportsFromLedger?.() === true;
        if (report !== undefined && (self.agentType === "orchestrator" || self.parentConversationId === undefined)) {
          const delivery: AgentReport = {
            rootConversationId: runtime.conversationId,
            threadId: reporter.input.threadId,
            text: report,
            status: status ?? "completed",
            requestId: `agent-report:${reporter.id}`,
            ...(origin ? { origin } : {}),
          };
          if (fromLedger) {
            await host.deliverReport?.({ ...delivery, ledger: true }, context);
          } else if (host.deliverReport) {
            await host.deliverReport(delivery, context);
          } else {
            const root = await runtime.conversation(runtime.conversationId, context);
            await root?.submit({ type: "input", content: report, whenBusy: "followUp", onAbort: "keep", requestId: delivery.requestId }, context);
          }
          if (host.agentReported && !origin) {
            const state = await runtime.snapshot(StellaAgentsDoc, runtime.conversationId, context);
            const agent = state?.agents[reporter.input.threadId];
            host.agentReported({
              threadId: reporter.input.threadId,
              description: agent?.description ?? reporter.input.threadId,
              status: delivery.status ?? "completed",
              failed: delivery.status === "failed",
              report,
              attempt: attemptOf(state, reporter.input.threadId, Number(reporter.id)),
            });
          }
        }
        await runtime.commit(async (tx) => {
          if (!fromLedger && report !== undefined && self.agentType !== "orchestrator" && self.parentConversationId !== undefined && self.threadId) {
            await nextTurn(tx, self.parentConversationId as ConversationId, { threadId: self.threadId, conversationId: runtime.conversationId, message: report, report: true });
          }
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, context);
      },
    },
    abort: (_reporter, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  const childRun = (caller: RunsOn): RunsOn => {
    const parent = caller.model && standardSpeed(caller.model);
    const thinking = caller.thinkingLevel ? { thinkingLevel: caller.thinkingLevel } : {};
    if (parent?.provider !== STELLA_PROVIDER_ID) {
      return { model: parent, ...thinking };
    }
    const parsed = parseStellaModelId(parent.modelId);
    return {
      model: parsed ? { provider: STELLA_PROVIDER_ID, modelId: stellaModelId("general", parsed.alias) } : parent,
      ...thinking,
    };
  };

  const sameEngine = (caller: RunsOn, placement: StellaPlacement): string | undefined => {
    if (!caller.model || !onCliEngine(caller.model)) return undefined;
    if (placement.kind === "cloud" && computerOnlyProviderOf(caller.model.provider)) return undefined;
    return cliEnginePick(standardSpeed(caller.model), caller.thinkingLevel);
  };

  const chooseAgentModel = async (
    requested: string,
    caller: RunsOn,
    placement: StellaPlacement | undefined,
    context: Context,
  ): Promise<AgentModelChoice> => {
    if (host.agentModel) return await host.agentModel(requested, caller, placement, context);
    if (placement) return { there: true };
    if (requested.startsWith("stella/") && caller.model?.provider === STELLA_PROVIDER_ID) {
      return { runsOn: { model: { provider: STELLA_PROVIDER_ID, modelId: stellaModelId("general", requested) } } };
    }
    throw new Error(
      caller.model?.provider === STELLA_PROVIDER_ID
        ? `Agents here run on Stella's models, so "${requested}" can't run here. Pick a "stella/..." model, or omit model to use the configured one.`
        : `Agents here run on this conversation's own model, so "${requested}" can't run here. Omit model to use it.`,
    );
  };

  type SwitchStore = {
    commit(change: (tx: Tx) => Promise<undefined>, context: Context): Promise<unknown>;
    snapshot: ToolExecutionApi["snapshot"];
    conversation(id: ConversationId, context: Context): Promise<Pick<ConversationHandle, "abort"> | undefined>;
  };
  const switchesInFlight = new Map<ConversationId, Promise<unknown>>();
  const switchSettled = async (agentConversationId: ConversationId): Promise<void> => {
    await switchesInFlight.get(agentConversationId)?.catch(() => undefined);
  };
  const switchesOf = async (store: Pick<SwitchStore, "snapshot">, agentConversationId: ConversationId, context: Context) =>
    (await store.snapshot(StellaAgentDoc, agentConversationId, context))?.switches ?? 0;

  const runsOnAlready = (agent: { model?: ModelRef; thinkingLevel?: ModelThinkingLevel | null } | undefined, runsOn: RunsOn): boolean =>
    agent?.model?.provider === runsOn.model?.provider &&
    agent?.model?.modelId === runsOn.model?.modelId &&
    (agent?.thinkingLevel ?? undefined) === runsOn.thinkingLevel;

  const switchModel = (
    store: SwitchStore,
    agentConversationId: ConversationId,
    runsOn: SwitchedRunsOn,
    context: Context,
    interrupt = true,
  ): Promise<{ interrupted: boolean } | undefined> => {
    const work = (switchesInFlight.get(agentConversationId) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        const agent = await store.snapshot(AgentDoc, agentConversationId, context);
        const already = runsOnAlready(agent, runsOn);
        const moved = !sameBaseModel(agent?.model, runsOn.model);
        const live = await store.snapshot(LiveDoc, agentConversationId, context);
        // Explicitly reselecting the model also asks for a fresh response. Don't replay a native tool mid-effect.
        const generating = live?.generation !== undefined && !live.tools?.length;
        const cutsStep = live?.run !== undefined && (generating || onCliEngine(agent?.model) || onCliEngine(runsOn.model));
        if (already && !(interrupt && cutsStep)) return undefined;
        // Nobody asked for the running step to end: another model waits until it has, and a new reasoning or speed
        // setting is taken up between two steps.
        if (cutsStep && !interrupt && moved) return undefined;
        await host.ensureModel?.(runsOn.model, context);
        const interrupted = cutsStep && interrupt;
        if (interrupted) {
          await store.commit(async (tx) => {
            const role = await tx.doc(StellaAgentDoc, agentConversationId);
            role.switches = (role.switches ?? 0) + 1;
            role.cut = { cause: "model-switch", at: Date.now() };
            return undefined;
          }, context);
          await (await store.conversation(agentConversationId, context))?.abort(context);
        }
        if (already) return { interrupted };
        const adopt = () =>
          store.commit(async (tx) => {
            await configure(tx, agentConversationId, {
              model: runsOn.model,
              thinkingLevel: runsOn.thinkingLevel ?? null,
              ...(moved ? { extensions: { ...agentToolSelection, ...engineExtensionChange(runsOn.model) } } : {}),
            });
            return undefined;
          }, context);
        if (moved) {
          await host.fitModel?.(agentConversationId, runsOn.model, adopt, context).catch((error: unknown) =>
            console.warn("[stella-agents] fitting a task to its new model failed", { agentConversationId, error }),
          );
        }
        await adopt();
        return { interrupted };
      });
    switchesInFlight.set(agentConversationId, work);
    void work
      .finally(() => {
        if (switchesInFlight.get(agentConversationId) === work) switchesInFlight.delete(agentConversationId);
      })
      .catch(() => undefined);
    return work;
  };

  const switchTarget = async (requested: string, caller: RunsOn, context: Context): Promise<SwitchedRunsOn & { label: string }> => {
    const choice = await chooseAgentModel(requested, caller, undefined, context);
    const runsOn = "runsOn" in choice ? choice.runsOn : undefined;
    if (!runsOn?.model) {
      throw new Error(`"${requested}" can't run a task that already exists here. Start a new agent on it with spawn_agent instead.`);
    }
    return {
      model: runsOn.model,
      ...(runsOn.thinkingLevel ? { thinkingLevel: runsOn.thinkingLevel } : {}),
      label: agentMoveModel(runsOn.model, runsOn.thinkingLevel) ?? requested,
    };
  };

  const switchFailedText = (error: unknown): string =>
    `[switch_to: your model switch did not happen: ${error instanceof Error ? error.message : String(error)} You still run on the model you had, with everything as you left it; carry on with your work.]`;

  const setCloudModel = async (store: Pick<SwitchStore, "commit">, agentConversationId: ConversationId, model: string, context: Context, from?: string) => {
    await store.commit(async (tx) => {
      const role = await tx.doc(StellaAgentDoc, agentConversationId);
      if (from !== undefined && role.cloudModel !== from) return undefined;
      if (from !== undefined || role.cloudModel !== undefined) delete role.ownModel;
      role.cloudModel = model;
      return undefined;
    }, context);
  };

  const noteOwnModel = (agentConversationId: ConversationId, threadId: string | undefined, model: string | undefined, was: string | undefined): void => {
    const note = host.directory?.noteModel;
    const harness = boundHarness;
    if (!note || !harness || !threadId || !model || !was || model === was) return;
    void note({ threadId, model, was })
      .then(async (noted) => {
        if (noted) await setCloudModel(harness, agentConversationId, model, BACKGROUND_CONTEXT, was);
      })
      .catch((error: unknown) => console.warn("[stella-agents] Stella's cloud did not take an agent's own model switch", { threadId, error }));
  };

  /** What an agent here runs on, when the model the cloud names for its next run is the one it named before. */
  const keptModel = async (
    harness: Harness,
    args: { agentKey: string; threadId?: string; cloudModel: string; earlierModel?: string; prompt: string },
    context: Context,
  ): Promise<RunsOn | undefined> => {
    if (bringsModel(args.prompt)) return undefined;
    const state = await harness.snapshot(StellaAgentsDoc, (await harness.root(context)).id, context);
    const record = state?.agents[state.calls[`${PLACED_CALL_PREFIX}${args.agentKey}`]?.threadId ?? args.threadId ?? ""];
    if (!record || record.remote || record.away || record.moved || record.conversationId < 0) return undefined;
    const own = record.conversationId as ConversationId;
    const role = await harness.snapshot(StellaAgentDoc, own, context);
    // An agent from before the name was kept: its last run says which one the cloud had. Unknown, the cloud's choice wins.
    const named = role?.cloudModel ?? args.earlierModel ?? (role?.ownModel ? args.cloudModel : undefined);
    if (named !== args.cloudModel) return undefined;
    const agent = await harness.snapshot(AgentDoc, own, context);
    return agent?.model ? { model: agent.model, ...(agent.thinkingLevel ? { thinkingLevel: agent.thinkingLevel } : {}) } : undefined;
  };

  const takeSwitch = async (
    store: SwitchStore,
    agentConversationId: ConversationId,
    /** The input asking and the turn that answered it. One turn can answer several inputs at once: only the first carries the brief on. */
    by: { input: string; answer: number },
    context: Context,
  ): Promise<{ text: string } | "taken" | undefined> => {
    let took: "mine" | "other" | undefined;
    await store.commit(async (tx) => {
      took = undefined;
      const current = await tx.doc(StellaAgentDoc, agentConversationId);
      const waiting = current.switching;
      if (!waiting) return undefined;
      if (current.done) {
        delete current.switching;
        return undefined;
      }
      if (waiting.taken && waiting.taken.input !== by.input) {
        if (waiting.taken.answer === by.answer) took = "other";
        return undefined;
      }
      waiting.taken = by;
      took = "mine";
      return undefined;
    }, context);
    if (!took) return undefined;
    if (took === "other") return "taken";
    const role = await store.snapshot(StellaAgentDoc, agentConversationId, context);
    const pending = role?.switching;
    if (!role || !pending) return undefined;
    try {
      await switchModel(store, agentConversationId, pending.runsOn, context);
      await store.commit(async (tx) => {
        (await tx.doc(StellaAgentDoc, agentConversationId)).ownModel = true;
        return undefined;
      }, context);
    } catch (error) {
      return { text: switchFailedText(error) };
    }
    noteOwnModel(agentConversationId, role.threadId, agentMoveModel(pending.runsOn.model, pending.runsOn.thinkingLevel), role.cloudModel);
    return { text: switchedAgentBrief(pending.label, pending.brief) };
  };

  /** Its brief is on its way, so the switch is over. Until then a restart finds it again under the same input. */
  const switchTaken = async (tx: Tx, agentConversationId: ConversationId, input: string): Promise<void> => {
    const role = await tx.doc(StellaAgentDoc, agentConversationId);
    if (role.switching?.taken?.input === input) delete role.switching;
  };

  const runsHereAgain = (record: AgentRecord): void => {
    delete record.remote;
    delete record.remoteRun;
    const placement = host.rootPlacement;
    record.placement = { kind: placement.kind, ...(placement.kind === "device" ? { deviceId: placement.deviceId } : {}) };
  };

  const createAgent = async (
    tx: Tx,
    args: {
      parentConversationId: ConversationId;
      callKey: string;
      depth: number;
      description: string;
      prompt: string;
      runsOn: RunsOn;
      placement: StellaPlacement;
      detached?: boolean;
      threadId?: string;
      origin?: AgentOrigin;
      scheduled?: true;
      cwd?: string;
      startedBy?: AgentMessageSender;
      adoptAs?: string;
      workspace?: AgentWorkspaceSize;
    },
  ): Promise<{ threadId: string; existing: boolean }> => {
    const { parentConversationId, depth, description, runsOn, placement } = args;
    const state = await tx.doc(StellaAgentsDoc, parentConversationId);
    const prior = state.calls[args.callKey];
    if (prior) {
      const placedBack = args.adoptAs ? state.agents[prior.threadId] : undefined;
      if (placedBack && placedBack.conversationId >= 0 && runsElsewhere(placedBack)) {
        placedBack.placedAs = args.adoptAs!;
        runsHereAgain(placedBack);
      }
      return { threadId: prior.threadId, existing: true };
    }
    const known = args.adoptAs && args.threadId ? state.agents[args.threadId] : undefined;
    if (known && known.conversationId >= 0 && args.adoptAs) {
      known.placedAs = args.adoptAs;
      runsHereAgain(known);
      return { threadId: args.threadId!, existing: true };
    }
    const anchor = await tx.createTask(Anchor, null, {
      ownership: { kind: "conversation" },
      background: true,
      conversationId: parentConversationId,
    });
    const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
    const arriving = known && args.adoptAs ? known : undefined;
    const claim = args.threadId && args.origin?.agentThread ? state.agents[args.threadId] : undefined;
    const hosted = claim?.remote && claim.engine === "agent-thread" && claim.hostedConversationId === undefined;
    const threadId =
      hosted || arriving || (args.threadId && !state.agents[args.threadId]) ? args.threadId! : mintAgentId(description, state.agents);
    const cwd = args.cwd ?? (placement.kind === "local" ? host.agentDirectory?.(threadId) : undefined);
    await configure(tx, child.id, {
      ...(cwd ? { cwd } : {}),
      ...(runsOn.model ? { model: runsOn.model } : {}),
      ...(runsOn.thinkingLevel ? { thinkingLevel: runsOn.thinkingLevel } : {}),
      extensions: { ...agentToolSelection, ...engineExtensionChange(runsOn.model) },
      tools: {
        remove: [
          ...(depth >= MAX_AGENT_DEPTH ? [spawnAgent, stopAgent] : []),
          ...(switchTo && !agentsMove && !host.agentModel ? [switchTo] : []),
        ],
      },
      modelTools: workerModelTools(),
    });
    const role = await tx.doc(StellaAgentDoc, child.id);
    role.agentType = "general";
    role.depth = depth;
    role.description = description;
    role.threadId = threadId;
    role.parentConversationId = parentConversationId;
    if (args.startedBy) role.startedBy = { threadId: args.startedBy.threadId, label: args.startedBy.label };
    if (args.workspace) role.workspace = args.workspace;
    if (arriving) {
      arriving.conversationId = child.id;
      arriving.placedAs = args.adoptAs!;
      arriving.moved = true;
      delete arriving.engine;
      runsHereAgain(arriving);
      state.calls[args.callKey] = { threadId, reporter: -1 };
      return { threadId, existing: false };
    }
    if (hosted) claim.hostedConversationId = child.id;
    else state.agents[threadId] = {
      conversationId: child.id,
      description,
      placement: { kind: placement.kind, ...(placement.kind === "device" ? { deviceId: placement.deviceId } : {}) },
      reported: [],
      ...(args.origin ? { origin: args.origin } : {}),
      ...(args.scheduled ? { scheduled: true as const } : {}),
    };
    if (args.detached) {
      state.calls[args.callKey] = { threadId, reporter: -1 };
      return { threadId, existing: false };
    }
    const reporter = await tx.createTask(
      Reporter,
      { threadId, conversationId: child.id, message: args.prompt, stops: 0 },
      { ownership: { kind: "conversation" }, background: true, conversationId: parentConversationId },
    );
    state.calls[args.callKey] = { threadId, reporter };
    return { threadId, existing: false };
  };

  const isAbsolutePath = (value: string) => value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");

  const spawnAgent = defineTool({
    name: "spawn_agent",
    description:
      "Start a background agent. It sees your brief and the user's standing rules, never this conversation. Returns its thread_id at once; its final report arrives as a new message after your turn ends, never during it.",
    parameters: obj({
      description: str({
        description: "The agent's name: the work it is given (\"Mom's birthday video\"). Distinguishing words first.",
      }),
      prompt: str({
        description:
          "The brief: the request and what the agent can't know.",
      }),
      model: opt(
        str({
          description: SPAWN_AGENT_MODEL_DESCRIPTION,
        }),
      ),
      destination: opt(
        str({
          description:
            'Omit to run it where you run. Otherwise "cloud" or a device_id: the agent runs entirely there, with that machine\'s files, apps, browser, sign-ins and Claude Code. Its reports still come to you. A computer listed as reconnecting is waited for; an offline one is refused after a few seconds and nothing is queued: run the work somewhere else, or tell the user it has to wait until that computer is back on.',
        }),
      ),
      directory: opt(
        str({
          description:
            "Omit to start in a fresh folder. Otherwise an absolute path on this computer to start in (not with destination); its AGENTS.md joins the agent's context.",
        }),
      ),
      workspace: opt(
        oneOf(AGENT_WORKSPACE_CHOICES, {
          description:
            'Cloud agents only: the size of its container, each with a 20 GB disk. Omitted, it has 1 vCPU and 4 GiB of memory, enough for most work. "large" (2 vCPU, 8 GiB) for building a big repository (a monorepo, a large app); "xl" (4 vCPU, 12 GiB, the largest) for heavy builds, compiles, tests or data work that need the CPU and memory. Larger ones cost more while they run. An agent whose container runs out of memory gets a larger one for its next run.',
        }),
      ),
    }),
    replay: "safe",
    execute: async (args, api, context) => {
      const caller = await roleOf(api, api.conversationId, context);
      const depth = caller.depth + 1;
      if (depth > MAX_AGENT_DEPTH) throw new Error("This agent is at the nesting limit and cannot start agents of its own.");
      const orchestrator = caller.agentType === "orchestrator";
      const destination = parseSpawnDestination(args.destination);
      const directory = args.directory?.trim() || undefined;
      if (directory && !isAbsolutePath(directory)) {
        throw new Error(`directory must be an absolute path; got "${directory}".`);
      }
      const placed = host.place(destination, host.rootPlacement);
      if ("error" in placed) throw new Error(placed.error);
      const placement: StellaPlacement = placed;
      const here = samePlacement(placement, host.rootPlacement);
      if (directory && !here) {
        throw new Error(
          "directory works only for an agent that runs where you are. Leave it out, and name the directory in the prompt instead.",
        );
      }
      const problem = directory ? await host.directoryProblem?.(directory) : undefined;
      if (problem) throw new Error(problem);
      const callerAgent = await api.agent(context);
      const placedRemote = here ? undefined : host.remote?.(placement);
      if (!here && !placedRemote) throw new Error(`Agents can't start on ${describePlacement(placement)} from here.`);
      const named = args.model?.trim();
      const explicit = named && named !== "default" ? named : undefined;
      const requested = explicit ?? (placedRemote ? sameEngine(callerAgent, placement) : undefined) ?? host.defaultAgentModel?.(callerAgent);
      const description = args.description.trim() || "agent";
      const workspace = args.workspace ? agentWorkspaceSize(args.workspace) : undefined;
      const choice = requested
        ? await chooseAgentModel(requested, callerAgent, placedRemote ? placement : undefined, context)
        : undefined;
      if (placedRemote && choice && "runsOn" in choice) {
        throw new Error(`"${requested}" runs only where you are, not ${describePlacement(placement)}.`);
      }
      const runsOn = choice && "runsOn" in choice ? choice.runsOn : childRun(callerAgent);
      if (runsOn.model && (choice || runsOn.model !== callerAgent.model)) await host.ensureModel?.(runsOn.model, context);
      const engine = choice && "engine" in choice ? choice.engine : undefined;
      const engineHost = engine ? host.engine?.(engine) : undefined;
      if (engine && !engineHost) throw new Error(`"${requested}" runs on ${engine}, which this host cannot start agents on.`);
      if (engineHost && !orchestrator) {
        throw new Error(`Only Stella can start an agent on "${requested}". Omit model to run this agent on yours.`);
      }
      const remote = engineHost ?? placedRemote;
      if (remote) {
        const callKey = String(api.taskId);
        const prior = (await api.snapshot(StellaAgentsDoc, api.conversationId, context))?.calls[callKey];
        const pending: PendingSpawn = {
          request: {
            key: `spawn:${callKey}`,
            description,
            prompt: args.prompt,
            ...(requested ? { model: requested } : {}),
            ...(!orchestrator && caller.threadId ? { parentThreadId: caller.threadId } : {}),
            ...(workspace ? { workspace } : {}),
          },
          placement: { kind: placement.kind, ...(placement.kind === "device" ? { deviceId: placement.deviceId } : {}) },
          ...(engine ? { engine } : {}),
        };
        if (!prior) {
          await api.commit(async (tx) => {
            if (await stopLandedOn(tx, caller)) throw new Error(AGENT_STOPPED_SPAWN);
            const state = await tx.doc(StellaAgentsDoc, api.conversationId);
            // Assigned whole: a document keeps an object as it was when assigned, so a write into a new one after it is lost.
            if (!state.calls[callKey]) state.spawning = { ...(state.spawning ?? {}), [callKey]: pending };
          }, context);
        }
        let started: Awaited<ReturnType<RemoteAgentHost["start"]>>;
        try {
          started = prior ? { threadId: prior.threadId } : await whileDeviceOffline(() => remote.start(pending.request, context), context.abortSignal);
        } catch (error) {
          const answer = context.abortSignal?.aborted ? "unknown" : cloudAnswer(error);
          if (answer === "refused" || answer === "not_sent") {
            await api.commit(async (tx) => {
              const state = await tx.doc(StellaAgentsDoc, api.conversationId);
              if (state.spawning?.[callKey]) delete state.spawning[callKey];
            }, context);
          }
          throw error;
        }
        const threadId = started.threadId;
        const fenced = prior ? false : await api.commit((tx) => admitSpawned(tx, api.conversationId, callKey, threadId, pending, caller), context);
        if (fenced) {
          const stopped = await remote.stop?.(threadId, context).then(
            (result) => result !== undefined,
            () => false,
          );
          throw new Error(
            stopped
              ? `${AGENT_STOPPED_SPAWN} ${threadId}, started as the stop came, was stopped too.`
              : `${AGENT_STOPPED_SPAWN} ${threadId} was started as the stop came, and its stop is not confirmed: it may still be running.`,
          );
        }
        await api.details({ thread_id: threadId }, context);
        const standing =
          placement.kind === "device"
            ? await host.execution?.standing?.(placement.deviceId, context).catch(() => undefined)
            : undefined;
        const where = standing ? { ...placement, label: standing.name } : placement;
        const waitingFor =
          standing?.online && standing.remoteExecution && standing.remoteExecution !== "enabled"
            ? `${describePlacement(where)} is asking the user on its screen to allow work from other devices, so it starts once they allow it there (it waits for that, up to a week). Tell the user to answer that prompt on ${describePlacement(where)}.`
            : `${describePlacement(where)} can't take it yet (not ready, or waiting for the user to allow work from other devices there), so it starts once it can (it waits for that, up to a week). Tell the user.`;
        return {
          output: [
            {
              type: "text",
              text: [
                `${prior ? "Already started" : "Started"} ${threadId} (${describePlacement(where)}).`,
                "waiting" in started && started.waiting
                  ? waitingFor
                  : "",
                "note" in started && started.note ? started.note : "",
              ]
                .filter(Boolean)
                .join("\n"),
            },
          ],
          details: { thread_id: threadId },
        };
      }
      const startedBy = senderOf(
        caller,
        (await host.directory?.conversationId(context).catch(() => undefined)) ?? STELLA_MESSAGE_TARGET,
      );
      const { threadId, existing } = await api.commit(
        async (tx) => {
          if (!(await tx.doc(StellaAgentsDoc, api.conversationId)).calls[String(api.taskId)] && (await stopLandedOn(tx, caller))) {
            throw new Error(AGENT_STOPPED_SPAWN);
          }
          return await createAgent(tx, {
            parentConversationId: api.conversationId,
            callKey: String(api.taskId),
            depth,
            description,
            prompt: args.prompt,
            runsOn,
            placement,
            ...(directory ? { cwd: directory } : {}),
            startedBy,
            ...(workspace ? { workspace } : {}),
          });
        },
        context,
      );
      await api.details({ thread_id: threadId }, context);
      return {
        output: [
          {
            type: "text",
            text: `${existing ? "Already started" : "Started"} ${threadId} (${describePlacement(placement)}).`,
          },
        ],
        details: { thread_id: threadId },
      };
    },
  });

  const stellaRoute = async (api: Pick<ToolExecutionApi, "snapshot" | "conversationId">, context: Context) => {
    const { self, root, top } = await chainOf(api, context);
    if (self.agentType === "orchestrator" || !self.threadId) return undefined;
    const state = root === undefined ? undefined : await api.snapshot(StellaAgentsDoc, root, context);
    const record = top.threadId ? state?.agents[top.threadId] : undefined;
    const reportsHere =
      record !== undefined &&
      !record.origin &&
      Object.values(state?.calls ?? {}).some((call) => call.threadId === top.threadId && call.reporter >= 0);
    const remote = root !== undefined && record !== undefined && !reportsHere && host.directory !== undefined;
    if (root === undefined || (!reportsHere && !remote)) return { self, remote };
    return { self, root, remote, from: senderOf(self, STELLA_MESSAGE_TARGET) };
  };

  const tellStella: StellaFirstHost["tellStella"] = async (api, key, message, context) => {
    const route = await stellaRoute(api, context);
    if (!route?.root) return false;
    const note = { callId: api.callId, key, message, from: route.from, ...(route.remote ? { remote: true as const } : {}) };
    return Boolean(await deliverNote(route.root, note, context, (id) => api.conversation(id, context)));
  };

  const STELLA_UNREACHABLE =
    "The Stella you work for runs on another host, which a message can't reach from here. Your finished report (send_message with done: true) still reaches her.";

  /**
   * What an agent owes its starter, as an ordered ledger on its record: the newest starter input it consumed and
   * the newest entry its delivered replies or reports answered, both entry ids of its own conversation that only
   * ever rise. It owes while the input is past the answer, so a reply settles only what came before it and a later
   * question stays owed however the settling is replayed.
   */
  const owesStarterOf = (record: { owesStarter?: true; starterInput?: number; starterAck?: number }): boolean =>
    record.owesStarter === true || (record.starterInput ?? -1) > (record.starterAck ?? -1);
  const answerStarterThrough = (record: { owesStarter?: true; starterInput?: number; starterAck?: number }, at: number | undefined): void => {
    if (at === undefined) {
      if (record.starterInput !== undefined) record.starterAck = Math.max(record.starterAck ?? -1, record.starterInput);
      delete record.owesStarter;
      return;
    }
    // A carried debt arrived after every answer already counted, so only an answer past those settles it.
    if (at <= (record.starterAck ?? -1)) return;
    record.starterAck = at;
    delete record.owesStarter;
  };
  const noteStarterTurn = (
    record: { owesStarter?: true; starterInput?: number; starterAck?: number },
    turn: { starterInputAt?: number; starterAckAt?: number },
  ): void => {
    if (turn.starterInputAt !== undefined) record.starterInput = Math.max(record.starterInput ?? -1, turn.starterInputAt);
    if (turn.starterAckAt !== undefined) answerStarterThrough(record, turn.starterAckAt);
  };

  const isStarterTarget = (self: StellaAgentRole, to: string, stellaThread: string | undefined): boolean => {
    const lead = self.startedBy?.threadId;
    if (lead !== undefined && to === lead) return true;
    const stellaStarted = lead === undefined || lead === stellaThread || lead.toLowerCase() === STELLA_MESSAGE_TARGET;
    return stellaStarted && (to.toLowerCase() === STELLA_MESSAGE_TARGET || (stellaThread !== undefined && to === stellaThread));
  };

  const helpersAtWork = async (
    store: Pick<ToolExecutionApi, "snapshot"> & { commit<T>(change: (tx: Tx) => Promise<T>, context: Context): Promise<T> },
    conversationId: ConversationId,
    context: Context,
  ): Promise<{ working: string[]; waitingOnYou: HelperWaitingOnYou[] }> => {
    const read = busyReader(store, context);
    const helpers = await store.snapshot(StellaAgentsDoc, conversationId, context);
    const named = (agent: AgentRecord) => `your helper "${agent.description.replace(/\s+/g, " ").trim().slice(0, 80)}"`;
    const working = Object.entries(helpers?.agents ?? {}).filter(([, agent]) => !wasStopped(agent));
    const found: string[] = [];
    const waitingOnYou = await store.commit((tx) => helpersWaitingOnStarter(tx, conversationId), context);
    for (const helper of await helpersElsewhere(helpers, working.filter(([, agent]) => runsElsewhere(agent)), context)) {
      if (helper.atWork) found.push(named(helper.record));
      else if (helper.waitingFor && helperWait({ waitingFor: helper.waitingFor, ...(helper.wakers ? { wakers: helper.wakers } : {}) }).onStarter) {
        waitingOnYou.push({ threadId: helper.threadId, description: helper.record.description });
      }
    }
    const carrying = new Set((await read.reporters(conversationId)).map((reporter) => reporter.input.threadId));
    for (const [threadId, agent] of working) {
      if (runsElsewhere(agent) || agent.conversationId < 0) continue;
      const id = agent.conversationId as ConversationId;
      if (carrying.has(threadId) || (await read.running(id)) || (await agentsBusy(read, id, 1))) found.push(named(agent));
    }
    return { working: found, waitingOnYou };
  };

  const inputCrossedDone = async (tx: Tx, conversationId: ConversationId, callIds: readonly string[]): Promise<boolean> => {
    const last = callIds.at(-1);
    let inputs = 0;
    let passed = false;
    let cursor: Parameters<Tx["scanEntries"]>[2];
    for (let pages = 0; pages < 4; pages += 1) {
      const page = await tx.scanEntries({ conversationId, order: "descending" }, 50, cursor);
      for (const entry of page.items) {
        if (entry.kind === "pi.user") inputs += 1;
        if (entry.kind !== "pi.assistant") continue;
        const message = entry.model?.[0] as AssistantMessage | undefined;
        if (passed) return inputs > 0 && message?.stopReason === "toolUse";
        passed = (message?.content ?? []).some((part) => part.type === "toolCall" && part.id === last);
        if (passed && inputs > 0) return true;
      }
      cursor = page.next;
      if (cursor === undefined) break;
    }
    return false;
  };

  const finishReport = async (api: ToolExecutionApi, to: string, message: string, stellaThread: string | undefined, context: Context) => {
    const self = await roleOf(api, api.conversationId, context);
    if (self.agentType === "orchestrator" || !self.threadId) throw new Error(DONE_ONLY_FOR_AGENTS);
    if (!isStarterTarget(self, to, stellaThread)) {
      throw new Error(doneNotToStarterText(self.startedBy && self.startedBy.label !== "Stella" ? self.startedBy.threadId : undefined));
    }
    assertMessageSize(message);
    const { working, waitingOnYou } = await helpersAtWork(api, api.conversationId, context);
    if (working.length > 0) throw new Error(doneWhileHelpersWorkText(working));
    if (waitingOnYou.length > 0) throw new Error(doneWhileHelpersWaitText(waitingOnYou));
    const already = await api.commit(async (tx) => {
      const role = await tx.doc(StellaAgentDoc, api.conversationId);
      if (role.done?.callIds.includes(api.callId)) return false;
      if (role.done && !(await inputCrossedDone(tx, api.conversationId, role.done.callIds))) return true;
      delete role.awaitingStarter;
      delete role.peers;
      role.done = role.done
        ? { text: `${role.done.text}\n\n${message.trim()}`, callIds: [...role.done.callIds, api.callId] }
        : { text: message.trim(), callIds: [api.callId] };
      return false;
    }, context);
    if (already) throw new Error(DONE_ALREADY_SENT);
    return { output: [{ type: "text" as const, text: DONE_ACCEPTED_TEXT }] };
  };

  const messageStella = async (api: ToolExecutionApi, message: string, context: Context) => {
    const route = await stellaRoute(api, context);
    if (!route) {
      throw new Error(`"${STELLA_MESSAGE_TARGET}" is you. Message an agent by its thread_id.`);
    }
    assertMessageSize(message);
    const { self, root, remote, from } = route;
    if (root === undefined || from === undefined) throw new Error(STELLA_UNREACHABLE);
    void self;
    const sent = await deliverNote(root, { callId: api.callId, key: String(api.taskId), message, from, ...(remote ? { remote: true as const } : {}) }, context, (id) =>
      api.conversation(id, context),
    );
    if (!sent) {
      throw new Error(
        remote ? STELLA_UNREACHABLE : "Stella is not reachable from here.",
      );
    }
    if (typeof sent === "object") return deliveredResult(sent);
    return {
      output: [
        {
          type: "text" as const,
          text: "Delivered to Stella, which reads it as its next turn.",
        },
      ],
    };
  };

  const deliverNote = async (
    root: ConversationId,
    note: StellaPendingNote,
    context: Context,
    open?: (id: ConversationId) => Promise<Pick<ConversationHandle, "submit"> | undefined>,
  ): Promise<boolean | AgentMessageDelivery> => {
    if (note.to !== undefined) {
      if (!host.directory) return false;
      const delivery = await host.directory.message({ key: note.key, to: note.to, text: note.message, from: note.from }, context);
      return delivery ?? false;
    }
    if (note.remote) {
      if (!host.directory) return false;
      const delivery = await host.directory.message(
        { key: note.key, to: await host.directory.conversationId(context), text: note.message, from: note.from, remoteStella: true },
        context,
      );
      return delivery ?? false;
    }
    const agentNote: AgentNote = {
      rootConversationId: root,
      threadId: note.from.threadId,
      text: formatAgentMessage(note.from, note.message),
      requestId: `agent-note:${note.key}`,
    };
    if (host.deliverNote) {
      await host.deliverNote(agentNote, context);
      return true;
    }
    const stella = await open?.(root);
    if (!stella) return false;
    const hidden: TextContent & { stella: { hidden: true } } = { type: "text", text: agentNote.text, stella: { hidden: true } };
    await stella.submit({ type: "input", content: [hidden], whenBusy: "followUp", onAbort: "keep", requestId: agentNote.requestId }, context);
    return true;
  };

  const UNREAD_RESULT_CODES: ReadonlySet<string> = new Set(["aborted", "abandoned", "interrupted", "restart_limit"]);

  const commandResultsHook = hook(ToolTask, {
    afterTool: async (call, result, api, context) => {
      const native = takeNativeToolCall(call.id);
      if (native || call.parent || result.control) return undefined;
      if (result.diagnostics?.some((note) => note.code === "interrupted")) {
        return {
          ...result,
          diagnostics: result.diagnostics.map((note) =>
            note.code === "interrupted"
              ? { ...note, message: note.message + ". Check what already happened before retrying. Do not repeat side effects." }
              : note,
          ),
        };
      }
      if (!host.endedCommands) return undefined;
      if (call.name === SWITCH_TO_TOOL_NAME || call.name === LEGACY_SWITCH_DESTINATION_TOOL_NAME) return undefined;
      if (result.diagnostics?.some((note) => note.code !== undefined && UNREAD_RESULT_CODES.has(note.code))) return undefined;
      const role = await api.snapshot(StellaAgentDoc, api.conversationId, context);
      if (!role?.threadId || role.agentType === "orchestrator" || role.waiting) return undefined;
      const message = await host.endedCommands(role.threadId);
      if (!message) return undefined;
      return { ...result, diagnostics: [...(result.diagnostics ?? []), { severity: "info" as const, code: "background_command_ended", message }] };
    },
  });

  /**
   * Code that ended while a card was with the user. The card stays when the workspace was lost and goes when only the
   * code ended, and asking the same again is right either way: it goes on with a card they still have.
   */
  const openCardsHook = hook(ToolTask, {
    afterTool: async (call, result, api, context) => {
      if (!host.openCards || call.name !== STELLA_CODE_TOOL_NAME || call.parent || result.control || !result.isError) return undefined;
      const role = await api.snapshot(StellaAgentDoc, api.conversationId, context).catch(() => undefined);
      if (!role?.threadId || role.agentType === "orchestrator") return undefined;
      const cards = await host.openCards(role.threadId).catch(() => []);
      if (cards.length === 0) return undefined;
      const message = [
        `Your code ended while ${cards.length === 1 ? "this card of yours was" : "these cards of yours were"} open: ${cards.map((card) => `"${card.title}"`).join(", ")}.`,
        "If you still need the answer, make the same call again with exactly the same arguments, never in other words: if the user still has the card, it goes on with that one.",
        ...(cards.some((card) => card.kind === "secure_input")
          ? ["Do that right away for request_secure_input: until you do, an answer to it may not be readable."]
          : []),
      ].join(" ");
      return { ...result, diagnostics: [...(result.diagnostics ?? []), { severity: "info" as const, code: "open_cards", message }] };
    },
  });

  const contextGaugeHook = hook(ToolTask, {
    afterTool: async (call, result, api, context) => {
      if (call.parent || result.control) return undefined;
      const role = await api.snapshot(StellaAgentDoc, api.conversationId, context).catch(() => undefined);
      if (!role?.threadId || role.agentType === "orchestrator") return undefined;
      const gauge = await contextGaugeOf(api, context).catch(() => undefined);
      if (!gauge) return undefined;
      return { ...result, diagnostics: [...(result.diagnostics ?? []), { severity: "info" as const, code: "context_gauge", message: gauge }] };
    },
  });

  let boundHarness: Harness | undefined;
  const planUsage = taskPlanUsage(async (harness, id, context) => Object.values((await harness.snapshot(StellaAgentsDoc, id, context))?.agents ?? {}));
  const longCallTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const LONG_CALLS_TOLD_KEPT = 16;
  const LONG_CALL_RECHECK_MS = 60_000;
  const longCallKey = (conversationId: ConversationId, callId: string) => `${conversationId}\u0000${callId}`;

  const armLongCall = (conversationId: ConversationId, callId: string, delayMs: number): void => {
    const key = longCallKey(conversationId, callId);
    clearTimeout(longCallTimers.get(key));
    const timer = setTimeout(() => {
      if (longCallTimers.get(key) === timer) longCallTimers.delete(key);
      void wakeStarterOfLongCall(conversationId, callId).catch((error: unknown) => {
        console.warn("[stella-agents] telling a starter about a long tool call failed", { conversationId, callId, error });
      });
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    longCallTimers.set(key, timer);
  };

  const sameNames = (stored: readonly string[], wanted: readonly string[]) =>
    stored.length === wanted.length && stored.every((name, index) => name === wanted[index]);
  const workerToolsHook = hook(GenerationTask, {
    beforeRequest: async (_request, api, context) => {
      const role = await api.snapshot(StellaAgentDoc, api.conversationId, context);
      if (role?.agentType !== "general") return undefined;
      const stored = (await api.snapshot(AgentDoc, api.conversationId, context))?.modelTools;
      if (Array.isArray(stored) && sameNames(stored, WORKER_MODEL_TOOLS)) return undefined;
      await boundHarness
        ?.commit(async (tx) => {
          await configure(tx, api.conversationId, { modelTools: workerModelTools() });
          return undefined;
        }, context)
        .catch((error: unknown) => console.warn("[stella-agents] matching a task's tools to code mode failed", error));
      return undefined;
    },
  });

  const longCallHook = hook(ToolTask, {
    beforeTool: async (call, api, context) => {
      if (call.parent || waitsForUser(call.name)) return undefined;
      const key = longCallKey(api.conversationId, call.id);
      if (longCallTimers.has(key)) return undefined;
      const role = await api.snapshot(StellaAgentDoc, api.conversationId, context).catch(() => undefined);
      if (!role?.threadId || role.agentType === "orchestrator" || role.longCallsTold?.includes(call.id)) return undefined;
      armLongCall(api.conversationId, call.id, LONG_TOOL_CALL_MS);
      return undefined;
    },
    afterTool: (call, _result, api) => {
      const key = longCallKey(api.conversationId, call.id);
      clearTimeout(longCallTimers.get(key));
      longCallTimers.delete(key);
      return undefined;
    },
  });

  const wakeStarterOfLongCall = async (conversationId: ConversationId, callId: string): Promise<void> => {
    const harness = boundHarness;
    if (!harness) return;
    const context = BACKGROUND_CONTEXT;
    const live = await harness.snapshot(LiveDoc, conversationId, context);
    const slot = live?.run === undefined ? undefined : live.tools?.find((tool) => tool.callId === callId && tool.status === "running");
    const taskId = slot?.taskId;
    if (!slot || taskId === undefined) return;
    const startedAt = await harness.commit(async (tx) => (await tx.task(taskId))?.startedAt, context);
    if (startedAt === undefined) return;
    const unheld = unheldToolCall(slot.name, startedAt, slot.details);
    const call = longToolCall(unheld);
    if (!call) {
      const ranMs = unheld ? Date.now() - unheld.since : 0;
      armLongCall(conversationId, callId, Math.max(LONG_CALL_RECHECK_MS, LONG_TOOL_CALL_MS - ranMs));
      return;
    }
    const self = await roleOf(harness, conversationId, context);
    const threadId = self.threadId;
    if (!threadId || self.agentType === "orchestrator") return;
    const home = self.parentConversationId as ConversationId | undefined;
    const record = home === undefined ? undefined : (await harness.snapshot(StellaAgentsDoc, home, context))?.agents[threadId];
    if (record && wasStopped(record)) return;
    const first = await harness.commit(async (tx) => {
      const role = await tx.doc(StellaAgentDoc, conversationId);
      if (role.longCallsTold?.includes(callId)) return false;
      role.longCallsTold = [...(role.longCallsTold ?? []), callId].slice(-LONG_CALLS_TOLD_KEPT);
      return true;
    }, context);
    if (!first) return;
    const text = longToolCallWakeText({
      threadId,
      description: self.description ?? record?.description ?? threadId,
      call,
      ...(slot.output ? { output: slot.output } : {}),
    });
    const key = `long-call:${threadId}:${callId}`;
    const reader = { conversationId, snapshot: harness.snapshot.bind(harness) };
    const { root, parentThreadId } = await chainOf(reader, context);
    const stellaThread = await host.directory?.conversationId(context).catch(() => undefined);
    const lead =
      parentThreadId !== undefined && parentThreadId !== stellaThread && parentThreadId.toLowerCase() !== STELLA_MESSAGE_TARGET
        ? parentThreadId
        : undefined;
    if (lead === undefined) {
      const route = await stellaRoute(reader, context);
      if (!route?.root || !route.from) return;
      await deliverNote(
        route.root,
        { callId, key, message: text, from: route.from, ...(route.remote ? { remote: true as const } : {}) },
        context,
        (id) => harness.conversation(id, context),
      );
      return;
    }
    const from = senderOf(self, stellaThread ?? STELLA_MESSAGE_TARGET);
    const target = root === undefined ? undefined : await agentInTree(harness, root, lead, context);
    if (target && !target.record.origin && target.reports && !runsElsewhere(target.record) && target.record.conversationId >= 0) {
      await harness.commit(async (tx) => {
        const state = await tx.doc(StellaAgentsDoc, target.parentConversationId);
        if (state.calls[key]) return undefined;
        const reporter = await tx.createTask(
          Reporter,
          {
            threadId: lead,
            conversationId: target.record.conversationId,
            message: formatAgentMessage(from, text),
            note: true,
            stops: stopsOf(state.agents[lead]),
          },
          { ownership: { kind: "conversation" }, background: true, conversationId: target.parentConversationId },
        );
        state.calls[key] = { threadId: lead, reporter };
        return undefined;
      }, context);
      return;
    }
    await host.directory?.message({ key, to: lead, text, from }, context);
  };

  const settleNotes = async (tx: Tx, agentConversationId: ConversationId): Promise<StellaPendingNote[]> => {
    const role = await tx.doc(StellaAgentDoc, agentConversationId);
    const notes = (role.notes ?? []).map((note) => ({ ...note, from: { ...note.from } }));
    if (notes.length > 0) delete role.notes;
    return notes;
  };

  const tookInputAfter = async (tx: Tx, conversationId: ConversationId, after: number | undefined): Promise<boolean> => {
    if (after === undefined) return false;
    let cursor: Parameters<Tx["scanEntries"]>[2];
    for (let pages = 0; pages < 8; pages += 1) {
      const page = await tx.scanEntries({ conversationId, order: "descending" }, 50, cursor);
      for (const entry of page.items) {
        if (entry.id <= after) return false;
        if (entry.kind === "pi.user") return true;
      }
      cursor = page.next;
      if (cursor === undefined) break;
    }
    return false;
  };

  const laterInputAnswered = async (
    tx: Tx,
    reporter: { id: unknown; input: ReporterInput; conversationId: ConversationId },
    conversationId: ConversationId,
    answer: EntryId,
  ): Promise<boolean> => {
    for (const other of await liveReporters(tx, reporter.conversationId)) {
      if (other.id <= Number(reporter.id) || other.input.threadId !== reporter.input.threadId) continue;
      const submission = await tx.submissionByRequest(conversationId, `agent-msg:${other.id}`);
      if (submission?.status === "done" && submission.answer === answer) return true;
    }
    return false;
  };

  const turnToStarter = async (
    tx: Tx,
    conversationId: ConversationId,
    requestId: string,
    answer: EntryId,
    stellaThread: string | undefined,
  ): Promise<{ tookStarter: boolean; sent: boolean; lastWords: string; messaged: string[]; starterInputAt?: number; starterAckAt?: number }> => {
    const role = await tx.doc(StellaAgentDoc, conversationId);
    let starterInputAt: number | undefined;
    const from = (await tx.submissionByRequest(conversationId, requestId))?.entry;
    const inputs: string[] = [];
    const targets: string[] = [];
    let lastWords = "";
    let cursor: Parameters<Tx["scanEntries"]>[2];
    scan: for (let pages = 0; pages < (from === undefined ? 1 : 40); pages += 1) {
      const page = await tx.scanEntries({ conversationId, maxEntryId: answer, order: "descending" }, 50, cursor);
      for (const entry of page.items) {
        if (from !== undefined && entry.id < from) break scan;
        const message = entry.model?.[0] as { role?: string; content?: unknown } | undefined;
        if (entry.kind === "pi.user") {
          const text = messageText(message);
          inputs.push(text);
          if (starterInputAt === undefined && starterMessageSender([text]) !== undefined) starterInputAt = Number(entry.id);
        }
        if (entry.kind !== "pi.assistant") continue;
        const assistant = message as AssistantMessage | undefined;
        if (!lastWords) lastWords = textOf(assistant);
        for (const part of assistant?.content ?? []) {
          if (part.type !== "toolCall" || part.name !== "send_message") continue;
          const to = (part.arguments as { thread_id?: unknown } | undefined)?.thread_id;
          if (typeof to === "string") targets.push(to.trim());
        }
      }
      cursor = page.next;
      if (cursor === undefined) break;
    }
    targets.push(...(role.messaged ?? []));
    delete role.messaged;
    const starter = starterMessageSender(inputs.reverse());
    const starters = new Set([stellaThread, role.startedBy?.threadId, starter?.threadId].filter((id): id is string => Boolean(id)));
    const sent = targets.some((to) => to.toLowerCase() === STELLA_MESSAGE_TARGET || starters.has(to));
    if (sent && !role.done) role.awaitingStarter = true;
    else if (starter !== undefined) delete role.awaitingStarter;
    return {
      tookStarter: starter !== undefined,
      sent,
      lastWords,
      messaged: [...new Set(targets)],
      ...(starterInputAt !== undefined ? { starterInputAt } : {}),
      ...(role.starterAckAt !== undefined ? { starterAckAt: role.starterAckAt } : {}),
    };
  };

  const sendMessage = defineTool({
    name: "send_message",
    description:
      'Message an agent or session by thread_id, or "stella". It reads the message before its next step, busy or not. To an agent you started it is an instruction: it steers it, or resumes it if finished or stopped, and its next report comes back to you. To anyone else it is a note from you that they can answer. Delivery is not completion. A message to an agent whose computer is reconnecting waits for it; one whose computer is offline is refused after a few seconds and nothing is queued: run the work somewhere else, or tell the user it has to wait until that computer is back on. With destination, an agent you started whose computer is offline or unavailable continues there instead, with its history: its conversation moves, but its working folder\'s files, unpushed work and running processes are not transferred, so check the old computer before redoing that work. With model, an agent you started runs on that model or engine from now on, keeping its conversation; a run on its way is interrupted and continues with this message.',
    parameters: obj({
      thread_id: str({ description: 'A thread_id from history.threads(), or "stella".' }),
      message: str({ description: "The message. To your own agent, only what is new." }),
      destination: opt(
        str({ description: 'Optional: "cloud" or a device_id. The agent continues there with its conversation and this message as its instruction; its files and processes are not transferred.' }),
      ),
      model: opt(
        str({
          description:
            'Optional, for an agent you started: the model to run it on from now on, as for spawn_agent ("<provider>/<model>", "claude-code[/<model>]", "antigravity/<model>", ":low" to ":max" for reasoning; append ":fast" last for Claude Code or Codex fast mode).',
        }),
      ),
      done: opt(bool({ description: SEND_MESSAGE_DONE_DESCRIPTION })),
    }),
    replay: "safe",
    execute: async (rawArgs, api, context) => {
      // A report or note never carries a whole card number or security code a task handled (payment-card-redaction.ts).
      const args = { ...rawArgs, message: redactPaymentCards(rawArgs.message) };
      const threadId = args.thread_id.trim();
      const model = args.model?.trim() || undefined;
      if (args.destination?.trim()) return await moveElsewhere(api, threadId, args.message, args.destination, context, model);
      const conversation = await host.directory?.conversationId(context).catch(() => undefined);
      const forStarted = () => {
        if (model) throw new Error("model switches an agent you started; it isn't for this message, and nothing was sent.");
      };
      if (args.done === true) {
        forStarted();
        return await finishReport(api, threadId, args.message, conversation, context);
      }
      if (threadId.toLowerCase() === STELLA_MESSAGE_TARGET || threadId === conversation) {
        forStarted();
        return await messageStella(api, args.message, context);
      }
      const known = (await api.snapshot(StellaAgentsDoc, api.conversationId, context))?.agents[threadId];
      if (!known) {
        forStarted();
        return await messageOther(api, threadId, args.message, conversation, context);
      }
      const remote = known?.remote ? remoteHostOf(known) : undefined;
      const sender = senderOf(await roleOf(api, api.conversationId, context), conversation ?? STELLA_MESSAGE_TARGET);
      if (known.remote || known.away) {
        const framed = formatAgentMessage(sender, model ? `${switchedByStarterNote(model)}\n\n${args.message}` : args.message, { starter: true });
        if (known.away) return await messageAway(api, api.conversationId, threadId, framed, `message:${api.taskId}`, context, model);
        if (!remote) {
          const text = model ? `${switchedByStarterNote(model)}\n\n${args.message}` : args.message;
          return await messageThroughLedger(api, threadId, text, conversation, context, model);
        }
        const delivery = await whileDeviceOffline(
          () => remote.message({ key: `message:${api.taskId}`, threadId, message: framed, framed: true, ...(model ? { model } : {}) }, context),
          context.abortSignal,
        );
        await expectRemoteReport(api, api.conversationId, String(api.taskId), threadId, context);
        return deliveredResult(delivery ?? { threadId });
      }
      let switchNote: string | undefined;
      if (model && !(await api.snapshot(StellaAgentsDoc, api.conversationId, context))?.calls[String(api.taskId)]) {
        const caller = await api.snapshot(AgentDoc, api.conversationId, context);
        const target = await switchTarget(
          model,
          { ...(caller?.model ? { model: caller.model } : {}), ...(caller?.thinkingLevel ? { thinkingLevel: caller.thinkingLevel } : {}) },
          context,
        );
        const switched = await switchModel(api, known.conversationId as ConversationId, target, context);
        if (switched) switchNote = switchedByStarterNote(target.label);
      }
      const framed = formatAgentMessage(sender, switchNote ? `${switchNote}\n\n${args.message}` : args.message, { starter: true });
      const running = (await api.snapshot(LiveDoc, known.conversationId as ConversationId, context))?.run !== undefined;
      const answering = running && (await answersAsk(api, known.conversationId as ConversationId, framed, context));
      await api.commit(async (tx) => {
        const state = await tx.doc(StellaAgentsDoc, api.conversationId);
        if (state.calls[String(api.taskId)]) return;
        const agent = state.agents[threadId];
        if (!agent) throw new Error(`No agent ${threadId} here. history.threads() lists the ones you started.`);
        const reporter = await tx.createTask(
          Reporter,
          { threadId, conversationId: agent.conversationId, message: framed, stops: stopsOf(agent) },
          { ownership: { kind: "conversation" }, background: true },
        );
        state.calls[String(api.taskId)] = { threadId, reporter };
      }, context);
      const signInHeld = running && !answering && host.directory?.claudeSignInHeld?.(threadId) === true;
      return deliveredResult({
        threadId,
        outcome: answering ? "answered" : running ? "steered" : "resumed",
        ...(signInHeld ? { note: CLAUDE_SIGN_IN_HELD_NOTE } : {}),
      });
    },
  });

  const sendsNoted = wrapTool(sendMessage, (tool) => ({
    ...tool,
    async execute(args, api, context) {
      const result = await tool.execute(args, api, context);
      if (args.done !== true) await noteSent(api, args.thread_id.trim(), await host.directory?.conversationId(context).catch(() => undefined), context);
      return result;
    },
  }));

  /** The assistant entry that made tool call `callId`: what the model had read when it made it. */
  const callEntryOf = async (tx: Tx, conversationId: ConversationId, callId: string): Promise<number | undefined> => {
    let cursor: Parameters<Tx["scanEntries"]>[2];
    for (let pages = 0; pages < 8; pages += 1) {
      const page = await tx.scanEntries({ conversationId, order: "descending" }, 50, cursor);
      for (const entry of page.items) {
        if (entry.kind !== "pi.assistant") continue;
        const message = entry.model?.[0] as AssistantMessage | undefined;
        if ((message?.content ?? []).some((part) => part.type === "toolCall" && part.id === callId)) return Number(entry.id);
      }
      cursor = page.next;
      if (cursor === undefined) break;
    }
    return undefined;
  };

  const noteSent = (api: ToolExecutionApi, to: string, stellaThread: string | undefined, context: Context) =>
    api.commit(async (tx) => {
      const role = await tx.doc(StellaAgentDoc, api.conversationId);
      if (role.agentType === "orchestrator" || !role.threadId) return undefined;
      role.messaged = [...(role.messaged ?? []), to].slice(-SENT_TRACKED_MAX);
      const helper = (await tx.doc(StellaAgentsDoc, api.conversationId)).agents[to];
      const stella = to.toLowerCase() === STELLA_MESSAGE_TARGET || to === stellaThread;
      if (stella || isStarterTarget(role, to, stellaThread)) {
        const at = await callEntryOf(tx, api.conversationId, api.callId);
        if (at !== undefined) role.starterAckAt = Math.max(role.starterAckAt ?? -1, at);
      }
      if (!helper && !stella && !isStarterTarget(role, to, stellaThread)) role.peers = [to, ...(role.peers ?? []).filter((peer) => peer !== to)].slice(0, PEERS_TRACKED_MAX);
      return undefined;
    }, context);

  const moveElsewhere = async (
    api: ToolExecutionApi,
    threadId: string,
    message: string,
    destination: string,
    context: Context,
    model?: string,
  ) => {
    assertMessageSize(message);
    const conversation = await host.directory?.conversationId(context).catch(() => undefined);
    if (threadId.toLowerCase() === STELLA_MESSAGE_TARGET || threadId === conversation) {
      throw new Error("Only an agent you started moves; Stella moves herself with switch_to.");
    }
    const target = parseSpawnDestination(destination);
    if (target.kind === "here") throw new Error('destination is "cloud" or a device_id.');
    const callKey = String(api.taskId);
    const known = (await api.snapshot(StellaAgentsDoc, api.conversationId, context))?.agents[threadId];
    if (!known) throw new Error(`${threadId} is not an agent you started, so you can't move it. history.threads() lists the ones you started.`);
    if (!known.remote && !known.away) {
      throw new Error(
        `${threadId} runs on ${describePlacement(host.rootPlacement)} with you, so it can't be offline, and nothing moved. To have it carry on somewhere else, ask it with send_message to move itself with switch_to${model ? "; to change only its model here, send model without destination" : ""}.`,
      );
    }
    const move = host.directory?.move;
    if (!move) throw new Error("This conversation can't move agents; it is stored only on this computer.");
    const self = await roleOf(api, api.conversationId, context);
    const framed = formatAgentMessage(senderOf(self, conversation ?? STELLA_MESSAGE_TARGET), message, { starter: true });
    type Relocation = NonNullable<AgentRecord["relocating"]>;
    const settleRelocation = async (relocation: Relocation, moved: Pick<AgentMoveResult, "to"> | undefined) =>
      await api.commit(async (tx) => {
        const state = await tx.doc(StellaAgentsDoc, api.conversationId);
        const agent = state.agents[threadId];
        if (!agent || agent.relocating?.key !== relocation.key) return;
        delete agent.relocating;
        if (!moved) {
          if (relocation.reserved.length > 0) agent.held = [...relocation.reserved, ...(agent.held ?? [])];
          return;
        }
        agent.placement = moved.to.kind === "cloud" ? { kind: "cloud" } : { kind: "device", deviceId: moved.to.deviceId };
        delete agent.engine;
        delete agent.stopped;
        delete agent.paused;
        const asked = relocation.key.startsWith("move:") ? relocation.key.slice("move:".length) : callKey;
        if (!state.calls[asked]) state.calls[asked] = { threadId, reporter: -1 };
        noteRemote(state, threadId, { kind: "messaged" });
      }, context);
    const send = async (relocation: Relocation): Promise<string> => {
      const earlier = await api.commit(async (tx) => {
        const agent = (await tx.doc(StellaAgentsDoc, api.conversationId)).agents[threadId];
        if (!agent?.relocating || agent.relocating.key !== relocation.key) return undefined;
        const dispatched = agent.relocating.dispatched ?? 0;
        agent.relocating = { ...detached(agent.relocating), dispatched: dispatched + 1 };
        return dispatched;
      }, context);
      if (earlier === undefined) throw new Error(`The move of ${threadId} under ${relocation.key} is no longer waiting.`);
      let moved: AgentMoveResult;
      try {
        moved = await move(
          {
            key: relocation.key,
            threadId,
            to: relocation.to,
            message: relocation.message,
            ...(relocation.requesterThreadId ? { requesterThreadId: relocation.requesterThreadId } : {}),
            ...(relocation.model ? { model: relocation.model } : {}),
          },
          context,
        );
      } catch (error) {
        const answer = context.abortSignal?.aborted ? "unknown" : cloudAnswer(error);
        if (answer !== "refused" && answer !== "not_sent") throw error;
        if (earlier === 0) {
          await settleRelocation(relocation, undefined);
          throw error;
        }
        const settled = await host.directory?.settleMove?.({ key: relocation.key, threadId }, context).catch(() => undefined);
        if (settled?.outcome === "refused") await settleRelocation(relocation, undefined);
        if (settled?.outcome !== "moved") throw error;
        await settleRelocation(relocation, {
          to: relocation.to === AGENT_MOVE_CLOUD ? { kind: "cloud" } : { kind: "device", deviceId: relocation.to },
        });
        return `Moved ${threadId} ${settled.where}. It continues there with your message as its instruction, and its report comes back to you as usual.`;
      }
      await settleRelocation(relocation, moved);
      return agentMoveText(moved);
    };
    await reconcileAway(api, api.conversationId, threadId, undefined, context);
    const earlier = known.relocating;
    if (earlier && earlier.key !== `move:${callKey}`) await send(earlier).catch(() => undefined);
    let relocation: Relocation | undefined;
    await api.commit(async (tx) => {
      const state = await tx.doc(StellaAgentsDoc, api.conversationId);
      if (state.calls[callKey]) return;
      const agent = state.agents[threadId];
      if (!agent) return;
      if (agent.relocating) {
        if (agent.relocating.key === `move:${callKey}`) relocation = agent.relocating;
        return;
      }
      const reserved = agent.held ?? [];
      delete agent.held;
      relocation = {
        key: `move:${callKey}`,
        to: target.kind === "cloud" ? AGENT_MOVE_CLOUD : target.deviceId,
        message: [...reserved, framed].join("\n\n"),
        reserved,
        ...(self.agentType !== "orchestrator" && self.threadId ? { requesterThreadId: self.threadId } : {}),
        ...(model ? { model } : {}),
      };
      agent.relocating = relocation;
    }, context);
    if (!relocation) {
      const after = (await api.snapshot(StellaAgentsDoc, api.conversationId, context))?.agents[threadId];
      if (after?.relocating) {
        throw new Error(
          `An earlier move of ${threadId} is still waiting for Stella's cloud to answer, so nothing moved. Read history.threads() for it, then try again.`,
        );
      }
      return { output: [{ type: "text" as const, text: `${threadId} was already moved by this call.` }] };
    }
    return { output: [{ type: "text" as const, text: await send(relocation) }] };
  };

  const expectRemoteReport = (
    on: { commit: Harness["commit"] },
    conversationId: ConversationId,
    callKey: string,
    threadId: string,
    context: Context,
  ) =>
    on.commit(async (tx) => {
      const state = await tx.doc(StellaAgentsDoc, conversationId);
      if (state.calls[callKey]) return;
      state.calls[callKey] = { threadId, reporter: -1 };
      if (state.agents[threadId]?.remote) noteRemote(state, threadId, { kind: "messaged" });
    }, context);

  const remoteHostOf = (agent: AgentRecord): RemoteAgentHost | undefined => {
    if (agent.engine) return host.engine?.(agent.engine);
    const placement = placementOf(agent.placement);
    if (!placement) return undefined;
    return host.remote?.(placement);
  };

  // Every message a turn took ends with it, each with its own check of what can still wake the task. They all ask the
  // cloud for the same list in the same moment, dozens of times for a busy lead, so one answer serves the turn's end.
  // Only the cloud's list is shared: what this computer knows changes as each of them settles.
  const turnEndLists = new Map<string, { at: number; answer: ReturnType<AgentDirectoryHost["list"]> }>();
  const listForTurnEnd =
    (agentConversationId: ConversationId, turn: EntryId): AgentDirectoryHost["list"] =>
    (context, options) => {
      const now = steadyNow();
      for (const [key, { at }] of turnEndLists) if (now - at > TURN_END_LIST_SHARED_MS) turnEndLists.delete(key);
      const key = JSON.stringify([agentConversationId, turn, options?.threadIds ?? []]);
      const shared = turnEndLists.get(key);
      if (shared) return shared.answer;
      const answer = host.directory!.list(context, options);
      turnEndLists.set(key, { at: now, answer });
      const forget = () => {
        if (turnEndLists.get(key)?.answer === answer) turnEndLists.delete(key);
      };
      answer.then((listed) => listed.unavailable && forget(), forget);
      return answer;
    };

  const helpersElsewhere = async (
    state: Readonly<StellaAgents> | undefined,
    helpers: ReadonlyArray<[string, AgentRecord]>,
    context: Context,
    list: AgentDirectoryHost["list"] | undefined = host.directory?.list.bind(host.directory),
  ): Promise<Array<{ threadId: string; record: AgentRecord; atWork: boolean; waitingFor?: string; wakers?: string[]; updatedAt?: number }>> => {
    if (helpers.length === 0) return [];
    const listed = await list?.(context, { threadIds: helpers.map(([threadId]) => threadId).slice(0, DIRECTORY_THREAD_IDS_MAX) }).catch(
      () => undefined,
    );
    const rows = listed && !listed.unavailable ? new Map(listed.agents.map((row) => [row.threadId, row])) : undefined;
    return helpers.map(([threadId, record]) => {
      const row = rows?.get(threadId);
      if (row) {
        return {
          threadId,
          record,
          atWork: isLiveAgentStatus(row.status) && row.status !== "waiting",
          ...(row.status === "waiting" && row.waitingFor ? { waitingFor: row.waitingFor } : {}),
          ...(row.status === "waiting" && row.wakers ? { wakers: row.wakers } : {}),
          updatedAt: row.updatedAt,
        };
      }
      const lastHeard = record.remote && state ? remoteRunOf(record, callsFor(state as StellaAgents, threadId)) : undefined;
      return { threadId, record, atWork: lastHeard ? lastHeard.phase !== "settled" : true };
    });
  };

  const computerOf = async (
    agent: AgentRecord,
    context: Context,
    seen = new Map<string, Promise<DeviceStanding | undefined>>(),
  ): Promise<DeviceStanding | undefined> => {
    const deviceId = agent.placement.kind === "device" ? agent.placement.deviceId : undefined;
    if (!deviceId || !host.execution?.standing) return undefined;
    let standing = seen.get(deviceId);
    if (!standing) {
      standing = host.execution.standing(deviceId, context).catch(() => undefined);
      seen.set(deviceId, standing);
    }
    return await standing;
  };

  const chainOf = async (api: Pick<ToolExecutionApi, "snapshot" | "conversationId">, context: Context) => {
    const self = await roleOf(api, api.conversationId, context);
    if (self.agentType === "orchestrator") return { self, root: api.conversationId as ConversationId | undefined, top: self };
    let top = self;
    let parentThreadId: string | undefined;
    let root = self.parentConversationId as ConversationId | undefined;
    while (root !== undefined) {
      const parent = await roleOf(api, root, context);
      if (parent.agentType === "orchestrator") break;
      if (top === self) parentThreadId = parent.threadId;
      top = parent;
      root = parent.parentConversationId as ConversationId | undefined;
    }
    if (parentThreadId === undefined && self.depth > 1) parentThreadId = self.startedBy?.threadId;
    return { self, root, top, ...(parentThreadId ? { parentThreadId } : {}) };
  };

  const treeEntry = (
    state: Pick<StellaAgents, "calls"> | undefined,
    threadId: string,
    record: AgentRecord,
    parentConversationId: ConversationId,
    parentThreadId: string | undefined,
  ): TreeAgent => {
    const given = agentCallReporters(state?.calls, threadId);
    return {
      threadId,
      record,
      parentConversationId,
      ...(parentThreadId ? { parentThreadId } : {}),
      given: given.length,
      reports: given.some((reporter) => reporter >= 0),
    };
  };

  const agentTree = async (
    reader: Pick<ToolExecutionApi, "snapshot">,
    root: ConversationId,
    context: Context,
    options: { here?: boolean } = {},
  ): Promise<TreeAgent[]> => {
    const found: TreeAgent[] = [];
    const seen = new Set<number>();
    const visit = async (conversationId: ConversationId, parentThreadId: string | undefined, depth: number) => {
      if (seen.has(conversationId)) return;
      seen.add(conversationId);
      const state = await reader.snapshot(StellaAgentsDoc, conversationId, context);
      for (const [threadId, record] of Object.entries(state?.agents ?? {})) {
        found.push(treeEntry(state, threadId, record, conversationId, parentThreadId));
        if ((!record.remote || options.here) && record.conversationId >= 0 && depth < MAX_AGENT_DEPTH) {
          await visit(record.conversationId as ConversationId, threadId, depth + 1);
        }
      }
    };
    await visit(root, undefined, 1);
    return found;
  };

  /**
   * One agent of the tree. Listing them all to pick one costs memory for every agent the conversation ever had, and
   * stopping many at once held that list once per stop.
   */
  const agentInTree = async (
    reader: Pick<ToolExecutionApi, "snapshot">,
    root: ConversationId,
    threadId: string,
    context: Context,
    options: { here?: boolean } = {},
  ): Promise<TreeAgent | undefined> => {
    const seen = new Set<number>();
    let level: Array<{ conversationId: ConversationId; parentThreadId?: string }> = [{ conversationId: root }];
    for (let depth = 1; level.length > 0; depth += 1) {
      const below: typeof level = [];
      for (const { conversationId, parentThreadId } of level) {
        if (seen.has(conversationId)) continue;
        seen.add(conversationId);
        const state = await reader.snapshot(StellaAgentsDoc, conversationId, context);
        if (!state) continue;
        if (Object.hasOwn(state.agents, threadId)) {
          return treeEntry(state, threadId, state.agents[threadId]!, conversationId, parentThreadId);
        }
        if (depth >= MAX_AGENT_DEPTH) continue;
        for (const [parent, record] of Object.entries(state.agents)) {
          if ((record.remote && !options.here) || record.conversationId < 0) continue;
          below.push({ conversationId: record.conversationId as ConversationId, parentThreadId: parent });
        }
      }
      level = below;
    }
    return undefined;
  };

  const directoryRow = async (
    harness: Harness,
    api: ThreadStore,
    agent: TreeAgent,
    conversationId: string,
    context: Context,
    ledger?: DirectoryLedger,
    seen?: Map<string, Promise<DeviceStanding | undefined>>,
  ): Promise<ListedAgentRow> => {
    const { record } = agent;
    const placed = describePlacement(placementOf(record.placement) ?? host.rootPlacement);
    const held = heldCount(record);
    const row = {
      threadId: agent.threadId,
      conversationId,
      ...(agent.parentThreadId ? { parentThreadId: agent.parentThreadId } : {}),
      description: record.description,
      ...(held ? { heldMessages: held } : {}),
    };
    if (record.remote || record.away) {
      const there = ledger?.agents.find((entry) => entry.threadId === agent.threadId);
      if (there) {
        return {
          ...row,
          status: there.status,
          ...(there.waitingFor ? { waitingFor: there.waitingFor, ...(there.wakers ? { wakers: there.wakers } : {}) } : {}),
          where: there.where,
          updatedAt: there.updatedAt,
          ...(there.offline ? { offline: there.offline } : {}),
          ...(there.awaitingConsent ? { awaitingConsent: true as const } : {}),
          ...(there.pausedBy ? { pausedBy: there.pausedBy } : {}),
          ...(there.longCall ? { longCall: there.longCall } : {}),
        };
      }
      const computer = await computerOf(record, context, seen);
      const run = remoteRunOf(record, agent.given);
      const status = run.phase === "settled" ? run.outcome : "running";
      return {
        ...row,
        status,
        where: computer?.name ?? placed,
        updatedAt: record.startedAt ?? Date.now(),
        ...(computer && !computer.online
          ? { offline: computer.lastSeenAt !== undefined ? { lastSeenAt: computer.lastSeenAt } : {} }
          : {}),
        ...(computer?.online && computer.remoteExecution && computer.remoteExecution !== "enabled" && isLiveAgentStatus(status)
          ? { awaitingConsent: true as const }
          : {}),
      };
    }
    const located = { ...row, where: describePlacement(host.rootPlacement) };
    const { live, changedAt, standing } = await threadRowView(harness, record, context);
    const shown = deviceAgentStatus(standing);
    const runningTools = live?.tools?.filter((tool) => tool.status === "running").map((tool) => tool.name) ?? [];
    return {
      ...located,
      ...(runningTools.length ? { runningTools } : {}),
      status: shown.agentStatus,
      ...(shown.waitingFor !== undefined
        ? { waitingFor: shown.waitingFor, ...(record.waiting?.wakers ? { wakers: record.waiting.wakers } : {}) }
        : {}),
      ...(live?.run !== undefined ? await longCallOf(api, live, context).then((longCall) => (longCall ? { longCall } : {})) : {}),
      updatedAt: changedAt ?? Date.now(),
      ...(live?.run !== undefined && host.directory?.usageLimitPaused?.(agent.threadId)
        ? { pausedBy: "usage-limit" as const }
        : live?.run !== undefined && host.directory?.claudeSignInHeld?.(agent.threadId)
          ? { pausedBy: "claude-sign-in" as const }
          : {}),
    };
  };

  const listElsewhere = async (tree: readonly TreeAgent[], context: Context) => {
    const directory = host.directory;
    if (!directory) return undefined;
    const elsewhere = tree.filter((agent) => agent.record.remote || agent.record.away);
    const newest = (a: TreeAgent, b: TreeAgent) => (b.record.startedAt ?? 0) - (a.record.startedAt ?? 0);
    const atWork = elsewhere.filter((agent) => remoteRunOf(agent.record, agent.given).phase !== "settled").sort(newest);
    const settled = elsewhere.filter((agent) => remoteRunOf(agent.record, agent.given).phase === "settled").sort(newest);
    const asks: string[][] = [];
    for (let at = 0; at < atWork.length; at += DIRECTORY_THREAD_IDS_MAX) {
      asks.push(atWork.slice(at, at + DIRECTORY_THREAD_IDS_MAX).map((agent) => agent.threadId));
    }
    const last = asks.at(-1);
    const room = last ? DIRECTORY_THREAD_IDS_MAX - last.length : DIRECTORY_THREAD_IDS_MAX;
    const fill = settled.slice(0, room).map((agent) => agent.threadId);
    if (last) last.push(...fill);
    else if (fill.length > 0) asks.push(fill);
    try {
      if (asks.length === 0) return await directory.list(context);
      const answers = await Promise.all(asks.map((threadIds) => directory.list(context, { threadIds })));
      const agents = new Map<string, AgentDirectoryAgentRow>();
      for (const answer of answers) for (const row of answer.agents) agents.set(row.threadId, row);
      const unavailable = answers.find((answer) => answer.unavailable)?.unavailable;
      return { agents: [...agents.values()], sessions: answers[0]?.sessions ?? [], ...(unavailable ? { unavailable } : {}) };
    } catch (error) {
      return {
        agents: [],
        sessions: [],
        unavailable: `Agents and sessions elsewhere could not be listed right now (${error instanceof Error ? error.message : String(error)}).`,
      };
    }
  };

  const settleFromLedger = async (
    api: ThreadStore,
    tree: readonly TreeAgent[],
    ledger: DirectoryLedger | undefined,
    context: Context,
  ): Promise<void> => {
    if (!ledger || ledger.unavailable) return;
    const rows = new Map(ledger.agents.map((row) => [row.threadId, row]));
    const ended = tree.flatMap((agent) => {
      const row = rows.get(agent.threadId);
      return agent.record.remote &&
        row &&
        isAgentAttemptOutcome(row.status) &&
        remoteRunOf(agent.record, agent.given).phase !== "settled"
        ? [{ agent, outcome: row.status, at: row.updatedAt }]
        : [];
    });
    if (ended.length === 0) return;
    await api.commit(async (tx) => {
      for (const { agent, outcome, at } of ended) {
        const state = await tx.doc(StellaAgentsDoc, agent.parentConversationId);
        if (!state.agents[agent.threadId]?.remote) continue;
        if (remoteRunOf(state.agents[agent.threadId]!, callsFor(state, agent.threadId)).phase === "settled") continue;
        noteRemote(state, agent.threadId, { kind: "reported", requestId: `ledger:${agent.threadId}:${at}`, outcome });
      }
      return undefined;
    }, context);
  };

  const threadsListing = async (harness: Harness, api: ThreadStore, context: Context): Promise<ThreadListing> => {
    const { self, root, parentThreadId } = await chainOf(api, context);
    const conversationId = (await host.directory?.conversationId(context).catch(() => undefined)) ?? STELLA_MESSAGE_TARGET;
    const tree = root === undefined ? [] : await agentTree(api, root, context);
    const elsewhere = await listElsewhere(tree, context);
    const ledger: DirectoryLedger | undefined = elsewhere;
    await settleFromLedger(api, tree, ledger, context).catch(() => undefined);
    const rows: ListedAgentRow[] = [];
    const seen = new Map<string, Promise<DeviceStanding | undefined>>();
    for (const agent of tree) {
      rows.push(await directoryRow(harness, api, agent, conversationId, context, ledger, seen));
    }
    const known = new Set(rows.map((row) => row.threadId));
    return buildThreadListing({
      caller: {
        conversationId,
        ...(self.threadId ? { threadId: self.threadId } : {}),
        ...(parentThreadId ? { parentThreadId } : {}),
      },
      agents: [...rows, ...(elsewhere?.agents ?? []).filter((row) => !known.has(row.threadId)).map((row) => ({ ...row, conversationId }))],
      sessions: elsewhere?.sessions ?? [],
      ...(elsewhere?.unavailable ? { unavailable: elsewhere.unavailable } : {}),
    });
  };

  const threadHistory = async (
    harness: Harness,
    caller: string | undefined,
    args: Record<string, unknown>,
    own: (conversationId: ConversationId, args: Record<string, unknown>) => Promise<unknown>,
    context: Context,
    options: ThreadHistoryOptions = {},
  ): Promise<unknown> => {
    const { hosted, agentsOnly } = options;
    const memoryOff = "Memory is off, so history reads only the threads of your tasks (history.threads() lists them).";
    const root = (await harness.root(context)).id;
    const tree = await agentTree(harness, root, context, { here: true });
    const here = (threadId: string): ConversationId | undefined =>
      hosted?.(threadId) ??
      (tree.find((agent) => agent.threadId === threadId && !runsElsewhere(agent.record) && agent.record.conversationId >= 0)
        ?.record.conversationId as ConversationId | undefined);
    const callerConversation = caller === undefined ? root : here(caller);
    if (callerConversation === undefined) throw new Error("Your history is unavailable here.");
    const api: ThreadStore = {
      conversationId: callerConversation,
      snapshot: harness.snapshot.bind(harness) as ThreadStore["snapshot"],
      commit: (change, ctx) => harness.commit(change, ctx),
    };
    if (args.op === "threads") {
      const listing = await threadsListing(harness, api, context);
      return agentsOnly ? { ...listing, threads: listing.threads.filter((row) => row.relation !== "another session") } : listing;
    }
    const { thread, ...query } = args;
    const wanted = typeof thread === "string" ? thread.trim() : "";
    const conversationId = (await host.directory?.conversationId(context).catch(() => undefined)) ?? STELLA_MESSAGE_TARGET;
    const directory = host.directory;
    if (!wanted || wanted === caller || (caller === undefined && (wanted === conversationId || wanted.toLowerCase() === STELLA_MESSAGE_TARGET))) {
      if (caller === undefined && agentsOnly) throw new Error(memoryOff);
      if (caller === undefined && directory?.sessionHistory) return await directory.sessionHistory({ conversationId, query }, context);
      return await own(callerConversation, await fromEnd(harness, callerConversation, query, context));
    }
    const local = here(wanted);
    if (local !== undefined) return await own(local, await fromEnd(harness, local, query, context));
    const session = wanted.toLowerCase() === STELLA_MESSAGE_TARGET ? conversationId : wanted;
    if (session === conversationId) {
      if (agentsOnly) throw new Error(memoryOff);
      if (directory?.sessionHistory) return await directory.sessionHistory({ conversationId: session, query }, context);
      // A chat with no account copy (kept only on this computer, or signed out) is read from this computer's own.
      if (caller !== undefined) return await own(root, await fromEnd(harness, root, query, context));
    }
    const [listed, logged] = await Promise.all([
      directory?.list(context, { threadIds: [wanted] }),
      directory?.history?.({ threadId: wanted, query }, context).then(
        (answer) => ({ answer }),
        (error: unknown) => ({ error }),
      ),
    ]);
    if (directory?.sessionHistory && listed?.sessions.some((row) => row.conversationId === session)) {
      if (agentsOnly) throw new Error(memoryOff);
      return await directory.sessionHistory({ conversationId: session, query }, context);
    }
    const row = listed?.agents.find((agent) => agent.threadId === wanted);
    if (!row || !logged) {
      throw new Error(
        listed?.unavailable ??
          `No thread ${wanted} you can reach. history.threads() lists them; an older one's thread_id is in your own history.`,
      );
    }
    if ("error" in logged) throw logged.error;
    const answer = logged.answer;
    if (query.op !== "read" || !answer.result || typeof answer.result !== "object" || Array.isArray(answer.result)) return answer.result;
    const synced = answer.syncedAt !== undefined ? ` at ${new Date(answer.syncedAt).toISOString()}` : "";
    return {
      ...(answer.result as Record<string, unknown>),
      status: row.waitingFor !== undefined ? "waiting" : row.status,
      copy: row.offline
        ? `${row.where} is offline, so this is the thread as it last synced${synced}.`
        : `Synced from ${row.where}${synced}; it syncs as the thread works.`,
    };
  };

  const fromEnd = async (harness: Harness, conversationId: ConversationId, query: Record<string, unknown>, context: Context) => {
    const back = historyReadFromEnd(query);
    if (back === 0) return query;
    const newest: number[] = [];
    let cursor: Awaited<ReturnType<Tx["scanEntries"]>>["next"];
    while (newest.length < back) {
      const page = await harness.commit(
        async (tx) => await tx.scanEntries({ conversationId, order: "descending" }, 500, cursor),
        context,
      );
      for (const entry of page.items) if (HISTORY_ENTRY_KINDS.has(entry.kind)) newest.push(Number(entry.id));
      cursor = page.next;
      if (cursor === undefined) break;
    }
    return historyReadRange(query, newest.slice(0, back));
  };

  const messageOther = async (
    api: ToolExecutionApi,
    threadId: string,
    message: string,
    conversation: string | undefined,
    context: Context,
  ) => {
    assertMessageSize(message);
    const { self, root } = await chainOf(api, context);
    if (
      threadId === self.threadId ||
      (self.threadId && isPlacementThreadId(threadId) && placementRemoteThreadAgentId(self.threadId) === threadId)
    ) {
      throw new Error("That thread_id is you. Message another agent or session.");
    }
    const from = senderOf(self, conversation ?? STELLA_MESSAGE_TARGET);
    const target = root === undefined ? undefined : await agentInTree(api, root, threadId, context);
    if (target && !target.record.origin && (target.reports || target.record.remote || target.record.away)) {
      const text = formatAgentMessage(from, message);
      const key = `note:${api.taskId}`;
      if (target.record.away && !target.record.remote) {
        return await messageAway(api, target.parentConversationId, threadId, text, key, context);
      }
      if (target.record.remote) {
        const remote = remoteHostOf(target.record);
        if (!remote) return await messageThroughLedger(api, threadId, message, conversation, context);
        const delivery = await whileDeviceOffline(
          () => remote.message({ key, threadId, message: text, framed: true }, context),
          context.abortSignal,
        );
        await expectRemoteReport(api, target.parentConversationId, key, threadId, context);
        return deliveredResult(delivery ?? { threadId });
      }
      const agentConversationId = target.record.conversationId as ConversationId;
      const running = (await api.snapshot(LiveDoc, agentConversationId, context))?.run !== undefined;
      const answering = running && (await answersAsk(api, agentConversationId, text, context));
      await api.commit(async (tx) => {
        const state = await tx.doc(StellaAgentsDoc, target.parentConversationId);
        if (state.calls[key]) return;
        const reporter = await tx.createTask(
          Reporter,
          {
            threadId,
            conversationId: agentConversationId,
            message: text,
            note: true,
            stops: stopsOf(state.agents[threadId]),
          },
          { ownership: { kind: "conversation" }, background: true, conversationId: target.parentConversationId },
        );
        state.calls[key] = { threadId, reporter };
      }, context);
      return deliveredResult({
        threadId,
        outcome: answering ? "answered" : running ? "steered" : "resumed",
      });
    }
    const delivery = await whileDeviceOffline(
      async () => await host.directory?.message({ key: String(api.taskId), to: threadId, text: message, from }, context),
      context.abortSignal,
    );
    if (delivery) return deliveredResult(delivery);
    throw new Error(`No agent or Stella session has thread_id ${threadId}. history.threads() lists who you can reach.`);
  };

  const messageThroughLedger = async (
    api: ToolExecutionApi,
    threadId: string,
    message: string,
    conversation: string | undefined,
    context: Context,
    model?: string,
  ) => {
    assertMessageSize(message);
    const { self } = await chainOf(api, context);
    const from = senderOf(self, conversation ?? STELLA_MESSAGE_TARGET);
    const delivery = await whileDeviceOffline(
      async () => await host.directory?.message({ key: String(api.taskId), to: threadId, text: message, from, ...(model ? { model } : {}) }, context),
      context.abortSignal,
    );
    if (delivery) return deliveredResult(delivery);
    throw new Error(`${threadId} runs where this conversation cannot reach it now.`);
  };

  const deliverAway = async (
    api: ToolExecutionApi,
    home: ConversationId,
    threadId: string,
    deliveryKey: string,
    pending: AwaySend,
    context: Context,
  ): Promise<AgentMessageDelivery | { threadId: string }> => {
    const settle = async (arrived: boolean) =>
      await api.commit(async (tx) => {
        const state = await tx.doc(StellaAgentsDoc, home);
        const agent = state.agents[threadId];
        const mine = agent?.sending?.[deliveryKey];
        if (!agent || !mine || mine.callKey !== pending.callKey) return undefined;
        delete agent.sending![deliveryKey];
        if (Object.keys(agent.sending!).length === 0) delete agent.sending;
        if (!arrived) {
          if (mine.reserved.length > 0) agent.held = [...mine.reserved, ...(agent.held ?? [])];
          return undefined;
        }
        delete agent.stopped;
        delete agent.paused;
        if (!state.calls[mine.callKey]) state.calls[mine.callKey] = { threadId, reporter: -1 };
        return undefined;
      }, context);
    const record = (await api.snapshot(StellaAgentsDoc, home, context))?.agents[threadId];
    if (!record) throw new Error(`No agent ${threadId} here. history.threads() lists the ones you started.`);
    const remote = remoteHostOf(record);
    const earlier = await api.commit(async (tx) => {
      const agent = (await tx.doc(StellaAgentsDoc, home)).agents[threadId];
      const mine = agent?.sending?.[deliveryKey];
      if (!agent || !mine || mine.callKey !== pending.callKey) return undefined;
      const dispatched = mine.dispatched ?? 0;
      agent.sending = { ...agent.sending, [deliveryKey]: { ...detached(mine), dispatched: dispatched + 1 } };
      return dispatched;
    }, context);
    if (earlier === undefined) throw new Error(`No message to ${threadId} is waiting under ${deliveryKey}.`);
    let delivery: AgentMessageDelivery | void;
    try {
      delivery = await whileDeviceOffline(
        async () =>
          remote
            ? await remote.message({ key: deliveryKey, threadId, message: pending.text, framed: true, ...(pending.model ? { model: pending.model } : {}) }, context)
            : await host.directory?.message(
                {
                  key: deliveryKey,
                  to: threadId,
                  text: pending.text,
                  from: { threadId: STELLA_MESSAGE_TARGET, label: "Stella" },
                  ...(pending.model ? { model: pending.model } : {}),
                },
                context,
              ),
        context.abortSignal,
      );
    } catch (error) {
      const answer = context.abortSignal?.aborted ? "unknown" : cloudAnswer(error);
      if (answer === "carried_out") {
        await settle(true);
        return { threadId };
      }
      if ((answer === "refused" || answer === "not_sent") && earlier === 0) await settle(false);
      throw error;
    }
    if (!remote && !delivery) {
      if (earlier === 0) await settle(false);
      throw new Error(`${threadId} runs where this conversation cannot reach it now.`);
    }
    await settle(true);
    return delivery ?? { threadId };
  };

  const reconcileAway = async (api: ToolExecutionApi, home: ConversationId, threadId: string, except: string | undefined, context: Context) => {
    const sending = (await api.snapshot(StellaAgentsDoc, home, context))?.agents[threadId]?.sending ?? {};
    for (const [deliveryKey, pending] of Object.entries(sending)) {
      if (deliveryKey !== except) await deliverAway(api, home, threadId, deliveryKey, pending, context).catch(() => undefined);
    }
  };

  const messageAway = async (
    api: ToolExecutionApi,
    home: ConversationId,
    threadId: string,
    framed: string,
    key: string,
    context: Context,
    model?: string,
  ) => {
    const callKey = String(api.taskId);
    const deliveryKey = `moved:${key}`;
    const before = await api.snapshot(StellaAgentsDoc, home, context);
    if (before?.calls[callKey]) return deliveredResult({ threadId });
    if (!before?.agents[threadId]) throw new Error(`No agent ${threadId} here. history.threads() lists the ones you started.`);
    await reconcileAway(api, home, threadId, deliveryKey, context);
    let pending: AwaySend | undefined;
    let done = false;
    await api.commit(async (tx) => {
      const state = await tx.doc(StellaAgentsDoc, home);
      if (state.calls[callKey]) {
        done = true;
        return undefined;
      }
      const agent = state.agents[threadId];
      if (!agent) return undefined;
      pending = agent.sending?.[deliveryKey];
      if (pending) return undefined;
      const reserved = agent.held ?? [];
      delete agent.held;
      pending = { callKey, text: [...reserved, framed].join("\n\n"), reserved, ...(model ? { model } : {}) };
      agent.sending = { ...(agent.sending ?? {}), [deliveryKey]: pending };
      return undefined;
    }, context);
    if (done) return deliveredResult({ threadId });
    if (!pending) throw new Error(`No agent ${threadId} here. history.threads() lists the ones you started.`);
    return deliveredResult(await deliverAway(api, home, threadId, deliveryKey, pending, context));
  };

  const stopSubtree = async (
    store: Pick<ToolExecutionApi, "snapshot" | "conversation"> & { commit<T>(change: (tx: Tx) => Promise<T>, context: Context): Promise<T> },
    target: TreeAgent,
    rootConversationId: ConversationId,
    context: Context,
    stopKey: string,
    cause: StepCutCause,
  ): Promise<AgentSubtreeStop> => {
    const noteCut = (id: ConversationId) =>
      store.commit(async (tx) => {
        await noteStepCut(tx, id, cause);
        return undefined;
      }, context);
    const local: string[] = [];
    const elsewhere: AgentStopResult[] = [];
    const missed: AgentStopMiss[] = [];
    let endedProcesses = 0;
    const below: TreeAgent[] = [];
    const pendingSpawns: Array<{ home: ConversationId; ownerThreadId: string; callKey: string; pending: PendingSpawn }> = [];
    const markAndCapture = async (agent: TreeAgent, depth: number): Promise<void> => {
      const own = agent.record.conversationId as ConversationId;
      const captured = await store.commit(async (tx) => {
        const record = (await tx.doc(StellaAgentsDoc, agent.parentConversationId)).agents[agent.threadId];
        let stop = 0;
        if (record) {
          record.stopped = true;
          record.stops = (record.stops ?? 0) + 1;
          stop = record.stops;
          answerStarterThrough(record, undefined);
        }
        if (own < 0) return { children: [] as TreeAgent[], spawning: [] as Array<[string, PendingSpawn]> };
        const state = await tx.doc(StellaAgentsDoc, own);
        const calls = Object.values(state.calls);
        const children: TreeAgent[] = Object.entries(state.agents).map(([threadId, child]) => {
          const given = calls.filter((call) => call.threadId === threadId);
          return {
            threadId,
            record: detached(child),
            parentConversationId: own,
            parentThreadId: agent.threadId,
            given: given.length,
            reports: given.some((call) => call.reporter >= 0),
          };
        });
        const spawning = Object.entries(state.spawning ?? {}).map(([callKey, pending]): [string, PendingSpawn] => [callKey, detached(pending)]);
        const members: Record<string, StopMember> = {};
        for (const child of children) if (runsElsewhere(child.record)) members[child.threadId] = { stop, threadId: child.threadId };
        for (const [callKey] of spawning) members[`spawn:${callKey}`] = { stop, callKey };
        if (Object.keys(members).length > 0) state.stopping = members;
        else delete state.stopping;
        return { children, spawning };
      }, context);
      for (const [callKey, pending] of captured.spawning) pendingSpawns.push({ home: own, ownerThreadId: agent.threadId, callKey, pending });
      for (const child of captured.children) {
        below.push(child);
        if (!child.record.remote && child.record.conversationId >= 0 && depth < MAX_AGENT_DEPTH) await markAndCapture(child, depth + 1);
      }
    };
    if (!target.record.remote) await markAndCapture(target, 1);
    const order = [...below.reverse(), target];
    const settleMember = async (home: ConversationId, key: string, acked: boolean): Promise<void> => {
      await store.commit(async (tx) => {
        const state = await tx.doc(StellaAgentsDoc, home);
        const member = state.stopping?.[key];
        if (!member || !state.stopping) return undefined;
        if (acked) delete state.stopping[key];
        else member.missed = true;
        if (Object.keys(state.stopping).length === 0) delete state.stopping;
        return undefined;
      }, context);
    };
    const stopThere = async (agent: Pick<TreeAgent, "threadId" | "record">): Promise<AgentStopResult | AgentStopMiss> => {
      const stop = remoteHostOf(agent.record)?.stop;
      const stopElsewhere = host.directory?.stop;
      let answer: AgentStopResult | AgentStopMiss;
      if (!stop && !stopElsewhere) {
        answer = { threadId: agent.threadId, sent: "no", detail: "nothing here can reach where it runs" };
      } else {
        try {
          const result = stop
            ? await stop(agent.threadId, context)
            : await stopElsewhere!({ key: `${stopKey}:${agent.threadId}`, threadId: agent.threadId, elsewhere: true }, context);
          answer = result ?? { threadId: agent.threadId, sent: "unconfirmed" };
        } catch (error) {
          const outcome = context.abortSignal?.aborted ? "unknown" : cloudAnswer(error);
          answer = {
            threadId: agent.threadId,
            sent: outcome === "not_sent" ? "no" : outcome === "refused" ? "refused" : "unconfirmed",
            detail: error instanceof Error ? error.message : String(error),
          };
        }
      }
      if ("outcome" in answer) {
        elsewhere.push(answer);
        if (answer.missed) missed.push(...answer.missed);
      } else missed.push(answer);
      return answer;
    };
    for (const { home, ownerThreadId, callKey, pending } of pendingSpawns) {
      const label = `the agent "${pending.request.description}" that ${ownerThreadId} was starting`;
      const there = remoteHostOf({ conversationId: -1, description: pending.request.description, placement: pending.placement, reported: [], ...(pending.engine ? { engine: pending.engine } : {}) });
      if (!there) {
        missed.push({ threadId: label, sent: "no", detail: "nothing here can reach where it was being started" });
        await settleMember(home, `spawn:${callKey}`, false);
        continue;
      }
      let threadId: string;
      try {
        threadId = (await there.start(pending.request, context)).threadId;
      } catch (error) {
        missed.push({ threadId: label, sent: "unconfirmed", detail: error instanceof Error ? error.message : String(error) });
        await settleMember(home, `spawn:${callKey}`, false);
        continue;
      }
      await store.commit((tx) => admitSpawned(tx, home, callKey, threadId, pending, "stopped"), context);
      const record = (await store.snapshot(StellaAgentsDoc, home, context))?.agents[threadId];
      if (below.some((agent) => agent.threadId === threadId)) {
        await settleMember(home, `spawn:${callKey}`, true);
        continue;
      }
      const answer = record ? await stopThere({ threadId, record }) : { threadId, sent: "unconfirmed" as const };
      if (!record) missed.push(answer as AgentStopMiss);
      await settleMember(home, `spawn:${callKey}`, "outcome" in answer);
    }
    let root: AgentStopRoot = { here: true };
    for (const agent of order) {
      const { record } = agent;
      if (record.remote) {
        const answer = await stopThere(agent);
        if (agent !== target) await settleMember(agent.parentConversationId, agent.threadId, "outcome" in answer);
        else root = "outcome" in answer ? { receipt: answer } : { miss: answer };
        continue;
      }
      if (record.away) {
        await noteCut(record.conversationId as ConversationId);
        await (await store.conversation(record.conversationId as ConversationId, context))?.abort(context);
        local.push(agent.threadId);
        const answer = await stopThere(agent);
        if (agent !== target) await settleMember(agent.parentConversationId, agent.threadId, "outcome" in answer);
        else root = "outcome" in answer ? { receipt: answer } : { miss: answer };
        continue;
      }
      const id = record.conversationId as ConversationId;
      const idle = (await store.snapshot(LiveDoc, id, context))?.run === undefined;
      const waiting =
        idle && (record.waiting !== undefined || (await agentsBusy(busyReader(store, context), id).catch(() => false)));
      await noteCut(id);
      await (await store.conversation(id, context))?.abort(context);
      endedProcesses += (await host.endAgentProcesses?.(agent.threadId).catch(() => 0)) ?? 0;
      local.push(agent.threadId);
      if (waiting && agent.parentConversationId === rootConversationId) {
        await host.agentStopped?.({ threadId: agent.threadId, description: record.description }, context);
      }
    }
    return { root, local, elsewhere, missed, endedProcesses };
  };

  const stopAgent = defineTool({
    name: "stop_agent",
    // A later send_message in this same turn must see the completed stop, not join the run being canceled.
    executionMode: "sequential",
    description:
      "Pause or stop an agent at once, with every agent it started, wherever they run. It sends no report; its conversation is kept, and a later send_message resumes it where it was. Processes it had running stop, and its files stay on the computer it ran on (a cloud workspace can lose its latest unsaved edits).",
    parameters: obj({
      thread_id: str({ description: "The agent's thread_id." }),
    }),
    replay: "safe",
    execute: async (args, api, context) => {
      const threadId = args.thread_id.trim();
      const { self, root } = await chainOf(api, context);
      const stella = self.agentType === "orchestrator" || self.parentConversationId === undefined;
      if (!stella && threadId === self.threadId) throw new Error("That thread_id is you. To stop, end your turn.");
      const scope = stella ? root : (api.conversationId as ConversationId);
      const target = scope === undefined ? undefined : await agentInTree(api, scope, threadId, context);
      if (target) {
        const { record } = target;
        if (!record.remote && !record.away && record.waiting === undefined && !wasStopped(record)) {
          const id = record.conversationId as ConversationId;
          const reader = busyReader(api, context);
          const idle = !(await reader.running(id));
          const carried = idle && (await reader.reporters(target.parentConversationId)).some((reporter) => reporter.input.threadId === threadId);
          if (idle && !carried && !(await agentsBusy(reader, id).catch(() => true))) {
            const ended = (await host.endAgentProcesses?.(threadId).catch(() => 0)) ?? 0;
            return {
              output: [
                {
                  type: "text",
                  text: `${threadId} had already finished: nothing of it was running, so nothing was stopped. Its report reaches you on its own if it has not already.${ended > 0 ? ` The processes it left running (${ended}: shells, servers, builds and the like) ended.` : ""}`,
                },
              ],
            };
          }
        }
        const { root: stopRoot, elsewhere, missed, endedProcesses } = await stopSubtree(
          api,
          target,
          root ?? (api.conversationId as ConversationId),
          context,
          `stop:${String(api.taskId)}`,
          "starter-stop",
        );
        const there = "receipt" in stopRoot ? stopRoot.receipt : undefined;
        const unsure = missed.filter((miss) => miss.threadId !== threadId && !there?.missed?.includes(miss));
        if (there) return { output: [{ type: "text", text: agentStopText({ ...there, missed: [...(there.missed ?? []), ...unsure] }) }] };
        const others = elsewhere
          .flatMap((result) => [result, ...(result.descendants ?? [])])
          .filter((result) => result.outcome !== "not_running")
          .map((result) => `${result.threadId} (${result.where}${result.outcome === "held" ? ", once it reconnects" : ""})`);
        const ended =
          endedProcesses > 0
            ? `Their running processes (${endedProcesses}: shells, servers, builds and the like) ended too; when you resume one, tell it to start again what it still needs.`
            : "";
        const own = "miss" in stopRoot ? stopRoot.miss : undefined;
        const text = own
          ? [
              agentStopMissText([own]),
              others.length ? `Stopped: ${others.join(", ")}.` : "",
              agentStopMissText(missed.filter((miss) => miss !== own)),
              ended,
            ]
          : [
              `Stopped ${threadId}${others.length ? ` and, elsewhere, ${others.join(", ")}` : ""}${missed.length ? ", but not every agent it started is known to have stopped" : ""}. Each keeps its history; send_message resumes it.`,
              agentStopMissText(missed),
              ended,
            ];
        return { output: [{ type: "text", text: text.filter(Boolean).join(" ") }] };
      }
      const stopped = await host.directory?.stop?.(
        { key: String(api.taskId), threadId, ...(stella || !self.threadId ? {} : { requesterThreadId: self.threadId }) },
        context,
      );
      if (stopped) return { output: [{ type: "text", text: agentStopText(stopped) }] };
      throw new Error(
        stella
          ? `No agent ${threadId} here. history.threads() lists who you can reach.`
          : `${threadId} is not an agent you started. You can stop only agents you started, at any depth.`,
      );
    },
  });

  const startAgent = async (
    harness: Harness,
    args: {
      key: string;
      description: string;
      prompt: string;
      threadId?: string;
      origin?: AgentOrigin;
      model?: ModelRef;
      thinkingLevel?: ModelThinkingLevel;
      catchUp?: boolean;
      lineage?: AgentLineage;
      requestedModel?: string;
      scheduled?: true;
    },
    context: Context,
  ): Promise<{ threadId: string; existing: boolean }> => {
    const root = await harness.root(context);
    const rootAgent = await root.agent(context);
    const requested = args.model ? undefined : (args.requestedModel ?? host.defaultAgentModel?.(rootAgent));
    const choice = requested ? await chooseAgentModel(requested, rootAgent, undefined, context) : undefined;
    if (requested && choice && "engine" in choice) {
      return await startOnEngine(harness, root.id, { ...args, model: requested, engine: choice.engine }, context);
    }
    const runsOn: RunsOn = args.model
      ? { model: args.model, ...(args.thinkingLevel ? { thinkingLevel: args.thinkingLevel } : {}) }
      : choice && "runsOn" in choice
        ? choice.runsOn
        : childRun(rootAgent);
    if (runsOn.model) await host.ensureModel?.(runsOn.model, context);
    return await harness.commit(async (tx) => {
      const created = await createAgent(tx, {
        parentConversationId: root.id,
        callKey: `host:${args.key}`,
        depth: args.lineage?.depth ?? 1,
        ...(args.lineage?.startedBy ? { startedBy: args.lineage.startedBy } : {}),
        description: args.description.trim() || "agent",
        prompt: args.prompt,
        runsOn,
        placement: host.rootPlacement,
        ...(args.threadId ? { threadId: args.threadId } : {}),
        ...(args.origin ? { origin: args.origin } : {}),
        ...(args.scheduled ? { scheduled: true as const } : {}),
      });
      if (args.catchUp && !created.existing) {
        const record = (await tx.doc(StellaAgentsDoc, root.id)).agents[created.threadId];
        if (record) record.catchUp = true;
      }
      return created;
    }, context);
  };

  const startOnEngine = async (
    harness: Harness,
    rootId: ConversationId,
    args: { key: string; description: string; prompt: string; threadId?: string; origin?: AgentOrigin; model: string; engine: string },
    context: Context,
  ): Promise<{ threadId: string; existing: boolean }> => {
    const callKey = `host:${args.key}`;
    const prior = await harness.commit(async (tx) => (await tx.doc(StellaAgentsDoc, rootId)).calls[callKey], context);
    if (prior) return { threadId: prior.threadId, existing: true };
    const engineHost = host.engine?.(args.engine);
    if (!engineHost) throw new Error(`"${args.model}" runs on ${args.engine}, which this host cannot start agents on.`);
    const description = args.description.trim() || "agent";
    const { threadId } = await engineHost.start(
      {
        key: callKey,
        description,
        prompt: args.prompt,
        model: args.model,
        ...(args.threadId ? { threadId: args.threadId } : {}),
      },
      context,
    );
    const placement = host.rootPlacement;
    return await harness.commit(async (tx) => {
      const state = await tx.doc(StellaAgentsDoc, rootId);
      const known = state.calls[callKey];
      if (known) return { threadId: known.threadId, existing: true };
      state.agents[threadId] = {
        conversationId: -1,
        description,
        placement: { kind: placement.kind, ...(placement.kind === "device" ? { deviceId: placement.deviceId } : {}) },
        reported: [],
        engine: args.engine,
        startedAt: Date.now(),
        ...(args.origin ? { origin: args.origin } : {}),
      };
      state.calls[callKey] = { threadId, reporter: -1 };
      noteRemote(state, threadId, { kind: "started" });
      return { threadId, existing: false };
    }, context);
  };

  const markCatchUp = async (harness: Harness, threadId: string, context: Context): Promise<void> => {
    const root = await harness.root(context);
    await harness.commit(async (tx) => {
      const record = (await tx.doc(StellaAgentsDoc, root.id)).agents[threadId];
      if (!record) return undefined;
      record.catchUp = true;
      if (record.moved) {
        delete record.moved;
        delete record.away;
        runsHereAgain(record);
      }
      return undefined;
    }, context);
  };

  const settleFinishedWaits = async (
    harness: Harness,
    context: Context,
  ): Promise<Array<{ threadId: string; attempt: number; parentThreadId?: string }>> => {
    const root = await harness.root(context);
    const stale = (await agentTree(harness, root.id, context)).filter(
      ({ record }) => record.finished === true && record.waiting !== undefined && !record.remote && !record.away && record.conversationId >= 0,
    );
    const settled: Array<{ threadId: string; attempt: number; parentThreadId?: string }> = [];
    for (const agent of stale) {
      const cleared = await harness.commit(async (tx) => {
        const record = (await tx.doc(StellaAgentsDoc, agent.parentConversationId)).agents[agent.threadId];
        if (record?.finished !== true || record.waiting === undefined) return false;
        if ((await tx.doc(LiveDoc, record.conversationId as ConversationId)).run !== undefined) return false;
        if ((await liveReporters(tx, agent.parentConversationId)).some((reporter) => reporter.input.threadId === agent.threadId)) return false;
        if ((await helpersWaitingOnStarter(tx, record.conversationId as ConversationId)).length > 0) return false;
        delete record.waiting;
        return true;
      }, context);
      if (cleared) {
        settled.push({
          threadId: agent.threadId,
          attempt: Math.max(1, agent.given),
          ...(agent.parentThreadId ? { parentThreadId: agent.parentThreadId } : {}),
        });
      }
    }
    return settled;
  };

  const treeAgent = async (harness: Harness, threadId: string, context: Context): Promise<TreeAgent | undefined> =>
    await agentInTree(harness, (await harness.root(context)).id, threadId, context, { here: true });

  const hostedOrTreeAgent = async (
    harness: Harness,
    threadId: string,
    hostedConversationId: number | undefined,
    context: Context,
  ): Promise<TreeAgent | undefined> => {
    if (hostedConversationId === undefined) return await treeAgent(harness, threadId, context);
    const root = await harness.root(context);
    const state = await harness.snapshot(StellaAgentsDoc, root.id, context);
    const record = state?.agents[threadId];
    if (!record || record.away) return await treeAgent(harness, threadId, context);
    const given = Object.values(state.calls).filter((call) => call.threadId === threadId);
    const here: AgentRecord = { ...detached(record), conversationId: hostedConversationId };
    delete here.remote;
    return {
      threadId,
      record: here,
      parentConversationId: root.id,
      given: given.length,
      reports: given.some((call) => call.reporter >= 0),
    };
  };

  const stopAgentByThread = async (
    harness: Harness,
    threadId: string,
    context: Context,
    stopKey: string = `stop:${threadId}:${crypto.randomUUID()}`,
    hostedConversationId?: number,
  ): Promise<AgentSubtreeStop | undefined> => {
    const found = await hostedOrTreeAgent(harness, threadId, hostedConversationId, context);
    if (!found) return undefined;
    return await stopSubtree(harness, found, (await harness.root(context)).id, context, stopKey, "stopped");
  };

  const agentStanding = async (
    harness: Harness,
    threadId: string,
    context: Context,
    hostedConversationId?: number,
  ): Promise<
    | {
        status: StellaAgentRecord["status"];
        stopped?: true;
        finished?: true;
        agentStatus: AgentStatus;
        attempt: number;
        lastText?: string;
        waitingFor?: string;
        error?: string;
      }
    | undefined
  > => {
    const found = await hostedOrTreeAgent(harness, threadId, hostedConversationId, context);
    if (!found) return undefined;
    const attempt = Math.max(1, found.given);
    if (found.record.remote) {
      const run = remoteRunOf(found.record, found.given);
      return run.phase === "settled"
        ? {
            status: run.outcome === "failed" ? "error" : "completed",
            agentStatus: run.outcome,
            attempt,
            ...(run.outcome === "completed" ? { finished: true as const } : {}),
          }
        : { status: "running", agentStatus: "running", attempt };
    }
    const { recent, latest, standing } = await localView(harness, found.record, context);
    const lastText = recent
      .filter((entry) => entry.kind === "pi.assistant")
      .map((entry) => textOf(entry.model?.[0] as AssistantMessage | undefined))
      .find((text) => text.length > 0);
    const shown = deviceAgentStatus(standing);
    const error = shown.agentStatus === "failed" && latest?.stopReason === "error" ? agentFailureText(latest) : undefined;
    const finished = shown.status === "completed" && found.record.finished === true;
    return { ...shown, attempt, ...(finished ? { finished: true as const } : {}), ...(lastText ? { lastText } : {}), ...(error ? { error } : {}) };
  };

  const agentRecords = async (harness: Harness, context: Context): Promise<StellaAgentRecord[]> => {
    const root = await harness.root(context);
    const state = await harness.snapshot(StellaAgentsDoc, root.id, context);
    const records: StellaAgentRecord[] = [];
    const remoteAgents = Object.entries(state?.agents ?? {}).filter(([, agent]) => agent.remote);
    const reports =
      remoteAgents.length === 0
        ? []
        : await keptPerTranscript(harness, root.id, "remote-reports", async () =>
            (await harness.commit(async (tx) => (await tx.scanEntries({ conversationId: root.id, order: "descending" }, 300)).items, context))
              .filter((entry) => entry.kind === "pi.user")
              .map((entry) => ({ entry, text: messageText(entry.model?.[0]) }))
              .filter(({ text }) => /^\[(Agent completed|Task failed|Task canceled)\]/.test(text.trimStart())),
          );
    for (const [threadId, agent] of remoteAgents) {
      const run = remoteRunOf(agent, callsFor(state!, threadId));
      const back = reports.filter(({ text }) => text.includes(`\nthread_id: ${threadId}\n`));
      const at = (back[0]?.entry.model?.[0] as { timestamp?: number } | undefined)?.timestamp;
      const said = back
        .map(({ text }) => agentReportBody(text) ?? "")
        .filter((text) => text && text !== "(no reply)")
        .reverse()
        .slice(-5);
      records.push({
        threadId,
        description: agent.description,
        placement: agent.placement,
        ...(run.phase === "settled"
          ? run.outcome === "completed"
            ? { status: "completed" as const, agentStatus: run.outcome }
            : run.outcome === "failed"
              ? { status: "error" as const, agentStatus: run.outcome }
              : { status: "completed" as const, stopped: true as const, agentStatus: run.outcome }
          : { status: "running" as const, agentStatus: "running" as const }),
        startedAt: agent.startedAt ?? at ?? Date.now(),
        updatedAt: at ?? agent.startedAt ?? Date.now(),
        assistantMessages: said,
      });
    }
    for (const [threadId, agent] of Object.entries(state?.agents ?? {})) {
      if (agent.remote) continue;
      const conversationId = agent.conversationId as ConversationId;
      const [{ live, transcript, standing }, firstAt] = await Promise.all([
        listedView(harness, agent, context),
        firstEntryAt(harness, conversationId, context),
      ]);
      const { latest, prose } = transcript;
      const oldest = firstAt === undefined ? undefined : { timestamp: firstAt };
      const shown = deviceAgentStatus(standing);
      const longCall = standing.state === "running" ? await longCallOf(harness, live, context) : undefined;
      const helperAtWork =
        standing.state === "running" && live?.run === undefined
          ? await helperAtWorkOf(busyReader(harness, context), conversationId).catch(() => undefined)
          : undefined;
      records.push({
        threadId,
        ...(helperAtWork ? { helperAtWork } : {}),
        ...(longCall ? { longCall } : {}),
        description: agent.description,
        placement: agent.placement,
        status: shown.status,
        ...(shown.waitingFor !== undefined
          ? { waitingFor: shown.waitingFor, ...(agent.waiting?.wakers ? { wakers: agent.waiting.wakers } : {}) }
          : {}),
        startedAt: oldest?.timestamp ?? latest?.timestamp ?? Date.now(),
        updatedAt: latest?.timestamp ?? oldest?.timestamp ?? Date.now(),
        assistantMessages: prose,
        ...(latest?.stopReason === "error" && latest.errorMessage ? { error: agentFailureText(latest) } : {}),
        ...(shown.stopped ? { stopped: true as const } : {}),
        agentStatus: shown.agentStatus,
      });
    }
    return records;
  };

  const messageAgent = async (
    harness: Harness,
    args: {
      key: string;
      threadId: string;
      message: string;
      fromOrchestrator?: boolean;
      report?: true;
      reportFrom?: string;
      note?: true;
      wake?: true;
      backstop?: true;
      hostedConversationId?: number;
      model?: string;
    },
    context: Context,
  ): Promise<void> => {
    const root = await harness.root(context);
    const known = (await harness.snapshot(StellaAgentsDoc, root.id, context))?.agents[args.threadId];
    if (known?.remote && args.hostedConversationId === undefined) {
      const remote = remoteHostOf(known);
      if (!remote) throw new Error(`${args.threadId} runs where this conversation cannot reach it now.`);
      await remote.message(
        {
          key: `user:${args.key}`,
          threadId: args.threadId,
          message: args.message,
          ...(args.fromOrchestrator && isFramedAgentMessage(args.message) ? { framed: true } : {}),
          ...(args.model ? { model: args.model } : {}),
        },
        context,
      );
      await expectRemoteReport(harness, root.id, `user:${args.key}`, args.threadId, context);
      return;
    }
    const home = known ? root.id : (await treeAgent(harness, args.threadId, context))?.parentConversationId;
    if (home === undefined) throw new Error(`No agent ${args.threadId} here.`);
    if (args.model) {
      const state = await harness.snapshot(StellaAgentsDoc, home, context);
      const agent = state?.agents[args.threadId];
      if (agent && !state?.calls[`user:${args.key}`]) {
        const own = (args.hostedConversationId ?? agent.conversationId) as ConversationId;
        await switchModel(harness, own, await switchTarget(args.model, (await harness.snapshot(AgentDoc, own, context)) ?? {}, context), context);
      }
    }
    await harness.commit(async (tx) => {
      const state = await tx.doc(StellaAgentsDoc, home);
      const callKey = `user:${args.key}`;
      if (state.calls[callKey]) return undefined;
      const agent = state.agents[args.threadId];
      if (!agent) throw new Error(`No agent ${args.threadId} here.`);
      const reported = args.report
        ? (args.reportFrom ?? /\nthread_id: (\S+)/.exec(args.message)?.[1])
        : undefined;
      if (reported) {
        await noteRemoteReport(tx, (args.hostedConversationId ?? agent.conversationId) as ConversationId, {
          threadId: reported,
          requestId: callKey,
          text: args.message,
        });
      }
      const dropOutdated = reported ? await outdatedFailures(tx, home, reported) : undefined;
      const reporter = await tx.createTask(
        Reporter,
        {
          threadId: args.threadId,
          conversationId: args.hostedConversationId ?? agent.conversationId,
          message: args.message,
          ...(args.fromOrchestrator ? {} : { fromUser: true as const }),
          ...(args.report ? { report: true as const } : {}),
          ...(args.note ? { note: true as const } : {}),
          ...(args.wake ? { wake: true as const } : {}),
          ...(args.backstop ? { backstop: true as const } : {}),
          stops: stopsOf(agent),
        },
        { ownership: { kind: "conversation" }, background: true, conversationId: home },
      );
      state.calls[callKey] = { threadId: args.threadId, reporter };
      dropOutdated?.();
      return undefined;
    }, context);
  };

  const catchUpFromLog = async (agentConversationId: ConversationId, threadId: string, context: Context): Promise<{ cwd?: string }> => {
    const agentLog = host.agentLog;
    if (!agentLog) return {};
    let failure: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt));
      try {
        return await agentLog.importInto(agentConversationId, threadId, context);
      } catch (error) {
        failure = error;
      }
    }
    throw new Error(
      `Its conversation couldn't be read from Stella's cloud (${failure instanceof Error ? failure.message : String(failure)}), so it did not run without its memory. Message it again to retry.`,
    );
  };

  const runPlacedAgent = async (harness: Harness, args: PlacedAgentRun, context: Context): Promise<PlacedAgentResult> => {
    const root = await harness.root(context);
    const runsOn = args.runsOn?.model ? args.runsOn : childRun(await root.agent(context));
    if (args.runsOn?.model) await host.ensureModel?.(args.runsOn.model, context);
    const { threadId } = await harness.commit(
      (tx) =>
        createAgent(tx, {
          parentConversationId: root.id,
          callKey: `${PLACED_CALL_PREFIX}${args.agentKey}`,
          depth: args.lineage?.depth ?? 1,
          ...(args.lineage?.startedBy ? { startedBy: args.lineage.startedBy } : {}),
          description: args.description.trim() || "agent",
          prompt: args.prompt,
          runsOn,
          placement: host.rootPlacement,
          detached: true,
          ...(args.threadId ? { threadId: args.threadId, adoptAs: args.agentKey } : {}),
        }),
      context,
    );
    const record = (await harness.snapshot(StellaAgentsDoc, root.id, context))?.agents[threadId];
    const agent = record ? await harness.conversation(record.conversationId as ConversationId, context) : undefined;
    if (!agent) return { threadId, status: "error", error: "The agent could not start here." };
    if (args.signal?.aborted) return stoppedPlacedRun(threadId, args.signal);
    if (host.agentLog) {
      let imported: { cwd?: string };
      try {
        imported = await catchUpFromLog(agent.id, threadId, context);
      } catch (error) {
        return { threadId, status: "error", error: error instanceof Error ? error.message : String(error) };
      }
      const cwd = imported.cwd;
      const own = await harness.snapshot(AgentDoc, agent.id, context);
      if (cwd && cwd !== own?.cwd && !(await host.directoryProblem?.(cwd).catch(() => "unreadable"))) {
        await harness.commit(async (tx) => {
          await configure(tx, agent.id, { cwd });
          return undefined;
        }, context);
      }
    }
    const chosen = args.runsOn?.model
      ? { model: args.runsOn.model, ...(args.runsOn.thinkingLevel ? { thinkingLevel: args.runsOn.thinkingLevel } : {}) }
      : undefined;
    const switchAsked = asksForSwitch(args.prompt);
    let switchLater = false;
    const kept = args.cloudModel ? await keptModel(harness, { ...args, cloudModel: args.cloudModel }, context) : undefined;
    const cloudModelTaken = async () => {
      if (args.cloudModel) await setCloudModel(harness, agent.id, args.cloudModel, context);
    };
    if (kept) {
      const role = await harness.snapshot(StellaAgentDoc, agent.id, context);
      if (!role?.cloudModel) await cloudModelTaken();
      if (role?.ownModel) noteOwnModel(agent.id, args.threadId, agentMoveModel(kept.model, kept.thinkingLevel), args.cloudModel);
    } else if (chosen) {
      try {
        await switchModel(harness, agent.id, chosen, context, switchAsked);
        switchLater = !switchAsked && !runsOnAlready(await harness.snapshot(AgentDoc, agent.id, context), chosen);
        if (!switchLater) await cloudModelTaken();
      } catch (error) {
        return { threadId, status: "error", error: `It couldn't switch to its new model here: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    const carried = await harness.commit(async (tx) => {
      const current = (await tx.doc(StellaAgentsDoc, root.id)).agents[threadId];
      if (!current) return [];
      await noteReportInput(tx, current.conversationId as ConversationId, args.inputId, args.prompt);
      (await outdatedFailures(tx, root.id, threadId))();
      if (args.scheduled) current.scheduled = true;
      if (args.owesStarter && !owesStarterOf(current)) {
        // Fold in the answers it had already sent here, so the debt it carries in is cleared only by a newer one.
        const sentAt = (await tx.doc(StellaAgentDoc, current.conversationId as ConversationId)).starterAckAt;
        if (sentAt !== undefined) current.starterAck = Math.max(current.starterAck ?? -1, sentAt);
        current.owesStarter = true;
      }
      delete current.away;
      delete current.waiting;
      if (current.carried?.runKey === args.runKey) return [...current.carried.messages];
      delete current.stopped;
      delete current.paused;
      const messages = [...(current.held ?? [])];
      delete current.held;
      current.carried = { runKey: args.runKey, messages };
      return messages;
    }, context);
    const settle = async (): Promise<void> => {
      const notes = await harness.commit((tx) => settleNotes(tx, agent.id), context);
      for (const note of notes) {
        await deliverNote(root.id, note, context, (id) => harness.conversation(id, context)).catch(() => false);
      }
    };
    const takeDone = () =>
      harness.commit(async (tx) => {
        const role = await tx.doc(StellaAgentDoc, agent.id);
        const done = role.done?.text;
        if (role.done) delete role.done;
        return done;
      }, context);
    let nudged = false;
    let backstop = false;
    let tookStarter = false;
    const runStartedAt = Date.now();
    const markFinished = (finished: boolean) =>
      harness.commit(async (tx) => {
        const current = (await tx.doc(StellaAgentsDoc, root.id)).agents[threadId];
        if (current && finished) {
          current.finished = true;
          delete current.waiting;
        } else if (current) delete current.finished;
        return undefined;
      }, context);
    /** Names, by cloud id, the starter inputs its ledger now counts as answered, so the cloud credits exactly those. */
    const withAnswered = async (result: PlacedAgentResult & { status: "ok" }): Promise<PlacedAgentResult> => {
      const record = (await harness.snapshot(StellaAgentsDoc, root.id, context))?.agents[threadId];
      if (result.finalText) {
        const note = await planUsage.note(harness, agent.id, context);
        if (note) result = { ...result, finalText: result.finalText + "\n\n" + note };
      }
      const ids = record ? answeredStarterIds(record) : [];
      return ids.length > 0 ? { ...result, starterAnswered: ids.slice(-200) } : result;
    };
    const reported = (through?: number) =>
      harness.commit(async (tx) => {
        const current = (await tx.doc(StellaAgentsDoc, root.id)).agents[threadId];
        if (current) answerStarterThrough(current, through);
        return undefined;
      }, context);
    const settleDebt = (turn: { starterInputAt?: number; starterAckAt?: number }) =>
      harness.commit(async (tx) => {
        const current = (await tx.doc(StellaAgentsDoc, root.id)).agents[threadId];
        if (!current) return false;
        noteStarterTurn(current, turn);
        return owesStarterOf(current);
      }, context);
    let content = [...carried, args.prompt].join("\n\n");
    let requestId = `placed:${args.runKey}`;
    for (let retry = 1; ; retry += 1) {
      await harness.commit(async (tx) => {
        const role = await tx.doc(StellaAgentDoc, agent.id);
        const current = (await tx.doc(StellaAgentsDoc, root.id)).agents[threadId];
        if (role.waiting) delete role.waiting;
        if (current?.closing) delete current.closing;
        return undefined;
      }, context);
      await switchSettled(agent.id);
      const switchesAtSubmit = await switchesOf(harness, agent.id, context);
      const submission = await agent.submit({ type: "input", content, whenBusy: "steer", requestId }, context);
      const joinedBy = () => args.signal?.aborted === true && args.signal.reason === PLACED_AGENT_JOINED;
      const cutStep = async () => {
        const cause = args.signal?.reason === PLACED_AGENT_STOPPED ? "stopped" : args.signal?.reason === PLACED_AGENT_SWITCHED ? "model-switch" : "unknown";
        await harness.commit(async (tx) => {
          await noteStepCut(tx, agent.id, cause);
          return undefined;
        }, context);
        await agent.abort(context);
      };
      let unreadWhenJoined = false;
      let stopping: Promise<void> | undefined;
      const stop = async () => {
        const withdrawn = await harness.abortSubmission(submission.id, context, agent.id);
        if (joinedBy()) unreadWhenJoined = withdrawn === "aborted";
        else if (withdrawn === "already_placed") await cutStep();
      };
      const JOINED = { status: "joined" as const };
      let join = () => {};
      const joined = new Promise<typeof JOINED>((resolve) => {
        join = () => resolve(JOINED);
      });
      const onAbort = () => {
        stopping = stop().catch(() => undefined);
        if (joinedBy()) void stopping.then(join);
      };
      args.signal?.addEventListener("abort", onAbort, { once: true });
      if (args.signal?.aborted) {
        await stop();
        if (joinedBy()) join();
      }
      let handedOver = false;
      let settled: Awaited<ReturnType<typeof submission.wait>>;
      let first: Awaited<ReturnType<typeof submission.wait>>;
      try {
        const own = await Promise.race([submission.wait(context), joined]);
        if (own.status === "joined") {
          handedOver = true;
          settled = first = { status: "unanswered", type: "input", reason: "aborted" } as typeof settled;
        } else {
          settled = first = own;
        }
        const waited = new Set<string>();
        while (!handedOver && settled.status === "done" && settled.type === "input" && !args.signal?.aborted) {
          const steer = await harness.commit(async (tx) => {
            const current = (await tx.doc(StellaAgentsDoc, root.id)).agents[threadId];
            const next = current?.steers?.find((candidate) => !waited.has(candidate.key));
            if (current && !next) current.closing = true;
            return next ? { key: next.key, message: next.message } : undefined;
          }, context);
          if (!steer) break;
          waited.add(steer.key);
          const late = await agent.submit({ type: "input", content: steer.message, whenBusy: "steer", requestId: `steer:${steer.key}` }, context);
          const stopLate = async () => {
            if (joinedBy()) return;
            if ((await harness.abortSubmission(late.id, context, agent.id)) === "already_placed") await cutStep();
          };
          const onLateAbort = () => void stopLate().catch(() => undefined);
          args.signal?.addEventListener("abort", onLateAbort, { once: true });
          try {
            const end = await Promise.race([late.wait(context), joined]);
            if (end.status === "joined") {
              handedOver = true;
              break;
            }
            if (end.status === "unanswered" && end.reason === OUTDATED_INPUT) continue;
            if (end.status !== "done" || (end.type === "input" && end.answer > settled.answer)) settled = end;
          } finally {
            args.signal?.removeEventListener("abort", onLateAbort);
          }
        }
      } finally {
        args.signal?.removeEventListener("abort", onAbort);
        host.agentLog?.kick(agent.id);
      }
      await harness.commit(async (tx) => {
        // Which of Stella's cloud's inputs this run read, by id and where each landed, before the steers are cleared.
        const current = (await tx.doc(StellaAgentsDoc, root.id)).agents[threadId];
        if (!current) return undefined;
        current.closing = true;
        const read: Array<[string, number]> = [];
        const initial = args.inputId ? (await tx.submissionByRequest(agent.id, requestId))?.entry : undefined;
        if (args.inputId && initial !== undefined) read.push([args.inputId, Number(initial)]);
        for (const steer of current.steers ?? []) {
          const landed = (await tx.submissionByRequest(agent.id, `steer:${steer.key}`))?.entry;
          if (landed !== undefined) read.push([steer.key, Number(landed)]);
        }
        if (read.length === 0) return undefined;
        const known = new Map(current.starterIds ?? []);
        for (const [id, entry] of read) if (!known.has(id)) known.set(id, entry);
        current.starterIds = [...known].slice(-STARTER_IDS_KEPT);
        return undefined;
      }, context);
      if (handedOver) {
        await keepWithdrawn(harness, root.id, threadId, args.runKey, unreadWhenJoined ? { status: "unanswered", reason: "aborted" } : { status: "done" }, [...carried, args.prompt], false, false, context);
        return { threadId, status: "canceled", error: "A newer run of this agent carries on here." };
      }
      const stopped = args.signal?.aborted === true || (settled.status === "unanswered" && settled.reason === "aborted");
      const switchedAway = stopped && args.signal?.aborted !== true && (await switchesOf(harness, agent.id, context)) !== switchesAtSubmit;
      const rewake =
        retry === 1
          ? await keepWithdrawn(harness, root.id, threadId, args.runKey, first, [...carried, args.prompt], stopped && !switchedAway, args.signal?.reason === PLACED_AGENT_STOPPED, context)
          : [];
      if (switchedAway) {
        await settle();
        return { threadId, status: "canceled", error: "It moved on to another model; its newer run carries on." };
      }
      if (stopped) {
        await dropMove(harness, agent.id, context);
        await settle();
        const unsent: string[] = [];
        for (const report of rewake) {
          const from = parseAgentReportId(report.key)?.threadId;
          const sent =
            from && args.threadId && report.message.trim().length <= AGENT_MESSAGE_MAX_CHARS
              ? await host.directory
                  ?.message({ key: `rewake:${report.key}`, to: args.threadId, text: report.message, from: { threadId: from, label: "An agent you started" } }, context)
                  .catch(() => undefined)
              : undefined;
          if (!sent) unsent.push(report.message);
        }
        if (unsent.length > 0) {
          await harness.commit(async (tx) => {
            const current = (await tx.doc(StellaAgentsDoc, root.id)).agents[threadId];
            if (current) current.held = [...(current.held ?? []), ...unsent];
            return undefined;
          }, context);
        }
        return args.signal?.aborted
          ? stoppedPlacedRun(threadId, args.signal)
          : { threadId, status: "canceled", error: AGENT_STOPPED_REASON, stopped: true };
      }
      if (settled.status !== "done" || settled.type !== "input") {
        await settle();
        const done = await takeDone();
        if (done !== undefined) {
          await markFinished(true);
          await reported();
          return await withAnswered({ threadId, status: "ok", finalText: done });
        }
        return { threadId, status: "error", error: settled.status === "unanswered" ? unansweredText(settled) : "The agent did not answer." };
      }
      if (switchLater && chosen && (await switchesOf(harness, agent.id, context)) === switchesAtSubmit) {
        await switchModel(harness, agent.id, chosen, context, false).then(cloudModelTaken).catch((error: unknown) =>
          console.warn("[stella-agents] a task keeps its model: the new one could not be taken up", { threadId, error }),
        );
        switchLater = false;
      }
      const move = await takeMove(harness, agent.id, context, async (tx, moved) => {
        const current = (await tx.doc(StellaAgentsDoc, root.id)).agents[threadId];
        if (current) {
          current.moved = true;
          current.away = true;
          current.placement = moved.deviceId === AGENT_MOVE_CLOUD ? { kind: "cloud" } : { kind: "device", deviceId: moved.deviceId };
        }
      });
      if (move) await settle();
      if (move && "moved" in move) return { threadId, status: "moved", where: move.moved };
      if (move && "failed" in move) {
        content = moveFailedText(move.failed);
        requestId = `placed:${args.runKey}:stayed:${retry}`;
        continue;
      }
      const ownSwitch = await takeSwitch(harness, agent.id, { input: requestId, answer: Number(settled.answer) }, context);
      if (ownSwitch && ownSwitch !== "taken") {
        await settle();
        await harness.commit(async (tx) => {
          await switchTaken(tx, agent.id, requestId);
          return undefined;
        }, context);
        content = ownSwitch.text;
        requestId = `placed:${args.runKey}:switched:${retry}`;
        continue;
      }
      await settle();
      const done = await takeDone();
      if (done !== undefined) {
        await markFinished(true);
        await reported(Number(settled.answer));
        return await withAnswered({ threadId, status: "ok", finalText: done });
      }
      const answer = await harness.commit(async (tx) => tx.entry(AssistantEntry, settled.answer), context);
      const message = answer?.model?.[0] as AssistantMessage | undefined;
      if (message?.stopReason === "error") return { threadId, status: "error", error: agentFailureText(message) };
      const stella = await host.directory?.conversationId(context).catch(() => undefined);
      const turn = await harness.commit((tx) => turnToStarter(tx, agent.id, requestId, settled.answer, stella), context);
      if (turn.tookStarter) {
        tookStarter = true;
        await markFinished(false);
      }
      const owes = await settleDebt(turn);
      const standing = await waitStanding(harness, agent.id, context, { atEnd: true }).catch(() => undefined);
      const wakers = standing?.wakers;
      const waitingOnYou = await harness.commit(
        (tx) => takeWaitingOnYou(tx, agent.id, standing?.elsewhereWaitingOnYou ?? [], turn.messaged),
        context,
      );
      if (
        !tookStarter &&
        wakers !== undefined &&
        wakers.length > 0 &&
        (await harness.snapshot(StellaAgentsDoc, root.id, context))?.agents[threadId]?.finished === true &&
        (await (host.startedWakeSince?.(threadId, runStartedAt) ?? Promise.resolve(false)).catch(() => false))
      ) {
        await markFinished(false);
      }
      const owedHelpers =
        (standing?.elsewhereWaitingOnYou.length ?? 0) > 0 ||
        (await harness.commit((tx) => helpersWaitingOnStarter(tx, agent.id), context)).length > 0;
      const verdict = quietEndVerdict({
        quiet: !turn.sent,
        owesStarter: owes,
        nudged,
        backstop,
        finished: !tookStarter && !owes && (await harness.snapshot(StellaAgentsDoc, root.id, context))?.agents[threadId]?.finished === true,
        wakers,
        owedHelpers,
        scheduled: (await harness.snapshot(StellaAgentsDoc, root.id, context))?.agents[threadId]?.scheduled === true,
      });
      const remind = verdict.kind === "remind";
      if (remind || waitingOnYou.length > 0) {
        if (remind) {
          nudged = true;
          backstop = verdict.backstop;
        }
        content = [waitingOnYou.length > 0 ? helperWaitsOnYouText(waitingOnYou) : "", remind ? IDLE_STOP_NUDGE : ""].filter(Boolean).join("\n\n");
        requestId = remind ? `placed:${args.runKey}:nudge` : `placed:${args.runKey}:waiting-on-you:${retry}`;
        continue;
      }
      if (verdict.kind === "silent-end") {
        await markFinished(true);
        await reported(Number(settled.answer));
        return await withAnswered({ threadId, status: "ok", finalText: silentEndReport(turn.lastWords) });
      }
      if (verdict.kind === "finished") {
        if (verdict.newly) await markFinished(true);
        return await withAnswered({ threadId, status: "ok", finalText: "", finished: true });
      }
      return await withAnswered({ threadId, status: "ok", finalText: "", waitingFor: idleWaitingFor(wakers), ...(wakers?.length ? { wakers: [...wakers] } : {}) });
    }
  };

  const keepWithdrawn = async (
    harness: Harness,
    rootId: ConversationId,
    threadId: string,
    runKey: string,
    settled: { status: string; reason?: string; entry?: EntryId },
    given: string[],
    stopped: boolean,
    byStop: boolean,
    context: Context,
  ): Promise<Array<{ key: string; message: string }>> => {
    const unread = (record: { status: string; reason?: string; entry?: EntryId } | undefined) =>
      record?.status === "unanswered" && record.reason === "aborted" && record.entry === undefined;
    return await harness.commit(async (tx) => {
      const record = (await tx.doc(StellaAgentsDoc, rootId)).agents[threadId];
      if (!record) return [];
      const steers = record.steers ?? [];
      const outcomes = await Promise.all(
        steers.map((steer) => tx.submissionByRequest(record.conversationId as ConversationId, `steer:${steer.key}`)),
      );
      const unreadSteers = steers.filter((_, index) => unread(outcomes[index]));
      const rewake =
        stopped && !byStop && !wasStopped(record) ? unreadSteers.filter((steer) => parseAgentReportId(steer.key) !== null) : [];
      const withdrawn = unreadSteers.filter((steer) => !rewake.includes(steer)).map((steer) => steer.message);
      const pending = steers.filter((_, index) => outcomes[index] === undefined || outcomes[index]?.status === "queued");
      const first = record.carried?.runKey !== runKey || !record.carried.settled;
      if (record.carried?.runKey === runKey) record.carried.settled = true;
      const held = [...(first && unread(settled) ? given : []), ...withdrawn];
      if (pending.length > 0) record.steers = pending;
      else delete record.steers;
      if (held.length > 0) record.held = [...(record.held ?? []), ...held];
      return rewake.map((steer) => ({ key: steer.key, message: steer.message }));
    }, context);
  };

  const steerPlacedAgent = async (
    harness: Harness,
    args: { key: string; agentKey: string; message: string },
    context: Context,
  ): Promise<boolean> => {
    const root = await harness.root(context);
    const state = await harness.snapshot(StellaAgentsDoc, root.id, context);
    const threadId =
      state?.calls[`placed:${args.agentKey}`]?.threadId ??
      Object.entries(state?.agents ?? {}).find(([, known]) => known.placedAs === args.agentKey)?.[0];
    const record = threadId ? state?.agents[threadId] : undefined;
    const agent =
      record && record.conversationId >= 0 && !record.away
        ? await harness.conversation(record.conversationId as ConversationId, context)
        : undefined;
    if (!agent || !threadId) return false;
    const answered = await harness.commit(async (tx) => {
      const current = (await tx.doc(StellaAgentsDoc, root.id)).agents[threadId];
      if (!current || current.steers?.some((steer) => steer.key === args.key)) return false;
      // Sent again after this run already read it: it counts as delivered, or the next run would answer it a second time.
      if (current.closing) return (await tx.submissionByRequest(record!.conversationId as ConversationId, `steer:${args.key}`)) !== undefined || ("closing" as const);
      await noteReportInput(tx, record!.conversationId as ConversationId, args.key, args.message);
      if (await takeStellaReply(tx, record!.conversationId as ConversationId, args.message)) return true;
      const about = parseAgentReportId(args.key)?.threadId;
      if (about) (await outdatedFailures(tx, root.id, about))();
      current.steers = [...(current.steers ?? []), { key: args.key, message: args.message }];
      return false;
    }, context);
    if (answered === "closing") return false;
    if (answered) return true;
    await agent.submit({ type: "input", content: args.message, whenBusy: "steer", requestId: `steer:${args.key}` }, context);
    return true;
  };

  const agentSwitch: AgentSwitch = async (args, api, context) => {
    const self = await roleOf(api, api.conversationId, context);
    if (!self.threadId) throw new Error("Only an agent switches itself this way.");
    const brief = args.prompt?.trim();
    if (!brief) throw new Error("Pass your brief as prompt: what you will do next, as you will read it then.");
    const agent = await api.snapshot(AgentDoc, api.conversationId, context);
    const requested = args.model?.trim() || undefined;
    const destination = args.destination?.trim() ? parseSpawnDestination(args.destination) : undefined;
    const elsewhere = destination !== undefined && destination.kind !== "here" ? destination : undefined;
    const switchHere = async () => {
      if (!requested) return { output: [{ type: "text" as const, text: `You already run on ${describePlacement(host.rootPlacement)}. Carry on here.` }] };
      const caller = { ...(agent?.model ? { model: agent.model } : {}), ...(agent?.thinkingLevel ? { thinkingLevel: agent.thinkingLevel } : {}) };
      const target = await switchTarget(requested, caller, context);
      if (runsOnAlready(agent, target)) return { output: [{ type: "text" as const, text: `You already run on ${target.label}. Carry on.` }] };
      const { label, ...runsOn } = target;
      await api.commit(async (tx) => {
        const role = await tx.doc(StellaAgentDoc, api.conversationId);
        role.switching = { runsOn, label, brief, key: String(api.taskId) };
      }, context);
      return {
        output: [
          {
            type: "text" as const,
            text: `You switch to ${label} as soon as this turn ends: you carry on on it from your brief, with this whole conversation, under the same thread id. End this turn now with one short line saying you are switching; do no more work on this model.`,
          },
        ],
        details: { move: "model", model: label },
      };
    };
    if (!elsewhere || samePlacement(elsewhere, host.rootPlacement)) return await switchHere();
    const moveAgent = execution?.moveAgent;
    const agentTarget = execution?.agentTarget;
    if (!moveAgent || !agentTarget) throw new Error("This chat is stored only on this computer, so you can only run here.");
    const where = elsewhere.kind === "cloud" ? AGENT_MOVE_CLOUD : elsewhere.deviceId;
    if (where !== AGENT_MOVE_CLOUD) await untilOnline(execution?.standing, where, context);
    const target = await agentTarget(
      where,
      { claudeCode: requested ? /^claude-code(?:[/:]|$)/u.test(requested) : onClaudeCode(agent?.model), ...(requested ? { model: requested } : {}) },
      context,
    );
    if ("error" in target) throw new Error(target.error);
    if (target.here) return await switchHere();
    if (await agentsBusy(busyReader(api, context), api.conversationId).catch(() => false)) {
      throw new Error(
        "Agents you started are still at work here, and they stay here. Wait for their reports (or stop them), then move.",
      );
    }
    const left = agent?.cwd ? await execution?.leftBehind?.(agent.cwd).catch(() => undefined) : undefined;
    if (left && args.leave_files !== true) {
      throw new Error(
        `${left} Files in your folder stay on this computer when you move. Commit and push that work first (a WIP branch is fine), then call switch_to again; or pass leave_files: true to move without it.`,
      );
    }
    await api.commit(async (tx) => {
      const role = await tx.doc(StellaAgentDoc, api.conversationId);
      role.moving = { deviceId: target.deviceId, name: target.name, brief, key: String(api.taskId), ...(requested ? { model: requested } : {}) };
    }, context);
    return {
      output: [
        {
          type: "text",
          text: `You move to ${target.name}${requested ? ` and onto ${requested}` : ""} as soon as this turn ends: its own Stella continues you there with this whole conversation and your brief, under the same thread id, and your reports, messages and stops follow you.${
            left ? ` What stays behind on this computer: ${left}` : ""
          } End this turn now with one short line saying you are moving to ${target.name}; do no more work here.`,
        },
      ],
      details: { move: "agent", destination: target.deviceId, ...(requested ? { model: requested } : {}) },
    };
  };

  const movesSettling = new Map<string, Promise<{ moved: string; deviceId: string } | { failed: string } | undefined>>();

  const takeMove = async (
    store: Pick<ToolExecutionApi, "snapshot"> & { commit(change: (tx: Tx) => Promise<undefined>, context: Context): Promise<unknown> },
    agentConversationId: ConversationId,
    context: Context,
    onMoved?: (tx: Tx, moved: { moved: string; deviceId: string }) => Promise<void>,
  ): Promise<{ moved: string; deviceId: string } | { failed: string } | undefined> => {
    const role = await store.snapshot(StellaAgentDoc, agentConversationId, context);
    const move = role?.moving;
    if (!move || !role.threadId || !execution?.moveAgent) return undefined;
    const flight = `${agentConversationId}\0${move.key}`;
    const running = movesSettling.get(flight);
    if (running) {
      const outcome = await running;
      return outcome;
    }
    const settling = settleMoveOnce(store, agentConversationId, role.threadId, move, context, onMoved);
    movesSettling.set(flight, settling);
    try {
      return await settling;
    } finally {
      if (movesSettling.get(flight) === settling) movesSettling.delete(flight);
    }
  };

  const settleMoveOnce = async (
    store: Pick<ToolExecutionApi, "snapshot"> & { commit(change: (tx: Tx) => Promise<undefined>, context: Context): Promise<unknown> },
    agentConversationId: ConversationId,
    threadId: string,
    move: NonNullable<StellaAgentRole["moving"]>,
    context: Context,
    onMoved?: (tx: Tx, moved: { moved: string; deviceId: string }) => Promise<void>,
  ): Promise<{ moved: string; deviceId: string } | { failed: string } | undefined> => {
    const moveAgent = execution!.moveAgent!;
    let possiblySent = true;
    let current = false;
    await store.commit(async (tx) => {
      const pending = (await tx.doc(StellaAgentDoc, agentConversationId)).moving;
      if (pending?.key !== move.key) return undefined;
      current = true;
      possiblySent = pending.sent === true;
      pending.sent = true;
      return undefined;
    }, context);
    if (!current) return undefined;
    const agent = await store.snapshot(AgentDoc, agentConversationId, context);
    const home = (await store.snapshot(StellaAgentDoc, agentConversationId, context))?.parentConversationId;
    const record = home !== undefined ? (await store.snapshot(StellaAgentsDoc, home as ConversationId, context))?.agents[threadId] : undefined;
    const scheduled = record?.scheduled === true;
    const request = {
      threadId,
      agentConversationId,
      deviceId: move.deviceId,
      name: move.name,
      brief: move.brief,
      key: move.key,
      ...(agent?.model ? { model: agent.model } : {}),
      ...(agent?.thinkingLevel ? { thinkingLevel: agent.thinkingLevel } : {}),
      ...(move.model ? { pick: move.model } : {}),
      ...(agent?.cwd ? { cwd: agent.cwd } : {}),
      ...(scheduled ? { scheduled: true as const } : {}),
      ...(record ? { starterDebt: owesStarterOf(record) ? ("owed" as const) : ("settled" as const) } : {}),
      ...(record && answeredStarterIds(record).length > 0 ? { starterAnswered: answeredStarterIds(record).slice(-200) } : {}),
    };
    const movedThere = (where?: string) => ({
      moved: where ?? (move.deviceId === AGENT_MOVE_CLOUD ? "in Stella's cloud" : `on ${move.name}`),
      deviceId: move.deviceId,
    });
    let lastRefusal: string | undefined;
    const askCloud = async (): Promise<{ moved: string; deviceId: string } | { failed: string } | undefined> => {
      if (!execution?.settleMove) return undefined;
      try {
        const settled = await execution.settleMove({ threadId, agentConversationId, key: move.key }, context);
        return settled.outcome === "moved" ? movedThere(settled.where) : { failed: lastRefusal ?? "the move did not happen." };
      } catch (error) {
        if (context.abortSignal?.aborted) throw error;
        console.warn("[stella-agents] settling a move failed", { threadId, error });
        return undefined;
      }
    };
    let outcome: { moved: string; deviceId: string } | { failed: string } | undefined;
    for (let attempt = 0; outcome === undefined; attempt += 1) {
      if (attempt > 0) await abortableDelay(Math.min(MOVE_RETRY_MAX_MS, MOVE_RETRY_BASE_MS * 2 ** Math.min(attempt - 1, 6)), context);
      let done: { where: string } | { error: string } | undefined;
      let failure: unknown;
      try {
        done = await moveAgent(request, context);
      } catch (error) {
        if (context.abortSignal?.aborted) throw error;
        failure = error;
      }
      if (done && "where" in done) {
        outcome = movedThere(done.where);
        continue;
      }
      const answer = done ? "not_sent" : cloudAnswer(failure);
      if (answer === "carried_out") {
        outcome = movedThere();
        continue;
      }
      if (answer !== "unknown") lastRefusal = done && "error" in done ? done.error : failure instanceof Error ? failure.message : String(failure);
      if (!possiblySent && (answer === "not_sent" || answer === "refused")) {
        outcome = { failed: lastRefusal ?? "the move did not happen." };
        continue;
      }
      if (answer === "unknown" || answer === "refused") possiblySent = true;
      outcome = await askCloud();
    }
    const settled = outcome;
    await store.commit(async (tx) => {
      const role = await tx.doc(StellaAgentDoc, agentConversationId);
      if (role.moving?.key !== move.key) return undefined;
      delete role.moving;
      if (onMoved && "moved" in settled) await onMoved(tx, settled);
      return undefined;
    }, context);
    return outcome;
  };

  const cloudAnswer = (error: unknown): "refused" | "carried_out" | "not_sent" | "unknown" => {
    if (typeof error !== "object" || error === null) return "not_sent";
    const { code, reason } = error as { code?: unknown; reason?: unknown };
    if (reason === AGENT_REQUEST_ID_USED) return "carried_out";
    if (typeof code !== "string") return "not_sent";
    if (code === "UNAVAILABLE" || code === "INTERNAL" || reason === "timeout") return "unknown";
    return "refused";
  };

  const dropMove = async (
    store: { commit(change: (tx: Tx) => Promise<undefined>, context: Context): Promise<unknown> },
    agentConversationId: ConversationId,
    context: Context,
  ) =>
    store.commit(async (tx) => {
      const role = await tx.doc(StellaAgentDoc, agentConversationId);
      if (role.moving) delete role.moving;
      return undefined;
    }, context);

  const askedStarter = async (
    store: { commit<T>(change: (tx: Tx) => Promise<T>, context: Context): Promise<T> },
    agentConversationId: ConversationId,
    role: StellaAgentRole,
    context: Context,
  ): Promise<"messaged" | "asked" | false> =>
    store.commit(async (tx) => {
      if (role.awaitingStarter) return "messaged";
      let cursor: Parameters<Tx["scanEntries"]>[2];
      for (let pages = 0; pages < 8; pages += 1) {
        const page = await tx.scanEntries({ conversationId: agentConversationId, order: "descending" }, 50, cursor);
        for (const entry of page.items) {
          const message = entry.model?.[0] as { role?: string; content?: unknown } | undefined;
          if (entry.kind === "pi.user") {
            if (starterMessageSender([messageText(message)])) return false;
            continue;
          }
          if (entry.kind !== "pi.assistant") continue;
          for (const part of [...((message as AssistantMessage | undefined)?.content ?? [])].reverse()) {
            if (part.type !== "toolCall") continue;
            if (part.name === "ask_user" || part.name === "request_secure_input") return "asked";
            if (part.name !== "send_message") continue;
            const args = part.arguments as { thread_id?: unknown; done?: unknown } | undefined;
            const to = args?.thread_id;
            if (typeof to !== "string") continue;
            if (args?.done === true) return false;
            if (to.trim().toLowerCase() === STELLA_MESSAGE_TARGET || to.trim() === role.startedBy?.threadId) return "messaged";
          }
        }
        cursor = page.next;
        if (cursor === undefined) break;
      }
      return false;
    }, context);

  const recentPeers = async (
    store: { commit<T>(change: (tx: Tx) => Promise<T>, context: Context): Promise<T> },
    agentConversationId: ConversationId,
    role: StellaAgentRole,
    context: Context,
  ): Promise<string[]> =>
    store.commit(async (tx) => {
      const newestFirst: unknown[] = [];
      let cursor: Parameters<Tx["scanEntries"]>[2];
      for (let pages = 0; pages < 8; pages += 1) {
        const page = await tx.scanEntries({ conversationId: agentConversationId, order: "descending" }, 50, cursor);
        for (const entry of page.items) {
          if (entry.kind === "pi.user" || entry.kind === "pi.assistant") newestFirst.push(entry.model?.[0]);
        }
        cursor = page.next;
        if (cursor === undefined) break;
      }
      return [...new Set([...(role.peers ?? []), ...transcriptPeers(newestFirst, role.startedBy?.threadId)])];
    }, context);

  type ElsewhereWaitingOnYou = HelperWaitingOnYou & { updatedAt: number };

  const localPeers = async (
    store: Pick<ToolExecutionApi, "snapshot">,
    read: ReturnType<typeof busyReader>,
    agentConversationId: ConversationId,
    peers: readonly string[],
    context: Context,
  ): Promise<Map<string, string>> => {
    const live = new Map<string, string>();
    const { root } = await chainOf({ snapshot: store.snapshot.bind(store), conversationId: agentConversationId }, context);
    if (root === undefined) return live;
    for (const peer of await agentTree(store, root, context)) {
      if (!peers.includes(peer.threadId) || peer.record.remote || peer.record.away || peer.record.conversationId < 0 || wasStopped(peer.record)) continue;
      const id = peer.record.conversationId as ConversationId;
      const carried = (await read.reporters(peer.parentConversationId)).some((reporter) => reporter.input.threadId === peer.threadId);
      const atWork = carried || (await read.running(id)) || (await agentsBusy(read, id, 1));
      if (atWork || (peer.record.waiting && peerCanWake({ live: true, waiting: peer.record.waiting }))) {
        live.set(peer.threadId, teammateWaker(peer.record.description, peer.threadId));
      }
    }
    return live;
  };

  const waitStanding = async (
    store: Pick<ToolExecutionApi, "snapshot"> & { commit<T>(change: (tx: Tx) => Promise<T>, context: Context): Promise<T> },
    agentConversationId: ConversationId,
    context: Context,
    opts: { atEnd?: boolean; turn?: EntryId } = {},
  ): Promise<{ wakers: string[]; elsewhereWaitingOnYou: ElsewhereWaitingOnYou[] } | undefined> => {
    if (!host.wakeSources) return undefined;
    const role = await roleOf(store, agentConversationId, context);
    if (role.agentType === "orchestrator" || !role.threadId) return undefined;
    const found: string[] = [];
    const elsewhereWaitingOnYou: ElsewhereWaitingOnYou[] = [];
    const list = opts.turn !== undefined && host.directory ? listForTurnEnd(agentConversationId, opts.turn) : host.directory?.list.bind(host.directory);
    const read = busyReader(store, context);
    const helpers = await store.snapshot(StellaAgentsDoc, agentConversationId, context);
    const carrying = new Set((await read.reporters(agentConversationId)).map((reporter) => reporter.input.threadId));
    const named = (agent: AgentRecord) => `your helper "${agent.description.replace(/\s+/g, " ").trim().slice(0, 80)}"`;
    const working = Object.entries(helpers?.agents ?? {}).filter(([, agent]) => !wasStopped(agent));
    for (const helper of await helpersElsewhere(helpers, working.filter(([, agent]) => runsElsewhere(agent)), context, list)) {
      if (helper.atWork) found.push(`${named(helper.record)} at work elsewhere`);
      else if (helper.waitingFor) {
        const wait = helperWait({ waitingFor: helper.waitingFor, ...(helper.wakers ? { wakers: helper.wakers } : {}) });
        if (wait.live) found.push(`${named(helper.record)}, itself waiting for ${helper.waitingFor}`);
        if (wait.onStarter) {
          elsewhereWaitingOnYou.push({ threadId: helper.threadId, description: helper.record.description, updatedAt: helper.updatedAt ?? 0 });
        }
      }
    }
    for (const [threadId, agent] of working) {
      const name = named(agent);
      if (runsElsewhere(agent) || agent.conversationId < 0) continue;
      const id = agent.conversationId as ConversationId;
      if (carrying.has(threadId) || (await read.running(id)) || (await agentsBusy(read, id, 1))) found.push(`${name} at work`);
      else if (agent.waiting && helperWait(agent.waiting).live) found.push(`${name}, itself waiting for ${agent.waiting.waitingFor}`);
    }
    const starter = role.parentConversationId as ConversationId | undefined;
    if (starter !== undefined) {
      const queued = await store.commit(
        (tx) => inputComing(tx, starter, { threadId: role.threadId!, conversationId: agentConversationId }, { placed: opts.atEnd === true }),
        context,
      );
      if (queued) found.push(INPUT_ON_ITS_WAY_WAKER);
    }
    if (role.askingStella) found.push("Stella's answer to your question");
    else {
      const asked = await askedStarter(store, agentConversationId, role, context).catch(() => false as const);
      if (asked === "messaged") found.push(STARTER_REPLY_WAKER);
      else if (asked === "asked") found.push(QUESTION_ASKED_WAKER);
    }
    const peers =
      found.length === 0
        ? (await recentPeers(store, agentConversationId, role, context).catch(() => [] as string[])).filter(
            (threadId) => threadId !== role.threadId && threadId !== role.startedBy?.threadId && !(threadId in (helpers?.agents ?? {})),
          )
        : [];
    const peersHere = peers.length > 0 ? await localPeers(store, read, agentConversationId, peers, context) : new Map<string, string>();
    for (const waker of peersHere.values()) found.push(waker);
    if (list && found.length === 0) {
      const helperIds = working.map(([threadId]) => threadId);
      const settledHere = new Set(
        Object.entries(helpers?.agents ?? {})
          .filter(([, agent]) => wasStopped(agent) || (!runsElsewhere(agent) && agent.conversationId >= 0))
          .map(([threadId]) => threadId),
      );
      const teammates = peers.filter((threadId) => !peersHere.has(threadId));
      const ids = [...new Set([...helperIds.filter((threadId) => !settledHere.has(threadId)), ...teammates])].slice(0, DIRECTORY_THREAD_IDS_MAX);
      const lists = await Promise.all([
        ids.length > 0 ? list(context, { threadIds: ids }).catch(() => undefined) : undefined,
        list(context).catch(() => undefined),
      ]);
      const rows = new Map<string, AgentDirectoryAgentRow>();
      for (const listed of lists) for (const row of listed && !listed.unavailable ? listed.agents : []) rows.set(row.threadId, row);
      for (const row of rows.values()) {
        if (row.threadId === role.threadId || settledHere.has(row.threadId)) continue;
        const atWork = isLiveAgentStatus(row.status) && row.status !== "waiting";
        if (row.parentThreadId === role.threadId || helperIds.includes(row.threadId)) {
          if (atWork) found.push(helperWaker(row.description));
          else if (row.status === "waiting" && row.waitingFor) {
            const wait = helperWait({ waitingFor: row.waitingFor, ...(row.wakers ? { wakers: row.wakers } : {}) });
            if (wait.live) found.push(helperWaker(row.description, row.waitingFor));
          }
        } else if (
          teammates.includes(row.threadId) &&
          peerCanWake({ live: isLiveAgentStatus(row.status), waiting: row.status === "waiting" ? { waitingFor: row.waitingFor, wakers: row.wakers } : undefined })
        ) {
          found.push(teammateWaker(row.description, row.threadId));
        }
      }
    }
    found.push(...(await host.wakeSources(role.threadId).catch(() => [UNLISTED_WORK_WAKER])));
    return { wakers: found, elsewhereWaitingOnYou };
  };

  const wakersOf = async (
    store: Pick<ToolExecutionApi, "snapshot"> & { commit<T>(change: (tx: Tx) => Promise<T>, context: Context): Promise<T> },
    agentConversationId: ConversationId,
    context: Context,
    opts: { atEnd?: boolean } = {},
  ): Promise<string[] | undefined> => (await waitStanding(store, agentConversationId, context, opts))?.wakers;

  const takeWaitingOnYou = async (
    tx: Tx,
    agentConversationId: ConversationId,
    elsewhere: readonly ElsewhereWaitingOnYou[],
    messagedThisTurn: readonly string[],
  ): Promise<HelperWaitingOnYou[]> => {
    const messaged = new Set(messagedThisTurn);
    const here = await helpersWaitingOnStarter(tx, agentConversationId, { untold: true });
    await markHelpersTold(tx, agentConversationId, here.map((helper) => helper.threadId));
    const helpers = await tx.doc(StellaAgentsDoc, agentConversationId);
    const away: HelperWaitingOnYou[] = [];
    for (const helper of elsewhere) {
      const record = helpers.agents[helper.threadId];
      if (!record || wasStopped(record) || messaged.has(helper.threadId) || record.toldWaitingAt === helper.updatedAt) continue;
      record.toldWaitingAt = helper.updatedAt;
      away.push({ threadId: helper.threadId, description: helper.description });
    }
    return [...here, ...away];
  };

  const recheckWaiting = async (
    harness: Harness,
    threadId: string,
    context: Context,
    hostedConversationId?: number,
  ): Promise<"told" | "live" | "unknown" | "not_waiting"> => {
    const standing = await agentStanding(harness, threadId, context, hostedConversationId);
    if (standing?.status !== "waiting" || !standing.waitingFor) return "not_waiting";
    const found = await hostedOrTreeAgent(harness, threadId, hostedConversationId, context);
    if (!found || found.record.remote || found.record.conversationId < 0) return "not_waiting";
    const wakers = await wakersOf(harness, found.record.conversationId as ConversationId, context);
    if (wakers === undefined) return "not_waiting";
    if (wakers.some((waker) => !isUnlistedWaker(waker))) return "live";
    if (wakers.length > 0) return "unknown";
    await messageAgent(
      harness,
      {
        key: `wake-check:${threadId}:${Date.now()}`,
        threadId,
        message: IDLE_STOP_NUDGE,
        fromOrchestrator: true,
        wake: true,
        backstop: true,
        ...(hostedConversationId !== undefined ? { hostedConversationId } : {}),
      },
      context,
    );
    return "told";
  };

  const moveFailedText = (error: string) =>
    `[switch_to: your move did not happen: ${error} You still run on ${describePlacement(host.rootPlacement)}, with everything as you left it; carry on with your work here.]`;

  const extension = defineExtension({
    name: STELLA_AGENTS_EXTENSION,
    tasks: [Anchor, Reporter],
    hooks: [commandResultsHook, ...(host.openCards ? [openCardsHook] : []), longCallHook, contextGaugeHook, workerToolsHook],
    wraps: [...stellaFirstWraps({ tellStella, ...(host.cardIsOpen ? { cardIsOpen: host.cardIsOpen } : {}) }), sendsNoted],
    tools: [
      spawnAgent,
      sendMessage,
      stopAgent,
      ...(switchTo ? [switchTo] : []),
    ],
  });
  const waitingExtension = defineExtension({
    name: STELLA_AGENT_WAITING_EXTENSION,
    tools: [],
  });
  return {
    extension,
    waitingExtension,
    bind: (harness: Harness) => {
      boundHarness = harness;
      try {
        planUsage.observe(harness);
      } catch {
        // An unavailable observer must not stop the harness. The reporter can still read committed receipts.
      }
    },
    startAgent,
    agentRecords,
    threadHistory,
    messageAgent,
    stopAgentByThread,
    agentStanding,
    recheckWaiting,
    runPlacedAgent,
    keptModel,
    steerPlacedAgent,
    markCatchUp,
    settleFinishedWaits,
  };
}

export type { EntryId };
