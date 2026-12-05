import { serverNow } from "./server-clock.js";
import { agentStatusOf, isLiveAgentStatus, type AgentStatus } from "./agent-status.js";
import { USAGE_LIMIT_PAUSED_STATUS } from "./claude-usage-limit.js";
import { longToolCallText, toolCallMinutes, type CurrentToolCall } from "./long-tool-call.js";

export const STELLA_MESSAGE_TARGET = "stella";

export const AGENT_MESSAGE_MAX_CHARS = 8_000;

export const AGENT_MESSAGE_STARTER_RELATION = "started you";

export const AGENT_MESSAGE_SCHEDULE_RELATION = "scheduled";

export const AGENT_ROSTER_ACTIVE_LIMIT = 200;
export const AGENT_ROSTER_SLOTS = 16;

const DIRECTORY_SESSION_LIMIT = 10;

export type AgentDirectoryStatus = AgentStatus;

export type AgentDirectoryAgentRow = {
  threadId: string;
  conversationId: string;
  parentThreadId?: string;
  description: string;
  status: AgentDirectoryStatus;
  where: string;
  updatedAt: number;
  offline?: { lastSeenAt?: number };
  awaitingConsent?: true;
  pausedBy?: "usage-limit" | "claude-sign-in";
  waitingFor?: string;
  wakers?: string[];
  longCall?: CurrentToolCall;
};

export type AgentDirectorySessionRow = {
  conversationId: string;
  title: string;
  active: boolean;
  where: string;
  updatedAt: number;
};

export type AgentDirectoryCaller = {
  conversationId: string;
  threadId?: string;
  parentThreadId?: string;
};

export type AgentDirectoryStatusValue = string | undefined | null;

export const normalizeAgentDirectoryStatus = (
  status: AgentDirectoryStatusValue,
): AgentDirectoryStatus => agentStatusOf(status) ?? "canceled";

const formatAge = (timestamp: number, now: number): string => {
  const ageMs = Math.max(0, now - timestamp);
  if (ageMs < 60_000) return "just now";
  if (ageMs < 3_600_000) return `${Math.floor(ageMs / 60_000)}m ago`;
  if (ageMs < 86_400_000) return `${Math.floor(ageMs / 3_600_000)}h ago`;
  return `${Math.floor(ageMs / 86_400_000)}d ago`;
};

const isLive = (status: AgentDirectoryStatus) => isLiveAgentStatus(status);

const newestFirst = (a: AgentDirectoryAgentRow, b: AgentDirectoryAgentRow) =>
  b.updatedAt - a.updatedAt || a.threadId.localeCompare(b.threadId);

export const selectAgentRoster = (rows: readonly AgentDirectoryAgentRow[]) => {
  const unique = [...new Map(rows.map((row) => [row.threadId, row])).values()];
  const active = unique.filter((row) => isLive(row.status)).sort(newestFirst);
  const inactive = unique.filter((row) => !isLive(row.status)).sort(newestFirst);
  const shownActive = active.slice(0, AGENT_ROSTER_ACTIVE_LIMIT);
  const shownInactive = inactive.slice(
    0,
    Math.max(0, AGENT_ROSTER_SLOTS - shownActive.length),
  );
  return {
    active: shownActive,
    inactive: shownInactive,
    hiddenActive: active.length - shownActive.length,
    hiddenInactive: inactive.length - shownInactive.length,
  };
};

const lastSeen = (lastSeenAt: number | undefined, now: number) =>
  lastSeenAt !== undefined ? ` (last seen ${formatAge(lastSeenAt, now)})` : "";

