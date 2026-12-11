import type { TaskLifecycleStatus } from "./agent-runtime";
import { agentTaskStatus } from "./agent-ledger";
import { isAgentAttemptOutcome } from "./agent-status";
import { wakePromptOf } from "./agent-wake-prompt";
import { appendedFrom } from "./journal-append";

export type AgentTitleRecord = {
  kind: string;
  role?: string;
  payload?: Record<string, unknown>;
  clientMsgId?: string;
  card?: unknown;
};

export type JournalAgent = {
  title?: string;
  status?: TaskLifecycleStatus;
  followUpTitles?: string[];
};

export const followUpLabel = (message: string): string => {
  const firstLine = message
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^task\s*:\s*/i, "");
  if (!firstLine) return "Follow-up";
  return firstLine.length > 80 ? `${firstLine.slice(0, 77).trimEnd()}...` : firstLine;
};

export const isFollowUpTitle = (agent: JournalAgent | undefined, title: string | undefined): boolean =>
  Boolean(title && agent?.followUpTitles?.includes(title.trim()));

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const payloadText = (payload: Record<string, unknown>): string => {
  const content = payload.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      const entry = asRecord(block);
      return entry?.type === "text" && typeof entry.text === "string" ? entry.text : "";
    })
    .join("\n");
};

const resultJsons = new WeakMap<AgentTitleRecord, Record<string, unknown> | null>();

const resultJson = (
  record: AgentTitleRecord,
  payload: Record<string, unknown>,
): Record<string, unknown> | null => {
  let json = resultJsons.get(record);
  if (json === undefined) {
    json = parseJson(payloadText(payload));
    resultJsons.set(record, json);
  }
  return json;
};

const parseJson = (text: string): Record<string, unknown> | null => {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
};

