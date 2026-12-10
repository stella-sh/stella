// What a view can ask the phone for (`stella.*` in a view), in place of the browser's
// (web/views/capabilities.ts), whose name the shared web views host imports: the app's own fetch
// (no CORS here), clipboard, links, share sheet and haptics through the engine's app commands, the
// camera, photos and Files for picked files (view-files.ts), the app's microphone for `record` and the
// dictation routes for `transcribe` (view-media.ts), Stella's backend for `ask` (pictures included), and the
// chat for `send`. Folders (`pickFolder`) aren't on phones yet: they answer with that.
import type { ViewCapabilities } from "@stella/views/session";
import type { ViewDriveClient } from "@stella/views/picked-files";
import { ViewAskNeedsOwnAi, ViewAskRouteMissing, askStellaBackend, backendAskImages, runViewAsk, viewAskPlan } from "@stella/views/ask";
import { BackendRequestError } from "@stella/contracts/backend/client";
import { STELLA_SEND_MESSAGE_EVENT, type StellaSendMessageDetail } from "@/shared/lib/stella-send-message";
import { VIEW_ASK_LIMITS, VIEW_ASK_OWN_AI_REASON, VIEW_SEND_TRIGGER, type ViewFetchArgs, type ViewFetchResult } from "@stella/contracts/backend/views";
import { command, engine } from "../../../../../desktop-rune/host/bridge";
import { browserFileCapabilities, phoneFileStore } from "./view-files";
import { phoneMediaCapabilities } from "./view-media";
import { requestAiConsent } from "../../../../ui/phone/ai-consent/ai-consent";
import { chooseViewLocation, placeLocation } from "../../../../ui/phone/view-location/view-location";
import { openConnectAi } from "../../../../ui/phone/connect-ai/ai-ready";

/** What closes with a view: its recordings (the shared views host, web/views/views-host.ts, calls `closeBrowserView` as a view goes). */
const closers = new Set<(viewId: string) => void>();
/** A view went away: a recording it left running is cancelled and the recordings it made are removed. */
export const closeBrowserView = (viewId: string): void => {
  for (const close of closers) close(viewId);
};
const stoppers = new Set<(viewId: string) => void>();
/** Nothing shows a view anymore: a recording it runs stops (the view gets what was recorded while it still runs). */
export const hideBrowserView = (viewId: string): void => {
  for (const stop of stoppers) stop(viewId);
};

const NO_FOLDERS = "Folders aren't available on phones yet";

/** The web's relay for sites a browser can't read (CORS); the phone's own fetch has no such limit, so it goes unused here. */
export type RelayFetch = (request: ViewFetchArgs) => Promise<ViewFetchResult>;

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1\]?$|\[?f[cd][0-9a-f]{2}:|0\.0\.0\.0)/iu;
const MAX_BODY = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;
/**
 * An ask the account has no AI for: the App shows the error's sentence, and the phone opens Connect your AI,
 * as a chat refused for the same reason does.
 */
const offerConnectAi = (error: unknown): unknown => {
  if (error instanceof ViewAskNeedsOwnAi || (error instanceof BackendRequestError && error.reason === VIEW_ASK_OWN_AI_REASON)) openConnectAi();
  return error;
};

/** How often one view may ask, on top of the backend's hourly limit per account. */
const ASK_PER_VIEW_PER_MINUTE = 10;
/** Where the phone is, by its IP address (city-level), once the person chose that for the view. */
const IP_ACCURACY_M = 25_000;
const LOCATION_TTL_MS = 5 * 60_000;

const string = (v: unknown) => (typeof v === "string" ? v : String(v ?? ""));
const platform = () => __native.env.platform;

function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

let lastLocation: { at: number; value: { latitude: number; longitude: number; accuracy: number } } | null = null;

async function ipLocation(): Promise<{ latitude: number; longitude: number; accuracy: number } | null> {
  if (lastLocation && Date.now() - lastLocation.at < LOCATION_TTL_MS) return lastLocation.value;
  const sources: Array<[string, (j: Record<string, unknown>) => [unknown, unknown]]> = [
    ["https://ipapi.co/json/", (j) => [j.latitude, j.longitude]],
    ["https://ipwho.is/", (j) => [j.latitude, j.longitude]],
  ];
  for (const [url, pick] of sources) {
    try {
      const response = await withTimeout(fetch(url), 8_000, "timeout");
      if (!response.ok) continue;
      const [lat, lon] = pick((await response.json()) as Record<string, unknown>);
      if (typeof lat === "number" && typeof lon === "number") {
        const value = { latitude: lat, longitude: lon, accuracy: IP_ACCURACY_M };
        lastLocation = { at: Date.now(), value };
        return value;
      }
    } catch {
      // The next source.
    }
  }
  return null;
}

