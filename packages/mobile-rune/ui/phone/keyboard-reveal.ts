import { command } from "../../../desktop-rune/host/kernel/bridge-io";
import { scrollsVertically, watchFields } from "../../../desktop-rune/host/reconciler";
import { phoneScrollHiddenTop, setPhoneFocusedField } from "../../../desktop-rune/ui/shell/phone";
import { readPhoneInsets, subscribePhoneInsets } from "./insets";

/**
 * Keeps the text field the keyboard is for in view above it, on every screen, as UIKit's and
 * Android's own scroll views do: whatever page holds the field ends its scroll viewport above the
 * keyboard (`keyboard` props, `keyboardInset`), and this scrolls the field into that viewport.
 *
 * The viewport shrinks frame by frame as the keyboard rises, so the field's box is revealed on every
 * frame while the keyboard moves (the engine's reveal is "just far enough": a field that still shows
 * stays put, one the keyboard's edge reaches rides up on it), then on each edit (a multiline field's
 * new line) and when focus moves to another field with the keyboard up. Once it settles, `settle()`
 * eases the box MARGIN clear of every scroll viewport it sits in, inner to outer: the engine's reveal
 * stops flush with the edge (cutting off a focus ring drawn just outside the box) and moves only the
 * nearest scroller, so a field in a View's own fixed-height scroll would otherwise stay below.
 * Closing the keyboard needs nothing: the viewports grow back under the content as it goes.
 */

/** A focused field and what revealing it takes, found once per focus (`plan`). */
type Focus = {
  n: number;
  id: string | undefined;
  /**
   * null while it's being found; "fixed" for a field in no scroll (the chat composer, which rides
   * the keyboard itself); else the field's box (the field, or the largest element around it that is
   * still just its box: its border, padding, a label) and the vertical scrollers holding it, inner
   * to outer.
   */
  plan: null | "fixed" | { box: Ref; scrolls: Ref[] };
};
type Ref = { key: string; path: string };
type El = { key: string | null; path: string; rect: [number, number, number, number] };

let focus: Focus | null = null;
/** Revealing every frame until then (performance.now()). */
let until = 0;
let running = false;

/** How long the keyboard takes to come up or change height, with room to spare (iOS about 0.35 s, Android about 0.3 s). */
const KEYBOARD_MOVE_MS = 900;
/** Settling waits for the viewports to hold still this long between looks (the keyboard can outlast KEYBOARD_MOVE_MS). */
const STILL_MS = 80;
/** Looks before giving up on the viewports holding still. */
const STILL_TRIES = 12;
/** After focus moves between fields with the keyboard up, or an edit (a new line lays out a frame or two later). */
const SETTLE_MS = 200;
/** How much taller than the field an enclosing element can be and still count as its box. */
const FIELD_BOX_SLACK = 48;
/** Room kept inside each viewport around the settled box. */
const MARGIN = 6;
/** Fields that ride the keyboard themselves, outside any scroll: no element walk for them. */
const FIXED_FIELD = /^composer-input:/;

const keyboardUp = () => readPhoneInsets().keyboard > 0;
const target = (key: string) => {
  const node = /^n(\d+)$/.exec(key);
  return node ? { n: Number(node[1]) } : { target: key };
};

async function elements(key?: string): Promise<El[] | null> {
  try {
    return (await stella.engine.control.elements(undefined, key)) as El[];
  } catch {
    return null;
  }
}

async function plan(f: Focus) {
  const list = await elements();
  if (!list || focus !== f) return;
  // A field's Rune key is its id, else its node (rune_key).
  const field = list.find((e) => e.key === (f.id ?? `n${f.n}`));
  if (!field?.key) return;
  const byPath = new Map(list.map((e) => [e.path, e]));
  const segs = field.path.split("/");
  let box: El = field;
  let i = segs.length - 1;
  for (; i > 0; i--) {
    const up = byPath.get(segs.slice(0, i).join("/"));
    if (!up?.key || up.rect[3] > field.rect[3] + FIELD_BOX_SLACK || up.rect[2] < field.rect[2] || scrollsVertically(up.key)) break;
    box = up;
  }
  const scrolls: Ref[] = [];
  for (; i > 0; i--) {
    const path = segs.slice(0, i).join("/");
    const key = segs[i - 1]!;
    if (scrollsVertically(key)) scrolls.push({ key, path });
  }
  f.plan = scrolls.length ? { box: { key: box.key!, path: box.path }, scrolls } : "fixed";
  follow(SETTLE_MS);
}

