// `globalThis.stella.views` on the web (stella.sh/chat): the desktop's views host
// (host/views/views-host.ts) for a browser. There is no file to watch here, so the source comes from
// the conversation: the orchestrator's `view` tool results carry each version whole, and the newest
// one for a file is the view that runs (an agent's edit arrives as a new result and swaps in, keeping
// its state). Programs run in PsychoScript's WebAssembly in a worker each (wasm-vm.ts), storage is
// kept in IndexedDB (storage.ts), and the capabilities are the browser's (capabilities.ts). Data
// is the newer of the version's own and the account's live data (`@stella/views/live-data`), which
// a `view({ slug, data })` from anywhere replaces without a new version.
import type { ViewCallMethod } from "@stella/views/protocol";
import { ViewSession, type ViewCanvasListener, type ViewCapabilities, type ViewDispatchOptions, type ViewRelease, type ViewSnapshot } from "@stella/views/session";
import type { ViewTheme } from "@stella/views/protocol";
import { VIEW_HOST_FEATURES } from "@stella/views/protocol";
import { latestConversationViews, supersedesConversationView, viewOwnedBy, type ConversationView, type ViewToolEvent } from "@stella/views/conversation";
import { isViewPath, viewFileName, viewIdentityFromPath, viewKey, viewTitle } from "@stella/views/paths";
import * as capabilityModule from "./capabilities";
import { browserCapabilities, type RelayFetch } from "./capabilities";
import type { ViewDriveClient } from "@stella/views/picked-files";
import { withRemoteHelpers, type RemoteHelpers } from "@stella/views/remote-helper";
import { MovableViewStorage, ViewStorageSync, backendViewStorageRemote, syncedViewId, viewSlugFromPath, type ViewStorageBackend, type ViewStorageRemote } from "@stella/views/storage-sync";
import { browserStorage, browserSyncedDisk, legacyBrowserStorage } from "./storage";
import { ViewHistory, previewStorage, restoreCardArgs, restoredVersion, viewPreviewKey, type ViewPublishBackend, type ViewVersion } from "@stella/views/history";
import { createWasmVm, preloadViews } from "./wasm-vm";
import { ViewLiveDataSync, newestViewData, type TimedViewData, type ViewDataBackend } from "@stella/views/live-data";
import { inlineViewLegacyPath, inlineViewStorageId, isInlineViewPath } from "@stella/contracts/inline-views";
import { VIEW_SEND_TRIGGER } from "@stella/contracts/backend/views";
import { STELLA_SEND_MESSAGE_EVENT, type StellaSendMessageDetail } from "@/shared/lib/stella-send-message";

const KEEP_ALIVE_MS = 60_000;
const SOURCE_WAIT_MS = 4_000;

type Entry = {
  session: ViewSession;
  filePath: string;
  storage: MovableViewStorage;
  viewId: string | null;
  refs: number;
  shown: number;
  closeTimer: ReturnType<typeof setTimeout> | null;
  waitTimer: ReturnType<typeof setTimeout> | null;
  source: string | null;
  data: string | null;
  live: TimedViewData | null;
  liveOff: (() => void) | null;
  preview?: string;
};

const viewData = (view: ConversationView | undefined, live: TimedViewData | null): TimedViewData | null =>
  newestViewData(view && view.data !== undefined ? { data: view.data, at: view.dataAt ?? view.createdAt } : null, live);

type Message = { toolEvents?: readonly ViewToolEvent[] };

export type WebViewsHostOptions = {
  capabilities?: (browser: ViewCapabilities) => ViewCapabilities;
  /** What views are told they run on ("web" here; the Rune phone, which runs this host over its own engine, says "ios" or "android"). */
  platform?: ViewTheme["platform"];
  /** The views' frame clock (the browser's animation frames by default). */
  requestFrame?: (fn: (time: number) => void) => void;
  relayFetch?: RelayFetch;
  drive?: () => ViewDriveClient | null;
  keepSpare?: boolean;
};

export type WebViewsBackend = ViewStorageBackend & ViewDataBackend & Partial<ViewPublishBackend>;

