import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

type Surface = { target: string; panel: boolean; shown: boolean };

const surfaces = new Map<number, Surface>();
const pointed = new Map<string, number>();
const listeners = new Set<() => void>();
let nextId = 0;

const changed = () => {
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

function frontOf(target: string): number | null {
  const claimed = pointed.get(target);
  if (claimed !== undefined) {
    const surface = surfaces.get(claimed);
    if (surface?.shown && surface.target === target) return claimed;
  }
  let best: number | null = null;
  for (const [id, surface] of surfaces) {
    if (surface.target !== target || !surface.shown) continue;
    const current = best === null ? null : surfaces.get(best)!;
    if (!current || (surface.panel && !current.panel) || (surface.panel === current.panel && id > best!)) best = id;
  }
  return best;
}

export function useViewFront(target: string, panel: boolean, shown: boolean): { front: boolean; point: () => void } {
  const [id] = useState(() => ++nextId);
  useEffect(() => {
    surfaces.set(id, { target, panel, shown });
    changed();
  }, [id, target, panel, shown]);
  useEffect(
    () => () => {
      surfaces.delete(id);
      for (const [target, owner] of pointed) if (owner === id) pointed.delete(target);
      changed();
    },
    [id],
  );
  const front = useSyncExternalStore(subscribe, () => frontOf(target) === id);
  const point = useCallback(() => {
    if (pointed.get(target) === id) return;
    pointed.set(target, id);
    changed();
  }, [id, target]);
  return { front, point };
}
