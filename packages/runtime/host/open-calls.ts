type OpenCall = { name: string; since: number; repeatable: boolean; interrupt?: () => void };

const SHOWN = 5;

/**
 * Pure reads: an update doesn't wait for them, the app asks them again on the next worker. Only what is listed here;
 * anything else, and anything new, holds the update.
 */
const READS = new Set(["health", "healthCheck", "listModels", "listCronJobs", "listHeartbeats", "listConversationEvents", "driveKeepState"]);
const CHAT_READS = new Set(["agents", "older", "files", "journaled", "usage"]);

type ChatCall = { op?: unknown; dispatchId?: unknown } | undefined;

const chatOp = (method: string, args: readonly unknown[]): string | undefined => {
  const op = method === "piChat" ? (args[0] as ChatCall)?.op : undefined;
  return typeof op === "string" ? op : undefined;
};

export const isRepeatableCall = (method: string, args: readonly unknown[]): boolean => {
  const op = chatOp(method, args);
  if (op === undefined) return READS.has(method);
  // With a dispatch it can also mark the message as not delivered (piSendStatus).
  if (op === "sendStatus") return !(args[0] as ChatCall)?.dispatchId;
  return CHAT_READS.has(op);
};

/** The calls between the app and its runtime that have not been answered. */
export class OpenCalls {
  private readonly calls = new Set<OpenCall>();

  get size(): number {
    return this.calls.size;
  }

  /** Whether one is open that an update has to wait for: cut off, it might not have happened, or happen twice. */
  get holdsUpdate(): boolean {
    for (const call of this.calls) if (!call.repeatable) return true;
    return false;
  }

  /** Counts a call until the returned function runs. A chat call is named with its operation, never its content. */
  begin(method: string, args: readonly unknown[], interrupt?: () => void): () => void {
    const op = chatOp(method, args);
    const call: OpenCall = {
      name: op === undefined ? method : `${method}/${op.slice(0, 40)}`,
      since: performance.now(),
      repeatable: isRepeatableCall(method, args),
      ...(interrupt ? { interrupt } : {}),
    };
    this.calls.add(call);
    return () => void this.calls.delete(call);
  }

  /** The worker goes: the repeatable calls are handed back, to be asked again on the next one. */
  handBackRepeatable(): number {
    const open = [...this.calls].filter((call) => call.repeatable && call.interrupt);
    for (const call of open) call.interrupt!();
    return open.length;
  }

  /** The ones an update waits for, the longest open first: "piChat/submit 312s". */
  describeHolding(): string[] {
    const now = performance.now();
    return [...this.calls]
      .filter((call) => !call.repeatable)
      .sort((a, b) => a.since - b.since)
      .slice(0, SHOWN)
      .map((call) => `${call.name} ${Math.round((now - call.since) / 1_000)}s`);
  }
}
