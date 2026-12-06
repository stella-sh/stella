import { command } from "../../../desktop-rune/host/kernel/bridge-io";
import { watchFields } from "../../../desktop-rune/host/reconciler";
import { setPhoneFocusedField } from "../../../desktop-rune/ui/shell/phone";
import { readPhoneInsets, subscribePhoneInsets } from "./insets";

/**
 * Keeps the text field the keyboard is for in view above it, on every screen, as UIKit's and
 * Android's own scroll views do: whatever page holds the field ends its scroll viewport above the
 * keyboard (`keyboard` props, `keyboardInset`), and this scrolls the field into that viewport.
 *
 * The viewport shrinks frame by frame as the keyboard rises, so the field is revealed on every frame
 * while the keyboard moves (the engine's reveal is "just far enough": a field that still shows stays
 * put, one the keyboard's edge reaches rides up on it), then on each edit (a multiline field's new
 * line, typing after scrolling it away) and when focus moves to another field with the keyboard up.
 * Closing the keyboard needs nothing: the viewport grows back under the content as it goes.
 */

/** The native field with the keyboard: its node, or null. */
let focused: number | null = null;
/** Revealing every frame until then (performance.now()). */
let until = 0;
let running = false;

/** How long the keyboard takes to come up or change height, with room to spare (iOS about 0.35 s, Android about 0.3 s). */
const KEYBOARD_MOVE_MS = 650;
/** After focus moves between fields with the keyboard up, or an edit (a new line lays out a frame or two later). */
const SETTLE_MS = 200;

const keyboardUp = () => readPhoneInsets().keyboard > 0;

function step() {
  if (focused === null || performance.now() > until) {
    running = false;
    return;
  }
  command({ cmd: "scrollIntoView", n: focused });
  requestAnimationFrame(step);
}

function follow(ms: number) {
  if (focused === null || !keyboardUp()) return;
  until = Math.max(until, performance.now() + ms);
  if (running) return;
  running = true;
  step();
}

let installed = false;

export function installKeyboardReveal() {
  if (installed) return;
  installed = true;
  watchFields((e) => {
    if (e.focused !== undefined) {
      if (e.focused) {
        focused = e.n;
        setPhoneFocusedField({ id: e.id });
        follow(SETTLE_MS);
      } else if (focused === e.n) {
        focused = null;
        setPhoneFocusedField(null);
      }
      return;
    }
    if (e.edited && e.n === focused) follow(SETTLE_MS);
  });
  let keyboard = readPhoneInsets().keyboard;
  subscribePhoneInsets(() => {
    const next = readPhoneInsets().keyboard;
    if (next === keyboard) return;
    keyboard = next;
    // Coming up, or changing height (the suggestions bar, another keyboard): follow its edge.
    if (next > 0) follow(KEYBOARD_MOVE_MS);
  });
}
