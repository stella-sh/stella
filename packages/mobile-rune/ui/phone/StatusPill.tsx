import { memo, useEffect, useMemo, useRef, useState } from "react";
import { activityIndicatorTransition, ACTIVITY_INDICATOR_SPAWN_BEAT_MS, type ActivityIndicatorPhase } from "@stella/contracts/activity-indicator";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { countPausedActivityRows } from "@/features/chat/lib/event-transforms";
import { useUiState } from "@/context/ui-state";
import { pickWorkingIndicatorToolPose } from "@/features/chat/working-indicator-state";
import { useT, useTPlural } from "@/shared/i18n";
import { StellaCharacter } from "../../../desktop-rune/ui/kit/StellaCharacter";
import { PHONE_ATLAS_LAYER_OPACITY } from "../../../desktop-rune/ui/shell/phone";
import { useTokens } from "../../../desktop-rune/ui/theme";
import { APP_TEXT, TextScope } from "../../../desktop-rune/ui/kit/compat";
import { ActivityOverview } from "../../../desktop-rune/ui/shell/sidebar-sections/HomeSection";
import { useActivity } from "../../../desktop-rune/ui/shell/workspace/ActivityParts";
import { ACTIVITY_SCALE, ActivityScaleScope, activityMenuSize } from "../../../desktop-rune/ui/shell/workspace/activity-rows";
import { useViewport } from "../../../desktop-rune/ui/kit/viewport";
import { Panel } from "../../../desktop-rune/ui/shell/topbar/chrome";
import { GlassSheen } from "../../../desktop-rune/ui/shell/glass";
import { CHAT_ACTIVITY_SHIMMER_GROUP, TextShimmer } from "../../../desktop-rune/ui/chat/TextShimmer";
import { useStatusMotion } from "../../../desktop-rune/ui/chat/use-status-motion";
import { phoneGlass, rt } from "./kit";

// packages/mobile's StellaStatusHeader: Stella's mark in a round glass pill in the middle of the
// top bar, which widens into `✦ N tasks in progress` while she works (StatusPill: 44 pt tall, the
// mark inset 7 pt; at rest the soft StellaMarkHero, while working the star). Pressed, it opens the
// desktop's Progress panel out of itself (Working and Done only: "Nothing currently in progress"
// with nothing running, each running item's steps open for 1–3 and folded for 4+, Done folded with
// Clear done; what needs him is the composer's Inbox): the screen's width but 8 pt from each side,
// at the React Native activity sheet's row and text sizes.

const HEIGHT = 44;
const INSET = 7;
const MARK = HEIGHT - INSET * 2;
const LABEL = rt(15, 600, -0.2);
/** When the menu has grown to its size: its glass morph (`MORPH_SPRING` in desktop-rune/engine/src/fx.rs) has settled. */
const MENU_OPENED_MS = 520;
/** How long the pill stays covered while its panel morphs back into it on close. */
const MENU_CLOSE_MS = 450;

/** The phone's `navigator.onLine` and its `online` / `offline` events (js/connectivity.ts). */
function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  useEffect(() => {
    const sync = () => setOnline(navigator.onLine !== false);
    window.addEventListener("online", sync);
    window.addEventListener("offline", sync);
    sync();
    return () => {
      window.removeEventListener("online", sync);
      window.removeEventListener("offline", sync);
    };
  }, []);
  return online;
}

