import type { BackendClient, BackendLiveTransport } from "@stella/contracts/backend/client";
import type { BackendError } from "@stella/contracts/backend/protocol";

export type LocalOwnerClaim = { item: string; subject: string; mark: string };

export type LocalOwnerImports = {
  list(): Promise<LocalOwnerClaim[]>;
  /** False when another account took the item first. */
  claim(item: string, subject: string, mark: string): Promise<boolean>;
  /** `subject` takes every item no account has yet, at once; every claim. A host older than this UI lacks it. */
  reserve?(subject: string): Promise<LocalOwnerClaim[]>;
  /**
   * `subject`, which signed in at `asOf`, takes every item no account has yet that was made by
   * then, at once; every claim, and the `asOf` it kept to. A host older than this UI lacks it.
   */
  reserveAsOf?(subject: string, asOf: number): Promise<{ asOf: number; claims: LocalOwnerClaim[] }>;
  /** False unless `subject` took the item. */
  checkpoint?(item: string, subject: string, mark: string): Promise<boolean>;
  driveFiles?(): Promise<Array<{ item: string; path: string; version: string; contentType: string; source: string }>>;
};

/** A computer's own owner store, as its host offers it in process (Rune: `stella.host.localOwner`). */
export type LocalOwnerHost = {
  fetch(url: string, init: RequestInit): Promise<Response>;
  watch(
    view: string,
    args: unknown,
    send: (frame: { t: "value"; value: unknown } | { t: "error"; error: BackendError }) => void,
  ): () => void;
  /** Which account took each item made while no one was signed in (`view:<id>`, `file:<fileId>`). */
  imports: LocalOwnerImports;
  /** A Drive file's content, read from disk as it is sent; null when it's gone or no longer `version`. */
  driveBlob(path: string, version?: string): Promise<Blob | null>;
};

export const localOwnerHost = (): LocalOwnerHost | null =>
  (globalThis as { stella?: { host?: { localOwner?: LocalOwnerHost } } }).stella?.host?.localOwner ?? null;

type Handlers = Parameters<BackendLiveTransport["watch"]>[2];

type Open = { view: string; args: unknown; handlers: Handlers; local: boolean; stop: () => void };

/**
 * Live views from the computer's own store while `local()` holds, else from the account's backend
 * (`cloud`, or the client's own socket when there's none). A switch moves every open view across.
 */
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

/** A client's own socket as a live transport, for where Electron main doesn't carry live views. */
export const socketLiveTransport = (client: BackendClient): BackendLiveTransport => ({
  watch: (view, args, handlers) =>
    client.watch(view as never, args as never, handlers.onValue, handlers.onError),
  reconnect: () => client.reconnect(),
  nudge: () => client.nudge(),
});