const offlineText = (row: AgentDirectoryAgentRow, now: number): string | undefined =>
  row.offline
    ? isLive(row.status)
      ? `${row.where} is offline${lastSeen(row.offline.lastSeenAt, now)}, so this status may be out of date; it carries on by itself when ${row.where} reconnects. Messages to it are refused until then. A stop works now: stop_agent records it at once and it is held for ${row.where}, which applies it the moment it reconnects, so the agent doesn't carry on there. To redo its work elsewhere, stop it first (or carry it on elsewhere with send_message's destination), so two copies don't run`
      : `${row.where} is offline${lastSeen(row.offline.lastSeenAt, now)}; messages to it are refused until ${row.where} reconnects`
    : undefined;

const awaitingConsentText = (row: AgentDirectoryAgentRow): string | undefined =>
  row.awaitingConsent && !row.offline && row.pausedBy === undefined
    ? `not started yet: ${row.where} is waiting for the user to allow work from other devices on its screen, and the agent starts once they do (it waits up to a week for that)`
    : undefined;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 200);

const wakersText = (wakers: readonly string[] | undefined): string =>
  wakers === undefined
    ? ""
    : wakers.length === 0
      ? " (nothing could wake it when it began waiting)"
      : ` (it wakes on ${wakers.slice(0, 3).map((waker) => oneLine(waker).slice(0, 100)).join("; ")}${wakers.length > 3 ? `; and ${wakers.length - 3} more` : ""})`;

const claudeSignInStatus = (row: AgentDirectoryAgentRow): string =>
  `waiting for a Claude sign-in on ${row.where} (Anthropic refused the Claude login there; it continues by itself once someone signs in there or the login answers again)`;

const statusText = (row: AgentDirectoryAgentRow, now: number): string =>
  row.pausedBy === "usage-limit" && isLiveAgentStatus(row.status)
    ? USAGE_LIMIT_PAUSED_STATUS
    : row.pausedBy === "claude-sign-in" && isLiveAgentStatus(row.status)
      ? claudeSignInStatus(row)
      : row.status === "waiting" && row.waitingFor
        ? `waiting for ${oneLine(row.waitingFor)}${wakersText(row.wakers)}`
        : row.status === "running" && row.longCall
          ? `running, ${longToolCallText(row.longCall, now)}`
          : row.status;

const placeOf = (where: string): string[] => (where === "this computer" ? [] : [where]);


const rosterLine = (
  row: AgentDirectoryAgentRow,
  now: number,
  options?: { starter?: boolean; startedYou?: boolean },
): string =>
  [
    `- ${row.threadId}`,
    row.offline
      ? `${row.status}, computer offline`
      : row.awaitingConsent && row.pausedBy === undefined
        ? "waiting for consent on that computer"
        : statusText(row, now),
    ...placeOf(row.where),
    `last active ${formatAge(row.updatedAt, now)}`,
    ...(options?.startedYou
      ? [AGENT_MESSAGE_STARTER_RELATION]
      : options?.starter !== false && row.parentThreadId
        ? [`started by ${row.parentThreadId}`]
        : []),
  ].join(" · ") + ` — ${oneLine(row.description)}`;

const sessionLine = (row: AgentDirectorySessionRow, now: number): string =>
  [
    `- ${row.conversationId}`,
    row.active ? "running" : "idle",
    ...placeOf(row.where),
    `last active ${formatAge(row.updatedAt, now)}`,
  ].join(" · ") + ` — ${oneLine(row.title) || "Untitled chat"}`;

export const renderAgentRoster = (
  rows: readonly AgentDirectoryAgentRow[],
  now = serverNow(),
): string | undefined => {
  const roster = selectAgentRoster(rows);
  if (roster.active.length === 0 && roster.inactive.length === 0) return undefined;
  const section = (title: string, list: AgentDirectoryAgentRow[], hidden: number) =>
    list.length === 0 && hidden === 0
      ? []
      : [
          `${title}:`,
          ...list.map((row) => rosterLine(row, now)),
          ...(hidden > 0 ? [`- ${hidden} more not shown`] : []),
        ];
  return [
    `Your agents as of ${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC. This list is refreshed when your context is compacted; history.threads() gives a live one, and send_message reaches any thread_id here.`,
    ...section("Active", roster.active, roster.hiddenActive),
    ...section("Recent", roster.inactive, 0),
    ...(roster.hiddenInactive > 0
      ? ["Older agents are in the history."]
      : []),
  ].join("\n");
};

