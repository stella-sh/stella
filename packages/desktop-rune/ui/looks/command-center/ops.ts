import { useSyncExternalStore } from "react";

export const FRAME_MS = 1000 / 30;

export type Phase = "rest" | "launch" | "analysis" | "clear" | "alert";

export const LENGTH = { launch: 42, clear: 50, alert: 360 } as const;

export type Fault = { title: string; detail?: string; unit?: boolean };

export const ops = {
  phase: "rest" as Phase,
  before: "rest" as Phase,
  at: 0,
  seq: 0,
  streaming: false,
  stage: 0,
  directiveAt: 0,
  took: 0,
  live: false,
  burstUntil: 0,
  away: false,
  arriveAt: 0,
  units: 0,
  chars: 0,
  pending: 0,
  rate: 0,
  flow: [] as number[],
  fault: null as Fault | null,
  covered: false,
  stop: null as (() => void) | null,
};

const FLOW_SAMPLES = 48;
const FLOW_FULL = 60;

export function feed(amount: number) {
  if (amount <= 0) return;
  ops.chars += amount;
  ops.pending += amount;
}

export function sample(ms: number) {
  ops.flow.push(Math.min(1, ops.pending / FLOW_FULL));
  if (ops.flow.length > FLOW_SAMPLES) ops.flow.shift();
  ops.rate = ops.rate * 0.8 + ((ops.pending * 1000) / Math.max(1, ms)) * 0.2;
  ops.pending = 0;
}

export const ARRIVAL = { flash: 8, tiles: 10, slab: 28, count: 46, reveal: 60, end: 73 } as const;

export const arrivalFrame = (now: number) => (ops.arriveAt ? Math.floor((now - ops.arriveAt) / FRAME_MS) : -1);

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

export function advance(now: number) {
  if (ops.arriveAt && arrivalFrame(now) >= ARRIVAL.end) ops.arriveAt = 0;
  const frames = ops.phase === "rest" || ops.phase === "analysis" ? undefined : LENGTH[ops.phase];
  if (frames !== undefined && now - ops.at >= frames * FRAME_MS) enter(ops.streaming ? "analysis" : "rest", now);
  else retune(now);
}

export function settle(now: number) {
  if (ops.phase !== "rest" && ops.phase !== "analysis") enter(ops.streaming ? "analysis" : "rest", now);
}

export function arrive(from = 0) {
  const now = performance.now();
  ops.arriveAt = now - from * FRAME_MS;
  retune(now);
}

export function endArrival() {
  if (!ops.arriveAt) return;
  ops.arriveAt = 0;
  for (const fn of frameFns) fn(performance.now());
}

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

export function alarm(fault?: Fault) {
  const now = performance.now();
  if (ops.phase === "alert" && now - ops.at < 1000) {
    if (fault && !ops.fault) ops.fault = fault;
    return;
  }
  ops.fault = fault ?? null;
  enter("alert", now);
}

export function dismiss() {
  if (ops.phase === "alert") enter(ops.streaming ? "analysis" : "rest", performance.now());
}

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
export function showDisplay(open: boolean) {
  if (open === displayOpen) return;
  displayOpen = open;
  for (const listener of displayListeners) listener();
}
export const useDisplayOpen = () => useSyncExternalStore(subscribeDisplay, () => displayOpen, () => displayOpen);

export const useTempo = () => useSyncExternalStore(subscribeTempo, () => tempo, () => tempo);
export const usePhase = () => useSyncExternalStore(subscribePhase, () => ops.phase, () => ops.phase);

export type FrameFn = (now: number) => void;
const frameFns = new Set<FrameFn>();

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
