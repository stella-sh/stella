import { BackendRequestError } from "@stella/contracts/backend/client";
import {
  REMINDER_DEFAULT_SNOOZE_MINUTES,
  REMINDER_MAX_SNOOZE_MINUTES,
} from "@stella/contracts/reminders";
import * as SecureStore from "./secure-store";
import {
  markReminderDone,
  newReminderActionRequest,
  snoozeReminder,
} from "./reminders";

/**
 * Done and Snooze taps on a reminder notification are written here before they are sent, and stay until the
 * server has answered, so a tap made offline (or one whose app was suspended mid-send) is sent later rather than
 * lost. The server keys each one by its request id and tap time, so sending it again is safe.
 */
export type ReminderOutboxAction = "done" | "snooze";

export type ReminderOutboxEntry = {
  key: string;
  fireId: string;
  action: ReminderOutboxAction;
  minutes: number;
  requestId: string;
  tappedAt: number;
};

export type ReminderSendOutcome = "sent" | "gone" | "retry";

const OUTBOX_KEY = "stella-reminder_action_outbox";
const MAX_ENTRIES = 32;
/** The server only honours a tap's time this far back; an older one would act on a reminder long since moved on. */
const MAX_AGE_MS = REMINDER_MAX_SNOOZE_MINUTES * 60_000;

const isEntry = (value: unknown): value is ReminderOutboxEntry => {
  if (!value || typeof value !== "object") return false;
  const raw = value as Record<string, unknown>;
  return (
    typeof raw.key === "string" &&
    typeof raw.fireId === "string" &&
    (raw.action === "done" || raw.action === "snooze") &&
    typeof raw.minutes === "number" &&
    typeof raw.requestId === "string" &&
    typeof raw.tappedAt === "number"
  );
};

const readOutbox = (): ReminderOutboxEntry[] => {
  try {
    const parsed: unknown = JSON.parse(SecureStore.getItem(OUTBOX_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter(isEntry) : [];
  } catch {
    return [];
  }
};

const writeOutbox = (entries: readonly ReminderOutboxEntry[]): void => {
  try {
    SecureStore.setItem(OUTBOX_KEY, JSON.stringify(entries.slice(-MAX_ENTRIES)));
  } catch {
    return;
  }
};

export const reminderOutboxKey = (fireId: string, action: ReminderOutboxAction): string =>
  `reminder:${fireId}:${action}`;

/** Queues a tap, or returns the one already queued for the same reminder and action so its request id is reused. */
export const enqueueReminderAction = (
  fireId: string,
  action: ReminderOutboxAction,
  minutes: number = REMINDER_DEFAULT_SNOOZE_MINUTES,
): ReminderOutboxEntry => {
  const key = reminderOutboxKey(fireId, action);
  const entries = readOutbox();
  const existing = entries.find((entry) => entry.key === key);
  if (existing) return existing;
  const entry: ReminderOutboxEntry = { key, fireId, action, minutes, ...newReminderActionRequest() };
  writeOutbox([...entries, entry]);
  return entry;
};

const removeEntry = (key: string, requestId: string): void => {
  const entries = readOutbox();
  const kept = entries.filter((entry) => !(entry.key === key && entry.requestId === requestId));
  if (kept.length !== entries.length) writeOutbox(kept);
};

/** A refusal the server will repeat forever: the reminder is gone, or the request itself is wrong. */
const isPermanent = (error: unknown): boolean =>
  error instanceof BackendRequestError &&
  (error.code === "NOT_FOUND" || error.code === "BAD_REQUEST" || error.code === "CONFLICT");

export const sendReminderAction = async (entry: ReminderOutboxEntry): Promise<ReminderSendOutcome> => {
  if (Date.now() - entry.tappedAt > MAX_AGE_MS) {
    removeEntry(entry.key, entry.requestId);
    return "gone";
  }
  const request = { requestId: entry.requestId, tappedAt: entry.tappedAt };
  try {
    if (entry.action === "done") await markReminderDone(entry.fireId, request);
    else await snoozeReminder(entry.fireId, entry.minutes, request);
  } catch (error) {
    if (!isPermanent(error)) return "retry";
    removeEntry(entry.key, entry.requestId);
    return "gone";
  }
  removeEntry(entry.key, entry.requestId);
  return "sent";
};

let draining: Promise<ReminderOutboxEntry[]> | null = null;

/** Sends every queued tap once; returns the ones that reached the server (applied, replayed or stale). */
export const drainReminderOutbox = (): Promise<ReminderOutboxEntry[]> => {
  if (draining) return draining;
  draining = (async () => {
    const settled: ReminderOutboxEntry[] = [];
    for (const entry of readOutbox()) {
      if ((await sendReminderAction(entry)) !== "retry") settled.push(entry);
    }
    return settled;
  })().finally(() => {
    draining = null;
  });
  return draining;
};

export const hasQueuedReminderActions = (): boolean => readOutbox().length > 0;

export const clearReminderOutbox = (): void => writeOutbox([]);
