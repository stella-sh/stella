// Push notifications on the RN app's contract (packages/mobile/src/lib/notifications.ts and
// app/_layout.tsx): once an account is signed in the app asks for permission, takes its device
// token from the system (APNs on iOS, ios/StellaRune/Push.swift; FCM on Android,
// android/…/Push.kt), turns it into an Expo push token the way expo-notifications does (the
// backend sends through Expo), and registers that with `/api/mobile/push-token`. Signing out
// unregisters it.
//
// Every response to a notification (a tap, Done, Snooze, Answer) is written to the app's journal
// on disk with the account it belongs to before anything acts on it. This file applies what the
// journal holds (on start, on each response, on sign-in, on coming back to the screen, when the
// network returns, and on a backoff after a failure) and acknowledges an entry (`push.ack`) only
// once it is done, so an action taken offline or before the account is restored is applied
// later instead of lost; one that can't be applied yet says so, with Try again.
//
// On iOS an answer picked on a user ask's notification (its buttons come from the notification
// service extension) is sent by the app's Swift itself (ios/StellaRune/AskReplies.swift), so the
// push token is registered with USER_ASK_PUSH_CAPABILITY, and this file hands the phone's id to
// it and takes away the notifications of asks no longer open.

import { getAuthSessionSnapshot, subscribeAuthSession } from "@/global/auth/services/auth-session";
import { getAuthToken } from "@/global/auth/services/auth-token";
import { backendUrl } from "@/platform/backend/backend-url";
import { backendClient } from "@/platform/backend/backend-client";
import { translateNow } from "@/shared/i18n";
import { refreshUserAsks } from "@/features/user-ask/user-ask-store";
import { router } from "@/router";
import { showToast } from "@/ui/toast";
import { BackendRequestError } from "../../../contracts/backend/client";
import { USER_ASK_PUSH_CATEGORY, USER_ASK_PUSH_KIND } from "../../../contracts/user-ask";
import { USER_ASK_PUSH_CAPABILITY } from "../../../contracts/user-ask-notification";
import {
  REMINDER_ACTION_DONE,
  REMINDER_ACTION_SNOOZE,
  REMINDER_DEFAULT_SNOOZE_MINUTES,
  REMINDER_MAX_SNOOZE_MINUTES,
  REMINDER_PUSH_CATEGORY,
  parseReminderPushData,
} from "../../../contracts/reminders";
import { EMAIL_PUSH_KIND } from "../../../contracts/backend/email";
import { SOCIAL_PUSH_KIND } from "../../../contracts/backend/social";
import { jumpTo } from "../phone/messages/jump";
import { messagesPage, openConversation as openPeopleConversation, openStella } from "../phone/messages/state";
import { computerMode } from "../computer/computer-mode";
import { phoneNav } from "../phone/nav";
import { emailTarget } from "../phone/pages/email/email-target";
import { onPhoneEvent, phoneRequest } from "./app";

/** The Expo project the backend's push service belongs to (packages/mobile/app.json, set by js/build.ts). */
const EAS_PROJECT_ID = process.env.STELLA_EAS_PROJECT_ID ?? "";
const EXPO_TOKEN_URL = "https://exp.host/--/api/v2/push/getExpoPushToken";
const DEVICE_ID_KEY = "stella-mobile-device-id";
const TOKEN_KEY = "stella-mobile-push-token";
const ANDROID = __native.env.platform === "android";
/** The category of the app's own "Couldn't …" notices, whose action runs the journal again. */
const RETRY_CATEGORY = "push_retry";
const RETRY_ACTION = "retry";
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;
/** iOS answers user asks from their notifications natively (AskReplies.swift); Android doesn't yet. */
const ASK_REPLIES = !ANDROID;

type Registration = {
  status: "granted" | "denied" | "undetermined";
  type?: "apns" | "fcm";
  deviceToken?: string;
  development?: boolean;
  appId?: string;
  installationId?: string;
};
type PushNotification = { id: string; title: string; body: string; category: string; data: Record<string, unknown> | null };
/** A response in the native journal: `key` is `<notification id>:<action>`; `owner` the account signed in when it was registered. */
type Entry = { key: string; action: string; tap?: boolean; text?: string; notification: PushNotification; owner: string | null; at: number };
type PushEvent = { kind: "response" | "received" | "retry" | "token" | "online"; notification?: PushNotification };

