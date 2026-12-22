import { Surface } from "../../looks/seams";
import { memo, useCallback } from "react";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { useUiState } from "@/context/ui-state";
import { useDocumentVisible } from "@/shared/hooks/use-document-visible";
import { useWindowFocus } from "@/shared/hooks/use-window-focus";
import { useT, useTPlural } from "@/shared/i18n";
import { StellaCharacter } from "../../kit/StellaCharacter";
import { useViewport } from "../../kit/viewport";
import { useMenuTriggerPress } from "../../kit/menu-switch";
import { look, useTokens, fontSize } from "../../theme";
import { chromeGlass, GlassSheen } from "../glass";
import { ActivityOverview, useActivityDismiss } from "../sidebar-sections/HomeSection";
import { ActivityPreview } from "./ActivityPreview";
import { useActivityDiscovery } from "./use-activity-discovery";
import { useActivity, type ActivityModel } from "../workspace/ActivityParts";
import { ACTIVITY_SCALE, ActivityScaleScope, activityMenuSize } from "../workspace/activity-rows";
import { Panel } from "./chrome";
import { stellaBubbleMenu } from "./stella-bubble-menu";

const BUBBLE_SIZE = 38;
const MARK_SIZE = 22;
const COMPACT_MAX_W = 480;
const COUNT_TEXT = look(fontSize.base, 500, { lh: 1.3, em: -0.008 });

const StellaBubbleTrigger = memo(function StellaBubbleTrigger({
  workingCount,
  needsYouCount,
  voiceActive,
}: {
  workingCount: number;
  needsYouCount: number;
  voiceActive: boolean;
}) {
  const tk = useTokens();
  const t = useT();
  const tPlural = useTPlural();
  const m = chromeGlass(tk).controls;
  const windowVisible = useDocumentVisible();
  const windowFocused = useWindowFocus();
  const toggle = useCallback(() => stellaBubbleMenu.set((v) => !v), []);

  const markState = voiceActive ? "speaking" : workingCount > 0 ? "working" : "idle";
  const running = workingCount + needsYouCount > 0;
  const needsYouLabel = needsYouCount > 0 ? tPlural("app.chat.activityPill.needYou", needsYouCount) : undefined;
  const countLabel = [workingCount > 0 ? tPlural("app.chat.activityPill.tasksInProgress", workingCount) : undefined, needsYouLabel].filter(Boolean).join(" · ") || undefined;
  const compact = useViewport((w) => w <= COMPACT_MAX_W);
  const radius = BUBBLE_SIZE / 2;

  return (
    <Surface slot="topbar.stella" as="row"
      id="shell-topbar-stella-bubble"
      role="button"
      label={countLabel ? t("app.chat.activityPill.openActivity", { label: countLabel }) : "Stella"}
      title={running ? undefined : "Stella"}
      titleSide="bottom"
      focusable
      noWindowDrag
      h={BUBBLE_SIZE}
      minW={BUBBLE_SIZE}
      pl={running ? 9 : 0}
      pr={running ? (compact ? 12 : 15) : 0}
      gap={running ? 8 : 0}
      align="center"
      justify="center"
      shrink={false}
      radius={radius}
      fx={m.fx}
      fill={m.fill}
      border={m.border}
      shadows={m.shadows}
      focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius }}
      onPress={toggle}
    >
      <GlassSheen radius={radius} />
      <box w={MARK_SIZE} h={MARK_SIZE} center shrink={false}>
        <StellaCharacter size={MARK_SIZE} state={markState} eyeColor={tk.c.surfaceBase} paused={!windowVisible || !windowFocused} />
      </box>
      {running ? (
        <text {...COUNT_TEXT} color={tk.c.textStrong} nowrap enter="none" exit="none">
          {compact ? (needsYouLabel ?? String(workingCount)) : countLabel}
        </text>
      ) : null}
    </Surface>
  );
});

const StellaBubblePopover = memo(function StellaBubblePopover({ activity }: { activity: ActivityModel }) {
  const t = useT();
  const { state } = useUiState();
  const chat = useChatRuntime();
  const manual = stellaBubbleMenu.use();
  const preview = useActivityDiscovery(state.conversationId, chat.conversation.tasks, activity, manual);
  const open = manual || !!preview.task;
  const setOpen = stellaBubbleMenu.set;
  const openMenu = useCallback(() => setOpen(true), [setOpen]);
  const close = useCallback(() => setOpen(false), [setOpen]);
  const dismiss = useActivityDismiss(close);
  useMenuTriggerPress("shell-topbar-stella-bubble", openMenu);
  const menuW = useViewport((w, h) => activityMenuSize(ACTIVITY_SCALE.desktop, w, h).w, open);
  const menuMaxH = useViewport((w, h) => activityMenuSize(ACTIVITY_SCALE.desktop, w, h).maxH, open);

  return (
    <Panel
      id="shell-topbar-stella-menu"
      anchor="shell-topbar-stella-bubble"
      open={open}
      onClose={manual ? close : preview.dismiss}
      onDismiss={manual ? dismiss : undefined}
      side="bottom"
      align="center"
      gap={-BUBBLE_SIZE}
      modal={manual}
      replace
      w={menuW}
      maxH={menuMaxH}
      label={t("shell.topbar.progress")}
    >
      <col w="full" maxH={menuMaxH} shrink minH={0} clip={0}>
        <ActivityScaleScope scale={ACTIVITY_SCALE.desktop}>
          {preview.task ? (
            <ActivityPreview
              task={preview.task}
              tasks={chat.conversation.tasks}
              activity={activity}
              onOpen={openMenu}
              onHover={preview.setHovered}
              onFocusWithin={preview.setWithin}
              onClose={preview.dismiss}
            />
          ) : (
            <ActivityOverview onNavigate={close} focus="progress" />
          )}
        </ActivityScaleScope>
      </col>
    </Panel>
  );
});

export const ShellTopBarStellaBubble = memo(function ShellTopBarStellaBubble() {
  const { state: uiState } = useUiState();
  const chat = useChatRuntime();
  const activity = useActivity(uiState.conversationId, chat.conversation.tasks);
  const voiceActive = Boolean(uiState.isVoiceRtcActive);

  return (
    <>
      <StellaBubbleTrigger workingCount={activity.workingEntries.length} needsYouCount={activity.needsYouCount} voiceActive={voiceActive} />
      <StellaBubblePopover activity={activity} />
    </>
  );
});
