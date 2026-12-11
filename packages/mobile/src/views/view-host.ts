// The phone's Stella Views host: the newest version of every view in the conversation (from the
// orchestrator's `view` tool results, which carry the whole source), and one running session per
// view that every surface showing it shares (the chat card and the full screen), like the desktop's
// views host. A newer source swaps into the running session in place, keeping its state.
// Every version the conversation carries feeds the view's history: an older one can be previewed
// (a second session beside the live one, on the view's current data, its writes kept to itself) and
// restored, which publishes a restore card so every device runs it as the newest version.
// A view's data is the newer of its version's and the account's live data (`@stella/views/live-data`),
// which `view({ slug, data })` replaces from anywhere without a new version: it swaps in live.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { AppState } from "react-native";
import { ViewSession, type ViewSnapshot, type ViewStorage } from "@stella/views/session";
import { VIEW_HOST_FEATURES, type ViewTheme } from "@stella/views/protocol";
import { viewFileName, viewIdentityFromPath, viewKey, viewLiveKey } from "@stella/views/paths";
import { ViewHistory, previewStorage, restoreCardArgs, restoredVersion, viewPreviewKey, viewVersionId, type ViewVersion } from "@stella/views/history";
import { ViewStorageSync, backendViewStorageRemote, normalizeViewStorageRecord, syncedViewId, viewSlugFromPath, type ViewStorageDisk } from "@stella/views/storage-sync";
import { ViewLiveDataSync, newestViewData, sameViewData, type TimedViewData, type ViewDataBackend } from "@stella/views/live-data";
import { getBackendClient } from "../lib/backend";
import { computerLink } from "../lib/p2p/link";
import { isRemoteConversationId } from "@stella/contracts/p2p";
import { inlineViewLegacyPath, inlineViewStorageId, isInlineViewPath } from "@stella/contracts/inline-views";
import { routeViewOwners } from "@stella/views/owner-route";
import type { ChatMessage, ChatViewRef } from "../types";
import { nativeViewVm } from "./native-vm";
import { viewCapabilities } from "./view-capabilities";
import { onViewsAccount, viewsAccount } from "./views-account";

const KEEP_ALIVE_MS = 60_000;

type Newest = { messageId: string; ref: ChatViewRef };

let scope = "";
let generation = 0;
/** Views opened from Apps, by view id (see "apps" below). */
const appEntries = new Map<string, Entry>();
const builtInEntries = new Map<string, Entry>();
const BUILT_IN_PREFIX = "builtin:";
let newest = new Map<string, Newest>();
let lastMessages: readonly ChatMessage[] | null = null;
const newestListeners = new Set<() => void>();

// ------------------------------------------------------------------ history

let history = new ViewHistory();
const historyListeners = new Set<(file: string) => void>();
const forwardHistory = (file: string) => {
  for (const listener of historyListeners) listener(file);
};
let releaseHistory = history.subscribe(forwardHistory);
/** Restores made here (by `viewLiveKey`), run at once and until the conversation brings back their card. */
const restoring = new Map<string, ChatViewRef>();

const versionOf = (ref: ChatViewRef): ViewVersion => ({
  id: viewVersionId(ref.createdAt, ref.source),
  filePath: ref.filePath,
  slug: ref.slug,
  title: ref.title,
  source: ref.source,
  createdAt: ref.createdAt,
  by: ref.by ?? { kind: "stella" },
});

