import { steadyNow } from "@stella/contracts/server-clock";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMinimumVisibleValue } from "@/shared/hooks/use-minimum-visible-value";
import { useDocumentVisible } from "@/shared/hooks/use-document-visible";
import { StellaCharacter } from "../kit/StellaCharacter";
import {
  getWorkingIndicatorCharacterState,
  getWorkingIndicatorDisplayStatus,
  getWorkingIndicatorStillText,
  getWorkingIndicatorThinkingText,
  pickWorkingIndicatorToolPose,
  INLINE_WORKING_INDICATOR_MIN_VISIBLE_MS,
  WORKING_INDICATOR_COMPACTING_KEY,
  WORKING_INDICATOR_DOTS_SETTLE_MS,
  WORKING_INDICATOR_LONG_THINKING_MS,
  WORKING_INDICATOR_LONG_TOOL_MS,
  WORKING_INDICATOR_POSE_ROTATE_MS,
  WORKING_INDICATOR_THINKING_LABEL_MS,
  type WorkingIndicatorCharacterState,
} from "@/features/chat/working-indicator-state";
import { useT } from "@/shared/i18n";
import { useTokens } from "../theme";
import { SwapText } from "./SwapText";
import { CHAT_ACTIVITY_SHIMMER_GROUP } from "./TextShimmer";
import { useChatSurfaceLook } from "./chat-text";

const INDICATOR_MARK_SIZE_PX = 24;

/** A step that ended while the label before it was still held (a quick memory read) still gets its turn before Thinking. */
const keepsStepTurn = (waiting: { reasoning: boolean; status: string }, next: { reasoning: boolean }): boolean =>
  !waiting.reasoning && Boolean(waiting.status) && next.reasoning;

/** The call on screen, better named once more of it is known (a Read whose path turns out to be a memory file). */
const sameStepRenamed = (shown: { step?: string; reasoning: boolean }, next: { step?: string; reasoning: boolean }): boolean =>
  Boolean(shown.step) && shown.step === next.step && !next.reasoning;

interface WorkingIndicatorProps {
  status?: string;
  waitingOn?: string;
  toolName?: string;
  toolCallId?: string;
  lastStepId?: string;
  lastStepName?: string;
  compacting?: boolean;
  isReasoning?: boolean;
  reasoningSeed?: string;
  animationActive?: boolean;
  minimumVisibleMs?: number;
}

const STRETCH_MARKS_MS = [WORKING_INDICATOR_THINKING_LABEL_MS, WORKING_INDICATOR_LONG_THINKING_MS, WORKING_INDICATOR_LONG_TOOL_MS];

function useStretchElapsedMs(stretch: string | null): number {
  const [started, setStarted] = useState<{ stretch: string; at: number } | null>(null);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (stretch === null) {
      setStarted(null);
      return;
    }
    setStarted({ stretch, at: steadyNow() });
    const timers = STRETCH_MARKS_MS.map((ms) => setTimeout(() => setTick((tick) => tick + 1), ms));
    return () => timers.forEach((timer) => clearTimeout(timer));
  }, [stretch]);
  if (stretch === null || started?.stretch !== stretch) return 0;
  return steadyNow() - started.at;
}

