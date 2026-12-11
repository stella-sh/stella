import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  getInlineWorkingIndicatorExitDelayMs,
  INLINE_WORKING_INDICATOR_MIN_VISIBLE_MS,
  INLINE_WORKING_INDICATOR_SHOW_DELAY_MS,
  type InlineWorkingIndicatorMountProps,
  type InlineWorkingIndicatorProps,
} from "@/features/chat/working-indicator-state";
import { useT } from "@/shared/i18n";
import { radius, useTokens } from "../theme";
import { onPhone } from "../shell/phone";
import { WorkingIndicator } from "./WorkingIndicator";
import { useReplyHandoffController } from "@/app/chat/reply-handoff";
import { useChatSurfaceLook } from "./chat-text";
import { INDICATOR_STOP_ICON } from "./stop-icon";

export type { InlineWorkingIndicatorMountProps, InlineWorkingIndicatorProps } from "@/features/chat/working-indicator-state";

export const EXIT_ANIMATION_MS = 240;
export const ENTER_ANIMATION_MS = 320;
const LEAVE_MS = 220;
const INDICATOR_IN = { opacity: 0, y: 4, scale: 0.96, dur: ENTER_ANIMATION_MS / 1000 } as const;
const MIN_VISIBLE_MS = INLINE_WORKING_INDICATOR_MIN_VISIBLE_MS;
const SHOW_DELAY_MS = INLINE_WORKING_INDICATOR_SHOW_DELAY_MS;
const STOP_TARGET = 28;
const STOP_ICON_SIZE = 10;
// The phone matches packages/mobile's late Stop: an 11 pt square in a round 32 pt target.
/** Apple's smallest comfortable touch target; the stop square inside stays small. */
const PHONE_STOP_TARGET = 44;
const PHONE_STOP_ICON_SIZE = 11;
/** The target reaches back under the pill's edge, so the square sits ~6.5 pt from it rather than ~16.5. */
const PHONE_STOP_PULL = -10;

function newReasoningSeed(): string {
  return `${Date.now()}-${Math.random()}`;
}

export type InlineIndicatorPhase = "shown" | "entering" | "leaving" | "handoff" | "reserved" | "vacated";

