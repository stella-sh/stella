/**
 * The shared extension is written against Chrome's `chrome.*`. Firefox has the
 * same calls under `browser.*`, except the debugger, which debugger.js stands
 * in for. This page loads before background.js so every module sees it.
 */
import { firefoxDebugger } from "./debugger.js";

const api = globalThis.browser;
const DEFAULT_STORE = "firefox-default";

const withCallback = (call) => (...args) => {
  const callback = typeof args.at(-1) === "function" ? args.pop() : null;
  const result = call(...args);
  if (!callback) return result;
  void result.then(callback);
  return undefined;
};

const extend = (namespace, own) =>
  new Proxy(own, {
    get: (target, key) => (key in target ? target[key] : namespace[key]),
  });

const chromeApi = {
  runtime: api.runtime,
  windows: api.windows,
  storage: api.storage,
  alarms: api.alarms,
  tabGroups: api.tabGroups,
  webNavigation: api.webNavigation,
  tabs: api.tabs,
  action: api.browserAction,
  debugger: firefoxDebugger,
  downloads: extend(api.downloads, {
    search: withCallback((query) => api.downloads.search(query)),
  }),
  // Containers keep separate sign-ins on purpose; only the ordinary cookie jar
  // is the user's own profile, the way Chrome has one.
  cookies: extend(api.cookies, {
    getAllCookieStores: async () =>
      (await api.cookies.getAllCookieStores()).filter(({ id }) => id === DEFAULT_STORE),
  }),
  // Firefox keeps this page running by itself.
  offscreen: { createDocument: async () => undefined },
};

Object.defineProperty(globalThis, "chrome", { value: chromeApi, configurable: true, writable: true });