const log = (msg: string) => console.info(`[push] ${msg}`);

function uuid(): string {
  const b = __native.random(16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** The phone's id with the backend (the RN app's `getOrCreateMobileDeviceId`). */
export function mobileDeviceId(): string {
  let id = __native.storageGet(DEVICE_ID_KEY);
  if (!id) {
    id = uuid();
    __native.storageSet(DEVICE_ID_KEY, id);
  }
  return id;
}

const accountSubject = (): string | null => {
  const user = (getAuthSessionSnapshot().data as { user?: { id?: string; isAnonymous?: boolean | null } } | null | undefined)?.user;
  return user?.id && user.isAnonymous !== true ? user.id : null;
};

const onScreen = () => document.visibilityState !== "hidden";

async function expoPushToken(r: Registration): Promise<string> {
  const response = await fetch(EXPO_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: r.type ?? "apns",
      deviceId: (r.installationId ?? "").toLowerCase(),
      development: r.development === true,
      appId: r.appId,
      deviceToken: r.deviceToken,
      projectId: EAS_PROJECT_ID,
    }),
  });
  const body = (await response.json().catch(() => null)) as { data?: { expoPushToken?: string }; errors?: Array<{ message?: string }> } | null;
  const token = body?.data?.expoPushToken;
  if (!response.ok || !token) throw new Error(`Expo push token: ${response.status} ${body?.errors?.[0]?.message ?? ""}`.trim());
  return token;
}

