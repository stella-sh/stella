import { useEffect, useRef, useSyncExternalStore } from "react";
import { uiState } from "@/platform/ui-state";
import { CHAT_FULL_W, usePageValue } from "./page-state";

/** The narrowest either side gets. The window's own minimum is 480, so the chat is at home at this width. */
export const CHAT_MIN_W = 420;
export const PANE_MIN = 420;
/** How far to each side of the edge it can be taken hold of; the chat's scrollbar keeps clear of it. */
export const SPLIT_REACH = 12;

const STORAGE_KEY = "stella.sidePane.chatWidth";

/** Past the pane's minimum it gives less and less, never this much. */
const GIVE = 150;
/** How far past the minimum the hand goes before the pane lets go, and how far back before it holds again. */
const LET_GO = 96;
const HOLD_AGAIN = 56;
const PUSH_OUT = 80;

/**
 * Where the window is split between the chat and what is open beside it.
 * `chatW` null: the chat's full measure. `pull`: how far the pane is pushed off to the right, at its minimum width.
 * `loose`: pushed far enough that letting go closes it.
 */
export type Split = { chatW: number | null; pull: number; dragging: boolean; moving: boolean; loose: boolean };

const readSaved = (): number | null => {
  const saved = Number(uiState.getItem(STORAGE_KEY));
  return Number.isFinite(saved) && saved >= CHAT_MIN_W ? saved : null;
};

