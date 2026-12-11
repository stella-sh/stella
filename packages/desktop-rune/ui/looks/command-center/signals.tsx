import { useContext, useEffect, useRef } from "react";
import { ChatMessagesContext } from "@/context/chat-messages-context";
import { ChatRuntimeContext } from "@/context/chat-runtime-context";
import { alarm, directive, feed, ops, streaming } from "./ops";

/** How many directives the conversation holds: the console's sequence number. */
export function useSent(): number {
  const messages = useContext(ChatMessagesContext);
  let sent = 0;
  for (const message of messages ?? []) if (message.type === "user_message") sent++;
  return sent;
}

/**
 * Reports the conversation to the display: a directive going out, Stella working and how far the
 * turn has come, and a task failing. It draws nothing; it sits inside the composer, which is where
 * the conversation is in reach.
 */
export function ChatSignals() {
  const runtime = useContext(ChatRuntimeContext);
  const conversation = runtime?.conversation;
  const stop = runtime?.composer?.onStop;
  const turn = conversation?.streaming;
  const working = Boolean(conversation?.isStreaming);
  const stage = turn?.answerLanded ? 2 : turn?.hasToolActivity || turn?.runtimeStatusText ? 1 : 0;
  const pending = conversation?.pendingUserMessageId ?? null;
  const failed = conversation?.tasks?.reduce((count, task) => count + (task.status === "error" ? 1 : 0), 0) ?? 0;

  const count = useSent();
  useEffect(() => {
    ops.seq = count;
  }, [count]);

  const sent = useRef(pending);
  useEffect(() => {
    if (pending && pending !== sent.current) directive();
    sent.current = pending;
  }, [pending]);

  useEffect(() => streaming(working, stage), [working, stage]);
  useEffect(() => {
    ops.stop = working && stop ? stop : null;
    return () => {
      ops.stop = null;
    };
  }, [working, stop]);

  const messages = useContext(ChatMessagesContext);
  let received = 0;
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const message = messages![i]!;
    if (message.type === "user_message") break;
    received += (typeof message.payload?.text === "string" ? message.payload.text.length : 0) + message.toolEvents.length * 12;
  }
  const step = `${turn?.activeToolCallId ?? ""}:${turn?.runtimeStatusText ?? ""}`;
  const had = useRef({ received, step });
  useEffect(() => {
    const was = had.current;
    if (working) feed(Math.max(0, received - was.received) + (step !== was.step ? 12 : 0));
    had.current = { received, step };
  }, [working, received, step]);

  const failures = useRef(failed);
  useEffect(() => {
    if (failed > failures.current) {
      const task = conversation?.tasks?.findLast((entry) => entry.status === "error");
      alarm(task ? { title: task.description || task.statusText || "", detail: task.statusText && task.description ? task.statusText : undefined, unit: true } : undefined);
    }
    failures.current = failed;
  }, [failed, conversation?.tasks]);

  return null;
}

/** Sounds the alarm when it appears, with the failure's own words: placed in a toast that reports one. */
export function Alarm({ title, detail }: { title?: string; detail?: string }) {
  useEffect(() => alarm(title || detail ? { title: title || detail || "", detail: title ? detail : undefined } : undefined), []);
  return null;
}
