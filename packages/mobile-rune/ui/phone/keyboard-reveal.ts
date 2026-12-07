import { command } from "../../../desktop-rune/host/kernel/bridge-io";
import { fieldScrollChain, watchFields } from "../../../desktop-rune/host/reconciler";
import { phoneScrollHiddenTop, setPhoneFocusedField } from "../../../desktop-rune/ui/shell/phone";
import { KEYBOARD_GAP, readPhoneInsets, subscribePhoneInsets } from "./insets";

/**
 * Keeps the text field the keyboard is for in view above it, on every screen, as UIKit's and
 * Android's own scroll views do: whatever page holds the field ends its scroll viewport above the
 * keyboard (`keyboard` props, `keyboardInset`, which the engine moves frame by frame with it), and
 * this scrolls the field into that viewport.
 *
 * When a field takes focus, or the keyboard comes up or changes height (never as it goes: the
 * viewports grow back under the content by themselves), it looks up the field and the scrollers
 * around it, by key only (the host knows the chain from its own tree, `fieldScrollChain`); the
 * first look also finds the field's box (its border, padding, a label), which every reveal brings in.
 * A field the keyboard won't cover gets no scroll at all. One it will rides the keyboard's edge up
 * while the keyboard rises (a `scrollIntoView` a frame, for the rise only: a field a screen's bar
 * riding the keyboard covers even for a frame is hidden and loses the keyboard). Once the viewports
 * hold still (looked at by key again, with no scroll when the field shows), one `scrollKeyTo` per
 * scroller that still needs it eases the box MARGIN clear of each, inner to outer: the engine's
 * reveal stops flush with the edge (cutting off a focus ring drawn just outside the box) and moves
 * only the nearest scroller, so a field in a View's own fixed-height scroll would otherwise stay below.
 *
 * Typing costs nothing here: a one-line field never moves as it's typed in. A multiline field that
 * grows with its text is looked at once typing pauses (EDIT_QUIET_MS), and scrolled only if its new
 * line went under the keyboard. Every look carries the focus generation it was asked for under: a
 * reply that comes back after the field lost focus, another took it or the keyboard went is dropped.
 */

type El = { key: string | null; path: string; rect: [number, number, number, number]; focused?: boolean };

/**
 * The focused field, and the generation every look made for it carries. `key`: its Rune key when it
 * sits in a scroll (else there's nothing to reveal). `seen`: where it was when it took focus (focus
 * comes before the keyboard). `clear`: that look found it stays clear of the keyboard. `rideUntil`:
 * it follows the keyboard's edge until then (`ride`).
 */
type Focus = { n: number; id: string | undefined; gen: number; fixed: boolean; key?: string; seen?: Promise<Look | null>; clear?: boolean; rideUntil: number; riding: boolean };

let focus: Focus | null = null;
/** Bumped by anything that makes a pending look stale: blur, another field, the keyboard going. */
let generation = 0;
let editTimer: ReturnType<typeof setTimeout> | null = null;

/** Settling waits for the viewports to hold still this long between looks (the keyboard takes about 0.35 s on iOS, 0.3 s on Android). */
const STILL_MS = 80;
/** Looks before giving up on the viewports holding still. */
const STILL_TRIES = 12;
/** After the last edit in a growing field, before looking whether its new line went under the keyboard. */
const EDIT_QUIET_MS = 180;
/** How much taller than the field an element around it can be and still count as its box. */
const FIELD_BOX_SLACK = 48;
/** Room kept inside each viewport around the settled field. */
const MARGIN = 6;
/**
 * How far above the keyboard's top a field still counts as covered when the keyboard sets off: a
 * screen's own bars ride the keyboard up (the viewer's chrome), and a field left under them as the
 * viewport shrinks loses the keyboard. The reveal is "just far enough", so a field clear of it stays put.
 */
const COVER_BAND = 72;
/** The keyboard's rise (iOS about 0.35 s, Android about 0.3 s): the first settled look waits it out. */
const KEYBOARD_RISE_MS = 320;
/** How long a field that took focus follows before the keyboard says it's coming (a hardware keyboard never does). */
const FOCUS_RIDE_MS = 250;
/** A covered field rides the keyboard a little past its rise, for the frame or two the rise outlasts it. */
const RISE_SLACK_MS = 150;
/** Fields that ride the keyboard themselves, outside any scroll: no look for them. */
const FIXED_FIELD = /^composer-input:/;

