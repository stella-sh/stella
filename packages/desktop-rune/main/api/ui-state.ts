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
import { subscribe, syncCall, syncCallFromWindow } from "./define.js";
import { uiStateKvChanged } from "./events.js";

export type UiStateKvApiOptions = {
  stellaDataDirPath: string;
  getAllWindows: () => BrowserWindow[];
};

// Where chats are kept is on disk as soon as it's chosen: a crash right after must not put them back in the account.
const WRITTEN_AT_ONCE = ["stella:chat-storage-mode", "stella:chat-storage-signed-out"];

const sharedAcrossWindows = (changes: UiStateChanges): UiStateChanges =>
  Object.fromEntries(
    Object.entries(changes).filter(([key]) => !key.startsWith(VIEW_STATE_KEY_PREFIX)),
  );

const KEPT_AFTER_CRASH = new Set([
  "composer.owner",
  "composer.tabs",
  "chat.attachmentsExpanded",
  "showStella.hintsShown",
  "settings.tab",
  "whatsNew.selected",
  "dom",
]);

const keptAfterCrash = (key: string, value: string): boolean => {
  const name = key.slice(VIEW_STATE_KEY_PREFIX.length);
  if (KEPT_AFTER_CRASH.has(name)) return true;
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
        // Sync, not send: a send while Stella's host is being swapped would be queued apart from the window's
        // own held writes and could land after a newer one. A window keeps what wasn't taken and offers it again.
        apply: syncCallFromWindow((caller, rawChanges: Record<string, string | null>) => {
          const changes = sanitizeUiStateChanges(rawChanges);
          if (!changes) return;
          const applied = store.apply(changes);
          if (WRITTEN_AT_ONCE.some((key) => key in applied)) store.flushSync();
          broadcast(sharedAcrossWindows(applied), caller.sender.id);
        }),
        clear: syncCallFromWindow((caller) => {
          broadcast(store.clear(), caller.sender.id);
        }),
        /** Writes what was applied to disk before it returns. */
        write: syncCall(() => store.flushSync()),
        onChanged: subscribe(uiStateKvChanged),
      },
    },
  };
};
