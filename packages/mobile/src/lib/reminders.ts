import { useMemo } from "react";
import * as Crypto from "expo-crypto";
import {
  REMINDER_DEFAULT_SNOOZE_MINUTES,
  type ReminderActionResult,
  type ReminderFire,
} from "@stella/contracts/reminders";
import { getBackendClient, useBackendView } from "./backend";

export const useReminderFires = (
  enabled: boolean,
): ReadonlyMap<string, ReminderFire> | undefined => {
  const fires = useBackendView("schedules.reminders", enabled ? {} : "skip").value;
  return useMemo(
    () => (fires ? new Map(fires.map((fire) => [fire.fireId, fire])) : undefined),
    [fires],
  );
};

/** Every action carries a request id and its tap time, so a resend replays instead of applying twice. */
export type ReminderActionRequest = { requestId: string; tappedAt: number };

export const newReminderActionRequest = (): ReminderActionRequest => ({
  requestId: Crypto.randomUUID(),
  tappedAt: Date.now(),
});

export const markReminderDone = (
  fireId: string,
  request: ReminderActionRequest = newReminderActionRequest(),
): Promise<ReminderActionResult> =>
  getBackendClient().call("schedules.reminderDone", { fireId, ...request });

export const snoozeReminder = (
  fireId: string,
  minutes: number = REMINDER_DEFAULT_SNOOZE_MINUTES,
  request: ReminderActionRequest = newReminderActionRequest(),
): Promise<ReminderActionResult> =>
  getBackendClient().call("schedules.reminderSnooze", {
    fireId,
    minutes: Math.max(1, Math.round(minutes)),
    ...request,
  });
