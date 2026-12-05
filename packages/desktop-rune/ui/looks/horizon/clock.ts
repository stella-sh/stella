import { engine } from "../../kit/engine";
import { uiState } from "../../platform/ui-state";
import { THEME_SPRING } from "../../theme/ThemeProvider";
import { placeOf, type Place } from "./astro";
import { onPlan } from "./plan";
import { DARK_BELOW, skyAt, type Sky } from "./sky";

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

export const DUSK_MS = 2600;
let duskUntil = 0;
let quick: ReturnType<typeof setTimeout> | undefined;
let still = false;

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

export const duskEnds = () => duskUntil;

export function holdStill(value: boolean) {
  still = value;
}
export const scrubbed = () => scrub;

function step(alt: number, coarse: boolean) {
  if (alt <= -18) return -18;
  if (coarse) return Math.round(alt / 3) * 3;
  if (alt < -12 || alt > 10) return Math.round(alt / (alt > 30 ? 5 : 2)) * (alt > 30 ? 5 : 2);
  return Math.round(alt * 2) / 2;
}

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

export function setWantsDark(value: boolean) {
  if (value === wantsDark) return;
  wantsDark = value;
  settle(false, true);
  for (const listener of clockListeners) listener();
}

export function setScrub(ms: number) {
  scrub = ms;
}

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
