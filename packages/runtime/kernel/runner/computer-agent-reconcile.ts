import { silentRunReport } from "@stella/contracts/backend/agent-reports";
import { INTERRUPTED_AGENT_REASON } from "@stella/contracts/backend/agent-threads";

export type ComputerAgentStanding = {
  status: "running" | "waiting" | "completed" | "error" | "canceled";
  attempt: number;
  error?: string;
  lastText?: string;
  waitingFor?: string;
};

type RunningComputerThread = {
  threadId: string;
  conversationId: string;
  attemptGeneration: number;
};

export const reconcileComputerAgents = async (args: {
  running(): Promise<RunningComputerThread[]>;
  complete(input: {
    threadId: string;
    attemptGeneration: number;
    status: "completed" | "failed" | "canceled";
    result?: string;
    error?: string;
    waitingFor?: string;
  }): Promise<unknown>;
  pending(threadId: string): boolean;
  cancel(input: { threadId: string; attemptGeneration: number; reason: string }): Promise<unknown>;
  /** `"missing"` only when this computer has looked everywhere it keeps tasks and has no record of it; undefined when it couldn't tell. */
  standing(threadId: string): Promise<ComputerAgentStanding | "missing" | undefined>;
}): Promise<{ settled: string[] }> => {
  const settled: string[] = [];
  for (const thread of await args.running()) {
    if (args.pending(thread.threadId)) continue;
    const here = await args.standing(thread.threadId);
    if (here === undefined) continue;
    if (here === "missing") {
      await args.cancel({
        threadId: thread.threadId,
        attemptGeneration: thread.attemptGeneration,
        reason: INTERRUPTED_AGENT_REASON,
      });
      settled.push(thread.threadId);
      continue;
    }
    if (here.status === "running" || here.attempt > thread.attemptGeneration) continue;
    if (here.status === "waiting") {
      await args.complete({
        threadId: thread.threadId,
        attemptGeneration: thread.attemptGeneration,
        status: "completed",
        waitingFor: here.waitingFor?.trim() || "a message",
        ...(here.lastText?.trim() ? { result: here.lastText.trim() } : {}),
      });
    } else {
      await args.complete({
        threadId: thread.threadId,
        attemptGeneration: thread.attemptGeneration,
        status: here.status === "error" ? "failed" : here.status,
        ...(here.status !== "completed"
          ? { error: here.error?.trim() || INTERRUPTED_AGENT_REASON }
          : { result: here.lastText?.trim() || silentRunReport({}) }),
      });
    }
    settled.push(thread.threadId);
  }
  return { settled };
};
