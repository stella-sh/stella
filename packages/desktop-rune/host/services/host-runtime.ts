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
import { HOST_HANDOVER_SCHEMA, type HostHandover } from "../kernel/handover";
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

  const stillAuthorized = () => {
    if (tornDown || activeGeneration !== options.generation || scope?.revoked) {
      throw new Error(`Host generation ${options.generation} was replaced while it started.`);
    }
  };

  await bootMain({
    bridge: options.withEngine ? bridge : undefined,
    exit: options.exit,
    handover: options.handover ?? null,
  });
  stillAuthorized();
  installQuitHandling();

  const ctx = mainContext();
  const win =
    (ctx?.state.windowManager?.getFullWindow() as BrowserWindow | null | undefined) ??
    (await firstAppWindow());
  stillAuthorized();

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
