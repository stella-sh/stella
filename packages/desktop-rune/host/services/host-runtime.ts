// Reloadable Host+Main generation entry point.
// Bundles all of `main/**`, reloadable `host/services/**`, `host/views/**`, `host/media/**`,
// `host/bridge.ts`, `host/platform/native.ts`, workspace packages, and pure-JS dependencies into
// one hot-swappable CommonJS generation evaluated inside a Kernel HostGenerationScope.

import * as zod from "zod";
import { disposeAllLeasedBackendClients } from "@stella/contracts/backend/shared-client";
import * as bridge from "../bridge";
import { engine as bridgeEngine, onEngineEvent } from "../bridge";
import { hostWindows, type BrowserWindow } from "../platform/browser-window";
import { engine } from "../platform/engine";
import { clipboard, shell } from "../platform/native";
import { nativeImage } from "../platform/native-image";
import { registerAudioHooks } from "../platform/audio-player";
import { bootMain } from "./main-boot";
import { installQuitHandling } from "./quit";
import { desktopApiFor, firstAppWindow, resetDesktopServices, uiStateSnapshot, type DesktopApi } from "./desktop-api";
import { createUiHost, disposeUiHost, type UiHost } from "./ui-host";
import { createViewsHost, type ViewsHost } from "../views/views-host";
import { startLocalOwner, disposeLocalOwnerForSwap, localOwnerApi } from "./local-owner";
import { startP2p, stopP2p, hasActiveWireSends } from "./p2p";
import { disposeDraftPreviews } from "./draft-preview";
import { handleControl as handleControlRoute } from "./control";
import { clearMainContext, mainContext } from "./main-context";
import { mediaPage, voicePage } from "../media/media-page";
import { detachLauncherGeneration } from "../../main/launcher-client";
import {
  HOST_HANDOVER_SCHEMA,
  type ApplySettleSpec,
  type HostHandover,
} from "../kernel/handover";
import {
  domActionHooks,
  hostDialogs,
  hostSwapHooks,
  localOwnerServerVault,
  uiHostVault,
  viewsHostVault,
} from "../kernel/platform-vault";
import { currentHostScope, runInHostScope } from "../kernel/host-scope";

export const HANDOVER_SCHEMA = HOST_HANDOVER_SCHEMA;

export function canAdoptHandover(handover: HostHandover): boolean {
  return handover.schema === HANDOVER_SCHEMA && Boolean(handover.windows);
}

export function getZodNamespace(): object {
  return zod;
}

export type HostRuntimeStartOptions = {
  generation: number;
  withEngine: boolean;
  exit(code: number): void;
  handover?: HostHandover | null;
};

export type HostRuntimeStarted = {
  window: BrowserWindow;
  api: DesktopApi;
  uiHost: UiHost;
  viewsHost: ViewsHost;
  uiStateSnapshot: (contents: BrowserWindow["webContents"]) => Record<string, string>;
};

let activeGeneration = 0;
let deferredStartTimer: ReturnType<typeof setImmediate> | null = null;
let tornDown = false;
let activeUiHost: UiHost | null = null;
let activeViewsHost: ViewsHost | null = null;
let activeApi: DesktopApi | null = null;
let controlExtra: Record<string, unknown> = {};

function wireKernelDomHooks(): void {
  registerAudioHooks();
  domActionHooks.readClipboardText = async () => (await engine()?.clipboard.readText().catch(() => null)) ?? clipboard.readText();
  domActionHooks.writeClipboardText = async (text) => clipboard.writeText(text);
  domActionHooks.readClipboardImagePng = async () => {
    const png = await engine()?.clipboard.readImage().catch(() => null);
    return png ? new Uint8Array(png) : null;
  };
  domActionHooks.writeClipboardImagePng = async (png) => clipboard.writeImage(nativeImage.createFromBuffer(Buffer.from(png)));
  domActionHooks.openExternal = (url) => void shell.openExternal(url);
}

