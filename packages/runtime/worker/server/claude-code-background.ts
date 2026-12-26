import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ClaudeCodeBackgroundTaskInfo } from "../../kernel/integrations/claude-code-session-runtime.js";

type Entry = {
  conversationId: string;
  threadId: string;
  tasks: ClaudeCodeBackgroundTaskInfo[];
  worker: string;
  at: number;
};

export type StoppedClaudeCodeBackground = Omit<Entry, "worker">;

const WORKER = `${process.pid}:${Date.now()}`;

const fileOf = (stellaDataDir: string) => path.join(stellaDataDir, "agent", "claude-code-background.json");

const read = (file: string): Record<string, Entry> => {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, Entry>) : {};
  } catch {
    return {};
  }
};

const write = (file: string, entries: Record<string, Entry>) => {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(entries));
  renameSync(tmp, file);
};

const live = new Map<string, Entry>();
const firstSeen = new Map<string, Map<string, number>>();

export const noteClaudeCodeBackground = (
  stellaDataDir: string,
  ref: { sessionKey: string; conversationId: string; threadId?: string },
  tasks: readonly ClaudeCodeBackgroundTaskInfo[],
): void => {
  if (!ref.threadId) return;
  const file = fileOf(stellaDataDir);
  const entries = read(file);
  const seen = firstSeen.get(ref.sessionKey) ?? new Map<string, number>();
  const now = Date.now();
  const next = new Map(tasks.map((task) => [task.id, seen.get(task.id) ?? now] as const));
  if (next.size > 0) firstSeen.set(ref.sessionKey, next);
  else firstSeen.delete(ref.sessionKey);
  if (tasks.length === 0) {
    live.delete(ref.sessionKey);
    if (entries[ref.sessionKey]?.worker !== WORKER) return;
    delete entries[ref.sessionKey];
  } else {
    const entry: Entry = { conversationId: ref.conversationId, threadId: ref.threadId, tasks: [...tasks], worker: WORKER, at: Date.now() };
    live.set(ref.sessionKey, entry);
    const earlier = entries[ref.sessionKey];
    if (earlier && earlier.worker !== WORKER) entries[`${ref.sessionKey}@${earlier.worker}`] = earlier;
    entries[ref.sessionKey] = entry;
  }
  try {
    write(file, entries);
  } catch (error) {
    console.warn("[claude-code-engine] recording background work failed", error);
  }
};

export const claudeCodeBackgroundOf = (threadId: string): ClaudeCodeBackgroundTaskInfo[] =>
  [...live.values()].filter((entry) => entry.threadId === threadId).flatMap((entry) => entry.tasks);

export const claudeCodeBackgroundStartedSince = (threadId: string, since: number): boolean =>
  [...live.entries()].some(
    ([sessionKey, entry]) =>
      entry.threadId === threadId && entry.tasks.some((task) => (firstSeen.get(sessionKey)?.get(task.id) ?? 0) >= since),
  );

/** Back on the record for a later take: their chat waits for its account. */
export const keepStoppedClaudeCodeBackground = (stellaDataDir: string, stopped: readonly StoppedClaudeCodeBackground[]): void => {
  if (stopped.length === 0) return;
  const file = fileOf(stellaDataDir);
  const entries = read(file);
  for (const entry of stopped) entries[`${entry.threadId}@${entry.at}`] = { ...entry, worker: "" };
  write(file, entries);
};

export const takeStoppedClaudeCodeBackground = (stellaDataDir: string): StoppedClaudeCodeBackground[] => {
  const file = fileOf(stellaDataDir);
  const entries = read(file);
  const stopped: StoppedClaudeCodeBackground[] = [];
  for (const [key, entry] of Object.entries(entries)) {
    if (entry.worker === WORKER) continue;
    delete entries[key];
    if (entry.threadId && Array.isArray(entry.tasks) && entry.tasks.length > 0) {
      stopped.push({ conversationId: entry.conversationId, threadId: entry.threadId, tasks: entry.tasks, at: entry.at });
    }
  }
  if (stopped.length > 0) {
    try {
      write(file, entries);
    } catch (error) {
      console.warn("[claude-code-engine] clearing stopped background work failed", error);
    }
  }
  return stopped;
};
