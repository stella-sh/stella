/**
 * Which on-screen controls open a menu or popover, so one press on another trigger while a menu is
 * open closes it and opens that one (as a macOS menu bar does) instead of only closing the first.
 *
 * `anchors`: ids every mounted menu/popover/panel drops from (counted: two may share one).
 * `presses`: what pressing the control with that id does (latest handler, via a holder). Two
 * registrations of one id stack: the newest answers, and when it goes the one before it is back.
 */
export const menuAnchors = new Map<string, number>();
const menuTriggerPresses = new Map<string, Array<{ current: () => void }>>();

/** What pressing the trigger `id` does, if a menu registered it. */
export function menuTriggerPress(id: string): { current: () => void } | undefined {
  const stack = menuTriggerPresses.get(id);
  return stack?.[stack.length - 1];
}

export function addMenuAnchor(id: string): () => void {
  menuAnchors.set(id, (menuAnchors.get(id) ?? 0) + 1);
  return () => {
    const n = (menuAnchors.get(id) ?? 1) - 1;
    if (n <= 0) {
      menuAnchors.delete(id);
      lastTriggerRects.delete(id);
    } else menuAnchors.set(id, n);
  };
}

export function addMenuTriggerPress(id: string, holder: { current: () => void }): () => void {
  const stack = menuTriggerPresses.get(id) ?? [];
  stack.push(holder);
  menuTriggerPresses.set(id, stack);
  return () => {
    const at = stack.lastIndexOf(holder);
    if (at >= 0) stack.splice(at, 1);
    if (!stack.length && menuTriggerPresses.get(id) === stack) menuTriggerPresses.delete(id);
  };
}

/** The ids of other menu triggers on screen: an anchor of some menu, with a known press. */
export function switchableTriggers(self: readonly string[]): string[] {
  const out: string[] = [];
  for (const id of menuAnchors.keys()) if (!self.includes(id) && menuTriggerPresses.has(id)) out.push(id);
  return out;
}

/** Where each trigger was last seen (window points), so a menu that opens lays its targets at once
 *  and only corrects them when the fresh read comes back. */
export const lastTriggerRects = new Map<string, { x: number; y: number; w: number; h: number }>();
