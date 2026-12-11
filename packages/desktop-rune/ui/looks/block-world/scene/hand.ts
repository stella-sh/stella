import type { Art } from "./iso";

/** The block the user is carrying: broken out of the world, shown in the hotbar's last slot, placed with the next click. */
type Held = { mat: number; art: Art | null };

let held: Held = { mat: 0, art: null };
const listeners = new Set<() => void>();

export const hand = {
  /** Where the slot is on screen, reported by the hotbar, so an item can fly to it. */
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