export function WorkingIndicator({
  status,
  waitingOn,
  toolName,
  toolCallId,
  lastStepId,
  lastStepName,
  compacting,
  isReasoning,
  reasoningSeed,
  animationActive = true,
  minimumVisibleMs = INLINE_WORKING_INDICATOR_MIN_VISIBLE_MS,
}: WorkingIndicatorProps) {
  const t = useTokens();
  const tr = useT();
  const windowVisible = useDocumentVisible();
  const animationPaused = !animationActive || !windowVisible;
  const [poseEpoch, setPoseEpoch] = useState(0);
  useEffect(() => {
    if (animationPaused) return;
    const timer = setInterval(() => setPoseEpoch((epoch) => epoch + 1), WORKING_INDICATOR_POSE_ROTATE_MS);
    return () => clearInterval(timer);
  }, [animationPaused]);
  const waiting = !toolName && !compacting ? waitingOn : undefined;
  const thinking = !toolName && Boolean(isReasoning) && !compacting && !waiting;
  const stretchMs = useStretchElapsedMs(toolName ? `tool:${toolCallId ?? toolName}` : thinking ? "thinking" : null);
  const thinkingText = thinking ? getWorkingIndicatorThinkingText(stretchMs) : "";
  const longTool = Boolean(toolName) && stretchMs >= WORKING_INDICATOR_LONG_TOOL_MS;

  // The pose belongs to its stretch (a tool call, a labelled think, a pose turn), never to the words beside it:
  // a new status line keeps the pose, and a new stretch only steps away from the one before it.
  const lastPoseRef = useRef<WorkingIndicatorCharacterState | undefined>(undefined);
  const poseSeed = `${toolCallId ?? reasoningSeed ?? ""}:${poseEpoch}`;
  const reasoning = !toolName?.trim() && Boolean(isReasoning);
  // A status the engine reports while the model hasn't answered yet (Claude Code retrying an unreachable API,
  // repairing its install, a harness retry) says more than the time-based thinking label, so it wins.
  const reasoningStatus = reasoning ? status?.trim() || "" : "";
  const labelledThinking = reasoning && Boolean(reasoningStatus || thinkingText || compacting || waiting);
  const characterState = useMemo(() => {
    const basePose = getWorkingIndicatorCharacterState({ toolName, isReasoning, seed: poseSeed, avoid: lastPoseRef.current });
    return basePose === "thinking" && labelledThinking ? pickWorkingIndicatorToolPose(poseSeed, lastPoseRef.current) : basePose;
  }, [toolName, isReasoning, poseSeed, labelledThinking]);
  useLayoutEffect(() => {
    lastPoseRef.current = characterState;
  }, [characterState]);

  const liveDisplay = useMemo(() => {
    return {
      reasoning,
      step: toolName ? (toolCallId ?? toolName) : undefined,
      status: waiting ? waiting : reasoning ? reasoningStatus || thinkingText : longTool && toolName ? getWorkingIndicatorStillText(toolName) : getWorkingIndicatorDisplayStatus({ status, toolName, toolCallId }),
      characterState,
    };
  }, [reasoning, reasoningStatus, status, waiting, toolName, toolCallId, thinkingText, longTool, characterState, tr]);
  // A call that started and ended within one update was never live here (or only while its arguments were still
  // coming, under its tool's name): when it shows up as the latest finished step, it still gets its turn, by its name.
  const seenStepsRef = useRef(new Set<string>(lastStepId ? [lastStepId] : []));
  const lastLiveStepRef = useRef<{ step: string; status: string } | null>(null);
  const [finishedStep, setFinishedStep] = useState<typeof liveDisplay | null>(null);
  useLayoutEffect(() => {
    if (!liveDisplay.step) return;
    seenStepsRef.current.add(liveDisplay.step);
    lastLiveStepRef.current = { step: liveDisplay.step, status: liveDisplay.status };
  }, [liveDisplay]);
  useLayoutEffect(() => {
    if (!lastStepId || !lastStepName || toolName) return;
    const status = getWorkingIndicatorDisplayStatus({ toolName: lastStepName, toolCallId: lastStepId });
    const lastLive = lastLiveStepRef.current;
    const unseen = !seenStepsRef.current.has(lastStepId);
    const renamed = lastLive?.step === lastStepId && lastLive.status !== status;
    if (!status || (!unseen && !renamed)) return;
    seenStepsRef.current.add(lastStepId);
    lastLiveStepRef.current = { step: lastStepId, status };
    setFinishedStep({ reasoning: false, step: lastStepId, status, characterState: pickWorkingIndicatorToolPose(lastStepId) });
  }, [lastStepId, lastStepName, toolName]);
  useEffect(() => {
    if (!finishedStep) return;
    const timer = setTimeout(() => setFinishedStep(null), 0);
    return () => clearTimeout(timer);
  }, [finishedStep]);
  const offered = finishedStep ?? liveDisplay;
  const liveDotsOnly = offered.characterState === "thinking" && !offered.status && !compacting;
  const held = useMinimumVisibleValue(
    offered,
    offered.reasoning ? 0 : minimumVisibleMs,
    (a, b) => a.status === b.status && a.characterState === b.characterState,
    liveDotsOnly ? WORKING_INDICATOR_DOTS_SETTLE_MS : 0,
    keepsStepTurn,
    sameStepRenamed,
  );
  const dotsOnly = held.characterState === "thinking" && !held.status && !compacting;
  const surface = useChatSurfaceLook();

  return (
    <row
      align="center"
      gap={dotsOnly ? 0 : 8}
      px={surface.assistant.px}
      py={surface.assistant.py}
      radius={surface.assistant.radius}
      fill={t.c.chatAssistantBubbleFillTop}
      gradient={t.gradient.assistantBubble}
      maxW="full"
      minW={0}
    >
      <box w={INDICATOR_MARK_SIZE_PX} h={surface.line} center shrink={false}>
        <StellaCharacter size={INDICATOR_MARK_SIZE_PX} state={held.characterState} eyeColor={t.c.background} paused={animationPaused} />
      </box>
      {dotsOnly ? null : (
        <SwapText
          text={compacting ? tr(WORKING_INDICATOR_COMPACTING_KEY) : held.status}
          look={{ ...surface.text, weight: 500 }}
          active={animationActive}
          animateInitial={false}
          shimmerGroup={CHAT_ACTIVITY_SHIMMER_GROUP}
          shimmerPriority={100}
        />
      )}
    </row>
  );
}
