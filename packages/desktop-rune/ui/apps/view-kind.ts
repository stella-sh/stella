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

export const viewKindOf = (view: IndexedView): ViewKind => moving.get(view.id) ?? indexedViewKind(view);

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

/** Hides a view from Apps and Views (the conversation keeps it). */
export function hideIndexedView(view: Pick<IndexedView, "id">): void {
  backendClient.call("viewIndex.remove", { id: view.id }).catch(() => showToast(translateNow("app.apps.viewRemoveFailed")));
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

export function useIndexedViews(): BackendViewState<IndexedView[]> {
  const { hasConnectedAccount, isLoading } = useAuthSessionState();
  const local = useLocalOwnerMode();
  const state = useBackendView("viewIndex.list", hasConnectedAccount || isLoading || local ? {} : "skip", { keepPreviousValue: true });
  const seen = useSyncExternalStore(subscribe, readGeneration, readGeneration);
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

export function useIndexedView(viewId: string | null): IndexedView | null {
  const views = useIndexedViews().value;
  return useMemo(() => (viewId && views ? (indexById(views).get(viewId) ?? null) : null), [views, viewId]);
}
