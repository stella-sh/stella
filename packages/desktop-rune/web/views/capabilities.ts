// What a view can ask the browser for (`stella.*` in a view), as the desktop's capabilities
// (host/views/views-host.ts) do with the engine: the browser's fetch, clipboard, new tabs,
// notifications, the Web Share sheet and geolocation, and the chat; files and sounds are in view-files.ts.
// `fetch` reads a site directly when it allows web pages to (CORS); one that doesn't is fetched
// through Stella's backend instead (`relayFetch`, owner-store `views.fetch`), so a view reaches the
// same public sites here as on the desktop and phone.
import type { ViewCapabilities } from "@stella/views/session";
import { requireViewOpenableUrl } from "@stella/views/links";
import { mayBePublicHost } from "@stella/views/network";
import { STELLA_SEND_MESSAGE_EVENT, type StellaSendMessageDetail } from "@/shared/lib/stella-send-message";
import { VIEW_ASK_LIMITS, VIEW_SEND_TRIGGER, type ViewFetchArgs, type ViewFetchResult } from "@stella/contracts/backend/views";
import type { ViewDriveClient } from "@stella/views/picked-files";
import { browserFileCapabilities, browserFileStore } from "./view-files";
import { browserFolderCapabilities } from "./view-folders";
import { browserMediaCapabilities } from "./view-media";

/** What closes with a view: each capability set's recordings (the views host calls `closeBrowserView` as a view goes). */
const closers = new Set<(viewId: string) => void>();
/** A view went away: a recording it left running stops (the views host calls it; hosts without it skip it). */
export const closeBrowserView = (viewId: string): void => {
  for (const close of closers) close(viewId);
};
const stoppers = new Set<(viewId: string) => void>();
/** Nothing shows a view anymore: a recording it runs stops (it gets the audio while it still runs). */
export const hideBrowserView = (viewId: string): void => {
  for (const stop of stoppers) stop(viewId);
};
import { ViewAskRouteMissing, askStellaBackend, backendAskImages, runViewAsk, viewAskPlan } from "@stella/views/ask";

/** Fetches through Stella's backend, for a site the browser can't read itself. */
export type RelayFetch = (request: ViewFetchArgs) => Promise<ViewFetchResult>;

/** Methods a browser may send before it learns the site won't let the page read the answer: never sent twice. */
const SAFE_METHODS = new Set(["GET", "HEAD"]);

const MAX_BODY = 8 * 1024 * 1024;

const string = (v: unknown) => (typeof v === "string" ? v : String(v ?? ""));

/** How often one view may ask, on top of the backend's hourly limit per account. */
const ASK_PER_VIEW_PER_MINUTE = 10;

