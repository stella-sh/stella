/// <reference path="./natives.d.ts" />
// The phone's JS entry, the counterpart of the desktop host's host/app.tsx (without services
// and file watching): the bridge and reconciler of packages/desktop-rune/host over the app's
// natives, host/dom for desktop-ui's logic (boot-dom.ts, first), then the phone app (ui/App.tsx).

import { dom } from "./boot-dom";
import { createElement } from "react";
import { command, engine, listen, now, onEngineEvent } from "../../desktop-rune/host/bridge";
import { pressedByKeys, render, windowPortal } from "../../desktop-rune/host/reconciler";
import { createStore, makeUseStore } from "../../desktop-rune/host/store";
import * as app from "../ui/App";
import { notePhoneAppearance } from "../ui/phone/insets";
import { createPhoneViews } from "./views";
import { startPhoneCalls } from "../ui/phone/calls/runtime";
import { startPush } from "../ui/native/push";
import { installBackButton } from "../ui/phone/back";
import { installAudioHost } from "./audio-host";
import { restoreComputerMode } from "../ui/computer/computer-mode";
import { listenForPairingLinks } from "../ui/computer/ConnectComputer";
import { listenForServerPairingLinks } from "../ui/servers/ConnectServer";
import { listenForWidgetLinks } from "../ui/phone/home-widget";
import { listenForInviteLinks } from "../ui/phone/messages/invite";
import { installJsPerf } from "./jsperf";
import { installTrace } from "./trace";
import { installNetLedger } from "./net-ledger";
import { installReplay } from "./replay";
import { phoneConversationCache } from "./conversation-cache";
import { watchSignInAfterUpdate } from "./migration";
import { importLegacyOutbox } from "./legacy-import";
import { installLagReport } from "./lag-report";
import { phoneChatEvidence } from "./chat-evidence";
import { phoneMediaOutputs } from "./media-outputs";
import { errorFrames, installDiagnostics } from "./diagnostics";
import { StartupError, StartupGuard } from "../ui/phone/StartupError";
import { recheckConnectivity } from "./connectivity";
import { onPhoneEvent } from "../ui/native/app";

const t0 = __native.now();
let diagnostics: ReturnType<typeof installDiagnostics> | null = null;

try {
  void listen();
  const env = __native.env;
  // First, so its measure of each task wraps everything installed after it.
  const lag = installLagReport();
  diagnostics = installDiagnostics();
  if (env.env.STELLA_JSPERF === "1") installJsPerf();
  if (env.env.STELLA_NET_LEDGER === "1") installNetLedger();
  if (env.env.STELLA_TRACE === "1") installTrace();
  if (env.env.STELLA_REPLAY === "1") installReplay();
  // The chat's cache of the last session (what Electron's SQLite store is on a computer), so a
  // launch shows the latest messages at once and syncs on top.
  const conversationCache = phoneConversationCache();
  (globalThis as { __stellaConversationCache?: unknown }).__stellaConversationCache = conversationCache;
  // The preview cards under a reply for its Drive pictures, videos and pages.
  (globalThis as { __stellaChatEvidence?: unknown }).__stellaChatEvidence = phoneChatEvidence;
  // A finished media job's file (a generated picture), saved on the phone for its card to show.
  (globalThis as { __stellaMediaOutputs?: unknown }).__stellaMediaOutputs = phoneMediaOutputs;
  onEngineEvent("appearance", (a: any) => {
    dom.setAppearance({ dark: !!a.dark, reducedMotion: a.reducedMotion === true });
    notePhoneAppearance(a);
  });
  // After a reload (app.reload, on switching servers) the engine's appearance is already settled
  // and sends no event, so the new JS asks for it: the safe area and keyboard as they are.
  if ((env.reloads ?? 0) > 0) {
    // The engine's drawer stage outlives a run too: the new one starts with it shut.
    command({ cmd: "stage", reset: true });
    void engine.appearance.get().then((a: any) => {
      dom.setAppearance({ dark: !!a.dark, reducedMotion: a.reducedMotion === true });
      notePhoneAppearance(a);
    }, () => {});
  }
  // Backgrounding and coming back, as a browser tab's visibility and focus: the chat socket
  // checks itself and reconnects on `visibilitychange` (use-conversation), timers catch up.
  onEngineEvent("app.visible", ({ visible }) => {
    if (!visible) conversationCache.flush();
    lag.setVisible(visible);
    if (!visible) lag.leaving();
    if (!visible) diagnostics?.leaving();
    dom.setVisible(visible);
    dom.setFocused(visible);
  });
  // While offline, coming back to the front or the system's network-back event (Push's `online`,
  // from NWPathMonitor / ConnectivityManager) checks the network at once instead of at the next retry.
  onEngineEvent("app.visible", ({ visible }) => { if (visible) recheckConnectivity(); });
  onPhoneEvent<{ kind?: string }>("push", (e) => { if (e.kind === "online") recheckConnectivity(); });
  const store = createStore((app as any).initialState?.() ?? {});
  (globalThis as any).stella = { store, useStore: makeUseStore(store), command, now, engine, on: onEngineEvent, windowPortal, pressedByKeys, views: createPhoneViews(), phone: { env, post: (m: object) => __native.post(JSON.stringify(m)) } };
  installAudioHost();
  installBackButton();
  watchSignInAfterUpdate();
  importLegacyOutbox();
  // The direct device link: a computer the phone was using opens again, and its links pair.
  if (env.env.STELLA_PHONE_UI !== "probe") {
    restoreComputerMode();
    listenForPairingLinks();
    listenForServerPairingLinks();
    listenForWidgetLinks();
    listenForInviteLinks();
  }
  // A render error anywhere shows what failed and a reload, instead of React leaving an empty screen;
  // an over-the-air bundle that fails so is dropped for the baked one (`bundle.failed`, Ota.swift / Ota.kt).
  const guarded = createElement(StartupGuard, {
    onError: (e: unknown) => {
      diagnostics?.snapshot("ui-error", e);
      bundleFailed("ui-error", e);
    },
  }, createElement(app.Root));
  render(guarded, { t0: performance.timeOrigin + (t0 - __native.now()) + performance.now() });
  __native.post(JSON.stringify({ cmd: "firstContent" }));
  (globalThis as { __stellaTrace?: { mark(name: string): void } }).__stellaTrace?.mark("js.first.render");
  console.info(`[phone] first render ${(__native.now() - t0).toFixed(1)} ms after app start`);
  if (env.env.STELLA_PHONE_UI !== "probe") void startPhoneCalls();
  // Dev launches can pass STELLA_PUSH=0 to leave notifications alone (no permission prompt).
  if (env.env.STELLA_PHONE_UI !== "probe" && env.env.STELLA_PUSH !== "0") startPush();
} catch (e) {
  console.error("[phone] boot failed", e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e));
  // What failed, on screen, rather than nothing; and the run's log to the user's Drive.
  try {
    render(createElement(StartupError, { error: e }));
  } catch (inner) {
    console.error("[phone] the error screen failed too", String(inner));
  }
  __native.post(JSON.stringify({ cmd: "diag.snapshot", reason: "boot-failed", frames: errorFrames(e) }));
  bundleFailed("boot-failed", e);
  __native.post(JSON.stringify({ cmd: "firstContent" }));
}

/** Tells the native side this bundle can't run: an over-the-air one is set aside and the baked one starts in its place (the baked one ignores it). */
function bundleFailed(reason: string, e: unknown) {
  const message = e instanceof Error ? e.message : String(e ?? "");
  __native.post(JSON.stringify({ cmd: "bundle.failed", reason, message: message.slice(0, 300) }));
}
