import * as bridgeIo from "./bridge-io";
import * as checkoutMove from "./checkout-move";
import * as hostScope from "./host-scope";
import * as handover from "./handover";
import * as kernelFiles from "./kernel-files";
import * as nativeTimers from "./native-timers";
import * as platformVault from "./platform-vault";
import * as reconciler from "../reconciler";
import * as store from "../store";
import * as domIndex from "../dom/index";
import * as domDocument from "../dom/document";
import * as domMedia from "../dom/media";
import * as domMediaElement from "../dom/media-element";
import * as domStorage from "../dom/storage";
import * as domIntl from "../dom/intl";
import * as domWebsocket from "../dom/websocket";
import * as domIdle from "../dom/idle";
import * as bootTrace from "../services/boot-trace";
import * as uiMode from "../services/ui-mode";
import * as sourceStamps from "../services/source-stamps";
import * as memoryTrim from "../services/memory-trim";
import * as hostModules from "../services/host-modules";
import * as uiScope from "../services/ui-scope";
import * as transparentFrames from "../services/transparent-frames";
import * as uiLoader from "../services/ui-loader";
import * as uiRegistry from "../services/ui-registry";
import * as uiCache from "../services/ui-cache";
import * as uiReady from "../services/ui-ready";
import * as uiModulesFormat from "../services/ui-modules-format";
import * as appUiSpec from "../services/app-ui-spec";
import * as launchFrame from "../services/launch-frame";
import * as rendererErrors from "../services/renderer-errors";
import * as trace from "../services/trace";
import * as drawnMenus from "../services/drawn-menus";
import * as updateTransitionScene from "../services/update-transition-scene";
import * as hostBundle from "../services/host-bundle";
import * as sharedExe from "../services/shared-exe";
import * as hermesModules from "../services/hermes-modules";
import * as platformEngine from "../platform/engine";
import * as platformUiEvents from "../platform/ui-events";
import * as platformClone from "../platform/clone";
import * as platformApp from "../platform/app";
import * as platformProcessSingleton from "../platform/process-singleton";
import * as platformV8Value from "../platform/v8-value";
import * as platformFdSocket from "../platform/fd-socket";
import * as platformScreen from "../platform/screen";
import * as platformBrowserWindow from "../platform/browser-window";
import * as platformWebContents from "../platform/web-contents";
import * as platformSession from "../platform/session";
import * as platformChromium from "../platform/chromium";
import * as platformChromiumPage from "../platform/chromium-page";
import * as platformChromiumProfiles from "../platform/chromium-profiles";
import * as platformChromeRuntime from "../platform/chrome-runtime";
import * as platformZip from "../platform/zip";
import * as platformNativeImage from "../platform/native-image";
import * as platformEncodedImageSize from "../platform/encoded-image-size";
import type { HostGenerationScope } from "./host-scope";

