// Which list keeps each of the account's views: Apps (tools the user comes back to) or Views
// (reports and other one-offs, kept to find again). It reads the account's view index
// (`viewIndex.list`, one shared live watch for the Apps section and every view's own button) and
// moves a view with `viewIndex.setKind`, which every device hears through the same watch. A move
// shows at once: the new kind is held here until the index says it too, or the move fails.
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { indexedViewKind, type IndexedView, type ViewKind } from "@stella/contracts/backend/view-index";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { backendClient, readBackendAccountSubject, subscribeBackendAccount } from "@/platform/backend/backend-client";
import { useBackendView, useLocalOwnerMode, type BackendViewState } from "@/platform/backend/use-backend-view";
import { viewAtom } from "@/platform/view-state/view-state";
import { translateNow } from "@/shared/i18n";
import { showToast } from "@/ui/toast";

const moving = new Map<string, ViewKind>();
const listeners = new Set<() => void>();
let generation = 0;
const emit = () => {
  generation += 1;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const readGeneration = () => generation;

/** The list a view is in, counting a move still on its way. */
export const viewKindOf = (view: IndexedView): ViewKind => moving.get(view.id) ?? indexedViewKind(view);

/** Moves a view to Apps or Views for the user, with a toast saying where it went. */
export async function setViewKind(view: Pick<IndexedView, "id">, kind: ViewKind): Promise<void> {
  moving.set(view.id, kind);
  emit();
  try {
    await backendClient.call("viewIndex.setKind", { id: view.id, kind });
    showToast({ title: translateNow(kind === "app" ? "app.apps.addedToApps" : "app.apps.movedToViews"), variant: "success" });
  } catch {
    if (moving.get(view.id) === kind) moving.delete(view.id);
    emit();
    showToast({ title: translateNow("app.apps.moveFailed"), variant: "error" });
  }
}

const byIdCache = new WeakMap<readonly IndexedView[], Map<string, IndexedView>>();
const indexById = (views: readonly IndexedView[]): Map<string, IndexedView> => {
  let map = byIdCache.get(views);
  if (!map) {
    map = new Map<string, IndexedView>();
    for (let i = 0; i < views.length; i++) {
      const v = views[i]!;
      map.set(v.id, v);
    }
    byIdCache.set(views, map);
  }
  return map;
};

/**
 * The account's list as it last came, kept on this device: after a relaunch the Apps list shows at
 * once from it, and the live list replaces it the moment the index answers. Kept for one account
 * (the one signed in when it came) and shown to no other.
 */
type KeptIndex = { account: string; views: IndexedView[] };
const KEPT_VIEWS = 300;
const keptIndex = viewAtom<KeptIndex | null>("apps.viewIndex", null, (value) => {
  const v = value as Partial<KeptIndex> | null;
  return !!v && typeof v === "object" && typeof v.account === "string" && Array.isArray(v.views);
});
const readSubject = () => readBackendAccountSubject();

/** The account's views, live, with moves on their way already in their new list. */
export function useIndexedViews(): BackendViewState<IndexedView[]> {
  const { hasConnectedAccount, isLoading } = useAuthSessionState();
  const local = useLocalOwnerMode();
  const live = useBackendView("viewIndex.list", hasConnectedAccount || isLoading || local ? {} : "skip", { keepPreviousValue: true });
  const seen = useSyncExternalStore(subscribe, readGeneration, readGeneration);
  const subject = useSyncExternalStore(subscribeBackendAccount, readSubject, readSubject);
  const kept = keptIndex.use();
  const signedOut = !hasConnectedAccount && !isLoading && !local;
  // Each list the index sends is kept for the account it belongs to; signing out drops it.
  useEffect(() => {
    if (signedOut) {
      if (keptIndex.get() !== null) keptIndex.set(null);
      return;
    }
    if (!live.value || !subject || live.status !== "ready") return;
    const views = live.value.length > KEPT_VIEWS ? live.value.slice(0, KEPT_VIEWS) : live.value;
    const now = keptIndex.get();
    if (now && now.account === subject && JSON.stringify(now.views) === JSON.stringify(views)) return;
    keptIndex.set({ account: subject, views });
  }, [live.value, live.status, subject, signedOut]);
  // Until the index answers, the kept list stands in, while it is this account's (or the account isn't known yet but is signing in).
  const state = useMemo((): BackendViewState<IndexedView[]> => {
    if (live.value !== undefined || !kept || signedOut || local) return live;
    if (subject ? subject !== kept.account : !isLoading && !hasConnectedAccount) return live;
    return { ...live, value: kept.views };
  }, [live, kept, subject, signedOut, local, isLoading, hasConnectedAccount]);
  // A move is done once the index lists the view in its new list (or no longer lists it).
  useEffect(() => {
    if (!state.value || moving.size === 0) return;
    const byId = indexById(state.value);
    let settled = false;
    for (const [id, kind] of moving) {
      const view = byId.get(id);
      if (!view || indexedViewKind(view) === kind) {
        moving.delete(id);
        settled = true;
      }
    }
    if (settled) emit();
  }, [state.value]);
  return useMemo(() => {
    void seen;
    if (!state.value || moving.size === 0) return state;
    return { ...state, value: state.value.map((view) => (moving.has(view.id) ? { ...view, kind: viewKindOf(view) } : view)) };
  }, [state, seen]);
}

/** One view in the account's index by its synced id (`<conversationId>/<slug>`), or null while it isn't there. */
export function useIndexedView(viewId: string | null): IndexedView | null {
  const views = useIndexedViews().value;
  return useMemo(() => (viewId && views ? (indexById(views).get(viewId) ?? null) : null), [views, viewId]);
}