/** A backend route outside the RPC client, renewing the sign-in token once when it has run out (as the client does). */
async function postBackend(path: string, body: unknown): Promise<Response> {
  const send = async (forceRefresh: boolean) => {
    const token = await getAuthToken({ forceRefresh });
    return await fetch(`${backendUrl!.replace(/\/+$/, "")}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  };
  const response = await send(false);
  return response.status === 401 ? await send(true) : response;
}

let registeredSubject: string | null = null;
/** The app's language, sent with the token so the server words Messages pushes in it (iOS draws a push before any JS runs). */
let pushLocale: string | null = null;
let registeredLocale: string | null = null;
/** Called by the UI as its language is known or changes: a registered token is sent again with it. */
export function setPushLocale(locale: string): void {
  if (locale === pushLocale) return;
  pushLocale = locale;
  if (registeredSubject && registeredLocale !== locale) void register(registeredSubject, { force: true, prompt: false });
}
let registering: { subject: string; done: Promise<void> } | null = null;

/** `prompt: false` registers only if notifications are already allowed, without asking. */
function register(subject: string, { force = false, prompt = true }: { force?: boolean; prompt?: boolean } = {}): Promise<void> {
  if (registeredSubject === subject && !force) return Promise.resolve();
  if (registering?.subject === subject) return registering.done;
  const done = (async () => {
    const r = await phoneRequest<Registration>("push.register", { owner: subject, projectId: EAS_PROJECT_ID, prompt });
    if (r.status !== "granted" || !r.deviceToken) {
      log(`not registered: notifications ${r.status}`);
      return;
    }
    const token = await expoPushToken(r);
    const response = await postBackend("/api/mobile/push-token", { token, platform: ANDROID ? "android" : "ios", mobileDeviceId: mobileDeviceId(), capabilities: ASK_REPLIES ? [USER_ASK_PUSH_CAPABILITY] : [], ...(pushLocale ? { locale: pushLocale } : {}) });
    if (!response.ok) throw new Error(`push-token: ${response.status} ${await response.text().catch(() => "")}`);
    __native.storageSet(TOKEN_KEY, token);
    if (accountSubject() === subject) registeredSubject = subject;
    registeredLocale = pushLocale;
    log(`registered ${token.slice(0, 22)}… (${ANDROID ? "FCM" : `APNs ${r.development ? "development" : "production"}`}, device ${mobileDeviceId().slice(0, 8)})`);
  })()
    .catch((error: unknown) => log(`registration failed: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => {
      if (registering?.subject === subject) registering = null;
    });
  registering = { subject, done };
  return done;
}

/** Stops this server's notifications to this phone (signing out, or leaving the server: servers.ts). */
export async function tearDownPush(): Promise<void> {
  return tearDown();
}

async function tearDown(): Promise<void> {
  log("signed out: unregistering");
  registeredSubject = null;
  const token = __native.storageGet(TOKEN_KEY);
  __native.storageRemove(TOKEN_KEY);
  await phoneRequest("push.clear").catch(() => undefined);
  // Nothing registered from this phone any more (an earlier teardown, or never registered). A
  // session that ended elsewhere has had its tokens dropped by the backend already.
  if (!token) {
    log("unregistered (nothing to remove)");
    return;
  }
  const response = await postBackend("/api/mobile/push-token/unregister", { mobileDeviceId: mobileDeviceId(), ...(token ? { token } : {}) }).catch(() => null);
  log(`unregistered (${response ? response.status : "offline"})`);
}

function setCategories() {
  const open = [
    { id: "open", title: "Open", foreground: true },
    { id: "dismiss", title: "Dismiss" },
  ];
  void phoneRequest("push.categories", {
    categories: [
      { id: "computer_reply", actions: open },
      { id: "agent_activity", actions: open },
      {
        id: USER_ASK_PUSH_CATEGORY,
        actions: [
          { id: "answer", title: translateNow("mobile.userAsk.notification.answer"), foreground: true },
          { id: "dismiss", title: translateNow("mobile.userAsk.notification.dismiss") },
        ],
      },
      {
        id: REMINDER_PUSH_CATEGORY,
        actions: [
          { id: REMINDER_ACTION_DONE, title: translateNow("reminders.done") },
          { id: REMINDER_ACTION_SNOOZE, title: translateNow("reminders.snoozeFor") },
        ],
      },
      { id: RETRY_CATEGORY, actions: [{ id: RETRY_ACTION, title: translateNow("mobile.push.retry") }] },
    ],
    // The words the app shows without the JS: Android's channels, and the notice for an action
    // the system stopped waiting on.
    words: {
      "channel.default": translateNow("mobile.push.channel.default"),
      "channel.reminders": translateNow("mobile.push.channel.reminders"),
      "channel.user-ask": translateNow("mobile.push.channel.userAsk"),
      "channel.user-ask-breakthrough": translateNow("mobile.push.channel.userAskBreakthrough"),
      "channel.email": translateNow("mobile.push.channel.email"),
      failedDone: translateNow("mobile.push.doneFailed"),
      failedSnooze: translateNow("mobile.push.snoozeFailed"),
      failed: translateNow("mobile.push.failed"),
      askFailedTitle: translateNow("mobile.userAsk.notification.sendFailedTitle"),
      askFailedBody: translateNow("mobile.userAsk.notification.sendFailedBody"),
      askClosedTitle: translateNow("mobile.userAsk.notification.alreadyAnsweredTitle"),
      askClosedBody: translateNow("mobile.userAsk.notification.alreadyAnsweredBody"),
    },
  }).catch(() => undefined);
}

// MARK: opening what a notification is about

async function openConversation(conversationId: string | null) {
  // A notification is about the account's own chats; a phone using a computer goes back to them.
  if (conversationId && computerMode.current()) await computerMode.leave();
  // Stella's chat, not a conversation with people that may be open in its place.
  openStella();
  phoneNav.selectTab("chat");
  if (conversationId) void router.navigate({ to: "/chat", search: { c: conversationId } as never });
}

function openEmail(itemId: string | null) {
  if (itemId) emailTarget.open(itemId);
  phoneNav.selectTab("apps");
}

// Friend pushes (Messages); the contract's constant replaces this once the backend's lands in a sync.
const SOCIAL_FRIEND_PUSH_KIND = "social-friend";

const stringOf = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** A tap (or an action that opens the app): where it goes is in the notification's data. */
async function route(e: Entry) {
  if (e.action === "dismiss") return;
  const data = e.notification.data ?? {};
  log(`opened ${e.notification.category || "notification"} (${String(data.kind ?? "")}) via ${e.action}`);
  if (data.kind === EMAIL_PUSH_KIND) return openEmail(stringOf(data.itemId));
  // A message from people (Stella Messages): that conversation, at that message when it isn't among the newest.
  if (data.kind === SOCIAL_PUSH_KIND) {
    const conversationId = stringOf(data.conversationId);
    if (!conversationId) return;
    if (computerMode.current()) await computerMode.leave();
    const seq = Number(data.seq);
    if (Number.isFinite(seq) && seq > 0) jumpTo(conversationId, seq);
    return openPeopleConversation(conversationId);
  }
  // A friend request, or one of ours accepted: the Friends page (requests on top, the new friend among them).
  if (data.kind === SOCIAL_FRIEND_PUSH_KIND) {
    if (computerMode.current()) await computerMode.leave();
    return messagesPage.open({ name: "add-friend" });
  }
  if (data.kind === USER_ASK_PUSH_KIND) {
    void refreshUserAsks().catch(() => undefined);
    return await openConversation(stringOf(data.conversationId));
  }
  await openConversation(stringOf(data.conversationId));
}

// MARK: the journal

const inFlight = new Set<string>();
/** Entries already told about a failure, so a retry that fails again doesn't say it twice. */
const noticed = new Set<string>();
let running: Promise<void> | null = null;
let again = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let failures = 0;

/** Applies what the journal holds for the signed-in account; one pass at a time, another queued behind it. */
function processJournal(): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    do {
      again = false;
      await processOnce();
    } while (again);
  })().finally(() => {
    running = null;
  });
  return running;
}

