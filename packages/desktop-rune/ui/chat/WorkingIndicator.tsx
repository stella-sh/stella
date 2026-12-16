import { steadyNow } from "@stella/contracts/server-clock";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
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
import { radius, useTokens, fontSize } from "../theme";
import { isChatCovered, onPhone, PHONE_ATLAS_LAYER_OPACITY, subscribeChatCovered, usePhoneViewerCovers } from "../shell/phone";
import { useChatRowVisible } from "./row-visibility";
import { SwapText } from "./SwapText";
import { CHAT_ACTIVITY_SHIMMER_GROUP } from "./TextShimmer";
import { useChatSurfaceLook } from "./chat-text";

const INDICATOR_MARK_SIZE_PX = 24;
/**
 * packages/mobile WorkingIndicator: a full pill (4 pt above and below a 28 pt Stella, 13 pt at
 * the sides, 8 pt to the label) with a hairline border, the label 14 pt medium on a 20 pt line.
 */
const PHONE_HAIRLINE = 1 / (globalThis.devicePixelRatio || 3);
const PHONE_PILL = { mark: 28, py: 4, px: 13, dotsPx: 8, gap: 8, text: { size: fontSize.md, weight: 500, lineHeight: 20, tracking: -0.1 } } as const;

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

function useStretchElapsedMs(stretch: string | null, hidden: boolean): number {
  const [started, setStarted] = useState<{ stretch: string; at: number } | null>(null);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (stretch === null) {
      setStarted(null);
      return;
    }
    setStarted({ stretch, at: steadyNow() });
  }, [stretch]);
  // A hidden label change wakes the whole retained chat. Keep its original clock,
  // but only request updates for thresholds still ahead when the row comes back.
  useEffect(() => {
    if (hidden || !started) return;
    const elapsed = steadyNow() - started.at;
    const timers = STRETCH_MARKS_MS.filter((ms) => ms > elapsed).map((ms) =>
      setTimeout(() => setTick((tick) => tick + 1), ms - elapsed),
    );
    return () => timers.forEach((timer) => clearTimeout(timer));
  }, [started, hidden]);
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
  // A phone tab can hide the retained chat without hiding the app. Stop rotating poses too.
  const covered = useSyncExternalStore(subscribeChatCovered, isChatCovered, isChatCovered);
  const rowVisible = useChatRowVisible();
  const viewerCovers = usePhoneViewerCovers();
  const hidden = covered || (onPhone() && (viewerCovers || !rowVisible || !windowVisible));
  const animationPaused = !animationActive || !windowVisible || hidden;
  const [poseEpoch, setPoseEpoch] = useState(0);
  useEffect(() => {
    if (animationPaused) return;
    const timer = setInterval(() => setPoseEpoch((epoch) => epoch + 1), WORKING_INDICATOR_POSE_ROTATE_MS);
    return () => clearInterval(timer);
  }, [animationPaused]);
  const waiting = !toolName && !compacting ? waitingOn : undefined;
  const thinking = !toolName && Boolean(isReasoning) && !compacting && !waiting;
  const stretchMs = useStretchElapsedMs(toolName ? `tool:${toolCallId ?? toolName}` : thinking ? "thinking" : null, hidden);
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
  const pill = onPhone() ? PHONE_PILL : null;
  const mark = pill?.mark ?? INDICATOR_MARK_SIZE_PX;

  return (
    <row
      align="center"
      gap={dotsOnly ? 0 : (pill?.gap ?? 8)}
      px={pill ? (dotsOnly ? pill.dotsPx : pill.px) : surface.assistant.px}
      // packages/mobile's hairline border adds to its bubble's height (36⅔ pt); Rune draws a
      // border inside the box, so the phone pads by the hairline too.
      py={pill ? pill.py + PHONE_HAIRLINE : surface.assistant.py}
      radius={pill ? radius.full : surface.assistant.radius}
      fill={t.c.chatAssistantBubbleFillTop}
      gradient={t.gradient.assistantBubble}
      {...(pill ? { border: t.c.border, borderWidth: PHONE_HAIRLINE } : {})}
      maxW="full"
      minW={0}
    >
      <box w={mark} h={pill ? mark : surface.line} center shrink={false} {...(onPhone() ? { opacity: PHONE_ATLAS_LAYER_OPACITY } : {})}>
        <StellaCharacter workingIndicator size={mark} state={held.characterState} eyeColor={t.c.background} paused={animationPaused} />
      </box>
      {dotsOnly ? null : (
        <SwapText
          text={compacting ? tr(WORKING_INDICATOR_COMPACTING_KEY) : held.status}
          look={pill ? pill.text : { ...surface.text, weight: 500 }}
          active={!animationPaused}
          animateInitial={false}
          shimmerGroup={CHAT_ACTIVITY_SHIMMER_GROUP}
          shimmerPriority={100}
        />
      )}
    </row>
  );
}
