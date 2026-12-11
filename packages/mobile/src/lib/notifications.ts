import { AppState, Platform } from "react-native";
import { isPhoneInForeground } from "../carplay/native";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import Constants from "expo-constants";
import {
  USER_ASK_PUSH_CATEGORY,
  USER_ASK_PUSH_KIND,
  userAskTierOf,
  type UserAskTier,
} from "@stella/contracts/user-ask";
import {
  REMINDER_ACTION_DONE,
  REMINDER_ACTION_SNOOZE,
  REMINDER_PUSH_CATEGORY,
  parseReminderPushData,
} from "@stella/contracts/reminders";
import {
  flushReminderActions,
  handleReminderActionResponse,
  isReminderActionId,
} from "./reminder-notification-actions";
import { clearReminderOutbox } from "./reminder-action-outbox";
import { backendOrigin, postJson } from "./http";
import { getOrCreateMobileDeviceId } from "./phone-access";
import { getNotificationsMuted } from "./notifications-prefs";
import {
  focusUserAsk,
  refreshUserAsks,
  subscribeOpenUserAsks,
} from "./user-asks";
import { i18nFallback } from "../i18n";
import { requestMainChat } from "./main-chat-request";
import { EMAIL_PUSH_KIND } from "@stella/contracts/backend/email";
import {
  askPushCapabilities,
  dismissResolvedAskNotifications,
  handleAskReplyResponse,
  isAskReplyResponse,
  privateAskChannel,
  setAskReplyDeviceIdReader,
  shareDeviceIdWithNativeReplies,
} from "./user-ask-notification-actions";

setAskReplyDeviceIdReader(() => getOrCreateMobileDeviceId());
void getOrCreateMobileDeviceId()
  .then(shareDeviceIdWithNativeReplies)
  .catch(() => undefined);

const COMPUTER_REPLY_CATEGORY = "computer_reply";
const AGENT_ACTIVITY_CATEGORY = "agent_activity";
const USER_ASK_ANDROID_CHANNEL = "user-ask";
const USER_ASK_ANDROID_BREAKTHROUGH_CHANNEL = "user-ask-breakthrough";

const SILENT = {
  shouldShowAlert: false,
  shouldShowBanner: false,
  shouldShowList: false,
  shouldPlaySound: false,
  shouldSetBadge: false,
} as const;
const NOTIFICATION_ACTIONS = [
  {
    identifier: "open",
    buttonTitle: "Open",
    options: { opensAppToForeground: true },
  },
  {
    identifier: "dismiss",
    buttonTitle: "Dismiss",
    options: { opensAppToForeground: false, isDestructive: false },
  },
];

const USER_ASK_ACTIONS = [
  {
    identifier: "answer",
    buttonTitle: i18nFallback.t("mobile.userAsk.notification.answer"),
    options: { opensAppToForeground: true },
  },
  {
    identifier: "dismiss",
    buttonTitle: i18nFallback.t("mobile.userAsk.notification.dismiss"),
    options: { opensAppToForeground: false, isDestructive: false },
  },
];

const REMINDER_ACTIONS = [
  {
    identifier: REMINDER_ACTION_DONE,
    buttonTitle: i18nFallback.t("reminders.done"),
    options: { opensAppToForeground: false },
  },
  {
    identifier: REMINDER_ACTION_SNOOZE,
    buttonTitle: i18nFallback.t("reminders.snoozeFor"),
    options: { opensAppToForeground: false },
  },
];

type UserAskPushData = {
  kind?: string;
  askId?: string;
  conversationId?: string;
  tier?: string;
  /** Sent alongside `tier` for older apps; read when a push has no tier. */
  level?: number | string;
};

const readUserAskPush = (
  data: UserAskPushData | null | undefined,
): { askId: string; tier: UserAskTier } | null => {
  if (!data || data.kind !== USER_ASK_PUSH_KIND) return null;
  const askId = typeof data.askId === "string" ? data.askId.trim() : "";
  if (!askId) return null;
  return { askId, tier: userAskTierOf(data.tier ?? data.level) };
};

Notifications.setNotificationHandler({
  handleNotification: async (notification) => {
    if (!pushDeliveryEnabled()) return { ...SILENT };
    if (getNotificationsMuted()) return { ...SILENT };
    if (parseReminderPushData(notification.request.content.data)) {
      if (isPhoneInForeground()) return { ...SILENT };
      return {
        shouldShowAlert: true,
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: true,
        shouldSetBadge: false,
      };
    }
    const ask = readUserAskPush(
      notification.request.content.data as UserAskPushData | null | undefined,
    );
    if (ask) {
      void refreshUserAsks();
      if (isPhoneInForeground()) return { ...SILENT };
      return {
        shouldShowAlert: true,
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: ask.tier === "urgent",
        shouldSetBadge: false,
      };
    }
    const isForeground = isPhoneInForeground();
    if (isForeground) return { ...SILENT };
    return {
      shouldShowAlert: true,
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    };
  },
});