const keyboardHeight = () => readPhoneInsets().keyboard;
const target = (key: string) => {
  const node = /^n(\d+)$/.exec(key);
  return node ? { n: Number(node[1]) } : { target: key };
};
const live = (f: Focus) => focus === f && f.gen === generation;
/** What a reveal brings into view: the field's box once found, else the field. */
const boxKey = (f: Focus) => (box?.n === f.n ? box.key : f.key!);

async function elements(key: string): Promise<El[] | null> {
  try {
    return (await stella.engine.control.elements(undefined, key)) as El[];
  } catch {
    return null;
  }
}

/** The field and its scrollers (inner to outer), as laid out now; null when stale or gone. */
type Look = { field: El; scrolls: { key: string; el: El }[] };

/** Looks that have come back, by their promise: the keyboard's handler reads one without awaiting it. */
const settledLooks = new WeakMap<Promise<Look | null>, Look | null>();

/**
 * Where the field and its scrollers are, dropped if the focus moved on meanwhile. `hint`: the look a
 * field takes as it gets focus, for the keyboard that follows; that keyboard coming doesn't make it
 * stale (it is from before the keyboard moved anything), only the field losing focus does.
 */
function look(f: Focus, hint = false): Promise<Look | null> {
  const p = lookNow(f, hint ? () => focus?.n === f.n : () => live(f));
  void p.then((l) => settledLooks.set(p, l));
  return p;
}

/** The focused field's box once a look has found it (`lookNow`): its Rune key, for every later look and reveal. */
let box: { n: number; key: string } | null = null;

/** The nearest of `list` holding `path` (the longest such path). */
const around = (list: El[] | null | undefined, path: string) =>
  list?.filter((e) => path.startsWith(`${e.path}/`)).sort((a, b) => b.path.length - a.path.length)[0];

async function lookNow(f: Focus, current: () => boolean): Promise<Look | null> {
  const chain = fieldScrollChain(f.n);
  if (!chain || chain.scrolls.length === 0) return null;
  // The first look finds the field's box among what's around it; later ones ask for the box alone.
  const known = box?.n === f.n ? box.key : null;
  const ups = known ? [] : chain.around;
  const lists = await Promise.all([known ?? chain.key, ...ups, ...chain.scrolls].map(elements));
  if (!current()) return null;
  const first = lists[0];
  if (!first?.length) return null;
  // A key can name more than one element (an id used twice): the focused one, else the first.
  let field = { ...(first.find((e) => e.focused) ?? first[0]!), key: known ?? chain.key };
  if (!known) {
    // The box: the largest element around the field that is still just it (its border, padding, a label).
    const inner = field;
    for (let i = 0; i < ups.length; i++) {
      const up = around(lists[i + 1], field.path);
      if (!up || up.rect[3] > inner.rect[3] + FIELD_BOX_SLACK || up.rect[2] < inner.rect[2]) break;
      field = { ...up, key: ups[i]! };
    }
    if (current()) box = { n: f.n, key: field.key };
  }
  const scrolls: Look["scrolls"] = [];
  let inside = field.path;
  for (let i = 0; i < chain.scrolls.length; i++) {
    const el = around(lists[i + 1 + ups.length], inside);
    if (!el) return null;
    scrolls.push({ key: chain.scrolls[i]!, el });
    inside = el.path;
  }
  return { field, scrolls };
}

/**
 * The scroll each viewport needs to show the field MARGIN clear of its edges, inner to outer, as
 * `scrollKeyTo` commands. With `keyboardTop`, every viewport's bottom is taken to end that far above
 * the keyboard's final top too, as the engine will have it once the keyboard stops (a look made
 * while it is still rising sees the viewports at their old height).
 */
