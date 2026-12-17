// Watching a task run keeps the screen on: an agent's focus panel is open, the agent is working
// (as its activity row and the status pill count it: not waiting or paused), and the app is on
// screen. Ten minutes without the task producing anything lets the screen sleep again; new output
// takes the hold back.

import { useContext, useEffect, useState } from "react";
import { ChatRuntimeContext } from "@/context/chat-runtime-context";
import { isActivityTaskWorking } from "@/features/chat/lib/event-transforms";
import type { FocusLineage, FocusRoot } from "../../../desktop-rune/ui/chat/ConversationFocusOverlay";
import { setKeepAwake } from "../native/keep-awake";
import { useAppVisible } from "../saved-values/visible";

const QUIET_CAP_MS = 10 * 60_000;
const REASON = "task";

export function useKeepAwakeWhileWatching(root: FocusRoot, lineage: FocusLineage["lineage"]): void {
  // The conversation's tasks, as the status pill and its activity list read them.
  const tasks = useContext(ChatRuntimeContext)?.conversation.tasks;
  const task = root.kind === "agent" ? tasks?.find((t) => t.id === root.threadId) : undefined;
  const working = task !== undefined && isActivityTaskWorking(task);
  const visible = useAppVisible();
  const last = lineage.messages[lineage.messages.length - 1];
  // What the task has produced so far: a change is new output.
  const progress = [lineage.messages.length, last?._id ?? "", task?.statusText ?? "", task?.outputPreview?.length ?? 0, task?.assistantMessagesUpdatedSequence ?? task?.assistantMessages?.length ?? 0].join("\u0000");
  const [quietAt, setQuietAt] = useState<string | null>(null);

  useEffect(() => {
    if (!working || !visible) return;
    const timer = setTimeout(() => setQuietAt(progress), QUIET_CAP_MS);
    return () => clearTimeout(timer);
  }, [working, visible, progress]);

  const on = working && visible && quietAt !== progress;
  useEffect(() => setKeepAwake(REASON, on), [on]);
  useEffect(() => () => setKeepAwake(REASON, false), []);
}