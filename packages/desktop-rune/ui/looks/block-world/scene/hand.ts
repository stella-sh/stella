import type { Art } from "./iso";

type Held = { mat: number; art: Art | null };

let held: Held = { mat: 0, art: null };
const listeners = new Set<() => void>();

export const hand = {
  target: null as { x: number; y: number } | null,
  get: () => held,
  set(next: Held) {
    held = next;
    for (const listener of listeners) listener();
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