export type ThreadListRow = {
  thread_id: string;
  name: string;
  relation: string;
  status?: AgentDirectoryStatus | "idle";
  waiting_for?: string;
  wakes_on?: string[];
  where?: string;
  computer_offline?: { last_seen?: string };
  awaiting_consent?: true;
  paused?: "usage limit" | "Claude sign-in";
  long_call?: { tool: string; since: string; minutes: number };
  running_tools?: string[];
  held_messages?: number;
  last_active?: string;
  started_by?: string;
  note?: string;
};

export type ThreadListing = { threads: ThreadListRow[]; older?: number; unavailable?: string };

const iso = (ms: number) => new Date(ms).toISOString();

const noteOf = (row: AgentDirectoryAgentRow, now: number): string | undefined =>
  offlineText(row, now) ??
  awaitingConsentText(row) ??
  (row.pausedBy === "usage-limit" && isLive(row.status)
    ? USAGE_LIMIT_PAUSED_STATUS
    : row.pausedBy === "claude-sign-in" && isLive(row.status)
      ? claudeSignInStatus(row)
      : undefined);

export const threadListRow = (
  row: AgentDirectoryAgentRow & { runningTools?: string[]; heldMessages?: number },
  relation: string,
  now = serverNow(),
): ThreadListRow => {
  const note = noteOf(row, now);
  return {
    thread_id: row.threadId,
    name: row.description,
    relation,
    status: row.status,
    ...(row.status === "waiting" && row.waitingFor ? { waiting_for: row.waitingFor } : {}),
    ...(row.status === "waiting" && row.wakers ? { wakes_on: row.wakers } : {}),
    where: row.where,
    ...(row.offline ? { computer_offline: row.offline.lastSeenAt !== undefined ? { last_seen: iso(row.offline.lastSeenAt) } : {} } : {}),
    ...(row.awaitingConsent && !row.offline && row.pausedBy === undefined ? { awaiting_consent: true as const } : {}),
    ...(row.pausedBy && isLive(row.status) ? { paused: row.pausedBy === "usage-limit" ? ("usage limit" as const) : ("Claude sign-in" as const) } : {}),
    ...(row.status === "running" && row.longCall
      ? { long_call: { tool: row.longCall.tool, since: iso(row.longCall.since), minutes: toolCallMinutes(row.longCall, now) } }
      : {}),
    ...(row.runningTools?.length ? { running_tools: row.runningTools } : {}),
    ...(row.heldMessages ? { held_messages: row.heldMessages } : {}),
    last_active: iso(row.updatedAt),
    ...(row.parentThreadId ? { started_by: row.parentThreadId } : {}),
    ...(note ? { note } : {}),
  };
};

const sessionListRow = (row: AgentDirectorySessionRow): ThreadListRow => ({
  thread_id: row.conversationId,
  name: row.title.trim() || "Untitled chat",
  relation: "another session",
  status: row.active ? "running" : "idle",
  where: row.where,
  last_active: iso(row.updatedAt),
});

const DIRECTORY_SESSION_STALE_MS = 7 * 24 * 60 * 60_000;

const LISTING_PINNED_MAX = 100;
const LISTING_ENDED_MIN = 8;

