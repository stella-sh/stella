import type { UiStateChanges } from "@stella/contracts/ui-state";

const FLUSH_DELAY_MS = 10;

const hasWindow = typeof window !== "undefined";

const memory = new Map<string, string>(
  Object.entries((hasWindow ? window.__stellaUiState : undefined) ?? {}),
);

type WriteAdapter = {
  flushChanges: (changes: UiStateChanges) => void;
  clear: () => void;
};

type ExternalChangeListener = (key: string, value: string | null) => void;

const externalChangeListeners = new Set<ExternalChangeListener>();

const applyRemoteChanges = (changes: UiStateChanges) => {
  for (const [key, value] of Object.entries(changes)) {
    const oldValue = memory.get(key) ?? null;
    if (value === null) {
      if (!memory.has(key)) continue;
      memory.delete(key);
    } else {
      if (oldValue === value) continue;
      memory.set(key, value);
    }
    for (const listener of externalChangeListeners) listener(key, value);
  }
};

const createDesktopAdapter = (): WriteAdapter | null => {
  const api = window.desktop?.uiState;
  if (!api) return null;
  api.onChanged(applyRemoteChanges);
  return {
    flushChanges: (changes) => api.apply(changes),
    clear: () => api.clear(),
  };
};

const createBrowserStorageAdapter = (): WriteAdapter | null => {
  if (window.desktop) return null;
  let storage: Storage;
  try {
    storage = window.localStorage;
  } catch {
    return null;
  }
  const managedKeys = new Set(memory.keys());
  window.addEventListener("storage", (event) => {
    if (!event.key || event.key.startsWith("better-auth")) return;
    applyRemoteChanges({ [event.key]: event.newValue });
  });
  return {
    flushChanges: (changes) => {
      try {
        for (const [key, value] of Object.entries(changes)) {
          if (key.startsWith("better-auth")) continue;
          if (value === null) {
            storage.removeItem(key);
            managedKeys.delete(key);
          } else {
            storage.setItem(key, value);
            managedKeys.add(key);
          }
        }
      } catch {}
    },
    clear: () => {
      try {
        for (const key of managedKeys) {
          if (!key.startsWith("better-auth")) storage.removeItem(key);
        }
        managedKeys.clear();
      } catch {}
    },
  };
};

const noopAdapter: WriteAdapter = {
  flushChanges: () => {},
  clear: () => {},
};

const adapter = hasWindow
  ? (createDesktopAdapter() ??
    createBrowserStorageAdapter() ??
    noopAdapter)
  : noopAdapter;

let pending: UiStateChanges = {};
let flushTimer: ReturnType<typeof setTimeout> | null = null;

const flushPending = () => {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const changes = pending;
  pending = {};
  if (Object.keys(changes).length > 0) {
    adapter.flushChanges(changes);
  }
};

const queueChange = (key: string, value: string | null) => {
  pending[key] = value;
  if (flushTimer === null) {
    flushTimer = setTimeout(flushPending, FLUSH_DELAY_MS);
  }
};

if (hasWindow) {
  window.addEventListener("pagehide", flushPending);
}

if (hasWindow && memory.size === 0) {
  try {
    const legacy = window.localStorage;
    for (let i = 0; legacy && i < legacy.length; i++) {
      const key = legacy.key(i);
      if (key === null || key.startsWith("better-auth")) continue;
      const value = legacy.getItem(key);
      if (value === null) continue;
      memory.set(key, value);
      queueChange(key, value);
    }
  } catch {}
}

export const uiState = {
  getItem(key: string): string | null {
    return memory.get(key) ?? null;
  },

  setItem(key: string, value: string): void {
    const normalized = String(value);
    if (memory.get(key) === normalized) return;
    memory.set(key, normalized);
    queueChange(key, normalized);
  },

  removeItem(key: string): void {
    if (!memory.has(key)) return;
    memory.delete(key);
    queueChange(key, null);
  },

  clear(): void {
    memory.clear();
    pending = {};
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    adapter.clear();
  },

  flush(): void {
    flushPending();
  },

  keys(): string[] {
    return [...memory.keys()];
  },

  onExternalChange(listener: ExternalChangeListener): () => void {
    externalChangeListeners.add(listener);
    return () => {
      externalChangeListeners.delete(listener);
    };
  },
};
