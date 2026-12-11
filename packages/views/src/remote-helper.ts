// A desktop App whose helper runs on another of the person's computers: on this device `stella.helper()`
// gives an address of its own (REMOTE_HELPER_ORIGIN), and the App's fetches to it go to that computer
// (`helper.fetch`, through Stella's cloud or the direct device link), which hands them to the helper. Where
// the App's helper runs here, nothing changes. Each views host (desktop, web, phone) wraps its capabilities
// with this; the UI supplies how to reach the other computer (`RemoteHelpers`).
import type { ViewCapabilities } from "./session";

/** What `stella.helper()` answers for a helper on another computer. `.invalid` never resolves, so nothing else is ever reached by it. */
export const REMOTE_HELPER_ORIGIN = "https://helper.stella.invalid";

export type RemoteHelperApp = { filePath: string; conversationId: string | null };

export type RemoteHelperInit = { method?: string; headers?: Record<string, string>; body?: string };

export type RemoteHelperResponse = { status: number; statusText: string; headers: Record<string, string>; url: string; body: string };

export type RemoteHelpers = {
  /** The address for `stella.helper()`, or an error saying in plain words why the helper can't be reached (its computer is off). */
  url(app: RemoteHelperApp): Promise<string>;
  fetch(app: RemoteHelperApp, path: string, init: RemoteHelperInit): Promise<RemoteHelperResponse>;
};

export const isRemoteHelperUrl = (url: URL): boolean => url.origin === REMOTE_HELPER_ORIGIN;

const NOT_HERE = "stella.helper() works only in a desktop App with a helper, on your devices signed in to Stella";

/**
 * `caps` with `helper.url` and `fetch` reaching a helper on another computer. `appOf` names a view's App
 * (null for previews and inline views), `here` says whether its helper runs on this device (then `caps`
 * answers as before), and `remote` is the current way to reach other computers (null while signed out).
 */
export function withRemoteHelpers(
  caps: ViewCapabilities,
  options: { appOf: (viewId: string) => RemoteHelperApp | null; here?: (viewId: string) => boolean; remote: () => RemoteHelpers | null },
): ViewCapabilities {
  const localUrl = caps["helper.url"];
  const localFetch = caps.fetch;
  return {
    ...caps,
    "helper.url": async (args, context) => {
      if (localUrl && options.here?.(context.viewId)) return await localUrl(args, context);
      const app = options.appOf(context.viewId);
      const remote = options.remote();
      if (!app || !remote) {
        if (localUrl) return await localUrl(args, context);
        throw new Error(NOT_HERE);
      }
      return await remote.url(app);
    },
    fetch: async (args, context) => {
      let target: URL | null = null;
      try {
        target = new URL(String(args[0] ?? ""));
      } catch {
        target = null;
      }
      if (!target || !isRemoteHelperUrl(target)) {
        if (!localFetch) throw new Error("fetch isn't available here");
        return await localFetch(args, context);
      }
      const app = options.appOf(context.viewId);
      const remote = options.remote();
      if (!app || !remote) throw new Error(NOT_HERE);
      const init = (args[1] ?? {}) as { method?: unknown; headers?: unknown; body?: unknown };
      const headers: Record<string, string> = {};
      if (init.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
        for (const [name, value] of Object.entries(init.headers as Record<string, unknown>)) if (typeof value === "string") headers[name] = value;
      }
      return await remote.fetch(app, `${target.pathname}${target.search}`, {
        ...(typeof init.method === "string" ? { method: init.method } : {}),
        ...(Object.keys(headers).length ? { headers } : {}),
        ...(typeof init.body === "string" ? { body: init.body } : {}),
      });
    },
  };
}