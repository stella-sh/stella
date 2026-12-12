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

const UNDO_TOAST_MS = 8_000;

/** Moves a view or App to Recently deleted (out of Apps and Views on every device; the conversation keeps its card), with Undo. */
export function deleteIndexedView(view: Pick<IndexedView, "id" | "title">): void {
  backendClient.call("viewIndex.remove", { id: view.id }).then(
    () =>
      showToast({
        title: translateNow("cloudDrive.trash.deletedOne", { name: view.title }),
        duration: UNDO_TOAST_MS,
        action: { label: translateNow("cloudDrive.trash.undo"), onClick: () => void restoreIndexedViews([view.id]) },
      }),
    () => showToast({ title: translateNow("app.apps.viewRemoveFailed"), variant: "error" }),
  );
}

/** Brings views back from Recently deleted into the list they were in. */
export async function restoreIndexedViews(ids: readonly string[]): Promise<boolean> {
  try {
    const { restored } = await backendClient.call("viewIndex.restore", { ids: [...ids] });
    return restored.length > 0;
  } catch (error) {
    showToast({ title: translateNow("cloudDrive.trash.restoreFailed"), description: error instanceof Error ? error.message : undefined, variant: "error" });
    return false;
  }
}

/** Deletes views in Recently deleted for good: the user's own choice, from Recently deleted only. */
export async function deleteIndexedViewsForever(which: readonly string[] | "all"): Promise<boolean> {
  try {
    await backendClient.call("viewIndex.deleteForever", which === "all" ? { all: true } : { ids: [...which] });
    return true;
  } catch (error) {
    showToast({ title: translateNow("cloudDrive.trash.deleteFailed"), description: error instanceof Error ? error.message : undefined, variant: "error" });
    return false;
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

const NO_IDS: ReadonlySet<string> = new Set();
const TRASH_ARGS = {};

/** The ids of views and Apps in Recently deleted, so lists that remember views (Recently opened) can leave them out. */
export function useRemovedViewIds(): ReadonlySet<string> {
  const { hasConnectedAccount, isLoading } = useAuthSessionState();
  const local = useLocalOwnerMode();
  const removed = useBackendView("viewIndex.trash", hasConnectedAccount || isLoading || local ? TRASH_ARGS : "skip", { keepPreviousValue: true }).value;
  return useMemo(() => (removed?.length ? new Set(removed.map((view) => view.id)) : NO_IDS), [removed]);
}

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