export function InlineWorkingIndicator({
  active,
  exitImmediately,
  handoff,
  turnAfterReply,
  runningTool,
  runningToolId,
  status,
  waitingOn,
  compacting,
  minimumVisibleMs,
  onStop,
  onPhase,
}: InlineWorkingIndicatorMountProps & { onPhase?: (phase: InlineIndicatorPhase) => void }) {
  const t = useT();
  const tokens = useTokens();
  const liveProps = useMemo<InlineWorkingIndicatorProps>(
    () => ({ runningTool, runningToolId, status, waitingOn, compacting, minimumVisibleMs }),
    [runningTool, runningToolId, status, waitingOn, compacting, minimumVisibleMs],
  );
  const frozenPropsRef = useRef<InlineWorkingIndicatorProps>(liveProps);
  useEffect(() => {
    if (active) frozenPropsRef.current = liveProps;
  }, [active, liveProps]);
  const displayProps = active ? liveProps : frozenPropsRef.current;

  const [renderShell, setRenderShell] = useState(false);
  const [entering, setEntering] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const leavingRef = useRef(false);
  leavingRef.current = leaving;
  const handoffController = useReplyHandoffController();
  const renderShellRef = useRef(renderShell);
  renderShellRef.current = renderShell;
  const [replyHeld, setReplyHeld] = useState(false);
  const heldToolIdRef = useRef<string | undefined>(undefined);
  const runningToolIdRef = useRef(runningToolId);
  runningToolIdRef.current = runningToolId;
  const turnAfterReplyRef = useRef(turnAfterReply);
  turnAfterReplyRef.current = turnAfterReply;

  useEffect(() => {
    if (!handoffController) return;
    return handoffController.attachIndicator({
      shown: () => renderShellRef.current,
      vacate: () => {
        if (turnAfterReplyRef.current) return;
        if (exitTimerRef.current !== null) {
          clearTimeout(exitTimerRef.current);
          exitTimerRef.current = null;
        }
        setRenderShell(false);
        setLeaving(false);
        setEntering(false);
        heldToolIdRef.current = runningToolIdRef.current;
        setReplyHeld(true);
      },
      release: () => setReplyHeld(false),
      exit: () => {
        if (!renderShellRef.current || exitTimerRef.current !== null) return;
        setLeaving(true);
        exitTimerRef.current = setTimeout(() => {
          exitTimerRef.current = null;
          setRenderShell(false);
          setLeaving(false);
        }, EXIT_ANIMATION_MS);
      },
    });
  }, [handoffController]);
  useEffect(() => {
    if (!replyHeld) return;
    if (!active || turnAfterReply || (runningToolId && runningToolId !== heldToolIdRef.current)) setReplyHeld(false);
  }, [active, replyHeld, runningToolId, turnAfterReply]);
  const activatedAtRef = useRef<number | null>(null);
  const wasActiveRef = useRef(false);
  const showingThinking = active && !runningTool;
  const wasShowingThinkingRef = useRef(showingThinking);
  const [reasoningSeed, setReasoningSeed] = useState(newReasoningSeed);
  useEffect(() => {
    if (showingThinking && !wasShowingThinkingRef.current) setReasoningSeed(newReasoningSeed());
    wasShowingThinkingRef.current = showingThinking;
  }, [showingThinking]);
  useEffect(() => {
    if (!entering) return;
    const timer = setTimeout(() => setEntering(false), ENTER_ANIMATION_MS);
    return () => clearTimeout(timer);
  }, [entering]);

  useLayoutEffect(() => {
    const clearTimer = () => {
      if (exitTimerRef.current !== null) {
        clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
    const clearShowTimer = () => {
      if (showTimerRef.current !== null) {
        clearTimeout(showTimerRef.current);
        showTimerRef.current = null;
      }
    };
    if (active) {
      clearTimer();
      handoffController?.indicatorReactivated();
      if (!wasActiveRef.current) activatedAtRef.current = performance.now();
      wasActiveRef.current = true;
      setLeaving(false);
      if (replyHeld) {
        clearShowTimer();
        return;
      }
      if (renderShell || showTimerRef.current !== null) return;
      showTimerRef.current = setTimeout(() => {
        showTimerRef.current = null;
        setEntering(true);
        setRenderShell(true);
      }, SHOW_DELAY_MS);
      return;
    }
    clearShowTimer();
    wasActiveRef.current = false;
    setEntering(false);
    if (!renderShell) return;
    if (handoffController) {
      if (!leavingRef.current) handoffController.indicatorDeactivated(Boolean(handoff));
      return;
    }
    if (handoff) {
      clearTimer();
      setRenderShell(false);
      setLeaving(false);
      return;
    }
    const startExit = () => {
      setLeaving(true);
      exitTimerRef.current = setTimeout(() => {
        exitTimerRef.current = null;
        setRenderShell(false);
        setLeaving(false);
      }, EXIT_ANIMATION_MS);
    };
    const remainingMs = exitImmediately
      ? 0
      : getInlineWorkingIndicatorExitDelayMs({ activatedAtMs: activatedAtRef.current ?? performance.now(), nowMs: performance.now(), minVisibleMs: MIN_VISIBLE_MS });
    if (remainingMs > 0) exitTimerRef.current = setTimeout(startExit, remainingMs);
    else startExit();
    return () => clearTimer();
  }, [active, renderShell, replyHeld, exitImmediately, handoff, handoffController]);

  useEffect(
    () => () => {
      if (showTimerRef.current !== null) clearTimeout(showTimerRef.current);
      if (exitTimerRef.current !== null) clearTimeout(exitTimerRef.current);
    },
    [],
  );

  const showInner = renderShell;
  const reserving = active && !renderShell && !replyHeld;
  const handingOff = leaving && Boolean(handoff);
  const phase: InlineIndicatorPhase = leaving ? (handingOff ? "handoff" : "leaving") : showInner ? (entering ? "entering" : "shown") : reserving ? "reserved" : "vacated";
  useLayoutEffect(() => onPhase?.(phase), [onPhase, phase]);

  // The phone's slot is packages/mobile's WORKING_INDICATOR_SLOT_HEIGHT: the 36 pt pill and 1 pt either side.
  const surfaceLine = useChatSurfaceLook().line;
  const phone = onPhone();
  const minHeight = phone ? 38 : surfaceLine + 16;
  const leaveLook = handingOff ? { opacity: 0, y: -5, scale: 0.97 } : { opacity: 0, y: -3, scale: 0.94, blur: 2 };
  return (
    <row
      w="full"
      align="center"
      minH={leaving && !handingOff ? 0 : minHeight}
      h={leaving && !handingOff ? 0 : undefined}
      clip={leaving && !handingOff ? 0 : undefined}
      origin={handingOff ? [0, 0.5] : [0, 0]}
      {...(leaving ? leaveLook : { opacity: 1, y: 0, scale: 1, blur: 0 })}
      motion={{ dur: (handingOff ? EXIT_ANIMATION_MS : LEAVE_MS) / 1000, bounce: 0 }}
      layout={leaving && !handingOff ? LEAVE_MS / 1000 : undefined}
      role="status"
    >
      {showInner ? (
        <row align="center" origin={[0, 0]} enter={entering ? INDICATOR_IN : undefined} exit="none">
          <WorkingIndicator
            status={displayProps.status ?? undefined}
            waitingOn={displayProps.waitingOn}
            toolName={displayProps.runningTool}
            toolCallId={displayProps.runningToolId}
            compacting={displayProps.compacting}
            isReasoning={!displayProps.runningTool}
            reasoningSeed={reasoningSeed}
            minimumVisibleMs={displayProps.minimumVisibleMs}
            animationActive={active && !leaving}
          />
          {onStop && !leaving ? (
            <box
              ml={phone ? PHONE_STOP_PULL : 4}
              w={phone ? PHONE_STOP_TARGET : STOP_TARGET}
              h={phone ? PHONE_STOP_TARGET : STOP_TARGET}
              center
              radius={radius.full}
              hoverFill={tokens.c.ghostHover}
              press={tokens.c.ghostPress}
              pressScale={0.9}
              hoverGroup
              motion={{ dur: 0.12, bounce: 0 }}
              focusRing={{ width: 2, offset: 0, color: tokens.c.ring }}
              enter={{ opacity: 0, y: 4, dur: 0.4 }}
              onPress={onStop}
              role="button"
              focusable
              cursor="pointer"
              label={t("app.chat.composer.stop")}
              title={t("app.chat.composer.stop")}
            >
              <icon svg={INDICATOR_STOP_ICON.body} name={INDICATOR_STOP_ICON.name} view={INDICATOR_STOP_ICON.view} size={phone ? PHONE_STOP_ICON_SIZE : STOP_ICON_SIZE} color={tokens.c.textWeak} hoverColor={tokens.c.textStrong} />
            </box>
          ) : null}
        </row>
      ) : null}
    </row>
  );
}
