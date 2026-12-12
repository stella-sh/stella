import { messageForSyncedHistory } from "@stella/contracts/inline-views";
import type { AgentMessage } from "@stella/runtime/kernel/agent-core/types.js";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { CLOUD_STEPS_PATH, stepKey, type CloudStepsRequest } from "./cloud-activity-protocol.js";

const SETTLE_MS = 2_000;
const MAX_WAIT_MS = 10_000;
const BATCH_BYTES = 1024 * 1024;

const scheduleTimer = (ms: number, onFire: () => void): (() => void) => {
  const fiber = Effect.runFork(Effect.sleep(ms).pipe(Effect.andThen(Effect.sync(onFire))));
  return () => {
    void Effect.runFork(Fiber.interrupt(fiber));
  };
};

export const liveThreadSteps = (
  post: (route: string, body: unknown) => Promise<Response>,
  threadId: string,
  turnId: string,
) => {
  let read: ((options: { openCall?: boolean }) => AgentMessage[]) | undefined;
  let cancelTimer: (() => void) | undefined;
  let waitingSince: number | undefined;
  let chain: Promise<void> = Promise.resolve();
  let closed = false;
  const sent = new Map<string, number>();
  const revisionOf = (message: AgentMessage): number =>
    message.role === "assistant" && Array.isArray(message.content) ? message.content.length : 0;

  const flush = (quiet: boolean): Promise<void> => {
    cancelTimer?.();
    cancelTimer = undefined;
    waitingSince = undefined;
    chain = chain
      .then(async () => {
        const fresh = (read?.({ openCall: quiet }) ?? []).flatMap((message, ordinal) => {
          const row = { ordinal, role: message.role, payloadJson: JSON.stringify(messageForSyncedHistory(message)) };
          const id = stepKey(row);
          const revision = revisionOf(message);
          const previous = sent.get(id);
          return previous !== undefined && previous >= revision ? [] : [{ id, revision, row }];
        });
        let batch: typeof fresh = [];
        let bytes = 0;
        const send = async () => {
          if (batch.length === 0) return true;
          const request: CloudStepsRequest = { conversationId: threadId, turnId, messages: batch.map((step) => step.row) };
          const response = await post(CLOUD_STEPS_PATH, request);
          if (!response.ok) return false;
          for (const step of batch) sent.set(step.id, step.revision);
          batch = [];
          bytes = 0;
          return true;
        };
        for (const step of fresh) {
          if (batch.length > 0 && bytes + step.row.payloadJson.length > BATCH_BYTES && !(await send())) return;
          batch.push(step);
          bytes += step.row.payloadJson.length;
        }
        await send();
      })
      .catch(() => undefined);
    return chain;
  };

  return {
    changed(next: (options: { openCall?: boolean }) => AgentMessage[]): void {
      read = next;
      if (closed) return;
      const now = Date.now();
      waitingSince ??= now;
      if (now - waitingSince >= MAX_WAIT_MS) {
        void flush(false);
        return;
      }
      cancelTimer?.();
      cancelTimer = scheduleTimer(SETTLE_MS, () => void flush(true));
    },
    async close(): Promise<void> {
      if (closed) return await chain;
      closed = true;
      await flush(true);
    },
  };
};
