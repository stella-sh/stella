// Which list keeps each of the account's views: Apps (tools the user comes back to) or Views
// (reports and other one-offs, kept to find again). It reads the account's view index
// (`viewIndex.list`, one shared live watch for the Apps section and every view's own button) and
// moves a view with `viewIndex.setKind`, which every device hears through the same watch. A move
// shows at once: the new kind is held here until the index says it too, or the move fails.
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { indexedViewKind, type IndexedView, type ViewKind } from "@stella/contracts/backend/view-index";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendView, useLocalOwnerMode, type BackendViewState } from "@/platform/backend/use-backend-view";
import { translateNow } from "@/shared/i18n";
import { showToast } from "@/kit";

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

/** The account's views, live, with moves on their way already in their new list. */
export function useIndexedViews(): BackendViewState<IndexedView[]> {
  const { hasConnectedAccount, isLoading } = useAuthSessionState();
  const local = useLocalOwnerMode();
  const state = useBackendView("viewIndex.list", hasConnectedAccount || isLoading || local ? {} : "skip", { keepPreviousValue: true });
  const seen = useSyncExternalStore(subscribe, readGeneration, readGeneration);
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
