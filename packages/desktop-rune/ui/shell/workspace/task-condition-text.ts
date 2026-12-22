import type { AgentPause } from "@stella/contracts/agent-pause";
import { currentStepText, type ActivitySnapshot, type TaskTrace } from "@stella/contracts/backend/activity";
import { shortTaskName, type TaskCondition, type TaskNeed, type TaskSleep } from "@stella/contracts/task-condition";
import { getTaskAgentUpdates, type TaskItem } from "@/features/chat/lib/event-transforms";
import { currentTaskLine } from "./task-line-text";

type I18n = {
  t: (key: string, params?: Record<string, string | number>) => string;
  tPlural: (key: string, count: number, params?: Record<string, string | number>) => string;
  locale: string;
};

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const pauseText = (pause: Exclude<AgentPause, { reason: "sign-in" }>, { t }: I18n): string =>
  pause.reason === "usage-limit"
    ? t("shell.workspace.pause.usageLimit")
    : pause.computer
      ? t("shell.workspace.pause.computerOffNamed", { computer: pause.computer })
      : t("shell.workspace.pause.computerOff");

const needText = (need: TaskNeed, { t }: I18n): string => {
  switch (need.kind) {
    case "answer":
      return need.question ?? t("shell.workspace.task.needsAnswer");
    case "details":
      return need.purpose ?? t("shell.workspace.task.needsDetails");
    case "browser-sign-in":
      return t("cloudBrowser.needsYou.signIn", { origin: need.origin });
    case "sign-in":
      return t("shell.workspace.pause.signIn");
  }
};

const checksText = (atMs: number | undefined, nowMs: number, { t, locale }: I18n): string => {
  if (atMs === undefined) return t("shell.workspace.task.checksSoon");
  const next = new Date(atMs);
  const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(next);
  const midnight = new Date(nowMs);
  midnight.setHours(24, 0, 0, 0);
  if (atMs < midnight.getTime()) return t("shell.workspace.task.checksAt", { time });
  if (atMs < midnight.getTime() + DAY_MS) return t("shell.workspace.task.checksTomorrow", { time });
  const day = new Intl.DateTimeFormat(locale, atMs - nowMs < 7 * DAY_MS ? { weekday: "long" } : { month: "short", day: "numeric" }).format(next);
  return t("shell.workspace.task.checksOn", { day, time });
};

export type LiveSchedule = { name: string; nextRunAtMs: number };

/** A task records its schedules' times when it stops; one that checked since and found nothing has a later one. */
const nextCheck = (times: Extract<TaskSleep, { kind: "time" }>["times"], schedules: readonly LiveSchedule[], nowMs: number): number | undefined =>
  times
    .map(({ atMs, schedule }) => {
      const name = schedule.replace(/…$/u, "");
      return schedules.find((live) => live.name.replace(/\s+/gu, " ").trim().startsWith(name))?.nextRunAtMs ?? atMs;
    })
    .filter((atMs) => atMs > nowMs - MINUTE_MS)
    .sort((a, b) => a - b)[0];

const sleepText = (sleep: TaskSleep, i18n: I18n, schedules: readonly LiveSchedule[], nowMs: number): string => {
  const { t, tPlural } = i18n;
  const waitingFor = (name: string) => t("app.chat.activity.waitingFor", { name });
  switch (sleep.kind) {
    case "time":
      return checksText(nextCheck(sleep.times, schedules, nowMs), nowMs, i18n);
    case "event":
      return t("shell.workspace.task.watchingFor", { name: sleep.name });
    case "task": {
      const name = shortTaskName(sleep.names[0]!);
      return waitingFor(sleep.names.length > 1 ? tPlural("shell.workspace.task.andMore", sleep.names.length - 1, { name }) : name);
    }
    case "helper":
      return t("shell.workspace.task.waitingForHelper");
    case "stella":
      return waitingFor("Stella");
    case "paused":
      return pauseText(sleep.pause, i18n);
    case "message":
      return waitingFor(t("app.chat.activity.aMessage"));
    case "other":
      return waitingFor(sleep.text);
  }
};

export type TaskActivity = { steps: ActivitySnapshot["steps"]; trace?: Readonly<Record<string, TaskTrace>> };

const doing = (id: string, task: TaskItem | undefined, { steps, trace }: TaskActivity): string | undefined =>
  currentStepText(steps[id]?.steps) ?? currentTaskLine(task, trace?.[id], task ? getTaskAgentUpdates(task) : []);

export type ActiveHelper = { id: string; task?: TaskItem };

/** The helper doing a lead's work right now: of the ones at work, the one heard from last. */
export const activeHelper = (condition: TaskCondition | undefined, tasksById: ReadonlyMap<string, TaskItem>, trace: TaskActivity["trace"]): ActiveHelper | undefined => {
  if (condition?.group !== "working" || condition.working.via !== "helpers") return undefined;
  const heardAt = ({ id, task }: ActiveHelper) => trace?.[id]?.lineAt ?? task?.lastUpdatedAtMs ?? 0;
  return condition.working.ids
    .map((id): ActiveHelper => {
      const task = tasksById.get(id);
      return { id, ...(task ? { task } : {}) };
    })
    .sort((a, b) => heardAt(b) - heardAt(a))[0];
};

/** The one line under a task's title: what it needs, what is being done, or what it sleeps until. */
export const taskConditionLine = (
  task: TaskItem,
  helper: ActiveHelper | undefined,
  activity: TaskActivity,
  schedules: readonly LiveSchedule[],
  nowMs: number,
  i18n: I18n,
): string | undefined => {
  if (task.status !== "running") return undefined;
  const { condition } = task;
  if (condition?.group === "needs-you") return needText(condition.need, i18n);
  if (condition?.group === "sleeping") return sleepText(condition.sleep, i18n, schedules, nowMs);
  const working = condition?.working ?? { via: "self" as const };
  switch (working.via) {
    case "self":
      return doing(task.id, task, activity);
    case "helpers":
      return (helper && doing(helper.id, helper.task, activity)) ?? working.names[0];
    case "command":
      return currentStepText(activity.steps[task.id]?.steps) ?? i18n.t("shell.workspace.task.runningCommand");
  }
};
