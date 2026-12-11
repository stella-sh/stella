import { engine } from "../../kit/engine";
import { uiState } from "../../platform/ui-state";
import { THEME_SPRING } from "../../theme/ThemeProvider";
import { placeOf, type Place } from "./astro";
import { onPlan } from "./plan";
import { DARK_BELOW, skyAt, type Sky } from "./sky";

/**
 * The look's one clock. The scene paints from `now()` as often as it likes; the interface's
 * colours follow `tintSky()`, which moves only when the sky has changed by a step the eye can
 * see, since each step re-derives every token in the app.
 */

/** A moment to show in place of now, as a local date and time (`2026-06-21T05:10`): the clock runs on from it. For demos and screenshots. */
const CLOCK_KEY = "stella-look-horizon-clock";

const shiftOf = (value: string | null) => {
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at - Date.now() : 0;
};

let shift = shiftOf(uiState.getItem(CLOCK_KEY));
let scrub = 0;
let wantsDark = (uiState.getItem("stella-color-mode") ?? "dark") === "dark";
let where: Place | null = null;
let tint: Sky | null = null;
let tintKey = "";
let revision = 0;

const tintListeners = new Set<() => void>();
const clockListeners = new Set<() => void>();

export const place = (): Place => (where ??= placeOf(Intl.DateTimeFormat().resolvedOptions().timeZone));
export const now = () => Date.now() + shift + scrub;
export const skyNow = () => skyAt(now(), place(), wantsDark);

/** How long everything takes over twilight's change of mode. */
export const DUSK_MS = 2600;
let duskUntil = 0;
let quick: ReturnType<typeof setTimeout> | undefined;
let still = false;

/**
 * Through twilight's change of mode the sky and the interface cross over together, slowly: the
 * engine springs each commit's colours over the time last set, read as it draws the frame. The app
 * sets its own quick time whenever a window's tokens change, so this sets the slow one as the
 * change begins and again behind each such change, until the change is over.
 */
export function easeWithDusk() {
  const left = duskUntil - performance.now();
  if (left <= 0) return;
  const slow = () => engine.colorMotion(Math.max(left, 400) / 1000);
  slow();
  queueMicrotask(slow);
  setTimeout(slow, 0);
  clearTimeout(quick);
  quick = setTimeout(() => engine.colorMotion(THEME_SPRING), left + 200);
}

/** When the change of mode under way at twilight is over (in the past: none is). */
export const duskEnds = () => duskUntil;

/** Reduced motion: the change of mode is not drawn out. */
export function holdStill(value: boolean) {
  still = value;
}
export const scrubbed = () => scrub;

/** The sun's altitude rounded to the step at which the palette visibly moves: half a degree through twilight, wider in full day and deep night. */
function step(alt: number, coarse: boolean) {
  if (alt <= -18) return -18;
  if (coarse) return Math.round(alt / 3) * 3;
  if (alt < -12 || alt > 10) return Math.round(alt / (alt > 30 ? 5 : 2)) * (alt > 30 ? 5 : 2);
  return Math.round(alt * 2) / 2;
}

/** Brings the interface's colours up to `sky` if it has moved a visible step (`coarse`: a larger one, while the day is being dragged). */
export function settle(coarse = false, switched = false) {
  const sky = skyNow();
  const key = `${sky.dark}${sky.dawn}${step(sky.alt, coarse)}`;
  if (tint && key === tintKey) return;
  if (tint && tint.dark !== sky.dark && !switched && !still && scrub === 0 && Math.abs(sky.alt - DARK_BELOW) < 3) {
    duskUntil = performance.now() + DUSK_MS;
    easeWithDusk();
  }
  tintKey = key;
  tint = sky;
  revision++;
  for (const listener of tintListeners) listener();
}

/** The sky the interface is tinted from. */
export function tintSky(): Sky {
  if (!tint) {
    tint = skyNow();
    tintKey = `${tint.dark}${tint.dawn}${step(tint.alt, false)}`;
  }
  return tint;
}

export const revisionStore = {
  subscribe(listener: () => void) {
    tintListeners.add(listener);
    return () => tintListeners.delete(listener);
  },
  get: () => revision,
};

/** The user chose Dark: the interface stays dark through the day. */
export function setWantsDark(value: boolean) {
  if (value === wantsDark) return;
  wantsDark = value;
  settle(false, true);
  for (const listener of clockListeners) listener();
}

/** Moves the shown moment away from now by `ms` (dragging the sun); 0 is now. */
export function setScrub(ms: number) {
  scrub = ms;
}

/** Called when the shown moment jumps (the demo clock was set). */
export function onClockJump(listener: () => void) {
  clockListeners.add(listener);
  return () => void clockListeners.delete(listener);
}

onPlan(() => {
  revision++;
  for (const listener of tintListeners) listener();
});

uiState.onExternalChange((key, value) => {
  if (key !== CLOCK_KEY) return;
  shift = shiftOf(value);
  settle();
  for (const listener of clockListeners) listener();
});
