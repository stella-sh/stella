/// <reference path="./natives.d.ts" />
// host/dom (window, document, storage, matchMedia, animation frames) over the app's natives,
// installed before any UI module evaluates: entry.ts imports this ahead of the app, and ES
// module evaluation runs imports in order. Static imports keep the bundle out of Bun's
// lazy-init wrapping, which drops namespace re-exports (zod's `util`).

import "./polyfills";
import "./launch-server";
import "./id-base";
import "./bun-shim";
import { installDom } from "../../desktop-rune/host/dom";
import { scopeCallbackScheduler } from "../../desktop-rune/host/services/ui-scope";
import { isSecretStored, isSharedKey, launchServer, moveSecretsToKeychain, REGISTRY_PREFIX, SECRET_KEYS, storageScopeFor, storedGet, storedRemove, storedSet } from "./servers";
import { seedPhoneOnboarding } from "./onboarding-gate";
import { isOnline } from "./connectivity";

const env = __native.env;

// Native preference stores cut a key at a NUL (UserDefaults keeps "a" of "a\u0000b"), and the UI
// joins key parts with one (the saved owner identity's account key), so keys go to native storage
// with each NUL as a private-use character no key otherwise contains.
const NUL = /\u0000/g;
const NUL_STORED = /\uE000/g;

// Each server keeps its own UI state (its session, its account's caches), as packages/mobile keeps
// each server's secure store items under its own prefix: Stella's own at the top level, a
// self-hosted one under `srv.<id>.`. How the app looks is shared (servers.ts `isSharedKey`); the
// server registry's own keys are never the UI's.
const scope = storageScopeFor(launchServer.id);
const toStored = (key: string) => {
  const k = key.replace(NUL, "\uE000");
  return scope && !isSharedKey(key) ? `${scope}${k}` : k;
};
/** The UI's key for a stored one, or null when it belongs to another server or the registry. */
const fromStored = (stored: string): string | null => {
  if (stored.startsWith(REGISTRY_PREFIX)) return null;
  const key = stored.replace(NUL_STORED, "\u0000");
  if (scope) {
    if (key.startsWith(scope)) return key.slice(scope.length);
    return isSharedKey(key) ? key : null;
  }
  return key.startsWith("srv.") ? null : key;
};

/** localStorage over the app's own storage (UserDefaults on iOS, the session in the Keychain), so values survive restarts. */
function nativeUiState() {
  seedPhoneOnboarding();
  moveSecretsToKeychain();
  // A phone follows the system's light and dark mode until the person picks one (the desktop
  // defaults to dark once onboarding is done).
  if (__native.storageGet("stella-color-mode") === null) __native.storageSet("stella-color-mode", "system");
  return {
    snapshot() {
      const out: Record<string, string> = {};
      for (const k of __native.storageKeys()) {
        if (isSecretStored(k)) continue; // only ever from the Keychain
        const key = fromStored(k);
        if (key === null) continue;
        const v = __native.storageGet(k);
        if (v !== null) out[key] = v;
      }
      for (const key of SECRET_KEYS) {
        const stored = toStored(key);
        if (!isSecretStored(stored)) continue;
        const v = storedGet(stored);
        if (v !== null) out[key] = v;
      }
      return out;
    },
    apply(changes: Record<string, string | null>) {
      for (const [k, v] of Object.entries(changes)) {
        if (v === null) storedRemove(toStored(k));
        else storedSet(toStored(k), v);
      }
    },
    clear() {
      for (const k of __native.storageKeys()) if (fromStored(k) !== null) __native.storageRemove(k);
      for (const key of SECRET_KEYS) storedRemove(toStored(key));
    },
    onChanged: () => () => {},
  };
}

// A dev sign-in hands the app a one-time token the way the web app gets one (`#ott=`), which
// auth-session.ts redeems at load. Only the dev launch environment sets it.
const ott = env.env.STELLA_OTT;

export const dom = installDom({
  url: `stella-app://mobile/index.html?window=full${ott ? `#ott=${encodeURIComponent(ott)}` : ""}`,
  appearance: { dark: env.dark },
  viewport: { width: env.width, height: env.height, devicePixelRatio: env.scale },
  uiState: nativeUiState(),
  clipboard: {
    // The app reads the system clipboard (UIPasteboard, ClipboardManager) through the engine's `clipboard.read`.
    readText: async () => (await (globalThis as any).stella?.engine?.clipboard.readText().catch(() => "")) ?? "",
    writeText: async (text: string) => { __native.post(JSON.stringify({ cmd: "clipboard.writeText", text })); },
  },
  openExternal: (url: string) => __native.post(JSON.stringify({ cmd: "openURL", url })),
});
// host/dom sets a fixed `navigator.onLine: true` (a computer's host has no signal of its own); the
// phone's is real, from its requests (connectivity.ts), with window `online` / `offline` events.
Object.defineProperty(globalThis.navigator, "onLine", { get: isOnline, configurable: true });


// Replace host/dom's 60 Hz setTimeout animation-frame shim with iOS CADisplayLink-synced frames
// so continuous UI animations (e.g. dictation waveform) run 1:1 with vsync (120 Hz ProMotion /
// 60 Hz hot) with zero timer drift or beat hitches.
if (__native.requestFrame) {
  const g = globalThis as any;
  const startNow: number = g.__perfStartNow ?? 0;
  let nextHandle = 1;
  let requested = false;
  const callbacks = new Map<number, (t: number) => void>();
  g.__rafFire = (atMs: number) => {
    requested = false;
    if (callbacks.size === 0) return;
    const batch = [...callbacks.values()];
    callbacks.clear();
    const t = atMs - startNow;
    for (const cb of batch) {
      try { cb(t); } catch (error) { console.error("[dom] animation frame callback failed:", error); }
    }
  };
  g.requestAnimationFrame = (cb: (t: number) => void) => {
    const handle = nextHandle++;
    callbacks.set(handle, cb);
    if (!requested) {
      requested = true;
      __native.requestFrame!();
    }
    return handle;
  };
  g.cancelAnimationFrame = (handle: number) => {
    callbacks.delete(handle);
  };
  scopeCallbackScheduler(g, "requestAnimationFrame", "cancelAnimationFrame");
}