const BASE_MODULES: Record<string, unknown> = {
  "@stella-kernel/host/kernel/bridge-io": bridgeIo,
  "@stella-kernel/host/kernel/checkout-move": checkoutMove,
  "@stella-kernel/host/kernel/host-scope": hostScope,
  "@stella-kernel/host/kernel/native-timers": nativeTimers,
  "@stella-kernel/host/kernel/handover": handover,
  "@stella-kernel/host/kernel/kernel-files": kernelFiles,
  "@stella-kernel/host/kernel/platform-vault": platformVault,
  "@stella-kernel/host/kernel/index": { ...bridgeIo, ...hostScope, ...handover, ...kernelFiles, ...platformVault },
  "@stella-kernel/host/reconciler": reconciler,
  "@stella-kernel/host/store": store,
  "@stella-kernel/host/dom/index": domIndex,
  "@stella-kernel/host/dom/idle": domIdle,
  "@stella-kernel/host/dom/document": domDocument,
  "@stella-kernel/host/dom/media": domMedia,
  "@stella-kernel/host/dom/media-element": domMediaElement,
  "@stella-kernel/host/dom/storage": domStorage,
  "@stella-kernel/host/dom/intl": domIntl,
  "@stella-kernel/host/dom/websocket": domWebsocket,
  "@stella-kernel/host/services/boot-trace": bootTrace,
  "@stella-kernel/host/services/ui-mode": uiMode,
  "@stella-kernel/host/services/source-stamps": sourceStamps,
  "@stella-kernel/host/services/memory-trim": memoryTrim,
  "@stella-kernel/host/services/host-modules": hostModules,
  "@stella-kernel/host/services/ui-scope": uiScope,
  "@stella-kernel/host/services/transparent-frames": transparentFrames,
  "@stella-kernel/host/services/ui-loader": uiLoader,
  "@stella-kernel/host/services/ui-registry": uiRegistry,
  "@stella-kernel/host/services/ui-cache": uiCache,
  "@stella-kernel/host/services/ui-ready": uiReady,
  "@stella-kernel/host/services/ui-modules-format": uiModulesFormat,
  "@stella-kernel/host/services/app-ui-spec": appUiSpec,
  "@stella-kernel/host/services/launch-frame": launchFrame,
  "@stella-kernel/host/services/renderer-errors": rendererErrors,
  "@stella-kernel/host/services/trace": trace,
  "@stella-kernel/host/services/drawn-menus": drawnMenus,
  "@stella-kernel/host/services/update-transition-scene": updateTransitionScene,
  "@stella-kernel/host/services/host-bundle": hostBundle,
  "@stella-kernel/host/services/shared-exe": sharedExe,
  "@stella-kernel/host/services/hermes-modules": hermesModules,
  "@stella-kernel/host/platform/engine": platformEngine,
  "@stella-kernel/host/platform/ui-events": platformUiEvents,
  "@stella-kernel/host/platform/clone": platformClone,
  "@stella-kernel/host/platform/app": platformApp,
  "@stella-kernel/host/platform/process-singleton": platformProcessSingleton,
  "@stella-kernel/host/platform/v8-value": platformV8Value,
  "@stella-kernel/host/platform/fd-socket": platformFdSocket,
  "@stella-kernel/host/platform/screen": platformScreen,
  "@stella-kernel/host/platform/browser-window": platformBrowserWindow,
  "@stella-kernel/host/platform/web-contents": platformWebContents,
  "@stella-kernel/host/platform/session": platformSession,
  "@stella-kernel/host/platform/chromium": platformChromium,
  "@stella-kernel/host/platform/chromium-page": platformChromiumPage,
  "@stella-kernel/host/platform/chromium-profiles": platformChromiumProfiles,
  "@stella-kernel/host/platform/chrome-runtime": platformChromeRuntime,
  "@stella-kernel/host/platform/zip": platformZip,
  "@stella-kernel/host/platform/native-image": platformNativeImage,
  "@stella-kernel/host/platform/encoded-image-size": platformEncodedImageSize,
};

const KERNEL_PREFIX = "@stella-kernel/";

/** A kernel module by its `@stella-kernel/…` id, unscoped (the kernel's own view of it). */
export const kernelModule = (id: string): unknown => BASE_MODULES[id];

export function isKernelModuleId(id: string): boolean {
  return id.startsWith(KERNEL_PREFIX);
}

