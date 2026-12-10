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

interface WorkingIndicatorProps {
  status?: string;
  waitingOn?: string;
  toolName?: string;
  toolCallId?: string;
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
  const labelledThinking = reasoning && Boolean(thinkingText || compacting || waiting);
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
      status: waiting ? waiting : reasoning ? thinkingText : longTool && toolName ? getWorkingIndicatorStillText(toolName) : getWorkingIndicatorDisplayStatus({ status, toolName, toolCallId }),
      characterState,
    };
  }, [reasoning, status, waiting, toolName, toolCallId, thinkingText, longTool, characterState, tr]);
  const liveDotsOnly = liveDisplay.characterState === "thinking" && !liveDisplay.status && !compacting;
  const held = useMinimumVisibleValue(
    liveDisplay,
    liveDisplay.reasoning ? 0 : minimumVisibleMs,
    (a, b) => a.status === b.status && a.characterState === b.characterState,
    liveDotsOnly ? WORKING_INDICATOR_DOTS_SETTLE_MS : 0,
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
