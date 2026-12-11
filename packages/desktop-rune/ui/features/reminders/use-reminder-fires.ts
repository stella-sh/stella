import { useMemo } from "react";
import {
  REMINDER_DEFAULT_SNOOZE_MINUTES,
  type ReminderActionResult,
  type ReminderFire,
} from "@stella/contracts/reminders";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendView } from "@/platform/backend/use-backend-view";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";

export const useReminderFires = (): ReadonlyMap<string, ReminderFire> | undefined => {
  const { hasConnectedAccount } = useAuthSessionState();
  const fires = useBackendView(
    "schedules.reminders",
    hasConnectedAccount ? {} : "skip",
  ).value;
  return useMemo(
    () => (fires ? new Map(fires.map((fire) => [fire.fireId, fire])) : undefined),
    [fires],
  );
};

/** Each tap gets its own request id and tap time, so a client retry replays instead of applying twice. */
const reminderActionRequest = () => ({ requestId: crypto.randomUUID(), tappedAt: Date.now() });

export const markReminderDone = (fireId: string): Promise<ReminderActionResult> =>
  backendClient.call("schedules.reminderDone", { fireId, ...reminderActionRequest() });

export const snoozeReminder = (
  fireId: string,
  minutes: number = REMINDER_DEFAULT_SNOOZE_MINUTES,
): Promise<ReminderActionResult> =>
  backendClient.call("schedules.reminderSnooze", {
    fireId,
    minutes: Math.max(1, Math.round(minutes)),
    ...reminderActionRequest(),
  });
