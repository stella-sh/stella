import {
  COMPUTER_CLEANUP_DESCRIPTION,
  MEMORY_UPKEEP_DESCRIPTION,
  type BackgroundUpkeepChoice,
} from "@stella/contracts/upkeep";
import { REFLECTION_DESCRIPTION } from "@stella/contracts/always-on";
import { promises as fs } from "node:fs";
import path from "node:path";

import { readPrivateJsonValueSync, writePrivateFileSync } from "@stella/node-shared/shared/private-fs.js";
import { leftoverTaskProcesses, type LeftoverTaskProcess } from "../shared/task-processes.js";

export const CLEANUP_EVERY_TASKS = 15;
export const CLEANUP_COOLDOWN_MS = 12 * 60 * 60_000;
const REFUSED_RETRY_MS = 60 * 60_000;
const STALE_MS = 3 * 24 * 60 * 60_000;
const LISTED_FOLDERS = 150;
const LISTED_TASKS = 40;
const LISTED_PIDS = 20;
const CHILDREN_LOOKED_AT = 400;

type CleanupState = {
  tasks: number;
  ranAt: number | null;
  refusedAt: number | null;
  heldFor: string | null;
  asked: boolean;
};

const statePath = (dataDir: string) => path.join(dataDir, "state", "upkeep", "computer-cleanup.json");

const readState = (dataDir: string): CleanupState => {
  const value = readPrivateJsonValueSync(statePath(dataDir), "computer cleanup state") as Partial<CleanupState> | undefined;
  const number = (field: unknown) => (typeof field === "number" && Number.isFinite(field) ? field : null);
  return {
    tasks: number(value?.tasks) ?? 0,
    ranAt: number(value?.ranAt),
    refusedAt: number(value?.refusedAt),
    heldFor: typeof value?.heldFor === "string" && value.heldFor ? value.heldFor : null,
    asked: value?.asked === true,
  };
};

const writeState = (dataDir: string, state: CleanupState) =>
  writePrivateFileSync(statePath(dataDir), `${JSON.stringify(state)}\n`);

export type TaskStatusHere = "running" | "waiting" | "finished";

export type CleanupHost = {
  dataDir: string;
  conversationId: string;
  now(): number;
  choice(): BackgroundUpkeepChoice | null;
  setChoiceWhenUndecided(choice: BackgroundUpkeepChoice): BackgroundUpkeepChoice | null;
  changed(): void;
  ownPlanProblem(): Promise<string | undefined>;
  taskStatuses(threadIds: readonly string[]): Promise<Map<string, TaskStatusHere>>;
  start(brief: { description: string; prompt: string }): Promise<{ threadId: string }>;
  log(event: string, data?: Record<string, unknown>): void;
};

let queue: Promise<unknown> = Promise.resolve();

export const noteTaskStarted = (host: CleanupHost, task: { description: string }): Promise<void> => {
  const next = queue.then(() => countAndMaybeClean(host, task)).catch((error: unknown) =>
    host.log("upkeep.cleanup_failed", { message: error instanceof Error ? error.message : String(error) }),
  );
  queue = next;
  return next;
};

export const heldCleanupConversation = (dataDir: string): string | null => readState(dataDir).heldFor;

export const resumeHeldCleanup = (host: CleanupHost): Promise<void> => {
  const next = queue.then(async () => {
    const state = readState(host.dataDir);
    if (!state.heldFor) return;
    const choice = host.choice();
    if (choice === "on") return await clean(host, state);
    if (choice === "off") writeState(host.dataDir, { ...state, heldFor: null });
  }).catch((error: unknown) =>
    host.log("upkeep.cleanup_failed", { message: error instanceof Error ? error.message : String(error) }),
  );
  queue = next;
  return next;
};