export const buildThreadListing = (input: {
  caller: AgentDirectoryCaller;
  agents: Array<AgentDirectoryAgentRow & { runningTools?: string[]; heldMessages?: number }>;
  sessions: AgentDirectorySessionRow[];
  now?: number;
  unavailable?: string;
}): ThreadListing => {
  const now = input.now ?? serverNow();
  const { caller } = input;
  const isOwn = (row: AgentDirectoryAgentRow) => (caller.threadId ? row.parentThreadId === caller.threadId : !row.parentThreadId);
  const relationOf = (row: AgentDirectoryAgentRow) =>
    isOwn(row) ? "you started it" : row.threadId === caller.parentThreadId ? AGENT_MESSAGE_STARTER_RELATION : "teammate";
  const candidates = [
    ...new Map(
      input.agents
        .filter((row) => row.conversationId === caller.conversationId && row.threadId !== caller.threadId)
        .map((row) => [row.threadId, row]),
    ).values(),
  ];
  const pinned = caller.threadId
    ? candidates
        .filter((row) => isOwn(row) || row.threadId === caller.parentThreadId)
        .sort((a, b) => Number(isLive(b.status)) - Number(isLive(a.status)) || newestFirst(a, b))
    : [];
  const shownPinned = pinned.slice(0, LISTING_PINNED_MAX);
  const pinnedIds = new Set(pinned.map((row) => row.threadId));
  const rest = candidates.filter((row) => !pinnedIds.has(row.threadId));
  const live = rest.filter((row) => isLive(row.status)).sort(newestFirst);
  const ended = rest.filter((row) => !isLive(row.status)).sort(newestFirst);
  const shownLive = live.slice(0, AGENT_ROSTER_ACTIVE_LIMIT);
  const shownEnded = ended.slice(0, Math.max(LISTING_ENDED_MIN, AGENT_ROSTER_SLOTS - shownPinned.length - shownLive.length));
  const roster = {
    hiddenActive: live.length - shownLive.length,
    hiddenInactive: ended.length - shownEnded.length + pinned.length - shownPinned.length,
  };
  const agents = [...shownPinned, ...shownLive, ...shownEnded].map((row) => threadListRow(row, relationOf(row), now));
  const sessions = input.sessions
    .filter((row) => row.conversationId !== caller.conversationId && (row.active || now - row.updatedAt < DIRECTORY_SESSION_STALE_MS))
    .sort((a, b) => Number(b.active) - Number(a.active) || b.updatedAt - a.updatedAt)
    .slice(0, DIRECTORY_SESSION_LIMIT)
    .map(sessionListRow);
  const chat = input.sessions.find((row) => row.conversationId === caller.conversationId);
  const stella: ThreadListRow[] = caller.threadId
    ? [
        {
          ...(chat ? sessionListRow(chat) : {}),
          thread_id: caller.conversationId,
          name: "Stella",
          relation: caller.parentThreadId ? "Stella" : AGENT_MESSAGE_STARTER_RELATION,
        },
      ]
    : [];
  const older = roster.hiddenActive + roster.hiddenInactive;
  return {
    threads: [...stella, ...agents, ...sessions],
    ...(older > 0 ? { older } : {}),
    ...(input.unavailable ? { unavailable: input.unavailable } : {}),
  };
};
export type AgentMessageSender = {
  threadId: string;
  label: string;
};

const escapeAttribute = (value: string) =>
  value.replace(/[\r\n]+/g, " ").replace(/"/g, "'").trim().slice(0, 200);

export const formatAgentMessage = (
  from: AgentMessageSender,
  text: string,
  options?: { starter?: boolean; relation?: string },
): string => {
  const relation = options?.relation ?? (options?.starter ? AGENT_MESSAGE_STARTER_RELATION : undefined);
  return `<agent-message from="${escapeAttribute(from.label)}" thread_id="${escapeAttribute(from.threadId)}"${
    relation ? ` relation="${escapeAttribute(relation)}"` : ""
  }>\n${text.trim()}\n</agent-message>`;
};

const FRAMED_AGENT_MESSAGE_RE =
  /^<agent-message from="[^"\n]*" thread_id="[^"\n]*"(?: relation="[^"\n]*")?>\n[\s\S]*\n<\/agent-message>$/u;

export const isFramedAgentMessage = (text: string): boolean => FRAMED_AGENT_MESSAGE_RE.test(text.trim());