async function ensureAndroidChannels(): Promise<void> {
  if (Platform.OS !== "android") return;
  await Notifications.setNotificationChannelAsync("default", {
    name: "default",
    importance: Notifications.AndroidImportance.DEFAULT,
  });
  await Notifications.setNotificationChannelAsync(USER_ASK_ANDROID_CHANNEL, {
    name: "Stella needs you",
    importance: Notifications.AndroidImportance.HIGH,
  });
  await Notifications.setNotificationChannelAsync(
    USER_ASK_ANDROID_BREAKTHROUGH_CHANNEL,
    {
      name: "Stella needs you urgently",
      importance: Notifications.AndroidImportance.MAX,
      bypassDnd: true,
    },
  );
  await Notifications.setNotificationChannelAsync(
    privateAskChannel(USER_ASK_ANDROID_CHANNEL),
    {
      name: "Questions from Stella",
      importance: Notifications.AndroidImportance.HIGH,
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
    },
  );
  await Notifications.setNotificationChannelAsync(
    privateAskChannel(USER_ASK_ANDROID_BREAKTHROUGH_CHANNEL),
    {
      name: "Urgent questions from Stella",
      importance: Notifications.AndroidImportance.MAX,
      bypassDnd: true,
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
    },
  );
}

async function getExpoPushToken(): Promise<string | null> {
  if (!Device.isDevice) return null;

  const { status: existing } = await Notifications.getPermissionsAsync();
  let finalStatus = existing;

  if (existing !== "granted") {
    const { status } = await Notifications.requestPermissionsAsync();
    finalStatus = status;
  }

  if (finalStatus !== "granted") return null;

  await ensureAndroidChannels();

  const projectId = Constants.expoConfig?.extra?.eas?.projectId as string | undefined;
  if (!projectId) return null;

  const { data } = await Notifications.getExpoPushTokenAsync({ projectId });
  return data;
}

async function readGrantedPushToken(): Promise<string | null> {
  try {
    if (!Device.isDevice) return null;
    const { status } = await Notifications.getPermissionsAsync();
    if (status !== "granted") return null;
    const projectId = Constants.expoConfig?.extra?.eas?.projectId as string | undefined;
    if (!projectId) return null;
    const { data } = await Notifications.getExpoPushTokenAsync({ projectId });
    return data;
  } catch {
    return null;
  }
}

let registeredSubject: string | null = null;
let registering: { subject: string; done: Promise<void> } | null = null;
let registrationGeneration = 0;
let deliveryBlocked = false;

export function setPushDeliveryOwner(subject: string | null): void {
  deliveryBlocked = subject === null;
}

export function pushDeliveryEnabled(): boolean {
  return !deliveryBlocked;
}

const PUSH_REVALIDATE_MS = 5 * 60_000;
let pushOwnerSubject: string | null = null;
let lastRegisteredAt = 0;
let revalidationInstalled = false;

// The server forgets a token when Expo reports it unregistered or the OS rotates
// it, so the memo of "already registered" must not outlive the app session: an
// app coming back to the foreground, or a new token from the OS, registers again.
export function revalidatePushRegistration(force = false): void {
  const subject = pushOwnerSubject;
  if (!subject || deliveryBlocked) return;
  if (!force && Date.now() - lastRegisteredAt < PUSH_REVALIDATE_MS) return;
  if (registeredSubject === subject) registeredSubject = null;
  void registerForPushNotifications(subject);
}

function installPushRevalidation(): void {
  if (revalidationInstalled) return;
  revalidationInstalled = true;
  AppState.addEventListener("change", (state) => {
    if (state === "active") revalidatePushRegistration();
  });
  try {
    Notifications.addPushTokenListener(() => revalidatePushRegistration(true));
  } catch {}
}

export function registerForPushNotifications(subject: string): Promise<void> {
  if (!subject) return Promise.resolve();
  pushOwnerSubject = subject;
  installPushRevalidation();
  if (registeredSubject === subject) return Promise.resolve();
  if (registering?.subject === subject) return registering.done;
  const done = registerOnce(subject).finally(() => {
    if (registering?.subject === subject) registering = null;
  });
  registering = { subject, done };
  return done;
}

