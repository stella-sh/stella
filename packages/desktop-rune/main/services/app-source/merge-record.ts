import { promises as fs } from "node:fs";
import path from "node:path";

export type MergeFrom = "upstream" | "remote" | "draft";

export type DispatchedAgent = { conversationId: string; threadId: string };

export type MergeRecord = {
  draft: string;
  from: MergeFrom;
  tip: string;
  since: number;
  agent: DispatchedAgent | null;
};

export type MergeStatus = "dispatched" | "drafting" | "ready" | "stale" | "abandoned";

export type MergeFacts = {
  worktree: boolean;
  tip: string | null;
  descendsFromHead: boolean;
  offered: boolean;
  /** True: the task is alive (running, or waiting on something). False: it ended. Null: unknown. */
  agentRunning: boolean | null;
  /** How long its draft has been there to go in (descends from HEAD, no folder) without being offered yet. */
  doneFor: number;
  now: number;
};

export const MERGE_START_GRACE_MS = 2 * 60_000;
export const MERGE_WAIT_MS = 60 * 60_000;

export const classifyMerge = (record: MergeRecord, facts: MergeFacts): MergeStatus => {
  const age = facts.now - record.since;
  // Liveness before age: a task that is still at work is never given up for taking long (a big merge, a slow install,
  // a usage-limit pause). Only one known to have stopped, or one nobody can find once the wait is over, is abandoned.
  // A draft the task finished is given a moment to be checked and offered, however long the task took.
  const finished = facts.tip !== null && facts.descendsFromHead && !facts.worktree;
  if (
    age > MERGE_WAIT_MS &&
    facts.agentRunning !== true &&
    !(finished && (facts.offered || facts.doneFor < MERGE_START_GRACE_MS))
  ) {
    return "abandoned";
  }
  if (facts.worktree) return facts.agentRunning === false ? "abandoned" : "drafting";
  if (facts.tip && facts.descendsFromHead) return facts.offered ? "ready" : "drafting";
  const untouched = !facts.tip || (record.from === "draft" && facts.tip === record.tip);
  if (!untouched) return "stale";
  if (facts.agentRunning === true) return "dispatched";
  if (facts.agentRunning === false) return "abandoned";
  return age < MERGE_START_GRACE_MS ? "dispatched" : "abandoned";
};

export const isMerging = (status: MergeStatus) =>
  status === "dispatched" || status === "drafting";

const FILE = "stella-merge.json";

const parse = (text: string): MergeRecord | null => {
  const value = JSON.parse(text) as Partial<MergeRecord> | null;
  if (
    !value ||
    typeof value.draft !== "string" ||
    (value.from !== "upstream" && value.from !== "remote" && value.from !== "draft") ||
    typeof value.tip !== "string" ||
    typeof value.since !== "number"
  ) {
    return null;
  }
  const agent = value.agent;
  return {
    draft: value.draft,
    from: value.from,
    tip: value.tip,
    since: value.since,
    agent:
      agent && typeof agent.conversationId === "string" && typeof agent.threadId === "string"
        ? { conversationId: agent.conversationId, threadId: agent.threadId }
        : null,
  };
};

export const readMergeRecord = async (commonDir: string): Promise<MergeRecord | null> => {
  const text = await fs.readFile(path.join(commonDir, FILE), "utf8").catch(() => null);
  if (text === null) return null;
  try {
    return parse(text);
  } catch {
    return null;
  }
};

export const writeMergeRecord = async (commonDir: string, record: MergeRecord | null) => {
  const file = path.join(commonDir, FILE);
  if (!record) {
    await fs.rm(file, { force: true });
    return;
  }
  await fs.writeFile(`${file}.tmp`, JSON.stringify(record));
  await fs.rename(`${file}.tmp`, file);
};
