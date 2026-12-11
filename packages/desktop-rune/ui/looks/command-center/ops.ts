import { useSyncExternalStore } from "react";

/**
 * The display's condition and clock. The chat reports what happens (`Signals`), the scene, the
 * overlay and the top bar draw from it. Everything is timed in frames of a 30 fps display and
 * snapped to them, whatever rate the scene is being ticked at.
 */
export const FRAME_MS = 1000 / 30;

/**
 * rest: standing by. launch: a directive was just sent. analysis: Stella is working on it.
 * clear: the reply landed. alert: something failed.
 */
export type Phase = "rest" | "launch" | "analysis" | "clear" | "alert";

/** How long a passing phase holds, in frames, before the display returns to analysis or rest. */
export const LENGTH = { launch: 42, clear: 50, alert: 360 } as const;

/** What an alert is about: the app's own words for it, and whether a unit failed (a task) or the app said so (a notice). */
export type Fault = { title: string; detail?: string; unit?: boolean };

export const ops = {
  phase: "rest" as Phase,
  /** The phase before this one. */
  before: "rest" as Phase,
  /** When the phase began (`performance.now()`). */
  at: 0,
  /** The directives the conversation holds. */
  seq: 0,
  streaming: false,
  /** How far the turn has come: 0 accepted, 1 working, 2 the answer is landing. */
  stage: 0,
  /** When the last directive went out. */
  directiveAt: 0,
  /** How long the last finished reply took, in ms; 0 while one is running or before the first. */
  took: 0,
  /** Whether the display is being ticked. A display that is held still skips the passing phases. */
  live: false,
  /** The scene runs at full rate until then (something was pressed). */
  burstUntil: 0,
  /** Hands have been off the app for a while. */
  away: false,
  /** When the arrival began, less the frames it skips; 0 when none is playing. */
  arriveAt: 0,
  /** The units out. */
  units: 0,
  /** The reply in hand: characters and steps received so far, what arrived since the last sample, and its activity sample by sample (0 to 1, newest last). */
  chars: 0,
  pending: 0,
  rate: 0,
  flow: [] as number[],
  /** What the alert is about, in the app's own words, when it said. */
  fault: null as Fault | null,
  /** A viewer stands over the display bay: the field holds still under it. */
  covered: false,
  /** Stops the turn in hand, while there is one. */
  stop: null as (() => void) | null,
};

const FLOW_SAMPLES = 48;
/** A full sample: this many characters in one step of the scope. */
const FLOW_FULL = 60;

/** Something of the reply arrived: `amount` characters (a step of work counts as a few). */
export function feed(amount: number) {
  if (amount <= 0) return;
  ops.chars += amount;
  ops.pending += amount;
}

/** Closes a sample of the reply's activity; `ms` is how long it covered. */
export function sample(ms: number) {
  ops.flow.push(Math.min(1, ops.pending / FLOW_FULL));
  if (ops.flow.length > FLOW_SAMPLES) ops.flow.shift();
  ops.rate = ops.rate * 0.8 + ((ops.pending * 1000) / Math.max(1, ms)) * 0.2;
  ops.pending = 0;
}

/** The arrival's cuts, in frames: black, a flash, the tiles, the slab, the countdown, the panels coming on, rest. */
export const ARRIVAL = { flash: 8, tiles: 10, slab: 28, count: 46, reveal: 60, end: 73 } as const;

/** Frames into the arrival, or -1 when none is playing. */
export const arrivalFrame = (now: number) => (ops.arriveAt ? Math.floor((now - ops.arriveAt) / FRAME_MS) : -1);

/** Frames since the phase began. */
export const phaseFrame = (now: number) => Math.max(0, Math.floor((now - ops.at) / FRAME_MS));

type Listener = () => void;
const tempoListeners = new Set<Listener>();
const phaseListeners = new Set<Listener>();
let tempo = 4;

function retune(now: number) {
  const next = ops.arriveAt ? 30 : ops.phase === "rest" ? (now < ops.burstUntil ? 30 : 10) : ops.phase === "analysis" ? (now < ops.burstUntil ? 30 : 15) : 30;
  if (next === tempo) return;
  tempo = next;
  for (const listener of tempoListeners) listener();
}

function enter(wanted: Phase, now: number) {
  const phase = ops.live || wanted === "rest" || wanted === "analysis" ? wanted : ops.streaming ? "analysis" : "rest";
  ops.before = ops.phase;
  ops.phase = phase;
  ops.at = now;
  retune(now);
  for (const listener of phaseListeners) listener();
}

