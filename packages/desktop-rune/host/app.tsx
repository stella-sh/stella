import { bootMark } from "./services/boot-trace";
import type { EngineSettling } from "./services/main-boot";
import { engineHostReady, engineVmGeneration } from "@stella/node-shared/shared/engine-native";
import { watch, statSync, type FSWatcher } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createElement } from "react";
import * as bridge from "./bridge";
import { command, commitCtx, currentGeneration, engine, listen, now, onEngineEvent, stats } from "./bridge";
import { batched, flushPendingUpdates, modalOpen, pressedByKeys, render, renderChecked, replayLayouts, commitAsSwap, setElementStyler, setPressOnDown, windowPortal } from "./reconciler";
import { createStore, makeUseStore } from "./store";
import { applyUiEnv } from "./services/ui-env";
import { createUiLoader } from "./services/ui-loader";
import { appUiSpec } from "./services/app-ui-spec";
import { scopeDisposerMethod, scopeUiFacing } from "./services/ui-scope";
import { installRendererErrorRouting } from "./services/renderer-errors";
import { scheduleHostShrink } from "./services/memory-trim";
import { launchFrame } from "./services/launch-frame";
import { holdDeliveries, releaseDeliveries, UiEventListeners } from "./platform/ui-events";
import { domHost, installDom } from "./dom";
import { openWindowFrom, type BrowserWindow } from "./platform/browser-window";
import { primaryDisplaySync, screen } from "./platform/screen";
import { WebContents } from "./platform/web-contents";
import { app as platformApp } from "./platform/app";
import { runAsKernel } from "./kernel/host-scope";
import { requestSharedExeBuild, sharedExeStarted } from "./services/shared-exe";
import { restoreHibernation, startHibernation } from "./services/hibernation";
import { wakeFilterAccepts, wakeHostOnChange, type WakeFilter } from "@stella/node-shared/shared/hibernate-holds";
import { engineUiRestored } from "@stella/node-shared/shared/engine-native";
import { CHAT_RESTORED_EVENT } from "@stella/contracts/ui-state";
import {
  desktopApiVault,
  domActionHooks,
  hostSwapHooks,
  nativeTheme,
  uiHostVault,
  viewsHostVault,
} from "./kernel/platform-vault";
import {
  bootInitialHostRuntime,
  getHostSwapStats,
  prefetchInitialHostRuntime,
  swapHostMain,
} from "./kernel/host-swapper";

const SWAP_QUIET_MS = 80;
const SWAP_HOLD_MAX_MS = Number(process.env.STELLA_RUNE_SWAP_HOLD_MS ?? 1000);
const SWAP_FX = process.env.STELLA_RUNE_SWAP_FX !== "0";

const viewportOf = (win: BrowserWindow) => {
  const bounds = win.getBounds();
  return { width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y, devicePixelRatio: primaryDisplaySync().scaleFactor };
};

