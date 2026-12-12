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

const KEEP_ALIVE_MS = 60_000;
/** How long an open view waits for its source to arrive with the conversation before it says so. */
const SOURCE_WAIT_MS = 4_000;

type Entry = {
  session: ViewSession;
  filePath: string;
  storage: MovableViewStorage;
  viewId: string | null;
  refs: number;
  /** How many of the surfaces holding it are on screen: with none, its frames wait (ViewSession.setVisible). */
  shown: number;
  closeTimer: ReturnType<typeof setTimeout> | null;
  waitTimer: ReturnType<typeof setTimeout> | null;
  source: string | null;
  data: string | null;
  /** The account's live data for this view, while it is watched. */
  live: TimedViewData | null;
  liveOff: (() => void) | null;
  /** A preview of an older version (its own run beside the live one): the source it runs. */
  preview?: string;
};

/** The data a view runs with: the newer of its version's and the account's live data. */
const viewData = (view: ConversationView | undefined, live: TimedViewData | null): TimedViewData | null =>
  newestViewData(view && view.data !== undefined ? { data: view.data, at: view.dataAt ?? view.createdAt } : null, live);

type Message = { toolEvents?: readonly ViewToolEvent[] };

export type WebViewsHostOptions = {
  /** Narrows the browser's capabilities (a shared view on stella.sh has no Stella to ask or chat to send to). */
  capabilities?: (browser: ViewCapabilities) => ViewCapabilities;
  /** What views are told they run on ("web" here; the Rune phone, which runs this host over its own engine, says "ios" or "android"). */
  platform?: ViewTheme["platform"];
  /** The views' frame clock (the browser's animation frames by default). */
  requestFrame?: (fn: (time: number) => void) => void;
  /** Fetches a URL the browser can't read itself (CORS) through Stella's backend; absent where there is no account (a shared view). */
  relayFetch?: RelayFetch;
  /** The signed-in account's Drive, for `stella.keepFile` / `removeFile`. */
  drive?: () => ViewDriveClient | null;
  /** Whether to keep a warm spare worker after starting a view (false on single-view shared pages). */
  keepSpare?: boolean;
};

export type WebViewsBackend = ViewStorageBackend & ViewDataBackend & Partial<ViewPublishBackend>;

export function createWebViewsHost(options: WebViewsHostOptions = {}) {
  const platform = options.platform ?? "web";
  const asWeb = (theme: ViewTheme): ViewTheme => (theme.platform === platform ? theme : { ...theme, platform });
  const entries = new Map<string, Entry>();
  /** The newest version of each view the conversations shown so far carry. */
  const known = new Map<string, ConversationView>();
  /** Each message's views, by its tool events array, so a new message doesn't rescan the others. */
  const scanned = new WeakMap<readonly ViewToolEvent[], Map<string, ConversationView>>();
  /** Which synced view each file is (`<conversationId>/<slug>`), from the conversation that made it. */
  const identities = new Map<string, string>();
  const sync = new ViewStorageSync(browserSyncedDisk(), (message, detail) => console.warn(`[views] ${message}`, detail));
  /** Every version of each view the conversations carry, the restores made here, and what's being previewed. */
  const history = new ViewHistory();
  let backend: WebViewsBackend | null = null;
  const liveData = new ViewLiveDataSync((message, detail) => console.warn(`[views] ${message}`, detail));
  /** Follows the account's live data for an entry's view (named by its synced id). */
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
  // A view may start before its card arrives. Resolve the published title at the press.
  const platformSend = browserCaps.send;
  if (platformSend) {
    browserCaps.send = (args, context) => {
      const viewPath = [...entries.values()].find((e) => e.session.id === context.viewId)?.filePath;
      const title = viewPath ? history.latest(viewPath)?.title ?? known.get(viewPath)?.title : undefined;
      return platformSend(args, title ? { ...context, title } : context);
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

  /** Swaps the running view's data when the newer of its version's and the live data changed. */
  const applyData = (entry: Entry) => {
    if (entry.preview !== undefined) return;
    const view = known.get(entry.filePath);
    // Before the source arrives there is nothing to run; the source brings the data along.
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
      vm,
      // The Rune renderer (ui/views/ViewRenderer.tsx) draws every optional feature.
      features: [...VIEW_HOST_FEATURES],
      storage,
      capabilities: caps,
      // A reply's ```view block only draws and answers presses (@stella/views/call-policy).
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
    // A recording the view left running stops with it (a platform's own capabilities may have no recorder).
    (capabilityModule as { closeBrowserView?: (viewId: string) => void }).closeBrowserView?.(entry.session.id);
    entry.session.dispose();
    entries.delete(filePath);
  };

  /** An older version, run beside the live view: it starts from the view's saved values and data as they are now, and keeps its changes to itself. */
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
    // It runs on the view's data as it is now (the live view's, else the conversation's).
    const data = live?.data != null ? (JSON.parse(live.data) as unknown) : (known.get(filePath)?.data ?? null);
    const session = new ViewSession({ id: viewKey(key), title: version.title, vm, features: [...VIEW_HOST_FEATURES], storage, capabilities: caps, theme: asWeb(theme), data, requestFrame, now });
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

  /** Makes `versionId` the view's newest version again, as a new version (so it can be undone too), on every device. */
  const restore = async (filePath: string, versionId: string): Promise<{ restored: boolean; shared: boolean; error?: string }> => {
    const target = history.find(filePath, versionId);
    if (!target) return { restored: false, shared: false, error: "That version isn't in this conversation any more." };
    const conversationId = history.conversationOf(filePath);
    if (!conversationId || !backend?.call) return { restored: false, shared: false, error: "Restoring needs Stella Cloud, which isn't connected." };
    const args = restoreCardArgs(target, history.latest(filePath), conversationId, Date.now());
    const version = restoredVersion(args);
    history.addPending(version);
    history.setPreview(filePath, null);
    // Here at once; the conversation brings the same version back (and to every other device).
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
    if (previous && previous.source === view.source && previous.data === view.data && previous.problems === view.problems) return;
    known.set(view.filePath, view);
    const entry = entries.get(view.filePath);
    if (entry) apply(entry);
  };

  return {
    isViewPath,
    /** Opens (or shares) the view at `filePath` and calls `listener` with each snapshot; returns the release. */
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
    /**
     * The signed-in account (`account:<userId>`) and its backend, which views' storage syncs
     * and restores publish through; a null client while signed out. Each account keeps its own
     * copy of every view's storage: after a switch, open views move onto the new account's.
     */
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
    /** The views a conversation carries (its messages' `view` tool results): the newest of each runs. */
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
          // A view in a chat's own folder is named by its path; an older one by the chat that made it.
          const named = viewIdentityFromPath(view.filePath);
          const viewId = named ? syncedViewId(named.conversationId, named.slug) : conversationId ? syncedViewId(conversationId, view.slug ?? viewSlugFromPath(view.filePath)) : null;
          if (viewId) identities.set(view.filePath, viewId);
          offer(view);
          const entry = entries.get(view.filePath);
          if (entry && viewId) bind(entry, viewId);
        }
      }
      // A view is on its way to the screen: start compiling the WebAssembly now.
      if (any) preloadViews();
    },
  };
}

export type WebViewsHost = ReturnType<typeof createWebViewsHost>;