export async function start(options: HostRuntimeStartOptions): Promise<HostRuntimeStarted> {
  activeGeneration = options.generation;
  tornDown = false;
  if (deferredStartTimer) { clearImmediate(deferredStartTimer); deferredStartTimer = null; }
  const scope = currentHostScope();
  wireKernelDomHooks();

  await bootMain({
    bridge: options.withEngine ? bridge : undefined,
    exit: options.exit,
    handover: options.handover ?? null,
  });
  installQuitHandling();

  const ctx = mainContext();
  const win =
    (ctx?.state.windowManager?.getFullWindow() as BrowserWindow | null | undefined) ??
    (await firstAppWindow());

  if (options.withEngine && !hostWindows.isMain(win)) {
    hostWindows.bindMain(win);
  }

  const api = desktopApiFor(win.webContents);
  activeApi = api;

  if (process.platform === "win32" && !options.handover) {
    deferredStartTimer = setImmediate(() => {
      deferredStartTimer = null;
      if (tornDown || activeGeneration !== options.generation) return;
      runInHostScope(scope, () => {
        try {
          startLocalOwner();
          if (options.withEngine) startP2p(api);
        } catch (error) {
          console.error("[host-runtime] deferred background services failed:", error);
        }
      });
    });
  } else {
    startLocalOwner();
    if (options.withEngine) startP2p(api);
  }

  const uiHost = createUiHost();
  const viewsHost = createViewsHost(bridgeEngine, onEngineEvent);
  activeUiHost = uiHost;
  activeViewsHost = viewsHost;

  uiHostVault.attach(uiHost, scope);
  viewsHostVault.attach(viewsHost, scope);

  return {
    window: win,
    api,
    uiHost,
    viewsHost,
    uiStateSnapshot,
  };
}

export async function handleControl(req: Request): Promise<Response | null> {
  if (!activeApi) return null;
  return await handleControlRoute(req, { api: activeApi, extra: controlExtra });
}