export async function runHost(options: { bundled?: boolean; runtimeBootFile?: string | null } = {}): Promise<void> {
  const t_boot = now();
  bootMark("host-imports-done");
  const ROOT = join(import.meta.dir, "..");
  const UI_SPEC = appUiSpec();
  const APP_ENTRY = UI_SPEC.entry;
  const APP_DIR = UI_SPEC.dir;
  const SERVICES = process.env.STELLA_RUNE_SERVICES === "1";
  if (SERVICES) prefetchInitialHostRuntime();

  installRendererErrorRouting();
  applyUiEnv();
  const ui = createUiLoader({
    entry: APP_ENTRY,
    tsconfig: UI_SPEC.tsconfig,
    external: UI_SPEC.external,
    bootCache: process.env.STELLA_RUNE_UI_CACHE !== "0",
    modules: "swap",
  });
  ui.warm();

  let swapN = 0;
  async function loadApp(): Promise<any> {
    const mod = await ui.load();
    swapN++;
    return mod;
  }

  const quit = (code: number) => {
    command({ cmd: "quit", code });
    setTimeout(() => process.exit(code), 1000).unref();
  };

  process.on("unhandledRejection", (err) => console.error("[ui] unhandled rejection:", err));
  void listen();

  const APPEARANCE_REV_SYMBOL = Symbol.for("stella.rune.appearanceRev");
  const gSym = globalThis as Record<symbol, unknown>;
  const ENGINE_SETTLING_SYMBOL = Symbol.for("stella.rune.engineSettling");
  const SETTLE_POLL_MS = 4;
  const SETTLE_CAP_MS = 3000;
  const COMMITTED_SYSTEM_APPEARANCE_SYMBOL = Symbol.for("stella.rune.committedSystemAppearance");
  gSym[APPEARANCE_REV_SYMBOL] = Number(gSym[APPEARANCE_REV_SYMBOL] ?? 0);
  const stopAppearanceRevWatch = onEngineEvent("appearance", () => {
    gSym[APPEARANCE_REV_SYMBOL] = Number(gSym[APPEARANCE_REV_SYMBOL] ?? 0) + 1;
  });

  const rebootedInPlace = engineVmGeneration() > 1;
  restoreHibernation();
  const opensOnContent =
    process.platform === "win32" ||
    ((process.platform === "linux" || process.platform === "darwin") &&
      (process.env.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/).includes("open-on-content"));
  if (rebootedInPlace) {
    bootMark("launch-frame-skipped");
  } else if (opensOnContent && process.env.STELLA_RUNE_LAUNCH_FRAME !== "1" && (await ui.hasBootBundle())) {
    const monaSans = join(import.meta.dir, "../ui/theme/fonts/mona-sans.ttf");
    void engine.fonts({ files: [monaSans] }).catch(() => {});
    bootMark("launch-frame-skipped");
  } else {
    render(await launchFrame(engine), { t0: t_boot });
    bootMark("launch-frame");
  }

  let servicesBooted = false;
  let mainWindow: { isVisible(): boolean } | null = null;
  if (SERVICES) {
    scopeDisposerMethod(UiEventListeners.prototype, "on");
    const { window: win } = await bootInitialHostRuntime({
      withEngine: true,
      exit: quit,
      bootFile: options.runtimeBootFile ?? null,
    });
    mainWindow = win;
    const contents = win.webContents;
    const stableApi = desktopApiVault.forContents(contents);

    const dom = installDom({
      url: contents.getURL(),
      appearance: { dark: nativeTheme.shouldUseDarkColors, reducedMotion: nativeTheme.prefersReducedMotion },
      viewport: viewportOf(win),
      uiState: {
        snapshot: () => {
          try { return stableApi.uiState.snapshot(); } catch { return {}; }
        },
        apply: (changes) => stableApi.uiState.apply(changes),
        clear: () => stableApi.uiState.clear(),
        onChanged: (listener) => stableApi.uiState.onChanged(listener),
      },
      clipboard: {
        readText: () => domActionHooks.readClipboardText(),
        writeText: (text) => domActionHooks.writeClipboardText(text),
        readImagePng: () => domActionHooks.readClipboardImagePng(),
        writeImagePng: (png) => domActionHooks.writeClipboardImagePng(png),
      },
      openExternal: (url) => domActionHooks.openExternal(url),
      open: (url, target, features) => { openWindowFrom(win, url, target, features); return null; },
      reload: () => contents.reload(),
    });
    globalThis.addEventListener(CHAT_RESTORED_EVENT, engineUiRestored);

    const g = globalThis as Record<string, unknown>;
    g.desktop = stableApi;
    Object.defineProperty(g, "__stellaUiState", {
      configurable: true,
      get: () => {
        try { return stableApi.uiState.snapshot(); } catch { return {}; }
      },
    });

    runAsKernel(() => {
      nativeTheme.on("updated", () => dom.setAppearance({ dark: nativeTheme.shouldUseDarkColors, reducedMotion: nativeTheme.prefersReducedMotion }));
      win.on("focus", () => dom.setFocused(true));
      win.on("blur", () => dom.setFocused(false));
      dom.setFocused(win.isFocused());
      win.on("show", () => dom.setVisible(true));
      win.on("hide", () => dom.setVisible(false));
      win.on("minimize", () => dom.setVisible(false));
      win.on("restore", () => dom.setVisible(true));
      win.on("resize", () => dom.setViewport(viewportOf(win)));
      win.on("move", () => dom.setViewport(viewportOf(win)));
      for (const change of ["display-added", "display-removed", "display-metrics-changed"] as const) screen.on(change, () => dom.setViewport(viewportOf(win)));
    });

    servicesBooted = true;
    engineHostReady();
    bootMark("services-booted");
    startHibernation();
  } else {
    const { dark, reducedMotion } = await engine.appearance.get().catch(() => ({ dark: true, reducedMotion: false }));
    installDom({
      url: "stella-app://desktop/index.html?window=full",
      appearance: { dark, reducedMotion: reducedMotion === true },
      viewport: { width: Number(process.env.STELLA_RUNE_W ?? 1400), height: Number(process.env.STELLA_RUNE_H ?? 940), devicePixelRatio: 1 },
    });
    engineHostReady();
  }

  stopAppearanceRevWatch();
  const uiLoadedAt = Date.now();
  let app = await loadApp().catch(async (error: unknown) => {
    console.error("[ui] first load failed, building again:", error instanceof Error ? error.message : error);
    const hydration = await import("@stella/node-shared/integrations/app-hydration");
    if (hydration.appHydrationInProgress()) {
      console.error("[ui] waiting for the launcher to finish installing Stella before building the UI");
      await hydration.waitForAppHydration().catch((wait: unknown) => console.error("[ui] install did not finish:", wait instanceof Error ? wait.message : wait));
    }
    ui.freshBuilder();
    return loadApp();
  });
  bootMark("ui-loaded");
  const store = createStore(app.initialState?.() ?? {});
  const g = globalThis as any;
  const READS = ["get", "useStore", "now", "snapshot", "pressedByKeys", "modalOpen", "peers", "computerForConversation", "nearby", "confirming", "presented", "commitGeneration"];
  const uiEngine = bridge.engineApi(bridge.request, bridge.command);
  g.stella = scopeUiFacing({ store, useStore: makeUseStore(store), command, now, engine: uiEngine, on: onEngineEvent, windowPortal, pressedByKeys, modalOpen, setPressOnDown, setElementStyler, commitAsSwap, presented: () => mainWindow?.isVisible() ?? true, commitGeneration: currentGeneration }, READS);
  if (servicesBooted) {
    g.stella.host = scopeUiFacing(uiHostVault.facade, READS);
    g.stella.views = scopeUiFacing(viewsHostVault.facade, ["snapshot", "isViewPath", "isShown", "logs", "syncState", "history", "previewing", "helperStatus"]);
  } else {
    const viewsPath = join(import.meta.dir, "views", "views-host.ts");
    const { createViewsHost } = await import(viewsPath);
    g.stella.views = scopeUiFacing(createViewsHost(engine, onEngineEvent), ["snapshot", "isViewPath", "isShown", "logs", "syncState", "history", "previewing", "helperStatus"]);
  }

  const root = () => ui.wrap(app.Root ? createElement(app.Root) : createElement("window", { id: "main" }, createElement(app.App)));
  const t_loaded = now();
  const settling = gSym[ENGINE_SETTLING_SYMBOL] as EngineSettling | undefined;
  delete gSym[ENGINE_SETTLING_SYMBOL];
  const committedSystemAppearance = () => {
    const committed = gSym[COMMITTED_SYSTEM_APPEARANCE_SYMBOL] as { dark: boolean } | undefined;
    const real = domHost()?.appearance();
    return !committed || !real || committed.dark === real.dark;
  };
  if (settling) {
    bridge.holdFramesUntil(() => {
      if (settling.now() !== "same" || !committedSystemAppearance()) return false;
      bootMark("ui-settled");
      return true;
    });
  }
  render(root(), { t0: t_boot });
  bootMark("ui-rendered");
  if (settling) {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      flushPendingUpdates();
      if (!bridge.framesHeld()) return;
      bridge.releaseFrames();
      bootMark("ui-settled");
    };
    const poll = () => {
      if (released) return;
      if (settling.now()) {
        flushPendingUpdates();
        if (committedSystemAppearance()) return release();
      }
      setTimeout(poll, SETTLE_POLL_MS);
    };
    poll();
    void settling.settled
      .then((timedOut) => (timedOut || engineVmGeneration() > 1 ? new Promise((resolve) => setTimeout(resolve, 0)) : Bun.sleep(SETTLE_CAP_MS)))
      .finally(release);
  }
  sharedExeStarted();
  setTimeout(() => requestSharedExeBuild("boot"), 40_000).unref();
  scheduleHostShrink(8_000, true);
  if (!options.bundled) setTimeout(() => void import("./services/host-bundle").then((b) => b.buildHostBundle()), 10_000).unref();
  if (rebootedInPlace) console.error(`[host] VM generation ${engineVmGeneration()} rebooted in place: UI rendered ${(now() - t_boot).toFixed(1)} ms after the host started`);
  console.error(`[ui] boot ${(t_loaded - t_boot).toFixed(1)} ms load+bundle (${ui.bootFrom() ?? "?"}), first commit ${(now() - t_loaded).toFixed(1)} ms, ${stats.ops} ops / ${stats.bytes} bytes`);

  let watcherPaused = false;
  let heldWhilePaused = 0;
  let pending: ReturnType<typeof setTimeout> | null = null;
  let changed = "";
  let t_seen = 0;
  const builtMtime = new Map<string, number>();
  let appDirWatcher: FSWatcher | null = null;
  const UI_SOURCE: WakeFilter = { suffixes: [".ts", ".tsx", ".json"], skipSuffixes: [".view.tsx", ".view.ts", ".view.jsx", ".view.js"], skipDirs: ["node_modules"] };
  const loadedSince = () => Math.min(uiLoadedAt, (ui.bootBuildStartedAt() ?? uiLoadedAt) - 100);
  let reconciledEarlySaves = false;
  const reconcileEarlySaves = () => {
    if (reconciledEarlySaves || watcherPaused) return;
    reconciledEarlySaves = true;
    void reconcileSaves();
  };
  const reconcileSaves = async () => {
    if (watcherPaused) return;
    try {
      const entries = await readdir(APP_DIR, { recursive: true, withFileTypes: true });
      let newestFile = "";
      let newestMtime = loadedSince();
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const parent = entry.parentPath ?? APP_DIR;
        const rel = parent === APP_DIR ? entry.name : join(parent.slice(APP_DIR.length + 1), entry.name);
        if (!wakeFilterAccepts(UI_SOURCE, rel)) continue;
        const info = await stat(join(APP_DIR, rel)).catch(() => null);
        if (!info || info.mtimeMs <= newestMtime || builtMtime.get(rel) === info.mtimeMs) continue;
        newestMtime = info.mtimeMs;
        newestFile = rel;
      }
      if (newestFile && !watcherPaused && !pending && !watchSwap && builtMtime.get(newestFile) !== newestMtime) {
        builtMtime.set(newestFile, newestMtime);
        t_seen = now();
        changed = newestFile;
        pending = setTimeout(swap, 4);
      }
    } catch {}
  };
  const startUiWatcher = () => {
    if (appDirWatcher || watcherPaused) return;
    appDirWatcher = watch(APP_DIR, { recursive: true }, (_ev, file) => {
      if (!file) {
        if (!watcherPaused) void reconcileSaves();
        return;
      }
      if (!wakeFilterAccepts(UI_SOURCE, file)) return;
      if (watcherPaused) {
        if (heldWhilePaused++ === 0) console.error(`[ui] hot swap held while an update moves the checkout (${file})`);
        return;
      }
      let mtime = -1;
      try { mtime = statSync(join(APP_DIR, file)).mtimeMs; } catch {}
      if (!pending && builtMtime.get(file) === mtime) return;
      builtMtime.set(file, mtime);
      if (!pending) t_seen = now();
      changed = file;
      if (pending) clearTimeout(pending);
      pending = setTimeout(swap, 4);
    });
    wakeHostOnChange(appDirWatcher, UI_SOURCE);
    // Catch any UI file saved between initial load and deferred watcher attach.
    reconcileEarlySaves();
  };
  // Defer recursive directory watching (150+ inotify watches on Linux) off the initial paint & first-key path.
  const uiWatcherTimer = setTimeout(startUiWatcher, 1_500);
  uiWatcherTimer.unref?.();
  process.once("exit", () => {
    clearTimeout(uiWatcherTimer);
    appDirWatcher?.close();
    appDirWatcher = null;
  });

  let watchSwap: Promise<boolean> | null = null;
  let watchSwapStartedAt = 0;
  let watchSwapOk = false;
  function swap() {
    if (pending) clearTimeout(pending);
    pending = null;
    let mtime = 0;
    try { mtime = statSync(join(APP_DIR, changed)).mtimeMs; } catch {}
    watchSwapStartedAt = Date.now();
    const running = applySwap(changed, t_seen, mtime);
    watchSwap = running;
    void running.then((ok) => { if (watchSwap === running) { watchSwapOk = ok; watchSwap = null; } });
    return running;
  }

  const builtByWatcher = (file: string) => {
    const absolute = resolve(ROOT, "../..", file);
    if (!absolute.startsWith(APP_DIR + "/")) return false;
    try { return statSync(absolute).mtimeMs <= watchSwapStartedAt; } catch { return watchSwapStartedAt > 0; }
  };

  function swapForUpdate(paths: string[], opts?: { freshBuilder?: boolean }): Promise<boolean> {
    if (opts?.freshBuilder) {
      ui.freshBuilder();
      return applySwap(paths.join(", ") || "app-source-deps", now());
    }
    if (pending) return swap();
    if (!watchSwap && watchSwapOk && paths.length > 0 && paths.every(builtByWatcher)) return Promise.resolve(true);
    return applySwap(paths.join(", ") || "app-source", now());
  }

  let swapTail: Promise<unknown> = Promise.resolve();
  let swapWaiting: Promise<boolean> | null = null;
  function applySwap(label: string, t0: number, mtime = t0): Promise<boolean> {
    if (swapWaiting) return swapWaiting;
    const run = swapTail.then(() => {
      swapWaiting = null;
      return runSwap(label, t0, mtime);
    });
    swapWaiting = run;
    swapTail = run;
    return run;
  }

  function settled(from: number): Promise<string> {
    return new Promise((done) => {
      const stopInput = onEngineEvent("ev", (e) => { if (e.input) finish("input"); });
      const timer = setInterval(() => {
        const t = now();
        if (t - from > SWAP_HOLD_MAX_MS) finish("deadline");
        else if (t - bridge.lastHeldAt() > SWAP_QUIET_MS) finish("quiet");
      }, 8);
      function finish(why: string) {
        clearInterval(timer);
        stopInput();
        done(why);
      }
    });
  }

  let releaseAt: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    clearTimeout(releaseAt);
    releaseDeliveries();
  };
  onEngineEvent("swapfx", release);
  const holdForSwap = () => {
    holdDeliveries();
    clearTimeout(releaseAt);
    releaseAt = setTimeout(release, SWAP_HOLD_MAX_MS + 1500);
  };

  /** Renders a swapped UI; a component error on the way takes the swap back and renders the previous UI again. */
  function renderSwap(t0: number, previous: typeof app) {
    const failed = renderChecked(root(), { t0, kind: 1 });
    if (!failed) {
      ui.retireReplaced();
      return;
    }
    app = previous;
    ui.revert();
    const again = renderChecked(root(), { t0, kind: 1 });
    if (again) console.error("[ui] the previous UI failed to render again after a failed swap:", again.error);
    ui.retireReplaced();
    throw failed.error instanceof Error ? failed.error : new Error(`a UI component threw while rendering: ${String(failed.error)}`);
  }

  async function runSwap(label: string, t0: number, mtime: number): Promise<boolean> {
    const previous = app;
    try {
      if (SWAP_FX) command({ cmd: "swapfx.warm" });
      const next = await loadApp();
      const t_built = now();
      app = next;
      const { kind, swap } = ui.lastLoad();
      const how = swap && kind !== "fresh" ? `${kind}, ${swap.evaluated} module${swap.evaluated === 1 ? "" : "s"}${swap.reason ? `: ${swap.reason}` : ""}` : kind;
      if (kind === "refresh" && swap?.evaluated === 0) {
        ui.commit();
        console.error(`[ui] hot swap #${swapN} ${label}: no module changed (bundle+load ${(t_built - t0).toFixed(1)} ms)`);
        return true;
      }
      if (SWAP_FX) {
        holdForSwap();
        command({ cmd: "swapfx.begin" });
      }
      if (kind === "refresh") {
        store.set((s) => ({ error: null, swaps: s.swaps + 1 }));
        renderSwap(t0, previous);
        const t_rendered = now();
        store.set({ lastSwapMs: Math.round(t_rendered - t0) });
        console.error(`[ui] hot swap #${swapN} ${label} (${how}): save→seen ${(t0 - mtime).toFixed(1)} ms, bundle+load ${(t_built - t0).toFixed(1)} ms, render ${(t_rendered - t_built).toFixed(1)} ms`);
        return true;
      }
      if (SWAP_HOLD_MAX_MS > 0) bridge.holdFrames();
      replayLayouts(true);
      store.set((s) => ({ error: null, swaps: s.swaps + 1 }));
      renderSwap(t0, previous);
      command({ cmd: "view.restore" });
      const t_rendered = now();
      const held = await settled(t_rendered);
      bridge.releaseFrames();
      replayLayouts(false);
      const t_committed = now();
      store.set({ lastSwapMs: Math.round(t_committed - t0) });
      console.error(`[ui] hot swap #${swapN} ${label} (${how}): save→seen ${(t0 - mtime).toFixed(1)} ms, bundle+load ${(t_built - t0).toFixed(1)} ms, render ${(t_rendered - t_built).toFixed(1)} ms, held ${(t_committed - t_rendered).toFixed(1)} ms (${held})`);
      return true;
    } catch (err) {
      bridge.releaseFrames();
      replayLayouts(false);
      if (SWAP_FX) {
        command({ cmd: "swapfx.cancel" });
        release();
      }
      console.error("[ui] hot swap failed, keeping the running UI:", err);
      store.set({ error: String((err as Error).message ?? err).slice(0, 400) });
      return false;
    }
  }

  const waiters = new Map<string, (v: unknown) => void>();
  let lastInput = now();
  onEngineEvent("rec", (e) => { waiters.get("rec")?.(e.result); waiters.delete("rec"); });
  onEngineEvent("ev", (e) => {
    if (e.input) lastInput = now();
    if (e.e === "key" && app.onKey) batched(() => { commitCtx.ack = e.seq; commitCtx.t0 = e.at; app.onKey(e.chord, store); });
  });

  if (servicesBooted) {
    const reloadWindow = WebContents.host.onReload;
    WebContents.host.onReload = (contents) => {
      reloadWindow?.(contents);
      if (contents.kind === "app") {
        ui.startOver();
        void applySwap("reload", now());
      }
    };
    hostSwapHooks.uiBridge = {
      async apply(paths, opts) {
        const ok = await swapForUpdate(paths, { freshBuilder: opts?.freshBuilder });
        return ok ? { mode: "swap", swaps: swapN } : { mode: "failed", error: store.get().error ?? "swap failed", reloaded: false };
      },
      async quietFor() { return now() - lastInput; },
      freshBuilder() { ui.freshBuilder(); },
      setWatcherPaused(paused: boolean) {
        if (paused && !watcherPaused) heldWhilePaused = 0;
        watcherPaused = paused;
        if (paused && pending) {
          clearTimeout(pending);
          pending = null;
        }
        if (!paused && !appDirWatcher) {
          clearTimeout(uiWatcherTimer);
          startUiWatcher();
        }
      },
    };
  }

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  function rec<T>(label: string, run: () => Promise<T>) {
    return new Promise(async (resolve) => {
      command({ cmd: "recStart", label });
      await run();
      waiters.set("rec", resolve);
      command({ cmd: "recStop" });
    });
  }

  const bench: Record<string, (q: URLSearchParams) => Promise<unknown>> = {
    async scroll(q) {
      const cycles = Number(q.get("cycles") ?? 6);
      const glide = Number(q.get("glide") ?? 0.5);
      return rec("scroll", async () => {
        for (let i = 0; i < cycles; i++) {
          command({ cmd: "scrollTo", target: "chat-scroll", y: 0, spring: glide });
          await sleep(glide * 1000 + 150);
          command({ cmd: "scrollTo", target: "chat-scroll", y: "end", spring: glide });
          await sleep(glide * 1000 + 150);
        }
      });
    },
    async wheel(q) {
      const dur = Number(q.get("dur") ?? 5);
      return rec("wheel", async () => {
        command({ cmd: "scrollRun", target: "chat-scroll", speed: Number(q.get("speed") ?? 4000), dur });
        await sleep(dur * 1000 + 100);
      });
    },
    async sidebar(q) {
      const n = Number(q.get("n") ?? 8);
      return rec("sidebar", async () => {
        for (let i = 0; i < n; i++) {
          batched(() => { commitCtx.t0 = now(); store.set((s) => ({ sidebarOpen: !s.sidebarOpen })); });
          await sleep(450);
        }
      });
    },
    async theme(q) {
      const n = Number(q.get("n") ?? 4);
      return rec("theme", async () => {
        for (let i = 0; i < n; i++) {
          batched(() => store.set((s) => ({ dark: !s.dark })));
          await sleep(700);
        }
      });
    },
    async resize(q) {
      const dur = Number(q.get("dur") ?? 2);
      return rec("resize", async () => {
        command({ cmd: "resizeAnim", w: Number(q.get("w") ?? 1280), h: Number(q.get("h") ?? 820), w2: 860, h2: 620, dur });
        await sleep(dur * 1000 + 200);
      });
    },
    async recstart(q) { command({ cmd: "recStart", label: q.get("label") ?? "external" }); return true; },
    async recstop() { return new Promise((resolve) => { waiters.set("rec", resolve); command({ cmd: "recStop" }); }); },
    async idle(q) {
      const ms = Number(q.get("ms") ?? 3000);
      return rec("idle", () => sleep(ms));
    },
    async set(q) {
      const patch: any = {};
      for (const [k, v] of q) patch[k] = v === "true" ? true : v === "false" ? false : v;
      batched(() => store.set(patch));
      return store.get().dark;
    },
    async scrollto(q) {
      command({ cmd: "scrollTo", target: "chat-scroll", y: Number(q.get("y") ?? 0), spring: Number(q.get("spring") ?? 0) });
      return true;
    },
    async trace(q) { return (await import("./services/trace")).traceRoute(q); },
    async stats() {
      return {
        ...stats,
        swaps: swapN,
        liveGenerations: ui.liveGenerations(),
        host: servicesBooted ? getHostSwapStats() : null,
        rss_mb: process.memoryUsage().rss / 1048576,
        heap_mb: process.memoryUsage().heapUsed / 1048576,
      };
    },
    async "host-swap-stats"(q) {
      if (q.get("gc") === "1") {
        Bun.gc(true);
        Bun.shrink();
      }
      return {
        ...getHostSwapStats(),
        uiLiveGenerations: ui.liveGenerations(),
        rss_mb: Math.round((process.memoryUsage().rss / 1048576) * 10) / 10,
        heap_mb: Math.round((process.memoryUsage().heapUsed / 1048576) * 10) / 10,
        pid: process.pid,
      };
    },
    async "host-swap"(q) {
      const n = Math.max(1, Number(q.get("n") ?? 1));
      const results = [];
      for (let i = 0; i < n; i++) {
        results.push(await swapHostMain({
          reason: q.get("reason") ?? `ctl-swap-${i + 1}`,
          paths: [],
          hasUiChanges: q.get("ui") === "1",
          hasDepChanges: q.get("deps") === "1",
          freshBuilder: q.get("fresh") === "1",
        }));
      }
      if (q.get("gc") === "1") {
        await sleep(200);
        Bun.gc(true);
        Bun.shrink();
      }
      return { results, stats: getHostSwapStats() };
    },
    async swap(q) {
      const n = Number(q.get("n") ?? 1);
      const rss = () => { Bun.gc(true); return Math.round(process.memoryUsage().rss / 1048576 * 10) / 10; };
      const samples = [rss()];
      for (let i = 1; i <= n; i++) {
        await applySwap(`bench ${i}`, now());
        if (i % 10 === 0 || i === n) samples.push(rss());
      }
      await sleep(2600);
      return { swaps: swapN, rss_mb: samples, settled_rss_mb: rss() };
    },
    async quit() {
      if (servicesBooted) setTimeout(() => platformApp.quit(), 50);
      else setTimeout(() => command({ cmd: "quit" }), 50);
      return true;
    },
  };

  const port = Number(process.env.STELLA_RUNE_CTL_PORT ?? 0);
  if (port) {
    Bun.serve({
      port,
      hostname: "127.0.0.1",
      idleTimeout: 255,
      async fetch(req) {
        if (servicesBooted) {
          const handled = await hostSwapHooks.handleControl(req);
          if (handled) return handled;
        }
        const u = new URL(req.url);
        if (u.pathname === "/control/input") {
          const body = await req.json() as { events: unknown[]; window?: string };
          return Response.json(await engine.control.input(body.events as any, body.window ?? u.searchParams.get("window") ?? undefined));
        }
        if (u.pathname === "/control/elements") {
          return Response.json(await engine.control.elements(u.searchParams.get("window") ?? undefined, u.searchParams.get("key") ?? undefined));
        }
        if (u.pathname === "/control/screenshot") {
          const q = (k: string) => u.searchParams.get(k) ?? undefined;
          return Response.json(await engine.control.screenshot(q("path") ?? "", q("window")).catch((e: Error) => ({ error: e.message })));
        }
        if (u.pathname === "/control/record") {
          const q = (k: string) => u.searchParams.get(k) ?? undefined;
          const n = (k: string) => (q(k) === undefined ? undefined : Number(q(k)));
          return Response.json(await engine.control.record(q("dir") ?? "", { fps: n("fps"), seconds: n("seconds"), window: q("window") }).catch((e: Error) => ({ error: e.message })));
        }
        if (u.pathname === "/control/request") {
          const body = await req.json() as { cmd: string } & Record<string, unknown>;
          return Response.json(await engine.request(body.cmd, body).catch((e: Error) => ({ error: e.message })));
        }
        const fn = bench[u.pathname.slice(1)];
        if (!fn) return new Response("unknown", { status: 404 });
        return Response.json(await fn(u.searchParams));
      },
    });
    console.error(`[ui] bench control on 127.0.0.1:${port}`);
  }
}