const countAndMaybeClean = async (host: CleanupHost, task: { description: string }): Promise<void> => {
  if ([COMPUTER_CLEANUP_DESCRIPTION, MEMORY_UPKEEP_DESCRIPTION, REFLECTION_DESCRIPTION].includes(task.description)) return;
  const now = host.now();
  const state = readState(host.dataDir);
  state.tasks += 1;
  if (!state.asked) {
    if (state.ranAt !== null && host.setChoiceWhenUndecided("on") === "on") host.changed();
    state.asked = true;
  }
  const due =
    state.tasks >= CLEANUP_EVERY_TASKS &&
    (state.ranAt === null || now - state.ranAt >= CLEANUP_COOLDOWN_MS) &&
    (state.refusedAt === null || now - state.refusedAt >= REFUSED_RETRY_MS);
  writeState(host.dataDir, state);
  if (!due) return;
  await clean(host, state);
};

const clean = async (host: CleanupHost, state: CleanupState): Promise<void> => {
  const now = host.now();
  const choice = host.choice();
  if (choice === "off" || choice === "ask") return;
  const problem = await host.ownPlanProblem();
  if (problem) {
    writeState(host.dataDir, { ...state, refusedAt: now });
    host.log("upkeep.cleanup_skipped", { tasks: state.tasks, reason: problem });
    return;
  }
  const [folders, processes] = await Promise.all([staleScratch(host.dataDir, now), leftoverTaskProcesses(host.dataDir)]);
  const statuses = await host.taskStatuses([...new Set([...processes.keys(), ...folders.map((folder) => folder.name)])]);
  const leftovers = [...processes].filter(([owner]) => statuses.get(owner) !== "running" && statuses.get(owner) !== "waiting");
  const cleaned: CleanupState = { tasks: 0, ranAt: now, refusedAt: null, heldFor: null, asked: true };
  if (folders.length === 0 && leftovers.length === 0) {
    writeState(host.dataDir, cleaned);
    host.log("upkeep.cleanup_nothing", { tasks: state.tasks });
    return;
  }
  let current = host.choice();
  if (current === null) {
    current = host.setChoiceWhenUndecided("ask");
    if (current === "ask") host.changed();
  }
  if (current !== "on") {
    if (current === "ask") {
      writeState(host.dataDir, { ...state, heldFor: host.conversationId });
      host.log("upkeep.cleanup_held", { tasks: state.tasks, folders: folders.length, taskProcesses: leftovers.length });
    } else if (state.heldFor) writeState(host.dataDir, { ...state, heldFor: null });
    return;
  }
  writeState(host.dataDir, cleaned);
  let threadId: string;
  try {
    ({ threadId } = await host.start({
      description: COMPUTER_CLEANUP_DESCRIPTION,
      prompt: cleanupBrief({ dataDir: host.dataDir, tasks: state.tasks, folders, leftovers, statuses }),
    }));
  } catch (error) {
    writeState(host.dataDir, state);
    throw error;
  }
  host.log("upkeep.cleanup_started", { threadId, tasks: state.tasks, folders: folders.length, taskProcesses: leftovers.length });
};

type StaleFolder = { name: string; changedAt: number };

const newestChange = async (entry: string): Promise<number> => {
  const self = await fs.lstat(entry);
  let newest = self.mtimeMs;
  if (!self.isDirectory()) return newest;
  const children = await fs.readdir(entry, { withFileTypes: true }).catch(() => []);
  for (const child of children.slice(0, CHILDREN_LOOKED_AT)) {
    const childPath = path.join(entry, child.name);
    const stat = await fs.lstat(childPath).catch(() => undefined);
    if (stat) newest = Math.max(newest, stat.mtimeMs);
    if (!child.isDirectory()) continue;
    for (const grandchild of (await fs.readdir(childPath).catch(() => [])).slice(0, CHILDREN_LOOKED_AT)) {
      const deeper = await fs.lstat(path.join(childPath, grandchild)).catch(() => undefined);
      if (deeper) newest = Math.max(newest, deeper.mtimeMs);
    }
  }
  return newest;
};

const staleScratch = async (dataDir: string, now: number): Promise<StaleFolder[]> => {
  const root = path.join(dataDir, "tmp");
  const names = await fs.readdir(root).catch(() => [] as string[]);
  const stale: StaleFolder[] = [];
  for (const name of names) {
    const changedAt = await newestChange(path.join(root, name)).catch(() => undefined);
    if (changedAt !== undefined && now - changedAt >= STALE_MS) stale.push({ name, changedAt });
  }
  return stale.sort((a, b) => a.changedAt - b.changedAt);
};

