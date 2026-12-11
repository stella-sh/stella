// The demo's timings, as the old DOM desktop app (packages/desktop-ui, since removed) had them;
// the website demo keeps that look, so the source paths below are where they were.
export const APP_TIMING = {
  /** INLINE_WORKING_INDICATOR_SHOW_DELAY_MS in desktop-ui/src/features/chat/working-indicator-state.ts */
  indicatorShowDelayMs: 300,
  /** INLINE_WORKING_INDICATOR_MIN_VISIBLE_MS in desktop-ui/src/features/chat/working-indicator-state.ts */
  indicatorMinVisibleMs: 2000,
  /** WORKING_INDICATOR_POSE_ROTATE_MS in desktop-ui/src/features/chat/working-indicator-state.ts */
  indicatorPoseRotateMs: 6000,
  /** ENTER_ANIMATION_MS in desktop-ui/src/app/chat/InlineWorkingIndicator.tsx */
  indicatorEnterMs: 320,
  /** EXIT_ANIMATION_MS in desktop-ui/src/app/chat/InlineWorkingIndicator.tsx */
  indicatorExitMs: 240,
  /** HANDOFF_WAIT_MS in desktop-ui/src/app/chat/reply-handoff.ts */
  handoffWaitMs: 600,
  /** RUN_END_WAIT_MS in desktop-ui/src/app/chat/reply-handoff.ts */
  runEndWaitMs: 80,
  /** FOLLOW_LERP_FACTOR in desktop-ui/src/shell/use-chat-scroll-management.ts */
  followLerp: 0.12,
  /** MARK_SIZE_PX in desktop-ui/src/shell/ShellTopBarActivity.tsx */
  activityMarkSize: 22,
  /** LABEL_SHIMMER_MS in desktop-ui/src/shell/ShellTopBarActivity.tsx */
  activityLabelShimmerMs: 1900,
  /** INDICATOR_MARK_SIZE_PX in desktop-ui/src/app/chat/WorkingIndicator.tsx */
  indicatorMarkSize: 24,
  /** ROW_GAP in desktop-ui/src/app/chat/ChatTimeline.tsx */
  rowGap: 20,
  /** ASSISTANT_RUN_GAP in desktop-ui/src/app/chat/ChatTimeline.tsx */
  assistantRunGap: 6,
  /** USER_RUN_GAP in desktop-ui/src/app/chat/ChatTimeline.tsx */
  userRunGap: 8,
  /** expandedRadiusPx in desktop-ui/src/shared/hooks/use-animated-composer-shell.ts */
  composerExpandedRadiusPx: 20,
  /** updateComposerTextareaExpansion in desktop-ui/src/shared/hooks/use-animated-composer-shell.ts: the one-line pill holds a field this tall */
  composerPillMaxPx: 44,
} as const;

/** FULL_CHAT_CONTENT_STYLE in desktop-ui/src/app/chat/ChatColumn.tsx */
export const APP_COLUMN = {
    maxWidthRem: 50,
    paddingLeft: 24,
    paddingRight: 24,
    paddingTop: 112,
    paddingBottom: 28,
} as const;

/** app.chat.composer.placeholder.default in desktop-ui/src/shared/i18n/locales/en.json */
export const APP_COMPOSER_PLACEHOLDER = "Do anything";
