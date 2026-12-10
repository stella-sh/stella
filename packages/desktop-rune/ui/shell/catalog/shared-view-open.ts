import { openDisplayPayloadTab } from "@/features/workspace-display/open-payload";
import { backendClient } from "@/platform/backend/backend-client";
import { whenChatScopeSettled } from "../chat-scope-settled";

const OPEN_RETRY_MS = 200;
const OPEN_TRIES = 50;
const SHARED_VIEWS_CONVERSATION = "shared";

/** Opens the View or App taken from a shared link (a `stella://…share=` link, a download made for it), and keeps it in the person's Apps or Views. */
export const openPendingSharedView = async (): Promise<void> => {
  await whenChatScopeSettled();
  const taken = await window.desktop?.sharedViews?.takeOpen?.().catch(() => null);
  if (!taken) return;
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