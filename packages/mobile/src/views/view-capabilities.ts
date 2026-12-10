// What the phone does for a view's `stella.*` calls. fetch reaches only the public internet over
// https, the same rule the desktop host and the VM's own fetch keep.
import { Linking, Share } from "react-native";
import * as Clipboard from "expo-clipboard";
import * as Location from "expo-location";
import { VIEW_ASK_LIMITS, VIEW_ASK_OWN_AI_REASON } from "@stella/contracts/backend/views";
import { BackendRequestError } from "@stella/contracts/backend/client";
import * as Haptics from "expo-haptics";
import * as Notifications from "expo-notifications";
import type { ViewCapabilities } from "@stella/views/session";
import { requireViewOpenableUrl } from "@stella/views/links";
import { mayBePublicHost } from "@stella/views/network";
import { fetch as expoFetch } from "expo/fetch";
import { ViewAskNeedsOwnAi, ViewAskRouteMissing, askStellaBackend, backendAskImages, runViewAsk, viewAskPlan } from "@stella/views/ask";
import { env } from "../config/env";
import { ensureAiConsent } from "../lib/ai-consent";
import { startConnectPlan } from "../lib/connect-plan";
import { getAuthToken } from "../lib/auth-token";
import { getBackendClient } from "../lib/backend";
import { sendToChat } from "../lib/chat-send-queue";
import { openWebLink } from "../lib/open-web-link";
import { phoneFileCapabilities } from "./view-files";

const MAX_RESPONSE_CHARS = 8 * 1024 * 1024;
const string = (value: unknown) => (typeof value === "string" ? value : String(value ?? ""));

const HAPTICS: Record<string, () => Promise<void>> = {
  light: () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light),
  medium: () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium),
  heavy: () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy),
  success: () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success),
  warning: () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning),
  error: () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error),
  selection: () => Haptics.selectionAsync(),
};

/** An ask the account has no AI for: the App shows the error's sentence, and chat settings open to connect one. */
const offerConnectAi = (error: unknown): unknown => {
  if (error instanceof ViewAskNeedsOwnAi || (error instanceof BackendRequestError && error.reason === VIEW_ASK_OWN_AI_REASON)) startConnectPlan(null);
  return error;
};

export const viewCapabilities: ViewCapabilities = {
  fetch: async ([url, init]) => {
    const target = new URL(string(url));
    if (target.protocol !== "https:") throw new Error(`fetch reaches only https URLs, not ${target.protocol}`);
    if (target.username || target.password) throw new Error("fetch URLs can't carry credentials");
    if (!mayBePublicHost(target.hostname)) throw new Error(`fetch can't reach ${target.hostname}: views reach only the public internet`);
    const options = (init ?? {}) as { method?: string; headers?: Record<string, string>; body?: string };
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      if (!/^(cookie|host|content-length)$/iu.test(name)) headers[name] = string(value);
    }
    const response = await fetch(target.toString(), {
      method: (options.method ?? "GET").toUpperCase(),
      headers,
      ...(typeof options.body === "string" ? { body: options.body } : {}),
      credentials: "omit",
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.text();
    if (body.length > MAX_RESPONSE_CHARS) throw new Error("The response is bigger than 8 MB");
    const out: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() !== "set-cookie") out[key] = value;
    });
    return { status: response.status, statusText: response.statusText, headers: out, url: response.url || target.toString(), body };
  },
  "clipboard.writeText": async ([text]) => {
    await Clipboard.setStringAsync(string(text));
  },
  "clipboard.readText": async () => Clipboard.getStringAsync(),
  openUrl: async ([url]) => {
    const target = requireViewOpenableUrl(url);
    if (target.protocol.startsWith("http")) await openWebLink(target.toString());
    else await Linking.openURL(target.toString());
  },
  notify: async ([title, options], context) => {
    const permission = await Notifications.getPermissionsAsync();
    const granted = permission.granted || (permission.canAskAgain && (await Notifications.requestPermissionsAsync()).granted);
    if (!granted) throw new Error("Notifications are off for Stella");
    const body = (options as { body?: unknown } | undefined)?.body;
    await Notifications.scheduleNotificationAsync({
      content: { title: string(title) || context.title, ...(typeof body === "string" && body ? { body } : {}), data: { kind: "view", viewId: context.viewId } },
      trigger: null,
    });
  },
  haptic: async ([kind]) => {
    await (HAPTICS[string(kind)] ?? HAPTICS.light!)();
  },
  share: async ([content]) => {
    const c = (content ?? {}) as { text?: unknown; url?: unknown; title?: unknown };
    const text = typeof c.text === "string" ? c.text : "";
    const url = typeof c.url === "string" ? c.url : "";
    if (!text && !url) throw new Error("share needs text or a url");
    await Share.share({ message: [text, url].filter(Boolean).join("\n"), ...(url ? { url } : {}), ...(typeof c.title === "string" ? { title: c.title } : {}) });
  },
  ...phoneFileCapabilities(),
  ask: async (args, context) => {
    if (!(await ensureAiConsent())) throw new Error("The person hasn't agreed to share data with AI services");
    const plan = viewAskPlan(args);
    return await runViewAsk(
      plan,
      async ({ prompt, system, images, onDelta }) => {
        try {
          const reply = await askStellaBackend({
            baseUrl: env.backendUrl ?? "",
            token: await getAuthToken().catch(() => null),
            request: { prompt, ...(system ? { system } : {}), ...(images.length ? { images: backendAskImages(images) } : {}) },
            ...(onDelta ? { onDelta } : {}),
            // expo/fetch reads the reply as it streams in; React Native's own fetch can't.
            fetch: (url, init) => expoFetch(url, init),
          });
          return reply.text;
        } catch (error) {
          // A server from before the ask route: its RPC answers text-only asks.
          if (!(error instanceof ViewAskRouteMissing) || images.length) throw offerConnectAi(error);
          const answer = await getBackendClient()
            .call("views.ask", { prompt, ...(system ? { system } : {}) }, { timeoutMs: VIEW_ASK_LIMITS.timeoutMs + 10_000 })
            .catch((rpcError: unknown) => {
              throw offerConnectAi(rpcError);
            });
          return answer.text;
        }
      },
      context.progress,
    );
  },
  location: async () => {
    const current = await Location.getForegroundPermissionsAsync();
    const granted = current.granted || (current.canAskAgain && (await Location.requestForegroundPermissionsAsync()).granted);
    if (!granted) return null;
    const position = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
    return { latitude: position.coords.latitude, longitude: position.coords.longitude, accuracy: position.coords.accuracy ?? 0 };
  },
  send: async ([text]) => {
    const message = string(text).trim();
    if (!message) return;
    if (!(await sendToChat(message))) throw new Error("The message couldn't be sent");
  },
};