const AGENT_NOTE_RE = /^<agent-message from="([^"\n]*)" thread_id="([^"\n]*)"(?: relation="[^"\n]*")?>/;

const CARD_STATUS: Record<string, TaskLifecycleStatus> = {
  "agent-started": "running",
  "agent-progress": "running",
  "agent-completed": "completed",
  "agent-failed": "error",
  "agent-canceled": "canceled",
};

const cardStatus = (type: string, payload: Record<string, unknown> | null): TaskLifecycleStatus | undefined =>
  (type === "agent-failed" || type === "agent-canceled") && isAgentAttemptOutcome(payload?.status)
    ? agentTaskStatus(payload.status)
    : CARD_STATUS[type];

const LIVE_DELIVERIES = new Set(["steered", "resumed", "delivered_agent_still_working"]);

const wakeAgents = new WeakMap<
  AgentTitleRecord,
  { threadId: string; title?: string; status: TaskLifecycleStatus } | null
>();

const wakeAgent = (
  record: AgentTitleRecord,
): { threadId: string; title?: string; status: TaskLifecycleStatus } | null => {
  let agent = wakeAgents.get(record);
  if (agent === undefined) {
    agent = readWakeAgent(record);
    wakeAgents.set(record, agent);
  }
  return agent;
};

const readWakeAgent = (
  record: AgentTitleRecord,
): { threadId: string; title?: string; status: TaskLifecycleStatus } | null => {
  const wake = wakePromptOf(record.payload, record.clientMsgId);
  if (!wake) return null;
  return {
    threadId: wake.threadId,
    ...(wake.description ? { title: wake.description } : {}),
    status: agentTaskStatus(wake.outcome),
  };
};

export const agentNoteSender = (
  text: string,
): { threadId: string; title: string } | null => {
  const match = AGENT_NOTE_RE.exec(text.trimStart());
  const title = nonEmpty(match?.[1]);
  const threadId = nonEmpty(match?.[2]);
  if (!title || !threadId || title === "Stella") return null;
  return { threadId, title };
};

const agentRecordFlags = new WeakMap<AgentTitleRecord, boolean>();

export const journalRecordTouchesAgents = (record: AgentTitleRecord): boolean =>
  touchesAgents(record);

const touchesAgents = (record: AgentTitleRecord): boolean => {
  if (record.kind !== "message" || !record.payload) return record.kind === "card";
  const cached = agentRecordFlags.get(record);
  if (cached !== undefined) return cached;
  const payload = record.payload;
  let touches = false;
  if (record.role === "assistant") {
    touches =
      Array.isArray(payload.content) &&
      payload.content.some((block) => {
        const entry = asRecord(block);
        return (
          entry?.type === "toolCall" &&
          (entry.name === "spawn_agent" || entry.name === "send_message")
        );
      });
  } else if (record.role === "toolResult") {
    touches =
      payload.toolName === "spawn_agent" ||
      payload.toolName === "send_message" ||
      nonEmpty(asRecord(payload.details)?.thread_id) !== undefined;
  } else if (record.role === "user") {
    touches =
      wakeAgent(record) !== null || agentNoteSender(payloadText(payload)) !== null;
  }
  agentRecordFlags.set(record, touches);
  return touches;
};

const lifecycleCard = (
  card: unknown,
): { threadId: string; title?: string; status?: TaskLifecycleStatus } | null => {
  const value = asRecord(card);
  if (value?.type !== "agent-lifecycle") return null;
  const event = asRecord(value.event);
  const payload = asRecord(event?.payload);
  const threadId = nonEmpty(payload?.agentId);
  if (!threadId || typeof event?.type !== "string") return null;
  const title = event.type === "agent-started" ? nonEmpty(payload?.description) : undefined;
  const status = cardStatus(event.type, payload);
  return { threadId, ...(title ? { title } : {}), ...(status ? { status } : {}) };
};

const resultThreadId = (
  payload: Record<string, unknown>,
  json: Record<string, unknown> | null,
  callThreadId: string | undefined,
): string | undefined =>
  nonEmpty(asRecord(payload.details)?.thread_id) ??
  (payload.toolName === "spawn_agent" || payload.toolName === "send_message"
    ? (nonEmpty(json?.thread_id) ?? callThreadId)
    : undefined);

const resultStatus = (
  payload: Record<string, unknown>,
  json: Record<string, unknown> | null,
): TaskLifecycleStatus | undefined => {
  if (payload.isError === true) return undefined;
  if (payload.toolName === "spawn_agent") return "running";
  if (payload.toolName !== "send_message") return undefined;
  const details = asRecord(payload.details);
  const delivery = nonEmpty(details?.delivered) ?? nonEmpty(json?.delivered) ?? nonEmpty(json?.status);
  return !delivery || LIVE_DELIVERIES.has(delivery) || delivery === "delivered" ? "running" : undefined;
};

type AgentFact =
  | { kind: "named"; threadId: string; title?: string; status?: TaskLifecycleStatus }
  | { kind: "spawn-call"; callId: string; description: string }
  | { kind: "message-call"; callId: string; target: string; followUp?: string }
  | {
      kind: "result";
      threadId?: string;
      targetCallId?: string;
      description?: string;
      spawnCallId?: string;
      status?: TaskLifecycleStatus;
    }
  | { kind: "wake"; threadId: string; title?: string; status: TaskLifecycleStatus }
  | { kind: "note"; threadId: string; title: string };

const NO_FACTS: readonly AgentFact[] = [];
const recordFacts = new WeakMap<AgentTitleRecord, readonly AgentFact[]>();

const agentFacts = (record: AgentTitleRecord): readonly AgentFact[] => {
  if (!touchesAgents(record)) return NO_FACTS;
  let facts = recordFacts.get(record);
  if (!facts) {
    facts = readAgentFacts(record);
    recordFacts.set(record, facts);
  }
  return facts;
};

const readAgentFacts = (record: AgentTitleRecord): readonly AgentFact[] => {
  if (record.kind === "card") {
    const card = lifecycleCard(record.card);
    return card ? [{ kind: "named", ...card }] : NO_FACTS;
  }
  if (record.kind !== "message" || !record.payload) return NO_FACTS;
  const payload = record.payload;
  const facts: AgentFact[] = [];
  if (record.role === "assistant") {
    if (!Array.isArray(payload.content)) return NO_FACTS;
    for (const block of payload.content) {
      const entry = asRecord(block);
      if (entry?.type !== "toolCall") continue;
      const callId = nonEmpty(entry.id);
      if (!callId) continue;
      const args = asRecord(entry.arguments);
      if (entry.name === "spawn_agent") {
        const description = nonEmpty(args?.description);
        if (description) facts.push({ kind: "spawn-call", callId, description });
      } else if (entry.name === "send_message") {
        const target = nonEmpty(args?.thread_id);
        if (!target) continue;
        const message = nonEmpty(args?.message);
        facts.push({ kind: "message-call", callId, target, ...(message ? { followUp: followUpLabel(message) } : {}) });
      }
    }
    return facts;
  }
  if (record.role === "toolResult") {
    const json = resultJson(record, payload);
    const callId = nonEmpty(payload.toolCallId);
    const spawn = payload.toolName === "spawn_agent";
    const send = payload.toolName === "send_message";
    const threadId = resultThreadId(payload, json, undefined);
    const description = nonEmpty(asRecord(payload.details)?.description);
    const status = resultStatus(payload, json);
    return [
      {
        kind: "result",
        ...(threadId ? { threadId } : {}),
        ...(send && callId ? { targetCallId: callId } : {}),
        ...(description ? { description } : {}),
        ...(spawn && callId ? { spawnCallId: callId } : {}),
        ...(status ? { status } : {}),
      },
    ];
  }
  if (record.role === "user") {
    const wake = wakeAgent(record);
    if (wake) facts.push({ kind: "wake", ...wake });
    const note = agentNoteSender(payloadText(payload));
    if (note) facts.push({ kind: "note", ...note });
  }
  return facts;
};

type JournalAgentsFold = {
  agents: Map<string, JournalAgent>;
  hinted: Map<string, string>;
  spawnDescriptions: Map<string, string>;
  messageTargets: Map<string, string>;
  followUps: Map<string, Set<string>>;
};

const emptyAgentsFold = (): JournalAgentsFold => ({
  agents: new Map(),
  hinted: new Map(),
  spawnDescriptions: new Map(),
  messageTargets: new Map(),
  followUps: new Map(),
});

const agentIn = (agents: Map<string, JournalAgent>, threadId: string): JournalAgent => {
  let agent = agents.get(threadId);
  if (!agent) {
    agent = {};
    agents.set(threadId, agent);
  }
  return agent;
};

const foldAgentRecord = (fold: JournalAgentsFold, record: AgentTitleRecord): void => {
  const { agents, hinted, spawnDescriptions, messageTargets, followUps } = fold;
  const name = (threadId: string, title: string | undefined) => {
    if (title) agentIn(agents, threadId).title = title;
  };
  const hint = (threadId: string, title: string | undefined) => {
    if (title && !hinted.has(threadId)) hinted.set(threadId, title);
  };
  const settle = (threadId: string, status: TaskLifecycleStatus | undefined) => {
    if (status) agentIn(agents, threadId).status = status;
  };
  for (const fact of agentFacts(record)) {
    switch (fact.kind) {
      case "named":
        name(fact.threadId, fact.title);
        settle(fact.threadId, fact.status);
        break;
      case "spawn-call":
        spawnDescriptions.set(fact.callId, fact.description);
        break;
      case "message-call": {
        messageTargets.set(fact.callId, fact.target);
        if (fact.followUp === undefined) break;
        const labels = followUps.get(fact.target) ?? new Set<string>();
        labels.add(fact.followUp);
        followUps.set(fact.target, labels);
        break;
      }
      case "result": {
        const threadId =
          fact.threadId ?? (fact.targetCallId ? messageTargets.get(fact.targetCallId) : undefined);
        if (!threadId) break;
        name(
          threadId,
          fact.description ?? (fact.spawnCallId ? spawnDescriptions.get(fact.spawnCallId) : undefined),
        );
        settle(threadId, fact.status);
        break;
      }
      case "wake":
        if (!followUps.get(fact.threadId)?.has(fact.title ?? "")) hint(fact.threadId, fact.title);
        settle(fact.threadId, fact.status);
        break;
      case "note":
        hint(fact.threadId, fact.title);
        settle(fact.threadId, "running");
        break;
    }
  }
};

/** The agents a fold has met, with follow-up labels and hinted titles applied; the fold is left as it is. */
const foldedAgents = ({ agents: folded, hinted, followUps }: JournalAgentsFold): Map<string, JournalAgent> => {
  const agents = new Map<string, JournalAgent>();
  for (const [threadId, agent] of folded) agents.set(threadId, { ...agent });
  for (const [threadId, labels] of followUps) {
    const agent = agentIn(agents, threadId);
    agent.followUpTitles = [...labels];
    if (agent.title && labels.has(agent.title)) delete agent.title;
  }
  for (const [threadId, title] of hinted) {
    const agent = agentIn(agents, threadId);
    if (!agent.title && !followUps.get(threadId)?.has(title)) agent.title = title;
  }
  return agents;
};

export const journalAgents = (
  records: readonly AgentTitleRecord[],
): Map<string, JournalAgent> => {
  const fold = emptyAgentsFold();
  for (const record of records) foldAgentRecord(fold, record);
  return foldedAgents(fold);
};

/**
 * `journalAgents` for a window that mostly grows at its end: each call folds only the records added
 * since the last one, and starts over when anything before them changed.
 */
export const createJournalAgentsFold = (): ((records: readonly AgentTitleRecord[]) => Map<string, JournalAgent>) => {
  let fold = emptyAgentsFold();
  let seen: readonly AgentTitleRecord[] = [];
  let agents: Map<string, JournalAgent> | null = null;
  return (records) => {
    let from = appendedFrom(records, seen);
    if (from === null) {
      fold = emptyAgentsFold();
      from = 0;
      agents = null;
    }
    for (let index = from; index < records.length; index += 1) foldAgentRecord(fold, records[index]!);
    if (!agents || records.length !== from) agents = foldedAgents(fold);
    seen = records;
    return agents;
  };
};

export const journalAgentTitles = (
  records: readonly AgentTitleRecord[],
): Map<string, string> => {
  const titles = new Map<string, string>();
  for (const [threadId, agent] of journalAgents(records)) {
    if (agent.title) titles.set(threadId, agent.title);
  }
  return titles;
};
