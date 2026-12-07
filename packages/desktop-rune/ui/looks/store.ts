import { useSyncExternalStore } from "react";
import { uiState } from "../platform/ui-state";
import { LOOKS, lookEntry } from "./registry";
import { changeLook } from "./transition";
import type { LookDefinition, LookId } from "./types";

const KEPT_KEY = "stella-look";
const TRY_ON_KEY = "stella-look-tryon";

export const KEPT_NOTICE_MS = 6000;

export type TryOn = {
  origin: LookId | null;
};

export type LookState = {
  worn: LookId | null;
  kept: LookId | null;
  tryOn: TryOn | null;
  keptAt: number | null;
  failed: LookId | null;
};

const known = (id: string | null): LookId | null => (lookEntry(id) ? id : null);

function readInitial(): LookState {
  const kept = known(uiState.getItem(KEPT_KEY));
  let tryOn: TryOn | null = null;
  let worn = kept;
  try {
    const raw = uiState.getItem(TRY_ON_KEY);
    if (raw) {
      const saved = JSON.parse(raw) as { origin?: string | null; worn?: string | null };
      tryOn = { origin: known(saved.origin ?? null) };
      worn = known(saved.worn ?? null);
    }
  } catch {
    tryOn = null;
  }
  return { worn, kept, tryOn, keptAt: null, failed: null };
}

let state: LookState = readInitial();
const listeners = new Set<() => void>();
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

function set(next: Partial<LookState>) {
  state = { ...state, ...next };
  if (state.kept) uiState.setItem(KEPT_KEY, state.kept);
  else uiState.removeItem(KEPT_KEY);
  if (state.tryOn) uiState.setItem(TRY_ON_KEY, JSON.stringify({ origin: state.tryOn.origin, worn: state.worn }));
  else uiState.removeItem(TRY_ON_KEY);
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const lookState = () => state;
export const useLookState = (): LookState => useSyncExternalStore(subscribe, lookState, lookState);
export const subscribeLooks = subscribe;

uiState.onExternalChange((key) => {
  if (key !== KEPT_KEY && key !== TRY_ON_KEY) return;
  const next = readInitial();
  if (next.worn === state.worn && next.kept === state.kept && Boolean(next.tryOn) === Boolean(state.tryOn)) return;
  state = { ...state, ...next, keptAt: state.keptAt };
  for (const listener of listeners) listener();
});

type Settled<T> = PromiseLike<T> & { status?: "pending" | "fulfilled" | "rejected"; value?: T; reason?: unknown };

const definitions = new Map<LookId, LookDefinition>();
const loads = new Map<LookId, PromiseLike<LookDefinition | null>>();

const announce = () => {
  state = { ...state };
  for (const listener of listeners) listener();
};

export function loadLook(id: LookId | null): PromiseLike<LookDefinition | null> {
  const entry = lookEntry(id);
  if (!entry) return Promise.resolve(null);
  const known = definitions.get(entry.id);
  if (known) return Promise.resolve(known);
  let load = loads.get(entry.id);
  if (!load) {
    let module: Settled<{ default: LookDefinition }>;
    try {
      module = entry.load() as Settled<{ default: LookDefinition }>;
    } catch (error) {
      module = Promise.reject(error);
    }
    if (module.status === "fulfilled" && module.value?.default) {
      definitions.set(entry.id, module.value.default);
      return Promise.resolve(module.value.default);
    }
    load = Promise.resolve(module).then(
      (loaded) => {
        loads.delete(entry.id);
        if (!loaded?.default) return null;
        definitions.set(entry.id, loaded.default);
        announce();
        return loaded.default;
      },
      (error) => {
        loads.delete(entry.id);
        console.error(`[looks] ${entry.id} failed to load:`, error);
        if (state.worn === entry.id) failLook(entry.id);
        return null;
      },
    );
    loads.set(entry.id, load);
  }
  return load;
}

export function lookDefinition(id: LookId | null): LookDefinition | null | undefined {
  if (!lookEntry(id)) return null;
  const known = definitions.get(id!);
  if (known) return known;
  void loadLook(id);
  return definitions.get(id!);
}

export function tryOnRing(origin: LookId | null): (LookId | null)[] {
  const ids: (LookId | null)[] = LOOKS.map((look) => look.id);
  return origin ? [...ids, null] : ids;
}

let stepping: Promise<void> = Promise.resolve();
function queue(run: () => Promise<void>): Promise<void> {
  stepping = stepping.then(run, run);
  return stepping;
}

async function put(id: LookId | null, next: Partial<LookState>) {
  if (id && !(await loadLook(id))) return;
  await changeLook(() => set({ ...next, worn: id, failed: null }));
}

export function preloadFirstLook() {
  if (state.tryOn) return;
  const ring = tryOnRing(state.kept);
  void loadLook(ring[(ring.indexOf(state.worn) + 1) % ring.length] ?? null);
}

export function preloadLooks() {
  for (const look of LOOKS) void loadLook(look.id);
}

export function startTryOn(first?: LookId): Promise<void> {
  return queue(async () => {
    if (state.tryOn || LOOKS.length === 0) return;
    const origin = state.kept;
    const ring = tryOnRing(origin);
    const at = ring.indexOf(state.worn);
    const id = first && lookEntry(first) ? first : ring[(at + 1) % ring.length]!;
    clearTimeout(noticeTimer);
    await put(id, { tryOn: { origin }, keptAt: null });
  });
}

export function wearTryOn(id: LookId | null): Promise<void> {
  if (!state.tryOn) return stepping;
  return queue(async () => {
    const wanted = lookEntry(id) ? id : null;
    if (state.tryOn && wanted !== state.worn) await put(wanted, {});
  });
}

export function keepLook(): Promise<void> {
  return queue(async () => {
    if (!state.tryOn) return;
    set({ kept: state.worn, tryOn: null, keptAt: Date.now() });
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => set({ keptAt: null }), KEPT_NOTICE_MS);
  });
}

export function undoTryOn(): Promise<void> {
  return queue(async () => {
    const tryOn = state.tryOn;
    if (!tryOn) return;
    if (state.worn === tryOn.origin) set({ tryOn: null });
    else await put(tryOn.origin, { tryOn: null });
  });
}

export function setKeptLook(id: LookId | null): Promise<void> {
  return queue(async () => {
    if (state.worn === id && state.kept === id && !state.tryOn) return;
    await put(id, { kept: id, tryOn: null, keptAt: null });
  });
}

export function failLook(id: LookId) {
  if (state.worn !== id) return;
  clearTimeout(noticeTimer);
  const kept = state.kept === id ? null : state.kept;
  set({ worn: kept, kept, tryOn: null, keptAt: null, failed: id });
}

export const dismissKeptNotice = () => {
  clearTimeout(noticeTimer);
  if (state.keptAt !== null) set({ keptAt: null });
};