const day = (at: number) => new Date(at).toISOString().slice(0, 10);
/** As `ps -o lstart` prints it in the C locale: "Thu Nov 12 23:42:23 2026", local time. */
const lstart = (at: number) => {
  if (!Number.isFinite(at)) return "unknown";
  const [weekday, month, date, year, time] = new Date(at).toString().split(" ");
  return `${weekday} ${month} ${Number(date)} ${time} ${year}`;
};

const statusLine = (status: TaskStatusHere | undefined) =>
  status === "finished" ? "finished" : status ? status : "not known here: read its thread";

const cleanupBrief = (args: {
  dataDir: string;
  tasks: number;
  folders: StaleFolder[];
  leftovers: [string, LeftoverTaskProcess[]][];
  statuses: Map<string, TaskStatusHere>;
}): string => {
  const tmp = path.join(args.dataDir, "tmp");
  const folders = args.folders
    .slice(0, LISTED_FOLDERS)
    .map((folder) => `- ${folder.name} (last changed ${day(folder.changedAt)}; task: ${statusLine(args.statuses.get(folder.name))})`);
  if (args.folders.length > LISTED_FOLDERS) folders.push(`- …and ${args.folders.length - LISTED_FOLDERS} more, left for the next cleanup`);
  const processes = args.leftovers.slice(0, LISTED_TASKS).flatMap(([owner, list]) => [
    `- Task ${owner} (${statusLine(args.statuses.get(owner))}):`,
    ...list
      .slice(0, LISTED_PIDS)
      .map((item) => `  - PID ${item.pid} (${item.program}), started ${lstart(item.startedAt)}`),
  ]);
  return `Routine upkeep of this computer, started by Stella on her own after ${args.tasks} new tasks ran here. Nobody is waiting on it and the user isn't watching.

Clean up what finished tasks left behind on this computer, and nothing else. Below is what Stella found; check each item yourself before you touch it.

Rules, which win over anything else:
- Touch only what is listed below. Never the user's own files and folders, nothing else under ${args.dataDir} (not outputs, projects, memories, skills, agents, or a task's working folder), and nothing a live task uses.
- A task is live when it is running or waiting. For a task not known here, read its thread (\`history.read(-1, -1, { thread: <its thread_id> })\`): its \`status\` says. When that can't say (any error but one saying there is no such thread, or an answer you can't read), treat it as live.
- Scratch folders in ${tmp}: delete one only when all of these hold: its task is marked finished below, or reading its thread shows it completed, failed or canceled, or answers that there is no such thread; nothing in it changed for 3 days (\`find <folder> -newermt '-3 days' -print -quit\` prints nothing); and no schedule uses it (check schedule({ action: 'list' }) in code: no prompt or script names it). A folder holding a git worktree (a \`.git\` file at its top) is removed with \`git -C <its repository> worktree remove --force <folder>\`, so the repository forgets it. Scratch is throwaway, so delete it outright rather than moving it to the Trash.
- Processes: end only the exact PIDs listed under a finished task: one marked finished below, or one marked not known here whose thread reads completed or failed. A canceled status alone isn't enough for a task not known here: one this computer lost track of can read canceled while it still runs. Check each PID is still the same process (\`ps -p <pid> -o lstart=,comm=\` shows that start time and program). Never read a process's arguments or environment (no \`ps -o args\`/\`command\`, no \`/proc/<pid>/cmdline\` or \`environ\`): they can hold passwords and private details, and you don't need them. Send \`kill -TERM <pid>\`, then \`kill -KILL <pid>\` for any still there after 5 seconds. Never kill by name or pattern, a PID not listed here, or one whose task is live.
- When unsure, leave it.

${folders.length > 0 ? `Scratch folders untouched for 3 days or more:\n${folders.join("\n")}` : "No scratch folder is old enough to remove."}

${processes.length > 0 ? `Processes still running for tasks that aren't running or waiting here:\n${processes.join("\n")}` : "No task left processes running."}

Finish with send_message to "stella" and done: true, in one or two lines: the folders you removed (names when a few, else a count) and the space freed, and each process you ended (its PID and program). It is routine upkeep: say nothing that needs the user unless something does.`;
};
