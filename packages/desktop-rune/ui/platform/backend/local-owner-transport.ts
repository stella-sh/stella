import type { BackendClient, BackendLiveTransport } from "@stella/contracts/backend/client";
import type { BackendError } from "@stella/contracts/backend/protocol";

export type LocalOwnerClaim = { item: string; subject: string; mark: string };

export type LocalOwnerImports = {
  list(): Promise<LocalOwnerClaim[]>;
  claim(item: string, subject: string, mark: string): Promise<boolean>;
  reserve?(subject: string): Promise<LocalOwnerClaim[]>;
  reserveAsOf?(subject: string, asOf: number): Promise<{ asOf: number; claims: LocalOwnerClaim[] }>;
  checkpoint?(item: string, subject: string, mark: string): Promise<boolean>;
  driveFiles?(): Promise<Array<{ item: string; path: string; version: string; contentType: string; source: string }>>;
};

export type LocalOwnerHost = {
  fetch(url: string, init: RequestInit): Promise<Response>;
  watch(
    view: string,
    args: unknown,
    send: (frame: { t: "value"; value: unknown } | { t: "error"; error: BackendError }) => void,
  ): () => void;
  imports: LocalOwnerImports;
  driveBlob(path: string, version?: string): Promise<Blob | null>;
};

export const localOwnerHost = (): LocalOwnerHost | null =>
  (globalThis as { stella?: { host?: { localOwner?: LocalOwnerHost } } }).stella?.host?.localOwner ?? null;

type Handlers = Parameters<BackendLiveTransport["watch"]>[2];

type Open = { view: string; args: unknown; handlers: Handlers; local: boolean; stop: () => void };

export const routeLiveTransport = (
  owner: () => LocalOwnerHost | null,
  cloud: BackendLiveTransport,
  local: () => boolean,
): BackendLiveTransport => {
  const open = new Set<Open>();
  const start = (entry: Open) => {
    const store = local() ? owner() : null;
    entry.local = store !== null;
    entry.stop = store
      ? store.watch(entry.view, entry.args, (frame) =>
          frame.t === "value" ? entry.handlers.onValue(frame.value) : entry.handlers.onError(frame.error),
        )
      : cloud.watch(entry.view, entry.args, entry.handlers);
  };
  return {
    watch(view, args, handlers) {
      const entry: Open = { view, args, handlers, local: false, stop: () => undefined };
      open.add(entry);
      start(entry);
      return () => {
        if (open.delete(entry)) entry.stop();
      };
    },
    retryFailed() {
      if (!local()) cloud.retryFailed?.();
    },
    reconnect() {
      const now = local() && owner() !== null;
      for (const entry of open) {
        if (entry.local === now) continue;
        entry.stop();
        start(entry);
      }
      if (!now) cloud.reconnect();
    },
    nudge() {
      if (!local()) cloud.nudge();
    },
  };
};

export const socketLiveTransport = (client: BackendClient, getSubject: () => string | null): BackendLiveTransport => ({
  watch: (view, args, handlers) =>
    client.watch(view as never, args as never, handlers.onValue, handlers.onError),
  retryFailed: () => client.retryFailed(),
  reconnect: () => client.noteSubject(getSubject()),
  nudge: () => client.nudge(),
});