export function createWebViewsHost(options: WebViewsHostOptions = {}) {
  const platform = options.platform ?? "web";
  // This host also runs on phones. A JS update can land on an older binary:
  // choose native pages only when the linked phone engine advertises them.
  const nativeRune = (platform === "ios" || platform === "android") && typeof process !== "undefined" &&
    (process.env?.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/u).includes("rune-page-v1");
  const asWeb = (theme: ViewTheme): ViewTheme => (theme.platform === platform ? theme : { ...theme, platform });
  const entries = new Map<string, Entry>();
  const known = new Map<string, ConversationView>();
  const scanned = new WeakMap<readonly ViewToolEvent[], Map<string, ConversationView>>();
  const identities = new Map<string, string>();
  const sync = new ViewStorageSync(browserSyncedDisk(), (message, detail) => console.warn(`[views] ${message}`, detail));
  const history = new ViewHistory();
  let backend: WebViewsBackend | null = null;
  const liveData = new ViewLiveDataSync((message, detail) => console.warn(`[views] ${message}`, detail));
  const watchLive = (entry: Entry) => {
    entry.liveOff?.();
    entry.liveOff = null;
    entry.live = null;
    if (!entry.viewId || entry.preview !== undefined || isInlineViewPath(entry.filePath)) return;
    entry.live = liveData.current(entry.viewId);
    entry.liveOff = liveData.watch(entry.viewId, (live) => {
      entry.live = live;
      applyData(entry);
    });
  };
  if (typeof window !== "undefined") window.addEventListener("online", () => sync.retryNow());
  // Views' changes wait for typing or a drag to pause before they're saved and sent: going out of
  // sight (the phone's app to the background, a tab hidden) saves and sends them at once.
  if (typeof document !== "undefined")
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") void sync.flush();
    });
  if (typeof window !== "undefined") window.addEventListener("blur", () => void sync.flush());
  const remotes = new WeakMap<ViewStorageBackend, ViewStorageRemote>();
  const remoteFor = (client: ViewStorageBackend): ViewStorageRemote => {
    let remote = remotes.get(client);
    if (!remote) remotes.set(client, (remote = backendViewStorageRemote(client)));
    return remote;
  };
  const storageKey = (filePath: string) => viewKey(inlineViewLegacyPath(filePath) ?? filePath);
  const syncedStorage = (filePath: string, viewId: string) => sync.storage(viewId, () => legacyBrowserStorage(storageKey(filePath)));
  const bind = (entry: Entry, viewId: string) => {
    if (entry.viewId === viewId) return;
    entry.viewId = viewId;
    void entry.storage.move(syncedStorage(entry.filePath, viewId));
    watchLive(entry);
    applyData(entry);
  };
  const vm = createWasmVm({ keepSpare: options.keepSpare });
  const noticeListeners = new Set<(notice: { filePath: string; kind: "copied" }) => void>();
  const browserCaps = browserCapabilities(
    (viewId, kind) => {
      const entry = [...entries.values()].find((e) => e.session.id === viewId);
      if (entry) for (const listener of noticeListeners) listener({ filePath: entry.filePath, kind });
    },
    { ...(options.relayFetch ? { relayFetch: options.relayFetch } : {}), ...(options.drive ? { drive: options.drive } : {}) },
  );
  const platformSend = browserCaps.send;
  if (platformSend) {
    const sending: string[] = [];
    const stamp = (event: Event) => {
      const detail = (event as CustomEvent<StellaSendMessageDetail>).detail;
      const viewPath = sending[sending.length - 1];
      if (viewPath && detail?.triggerKind === VIEW_SEND_TRIGGER && detail.viewPath === undefined) detail.viewPath = viewPath;
    };
    browserCaps.send = (args, context) => {
      const viewPath = [...entries.values()].find((e) => e.session.id === context.viewId)?.filePath;
      if (!viewPath) return platformSend(args, context);
      if (sending.length === 0) window.addEventListener(STELLA_SEND_MESSAGE_EVENT, stamp);
      sending.push(viewPath);
      try {
        const title = history.latest(viewPath)?.title ?? known.get(viewPath)?.title;
        return platformSend(args, title ? { ...context, title } : context);
      } finally {
        sending.pop();
        if (sending.length === 0) window.removeEventListener(STELLA_SEND_MESSAGE_EVENT, stamp);
      }
    };
  }
  let remoteHelpers: RemoteHelpers | null = null;
  // A desktop App's helper runs on one of the person's computers: its calls go there.
  const caps = withRemoteHelpers(options.capabilities ? options.capabilities(browserCaps) : browserCaps, {
    appOf: (viewId) => {
      const entry = [...entries.values()].find((e) => e.session.id === viewId);
      if (!entry || entry.preview !== undefined || isInlineViewPath(entry.filePath)) return null;
      return { filePath: entry.filePath, conversationId: history.conversationOf(entry.filePath) };
    },
    remote: () => remoteHelpers,
  });
  const now = () => performance.now();
  const requestFrame =
    options.requestFrame ??
    ((fn: (time: number) => void) => {
      requestAnimationFrame(() => fn(now()));
    });

  const applyData = (entry: Entry) => {
    if (entry.preview !== undefined) return;
    const view = known.get(entry.filePath);
    if (!view) return;
    const next = viewData(view, entry.live);
    const data = next === null ? null : JSON.stringify(next.data);
    if (data === entry.data) return;
    entry.data = data;
    entry.session.setData(next?.data ?? null);
  };

  const apply = (entry: Entry) => {
    if (entry.preview !== undefined) {
      if (entry.source === entry.preview) return;
      entry.source = entry.preview;
      void entry.session.load(entry.preview, "preview.view.tsx");
      return;
    }
    const view = known.get(entry.filePath);
    if (!view) return;
    if (entry.waitTimer) clearTimeout(entry.waitTimer);
    entry.waitTimer = null;
    applyData(entry);
    if (view.source === entry.source) return;
    entry.source = view.source;
    void entry.session.load(view.source, viewFileName(entry.filePath), { freshIfStateBreaks: view.by?.kind === "restore" });
  };

  const open = (filePath: string, theme: ViewTheme): Entry => {
    const existing = entries.get(filePath);
    if (existing) {
      if (existing.closeTimer) clearTimeout(existing.closeTimer);
      existing.closeTimer = null;
      return existing;
    }
    const view = known.get(filePath);
    const named = viewIdentityFromPath(filePath);
    const viewId = identities.get(filePath) ?? (named ? syncedViewId(named.conversationId, named.slug) : inlineViewStorageId(filePath));
    const storage = new MovableViewStorage(viewId ? syncedStorage(filePath, viewId) : browserStorage(storageKey(filePath)));
    const live = viewId && !isInlineViewPath(filePath) ? liveData.current(viewId) : null;
    const startData = viewData(view, live);
    const session = new ViewSession({
      id: viewKey(filePath),
      title: view?.title ?? viewTitle(filePath),
      kind: view?.kind,
      nativeRune,
      vm,
      features: [...VIEW_HOST_FEATURES],
      storage,
      capabilities: caps,
      inline: isInlineViewPath(filePath),
      theme: asWeb(theme),
      data: startData?.data ?? null,
      requestFrame,
      now,
      onLog: (log) => {
        if (log.level === "error") console.error(`[view ${viewFileName(filePath)}] ${log.text}`);
      },
    });
    session.setVisible(false);
    const entry: Entry = { session, filePath, storage, viewId, refs: 0, shown: 0, closeTimer: null, waitTimer: null, source: null, data: startData === null ? null : JSON.stringify(startData.data), live, liveOff: null };
    entries.set(filePath, entry);
    watchLive(entry);
    if (view) apply(entry);
    else
      entry.waitTimer = setTimeout(() => {
        entry.waitTimer = null;
        if (!entry.source) session.report("source", "This view's source isn't in this conversation. It shows here once an agent writes it with the view tool.");
      }, SOURCE_WAIT_MS);
    return entry;
  };

  const close = (filePath: string) => {
    const entry = entries.get(filePath);
    if (!entry) return;
    if (entry.waitTimer) clearTimeout(entry.waitTimer);
    entry.liveOff?.();
    (capabilityModule as { closeBrowserView?: (viewId: string) => void }).closeBrowserView?.(entry.session.id);
    entry.session.dispose();
    entries.delete(filePath);
  };

  const openPreview = (filePath: string, version: ViewVersion, theme: ViewTheme): Entry => {
    const key = viewPreviewKey(filePath, version.id);
    const existing = entries.get(key);
    if (existing) {
      if (existing.closeTimer) clearTimeout(existing.closeTimer);
      existing.closeTimer = null;
      return existing;
    }
    const live = entries.get(filePath);
    const storage = new MovableViewStorage(previewStorage(live?.storage ?? null));
    const data = live?.data != null ? (JSON.parse(live.data) as unknown) : (known.get(filePath)?.data ?? null);
    const session = new ViewSession({
      id: viewKey(key), title: version.title, kind: known.get(filePath)?.kind, vm,
      nativeRune: nativeRune && !isInlineViewPath(filePath),
      features: [...VIEW_HOST_FEATURES], storage, capabilities: caps, theme: asWeb(theme), data, requestFrame, now,
    });
    session.setVisible(false);
    const entry: Entry = { session, filePath: key, storage, viewId: null, refs: 0, shown: 0, closeTimer: null, waitTimer: null, source: null, data: null, live: null, liveOff: null, preview: version.source };
    entries.set(key, entry);
    apply(entry);
    return entry;
  };

  const attach = (entry: Entry, theme: ViewTheme, listener: (snapshot: ViewSnapshot) => void, keepAliveMs: number): ViewRelease => {
    if (entry.closeTimer) clearTimeout(entry.closeTimer);
    entry.closeTimer = null;
    entry.refs += 1;
    entry.session.setTheme(asWeb(theme));
    const off = entry.session.subscribe(listener);
    listener(entry.session.current);
    let released = false;
    let shown = false;
    const setShown = (next: boolean) => {
      if (released || next === shown) return;
      shown = next;
      entry.shown += next ? 1 : -1;
      entry.session.setVisible(entry.shown > 0);
    };
    setShown(true);
    const release = () => {
      if (released) return;
      setShown(false);
      released = true;
      off();
      entry.refs -= 1;
      if (entry.refs > 0) return;
      (capabilityModule as { hideBrowserView?: (viewId: string) => void }).hideBrowserView?.(entry.session.id);
      entry.closeTimer = setTimeout(() => close(entry.filePath), keepAliveMs);
    };
    return Object.assign(release, { setShown });
  };

  const restore = async (filePath: string, versionId: string): Promise<{ restored: boolean; shared: boolean; error?: string }> => {
    const target = history.find(filePath, versionId);
    if (!target) return { restored: false, shared: false, error: "That version isn't in this conversation any more." };
    const conversationId = history.conversationOf(filePath);
    if (!conversationId || !backend?.call) return { restored: false, shared: false, error: "Restoring needs Stella Cloud, which isn't connected." };
    const args = restoreCardArgs(target, history.latest(filePath), conversationId, Date.now());
    const version = restoredVersion(args);
    history.addPending(version);
    history.setPreview(filePath, null);
    const prior = known.get(filePath);
    offer({ filePath, slug: args.slug, title: args.title, source: args.source, createdAt: args.createdAt, by: version.by, ...(prior?.data !== undefined ? { data: prior.data, ...(prior.dataAt !== undefined ? { dataAt: prior.dataAt } : {}) } : {}) });
    try {
      const { posted } = await backend.call("conversations.publishView", args);
      return { restored: true, shared: posted };
    } catch (error) {
      console.error("[views] couldn't publish a restore:", error);
      return { restored: true, shared: false, error: error instanceof Error ? error.message : String(error) };
    }
  };

  const withEntry = (filePath: string, fn: (entry: Entry) => void) => {
    const entry = entries.get(filePath);
    if (entry) fn(entry);
  };

  const offer = (view: ConversationView) => {
    const previous = known.get(view.filePath);
    if (previous && !supersedesConversationView(view, previous)) return;
    if (previous && previous.source === view.source && previous.data === view.data && previous.problems === view.problems && previous.kind === (view.kind ?? previous.kind)) return;
    known.set(view.filePath, view.kind || !previous?.kind ? view : { ...view, kind: previous.kind });
    const entry = entries.get(view.filePath);
    entry?.session.setKind(view.kind);
    if (entry) apply(entry);
  };

  return {
    isViewPath,
    subscribe(filePath: string, theme: ViewTheme, listener: (snapshot: ViewSnapshot) => void): ViewRelease {
      return attach(open(filePath, theme), theme, listener, KEEP_ALIVE_MS);
    },
    history: (filePath: string): readonly ViewVersion[] => history.versions(filePath),
    previewing: (filePath: string): ViewVersion | null => history.preview(filePath),
    setPreview: (filePath: string, versionId: string | null) => history.setPreview(filePath, versionId),
    onHistory: (listener: (filePath: string) => void): (() => void) => history.subscribe(listener),
    subscribePreview(filePath: string, versionId: string, theme: ViewTheme, listener: (snapshot: ViewSnapshot) => void): ViewRelease {
      const version = history.find(filePath, versionId);
      if (!version) {
        listener({ status: "failed", tree: null, rev: 0, problem: { phase: "history", message: "That version isn't in this conversation any more." }, keys: [], firstRenderMs: null, swapMs: null });
        return () => undefined;
      }
      return attach(openPreview(filePath, version, theme), theme, listener, 5_000);
    },
    restore,
    subscribeCanvas(filePath: string, canvasId: number, listener: ViewCanvasListener): () => void {
      const entry = entries.get(filePath);
      return entry ? entry.session.subscribeCanvas(canvasId, listener) : () => undefined;
    },
    snapshot: (filePath: string): ViewSnapshot | null => entries.get(filePath)?.session.current ?? null,
    dispatch: (filePath: string, handler: number, value?: unknown, opts?: ViewDispatchOptions) => withEntry(filePath, (e) => e.session.dispatch(handler, value, opts)),
    key: (filePath: string, chord: string) => withEntry(filePath, (e) => e.session.key(chord)),
    call: async (filePath: string, method: string, args: unknown[], progress?: (value: unknown) => void): Promise<unknown> => {
      const entry = entries.get(filePath);
      if (!entry) throw new Error("This view isn't open.");
      return await entry.session.call(method as ViewCallMethod, args, progress);
    },
    press: (filePath: string) => withEntry(filePath, (e) => e.session.press()),
    viewport: (filePath: string, width: number, height: number) => withEntry(filePath, (e) => e.session.setViewport(width, height)),
    theme: (filePath: string, theme: ViewTheme) => withEntry(filePath, (e) => e.session.setTheme(asWeb(theme))),
    restart: (filePath: string) => withEntry(filePath, (e) => void e.session.restart()),
    logs: (filePath: string) => entries.get(filePath)?.session.logs.slice() ?? [],
    onNotice(listener: (notice: { filePath: string; kind: "copied" }) => void): () => void {
      noticeListeners.add(listener);
      return () => noticeListeners.delete(listener);
    },
    reload: (filePath: string) =>
      withEntry(filePath, (e) => {
        e.source = null;
        apply(e);
      }),
    connectRemoteHelpers(next: RemoteHelpers | null) {
      remoteHelpers = next;
    },
    connectBackend(client: WebViewsBackend | null, account: string | null) {
      backend = client;
      liveData.connect(client && account ? client : null);
      if (!sync.connect(client ? account : null, client ? remoteFor(client) : null)) return;
      for (const entry of entries.values()) {
        if (!entry.viewId) continue;
        void entry.storage.move(syncedStorage(entry.filePath, entry.viewId));
      }
    },
    syncState: (filePath: string): { viewId: string | null; account: string | null; connected: boolean; synced: boolean } | null => {
      const entry = entries.get(filePath);
      if (!entry) return null;
      const target = entry.storage.target as { synced?: boolean; account?: string | null };
      return { viewId: entry.viewId, account: target.account ?? null, connected: sync.connected, synced: target.synced ?? true };
    },
    offerMessages(messages: readonly Message[], conversationId?: string | null) {
      history.offerMessages(messages, conversationId);
      let any = false;
      for (const message of messages) {
        const events = message.toolEvents;
        if (!events?.length) continue;
        let views = scanned.get(events);
        if (!views) {
          views = latestConversationViews(events);
          scanned.set(events, views);
        }
        for (const view of views.values()) {
          if (!viewOwnedBy(view, conversationId)) continue;
          any = true;
          const named = viewIdentityFromPath(view.filePath);
          const viewId = named ? syncedViewId(named.conversationId, named.slug) : conversationId ? syncedViewId(conversationId, view.slug ?? viewSlugFromPath(view.filePath)) : null;
          if (viewId) identities.set(view.filePath, viewId);
          offer(view);
          const entry = entries.get(view.filePath);
          if (entry && viewId) bind(entry, viewId);
        }
      }
      if (any) preloadViews();
    },
  };
}

export type WebViewsHost = ReturnType<typeof createWebViewsHost>;
