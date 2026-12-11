import { useSyncExternalStore } from "react";
import { uiState } from "../platform/ui-state";
import { LOOKS, lookEntry } from "./registry";
import { changeLook } from "./transition";
import type { LookDefinition, LookId } from "./types";

/**
 * Which look Stella wears. The kept look is a preference like the theme (`stella-look` in uiState):
 * it holds across restarts and app updates, because looks ship with the app and the choice is only
 * their id. A try-on is a session over it: picking from the pill's menu changes what is worn, Keep
 * makes it the kept look, Default goes back to Stella's own look, Escape to what was kept when the
 * try-on began. A try-on survives a restart or a hot
 * swap too (`stella-look-tryon`), so the pill is still there to decide with.
 */
const KEPT_KEY = "stella-look";
const TRY_ON_KEY = "stella-look-tryon";

/** How long the line after Keep stays. */
export const KEPT_NOTICE_MS = 6000;

export type TryOn = {
  /** What was kept when the try-on began; Escape returns to it. */
  origin: LookId | null;
};

export type LookState = {
  /** The look drawn now; null is Stella's own. */
  worn: LookId | null;
  kept: LookId | null;
  tryOn: TryOn | null;
  /** When the last Keep happened, while its line shows. */
  keptAt: number | null;
  /** A look that failed while drawing and was taken off, until the next change. */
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

// Another window (or a restart's restored snapshot) changing the kept look reaches this one.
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

/** Starts loading a look's module; resolves to its definition, or null when it can't load. */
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
    // The host hands back a settled thenable for a module it already has: no wait, no extra frame.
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

/** A look's definition when its module is in; undefined while it loads (which this starts); null for none or an unknown look. */
export function lookDefinition(id: LookId | null): LookDefinition | null | undefined {
  if (!lookEntry(id)) return null;
  const known = definitions.get(id!);
  if (known) return known;
  void loadLook(id);
  return definitions.get(id!);
}

/** The looks a try-on offers: every look, and Stella's own when a look is already kept. */
export function tryOnRing(origin: LookId | null): (LookId | null)[] {
  const ids: (LookId | null)[] = LOOKS.map((look) => look.id);
  return origin ? [...ids, null] : ids;
}

let stepping: Promise<void> = Promise.resolve();
/** Changes of look run one at a time, in order, so two transitions never interleave. */
function queue(run: () => Promise<void>): Promise<void> {
  stepping = stepping.then(run, run);
  return stepping;
}

async function put(id: LookId | null, next: Partial<LookState>) {
  if (id && !(await loadLook(id))) return;
  await changeLook(() => set({ ...next, worn: id, failed: null }));
}

/** Loads the look a try-on would open with, as the pointer nears the chip that starts one. */
export function preloadFirstLook() {
  if (state.tryOn) return;
  const ring = tryOnRing(state.kept);
  void loadLook(ring[(ring.indexOf(state.worn) + 1) % ring.length] ?? null);
}

/** Begins a try-on at `first` (or the first look after what is worn). */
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

/** Wears `id` (null for Stella's own) for the try-on under way, picked from the pill's menu. */
export function wearTryOn(id: LookId | null): Promise<void> {
  if (!state.tryOn) return stepping;
  return queue(async () => {
    const wanted = lookEntry(id) ? id : null;
    if (state.tryOn && wanted !== state.worn) await put(wanted, {});
  });
}

/** Keeps what is worn and ends the try-on. */
export function keepLook(): Promise<void> {
  return queue(async () => {
    if (!state.tryOn) return;
    set({ kept: state.worn, tryOn: null, keptAt: Date.now() });
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => set({ keptAt: null }), KEPT_NOTICE_MS);
  });
}

/** Goes back to what was kept before the try-on and ends it. */
export function undoTryOn(): Promise<void> {
  return queue(async () => {
    const tryOn = state.tryOn;
    if (!tryOn) return;
    if (state.worn === tryOn.origin) set({ tryOn: null });
    else await put(tryOn.origin, { tryOn: null });
  });
}

/** Wears and keeps a look outright (Settings), or Stella's own with null. */
export function setKeptLook(id: LookId | null): Promise<void> {
  return queue(async () => {
    if (state.worn === id && state.kept === id && !state.tryOn) return;
    await put(id, { kept: id, tryOn: null, keptAt: null });
  });
}

/** Takes off a look that failed while drawing, so Stella comes back as itself. */
export function failLook(id: LookId) {
  if (state.worn !== id) return;
  clearTimeout(noticeTimer);
  // A look that breaks while it is tried on over a kept one goes back to the kept one; the kept one itself goes back to Stella's own.
  const kept = state.kept === id ? null : state.kept;
  set({ worn: kept, kept, tryOn: null, keptAt: null, failed: id });
}

export const dismissKeptNotice = () => {
  clearTimeout(noticeTimer);
  if (state.keptAt !== null) set({ keptAt: null });
};
