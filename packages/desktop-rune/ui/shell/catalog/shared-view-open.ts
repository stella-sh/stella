import { useSyncExternalStore } from "react";
import { openDisplayPayloadTab } from "@/features/workspace-display/open-payload";
import { backendClient } from "@/platform/backend/backend-client";
import { whenChatScopeSettled } from "../chat-scope-settled";
import { noteTakenSharedView } from "@/views/view-drive-access";

const OPEN_RETRY_MS = 200;
const OPEN_TRIES = 50;
const SHARED_VIEWS_CONVERSATION = "shared";

type SharedViewsApi = NonNullable<NonNullable<typeof window.desktop>["sharedViews"]>;
type Opening = NonNullable<Awaited<ReturnType<SharedViewsApi["takeOpen"]>>>;
export type SharedViewOffer = Extract<Opening, { state: "confirm" }>["offer"];
type Taken = Extract<Opening, { state: "ready" }>["view"];

// The offer waiting on the person's Run or Cancel: a View or App from a link someone shared, which hasn't run here.
let asking: SharedViewOffer | null = null;
const listeners = new Set<() => void>();
const setAsking = (next: SharedViewOffer | null) => {
  if (asking === next) return;
  asking = next;
  for (const listener of [...listeners]) listener();
};

export const useSharedViewOffer = (): SharedViewOffer | null =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => asking,
    () => null,
  );

/** Keeps the View or App in the person's Apps or Views and opens it in the panel. */
const openTaken = async (taken: Taken): Promise<void> => {
  noteTakenSharedView(taken.filePath);
  void backendClient
    .call("viewIndex.record", {
      conversationId: SHARED_VIEWS_CONVERSATION,
      filePath: taken.filePath,
      slug: taken.slug,
      title: taken.title,
      source: taken.source,
      ...(taken.data !== undefined ? { data: taken.data } : {}),
      createdAt: taken.createdAt,
      kind: taken.kind,
    })
    .catch(() => undefined);
  for (let tries = 0; tries < OPEN_TRIES; tries++) {
    try {
      openDisplayPayloadTab({ kind: "canvas-html", filePath: taken.filePath, title: taken.title, slug: taken.slug, createdAt: taken.createdAt }, { activate: true });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, OPEN_RETRY_MS));
    }
  }
};

/**
 * Opens what a shared link brought (a `stella://…share=` link, a download made for it, a share link pressed in a chat).
 * A copy the person ran before opens as it is; a new View or App only shows the Run card (SharedViewRunCard): nothing of
 * it is written, listed or run until they press Run.
 */
export const openPendingSharedView = async (): Promise<void> => {
  await whenChatScopeSettled();
  const opening = await window.desktop?.sharedViews?.takeOpen?.().catch(() => null);
  if (!opening) return;
  if (opening.state === "ready") {
    await openTaken(opening.view);
    return;
  }
  // A newer link replaces the card's offer; the older one is let go.
  if (asking && asking.share !== opening.offer.share) window.desktop?.sharedViews?.decline?.(asking.share);
  setAsking(opening.offer);
};

/** Run: the offer becomes the person's own copy and opens. False when it couldn't be taken in. */
export const runSharedViewOffer = async (offer: SharedViewOffer): Promise<boolean> => {
  if (asking?.share === offer.share) setAsking(null);
  const taken = await window.desktop?.sharedViews?.confirm?.(offer.share).catch(() => null);
  if (!taken) return false;
  await openTaken(taken);
  return true;
};

/** Cancel: nothing of the offer is kept or run. */
export const declineSharedViewOffer = (offer: SharedViewOffer): void => {
  if (asking?.share === offer.share) setAsking(null);
  void Promise.resolve(window.desktop?.sharedViews?.decline?.(offer.share)).catch(() => undefined);
};