export function createGenerationModuleResolver(scope: HostGenerationScope) {
  const cache = new Map<string, unknown>();

  /** Resolves the active HostGenerationScope, falling back to this generation's lexical scope if
   *  AsyncLocalStorage context was dropped across a native async boundary (never when explicitly in Kernel). */
  const effectiveScope = (): HostGenerationScope | null => {
    const raw = hostScope.rawHostScopeStore();
    if (raw === hostScope.KERNEL_SCOPE_SENTINEL) return null;
    if (raw) return raw;
    return scope.disposed ? null : scope;
  };

  const REG_METHODS = new Set<string | symbol>(["on", "once", "addListener", "prependListener", "prependOnceListener"]);
  const scopeEmitterProxy = <T extends object>(emitter: T): T => {
    const cachedMethods = new Map<PropertyKey, { raw: Function; wrapped: Function }>();
    return new Proxy(emitter, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        let cached = cachedMethods.get(prop);
        if (!cached || cached.raw !== value) {
          const wrapped = REG_METHODS.has(prop)
            ? function (this: unknown, ...args: unknown[]) {
                return hostScope.runInHostScope(effectiveScope(), () => value.apply(target, args));
              }
            : value.bind(target);
          cached = { raw: value, wrapped };
          cachedMethods.set(prop, cached);
        }
        return cached.wrapped;
      },
      set(target, prop, val) {
        return Reflect.set(target, prop, val, target);
      },
    });
  };

  const scopedHostScope = () => ({
    ...hostScope,
    currentHostScope: effectiveScope,
  });

  const scopedPlatformApp = () => ({
    ...platformApp,
    app: scopeEmitterProxy(platformApp.app),
  });

  const scopedPlatformScreen = () => ({
    ...platformScreen,
    screen: scopeEmitterProxy(platformScreen.screen),
  });

  const scopedPlatformVault = () => ({
    ...platformVault,
    nativeTheme: scopeEmitterProxy(platformVault.nativeTheme),
    powerMonitor: scopeEmitterProxy(platformVault.powerMonitor),
  });

  const scopedBridgeIo = () => ({
    ...bridgeIo,
    onEngineEvent: (...args: Parameters<typeof bridgeIo.onEngineEvent>) => {
      const s = effectiveScope();
      if (!s) return bridgeIo.onEngineEvent(...args);
      return s.trackSubscription(bridgeIo.onEngineEvent)(...args);
    },
  });

  const scopedPlatformEngine = () => ({
    ...platformEngine,
    onEngine: (...args: Parameters<typeof platformEngine.onEngine>) => {
      const s = effectiveScope();
      if (!s) return platformEngine.onEngine(...args);
      return s.trackSubscription(platformEngine.onEngine)(...args);
    },
  });

  const scopedBrowserWindow = () => {
    const rawHostWindows = platformBrowserWindow.hostWindows;
    const trackedSubscribe = scope.trackSubscription(rawHostWindows.subscribe);
    const boundHostWindowMethods = new Map<PropertyKey, { raw: Function; bound: Function }>();
    const wrappedHostWindows = new Proxy(rawHostWindows, {
      get(target, prop) {
        if (prop === "subscribe") return trackedSubscribe;
        const v = Reflect.get(target, prop, target);
        if (typeof v !== "function") return v;
        let cached = boundHostWindowMethods.get(prop);
        if (!cached || cached.raw !== v) {
          cached = { raw: v, bound: v.bind(target) };
          boundHostWindowMethods.set(prop, cached);
        }
        return cached.bound;
      },
    });
    const scopedOnWindowsAllClosed = (handler: () => void) => {
      if (scope.disposed) return;
      const wrapped = () => {
        if (scope.disposed) return;
        hostScope.runInHostScope(scope, handler);
      };
      platformBrowserWindow.onWindowsAllClosed(wrapped);
      scope.onDispose(() => {
        platformBrowserWindow.onWindowsAllClosed(() => {});
      });
    };
    return {
      ...platformBrowserWindow,
      hostWindows: wrappedHostWindows,
      onWindowsAllClosed: scopedOnWindowsAllClosed,
    };
  };

  const scopedWebContents = () => ({
    ...platformWebContents,
    serveInBrowser: scope.trackSubscription(platformWebContents.serveInBrowser),
  });

  const scopedFs = scope.createScopedFs();
  const scopedNet = scope.createScopedNet();
  const scopedHttp = scope.createScopedHttp();

  return (id: string): unknown | undefined => {
    if (id === "node:fs" || id === "fs") return scopedFs;
    if (id === "node:net" || id === "net") return scopedNet;
    if (id === "node:http" || id === "http") return scopedHttp;
    if (!id.startsWith(KERNEL_PREFIX)) return undefined;
    if (cache.has(id)) return cache.get(id);
    let resolved: unknown;
    if (id === "@stella-kernel/host/kernel/bridge-io") resolved = scopedBridgeIo();
    else if (id === "@stella-kernel/host/kernel/host-scope") resolved = scopedHostScope();
    else if (id === "@stella-kernel/host/kernel/platform-vault") resolved = scopedPlatformVault();
    else if (id === "@stella-kernel/host/platform/app") resolved = scopedPlatformApp();
    else if (id === "@stella-kernel/host/platform/screen") resolved = scopedPlatformScreen();
    else if (id === "@stella-kernel/host/platform/engine") resolved = scopedPlatformEngine();
    else if (id === "@stella-kernel/host/platform/browser-window") resolved = scopedBrowserWindow();
    else if (id === "@stella-kernel/host/platform/web-contents") resolved = scopedWebContents();
    else resolved = BASE_MODULES[id];
    if (resolved === undefined) {
      throw new Error(`Unknown Stella Kernel module: ${id}`);
    }
    cache.set(id, resolved);
    return resolved;
  };
}
