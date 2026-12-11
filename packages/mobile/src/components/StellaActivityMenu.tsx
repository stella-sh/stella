import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from "react-native";
import Animated, { Easing, runOnJS, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ACTIVITY_INDICATOR_MENU_MAX_ROWS } from "@stella/contracts/activity-indicator";
import { currentStepText, plainLine, stepOutcomeShown, type TaskStep } from "@stella/contracts/backend/activity";
import { AgentActivityRow } from "./AgentActivityRow";
import { StatusGlyph, type StatusGlyphKind } from "./StatusGlyph";
import { Icon } from "./Icon";
import { Text } from "./Text";
import { TopSheet } from "./TopSheet";
import { TOP_BAR_BAR_HEIGHT } from "./AppBackdrop";
import type { Colors } from "../theme/colors";
import { useColors } from "../theme/theme-context";
import { fonts } from "../theme/fonts";
import { useActivityTasks } from "../lib/use-activity-tasks";
import { requestReplyFocus } from "../lib/reply-focus-request";
import type { MobileTask } from "../types";

type Styles = ReturnType<typeof makeStyles>;

const REVEAL_MS = 240;
const REVEAL_TIMING = { duration: REVEAL_MS, easing: Easing.out(Easing.cubic) };

/**
 * Unfolds or folds what it holds by easing its own height (and fading it), so the rows below and the
 * content-sized sheet move with it frame by frame: nothing draws over a neighbour while it opens, and
 * nothing is cut off by the sheet while it closes. Open and at rest it lays out naturally (so it shows
 * from the first frame and grows with its content); it stays mounted until it has folded away.
 */
function Reveal({ open, children, style }: { open: boolean; children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const [mounted, setMounted] = useState(open);
  const [settled, setSettled] = useState(open);
  const height = useSharedValue(0);
  const shown = useSharedValue(open ? 1 : 0);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    setSettled(false);
    if (open) setMounted(true);
    shown.value = withTiming(open ? 1 : 0, REVEAL_TIMING, (finished) => {
      if (!finished) return;
      if (open) runOnJS(setSettled)(true);
      else runOnJS(setMounted)(false);
    });
  }, [open, shown]);
  const fold = useAnimatedStyle(() => ({ height: height.value * shown.value, opacity: shown.value }));
  const measure = (e: LayoutChangeEvent) => {
    height.value = e.nativeEvent.layout.height;
  };
  if (!mounted) return null;
  if (settled && open) {
    return (
      <View style={style} onLayout={measure}>
        {children}
      </View>
    );
  }
  return (
    <Animated.View style={[revealStyles.fold, fold]} pointerEvents={open ? "auto" : "none"} accessibilityElementsHidden={!open} importantForAccessibility={open ? "auto" : "no-hide-descendants"}>
      <View style={[revealStyles.measure, style]} onLayout={measure}>
        {children}
      </View>
    </Animated.View>
  );
}

const revealStyles = StyleSheet.create({
  fold: { overflow: "hidden" },
  // Laid out at its natural height whatever the fold's height is, so it can be measured.
  measure: { position: "absolute", top: 0, left: 0, right: 0 },
});

const STEP_GLYPH: Record<TaskStep["status"], StatusGlyphKind> = {
  done: "done",
  in_progress: "working",
  pending: "pending",
  skipped: "skipped",
};