async function processOnce() {
  const subject = accountSubject();
  if (!subject) return;
  let entries: Entry[];
  try {
    entries = await phoneRequest<Entry[]>("push.pending");
  } catch {
    return;
  }
  let failed = false;
  for (const e of entries) {
    // Another account's: kept for when it signs in again (the app drops it after a while).
    if (e.owner && e.owner !== subject) continue;
    if (inFlight.has(e.key)) continue;
    inFlight.add(e.key);
    try {
      if (!(await apply(e))) failed = true;
    } finally {
      inFlight.delete(e.key);
    }
  }
  if (failed) scheduleRetry();
  else failures = 0;
}

function scheduleRetry() {
  if (retryTimer) clearTimeout(retryTimer);
  const delay = Math.min(RETRY_BASE_MS * 2 ** failures, RETRY_MAX_MS);
  failures += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void processJournal();
  }, delay);
}

async function ack(e: Entry) {
  noticed.delete(e.key);
  await phoneRequest("push.ack", { key: e.key }).catch(() => undefined);
}

const reminderAction = (action: string) => action === REMINDER_ACTION_DONE || action === REMINDER_ACTION_SNOOZE;

/** Does what the entry asks; true once it's done (or can never be), false to try again later. */
async function apply(e: Entry): Promise<boolean> {
  const data = e.notification.data ?? {};
  const reminder = parseReminderPushData(data);
  if (!reminder || !reminderAction(e.action)) {
    // Navigation is only worth doing soon after the tap; the journal drops stale taps itself.
    await route(e);
    await ack(e);
    return true;
  }
  try {
    if (e.action === REMINDER_ACTION_DONE) {
      await backendClient.call("schedules.reminderDone", { fireId: reminder.fireId });
    } else {
      // Snooze counts from the tap, however late it reaches the backend.
      const left = Math.ceil((e.at + REMINDER_DEFAULT_SNOOZE_MINUTES * 60_000 - Date.now()) / 60_000);
      await backendClient.call("schedules.reminderSnooze", { fireId: reminder.fireId, minutes: Math.min(Math.max(left, 1), REMINDER_MAX_SNOOZE_MINUTES) });
    }
    log(`${e.action} applied (${reminder.fireId.slice(0, 8)}…, ${Math.round((Date.now() - e.at) / 1000)} s after the tap)`);
    await ack(e);
    return true;
  } catch (error) {
    if (error instanceof BackendRequestError && !error.retryable && error.code !== "UNAUTHENTICATED") {
      log(`${e.action} can't apply: ${error.code}`);
      await ack(e);
      notice(e, error.code === "NOT_FOUND" ? translateNow("mobile.push.reminderGone") : failedTitle(e), e.notification.body || e.notification.title, false);
      return true;
    }
    log(`${e.action} failed, kept for later: ${error instanceof Error ? error.message : String(error)}`);
    if (!noticed.has(e.key)) {
      noticed.add(e.key);
      notice(e, failedTitle(e), e.notification.body || e.notification.title, true);
    }
    return false;
  }
}

