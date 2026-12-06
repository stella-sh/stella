/** What keeps the engine's host VM from hibernating, when it must next run, and what it hands to the next generation. */
export type HibernateHold = {
  key: string;
  /** Why the host must stay up right now, or null. */
  blocker: () => string | null;
  /** Epoch ms at which a hibernated host must be running again (a due timer), or null. */
  wakeAt?: () => number | null;
  /** Called just before the VM goes: JSON-safe state the next generation reads back with `takeHibernateCarry(key)`. */
  carry?: () => unknown;
  /** Called when the VM stays after `carry` ran: what was handed over is this generation's again. */
  aborted?: () => void;
};

/** What a hold registered inside a reloadable generation ends with (the Kernel's host generation scope). */
export type HibernateHoldOwner = { onDispose(dispose: () => void): () => void };

type Registry = { holds: Set<HibernateHold>; carried: Record<string, unknown>; owner?: () => HibernateHoldOwner | null };

const REGISTRY = Symbol.for("stella.host.hibernate-holds");

const registry = (): Registry => {
  const scope = globalThis as unknown as Record<symbol, Registry | undefined>;
  return (scope[REGISTRY] ??= { holds: new Set(), carried: {} });
};

/** Names the owner of holds registered from now on (the Kernel: the calling host generation, or none for its own). */
export const setHibernateHoldOwner = (owner: () => HibernateHoldOwner | null): void => {
  registry().owner = owner;
};

/** Adds `hold` until the returned function runs or the generation that registered it ends. */
export const registerHibernateHold = (hold: HibernateHold): (() => void) => {
  const reg = registry();
  reg.holds.add(hold);
  let untrack: (() => void) | undefined;
  const drop = () => {
    registry().holds.delete(hold);
    untrack?.();
  };
  untrack = reg.owner?.()?.onDispose(drop);
  return drop;
};

export const hibernateBlockers = (): string[] =>
  [...registry().holds].flatMap((hold) => {
    const blocker = hold.blocker();
    return blocker ? [`${hold.key}:${blocker}`] : [];
  });

export const hibernateWakeAt = (): number | null => {
  let at: number | null = null;
  for (const hold of registry().holds) {
    const due = hold.wakeAt?.() ?? null;
    if (due !== null && (at === null || due < at)) at = due;
  }
  return at;
};

export const collectHibernateCarry = (): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const hold of registry().holds) {
    const value = hold.carry?.();
    if (value !== undefined) out[hold.key] = value;
  }
  return out;
};

/** A change under `watcher` wakes the host after it hibernated (engine hosts; a no-op elsewhere). */
export type WakeFilter = {
  /** Exact relative names that count; none: any. */
  names?: string[];
  suffixes?: string[];
  skipSuffixes?: string[];
  /** Directory names whose contents never count. */
  skipDirs?: string[];
};

/** Whether a change to `name` (relative to the watched root) passes `filter`: the same rule the engine wakes a dormant host by. */
export const wakeFilterAccepts = (filter: WakeFilter, name: string): boolean => {
  if (filter.names?.length && !filter.names.includes(name)) return false;
  if (filter.suffixes?.length && !filter.suffixes.some((s) => name.endsWith(s))) return false;
  if (filter.skipSuffixes?.some((s) => name.endsWith(s))) return false;
  const parts = name.split(/[\\/]/);
  return !filter.skipDirs?.some((dir) => parts.includes(dir));
};

export const wakeHostOnChange = <T extends object>(watcher: T, filter: WakeFilter = {}): T => {
  (watcher as { wakesHost?(filter: WakeFilter): unknown }).wakesHost?.(filter);
  return watcher;
};

export const hibernateAborted = (): void => {
  for (const hold of registry().holds) {
    try {
      hold.aborted?.();
    } catch (error) {
      console.error(`[hibernate] ${hold.key} could not take its carried state back:`, error);
    }
  }
};

export const restoreHibernateCarry = (carry: Record<string, unknown>): void => {
  registry().carried = { ...carry };
};

/** The state `key`'s hold carried into this generation, once. */
export const takeHibernateCarry = (key: string): unknown => {
  const value = registry().carried[key];
  delete registry().carried[key];
  return value;
};