/** Moves a passing phase on once it has played, and lets a burst lapse. Called once per tick, before the frame. */
export function advance(now: number) {
  if (ops.arriveAt && arrivalFrame(now) >= ARRIVAL.end) ops.arriveAt = 0;
  const frames = ops.phase === "rest" || ops.phase === "analysis" ? undefined : LENGTH[ops.phase];
  if (frames !== undefined && now - ops.at >= frames * FRAME_MS) enter(ops.streaming ? "analysis" : "rest", now);
  else retune(now);
}

/** The display as it holds while nothing may move: at rest. */
export function settle(now: number) {
  if (ops.phase !== "rest" && ops.phase !== "analysis") enter(ops.streaming ? "analysis" : "rest", now);
}

/** The look was just put on: play the arrival from frame `from`. */
export function arrive(from = 0) {
  const now = performance.now();
  ops.arriveAt = now - from * FRAME_MS;
  retune(now);
}

/** Something was pressed while the arrival played: it is over. */
export function endArrival() {
  if (!ops.arriveAt) return;
  ops.arriveAt = 0;
  for (const fn of frameFns) fn(performance.now());
}

/** A directive went out. */
export function directive() {
  const now = performance.now();
  ops.directiveAt = now;
  ops.took = 0;
  ops.chars = 0;
  ops.pending = 0;
  ops.rate = 0;
  ops.flow = [];
  enter("launch", now);
}

/** Stella started or stopped working on a turn, and how far it has come. */
export function streaming(on: boolean, stage: number) {
  const now = performance.now();
  ops.stage = on ? stage : 0;
  if (on === ops.streaming) return;
  ops.streaming = on;
  if (on) {
    if (now - ops.directiveAt > 6000) directive();
    else if (ops.phase === "rest") enter("analysis", now);
  } else {
    ops.took = ops.directiveAt ? now - ops.directiveAt : 0;
    if (ops.phase !== "alert") enter("clear", now);
  }
}

/** Something failed. A second failure inside the first second of an alert is the same alert. */
export function alarm(fault?: Fault) {
  const now = performance.now();
  if (ops.phase === "alert" && now - ops.at < 1000) {
    if (fault && !ops.fault) ops.fault = fault;
    return;
  }
  ops.fault = fault ?? null;
  enter("alert", now);
}

/** The alert was read: the window goes back at once. */
export function dismiss() {
  if (ops.phase === "alert") enter(ops.streaming ? "analysis" : "rest", performance.now());
}

/** Something on the display was pressed: run at full rate for a moment. */
export function poke(ms = 900) {
  const now = performance.now();
  ops.burstUntil = Math.max(ops.burstUntil, now + ms);
  retune(now);
}

const subscribeTempo = (listener: Listener) => {
  tempoListeners.add(listener);
  return () => {
    tempoListeners.delete(listener);
  };
};
const subscribePhase = (listener: Listener) => {
  phaseListeners.add(listener);
  return () => {
    phaseListeners.delete(listener);
  };
};

let displayOpen = false;
const displayListeners = new Set<Listener>();
const subscribeDisplay = (listener: Listener) => {
  displayListeners.add(listener);
  return () => {
    displayListeners.delete(listener);
  };
};
/** In a window too narrow for the bay, the display opens over the log as a sheet. */
export function showDisplay(open: boolean) {
  if (open === displayOpen) return;
  displayOpen = open;
  for (const listener of displayListeners) listener();
}
export const useDisplayOpen = () => useSyncExternalStore(subscribeDisplay, () => displayOpen, () => displayOpen);

/** The rate the scene should tick at now, in frames a second. */
export const useTempo = () => useSyncExternalStore(subscribeTempo, () => tempo, () => tempo);
/** The phase, for the few parts drawn by React rather than by the frame. */
export const usePhase = () => useSyncExternalStore(subscribePhase, () => ops.phase, () => ops.phase);

export type FrameFn = (now: number) => void;
const frameFns = new Set<FrameFn>();

/** Adds a part of the display to the frame. Returns its removal. */
export function onFrame(fn: FrameFn) {
  frameFns.add(fn);
  return () => {
    frameFns.delete(fn);
  };
}

export function runFrame(now: number) {
  advance(now);
  for (const fn of frameFns) fn(now);
}
