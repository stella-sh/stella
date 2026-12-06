import type { UiStateChanges } from "@stella/contracts/ui-state";

const FLUSH_DELAY_MS = 10;
// While the window's desktop bridge is between hosts (an in-place update swapping Stella's host), a batch is held
// and offered again on this schedule; the last delay repeats until the bridge takes it.
const RETRY_DELAYS_MS = [50, 200, 1000];

const hasWindow = typeof window !== "undefined";

const memory = new Map<string, string>(
  Object.entries((hasWindow ? window.__stellaUiState : undefined) ?? {}),
);

/** Each returns false when the storage can't take the write right now; the caller keeps it and tries again. */
type WriteAdapter = {
  flushChanges: (changes: UiStateChanges) => boolean;
  clear: () => boolean;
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
  if (!window.desktop) return null;
  // The bridge is looked up on every write, never kept: across a host swap it can briefly have no `apply`.
  const bridge = () => window.desktop?.uiState;
  let subscribed = false;
  const subscribe = () => {
    if (subscribed) return;
    const api = bridge();
    if (typeof api?.onChanged !== "function") return;
    try {
      api.onChanged(applyRemoteChanges);
      subscribed = true;
    } catch {}
  };
  const call = (write: (api: NonNullable<ReturnType<typeof bridge>>) => void): boolean => {
    subscribe();
    const api = bridge();
    if (!api) return false;
    try {
      write(api);
      return true;
    } catch {
      return false;
    }
  };
  subscribe();
  return {
    flushChanges: (changes) => call((api) => api.apply(changes)),
    clear: () => call((api) => api.clear()),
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
  for (let i = 0; memory.size === 0 && i < storage.length; i++) {
    const key = storage.key(i);
    if (key === null || key.startsWith("better-auth")) continue;
    const value = storage.getItem(key);
    if (value !== null) memory.set(key, value);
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
      return true;
    },
    clear: () => {
      try {
        for (const key of managedKeys) {
          if (!key.startsWith("better-auth")) storage.removeItem(key);
        }
        managedKeys.clear();
      } catch {}
      return true;
    },
  };
};

const noopAdapter: WriteAdapter = {
  flushChanges: () => true,
  clear: () => true,
};

const adapter = hasWindow
  ? (createDesktopAdapter() ??
    createBrowserStorageAdapter() ??
    noopAdapter)
  : noopAdapter;

let pending: UiStateChanges = {};
let clearPending = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let retries = 0;

const holdForRetry = () => {
  if (retries === 0) {
    console.warn("[ui-state] the desktop bridge isn't taking writes right now; holding them until it is");
  }
  const delay = RETRY_DELAYS_MS[Math.min(retries, RETRY_DELAYS_MS.length - 1)];
  retries++;
  flushTimer = setTimeout(flushPending, delay);
};

function flushPending() {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (clearPending) {
    if (!adapter.clear()) {
      holdForRetry();
      return;
    }
    clearPending = false;
  }
  const changes = pending;
  pending = {};
  if (Object.keys(changes).length > 0 && !adapter.flushChanges(changes)) {
    pending = { ...changes, ...pending };
    holdForRetry();
    return;
  }
  retries = 0;
}

const queueChange = (key: string, value: string | null) => {
  pending[key] = value;
  if (flushTimer === null) {
    flushTimer = setTimeout(flushPending, FLUSH_DELAY_MS);
  }
};

if (hasWindow) {
  window.addEventListener("pagehide", flushPending);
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
    clearPending = true;
    flushPending();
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