/** Reads every view the conversation's replies made; the newest reply per file holds its live card. */
export function publishConversationViews(conversationId: string, messages: readonly ChatMessage[]) {
  if (messages === lastMessages && conversationId === scope) return;
  lastMessages = messages;
  if (conversationId !== scope) {
    releaseHistory();
    history = new ViewHistory();
    releaseHistory = history.subscribe(forwardHistory);
    restoring.clear();
  }
  history.offerVersions(messages.flatMap((message) => (message.viewVersions ?? message.views ?? []).map(versionOf)), conversationId);
  const next = new Map<string, Newest>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (!message.views) continue;
    for (let v = message.views.length - 1; v >= 0; v -= 1) {
      const ref = message.views[v]!;
      // One view, wherever its copy lives (a computer's file, the cloud's Drive copy). The newest good
      // version is live: a broken draft after it (the agent fixes it next, or never did) doesn't hide
      // it, and is live only when the view has no good version at all.
      const key = viewLiveKey(ref.filePath);
      const seen = next.get(key);
      if (!seen || (seen.ref.problems && !ref.problems)) next.set(key, { messageId: message.id, ref });
    }
  }
  for (const [key, ref] of restoring) {
    const seen = next.get(key);
    if (seen && seen.ref.createdAt >= ref.createdAt) restoring.delete(key);
    else if (seen) next.set(key, { messageId: seen.messageId, ref });
  }
  const changed =
    conversationId !== scope ||
    next.size !== newest.size ||
    [...next].some(([file, entry]) => {
      const prior = newest.get(file);
      return !prior || prior.messageId !== entry.messageId || prior.ref !== entry.ref;
    });
  if (!changed) return;
  if (conversationId !== scope) {
    for (const entry of entries.values()) entry.dispose();
    entries.clear();
    generation += 1;
    if (fullScreen) setFullScreen(null);
  }
  scope = conversationId;
  newest = next;
  for (const [key, entry] of next) entries.get(key)?.load(entry.ref);
  for (const listener of newestListeners) listener();
}

const subscribeHistory = (listener: () => void) => {
  const forward = () => listener();
  historyListeners.add(forward);
  return () => void historyListeners.delete(forward);
};

/** The view's versions (oldest first) and the older one its surfaces preview, kept current. */
export function useViewHistory(file: string | null): { versions: readonly ViewVersion[]; preview: ViewVersion | null } {
  const versions = useSyncExternalStore(subscribeHistory, () => (file ? history.versions(file) : NO_VERSIONS));
  const preview = useSyncExternalStore(subscribeHistory, () => (file ? history.preview(file) : null));
  return { versions, preview };
}
const NO_VERSIONS: readonly ViewVersion[] = [];

/** Shows an older version on every surface of the view (null goes back to the live one). */
export const setViewPreview = (file: string, versionId: string | null) => history.setPreview(file, versionId);

/**
 * Makes `versionId` the view's newest version again, as a new version (so it can be undone too):
 * it runs here at once and goes to the conversation as a restore card, which every device runs.
 * The view's saved data stays as it is.
 */
export async function restoreViewVersion(file: string, versionId: string): Promise<{ restored: boolean; shared: boolean }> {
  const key = viewLiveKey(file);
  const target = history.find(file, versionId);
  const live = newest.get(key);
  if (!target || !live || !scope) return { restored: false, shared: false };
  const args = restoreCardArgs(target, history.latest(file), history.conversationOf(file) ?? scope, Date.now());
  const version = restoredVersion(args);
  const ref: ChatViewRef = { filePath: live.ref.filePath, slug: args.slug, title: args.title, source: args.source, ...(live.ref.data !== undefined ? { data: live.ref.data } : {}), createdAt: args.createdAt, toolCallId: `restore:${version.id}`, by: version.by };
  history.addPending(version);
  history.setPreview(file, null);
  restoring.set(key, ref);
  newest = new Map(newest).set(key, { messageId: live.messageId, ref });
  entries.get(key)?.load(ref);
  for (const listener of newestListeners) listener();
  try {
    const { posted } = await getBackendClient().call("conversations.publishView", args);
    return { restored: true, shared: posted };
  } catch (error) {
    console.warn("[views] couldn't publish a restore", error);
    return { restored: true, shared: false };
  }
}

const subscribeNewest = (listener: () => void) => {
  newestListeners.add(listener);
  return () => void newestListeners.delete(listener);
};

/** Whether `messageId` is the newest reply that made or changed the view at `file`. */
export function useIsLiveView(file: string, messageId: string): boolean {
  return useSyncExternalStore(subscribeNewest, () => newest.get(viewLiveKey(file))?.messageId === messageId);
}

/** Of a reply's view files, those it is the newest reply to touch (newline-separated, for a stable snapshot). */
export function useLiveViewFiles(files: readonly string[], messageId: string): string {
  return useSyncExternalStore(subscribeNewest, () => files.filter((file) => newest.get(viewLiveKey(file))?.messageId === messageId).join("\n"));
}