export const StatusPill = memo(function StatusPill({ maxWidth, paused = false }: { maxWidth: number; paused?: boolean }) {
  const t = useT();
  const tk = useTokens();
  const tPlural = useTPlural();
  const chat = useChatRuntime();
  const tasks = chat.conversation.tasks;
  // The running tasks the panel it opens lists, as the desktop's pill counts them, so the number and
  // the list always agree.
  const running = useActivity(useUiState().state.conversationId, tasks).workingEntries;
  const count = running.length;
  // Like the desktop's bubble, the count even for one task: its title is in the panel.
  const label = count > 0 ? tPlural("app.chat.activityPill.tasksInProgress", count) : null;
  const pausedCount = useMemo(() => countPausedActivityRows(tasks), [tasks]);
  const [phase, setPhase] = useState<ActivityIndicatorPhase>(count > 0 ? "working" : "idle");
  const [pop, setPop] = useState(0);
  const previous = useRef(count);
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const wasOpen = useRef(false);

  useEffect(() => {
    const prev = wasOpen.current;
    wasOpen.current = open;
    if (open) {
      setClosing(false);
      return undefined;
    }
    if (!prev) return undefined;
    setClosing(true);
    const timer = window.setTimeout(() => setClosing(false), MENU_CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    const before = previous.current;
    previous.current = count;
    const transition = activityIndicatorTransition(count, before);
    if (transition === "spawn") {
      setPhase("spawn");
      const timer = window.setTimeout(() => setPhase("working"), ACTIVITY_INDICATOR_SPAWN_BEAT_MS);
      return () => window.clearTimeout(timer);
    }
    if (transition === "settle") {
      setPhase("idle");
      setPop((n) => n + 1);
    }
    return undefined;
  }, [count]);

  const busy = phase !== "idle" && label !== null;
  const menuW = useViewport((w, h) => activityMenuSize(ACTIVITY_SCALE.phone, w, h).w, open);
  const menuMaxH = useViewport((w, h) => activityMenuSize(ACTIVITY_SCALE.phone, w, h).maxH, open);
  const markState = busy && phase === "working" ? pickWorkingIndicatorToolPose(running[0]?.id ?? "stella") : "idle";
  const m = phoneGlass(tk);
  // Grouped chrome keeps a live backdrop when the drawer stage moves.
  const fx = useMemo(() => m.fx && "glass" in m.fx && typeof m.fx.glass === "object"
    ? { ...m.fx, glass: { ...m.fx.glass, group: "phone-status" } } : m.fx, [m]);
  // No network: the pill says so (what's on screen is the saved history; a message sent now waits
  // and goes out once the phone is back online). It takes the place of the task count meanwhile.
  const offline = !useOnline();
  const showLabel = !offline && busy && label !== null && maxWidth > HEIGHT * 2;
  const showOffline = offline && maxWidth > HEIGHT * 2;
  // The mark and label animate for as long as tasks are in progress; with none, the idle mark rests after one flourish.
  // The open list covers them, and a backgrounded app rests them.
  const moving = useStatusMotion(count > 0 ? null : 0, paused || open || closing);
  const ariaLabel = busy && label ? t("app.chat.activityPill.openActivity", { label }) : t("app.chat.activityPill.openActivity", { label: pausedCount > 0 ? `${pausedCount} paused` : "Progress" });

  return (
    <>
      <row
        id="phone-status-pill"
        role="button"
        label={ariaLabel}
        focusable
        h={HEIGHT}
        minW={HEIGHT}
        maxW={maxWidth}
        pl={INSET}
        pr={showLabel || showOffline ? 16 : INSET}
        gap={8}
        align="center"
        radius={HEIGHT / 2}
        fx={fx}
        fill={m.fill}
        border={m.border}
        layout={0.4}
        onPress={() => setOpen((o) => !o)}
      >
        <GlassSheen radius={HEIGHT / 2} />
        <box key={`pop-${pop}`} opacity={PHONE_ATLAS_LAYER_OPACITY} w={MARK} h={MARK} center shrink={false} enter={pop > 0 ? { scale: 1.18, dur: 0.38, bounce: 0.35 } : undefined}>
          <StellaCharacter workingIndicator size={MARK} state={markState} eyeColor={tk.c.background} paused={!moving} />
        </box>
        {showLabel ? (
          <box key={label} minW={0} shrink enter={{ opacity: 0, dur: 0.18 }} exit={{ opacity: 0, dur: 0.12 }}>
            <TextShimmer text={label!} look={LABEL} active={moving} durationMs={1900} exclusiveGroup={CHAT_ACTIVITY_SHIMMER_GROUP} exclusivePriority={30} />
          </box>
        ) : null}
        {showOffline ? (
          <box key="offline" minW={0} shrink enter={{ opacity: 0, dur: 0.18 }} exit={{ opacity: 0, dur: 0.12 }}>
            <text {...LABEL} color={tk.c.textMuted} maxLines={1}>
              {t("app.chat.activityPill.offline")}
            </text>
          </box>
        ) : null}
      </row>
      <Panel replace id="phone-status-pill-menu" anchor="phone-status-pill" open={open} onClose={() => setOpen(false)} align="center" gap={-HEIGHT} w={menuW} maxH={menuMaxH}>
        <col w="full" maxH={menuMaxH} shrink minH={0}>
          <TextScope base={APP_TEXT}>
            <ActivityScaleScope scale={ACTIVITY_SCALE.phone}>
              <ActivityOverview onNavigate={() => setOpen(false)} focus="progress" firstFill={{ height: menuMaxH, restAfterMs: MENU_OPENED_MS }} />
            </ActivityScaleScope>
          </TextScope>
        </col>
      </Panel>
    </>
  );
});