export function browserCapabilities(
  _notice: (viewId: string, kind: "copied") => void,
  options: { relayFetch?: RelayFetch; drive?: () => ViewDriveClient | null } = {},
): ViewCapabilities {
  const asked = new Map<string, number[]>();
  const drive = options.drive ?? (() => null);
  const files = phoneFileStore();
  const media = phoneMediaCapabilities(files, drive);
  closers.add(media.closeView);
  stoppers.add(media.stopView);
  return {
    ask: async (args, context) => {
      if (!(await requestAiConsent())) throw new Error("The person hasn't agreed to share data with AI services");
      const plan = viewAskPlan(args);
      const at = performance.now();
      const recent = (asked.get(context.viewId) ?? []).filter((t) => at - t < 60_000);
      if (recent.length >= ASK_PER_VIEW_PER_MINUTE) throw new Error(`ask is limited to ${ASK_PER_VIEW_PER_MINUTE} calls a minute per view`);
      asked.set(context.viewId, [...recent, at]);
      // The phone has no model of its own: Stella's backend answers (`VIEW_ASK_PATH`, streamed).
      const [{ backendUrl }, { getAuthToken }] = await Promise.all([import("@/platform/backend/backend-url"), import("@/global/auth/services/auth-token")]);
      return await runViewAsk(
        plan,
        async ({ prompt, system, images, onDelta }) => {
          try {
            const reply = await askStellaBackend({
              baseUrl: backendUrl,
              token: await getAuthToken().catch(() => null),
              request: { prompt, ...(system ? { system } : {}), ...(images.length ? { images: backendAskImages(images) } : {}) },
              ...(onDelta ? { onDelta } : {}),
              fetch: (url, init) => fetch(url, init),
            });
            return reply.text;
          } catch (error) {
            // A server from before the ask route: its RPC answers text-only asks.
            if (!(error instanceof ViewAskRouteMissing) || images.length) throw offerConnectAi(error);
            const { backendClient } = await import("@/platform/backend/backend-client");
            const reply = await backendClient
              .call("views.ask", { prompt, ...(system ? { system } : {}) }, { timeoutMs: VIEW_ASK_LIMITS.timeoutMs + 10_000 })
              .catch((rpcError: unknown) => {
                throw offerConnectAi(rpcError);
              });
            return reply.text;
          }
        },
        context.progress,
      );
    },
    fetch: async ([url, init]) => {
      const target = new URL(string(url));
      if (target.protocol !== "https:" && target.protocol !== "http:") throw new Error(`fetch can reach only http(s) URLs, not ${target.protocol}`);
      if (PRIVATE_HOST.test(target.hostname)) throw new Error(`fetch can't reach ${target.hostname}: views reach only the public internet`);
      const options = (init ?? {}) as { method?: string; headers?: Record<string, string>; body?: string };
      const response = await withTimeout(
        fetch(target.toString(), {
          method: options.method ?? "GET",
          ...(options.headers ? { headers: options.headers } : {}),
          ...(typeof options.body === "string" ? { body: options.body } : {}),
          redirect: "follow",
        }),
        FETCH_TIMEOUT_MS,
        `${target.host} didn't answer within 30 s`,
      );
      const body = await response.text();
      if (body.length > MAX_BODY) throw new Error("The response is bigger than 8 MB");
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key] = value;
      });
      return { status: response.status, statusText: response.statusText, headers, url: response.url || target.toString(), body };
    },
    "clipboard.writeText": async ([text]) => {
      await engine.clipboard.writeText(string(text));
    },
    "clipboard.readText": async () => engine.request<string>("clipboard.readText"),
    openUrl: async ([url]) => {
      const target = new URL(string(url));
      if (!/^(https?|mailto|tel):$/u.test(target.protocol)) throw new Error(`openUrl opens web, mail and phone links, not ${target.protocol}`);
      command({ cmd: "shell.openExternal", url: target.toString() });
    },
    notify: async () => {
      throw new Error("Notifications from views aren't on this phone yet");
    },
    haptic: async ([kind]) => {
      command({ cmd: "haptic", kind: string(kind) || "light" });
    },
    share: async ([content]) => {
      const c = (content ?? {}) as { text?: string; url?: string; title?: string };
      const text = [c.title, c.text].filter(Boolean).map(string).join("\n");
      if (!text && !c.url) throw new Error("share needs text, a url or a title");
      command({ cmd: "share", ...(text ? { text } : {}), ...(c.url ? { url: string(c.url) } : {}) });
    },
    send: async ([text], context) => {
      const message = string(text).trim();
      if (!message) return;
      const accepted = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 10_000);
        window.dispatchEvent(
          new CustomEvent<StellaSendMessageDetail>(STELLA_SEND_MESSAGE_EVENT, {
            detail: {
              text: message,
              triggerKind: VIEW_SEND_TRIGGER,
              triggerSource: context.title,
              onResult: (ok) => {
                clearTimeout(timer);
                resolve(ok);
              },
            },
          }),
        );
      });
      if (!accepted) throw new Error("The chat didn't take the message");
    },
    ...browserFileCapabilities(drive, files),
    ...media.capabilities,
    pickFolder: async () => {
      throw new Error(NO_FOLDERS);
    },
    folders: async () => [],
    folder: async () => {
      throw new Error(NO_FOLDERS);
    },
    location: async (_args, context) => {
      const choice = await chooseViewLocation({ viewId: context.viewId, title: context.title });
      if (choice.kind === "declined") throw new Error("The person didn't share their location");
      return choice.kind === "place" ? placeLocation(choice) : ipLocation();
    },
  };
}
