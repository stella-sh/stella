import type { AgentPause } from "./agent-pause.js";
import { isUnlistedWaker, teammateWakerThreadId } from "./agent-waiting.js";
import { IDLE_WAITING_FOR, INPUT_ON_ITS_WAY_WAKER, QUESTION_ASKED_WAKER, STARTER_REPLY_WAKER } from "./agent-messaging.js";
import { isEventIdle } from "./schedule-triggers.js";

/** What a task's person has to do before it can go on. */
export type TaskNeed =
  | { kind: "answer"; question?: string }
  | { kind: "details"; purpose?: string }
  | { kind: "browser-sign-in"; origin: string; interactionId: string }
  | { kind: "sign-in" };

/** What a task that has nothing running is waiting for. */
export type TaskSleep =
  | { kind: "time"; times: readonly { atMs: number; schedule: string }[] }
  | { kind: "event"; name: string }
  | { kind: "task"; names: readonly string[] }
  | { kind: "helper" }
  | { kind: "stella" }
  | { kind: "paused"; pause: Exclude<AgentPause, { reason: "sign-in" }> }
  | { kind: "message" }
  | { kind: "other"; text: string };

export type TaskWorking =
  | { via: "self" }
  /** `ids` are the helpers at work whose rows are known; `names` also has those known only by name. */
  | { via: "helpers"; ids: readonly string[]; names: readonly string[] }
  | { via: "command" };

/** One of three things is true of an unfinished task, in the order they matter to its person. */
export type TaskCondition =
  | { group: "needs-you"; need: TaskNeed }
  | { group: "working"; working: TaskWorking }
  | { group: "sleeping"; sleep: TaskSleep };

export type TaskGroup = TaskCondition["group"];

export const TASK_GROUPS: readonly TaskGroup[] = ["needs-you", "working", "sleeping"];

export type HelperAtWork = { threadId: string; description: string };

export type ConditionAgent = {
  id: string;
  description?: string;
  status: string;
  waitingFor?: string;
  /** What will wake it, as recorded when it stopped (agent-waiting's waker lines). */
  wakers?: readonly string[];
  waitingForHelpers?: boolean;
  paused?: AgentPause;
  need?: TaskNeed;
  /** It has ended its own turn and this helper is doing the work. */
  helperAtWork?: HelperAtWork;
};

export type TaskWait =
  | { kind: "command" }
  | { kind: "incoming" }
  | { kind: "monitor"; name: string }
  | { kind: "schedule"; name: string; nextRunAtMs: number }
  | { kind: "helper"; name: string; waitingFor?: string }
  | { kind: "task"; name: string }
  | { kind: "stella" }
  | { kind: "other"; text: string };