const failedTitle = (e: Entry) =>
  translateNow(e.action === REMINDER_ACTION_DONE ? "mobile.push.doneFailed" : e.action === REMINDER_ACTION_SNOOZE ? "mobile.push.snoozeFailed" : "mobile.push.failed");

/** What became of an action the person took from a notification: a toast on screen, else a notification in its place. */
function notice(e: Entry, title: string, body: string, retry: boolean) {
  if (onScreen()) {
    showToast({
      title,
      description: body,
      variant: "error",
      ...(retry ? { action: { label: translateNow("mobile.push.retry"), onClick: () => void processJournal() }, duration: 10_000 } : {}),
    });
    return;
  }
  void phoneRequest("push.notify", {
    notification: {
      id: `push-retry:${e.key}`,
      title,
      body,
      category: retry ? RETRY_CATEGORY : "",
      data: { kind: RETRY_CATEGORY, key: e.key },
    },
  }).catch(() => undefined);
}

// MARK: user asks answered from their notification (iOS)

let stopAskWatch: (() => void) | null = null;

/** While an account is signed in and the app is on screen, notifications of asks no longer open go. */
function syncAskWatch() {
  if (!ASK_REPLIES) return;
  const want = accountSubject() !== null && onScreen();
  if (want === (stopAskWatch !== null)) return;
  if (!want) {
    stopAskWatch!();
    stopAskWatch = null;
    return;
  }
  stopAskWatch = backendClient.watch("userAsks.open", {}, (asks) => {
    void phoneRequest("push.dismissResolvedAsks", { open: asks.map((ask) => ask.askId) }).catch(() => undefined);
  }, () => undefined);
}

let started = false;

export function startPush(): void {
  if (started) return;
  started = true;
  setCategories();
  // The Swift that sends an ask's answer from its notification says which phone answered.
  if (ASK_REPLIES) void phoneRequest("push.askDeviceId", { deviceId: mobileDeviceId() }).catch(() => undefined);
  onPhoneEvent<PushEvent>("push", (e) => {
    if (e.kind === "received") {
      if (e.notification?.data?.kind === USER_ASK_PUSH_KIND) void refreshUserAsks().catch(() => undefined);
      return;
    }
    if (e.kind === "token") {
      const subject = accountSubject();
      if (subject) void register(subject, { force: true, prompt: false });
      return;
    }
    // A response, Try again, or the network coming back: the journal has what to do.
    if (e.kind === "retry") failures = 0;
    void processJournal();
  });
  document.addEventListener("visibilitychange", () => {
    syncAskWatch();
    if (!onScreen()) return;
    void processJournal();
    // Permission given in Settings since: register now.
    const subject = accountSubject();
    if (subject && registeredSubject !== subject) void register(subject, { prompt: false });
  });
  let wasSignedIn = false;
  const sync = () => {
    syncAskWatch();
    const subject = accountSubject();
    if (subject) {
      wasSignedIn = true;
      void register(subject);
      void processJournal();
    } else if (wasSignedIn && !getAuthSessionSnapshot().isPending) {
      // Signed out for real, not a session refresh in flight (which reads as no account).
      wasSignedIn = false;
      void tearDown();
    }
  };
  subscribeAuthSession(sync);
  sync();
}
