import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { app, type BrowserWindow } from "../../host/platform/index.ts";
import { UiStateStore } from "@stella/node-shared/ui-state/store";
import {
  sanitizeUiStateChanges,
  VIEW_STATE_KEY_PREFIX,
  type UiStateChanges,
} from "@stella/contracts/ui-state";
import {
  applyUiStateLocaleChanges,
  bindUiStateLocale,
} from "../services/i18n-service.js";
import { notifyFromWindow, subscribe, syncCall } from "./define.js";
import { uiStateKvChanged } from "./events.js";

export type UiStateKvApiOptions = {
  stellaDataDirPath: string;
  getAllWindows: () => BrowserWindow[];
};

const sharedAcrossWindows = (changes: UiStateChanges): UiStateChanges =>
  Object.fromEntries(
    Object.entries(changes).filter(([key]) => !key.startsWith(VIEW_STATE_KEY_PREFIX)),
  );

/**
 * What a window restores after Stella went down without quitting (a crash, the engine or its
 * display connection lost): what the person wrote and read, never what was open. A dialog, viewer,
 * panel or page that was open may be what took Stella down, and reopening it on every start is a
 * crash loop. Every other `view.` key (open dialogs, viewers, panels, menus, detached windows) is
 * dropped, so a new kind of surface is dropped too.
 */
const KEPT_AFTER_CRASH = new Set([
  "composer.owner",
  "composer.tabs",
  "chat.attachmentsExpanded",
  "showStella.hintsShown",
  "settings.tab",
  "whatsNew.selected",
  // Scroll positions and unsent text in fields (`data-view-key`).
  "dom",
]);

const keptAfterCrash = (key: string, value: string): boolean => {
  const name = key.slice(VIEW_STATE_KEY_PREFIX.length);
  if (KEPT_AFTER_CRASH.has(name)) return true;
  // The chat a person was in stays; any other page (an app, a view, a settings page) doesn't.
  if (name === "route") {
    try {
      const route = JSON.parse(value);
      return typeof route === "string" && /^\/chat(?:[/?#]|$)/.test(route);
    } catch {
      return false;
    }
  }
  return false;
};

/**
 * `<data dir>/ui-state.open` holds the host's pid while Stella runs and goes when it quits (any
 * quit, an update's relaunch included: `closeSession`, from the will-quit cleanup). Found at start with another pid, the last run ended without
 * quitting, so what it had open isn't restored.
 */
const markSessionOpen = (store: UiStateStore, stellaDataDirPath: string) => {
  const marker = path.join(stellaDataDirPath, "ui-state.open");
  let previous: string | null = null;
  try {
    previous = readFileSync(marker, "utf8").trim();
  } catch {}
  if (previous && previous !== String(process.pid)) {
    const dropped: UiStateChanges = {};
    for (const [key, value] of Object.entries(store.snapshot())) {
      if (key.startsWith(VIEW_STATE_KEY_PREFIX) && !keptAfterCrash(key, value)) dropped[key] = null;
    }
    const names = Object.keys(dropped).map((key) => key.slice(VIEW_STATE_KEY_PREFIX.length));
    if (names.length) {
      store.apply(dropped);
      store.flushSync();
    }
    console.warn(
      `[ui-state] Stella didn't quit last time (host ${previous}); starting without what was open${names.length ? `: ${names.join(", ")}` : ""}`,
    );
  }
  try {
    writeFileSync(marker, `${process.pid}\n`, { mode: 0o600 });
  } catch (error) {
    console.warn(`[ui-state] couldn't write ${marker}:`, error);
  }
  return () => {
    try {
      if (readFileSync(marker, "utf8").trim() === String(process.pid)) rmSync(marker, { force: true });
    } catch {}
  };
};

export const createUiStateKvApi = (options: UiStateKvApiOptions) => {
  const store = new UiStateStore(options.stellaDataDirPath);
  const markSessionClosed = markSessionOpen(store, options.stellaDataDirPath);

  bindUiStateLocale(store);

  const broadcast = (
    changes: UiStateChanges,
    excludeWebContentsId?: number,
  ) => {
    if (Object.keys(changes).length === 0) return;
    applyUiStateLocaleChanges(changes);
    for (const window of options.getAllWindows()) {
      if (window.isDestroyed()) continue;
      if (
        excludeWebContentsId != null &&
        window.webContents.id === excludeWebContentsId
      ) {
        continue;
      }
      uiStateKvChanged.send(window.webContents, changes);
    }
  };

  store.onExternalChange((changes) => broadcast(changes));

  app.on("before-quit", () => {
    store.flushSync();
  });

  const dispose = () => {
    store.flushSync();
    store.dispose();
  };

  /**
   * A clean quit's last step (the lifecycle's will-quit cleanup, which runs before `app.exit`; that
   * path never emits `quit`): what is open is saved and the next start restores it.
   */
  const closeSession = () => {
    store.flushSync();
    markSessionClosed();
  };

  return {
    store,
    dispose,
    closeSession,
    api: {
      uiState: {
        snapshot: syncCall((): Record<string, string> => store.snapshot()),
        apply: notifyFromWindow((caller, rawChanges: Record<string, string | null>) => {
          const changes = sanitizeUiStateChanges(rawChanges);
          if (!changes) return;
          broadcast(sharedAcrossWindows(store.apply(changes)), caller.sender.id);
        }),
        clear: notifyFromWindow((caller) => {
          broadcast(store.clear(), caller.sender.id);
        }),
        onChanged: subscribe(uiStateKvChanged),
      },
    },
  };
};