export async function healthCheck(): Promise<{ ok: boolean; reason?: string }> {
  try {
    const ctx = mainContext();
    if (!ctx) return { ok: false, reason: "mainContext is missing after swap." };
    const wm = ctx.state.windowManager;
    if (!wm) return { ok: false, reason: "windowManager is missing after swap." };
    const win = wm.getFullWindow?.() as BrowserWindow | null | undefined;
    if (!win || win.isDestroyed()) return { ok: false, reason: "Full window is missing or destroyed after swap." };
    if (!ctx.state.appSourceService) return { ok: false, reason: "AppSourceService is missing after swap." };
    if (!activeUiHost || !activeViewsHost) return { ok: false, reason: "UiHost or ViewsHost failed to initialize." };

    // Verify synchronous UI state API works end-to-end through the stable proxy.
    const snap = desktopApiFor(win.webContents).uiState.snapshot();
    if (!snap || typeof snap !== "object") {
      return { ok: false, reason: "Desktop API uiState.snapshot() returned an invalid value." };
    }

    // Verify local-owner loopback backend is attached and responsive.
    if (localOwnerServerVault.endpoint && !localOwnerServerVault.getBackend()) {
      return { ok: false, reason: "LocalOwner backend is detached after swap." };
    }
    const localApi = localOwnerApi();
    if (typeof localApi.call !== "function") {
      return { ok: false, reason: "LocalOwner API is malformed." };
    }

    // Optional verification hook for testing failed health-check rollback deterministically.
    const hook = (globalThis as { __stellaHostHealthCheckHook?: (gen: number) => boolean | string | Promise<boolean | string> }).__stellaHostHealthCheckHook;
    if (typeof hook === "function") {
      const verdict = await hook(activeGeneration);
      if (verdict === false) return { ok: false, reason: "Health check hook returned false." };
      if (typeof verdict === "string" && verdict) return { ok: false, reason: verdict };
    }

    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export async function checkCanTeardown(): Promise<{ ok: true } | { ok: false; reason: string }> {
  const ctx = mainContext();
  const state = ctx?.state ?? {};
  const services = ctx?.services ?? {};

  if (state.showStella?.isActive?.()) {
    return { ok: false, reason: "A recording is currently active." };
  }
  if (services.uiStateService?.state?.isVoiceRtcActive || mediaPage.isBusy || voicePage.isBusy) {
    return { ok: false, reason: "A live voice or media session is currently active." };
  }
  if (state.isDictationActive?.()) {
    return { ok: false, reason: "Dictation is currently active." };
  }
  if (hostDialogs.pending.size > 0) {
    return { ok: false, reason: "A dialog is waiting for a response." };
  }
  if (await state.isMeetingCaptureActive?.().catch(() => false)) {
    return { ok: false, reason: "Meeting capture is currently recording or paused." };
  }
  if (hasActiveWireSends()) {
    return { ok: false, reason: "A paired-computer message or file transfer is currently in progress." };
  }
  return { ok: true };
}

export async function commitHandover(spec: ApplySettleSpec | null): Promise<void> {
  const service = mainContext()?.state.appSourceService as
    | { commitAfterHandover?(spec: ApplySettleSpec | null): Promise<void> }
    | undefined;
  if (service?.commitAfterHandover) {
    await service.commitAfterHandover(spec);
  }
}

export async function commitRollback(spec: ApplySettleSpec | null, reason: string): Promise<void> {
  const service = mainContext()?.state.appSourceService as
    | { commitRollbackAfterHandover?(spec: ApplySettleSpec | null, reason: string): Promise<void> }
    | undefined;
  if (service?.commitRollbackAfterHandover) {
    await service.commitRollbackAfterHandover(spec, reason);
  }
}

export async function finishHotSwappedApply(spec: ApplySettleSpec): Promise<void> {
  const service = mainContext()?.state.appSourceService as
    | { finishHotSwappedApply?(spec: ApplySettleSpec): Promise<void> }
    | undefined;
  if (service?.finishHotSwappedApply) {
    await service.finishHotSwappedApply(spec);
  }
}

export async function teardown(options: { keepRuntime?: boolean; settle?: ApplySettleSpec | null } = {}): Promise<HostHandover> {
  tornDown = true;
  if (deferredStartTimer) { clearImmediate(deferredStartTimer); deferredStartTimer = null; }
  const ctx = mainContext();
  const state = ctx?.state ?? {};
  const services = ctx?.services ?? {};

  const fullWindow = state.windowManager?.getFullWindow?.() as BrowserWindow | null | undefined;
  const overlayWindow = state.overlayController?.getWindow?.() as BrowserWindow | null | undefined;
  const companionPanel = state.companionController?.getPanelWindow?.() as BrowserWindow | null | undefined;
  const viewerSnapshots = (state.viewerWindows?.snapshot?.() ?? []) as Array<{
    windowId: number;
    key: string;
    url: string;
    title?: string;
  }>;
  const backendWatches = (state.backendLiveSnapshot?.() ?? []) as HostHandover["backendLive"]["watches"];

  const handover: HostHandover = {
    schema: HANDOVER_SCHEMA,
    fromGeneration: activeGeneration,
    capturedAt: Date.now(),
    windows: {
      mainWindowId: fullWindow && !fullWindow.isDestroyed() ? fullWindow.id : null,
      mainWindowVisible: Boolean(fullWindow && !fullWindow.isDestroyed() && fullWindow.isVisible()),
      mainWindowMode: fullWindow && !fullWindow.isDestroyed() ? fullWindow.snapshot().mode : "full",
      overlayWindowId: overlayWindow && !overlayWindow.isDestroyed() ? overlayWindow.id : null,
      companionWindowId: companionPanel && !companionPanel.isDestroyed() ? companionPanel.id : null,
      companionExpanded: Boolean(state.companionController?.getState?.()?.expanded),
      companionVisible: Boolean(state.companionController?.isVisible?.()),
      viewerWindowIds: viewerSnapshots.map((v) => v.windowId),
      viewerWindows: viewerSnapshots,
    },
    backendLive: {
      watches: backendWatches,
    },
    startupPainted: Boolean(state.appReady || (fullWindow && !fullWindow.isDestroyed())),
    runtimeDetached: Boolean(state.stellaHostRunner && options.keepRuntime !== false),
    trayActive: Boolean(state.trayController),
    appSource: {
      settle: options.settle ?? null,
      lastPublishedState: state.appSourceService?.getLastPublishedState?.(),
    },
    uiState: services.uiStateService?.snapshot?.(),
  };

  // Detach Kernel facades before releasing generation resources.
  uiHostVault.detachCurrent();
  viewsHostVault.detachCurrent();
  detachLauncherGeneration();

  const safe = (label: string, fn: () => unknown) => {
    try { fn(); } catch (error) { console.error(`[host-runtime] teardown ${label} failed:`, error); }
  };
  const safeAsync = async (label: string, fn: () => Promise<unknown> | unknown) => {
    try { await fn(); } catch (error) { console.error(`[host-runtime] teardown ${label} failed:`, error); }
  };

  safe("p2p", () => stopP2p());
  safe("local-owner", () => disposeLocalOwnerForSwap());
  safe("views-host", () => { activeViewsHost?.dispose(); activeViewsHost = null; });
  safe("ui-host", () => { disposeUiHost(); activeUiHost = null; });
  await safeAsync("draft-previews", () => disposeDraftPreviews());
  safe("media-page", () => {
    mediaPage.dispose();
    if (voicePage !== mediaPage) voicePage.dispose();
  });

  // Handed over, not just stopped: the next generation's service owns the checkout, and anything this one still has in
  // flight or queued refuses to move it (app-source-service `assertLive`).
  safe("app-source", () => {
    const service = state.appSourceService;
    if (typeof service?.handOver === "function") service.handOver();
    else service?.dispose?.();
  });
  safe("backend-live", () => state.backendLiveDispose?.());
  safe("ui-state-kv", () => state.uiStateKvDispose?.());
  safe("wakeword", () => state.wakewordDispose?.());
  safe("show-stella", () => state.showStella?.dispose?.());
  await safeAsync("dictation", () => state.dictationDispose?.());
  safe("window-manager", () => state.windowManager?.dispose?.());
  safe("overlay-detach", () => state.overlayController?.detachForSwap?.());
  safe("companion-detach", () => state.companionController?.detachForSwap?.());
  state.trayController = null;

  safe("in-app-browser-handlers", () => state.inAppBrowserHandlersDispose?.());
  await safeAsync("in-app-browser-bootstrap", () => state.inAppBrowserBootstrapServer?.stop?.());
  await safeAsync("in-app-browser-cdp", () => state.inAppBrowserCdpAdapter?.stop?.());
  safe("in-app-browser-service", () => state.inAppBrowserService?.dispose?.());
  safe("office-preview-bridge", () => state.officePreviewBridgeStop?.());
  await safeAsync("browser-bridge", () => state.stellaBrowserBridgeService?.stop?.());

  safe("auth-refresh", () => services.authService?.stopAuthRefreshLoop?.());
  safe("claude-accounts", () => services.claudeLocalAccounts?.dispose?.());
  safe("claude-updater", () => services.claudeCliUpdater?.dispose?.());
  safe("antigravity-updater", () => services.antigravityCliUpdater?.dispose?.());
  safe("engine-account-access", () => services.engineAccountAccess?.dispose?.());
  safe("saved-values-sync", () => services.savedValuesSync?.dispose?.());
  safe("memory-sync", () => services.memorySync?.dispose?.());
  safe("update-outcomes", () => state.updateOutcomes?.stop?.());
  safe("anonymous-counts", () => services.anonymousCounts?.stop?.());
  safe("global-input-hook", () => services.globalInputHook?.dispose?.());
  await safeAsync("telemetry", () => services.telemetry?.close?.({ timeoutMs: 500, send: false }));
  await safeAsync("local-chat-history", () => services.localChatHistoryService?.close?.());
  safe("backend-clients", () => disposeAllLeasedBackendClients());

  // Detach runtime host runner cleanly WITHOUT shutting down the worker process!
  safe("runner-subs", () => {
    state.localChatUpdateUnsubscribe?.();
    state.localChatUpdateUnsubscribe = null;
    state.piChatEventsUnsubscribe?.();
    state.piChatEventsUnsubscribe = null;
    state.scheduleUpdateUnsubscribe?.();
    state.scheduleUpdateUnsubscribe = null;
  });
  if (state.stellaHostRunner) {
    const runner = state.stellaHostRunner;
    state.stellaHostRunner = null;
    await safeAsync("runtime-detach", () =>
      options.keepRuntime === false
        ? runner.stop({ shutdownRuntime: true, quit: true, exitTimeoutMs: 2_500 })
        : runner.stop({ relaunching: true }),
    );
  }

  activeApi = null;
  controlExtra = {};
  resetDesktopServices();
  clearMainContext();
  // Drop Zod v4's global singleton if it was instantiated inside this generation so GC can reclaim us.
  try {
    const g = globalThis as Record<string, unknown>;
    if (g.__zod_globalRegistry && g.__zod_globalRegistry === (zod as unknown as Record<string, unknown>).globalRegistry) {
      delete g.__zod_globalRegistry;
    }
  } catch {}

  return handover;
}