export function browserCapabilities(notice: (viewId: string, kind: "copied") => void, options: { relayFetch?: RelayFetch; drive?: () => ViewDriveClient | null } = {}): ViewCapabilities {
  const asked = new Map<string, number[]>();
  const files = browserFileStore();
  const media = browserMediaCapabilities(files, options.drive ?? (() => null));
  closers.add(media.closeView);
  stoppers.add(media.stopView);
  /** Sites this page has seen refuse a direct read: their next fetches go straight through the relay. */
  const relayed = new Set<string>();
  const { relayFetch } = options;
  return {
    ask: async (args, context) => {
      const plan = viewAskPlan(args);
      const at = performance.now();
      const recent = (asked.get(context.viewId) ?? []).filter((t) => at - t < 60_000);
      if (recent.length >= ASK_PER_VIEW_PER_MINUTE) throw new Error(`ask is limited to ${ASK_PER_VIEW_PER_MINUTE} calls a minute per view`);
      asked.set(context.viewId, [...recent, at]);
      // The web has no model of its own: Stella's backend answers (`VIEW_ASK_PATH`, streamed).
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
            if (!(error instanceof ViewAskRouteMissing) || images.length) throw error;
            const { backendClient } = await import("@/platform/backend/backend-client");
            const reply = await backendClient.call("views.ask", { prompt, ...(system ? { system } : {}) }, { timeoutMs: VIEW_ASK_LIMITS.timeoutMs + 10_000 });
            return reply.text;
          }
        },
        context.progress,
      );
    },
    fetch: async ([url, init], context) => {
      const target = new URL(string(url));
      if (target.protocol !== "https:" && target.protocol !== "http:") throw new Error(`fetch can reach only http(s) URLs, not ${target.protocol}`);
      // A page can't see where a name resolves: the browser's own private-network rules cover the
      // direct read, and the relay checks every address it connects to.
      if (!mayBePublicHost(target.hostname)) throw new Error(`fetch can't reach ${target.hostname}: views reach only the public internet`);
      const options = (init ?? {}) as { method?: string; headers?: Record<string, string>; body?: string };
      const method = string(options.method ?? "GET").toUpperCase();
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(options.headers ?? {})) headers[key] = string(value);
      const body = typeof options.body === "string" ? options.body : undefined;
      const relay = () =>
        relayFetch!({ url: target.toString(), method, ...(Object.keys(headers).length ? { headers } : {}), ...(body !== undefined ? { body } : {}), viewId: context.viewId });
      // A site that refused this page before, or a request that changes something (a browser may send
      // it before it learns the page can't read the answer, so it must not go twice): the relay.
      if (relayFetch && (relayed.has(target.origin) || !SAFE_METHODS.has(method))) return await relay();
      let response: Response;
      try {
        response = await fetch(target, {
          method,
          ...(Object.keys(headers).length ? { headers } : {}),
          ...(body !== undefined ? { body } : {}),
          redirect: "follow",
          credentials: "omit",
          signal: AbortSignal.timeout(30_000),
        });
      } catch (caught) {
        if (caught instanceof DOMException && caught.name === "TimeoutError") throw new Error(`${target.host} didn't answer within 30 s`);
        // The browser hides why; almost always the site doesn't allow other sites' pages to read it (CORS).
        if (relayFetch) {
          relayed.add(target.origin);
          return await relay();
        }
        throw new Error(`The browser couldn't reach ${target.host}, or ${target.host} doesn't let web pages read it (CORS)`);
      }
      const text = await response.text();
      if (text.length > MAX_BODY) throw new Error("The response is bigger than 8 MB");
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key] = value;
      });
      return { status: response.status, statusText: response.statusText, headers: responseHeaders, url: response.url, body: text };
    },
    "clipboard.writeText": async ([text]) => {
      await navigator.clipboard.writeText(string(text));
    },
    "clipboard.readText": async () => navigator.clipboard.readText(),
    openUrl: async ([url]) => {
      const target = requireViewOpenableUrl(url);
      if (!target.protocol.startsWith("http")) window.location.href = target.toString();
      else window.open(target.toString(), "_blank", "noopener,noreferrer");
    },
    notify: async ([title, options], context) => {
      if (typeof Notification === "undefined") throw new Error("This browser doesn't show notifications");
      const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
      if (permission !== "granted") throw new Error("Notifications are off for Stella in this browser");
      const body = (options as { body?: string } | undefined)?.body;
      const note = new Notification(string(title) || context.title, { ...(body ? { body } : {}), tag: `view-${context.viewId}` });
      note.onclick = () => window.focus();
    },
    haptic: async () => {
      navigator.vibrate?.(10);
    },
    share: async ([content], context) => {
      const c = (content ?? {}) as { text?: string; url?: string; title?: string };
      const data = { ...(c.title ? { title: string(c.title) } : {}), ...(c.text ? { text: string(c.text) } : {}), ...(c.url ? { url: string(c.url) } : {}) };
      if (navigator.share && (!navigator.canShare || navigator.canShare(data))) {
        try {
          await navigator.share(data);
        } catch (caught) {
          if (caught instanceof DOMException && caught.name === "AbortError") return;
          throw caught;
        }
        return;
      }
      // No share sheet (most desktop browsers): copy what would have been shared.
      const text = [data.title, data.text, data.url].filter(Boolean).join("\n");
      if (!text) throw new Error("share needs text, a url or a title");
      await navigator.clipboard.writeText(text);
      notice(context.viewId, "copied");
    },
    send: async ([text, label], context) => {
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
              ...(typeof label === "string" ? { viewLabel: label } : {}),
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
    ...browserFileCapabilities(options.drive ?? (() => null), files),
    // Folders the user picks for a view (Chromium), the microphone and speech to text.
    ...browserFolderCapabilities(files),
    ...media.capabilities,
    location: async () => {
      if (!navigator.geolocation) return null;
      return new Promise((resolve) => {
        navigator.geolocation.getCurrentPosition(
          (p) => resolve({ latitude: p.coords.latitude, longitude: p.coords.longitude, accuracy: p.coords.accuracy }),
          () => resolve(null),
          { timeout: 15_000, maximumAge: 60_000 },
        );
      });
    },
  };
}