/** A task's checklist; a done step's outcome shows only when it adds to the step. */
function StepList({ steps, styles, colors }: { steps: readonly TaskStep[]; styles: Styles; colors: Colors }) {
  return (
    <View style={styles.steps}>
      {steps.map((step) => {
        const running = step.status === "in_progress";
        const quiet = step.status === "pending" || step.status === "skipped";
        const outcome = step.status === "done" ? stepOutcomeShown(step) : undefined;
        return (
          <View key={step.key} style={styles.step}>
            <View style={styles.stepIcon}>
              <StatusGlyph
                kind={STEP_GLYPH[step.status]}
                size={running ? 13 : step.status === "done" ? 12.5 : 12}
                color={running ? colors.accent : colors.textMuted}
                opacity={quiet ? 0.55 : step.status === "done" ? 0.9 : 1}
              />
            </View>
            <View style={styles.stepBody}>
              <Text style={[styles.stepText, running && styles.stepTextNow, quiet && styles.quiet]} numberOfLines={2}>
                {plainLine(running && step.activeForm ? step.activeForm : step.subject)}
              </Text>
              {outcome ? (
                <Text style={styles.meta} numberOfLines={2}>
                  {outcome}
                </Text>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

/** Whether a line already shows in these checklists (a step, its running form or its outcome). */
const inChecklists = (line: string, lists: readonly { steps: readonly TaskStep[] }[]): boolean =>
  lists.some((list) => list.steps.some((step) => [step.subject, step.activeForm, step.outcome].some((text) => text !== undefined && plainLine(text) === line)));

/** A down chevron that turns up as what it unfolds opens. */
function Chevron({ open, size = 13, colors }: { open: boolean; size?: number; colors: Colors }) {
  const turn = useSharedValue(open ? 1 : 0);
  useEffect(() => {
    turn.value = withTiming(open ? 1 : 0, REVEAL_TIMING);
  }, [open, turn]);
  const style = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.value * 180}deg` }] }));
  return (
    <Animated.View style={style}>
      <Icon name="chevron-down" size={size} color={colors.textMuted} weight="regular" />
    </Animated.View>
  );
}

/**
 * One running task in the sheet: its title and the step it's on. A tap opens it in focus; its
 * checklist unfolds from the chevron at the row's end.
 */
function SheetRow({
  title,
  line,
  icon,
  checklists,
  open,
  onToggle,
  onOpen,
  styles,
  colors,
}: {
  title: string;
  line?: string;
  icon: ReactNode;
  checklists: readonly { id: string; steps: readonly TaskStep[] }[];
  open: boolean;
  onToggle: () => void;
  onOpen?: () => void;
  styles: Styles;
  colors: Colors;
}) {
  const expandable = checklists.length > 0;
  const lineShown = Boolean(line) && !(open && line && inChecklists(line, checklists));
  // With nowhere to open, a tap on the row unfolds its checklist like the chevron does.
  const press = onOpen ?? (expandable ? onToggle : undefined);
  return (
    <View>
      <View style={styles.rowWrap}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={title}
          accessibilityState={expandable && !onOpen ? { expanded: open } : undefined}
          disabled={!press}
          onPress={press}
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          <View style={styles.rowIcon}>{icon}</View>
          <View style={styles.rowBody}>
            <Text style={styles.title} numberOfLines={1}>
              {title}
            </Text>
            {line ? (
              <Reveal open={lineShown}>
                <Text style={styles.meta} numberOfLines={1}>
                  {line}
                </Text>
              </Reveal>
            ) : null}
          </View>
          {expandable ? <View style={styles.trailing} /> : null}
        </Pressable>
        {expandable ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${title} — ${open ? "collapse" : "expand"}`}
            accessibilityState={{ expanded: open }}
            hitSlop={12}
            onPress={onToggle}
            style={({ pressed }) => [styles.chevronButton, pressed && styles.pressed]}
          >
            <Chevron open={open} colors={colors} />
          </Pressable>
        ) : null}
      </View>
      {expandable ? (
        <Reveal open={open} style={styles.detail}>
          {checklists.map((entry) => (
            <StepList key={entry.id} steps={entry.steps} styles={styles} colors={colors} />
          ))}
        </Reveal>
      ) : null}
    </View>
  );
}

function TaskLine({ task, steps, onPress, styles, colors }: { task: MobileTask; steps?: readonly TaskStep[]; onPress: () => void; styles: Styles; colors: Colors }) {
  const [open, setOpen] = useState(false);
  if (!steps?.length) return <AgentActivityRow title={task.title} lifecycleStatus="running" working roomy colors={colors} onPress={onPress} />;
  return (
    <SheetRow
      title={task.title}
      line={currentStepText(steps)}
      icon={<StatusGlyph kind="working" size={14} color={colors.textStrong} />}
      checklists={[{ id: task.id, steps }]}
      open={open}
      onToggle={() => setOpen((prev) => !prev)}
      onOpen={onPress}
      styles={styles}
      colors={colors}
    />
  );
}

/** The open conversation's running tasks, each with its step checklist; it closes once none is left. */
export function StellaActivityMenu({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const { conversationId, running } = useActivityTasks();
  const shown = running.slice(0, ACTIVITY_INDICATOR_MENU_MAX_ROWS);
  const empty = running.length === 0;
  useEffect(() => {
    if (visible && empty) onClose();
  }, [visible, empty, onClose]);
  const focusTask = useCallback(
    (task: MobileTask) => {
      if (!conversationId) return;
      requestReplyFocus({ conversationId, title: task.title, threadId: task.id });
      onClose();
    },
    [conversationId, onClose],
  );

  return (
    <TopSheet visible={visible} onClose={onClose} contentSized glass>
      <View style={[styles.sheet, { paddingTop: insets.top + TOP_BAR_BAR_HEIGHT }]}>
        <ScrollView style={styles.list} contentContainerStyle={styles.listContent} showsVerticalScrollIndicator={false} showsHorizontalScrollIndicator={false}>
          {shown.map(({ task, steps }) => (
            <TaskLine key={task.id} task={task} steps={steps} onPress={() => focusTask(task)} styles={styles} colors={colors} />
          ))}
        </ScrollView>
      </View>
    </TopSheet>
  );
}

const makeStyles = (colors: Colors) =>
  StyleSheet.create({
    // The sheet and its list shrink to the TopSheet's max height (views keep their content's height
    // unless told to), so a long list scrolls inside the list instead of running off the sheet.
    sheet: {
      flexShrink: 1,
      minHeight: 0,
      gap: 10,
      paddingBottom: 18,
      paddingHorizontal: 18,
    },
    list: {
      flexGrow: 0,
      flexShrink: 1,
    },
    listContent: {
      gap: 3,
      paddingVertical: 4,
    },
    rowWrap: {
      position: "relative",
    },
    row: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 11,
      paddingVertical: 6,
    },
    pressed: {
      opacity: 0.72,
    },
    rowIcon: {
      width: 16,
      height: 21,
      alignItems: "center",
      justifyContent: "center",
    },
    rowBody: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    title: {
      color: colors.textStrong,
      fontFamily: fonts.sans.medium,
      fontSize: 15.5,
      lineHeight: 21,
      letterSpacing: -0.15,
    },
    meta: {
      color: colors.textMuted,
      fontFamily: fonts.sans.regular,
      fontSize: 13,
      lineHeight: 17.5,
    },
    trailing: {
      width: 22,
      height: 21,
    },
    chevronButton: {
      position: "absolute",
      right: 0,
      top: 6,
      width: 22,
      height: 21,
      alignItems: "center",
      justifyContent: "center",
      opacity: 0.55,
    },
    detail: {
      gap: 10,
      paddingLeft: 27,
      paddingTop: 2,
      paddingBottom: 6,
    },
    steps: {
      gap: 6,
    },
    step: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 9,
    },
    stepIcon: {
      width: 14,
      height: 19,
      alignItems: "center",
      justifyContent: "center",
    },
    stepBody: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    stepText: {
      color: colors.textBase,
      fontFamily: fonts.sans.regular,
      fontSize: 14,
      lineHeight: 19,
    },
    stepTextNow: {
      color: colors.textStrong,
      fontFamily: fonts.sans.medium,
    },
    quiet: {
      color: colors.textMuted,
    },
  });