async function registerOnce(subject: string): Promise<void> {
  const generation = registrationGeneration;
  try {
    const token = await getExpoPushToken();
    if (!token) return;

    const mobileDeviceId = await getOrCreateMobileDeviceId();
    const capabilities = await askPushCapabilities().catch(() => []);
    await postJson("/api/mobile/push-token", {
      token,
      platform: Platform.OS,
      mobileDeviceId,
      capabilities,
    }, { origin: backendOrigin() });
    if (generation === registrationGeneration) {
      registeredSubject = subject;
      lastRegisteredAt = Date.now();
    }
  } catch {}
}

export async function tearDownPushNotifications(): Promise<void> {
  registrationGeneration += 1;
  registeredSubject = null;
  pushOwnerSubject = null;
  lastRegisteredAt = 0;
  clearReminderOutbox();
  const inFlight = registering?.done;
  registering = null;
  deliveryBlocked = true;
  await inFlight?.catch(() => undefined);
  await Promise.all([
    Notifications.dismissAllNotificationsAsync().catch(() => undefined),
    Notifications.cancelAllScheduledNotificationsAsync().catch(() => undefined),
    Notifications.setBadgeCountAsync(0).catch(() => undefined),
  ]);
  const token = await readGrantedPushToken();
  try {
    const mobileDeviceId = await getOrCreateMobileDeviceId();
    await postJson("/api/mobile/push-token/unregister", {
      mobileDeviceId,
      ...(token ? { token } : {}),
    }, { origin: backendOrigin() });
  } catch {}
}

const handledResponses = new Set<string>();

const clearLaunchResponse = (): void => {
  try {
    Notifications.clearLastNotificationResponse();
  } catch {
    return;
  }
};

const readLaunchResponse = (): Notifications.NotificationResponse | null => {
  try {
    return Notifications.getLastNotificationResponse();
  } catch {
    return null;
  }
};

const handleNotificationResponse = (
  response: Notifications.NotificationResponse,
): void => {
  const reminder = parseReminderPushData(response.notification.request.content.data);
  if (reminder && isReminderActionId(response.actionIdentifier)) {
    // Reminder actions dedupe in their own claim layer, which lets a tap that failed be tapped again.
    clearLaunchResponse();
    if (!pushDeliveryEnabled()) return;
    void handleReminderActionResponse(response).catch(() => undefined);
    return;
  }
  const key = `${response.notification.request.identifier}:${response.actionIdentifier}`;
  if (handledResponses.has(key)) return;
  handledResponses.add(key);
  clearLaunchResponse();
  if (!pushDeliveryEnabled()) return;
  if (reminder) {
    requestMainChat();
    return;
  }
  if ((response.notification.request.content.data as { kind?: unknown } | null)?.kind === EMAIL_PUSH_KIND) {
    requestMainChat("email");
    return;
  }
  const data = response.notification.request.content.data as
    | UserAskPushData
    | null
    | undefined;
  const ask = readUserAskPush(data);
  if (isAskReplyResponse(response)) {
    void handleAskReplyResponse(response).then(() => refreshUserAsks());
    return;
  }
  if (response.actionIdentifier === "dismiss") return;
  if (ask) focusUserAsk(ask.askId);
  requestMainChat();
};

export async function installNotificationCategoriesAndListeners(): Promise<() => void> {
  const subscription = Notifications.addNotificationResponseReceivedListener(
    handleNotificationResponse,
  );
  const launchResponse = readLaunchResponse();
  if (launchResponse) handleNotificationResponse(launchResponse);
  void flushReminderActions();
  const foreground = AppState.addEventListener("change", (state) => {
    if (state === "active" && pushDeliveryEnabled()) void flushReminderActions();
  });
  const stopWatchingAsks = subscribeOpenUserAsks((asks, loaded) => {
    if (!loaded) return;
    void dismissResolvedAskNotifications(new Set(asks.map((ask) => ask.askId)));
  });

  try {
    await Promise.all([
      Notifications.setNotificationCategoryAsync(
        COMPUTER_REPLY_CATEGORY,
        NOTIFICATION_ACTIONS,
      ),
      Notifications.setNotificationCategoryAsync(
        AGENT_ACTIVITY_CATEGORY,
        NOTIFICATION_ACTIONS,
      ),
      Notifications.setNotificationCategoryAsync(
        USER_ASK_PUSH_CATEGORY,
        USER_ASK_ACTIONS,
      ),
      Notifications.setNotificationCategoryAsync(
        REMINDER_PUSH_CATEGORY,
        REMINDER_ACTIONS,
      ),
    ]);
  } catch {}

  return () => {
    subscription.remove();
    foreground.remove();
    stopWatchingAsks();
  };
}