function moves(l: Look, keyboardTop: number | null): { key: string; at: number }[] {
  const out: { key: string; at: number }[] = [];
  let top = l.field.rect[1];
  let bottom = top + l.field.rect[3];
  let moved = l.field.key!;
  let movedTop = top;
  for (const s of l.scrolls) {
    const vTop = s.el.rect[1];
    const vBottom = keyboardTop === null ? vTop + s.el.rect[3] : Math.min(vTop + s.el.rect[3], keyboardTop);
    // What of the viewport shows: the chat's scroll runs up under the status bar, which hides that strip.
    const seenTop = vTop + phoneScrollHiddenTop(s.key);
    const h = bottom - top;
    let shift = 0;
    if (h + 2 * MARGIN <= vBottom - seenTop) {
      if (bottom > vBottom - MARGIN) shift = vBottom - MARGIN - bottom;
      else if (top < seenTop + MARGIN) shift = seenTop + MARGIN - top;
    }
    // `moved` is what sits directly in this scroll's content: the field, then each inner scroll.
    if (Math.abs(shift) >= 0.5) out.push({ key: moved, at: movedTop + shift - vTop });
    top = Math.max(top + shift, seenTop);
    bottom = Math.min(bottom + shift, vBottom);
    if (bottom <= top) break;
    moved = s.key;
    movedTop = vTop;
  }
  return out;
}

/** Where the field and its viewports are: two looks alike mean the keyboard and any glide have stopped. */
const shape = (l: Look) => [l.field, ...l.scrolls.map((s) => s.el)].map((e) => e.rect.join(",")).join(";");

/** The keyboard's height the last time it was up: what a field taking focus expects it to be. */
let lastKeyboard = 0;
/** When the keyboard last changed height: it's still rising (or falling) for KEYBOARD_RISE_MS after. */
let keyboardAt = 0;
/** Before the keyboard has ever come up, it's taken to fill this much of the window (a phone keyboard with its suggestions bar). */
const KEYBOARD_GUESS = 0.42;

/**
 * How high a field must sit to stay clear once the keyboard stops (window points); null when it
 * isn't known. With `expected`, the keyboard isn't up yet and is taken to come up as it last did.
 */
function keyboardTop(expected = false): number | null {
  const h = (globalThis as { innerHeight?: number }).innerHeight;
  const kb = expected ? lastKeyboard || (h ?? 0) * KEYBOARD_GUESS : keyboardHeight();
  if (kb <= 0 || !h) return null;
  return h - kb - KEYBOARD_GAP - COVER_BAND;
}

/**
 * Keeps revealing the field on each frame until `rideUntil` (moved on by `ms`), unless a look found
 * it clear of the keyboard: the engine's reveal is "just far enough", so the field rides the keyboard's
 * edge up as the viewport shrinks, from the frame it took focus, before the keyboard's first frame.
 * A field the rise covers even for a frame (a screen's bar riding the keyboard over it) is hidden and
 * loses the keyboard (native.rs check_covers); one reveal ahead of the rise doesn't follow the viewport.
 */
function ride(f: Focus, ms: number) {
  f.rideUntil = Math.max(f.rideUntil, performance.now() + ms);
  if (f.riding || !f.key) return;
  f.riding = true;
  const step = () => {
    if (!live(f) || f.clear || performance.now() > f.rideUntil) {
      f.riding = false;
      return;
    }
    command({ cmd: "scrollIntoView", ...target(boxKey(f)) });
    requestAnimationFrame(step);
  };
  step();
}

/**
 * The keyboard is up (or on its way, until `riseEnd`): from where the field was, a field it will
 * cover rides the rest of its rise (or, the keyboard already still, is revealed once), then settles.
 */
async function judge(f: Focus, seen: Promise<Look | null>, riseEnd: number) {
  const l = await seen;
  if (!l || !live(f) || keyboardHeight() <= 0) return;
  const riseLeft = riseEnd - performance.now();
  f.clear = moves(l, keyboardTop()).length === 0;
  if (!f.clear) {
    if (riseLeft > 0) ride(f, riseLeft + RISE_SLACK_MS);
    else command({ cmd: "scrollIntoView", ...target(boxKey(f)) });
  }
  // One settled look either way (by key; no scroll when the field shows): what's around the field
  // can still move it (a viewer's chrome rising with the keyboard, a frame taking the keyboard's room).
  await settle(f, shape(l), 0, Math.max(riseLeft, STILL_MS));
}

