import { useSyncExternalStore } from "react";

/** The phone's window edges: the safe area (status bar, home indicator) and the keyboard's height, in points. */
export type PhoneInsets = { top: number; right: number; bottom: number; left: number; keyboard: number };

let insets: PhoneInsets = { top: 0, right: 0, bottom: 0, left: 0, keyboard: 0 };
let safe = insets;
let callInset = 0;
function publish() {
  safe = callInset === 0 ? insets : { ...insets, top: insets.top + callInset };
  for (const l of listeners) l();
}
export function setCallInset(height: number) {
  if (height === callInset) return;
  callInset = height;
  publish();
}
const listeners = new Set<() => void>();

type Appearance = { safeArea?: Partial<Omit<PhoneInsets, "keyboard">>; keyboard?: number };

/** The engine's `appearance` event (entry.ts) carries both. */
export function notePhoneAppearance(a: Appearance) {
  const s = a.safeArea ?? {};
  const next: PhoneInsets = {
    top: s.top ?? insets.top,
    right: s.right ?? insets.right,
    bottom: s.bottom ?? insets.bottom,
    left: s.left ?? insets.left,
    keyboard: Math.max(0, a.keyboard ?? insets.keyboard),
  };
  if ((Object.keys(next) as (keyof PhoneInsets)[]).every((k) => Math.abs(next[k] - insets[k]) < 0.5)) return;
  insets = next;
  publish();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
const read = () => safe;
const raw = () => insets;
export const useRawInsets = () => useSyncExternalStore(subscribe, raw, raw);

export const usePhoneInsets = () => useSyncExternalStore(subscribe, read, read);
/** The insets now and each change of them, outside React (ui/phone/keyboard-reveal.ts). */
export const readPhoneInsets = read;
export const subscribePhoneInsets = subscribe;

/** Room kept between a field scrolled into view and the keyboard's top edge (ui/phone/keyboard-reveal.ts). */
export const KEYBOARD_GAP = 16;

/**
 * The `keyboard` prop that ends a scroll viewport KEYBOARD_GAP above the keyboard, frame by frame as
 * it moves, so the focused field can be scrolled into view over it (keyboard-reveal.ts). Put it on
 * the viewport's container, never on the scrolling column: a scroll column's own padding is part of
 * what scrolls, so the viewport would still reach under the keyboard. `rest`: the container's bottom
 * padding with the keyboard down (clear of the tab bar or the home indicator); `up`: whether the
 * keyboard is up or on its way (`insets.keyboard > 0`).
 */
export function keyboardInset(rest: number, up: boolean): { pad: [number, number] } {
  // With that much room under it, the padding grows from `rest` once the keyboard passes it, all in
  // the engine; with less, the gap is added as the keyboard sets off and dropped as it goes.
  return rest >= KEYBOARD_GAP ? { pad: [rest - KEYBOARD_GAP, KEYBOARD_GAP] } : { pad: [rest, up ? KEYBOARD_GAP : 0] };
}