const COMMAND_RE = /^your background command [`"]/u;
const MONITOR_RE = /^your monitor "(.*)"$/su;
const SCHEDULE_RE = /^the schedule "(.*)" \(next ([^)]+)\)$/su;
const HELPER_RE = /^your helper "(.*?)"(?: at work(?: elsewhere)?|, itself waiting for (.*))$/su;
const TEAMMATE_NAME_RE = /^a (?:reply|message) from "(.*)" \(thread_id: /su;
const STELLA_WAITS = new Set([STARTER_REPLY_WAKER, QUESTION_ASKED_WAKER, "Stella's answer to your question"]);

export const taskWaitOf = (waker: string): TaskWait | undefined => {
  const text = waker.trim();
  if (!text || text === IDLE_WAITING_FOR || isUnlistedWaker(text)) return undefined;
  if (COMMAND_RE.test(text)) return { kind: "command" };
  if (text === INPUT_ON_ITS_WAY_WAKER) return { kind: "incoming" };
  if (STELLA_WAITS.has(text)) return { kind: "stella" };
  const monitor = MONITOR_RE.exec(text);
  if (monitor) return { kind: "monitor", name: monitor[1]! };
  const schedule = SCHEDULE_RE.exec(text);
  if (schedule) return { kind: "schedule", name: schedule[1]!, nextRunAtMs: Date.parse(schedule[2]!) };
  const helper = HELPER_RE.exec(text);
  if (helper) return { kind: "helper", name: helper[1]!, ...(helper[2] ? { waitingFor: helper[2] } : {}) };
  if (teammateWakerThreadId(text)) {
    const name = TEAMMATE_NAME_RE.exec(text)?.[1];
    if (name) return { kind: "task", name };
  }
  return { kind: "other", text };
};

/** An older record keeps only the joined line, possibly cut short: its last piece may not be readable. */
const joinedWaits = (line: string): TaskWait[] => {
  const cut = line.trim().endsWith("…");
  const pieces = line.split(/; (?=your |the schedule "|a (?:reply|message) |an answer |Stella's answer )/u);
  return pieces.flatMap((piece, index) => {
    const wait = taskWaitOf(piece);
    if (!wait || (cut && index === pieces.length - 1 && wait.kind === "other" && pieces.length > 1)) return [];
    if (wait.kind !== "other" || !cut) return [wait];
    const task = /^a (?:reply|message) from "([^"]+)"/u.exec(piece)?.[1];
    return task ? [{ kind: "task" as const, name: task }] : [wait];
  });
};

const waitsOf = (agent: Pick<ConditionAgent, "waitingFor" | "wakers">): TaskWait[] =>
  agent.wakers?.length
    ? agent.wakers.flatMap((waker) => taskWaitOf(waker) ?? [])
    : agent.waitingFor
      ? joinedWaits(agent.waitingFor)
      : [];

const isWaiting = (agent: ConditionAgent): boolean => Boolean(agent.waitingFor) || agent.waitingForHelpers === true;

const sameHelper = (name: string, agent: ConditionAgent): boolean =>
  (agent.description ?? "").replace(/\s+/gu, " ").trim().slice(0, 80) === name.trim();

/** A recorded wait on a helper says what was true when the task stopped; the helper's own row, when there is one, says what is true now. */
const unseenHelpers = (waits: readonly TaskWait[], helpers: readonly ConditionAgent[]) =>
  waits.flatMap((wait) => (wait.kind === "helper" && !helpers.some((helper) => sameHelper(wait.name, helper)) ? [wait] : []));

const waitRuns = (wait: TaskWait): boolean =>
  wait.kind === "command" ||
  wait.kind === "incoming" ||
  (wait.kind === "helper" && (wait.waitingFor === undefined || joinedWaits(wait.waitingFor).some(waitRuns)));

/** What the agent itself has going on, whatever its helpers do. */
const ownWork = (agent: ConditionAgent): TaskWorking | undefined => {
  if (agent.status !== "running" || agent.paused || agent.need) return undefined;
  if (!isWaiting(agent)) return agent.helperAtWork ? undefined : { via: "self" };
  return waitsOf(agent).some((wait) => wait.kind === "command" || wait.kind === "incoming") ? { via: "command" } : undefined;
};

const leads = (agent: ConditionAgent): HelperAtWork | undefined =>
  agent.status === "running" && !agent.paused && !agent.need && !isWaiting(agent) ? agent.helperAtWork : undefined;

export const isAgentWorking = (agent: ConditionAgent): boolean => ownWork(agent) !== undefined || leads(agent) !== undefined;

const sleepOf = (agent: ConditionAgent, helpers: readonly ConditionAgent[], others: readonly ConditionAgent[]): TaskSleep => {
  if (agent.paused && agent.paused.reason !== "sign-in") return { kind: "paused", pause: agent.paused };
  const own = waitsOf(agent);
  const asleep = helpers.filter((helper) => helper.status === "running");
  const theirs = [...asleep.flatMap(waitsOf), ...unseenHelpers(own, helpers).flatMap((wait) => (wait.waitingFor ? joinedWaits(wait.waitingFor) : []))];
  const waits = [...own, ...theirs];
  // Helpers of one lead waiting on each other, or on it, are its own business, not what it waits for.
  const names = [...new Set(waits.flatMap((wait) => (wait.kind === "task" ? [wait.name] : [])))].filter((name) => ![agent, ...helpers].some((one) => sameHelper(name, one)));
  const times = waits
    .flatMap((wait) => (wait.kind === "schedule" && !isEventIdle(wait.nextRunAtMs) && Number.isFinite(wait.nextRunAtMs) ? [{ atMs: wait.nextRunAtMs, schedule: wait.name }] : []))
    .sort((a, b) => a.atMs - b.atMs);
  // Of two tasks waiting on each other, the one with a check of its own coming up is the one that will move.
  const waitsBack = (name: string) =>
    others.some((other) => sameHelper(name, other) && waitsOf(other).some((wait) => wait.kind === "task" && sameHelper(wait.name, agent)));
  const ahead = times.length > 0 ? names.filter((name) => !waitsBack(name)) : names;
  if (ahead.length > 0) return { kind: "task", names: ahead };
  if (times.length > 0) return { kind: "time", times };
  const event = waits.find((wait) => wait.kind === "monitor" || (wait.kind === "schedule" && isEventIdle(wait.nextRunAtMs)));
  if (event && "name" in event) return { kind: "event", name: event.name };
  const held = asleep.find((helper) => helper.paused && helper.paused.reason !== "sign-in")?.paused;
  if (held && held.reason !== "sign-in") return { kind: "paused", pause: held };
  if (own.some((wait) => wait.kind === "helper") || agent.waitingForHelpers) return { kind: "helper" };
  if (own.some((wait) => wait.kind === "stella")) return { kind: "stella" };
  const other = own.find((wait) => wait.kind === "other");
  return other && other.kind === "other" ? { kind: "other", text: other.text } : { kind: "message" };
};

/**
 * What is true of an unfinished task right now, taking its helpers with it: a lead works while any of them does.
 * `others` are the tasks it may be waiting on.
 */
export const taskConditionOf = (agent: ConditionAgent, helpers: readonly ConditionAgent[] = [], others: readonly ConditionAgent[] = []): TaskCondition => {
  const live = helpers.filter((helper) => helper.status === "running");
  for (const one of [agent, ...live]) {
    if (one.need) return { group: "needs-you", need: one.need };
    if (one.paused?.reason === "sign-in") return { group: "needs-you", need: { kind: "sign-in" } };
  }
  const own = ownWork(agent);
  if (own?.via === "self") return { group: "working", working: own };
  const lead = leads(agent);
  const seen = live.filter(isAgentWorking);
  const atWork = seen.length > 0 || !lead ? seen : [{ id: lead.threadId, description: lead.description }];
  const unseen = agent.paused ? [] : unseenHelpers(waitsOf(agent), helpers).filter(waitRuns);
  if (atWork.length > 0 || unseen.length > 0 || (agent.waitingForHelpers && live.length === 0 && !agent.paused)) {
    return {
      group: "working",
      working: {
        via: "helpers",
        ids: atWork.map((helper) => helper.id),
        names: [...atWork.flatMap((helper) => helper.description?.trim() || []), ...unseen.map((wait) => wait.name)],
      },
    };
  }
  if (own) return { group: "working", working: own };
  return { group: "sleeping", sleep: sleepOf(agent, helpers, others) };
};

/** A task's name without its subtitle, for naming it inside another task's line. */
export const shortTaskName = (name: string, max = 40): string => {
  const line = name.replace(/\s+/gu, " ").trim();
  const head = /^(.{6,}?)(?:: | · | — )/u.exec(line)?.[1] ?? line;
  return head.length > max ? `${head.slice(0, max - 1).trimEnd()}…` : head;
};