let split: Split = { chatW: readSaved(), pull: 0, dragging: false, moving: false, loose: false };
const listeners = new Set<() => void>();
const emit = (next: Partial<Split>) => {
  split = { ...split, ...next };
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getSplit = () => split;
export const useSplit = (): Split => useSyncExternalStore(subscribe, getSplit, getSplit);
export const useSplitMoving = (): boolean => useSyncExternalStore(subscribe, () => split.moving, () => false);

const save = (chatW: number | null) => {
  if (chatW === null) uiState.removeItem(STORAGE_KEY);
  else uiState.setItem(STORAGE_KEY, String(chatW));
};

/** The pane's width in a window with room for the full chat and a pane; 0 = no room, so things open over the chat. */
export const paneWidth = (windowW: number, chatW: number | null): number => {
  if (Math.floor(windowW - CHAT_FULL_W) < PANE_MIN) return 0;
  return Math.floor(windowW - Math.min(Math.max(chatW ?? CHAT_FULL_W, CHAT_MIN_W), windowW - PANE_MIN));
};

const resisted = (past: number) => (past <= 0 ? 0 : GIVE * (1 - 1 / ((past * 0.55) / GIVE + 1)));
const pastFor = (pull: number) => (pull <= 0 ? 0 : (GIVE / 0.55) * (1 / (1 - Math.min(pull, GIVE - 1) / GIVE) - 1));

// Steps on its own clock: the UI's animation frames run at 60 Hz, and this has to look right at 120.
const STEP_MS = 1000 / 120;
let timer: ReturnType<typeof setTimeout> | null = null;
const stopMotion = () => {
  if (timer !== null) clearTimeout(timer);
  timer = null;
};

/** A critically damped spring from `from` (moving at `velocity`/s) to 0, called with what is left each step. */
const settle = (from: number, velocity: number, omega: number, step: (left: number) => void, done: () => void) => {
  stopMotion();
  const began = performance.now();
  const drive = velocity + omega * from;
  const tick = () => {
    const s = (performance.now() - began) / 1000;
    const left = (from + drive * s) * Math.exp(-omega * s);
    if (s > 0.05 && Math.abs(left) < 0.4) {
      timer = null;
      done();
      return;
    }
    timer = setTimeout(tick, STEP_MS);
    step(left);
  };
  tick();
};

const reducedMotion = () => document.documentElement.getAttribute("data-reduce-motion") === "reduce";
const half = (n: number) => Math.round(n * 2) / 2;

type Hand = { windowW: number; from: number; past: number; chatW: number; before: number | null; letGo: boolean; lag: number; moved: boolean; x: number; at: number; speed: number };
let hand: Hand | null = null;

const show = () => {
  if (!hand) return;
  const pull = hand.letGo ? hand.past : resisted(hand.past);
  emit({ chatW: hand.chatW, loose: hand.letGo, pull: half(Math.max(0, pull + hand.lag)) });
};

export const splitDrag = {
  start(windowW: number) {
    stopMotion();
    const chatW = windowW - paneWidth(windowW, split.chatW);
    // Caught on its way out or back: the hand takes it from where it is.
    const letGo = split.pull > resisted(LET_GO);
    const past = letGo ? split.pull : pastFor(split.pull);
    hand = { windowW, from: chatW + past, past, chatW, before: hand?.before ?? readSaved(), letGo, lag: 0, moved: false, x: 0, at: performance.now(), speed: 0 };
    emit({ dragging: true, moving: true });
  },

  move(dx: number) {
    if (!hand) return;
    if (!hand.moved && Math.abs(dx) < 2) return;
    const now = performance.now();
    const dt = Math.max(1, now - hand.at) / 1000;
    hand.speed = hand.speed * 0.6 + ((dx - hand.x) / dt) * 0.4;
    hand.x = dx;
    hand.at = now;
    hand.moved = true;
    const widest = hand.windowW - PANE_MIN;
    const want = hand.from + dx;
    hand.chatW = Math.round(Math.min(Math.max(want, CHAT_MIN_W), widest));
    hand.past = Math.max(0, want - widest);
    const letGo = hand.letGo ? hand.past > HOLD_AGAIN : hand.past >= LET_GO;
    if (letGo !== hand.letGo) {
      // The pane comes free (or is caught again): it catches up with the hand instead of jumping to it.
      const jump = letGo ? resisted(hand.past) - hand.past : hand.past - resisted(hand.past);
      hand.letGo = letGo;
      if (!reducedMotion()) {
        settle(hand.lag + jump, 0, 26, (left) => {
          if (!hand) return;
          hand.lag = left;
          show();
        }, () => {
          if (!hand) return;
          hand.lag = 0;
          show();
        });
        return;
      }
    }
    show();
  },

  /** `close` runs once the pane has left the window. */
  end(close: () => void) {
    if (!hand) return;
    const { letGo, moved, chatW, before, at, speed } = hand;
    stopMotion();
    const pull = split.pull;
    const rest = () => {
      hand = null;
      emit({ pull: 0, dragging: false, moving: false });
    };
    if (letGo) {
      const gone = () => {
        hand = null;
        close();
        // What opens next has the width this had before it was pushed away.
        emit({ chatW: before, pull: 0, dragging: false, moving: false, loose: false });
      };
      if (reducedMotion()) return gone();
      const out = PANE_MIN + PUSH_OUT;
      const still = performance.now() - at > 80;
      emit({ dragging: false });
      settle(pull - out, still ? 0 : Math.min(Math.max(speed, 0), 3200), 15, (left) => {
        const next = out + left;
        if (next < PANE_MIN) return emit({ pull: half(next) });
        stopMotion();
        gone();
      }, gone);
      return;
    }
    if (moved) save(chatW);
    if (pull <= 0 || reducedMotion()) return rest();
    emit({ dragging: false });
    settle(pull, 0, 22, (left) => emit({ pull: half(Math.max(0, left)) }), rest);
  },

  /** By the keyboard: a step at a time, between the two minimums. */
  nudge(windowW: number, by: number) {
    if (hand) return;
    stopMotion();
    const chatW = Math.min(Math.max(windowW - paneWidth(windowW, split.chatW) + by, CHAT_MIN_W), windowW - PANE_MIN);
    save(chatW);
    emit({ chatW, pull: 0, moving: false });
  },

  /** Back to the chat's full measure, both sides together. */
  reset(windowW: number) {
    const from = windowW - paneWidth(windowW, split.chatW) - CHAT_FULL_W;
    hand = null;
    stopMotion();
    save(null);
    const rest = () => emit({ chatW: null, pull: 0, dragging: false, moving: false });
    if (Math.abs(from) < 1 || reducedMotion()) return rest();
    emit({ dragging: false, moving: true });
    settle(from, 0, 20, (left) => emit({ chatW: Math.round(CHAT_FULL_W + left) }), rest);
  },

  /** The pane went away some other way (Esc, its X) while it was moving. */
  drop() {
    if (!split.moving) return;
    stopMotion();
    hand = null;
    emit({ chatW: readSaved(), pull: 0, dragging: false, moving: false, loose: false });
  },
};

/**
 * True while the split moves, and in the commit where the pane beside the chat opens, closes or changes width. The chat
 * surface rides its own glide then; the composer's glass and the row's pill land with it (`instant`) instead of
 * springing after it on their own.
 */
export const useSidePaneSnap = (): boolean => {
  const moving = useSplitMoving();
  const sidePane = usePageValue((p) => (split.moving ? -1 : p.sidePane));
  const last = useRef(sidePane);
  const snap = moving || last.current !== sidePane;
  useEffect(() => {
    last.current = sidePane;
  });
  return snap;
};