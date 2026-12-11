import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { OfficePreviewSnapshot } from "@stella/contracts/office-preview";

type OfficePreviewStoreState = {
  byId: Record<string, OfficePreviewSnapshot>;
  initialized: boolean;
};

const MAX_IDLE_OFFICE_SNAPSHOTS = 4;
const MAX_IDLE_OFFICE_HTML_CHARS = 4 * 1024 * 1024;

let state: OfficePreviewStoreState = {
  byId: {},
  initialized: false,
};

const listeners = new Set<() => void>();
const activeSessionCounts = new Map<string, number>();
const lruOrder: string[] = [];
const evictedIds = new Set<string>();
const missingIds = new Set<string>();
const rehydratePendingIds = new Set<string>();
let initializePromise: Promise<void> | null = null;
let rehydratePromise: Promise<void> | null = null;
let unsubscribeUpdates: (() => void) | null = null;

const emitChange = () => {
  for (const listener of listeners) {
    listener();
  }
};

const touchLru = (sessionId: string) => {
  const idx = lruOrder.indexOf(sessionId);
  if (idx !== -1) lruOrder.splice(idx, 1);
  lruOrder.push(sessionId);
};

const trimIdleSnapshots = () => {
  let idleCount = 0;
  let idleChars = 0;
  const idleIds: string[] = [];
  for (let i = 0; i < lruOrder.length; i += 1) {
    const id = lruOrder[i]!;
    if ((activeSessionCounts.get(id) ?? 0) > 0) continue;
    const snap = state.byId[id];
    if (!snap) continue;
    idleIds.push(id);
    idleCount += 1;
    idleChars += snap.html?.length ?? 0;
  }
  if (idleCount <= MAX_IDLE_OFFICE_SNAPSHOTS && idleChars <= MAX_IDLE_OFFICE_HTML_CHARS) {
    return;
  }
  const nextById = { ...state.byId };
  let removed = false;
  for (const id of idleIds) {
    if (idleCount <= MAX_IDLE_OFFICE_SNAPSHOTS && idleChars <= MAX_IDLE_OFFICE_HTML_CHARS) {
      break;
    }
    const snap = nextById[id];
    if (!snap) continue;
    idleCount -= 1;
    idleChars -= snap.html?.length ?? 0;
    delete nextById[id];
    evictedIds.add(id);
    missingIds.delete(id);
    const idx = lruOrder.indexOf(id);
    if (idx !== -1) lruOrder.splice(idx, 1);
    removed = true;
  }
  if (removed) {
    state = { ...state, byId: nextById };
  }
};

const mergeSnapshot = (snapshot: OfficePreviewSnapshot) => {
  evictedIds.delete(snapshot.sessionId);
  missingIds.delete(snapshot.sessionId);
  const current = state.byId[snapshot.sessionId];
  if (current && current.updatedAt >= snapshot.updatedAt) {
    return;
  }

  state = {
    ...state,
    byId: {
      ...state.byId,
      [snapshot.sessionId]: snapshot,
    },
  };
  touchLru(snapshot.sessionId);
  trimIdleSnapshots();
  emitChange();
};

const rehydrateOfficePreviewSession = async (sessionId: string): Promise<void> => {
  if (state.byId[sessionId]) return;
  if (!state.initialized) {
    await initializeOfficePreviewStore();
    if (state.byId[sessionId]) return;
  }
  if (missingIds.has(sessionId) && !evictedIds.has(sessionId)) {
    return;
  }
  const api = window.desktop?.officePreview;
  if (!api) return;

  rehydratePendingIds.add(sessionId);
  if (rehydratePromise) {
    await rehydratePromise;
    return;
  }

  rehydratePromise = (async () => {
    try {
      while (rehydratePendingIds.size > 0) {
        const batch = Array.from(rehydratePendingIds);
        rehydratePendingIds.clear();
        const needed = batch.filter((id) => !state.byId[id]);
        if (needed.length === 0) continue;
        const neededSet = new Set(needed);
        const snapshots = await api.list();
        let changed = false;
        const nextById = { ...state.byId };
        for (const snapshot of snapshots) {
          const existing = nextById[snapshot.sessionId];
          const isActive = (activeSessionCounts.get(snapshot.sessionId) ?? 0) > 0;
          if (
            neededSet.has(snapshot.sessionId) ||
            isActive ||
            (existing && snapshot.updatedAt > existing.updatedAt)
          ) {
            if (!existing || snapshot.updatedAt >= existing.updatedAt) {
              nextById[snapshot.sessionId] = snapshot;
              evictedIds.delete(snapshot.sessionId);
              missingIds.delete(snapshot.sessionId);
              touchLru(snapshot.sessionId);
              changed = true;
            }
          }
        }
        for (const id of needed) {
          if (!nextById[id]) {
            evictedIds.delete(id);
            missingIds.add(id);
          }
        }
        if (changed) {
          state = { ...state, byId: nextById };
          trimIdleSnapshots();
          emitChange();
        }
      }
    } finally {
      rehydratePromise = null;
    }
  })();

  await rehydratePromise;
};

const initializeOfficePreviewStore = async () => {
  if (state.initialized) {
    return;
  }
  if (initializePromise) {
    await initializePromise;
    return;
  }

  initializePromise = (async () => {
    const api = window.desktop?.officePreview;
    if (!api) {
      state = { ...state, initialized: true };
      emitChange();
      return;
    }

    const initialSnapshots = await api.list();
    const nextById: Record<string, OfficePreviewSnapshot> = {};
    lruOrder.length = 0;
    for (const snapshot of initialSnapshots) {
      nextById[snapshot.sessionId] = snapshot;
      touchLru(snapshot.sessionId);
    }

    state = {
      byId: nextById,
      initialized: true,
    };
    trimIdleSnapshots();
    emitChange();

    unsubscribeUpdates?.();
    unsubscribeUpdates = api.onUpdate((snapshot) => {
      mergeSnapshot(snapshot);
    });
  })().finally(() => {
    initializePromise = null;
  });

  await initializePromise;
};

const subscribeOfficePreviewStore = (listener: () => void) => {
  listeners.add(listener);
  void initializeOfficePreviewStore();

  return () => {
    listeners.delete(listener);
  };
};

export const useOfficePreview = (sessionId?: string | null): OfficePreviewSnapshot | undefined => {
  useEffect(() => {
    if (!sessionId) return;
    activeSessionCounts.set(sessionId, (activeSessionCounts.get(sessionId) ?? 0) + 1);
    touchLru(sessionId);
    if (!state.byId[sessionId]) {
      void rehydrateOfficePreviewSession(sessionId);
    }
    return () => {
      const next = (activeSessionCounts.get(sessionId) ?? 1) - 1;
      if (next <= 0) activeSessionCounts.delete(sessionId);
      else activeSessionCounts.set(sessionId, next);
      trimIdleSnapshots();
    };
  }, [sessionId]);

  const getSnapshot = useCallback(
    () => (sessionId ? state.byId[sessionId] : undefined),
    [sessionId],
  );

  return useSyncExternalStore(
    subscribeOfficePreviewStore,
    getSnapshot,
    getSnapshot,
  );
};