export function useNewestView(file: string | null): ChatViewRef | null {
  return useSyncExternalStore(subscribeNewest, () => (file ? (newest.get(viewLiveKey(file))?.ref ?? null) : null));
}

/** The synced identity (`<conversationId>/<slug>`) of a view in the open conversation, which its link shares. */
export function conversationViewId(ref: ChatViewRef | null): string | null {
  if (!ref) return null;
  if (isRemoteConversationId(scope)) return syncedViewId(scope, ref.slug || viewSlugFromPath(ref.filePath));
  const named = viewIdentityFromPath(ref.filePath);
  if (named) return syncedViewId(named.conversationId, named.slug);
  return scope ? syncedViewId(scope, ref.slug || viewSlugFromPath(ref.filePath)) : null;
}

// ------------------------------------------------------------------ storage

const storageKey = (file: string) => `stella-views:v1:${viewKey(file)}`;

function phoneStorage(file: string): ViewStorage {
  const key = storageKey(file);
  let values: Record<string, unknown> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const write = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      void AsyncStorage.setItem(key, JSON.stringify(values ?? {})).catch(() => undefined);
    }, 150);
  };
  return {
    load: async () => {
      if (!values) {
        try {
          const parsed = JSON.parse((await AsyncStorage.getItem(key)) ?? "{}") as unknown;
          values = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
        } catch {
          values = {};
        }
      }
      return { ...values };
    },
    set: async (k, value) => {
      (values ??= {})[k] = value;
      write();
    },
    remove: async (k) => {
      if (values) delete values[k];
      write();
    },
    clear: async () => {
      values = {};
      write();
    },
  };
}

