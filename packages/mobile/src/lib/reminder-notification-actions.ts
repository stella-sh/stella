import { Platform } from "react-native";
import * as Notifications from "expo-notifications";
import {
  REMINDER_ACTION_DONE,
  REMINDER_ACTION_SNOOZE,
  REMINDER_PUSH_CATEGORY,
  parseReminderPushData,
  type ReminderPushData,
} from "@stella/contracts/reminders";
import { i18nFallback } from "../i18n";
import {
  claimNotificationAction,
  completeNotificationAction,
  releaseNotificationAction,
} from "./notification-action-claims";
import {
  drainReminderOutbox,
  enqueueReminderAction,
  reminderOutboxKey,
  sendReminderAction,
  type ReminderOutboxEntry,
} from "./reminder-action-outbox";

export const isReminderActionId = (actionIdentifier: string): boolean =>
  actionIdentifier === REMINDER_ACTION_DONE || actionIdentifier === REMINDER_ACTION_SNOOZE;

const failureIdentifier = (fireId: string): string => `reminder:${fireId}:failed`;

const dismissReminderNotifications = async (fireId: string): Promise<void> => {
  const presented = await Notifications.getPresentedNotificationsAsync().catch(() => []);
  await Promise.all(
    presented
      .filter((notification) => parseReminderPushData(notification.request.content.data)?.fireId === fireId)
      .map((notification) =>
        Notifications.dismissNotificationAsync(notification.request.identifier).catch(() => undefined),
      ),
  );
};

/** The tap is queued and will be sent when Stella is reachable; until then the user can see it and tap again. */
const presentReminderFailure = async (reminder: ReminderPushData): Promise<void> => {
  await Notifications.scheduleNotificationAsync({
    identifier: failureIdentifier(reminder.fireId),
    content: {
      title: i18nFallback.t("reminders.title"),
      body: i18nFallback.t("reminders.failed"),
      data: { ...reminder },
      categoryIdentifier: REMINDER_PUSH_CATEGORY,
    },
    trigger: Platform.OS === "android" ? { channelId: "default" } : null,
  }).catch(() => undefined);
};

const settle = async (entry: ReminderOutboxEntry): Promise<void> => {
  completeNotificationAction(entry.key);
  await dismissReminderNotifications(entry.fireId);
};

export const handleReminderActionResponse = async (
  response: Pick<Notifications.NotificationResponse, "actionIdentifier" | "notification">,
): Promise<boolean> => {
  const action = response.actionIdentifier;
  if (!isReminderActionId(action)) return false;
  const request = response.notification.request;
  const reminder = parseReminderPushData(request.content.data);
  if (!reminder) return false;
  const kind = action === REMINDER_ACTION_DONE ? "done" : "snooze";
  if (!claimNotificationAction(reminderOutboxKey(reminder.fireId, kind))) return true;
  // Written before the request goes out, so a tap the network or the OS cuts short is sent on the next drain.
  const entry = enqueueReminderAction(reminder.fireId, kind);
  const outcome = await sendReminderAction(entry);
  if (outcome === "retry") {
    releaseNotificationAction(entry.key);
    await Notifications.dismissNotificationAsync(request.identifier).catch(() => undefined);
    await presentReminderFailure(reminder);
    return true;
  }
  await settle(entry);
  return true;
};

/** Sends queued taps (on start, on returning to the foreground, and from the Android background task). */
export const flushReminderActions = async (): Promise<void> => {
  const settled = await drainReminderOutbox().catch(() => []);
  for (const entry of settled) await settle(entry);
};