/** Waits for the viewports to hold still (the keyboard's last frames, a layout catching up), then eases the field MARGIN clear of each. */
async function settle(f: Focus, last: string, tries = 0, wait = STILL_MS): Promise<void> {
  await new Promise((r) => setTimeout(r, wait));
  if (!live(f) || keyboardHeight() <= 0) return;
  const l = await look(f);
  if (!l || !live(f)) return;
  const now = shape(l);
  if (now !== last && tries < STILL_TRIES) return settle(f, now, tries + 1);
  // Settled: a ride still going would pull the box back flush with the edge.
  f.rideUntil = 0;
  for (const m of moves(l, null)) command({ cmd: "scrollKeyTo", key: m.key, at: m.at });
}

/** A growing field's text paused: scroll only if its new line went under the keyboard. */
async function afterEdit(f: Focus) {
  if (!live(f) || keyboardHeight() <= 0) return;
  const l = await look(f);
  if (!l || !live(f)) return;
  for (const m of moves(l, null)) command({ cmd: "scrollKeyTo", key: m.key, at: m.at });
}

function stale() {
  generation++;
  if (editTimer) {
    clearTimeout(editTimer);
    editTimer = null;
  }
}

let installed = false;

export function installKeyboardReveal() {
  if (installed) return;
  installed = true;
  watchFields((e) => {
    if (e.focused !== undefined) {
      if (e.focused) {
        stale();
        const fixed = Boolean(e.id && FIXED_FIELD.test(e.id));
        const chain = fixed ? null : fieldScrollChain(e.n);
        const f: Focus = { n: e.n, id: e.id, gen: generation, fixed, ...(chain?.scrolls.length ? { key: chain.key } : {}), rideUntil: 0, riding: false };
        focus = f;
        setPhoneFocusedField({ id: e.id, keyboard: keyboardHeight() > 0 });
        if (!f.key) return;
        // Keyboard already up: one look, and a reveal only if it covers the field. iOS raises the
        // keyboard before the field's focus gets here, so it can still be rising.
        if (keyboardHeight() > 0) return void judge(f, look(f), keyboardAt + KEYBOARD_RISE_MS);
        // Its rise is coming: a field it will cover follows from now, ahead of the keyboard's first
        // frame reaching here (its bars and viewports move with it natively).
        f.seen = look(f, true);
        void f.seen.then((l) => {
          if (!l || !live(f)) return;
          f.clear = moves(l, keyboardTop(true)).length === 0;
          if (!f.clear) ride(f, FOCUS_RIDE_MS);
        });
      } else if (focus?.n === e.n) {
        stale();
        focus = null;
        box = null;
        setPhoneFocusedField(null);
      }
      return;
    }
    // A one-line field doesn't move as it's typed in; a growing one is looked at once typing pauses.
    const f = focus;
    if (!e.edited || !f?.key || e.n !== f.n || keyboardHeight() <= 0) return;
    if (!fieldScrollChain(f.n)?.grows) return;
    if (editTimer) clearTimeout(editTimer);
    editTimer = setTimeout(() => {
      editTimer = null;
      void afterEdit(f);
    }, EDIT_QUIET_MS);
  });
  let keyboard = keyboardHeight();
  subscribePhoneInsets(() => {
    const next = keyboardHeight();
    if (next === keyboard) return;
    keyboard = next;
    keyboardAt = performance.now();
    const was = focus;
    if (was) setPhoneFocusedField({ id: was.id, keyboard: next > 0 });
    // The keyboard going makes every pending look stale; coming up, or changing height (the
    // suggestions bar, another keyboard), reveals the field once more.
    stale();
    if (!was) return;
    const f: Focus = { n: was.n, id: was.id, gen: generation, fixed: was.fixed, ...(was.key ? { key: was.key } : {}), rideUntil: 0, riding: false };
    focus = f;
    if (next <= 0 || !f.key) return;
    lastKeyboard = next;
    // Taken over in this same task, so a covered field keeps following from the keyboard's first frame.
    const seen = was.seen ?? look(f);
    const known = settledLooks.get(seen);
    if (known) f.clear = moves(known, keyboardTop()).length === 0;
    if (!f.clear) ride(f, KEYBOARD_RISE_MS + RISE_SLACK_MS);
    void judge(f, seen, keyboardAt + KEYBOARD_RISE_MS);
  });
}
