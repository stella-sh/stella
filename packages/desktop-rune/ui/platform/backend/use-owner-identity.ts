import { useEffect, useSyncExternalStore } from "react";
import type { ConversationCalls } from "@stella/contracts/backend/conversations";
import type { BackendRequestError } from "@stella/contracts/backend/client";
import { backendClient } from "./backend-client";
import { recallHandoff, rememberForHandoff } from "./window-handoff";

const RETRY_DELAYS_MS = [500, 1_000, 2_000, 5_000, 10_000];
const SAVED_PREFIX = "owner-identity:";

export type OwnerBootstrap =
  ConversationCalls["conversations.bootstrap"]["result"];

type OwnerBootstrapState = Readonly<{
  identity?: OwnerBootstrap;
  error?: BackendRequestError;
}>;

const EMPTY: OwnerBootstrapState = Object.freeze({});
const noSubscribe = () => () => {};
const emptyState = () => EMPTY;

class OwnerIdentity {
  private snapshot: OwnerBootstrapState;
  private readonly listeners = new Set<() => void>();
  private request: Promise<OwnerBootstrap> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retry = 0;
  private settled = false;
  private preferred: string | null = null;

  constructor(private readonly accountKey: string) {
    // Native cold starts have their own account-scoped history cache. A prior
    // window's identity is not confirmation for dispatch or for choosing its owner generation.
    const hasNativeCache = typeof window !== "undefined" && Boolean(window.desktop?.cloudConversationCache);
    const handedOver = hasNativeCache
      ? undefined
      : recallHandoff<OwnerBootstrap>(`${SAVED_PREFIX}${accountKey}`);
    this.snapshot = handedOver ? { identity: handedOver } : EMPTY;
  }

  getSnapshot = (): OwnerBootstrapState => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size || !this.retryTimer) return;
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    };
  };

  start(preferred: string | null): void {
    this.preferred = preferred;
    if (!this.settled && !this.request && !this.retryTimer) this.load();
  }

  refresh(): void {
    this.retry = 0;
    this.load();
  }

  private publish(snapshot: OwnerBootstrapState): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }

  private load(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const request = backendClient.call(
      "conversations.bootstrap",
      this.preferred ? { preferConversationId: this.preferred } : {},
      // This shared owner already retries. Publish the first answer now so an
      // account-reset fence is not hidden until a second RPC finishes.
      { idempotent: false },
    );
    this.request = request;
    void request.then(
      (identity) => {
        if (this.request !== request) return;
        this.request = null;
        this.settled = true;
        this.retry = 0;
        rememberForHandoff(`${SAVED_PREFIX}${this.accountKey}`, identity);
        this.publish({ identity });
      },
      (error: BackendRequestError) => {
        if (this.request !== request) return;
        this.request = null;
        this.settled = error.retryable === false;
        if (this.settled || error.reason === "account_resetting" || !this.snapshot.identity) {
          this.publish({ error });
        }
        if (this.settled || !this.listeners.size) return;
        const delay = Math.max(
          error.retryAfterMs ?? 0,
          RETRY_DELAYS_MS[Math.min(this.retry, RETRY_DELAYS_MS.length - 1)]!,
        );
        this.retry += 1;
        this.retryTimer = setTimeout(() => this.load(), delay);
      },
    );
  }
}

const owners = new Map<string, OwnerIdentity>();
const identityFor = (accountKey: string): OwnerIdentity => {
  const known = owners.get(accountKey);
  if (known) return known;
  const created = new OwnerIdentity(accountKey);
  owners.set(accountKey, created);
  return created;
};

export function useOwnerIdentity(
  accountKey: string | null,
  preferConversationId: string | null,
): OwnerBootstrapState {
  const owner = accountKey ? identityFor(accountKey) : null;
  const snapshot = useSyncExternalStore(
    owner?.subscribe ?? noSubscribe,
    owner?.getSnapshot ?? emptyState,
    emptyState,
  );
  useEffect(() => owner?.start(preferConversationId), [owner, preferConversationId]);
  return snapshot;
}

export const refreshOwnerIdentity = (accountKey: string): void => {
  owners.get(accountKey)?.refresh();
};
