
import type { ViewCanvasListener, ViewDispatchOptions, ViewRelease, ViewSnapshot } from "@stella/views/session";
import type { ViewTheme } from "@stella/views/protocol";
import { VIEW_TOOL, type ViewToolEvent } from "@stella/views/conversation";
import { isViewPath } from "@stella/views/paths";
import type { ViewVersion } from "@stella/views/history";
import type { WebViewsBackend, WebViewsHost } from "./views-host";
import type { RelayFetch } from "./capabilities";
import type { ViewDriveClient } from "@stella/views/picked-files";
import type { RemoteHelpers } from "@stella/views/remote-helper";

type Message = { toolEvents?: readonly ViewToolEvent[] };

let host: WebViewsHost | null = null;
let loading: Promise<WebViewsHost> | null = null;

const load = (): Promise<WebViewsHost> => {
  if (!loading) {
    void import("./wasm-vm").then((m) => m.preloadViews(), () => undefined);
    loading = import("./views-host").then(
      (m) => {
        host = m.createWebViewsHost({ relayFetch, drive: () => (backend && account ? drive : null) });
        if (account !== undefined) host.connectBackend(backend, account);
        host.connectRemoteHelpers(remoteHelpers);
        return host;
      },
      (error: unknown) => {
        loading = null;
        throw error;
      },
    );
  }
  return loading;
};

const carriesView = (messages: readonly Message[]) =>
  messages.some((m) => m.toolEvents?.some((e) => e.type === "tool_result" && (e.payload as { toolName?: unknown } | undefined)?.toolName === VIEW_TOOL));

const pending = new Map<string | null, readonly Message[]>();
let pendingFlush = false;
let backend: WebViewsBackend | null = null;

const relayFetch: RelayFetch = async (request) => {
  if (!backend || !account) throw new Error("fetching a site that doesn't allow web pages needs you signed in to Stella");
  const { backendClient } = await import("@/platform/backend/backend-client");
  return await backendClient.call("views.fetch", request, { timeoutMs: 45_000 });
};

const drive = {
  call: async (name: string, args: unknown) => {
    const { backendClient } = await import("@/platform/backend/backend-client");
    return await (backendClient.call as (name: string, args: unknown) => Promise<unknown>)(name, args);
  },
} as unknown as ViewDriveClient;

let account: string | null | undefined;
let remoteHelpers: RemoteHelpers | null = null;

const whenLoaded = (fn: (h: WebViewsHost) => () => void): (() => void) => {
  if (host) return fn(host);
  let release: (() => void) | null = null;
  let released = false;
  load().then(
    (h) => {
      if (!released) release = fn(h);
    },
    (error: unknown) => console.error("[views] the views host didn't load", error),
  );
  return () => {
    released = true;
    release?.();
  };
};

const holdWhenLoaded = (fn: (h: WebViewsHost) => ViewRelease): ViewRelease => {
  if (host) return fn(host);
  let release: ViewRelease | null = null;
  let released = false;
  let shown = true;
  load().then(
    (h) => {
      if (released) return;
      release = fn(h);
      if (!shown) release.setShown?.(false);
    },
    (error: unknown) => console.error("[views] the views host didn't load", error),
  );
  return Object.assign(
    () => {
      released = true;
      release?.();
    },
    {
      setShown: (next: boolean) => {
        shown = next;
        release?.setShown?.(next);
      },
    },
  );
};

export const webViews = {
  isViewPath,
  subscribe: (filePath: string, theme: ViewTheme, listener: (snapshot: ViewSnapshot) => void): ViewRelease => holdWhenLoaded((h) => h.subscribe(filePath, theme, listener)),
  snapshot: (filePath: string): ViewSnapshot | null => host?.snapshot(filePath) ?? null,
  dispatch: (filePath: string, handler: number, value?: unknown, opts?: ViewDispatchOptions) => host?.dispatch(filePath, handler, value, opts),
  key: (filePath: string, chord: string) => host?.key(filePath, chord),
  viewport: (filePath: string, width: number, height: number) => host?.viewport(filePath, width, height),
  theme: (filePath: string, theme: ViewTheme) => host?.theme(filePath, theme),
  restart: (filePath: string) => host?.restart(filePath),
  logs: (filePath: string) => host?.logs(filePath) ?? [],
  onNotice(listener: (notice: { filePath: string; kind: "copied" }) => void): () => void {
    if (host) return host.onNotice(listener);
    let release: (() => void) | null = null;
    let released = false;
    void load().then((h) => {
      if (!released) release = h.onNotice(listener);
    }, () => undefined);
    return () => {
      released = true;
      release?.();
    };
  },
  reload: (filePath: string) => host?.reload(filePath),
  history: (filePath: string): readonly ViewVersion[] => host?.history(filePath) ?? [],
  previewing: (filePath: string): ViewVersion | null => host?.previewing(filePath) ?? null,
  setPreview: (filePath: string, versionId: string | null) => host?.setPreview(filePath, versionId),
  onHistory: (listener: (filePath: string) => void): (() => void) =>
    whenLoaded((h) => {
      const off = h.onHistory(listener);
      listener("*");
      return off;
    }),
  subscribePreview: (filePath: string, versionId: string, theme: ViewTheme, listener: (snapshot: ViewSnapshot) => void): ViewRelease =>
    holdWhenLoaded((h) => h.subscribePreview(filePath, versionId, theme, listener)),
  restore: async (filePath: string, versionId: string) => (await load()).restore(filePath, versionId),
  subscribeCanvas: (filePath: string, canvasId: number, listener: ViewCanvasListener): (() => void) =>
    host ? host.subscribeCanvas(filePath, canvasId, listener) : whenLoaded((h) => h.subscribeCanvas(filePath, canvasId, listener)),
  syncState: (filePath: string) => host?.syncState(filePath) ?? null,
  connectBackend(client: WebViewsBackend | null, signedIn?: string | null) {
    backend = client;
    account = signedIn ?? null;
    host?.connectBackend(client, account);
  },
  connectRemoteHelpers(next: RemoteHelpers | null) {
    remoteHelpers = next;
    host?.connectRemoteHelpers(next);
  },
  offerMessages(messages: readonly Message[], conversationId?: string | null) {
    if (host) return host.offerMessages(messages, conversationId);
    const key = conversationId ?? null;
    if (!pending.has(key) && !carriesView(messages)) return;
    pending.set(key, key === null ? [...(pending.get(key) ?? []), ...messages] : messages);
    if (pendingFlush) return;
    pendingFlush = true;
    load().then(
      (h) => {
        const queued = [...pending.entries()];
        pending.clear();
        pendingFlush = false;
        for (const [id, batch] of queued) h.offerMessages(batch, id);
      },
      (error: unknown) => {
        pending.clear();
        pendingFlush = false;
        console.error("[views] the views host didn't load", error);
      },
    );
  },
};
