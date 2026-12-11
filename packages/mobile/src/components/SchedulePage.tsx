import {
  LegendList,
  type LegendListRef,
  type LegendListRenderItemProps,
} from "@legendapp/list/react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from "react-native";
import { Text } from "./Text";
import * as Clipboard from "expo-clipboard";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { describeScheduleTiming, summarizeRunError } from "@stella/contracts/schedule-format";
import { scheduleTimingText } from "@stella/contracts/schedule-notice";
import {
  describeEventSource,
  describeWebhookVerify,
  isEventIdle,
} from "@stella/contracts/schedule-triggers";
import { useLocale, useT, useTPlural } from "../i18n";
import {
  scheduleCadence,
  scheduleRowBadge,
  useMobileSchedules,
  useScheduleAction,
  type MobileSchedule,
  type MobileScheduleAction,
} from "../lib/schedules";
import { parseStoredSchedule } from "../lib/schedule-format";
import { notifySuccess, tapLight } from "../lib/haptics";
import { timeOfDay, upcomingSection } from "../lib/list-sections";
import { CONTENT_MAX_FONT_SCALE } from "../lib/font-scale";
import { authClient } from "../lib/auth-client";
import { startChatWith } from "../lib/ask-stella";
import { useTabBottomInset } from "../lib/bottom-bar";
import { useColors } from "../theme/theme-context";
import { EmptyState } from "./EmptyState";
import { useAiryList } from "./airy-list";
import { ScheduleRow } from "./schedule-rows";

