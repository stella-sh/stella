import { powerMonitor, WebContents } from "../../host/platform/index.ts";
import type { BackendLiveWatchSnapshot } from "../../host/kernel/handover.ts";
import type { ViewName } from "@stella/contracts/backend/api";
import type { TokenProvider } from "@stella/contracts/backend/client";
import {
  leaseBackendClient,
  sharedBackendClients,
  type BackendClientLease,
} from "@stella/contracts/backend/shared-client";
import { registerHibernateHold } from "@stella/node-shared/shared/hibernate-holds";
import type {
  BackendLiveEvent,
  BackendLiveUnwatchRequest,
  BackendLiveWatchRequest,
} from "@stella/contracts/desktop/backend-live";
import { fromWindow, notify, notifyFromWindow, subscribe, type Caller } from "./define.js";
import { backendLiveEvent } from "./events.js";

type BackendLiveApiOptions = {
  getBackendUrl: () => string | null;
  getToken: TokenProvider;
};

type WindowViews = {
  documentId: string;
  views: Map<string, () => void>;
  specs: Map<string, BackendLiveWatchSnapshot>;
  release: () => void;
};

const normalizeUrl = (value: string | null | undefined): string =>
  (value ?? "").trim().replace(/\/+$/, "");

export const createBackendLiveApi = (options: BackendLiveApiOptions) => {
  const windows = new Map<number, WindowViews>();
  let held: { baseUrl: string; lease: BackendClientLease } | null = null;

  const stopViews = (window: WindowViews) => {
    for (const stop of window.views.values()) stop();
    window.views.clear();
    window.specs.clear();
  };

  const windowFor = (contents: WebContents, documentId: string): WindowViews => {
    const existing = windows.get(contents.id);
    if (existing) {
      if (existing.documentId !== documentId) {
        stopViews(existing);
        existing.documentId = documentId;
      }
      return existing;
    }
    const id = contents.id;
    const drop = () => {
      const window = windows.get(id);
      if (!window) return;
      windows.delete(id);
      window.release();
      stopViews(window);
    };
    contents.once("destroyed", drop);
    contents.on("render-process-gone", drop);
    const window: WindowViews = {
      documentId,
      views: new Map(),
      specs: new Map(),
      release: () => {
        contents.removeListener("destroyed", drop);
        contents.removeListener("render-process-gone", drop);
      },
    };
    windows.set(id, window);
    return window;
  };

  const send = (contents: WebContents, event: BackendLiveEvent) => {
    backendLiveEvent.send(contents, event);
  };

  const clientFor = (requestedUrl: string) => {
    const baseUrl = normalizeUrl(options.getBackendUrl());
    if (!baseUrl || baseUrl !== normalizeUrl(requestedUrl)) return null;
    if (held?.baseUrl === baseUrl) return held.lease.client;
    held?.lease.release();
    held = {
      baseUrl,
      lease: leaseBackendClient({ baseUrl, getToken: options.getToken }),
    };
    return held.lease.client;
  };

  const watch = (caller: Caller, request: BackendLiveWatchRequest) => {
    const client = clientFor(request.baseUrl);
    if (!client) return false;
    const contents = caller.sender;
    const { documentId, subscriptionId } = request;
    const window = windowFor(contents, documentId);
    window.views.get(subscriptionId)?.();
    window.specs.set(subscriptionId, {
      contentsId: contents.id,
      baseUrl: request.baseUrl,
      documentId,
      subscriptionId,
      view: request.view,
      args: request.args,
    });
    window.views.set(
      subscriptionId,
      client.watch(
        request.view as ViewName,
        request.args as never,
        (value) =>
          send(contents, { documentId, subscriptionId, kind: "value", value }),
        ({ code, message, retryable, retryAfterMs, reason }) =>
          send(contents, {
            documentId,
            subscriptionId,
            kind: "error",
            error: {
              code,
              message,
              retryable,
              ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
              ...(reason !== undefined ? { reason } : {}),
            },
          }),
      ),
    );
    return true;
  };

  let disposed = false;

  const onUnwatch = (caller: Caller, request: BackendLiveUnwatchRequest) => {
    if (disposed) return;
    const window = windows.get(caller.sender.id);
    if (window?.documentId !== request.documentId) return;
    window.views.get(request.subscriptionId)?.();
    window.views.delete(request.subscriptionId);
    window.specs.delete(request.subscriptionId);
  };

  const onAccount = (subject: string | null) => {
    if (disposed) return;
    const client = held?.lease.client;
    if (!client || (subject !== null && client.servesSubject(subject))) return;
    client.reconnect();
  };

  const nudge = () => held?.lease.client.nudge();
  const onNudge = () => {
    if (!disposed) nudge();
  };

  powerMonitor.on("resume", nudge);

  const dropHibernateHold = registerHibernateHold({
    key: "backend-live",
    blocker: () => (sharedBackendClients().some((client) => client.liveSocketConnecting) ? "connecting" : null),
    wakeAt: () => {
      const due = sharedBackendClients().flatMap((client) => client.liveReconnectDueAt ?? []);
      return due.length ? Math.min(...due) : null;
    },
    carry: () => {
      for (const client of sharedBackendClients()) client.carryLiveSocket();
      return undefined;
    },
  });

  const dispose = () => {
    dropHibernateHold();
    powerMonitor.removeListener("resume", nudge);
    disposed = true;
    for (const window of windows.values()) {
      window.release();
      stopViews(window);
    }
    windows.clear();
    held?.lease.release();
    held = null;
  };

  const snapshotWatches = (): BackendLiveWatchSnapshot[] => {
    const out: BackendLiveWatchSnapshot[] = [];
    for (const win of windows.values()) {
      for (const spec of win.specs.values()) out.push(spec);
    }
    return out;
  };

  const restoreWatches = (watches: BackendLiveWatchSnapshot[]) => {
    for (const spec of watches) {
      const contents = WebContents.fromId(spec.contentsId);
      if (!contents || contents.isDestroyed()) continue;
      watch({ sender: contents }, {
        baseUrl: spec.baseUrl,
        documentId: spec.documentId,
        subscriptionId: spec.subscriptionId,
        view: spec.view,
        args: spec.args,
      });
    }
  };

  return {
    dispose,
    snapshotWatches,
    restoreWatches,
    api: {
      backendLive: {
        watch: fromWindow(watch),
        unwatch: notifyFromWindow(onUnwatch),
        setAccount: notify(onAccount),
        nudge: notify(onNudge),
        onEvent: subscribe(backendLiveEvent),
      },
    },
  };
};
