/** What keeps the engine's host VM from hibernating, when it must next run, and what it hands to the next generation. */
export type HibernateHold = {
  key: string;
  /** Why the host must stay up right now, or null. */
  blocker: () => string | null;
  /** Epoch ms at which a hibernated host must be running again (a due timer), or null. */
  wakeAt?: () => number | null;
  /** Called just before the VM goes: JSON-safe state the next generation reads back with `takeHibernateCarry(key)`. */
  carry?: () => unknown;
};

type Registry = { holds: Set<HibernateHold>; carried: Record<string, unknown> };

const REGISTRY = Symbol.for("stella.host.hibernate-holds");

const registry = (): Registry => {
  const scope = globalThis as unknown as Record<symbol, Registry | undefined>;
  return (scope[REGISTRY] ??= { holds: new Set(), carried: {} });
};

export const registerHibernateHold = (hold: HibernateHold): (() => void) => {
  registry().holds.add(hold);
  return () => {
    registry().holds.delete(hold);
  };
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

export const restoreHibernateCarry = (carry: Record<string, unknown>): void => {
  registry().carried = { ...carry };
};

/** The state `key`'s hold carried into this generation, once. */
export const takeHibernateCarry = (key: string): unknown => {
  const value = registry().carried[key];
  delete registry().carried[key];
  return value;
};