/** Eases the box MARGIN clear of each scroll viewport holding it, inner to outer (`scrollKeyTo`). */
async function settle(tries = 0, last = "") {
  const f = focus;
  const p = f?.plan;
  if (!f || !p || p === "fixed" || !keyboardUp()) return;
  // Only the elements it needs: the box and each scroll (a key query returns that key's elements).
  const lists = await Promise.all([p.box, ...p.scrolls].map((r) => elements(r.key)));
  if (focus !== f || running) return;
  const byPath = new Map<string, El>();
  for (const list of lists) {
    if (!list) return;
    for (const e of list) byPath.set(e.path, e);
  }
  // Still moving (the keyboard's last frames, a layout catching up): look again shortly.
  const shape = p.scrolls.map((s) => byPath.get(s.path)?.rect.join(",")).join(";");
  if (shape !== last && tries < STILL_TRIES) {
    setTimeout(() => void settle(tries + 1, shape), STILL_MS);
    return;
  }
  const box = byPath.get(p.box.path);
  if (!box) return;
  // The part of the box still showing, as it would be after the moves made so far.
  let top = box.rect[1];
  let bottom = top + box.rect[3];
  let moved: string = p.box.key;
  let movedTop = top;
  for (const s of p.scrolls) {
    const viewport = byPath.get(s.path);
    if (!viewport) return;
    const vTop = viewport.rect[1];
    const vBottom = vTop + viewport.rect[3];
    // What of the viewport shows: the chat's scroll runs up under the status bar, which hides that strip.
    const seenTop = vTop + phoneScrollHiddenTop(s.key);
    const h = bottom - top;
    let shift = 0;
    if (h + 2 * MARGIN <= vBottom - seenTop) {
      if (bottom > vBottom - MARGIN) shift = vBottom - MARGIN - bottom;
      else if (top < seenTop + MARGIN) shift = seenTop + MARGIN - top;
    }
    // `moved` is what sits directly in this scroll's content: the box, then each inner scroll.
    if (Math.abs(shift) >= 0.5) command({ cmd: "scrollKeyTo", key: moved, at: movedTop + shift - vTop });
    top = Math.max(top + shift, seenTop);
    bottom = Math.min(bottom + shift, vBottom);
    if (bottom <= top) return;
    moved = s.key;
    movedTop = vTop;
  }
}

function step() {
  const f = focus;
  if (!f || f.plan === "fixed" || performance.now() > until) {
    running = false;
    void settle();
    return;
  }
  command({ cmd: "scrollIntoView", ...(f.plan ? target(f.plan.box.key) : { n: f.n }) });
  requestAnimationFrame(step);
}

function follow(ms: number) {
  if (!focus || focus.plan === "fixed" || !keyboardUp()) return;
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
        const f: Focus = { n: e.n, id: e.id, plan: e.id && FIXED_FIELD.test(e.id) ? "fixed" : null };
        focus = f;
        setPhoneFocusedField({ id: e.id, keyboard: keyboardUp() });
        if (!f.plan) {
          follow(SETTLE_MS);
          void plan(f);
        }
      } else if (focus?.n === e.n) {
        focus = null;
        setPhoneFocusedField(null);
      }
      return;
    }
    if (e.edited && e.n === focus?.n) follow(SETTLE_MS);
  });
  let keyboard = readPhoneInsets().keyboard;
  subscribePhoneInsets(() => {
    const next = readPhoneInsets().keyboard;
    if (next === keyboard) return;
    keyboard = next;
    if (focus) setPhoneFocusedField({ id: focus.id, keyboard: next > 0 });
    // Coming up, or changing height (the suggestions bar, another keyboard): follow its edge.
    if (next > 0) follow(KEYBOARD_MOVE_MS);
  });
}