export function SchedulePage() {
  const colors = useColors();
  const t = useT();
  const tPlural = useTPlural();
  const locale = useLocale();
  const styles = useMemo(() => makeStyles(), []);
  const router = useRouter();
  const { focus } = useLocalSearchParams<{ focus?: string }>();
  const listRef = useRef<LegendListRef>(null);
  const [highlightKey, setHighlightKey] = useState<string | null>(null);
  const focusedRef = useRef<string | null>(null);
  const rowStyles = useAiryList();
  const bottomInset = useTabBottomInset();
  const session = authClient.useSession();
  const owner = session.data?.user.id;
  const signedIn = Boolean(owner);

  const loaded = useMobileSchedules(owner);
  const schedules = loaded ?? EMPTY;
  const loading = signedIn && loaded === undefined;
  const runAction = useScheduleAction();
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const applyAction = useCallback(
    async (schedule: MobileSchedule, action: MobileScheduleAction) => {
      setBusyKey(`${schedule.kind}:${schedule.id}`);
      try {
        await runAction(action, schedule);
      } catch (e) {
        Alert.alert(
          t("mobile.activityHub.schedule.alertTitle"),
          e instanceof Error
            ? e.message
            : t("mobile.activityHub.schedule.actionFailed"),
        );
      } finally {
        setBusyKey(null);
      }
    },
    [runAction, t],
  );

  const onAction = useCallback(
    (schedule: MobileSchedule, action: MobileScheduleAction) => {
      if (busyKey) return;
      if (action === "remove") {
        Alert.alert(
          t("mobile.activityHub.schedule.deleteSchedule"),
          t("mobile.activityHub.schedule.deleteConfirm", {
            title: schedule.title,
          }),
          [
            { text: t("mobile.common.cancel"), style: "cancel" },
            {
              text: t("mobile.common.delete"),
              style: "destructive",
              onPress: () => {
                void applyAction(schedule, action);
              },
            },
          ],
        );
        return;
      }
      void applyAction(schedule, action);
    },
    [busyKey, applyAction, t],
  );

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    setNowMs(Date.now());
  }, [schedules]);
  useFocusEffect(
    useCallback(() => {
      setNowMs(Date.now());
    }, []),
  );

  const whenOf = useCallback(
    (schedule: MobileSchedule): string => {
      if (schedule.waitingSinceMs !== undefined) return t("schedule.waiting");
      if (schedule.on) {
        const trigger = describeEventSource(schedule.on);
        return schedule.enabled && !isEventIdle(schedule.nextRunAtMs)
          ? `${timeOfDay(schedule.nextRunAtMs)} · ${trigger}`
          : trigger;
      }
      const stored = schedule.scheduleJson
        ? parseStoredSchedule(schedule.scheduleJson)
        : null;
      const time = timeOfDay(schedule.nextRunAtMs);
      if (!stored || stored.kind === "at") return schedule.enabled ? time : "";
      const cadence = scheduleTimingText(
        describeScheduleTiming(stored, {
          nowMs,
          nextRunAtMs: schedule.nextRunAtMs,
          ...(schedule.zone ? { zone: schedule.zone } : {}),
        }),
        { t, tPlural, locale },
      );
      return stored.kind === "every" && schedule.enabled
        ? `${time} · ${cadence}`
        : cadence;
    },
    [locale, nowMs, t, tPlural],
  );

  // An agent's own follow-ups (a task's timer to retry or check back on its work) sit apart, folded until opened.
  const [agentsOpen, setAgentsOpen] = useState(false);
  const items = useMemo<ListItem[]>(() => {
    const own = schedules.filter((schedule) => !schedule.agentFollowUp);
    const agents = schedules
      .filter((schedule) => schedule.agentFollowUp)
      .sort((a, b) => (a.enabled === b.enabled ? a.nextRunAtMs - b.nextRunAtMs : a.enabled ? -1 : 1));
    const active = own
      .filter((schedule) => schedule.enabled)
      .sort((a, b) => a.nextRunAtMs - b.nextRunAtMs);
    const paused = own.filter((schedule) => !schedule.enabled);
    const out: ListItem[] = [];
    let previous: string | null = null;
    for (const schedule of active) {
      if (!schedule.on || !isEventIdle(schedule.nextRunAtMs)) continue;
      out.push({
        kind: "schedule",
        key: `${schedule.kind}:${schedule.id}`,
        schedule,
        when: whenOf(schedule),
      });
    }
    for (const schedule of active) {
      if (schedule.on && isEventIdle(schedule.nextRunAtMs)) continue;
      const section = upcomingSection(schedule.nextRunAtMs, nowMs, t);
      if (section.key !== previous) {
        out.push({
          kind: "section",
          key: `section:${section.key}`,
          label: section.label,
          first: out.length === 0,
        });
        previous = section.key;
      }
      out.push({
        kind: "schedule",
        key: `${schedule.kind}:${schedule.id}`,
        schedule,
        when: whenOf(schedule),
      });
    }
    if (paused.length > 0) {
      out.push({
        kind: "section",
        key: "section:paused",
        label: t("mobile.activityHub.schedule.paused"),
        first: out.length === 0,
      });
      for (const schedule of paused) {
        out.push({
          kind: "schedule",
          key: `${schedule.kind}:${schedule.id}`,
          schedule,
          when: whenOf(schedule),
        });
      }
    }
    if (agents.length > 0) {
      out.push({
        kind: "agents",
        key: "section:agents",
        label: `${t("schedule.agentFollowUps")} · ${agents.length}`,
        first: out.length === 0,
      });
      if (agentsOpen) {
        for (const schedule of agents) {
          out.push({
            kind: "schedule",
            key: `${schedule.kind}:${schedule.id}`,
            schedule,
            when: whenOf(schedule),
          });
        }
      }
    }
    return out;
  }, [agentsOpen, nowMs, schedules, t, whenOf]);

  useEffect(() => {
    if (!focus) {
      focusedRef.current = null;
      return;
    }
    if (focusedRef.current === focus) return;
    if (!agentsOpen && schedules.some((schedule) => schedule.agentFollowUp && schedule.id === focus)) {
      setAgentsOpen(true);
      return;
    }
    const index = items.findIndex(
      (item) => item.kind === "schedule" && item.schedule.id === focus,
    );
    if (index < 0) return;
    focusedRef.current = focus;
    router.setParams({ focus: undefined });
    const key = items[index]!.key;
    setHighlightKey(key);
    setTimeout(() => {
      void listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.4 });
    }, 50);
  }, [agentsOpen, focus, items, router, schedules]);

  useEffect(() => {
    if (!highlightKey) return;
    const clear = setTimeout(() => setHighlightKey(null), 2_400);
    return () => clearTimeout(clear);
  }, [highlightKey]);

  const editSchedule = useCallback(
    (schedule: MobileSchedule) =>
      startChatWith(
        router,
        t("mobile.activityHub.schedule.editPrompt", { title: schedule.title }),
      ),
    [router, t],
  );

  const openActions = useCallback(
    (schedule: MobileSchedule) => {
      tapLight();
      const cadence =
        scheduleCadence(schedule) ||
        t("mobile.activityHub.schedule.customCadence");
      const badge = scheduleRowBadge(schedule, nowMs);
      const webhook = schedule.on?.source === "webhook" ? schedule.on : null;
      const message = [
        [
          cadence,
          badge.kind === "paused"
            ? t("mobile.activityHub.schedule.paused")
            : schedule.waitingSinceMs !== undefined
              ? t("schedule.waiting")
              : badge.label
                ? t("mobile.activityHub.schedule.next", { when: badge.label })
                : null,
        ]
          .filter(Boolean)
          .join(" · "),
        webhook?.verify ? describeWebhookVerify(webhook.verify) : null,
        schedule.lastError
          ? t("mobile.activityHub.schedule.lastRunFailed", {
              error: summarizeRunError(schedule.lastError),
            })
          : null,
      ]
        .filter(Boolean)
        .join("\n");
      if (schedule.kind !== "cron") {
        Alert.alert(schedule.title, message);
        return;
      }
      const toggle: MobileScheduleAction = schedule.enabled ? "pause" : "resume";
      const toggleLabel = schedule.enabled
        ? t("mobile.activityHub.schedule.pauseSchedule")
        : t("mobile.activityHub.schedule.resumeSchedule");
      const editLabel = t("schedule.edit.title");
      const deleteLabel = t("mobile.activityHub.schedule.deleteSchedule");
      const hookUrl = webhook?.url;
      const copyLink = hookUrl
        ? {
            label: t("contextMenu.copyLink"),
            run: () =>
              void Clipboard.setStringAsync(hookUrl).then((ok) => {
                if (ok) notifySuccess();
              }),
          }
        : null;
      if (Platform.OS === "ios") {
        const actions = [
          ...(copyLink ? [copyLink] : []),
          { label: toggleLabel, run: () => onAction(schedule, toggle) },
          { label: editLabel, run: () => editSchedule(schedule) },
          { label: deleteLabel, run: () => onAction(schedule, "remove") },
        ];
        ActionSheetIOS.showActionSheetWithOptions(
          {
            title: schedule.title,
            message,
            options: [...actions.map((action) => action.label), t("mobile.common.cancel")],
            destructiveButtonIndex: actions.length - 1,
            cancelButtonIndex: actions.length,
          },
          (index) => actions[index]?.run(),
        );
        return;
      }
      // An Android alert holds three buttons: a webhook's link takes the place of Edit, which only opens a chat.
      Alert.alert(
        schedule.title,
        message,
        [
          { text: toggleLabel, onPress: () => onAction(schedule, toggle) },
          copyLink
            ? { text: copyLink.label, onPress: copyLink.run }
            : { text: editLabel, onPress: () => editSchedule(schedule) },
          {
            text: deleteLabel,
            style: "destructive",
            onPress: () => onAction(schedule, "remove"),
          },
        ],
        { cancelable: true },
      );
    },
    [editSchedule, nowMs, onAction, t],
  );

  const renderBody = () => {
    if (!signedIn) {
      return (
        <EmptyState motif="schedule" message={t("mobile.sidebar.signedOutHint")} />
      );
    }
    if (loading) {
      return (
        <View style={[styles.centered, { paddingBottom: bottomInset }]}>
          <ActivityIndicator color={colors.textMuted} />
        </View>
      );
    }
    if (schedules.length === 0) {
      return (
        <EmptyState
          motif="schedule"
          message={t("mobile.activityHub.schedule.empty")}
          action={{
            label: t("mobile.activityHub.schedule.emptyAction"),
            onPress: () =>
              startChatWith(
                router,
                t("mobile.activityHub.schedule.emptyActionPrompt"),
              ),
          }}
        />
      );
    }
    return (
      <LegendList<ListItem>
        ref={listRef}
        style={styles.list}
        contentContainerStyle={{ paddingBottom: bottomInset + 24 }}
        data={items}
        keyExtractor={(item) => item.key}
        getItemType={(item) => item.kind}
        renderItem={({ item }: LegendListRenderItemProps<ListItem>) =>
          item.kind === "section" ? (
            <Text
              style={[rowStyles.section, item.first && rowStyles.sectionFirst]}
              numberOfLines={1}
              maxFontSizeMultiplier={CONTENT_MAX_FONT_SCALE}
              accessibilityRole="header"
            >
              {item.label}
            </Text>
          ) : item.kind === "agents" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: agentsOpen }}
              onPress={() => {
                tapLight();
                setAgentsOpen((open) => !open);
              }}
            >
              <Text
                style={[rowStyles.section, item.first && rowStyles.sectionFirst]}
                numberOfLines={1}
                maxFontSizeMultiplier={CONTENT_MAX_FONT_SCALE}
              >
                {`${item.label}  ${agentsOpen ? "−" : "+"}`}
              </Text>
            </Pressable>
          ) : (
            <ScheduleRow
              schedule={item.schedule}
              when={item.when}
              failed={
                item.schedule.lastError
                  ? t("mobile.activityHub.task.failed")
                  : null
              }
              busy={busyKey === item.key}
              highlighted={highlightKey === item.key}
              styles={rowStyles}
              onPress={openActions}
            />
          )
        }
        extraData={`${busyKey ?? ""}|${highlightKey ?? ""}|${agentsOpen ? 1 : 0}`}
        showsVerticalScrollIndicator={false}
        estimatedItemSize={64}
        recycleItems
      />
    );
  };

  return <View style={styles.root}>{renderBody()}</View>;
}

const EMPTY: MobileSchedule[] = [];

type ListItem =
  | { kind: "section"; key: string; label: string; first: boolean }
  | { kind: "agents"; key: string; label: string; first: boolean }
  | {
      kind: "schedule";
      key: string;
      schedule: MobileSchedule;
      when: string;
    };

const makeStyles = () =>
  StyleSheet.create({
    root: {
      flex: 1,
      minHeight: 0,
    },
    list: {
      flex: 1,
    },
    centered: {
      alignItems: "center",
      flex: 1,
      justifyContent: "center",
    },
  });