/** What the view kept on this phone before it synced, for its first sync. */
const legacyPhoneStorage = async (file: string): Promise<Record<string, unknown> | null> => {
  try {
    const parsed = JSON.parse((await AsyncStorage.getItem(storageKey(file))) ?? "null") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length > 0 ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/** Per account (records from before that are keyed by the view id alone, `v1`). */
const syncedKey = (viewId: string, account: string | null) => (account === null ? `stella-views:synced:v1:${viewId}` : `stella-views:synced:v2:${account}:${viewId}`);
const syncedDisk: ViewStorageDisk = {
  read: async (viewId, account) => {
    try {
      return normalizeViewStorageRecord(JSON.parse((await AsyncStorage.getItem(syncedKey(viewId, account))) ?? "null"));
    } catch {
      return null;
    }
  },
  write: (viewId, record, account) => AsyncStorage.setItem(syncedKey(viewId, account), JSON.stringify(record)),
};

/** Views' storage, synced through Stella Cloud as `<conversationId>/<slug>` (packages/views/src/storage-sync.ts), per account. */
const sync = new ViewStorageSync(syncedDisk, (message, detail) => console.warn(`[views] ${message}`, detail));
/** Every open view's live data, from the signed-in account's view index. */
const liveData = new ViewLiveDataSync((message, detail) => console.warn(`[views] ${message}`, detail));
let remote: ReturnType<typeof backendViewStorageRemote> | null | undefined;
let dataBackend: ViewDataBackend | null = null;
let listening = false;
/** Views of a paired computer's chat keep their values there, signed in on the phone or not (`@stella/views/owner-route`). */
const DEVICE_LINK_SCOPE = "device-link";
const computerStore = (conversationId: string) => computerLink.ownerFor(conversationId);

/** Points views' storage at the signed-in account; on a switch, the running views restart on the new account's values. */
const connectSync = () => {
  const signedIn = viewsAccount();
  if (signedIn === undefined) return;
  const account = signedIn ?? DEVICE_LINK_SCOPE;
  if (remote === undefined) {
    let client: ReturnType<typeof getBackendClient> | null = null;
    try {
      client = getBackendClient();
    } catch {
      // No backend configured (a build without one): only paired computers' views sync.
    }
    const routed = routeViewOwners(client, computerStore);
    remote = backendViewStorageRemote(routed);
    dataBackend = routed;
  }
  liveData.connect(dataBackend);
  if (!listening) {
    listening = true;
    // Back in front (often back online too): replay what's queued instead of waiting out a retry.
    AppState.addEventListener("change", (state) => {
      if (state === "active") sync.retryNow();
    });
  }
  const inlineKeys = [...builtInEntries.keys()].filter((key) => isInlineViewPath(key.slice(BUILT_IN_PREFIX.length)));
  if (sync.connect(account, remote) && entries.size + appEntries.size + inlineKeys.length > 0) {
    for (const entry of entries.values()) entry.dispose();
    entries.clear();
    for (const entry of appEntries.values()) entry.dispose();
    appEntries.clear();
    for (const key of inlineKeys) {
      builtInEntries.get(key)?.dispose();
      builtInEntries.delete(key);
    }
    generation += 1;
    for (const listener of newestListeners) listener();
  }
};
onViewsAccount(connectSync);

/** The synced identity of a view in the open conversation, or null. */
const chatViewId = (file: string, ref: ChatViewRef): string | null => {
  // A reply's ```view block keeps its values per conversation, reply and block, as on the desktop.
  if (isInlineViewPath(file)) return inlineViewStorageId(file);
  // A paired computer's chat names its views by its id here; their folder there has its id there.
  if (isRemoteConversationId(scope)) return syncedViewId(scope, ref.slug || viewSlugFromPath(file));
  const named = viewIdentityFromPath(file);
  return named ? syncedViewId(named.conversationId, named.slug) : scope ? syncedViewId(scope, ref.slug || viewSlugFromPath(file)) : null;
};

/** The data a version runs with: the newer of its own and the account's live data. */
const refData = (ref: ChatViewRef, live: TimedViewData | null): TimedViewData | null =>
  newestViewData(ref.data !== undefined ? { data: ref.data, at: ref.createdAt } : null, live);

/** A view's storage: synced when the conversation (or the view's own path) names it, else on the phone alone. */
function viewStorage(file: string, ref: ChatViewRef): ViewStorage {
  const viewId = chatViewId(file, ref);
  const legacy = inlineViewLegacyPath(file) ?? file;
  if (!viewId) return phoneStorage(legacy);
  connectSync();
  return sync.storage(viewId, () => legacyPhoneStorage(legacy));
}

// ------------------------------------------------------------------ sessions

const requestFrame = (fn: (time: number) => void) => requestAnimationFrame(fn);
const now = () => performance.now();

class Entry {
  readonly session: ViewSession;
  readonly storage: ViewStorage;
  refs = 0;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private loaded: ChatViewRef | null = null;
  private live: TimedViewData | null = null;
  private liveOff: (() => void) | null = null;
  private data: unknown;

  /** A preview's `key` is `viewPreviewKey`, with the storage it overlays. */
  constructor(
    /** The view's key in `entries` and `newest` (see `viewLiveKey`). */
    readonly key: string,
    readonly file: string,
    ref: ChatViewRef,
    theme: ViewTheme,
    private readonly options: { storage?: ViewStorage; onClosed?: () => void; viewId?: string | null } = {},
  ) {
    this.storage = options.storage ?? viewStorage(file, ref);
    // A preview runs on the data it was given; a live view follows the account's live data.
    const viewId = options.viewId === undefined ? chatViewId(file, ref) : options.viewId;
    // An inline block has no live data of its own; its id only names its storage.
    const liveId = isInlineViewPath(file) ? null : viewId;
    if (liveId) this.live = liveData.current(liveId);
    this.data = refData(ref, this.live)?.data ?? null;
    this.session = new ViewSession({
      id: file,
      title: ref.title,
      vm: nativeViewVm,
      storage: this.storage,
      capabilities: viewCapabilities,
      // A reply's ```view block only draws and answers presses (@stella/views/call-policy).
      inline: isInlineViewPath(file),
      // ViewRenderer windows Lists: it draws the rows around what's on screen and says where that is.
      features: [...VIEW_HOST_FEATURES],
      theme,
      data: this.data,
      requestFrame,
      now,
      onLog: (log) => {
        if (__DEV__ || log.level === "error") console.log(`[view ${viewFileName(file)}] ${log.level}: ${log.text}`);
      },
    });
    if (liveId) {
      this.liveOff = liveData.watch(liveId, (live) => {
        this.live = live;
        this.applyData();
      });
    }
    if (__DEV__) {
      let seen = { first: null as number | null, swap: null as number | null };
      this.session.subscribe((s) => {
        if (s.firstRenderMs !== null && s.firstRenderMs !== seen.first) console.log(`[views] ${viewFileName(file)} first tree in ${s.firstRenderMs.toFixed(1)} ms`);
        if (s.swapMs !== null && s.swapMs !== seen.swap) console.log(`[views] ${viewFileName(file)} new source to tree in ${s.swapMs.toFixed(1)} ms`);
        seen = { first: s.firstRenderMs, swap: s.swapMs };
      });
    }
    this.load(ref);
  }

  /** Swaps the running view's data when the newer of its version's and the live data changed. */
  private applyData() {
    if (!this.loaded) return;
    const next = refData(this.loaded, this.live)?.data ?? null;
    if (sameViewData(next, this.data)) return;
    this.data = next;
    this.session.setData(next);
  }

  load(ref: ChatViewRef) {
    if (this.loaded === ref) return;
    this.loaded = ref;
    this.applyData();
    // A restored version may not fit the state the newer one left: it starts fresh then (its saved data stays).
    void this.session.load(ref.source, viewFileName(ref.filePath), ref.by?.kind === "restore" ? { freshIfStateBreaks: true } : {});
  }

  acquire() {
    this.refs += 1;
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = null;
  }

  release() {
    this.refs -= 1;
    if (this.refs > 0) return;
    this.closeTimer = setTimeout(() => {
      if (this.refs > 0) return;
      this.dispose();
      if (this.options.onClosed) this.options.onClosed();
      else entries.delete(this.key);
    }, KEEP_ALIVE_MS);
  }

  dispose() {
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.liveOff?.();
    this.liveOff = null;
    this.session.dispose();
  }
}

const entries = new Map<string, Entry>();

/**
 * The running session of the view at `file` while the caller is mounted: its newest source, or
 * the older version being previewed (run beside it, on the view's current data).
 */
export function useViewSession(file: string, theme: ViewTheme): { session: ViewSession | null; snapshot: ViewSnapshot | null } {
  const key = viewLiveKey(file);
  const hasRef = useSyncExternalStore(subscribeNewest, () => newest.has(key));
  const scopeGeneration = useSyncExternalStore(subscribeNewest, () => generation);
  const { preview } = useViewHistory(file);
  const [session, setSession] = useState<ViewSession | null>(null);
  const [snapshot, setSnapshot] = useState<ViewSnapshot | null>(null);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  useEffect(() => {
    const current = newest.get(key)?.ref;
    if (!hasRef || !current) return;
    const entryKey = preview ? viewPreviewKey(key, preview.id) : key;
    let entry = entries.get(entryKey);
    if (!entry) {
      if (preview) {
        const ref: ChatViewRef = { ...current, title: preview.title, source: preview.source, createdAt: preview.createdAt, by: preview.by };
        entry = new Entry(entryKey, current.filePath, ref, themeRef.current, { storage: previewStorage(entries.get(key)?.storage ?? viewStorage(current.filePath, current)) });
      } else {
        entry = new Entry(key, current.filePath, current, themeRef.current);
      }
      entries.set(entryKey, entry);
    }
    entry.acquire();
    const held = entry;
    setSession(held.session);
    setSnapshot(held.session.current);
    const off = held.session.subscribe(setSnapshot);
    return () => {
      off();
      held.release();
    };
  }, [key, hasRef, scopeGeneration, preview]);
  useEffect(() => {
    session?.setTheme(theme);
  }, [session, theme]);
  return { session, snapshot };
}

// ------------------------------------------------------------------ full screen

let fullScreen: string | null = null;
const fullScreenListeners = new Set<() => void>();
const setFullScreen = (file: string | null) => {
  fullScreen = file;
  for (const listener of fullScreenListeners) listener();
};
const subscribeFullScreen = (listener: () => void) => {
  fullScreenListeners.add(listener);
  return () => void fullScreenListeners.delete(listener);
};

export const openViewFullScreen = (file: string) => setFullScreen(file);
export const closeViewFullScreen = () => setFullScreen(null);
export const useFullScreenView = () => useSyncExternalStore(subscribeFullScreen, () => fullScreen);

// ------------------------------------------------------------------ apps

// A view opened from Apps runs outside any chat: its own session per view, its newest version from
// the account's view index, and its storage synced under its own conversation, as in the chat
// (`appEntries`, declared above with the chat's sessions).

export type AppViewRef = ChatViewRef & { id: string; conversationId: string };

/** The running session of a view opened from Apps (its newest version) while the caller is mounted. */
export function useAppViewSession(view: AppViewRef | null, theme: ViewTheme): { session: ViewSession | null; snapshot: ViewSnapshot | null } {
  const [session, setSession] = useState<ViewSession | null>(null);
  const [snapshot, setSnapshot] = useState<ViewSnapshot | null>(null);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const viewRef = useRef(view);
  viewRef.current = view;
  const id = view?.id ?? null;
  // An account switch disposes every running view; a new generation starts this one again.
  const scopeGeneration = useSyncExternalStore(subscribeNewest, () => generation);
  useEffect(() => {
    const current = viewRef.current;
    if (!id || !current) return;
    let entry = appEntries.get(id);
    if (!entry) {
      connectSync();
      const storage = sync.storage(id, () => legacyPhoneStorage(current.filePath));
      entry = new Entry(`app:${id}`, current.filePath, current, themeRef.current, { storage, viewId: id, onClosed: () => appEntries.delete(id) });
      appEntries.set(id, entry);
    }
    entry.acquire();
    const held = entry;
    setSession(held.session);
    setSnapshot(held.session.current);
    const off = held.session.subscribe(setSnapshot);
    return () => {
      off();
      held.release();
    };
  }, [id, scopeGeneration]);
  useEffect(() => {
    if (id && view) appEntries.get(id)?.load(view);
  }, [id, view]);
  useEffect(() => {
    session?.setTheme(theme);
  }, [session, theme]);
  return { session, snapshot };
}

let appView: { id: string; title: string } | null = null;
const appViewListeners = new Set<() => void>();
const setAppView = (next: { id: string; title: string } | null) => {
  appView = next;
  for (const listener of appViewListeners) listener();
};
const subscribeAppView = (listener: () => void) => {
  appViewListeners.add(listener);
  return () => void appViewListeners.delete(listener);
};

export const openAppView = (view: { id: string; title: string }) => setAppView({ id: view.id, title: view.title });
export const closeAppView = () => setAppView(null);
export const useAppView = () => useSyncExternalStore(subscribeAppView, () => appView);

// ------------------------------------------------------------------ built-in views


/** A built-in view bundled with the app (e.g. Meet Stella): runs locally, signed-out and offline. */
export function useBuiltInViewSession(
  filePath: string,
  title: string,
  source: string,
  theme: ViewTheme,
): { session: ViewSession | null; snapshot: ViewSnapshot | null } {
  const [session, setSession] = useState<ViewSession | null>(null);
  const [snapshot, setSnapshot] = useState<ViewSnapshot | null>(null);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const scopeGeneration = useSyncExternalStore(subscribeNewest, () => generation);
  useEffect(() => {
    const key = `${BUILT_IN_PREFIX}${filePath}`;
    let entry = builtInEntries.get(key);
    const ref: ChatViewRef = {
      filePath,
      slug: viewSlugFromPath(filePath),
      title,
      source,
      createdAt: 1,
      toolCallId: key,
    };
    if (!entry) {
      entry = new Entry(key, filePath, ref, themeRef.current, {
        storage: isInlineViewPath(filePath) ? viewStorage(filePath, ref) : phoneStorage(filePath),
        onClosed: () => builtInEntries.delete(key),
      });
      builtInEntries.set(key, entry);
    } else {
      entry.load(ref);
    }
    entry.acquire();
    const held = entry;
    setSession(held.session);
    setSnapshot(held.session.current);
    const off = held.session.subscribe(setSnapshot);
    return () => {
      off();
      held.release();
    };
  }, [filePath, title, source, scopeGeneration]);
  useEffect(() => {
    session?.setTheme(theme);
  }, [session, theme]);
  return { session, snapshot };
}
