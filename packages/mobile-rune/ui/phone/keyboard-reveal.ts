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
 * Once it settles, the field's box is eased MARGIN points clear of the viewport's edge (settle()): the
 * engine's reveal stops flush with it, which cuts off a focus ring drawn just outside the box.
 * Closing the keyboard needs nothing: the viewport grows back under the content as it goes.
 */

/** The native field with the keyboard: its node, or null. */
let focused: number | null = null;
/**
 * What is revealed for it: the field's own box (its border, its label) when it sits in one, else the
 * field. The bare text input is a few points inside its box, so revealing only it leaves the box's
 * bottom edge cut off at the viewport's end.
 */
let reveal: { n: number } | { target: string } | null = null;
/** That box's Rune key and key path (control.elements), for settle(). */
let box: { key: string; path: string } | null = null;

/** Room kept inside the viewport around the settled field's box. */
const MARGIN = 6;

/** How much taller than the field an enclosing element can be and still count as its box (a border, padding, a label above). */
const FIELD_BOX_SLACK = 48;

type El = { key: string | null; path: string; rect: [number, number, number, number] };

async function elements(): Promise<El[] | null> {
  try {
    return (await stella.engine.control.elements()) as El[];
  } catch {
    return null;
  }
}

/** The largest element enclosing the focused field that is still just its box (FIELD_BOX_SLACK). */
async function findFieldBox(n: number, id: string | undefined) {
  const list = await elements();
  if (!list || focused !== n) return;
  // A field's key is its id, else its node (rune_key); a native field's focus isn't in the list.
  const key = id ?? `n${n}`;
  const field = list.find((e) => e.key === key);
  if (!field) return;
  const byPath = new Map(list.map((e) => [e.path, e]));
  const segs = field.path.split("/");
  let found: El = field;
  for (let i = segs.length - 1; i > 0; i--) {
    const up = byPath.get(segs.slice(0, i).join("/"));
    if (!up || up.rect[3] > field.rect[3] + FIELD_BOX_SLACK || up.rect[2] < field.rect[2]) break;
    found = up;
  }
  if (!found.key) return;
  box = { key: found.key, path: found.path };
  if (found !== field) {
    const num = /^n(\d+)$/.exec(found.key);
    reveal = num ? { n: Number(num[1]) } : { target: found.key };
  }
  follow(SETTLE_MS);
}

/**
 * Eases the settled box MARGIN clear of its scroll viewport's edges. The viewport is the nearest
 * ancestor its own children overflow (what it scrolls reaches past it); a field outside any scroll
 * (the composer) is left alone.
 */
async function settle() {
  const n = focused;
  const want = box;
  if (n === null || !want || !keyboardUp()) return;
  const list = await elements();
  if (!list || focused !== n || box !== want || running) return;
  const byPath = new Map(list.map((e) => [e.path, e]));
  const el = byPath.get(want.path);
  if (!el) return;
  // Each ancestor's direct children's vertical extent: a scroll viewport is overflowed by what it holds.
  const reach = new Map<string, [number, number]>();
  for (const e of list) {
    const cut = e.path.lastIndexOf("/");
    if (cut < 0) continue;
    const parent = e.path.slice(0, cut);
    const r = reach.get(parent);
    const lo = e.rect[1];
    const hi = e.rect[1] + e.rect[3];
    reach.set(parent, r ? [Math.min(r[0], lo), Math.max(r[1], hi)] : [lo, hi]);
  }
  const segs = want.path.split("/");
  let viewport: El | null = null;
  for (let i = segs.length - 1; i > 0 && !viewport; i--) {
    const up = byPath.get(segs.slice(0, i).join("/"));
    if (!up) return;
    const r = reach.get(up.path);
    if (r && (r[0] < up.rect[1] - 0.5 || r[1] > up.rect[1] + up.rect[3] + 0.5)) viewport = up;
  }
  if (!viewport) return;
  const [, top, , h] = el.rect;
  const [, vTop, , vH] = viewport.rect;
  if (h + 2 * MARGIN > vH) return;
  const at = top + h > vTop + vH - MARGIN ? vH - h - MARGIN : top < vTop + MARGIN ? MARGIN : null;
  if (at !== null) command({ cmd: "scrollKeyTo", key: want.key, at });
}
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
    void settle();
    return;
  }
  command({ cmd: "scrollIntoView", ...(reveal ?? { n: focused }) });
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
        reveal = null;
        box = null;
        setPhoneFocusedField({ id: e.id });
        follow(SETTLE_MS);
        void findFieldBox(e.n, e.id);
      } else if (focused === e.n) {
        focused = null;
        reveal = null;
        box = null;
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
