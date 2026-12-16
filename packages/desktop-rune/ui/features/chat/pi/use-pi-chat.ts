import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { piMessageText } from "@stella/contracts/pi-chat";
import { workingToolName } from "@stella/contracts/working-status";
import { translateNow } from "@/shared/i18n";
import { onServerClockMove, serverClockOffset } from "@stella/contracts/server-clock";
import {
  abortPiChat,
  piChatSnapshot,
  subscribePiChat,
  watchPiChat,
} from "./pi-chat-store";
import { createPiChatProjection } from "./pi-chat-records";

const NO_SUBSCRIPTION = () => () => {};

export const usePiChat = (conversationId: string | null) => {
  const enabled = Boolean(conversationId);

  useEffect(() => {
    if (!enabled || !conversationId) return;
    return watchPiChat(conversationId);
  }, [enabled, conversationId]);

  const subscribe = useCallback(
    (listener: () => void) => (enabled && conversationId ? subscribePiChat(conversationId, listener) : () => {}),
    [enabled, conversationId],
  );
  const state = useSyncExternalStore(enabled ? subscribe : NO_SUBSCRIPTION, () => piChatSnapshot(conversationId));

  const clockOffset = useSyncExternalStore(onServerClockMove, serverClockOffset);
  const projectPiChat = useMemo(() => createPiChatProjection(), [conversationId, clockOffset]);
  const projection = useMemo(
    () => projectPiChat({ entries: state.entries, requestIds: state.requestIds, running: state.running }),
    [projectPiChat, state.entries, state.requestIds, state.running],
  );
  const runningTool = useMemo(() => {
    const running = Object.entries(state.tools).filter(
      ([, tool]) => tool.status === "running" || tool.status === "sleeping" || tool.status === "waiting",
    );
    const last = running[running.length - 1];
    if (last) return { callId: last[0], name: last[1].activity ?? last[1].name };
    // A call the model is still writing is already what it's doing: name it now, not after the arguments are done.
    const writing = state.streaming?.content.at(-1);
    return writing?.type === "toolCall" && writing.name
      ? { callId: writing.id, name: workingToolName(writing.name, writing.arguments) }
      : null;
  }, [state.tools, state.streaming]);
  const latestCompletedTool = useMemo(() => {
    const done = Object.entries(state.tools).filter(([, tool]) => tool.status === "done");
    const last = done[done.length - 1];
    return last ? { toolCallId: last[0], toolName: last[1].activity ?? last[1].name } : null;
  }, [state.tools]);

  const lastEntry = state.entries[state.entries.length - 1];
  const lastMessage = lastEntry?.model?.[0];
  const answerLanded =
    state.running &&
    lastEntry?.kind === "pi.assistant" &&
    lastMessage?.role === "assistant" &&
    lastMessage.stopReason === "stop" &&
    piMessageText(lastMessage).trim().length > 0;

  const turnAfterReply = useMemo(() => {
    if (!state.running || state.runFirst === undefined) return false;
    for (let index = state.entries.length - 1; index >= 0; index -= 1) {
      const entry = state.entries[index]!;
      if (entry.id < state.runFirst) return true;
      const message = entry.model?.[0];
      if (entry.kind === "pi.assistant" && message?.role === "assistant" && message.stopReason === "stop") return false;
    }
    return true;
  }, [state.entries, state.running, state.runFirst]);

  const cancel = useCallback(() => {
    if (conversationId) abortPiChat(conversationId);
  }, [conversationId]);

  return {
    projection,
    runningPromptId: state.running && (state.runFirst === undefined || (projection.turn.entryId ?? -1) >= state.runFirst)
      ? projection.turn.userMessageId : undefined,
    isStreaming: state.running || state.queued.length > 0 || state.remote.length > 0,
    isRunningHere: state.running || state.queued.length > 0,
    runKey: state.running ? `run:${state.runFirst ?? ""}` : null,
    turnAfterReply,
    remoteTurns: state.remote,
    runtimeStatusText: state.retry
      ? translateNow("app.chat.working.retrying", { error: state.retry.error })
      : state.compacting
        ? (state.engineStatus ?? translateNow("app.chat.working.compactingConversation"))
        : (state.engineStatus ?? null),
    isCompacting: state.compacting,
    activeToolCallId: runningTool?.callId ?? null,
    activeToolName: runningTool?.name ?? null,
    latestCompletedTool,
    hasToolActivity: Object.keys(state.tools).length > 0,
    isToolActive: runningTool !== null,
    answerLanded,
    failure: state.failure ?? null,
    cancelCurrentStream: cancel,
  };
};
