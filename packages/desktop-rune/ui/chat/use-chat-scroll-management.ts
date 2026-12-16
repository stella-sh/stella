import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createChatScrollFlags, type ChatScrollFlagStore } from "@/features/chat/chat-scroll-flags";
import { AT_BOTTOM_TOLERANCE_PX, NEAR_END_PX, shouldFollowSend } from "@/shell/chat-follow-target";
import {
  ChatHistoryPaginationGate,
  emitChatHistoryPaginationDebug,
  type HistoryPaginationMetrics,
  type HistoryScrollDirection,
} from "@/shell/chat-history-pagination";
import type { ScrollPos } from "../rune";

import { rune as engine } from "./engine";
import { chatAtEnd } from "./chat-at-end";
import { onPhone } from "../shell/phone";

/** The response (seconds) of the spring a phone glides to the latest message on. */
const PHONE_JUMP_SPRING = 0.2;
/**
 * How long (ms) after its end grew a phone's list may still be rising to it: the rows' growth
 * glide (CHAT_GLIDE, which the pinned viewport follows) and a few frames.
 */
const PHONE_RISE_MS = 420;
/**
 * How far ahead of a phone's reader earlier messages are asked for: this many viewports above
 * what shows, plus what the scroll covers in `PHONE_HISTORY_LEAD_S` at the speed it has, so a
 * fling's next batch is in the list before the fling gets to where it goes. A scroll that stays
 * inside that distance asks again as each batch lands.
 */
const PHONE_HISTORY_LEAD_VIEWPORTS = 3;
const PHONE_HISTORY_LEAD_S = 0.6;
const PHONE_HISTORY_LEAD_MAX_VIEWPORTS = 10;
/** A phone's list shorter than this many viewports asks for earlier messages before anyone scrolls. */
const PHONE_HISTORY_MIN_VIEWPORTS = 5;
/** At most this many such asks in a row add nothing to the list before it stops asking. */
const PHONE_HISTORY_FILL_TRIES = 4;
/** The scroll's speed is its travel over at least this long, and starts over after a pause this long. */
const SPEED_WINDOW_MS = 48;
const SPEED_PAUSE_MS = 150;
/** How long a batch of earlier messages is given to show in the list before more are asked for. */
const HISTORY_LANDING_MS = 400;
/** How long the list rests before the row at the top of what it shows is noted (`placeRef`). */
const PLACE_SETTLE_MS = 250;
/**
 * How long a phone's list that follows its end may stand short of it before it is put back there:
 * longer than a row's growth glide (CHAT_GLIDE) and the engine's eased follow of a send, so this
 * never cuts into a follow still on its way.
 */
const END_SETTLE_MS = 700;
/**
 * The working indicator's row opening again under a list that keeps its place since the app went
 * away (`indicatorRoom`): how long the list waits for the reports already on their way, how long
 * after the app shows again a row that opened while it was hidden waits for the kept place to land,
 * and how much the list may grow below meanwhile for that growth to be the row's own (the phone's
 * 38 pt slot and the gap above it, with room to spare); more is other rows coming in.
 */
const INDICATOR_CHECK_MS = 160;
const INDICATOR_RETURN_CHECK_MS = 400;
const INDICATOR_ROOM_PX = 96;
/** Scroll reports closer together than this mean the list is still moving: the check waits for it. */
const STILL_MS = 120;
/**
 * How long a glide to the end a phone's list asks for on its own (not the reader's jump or send)
 * waits for scroll reports already on their way, and how recently a finger must not have moved the
 * list for it to go. A phone's JS runs behind the engine: a report read late can still show the
 * list near its end after a finger has started taking it up, and a glide sent then pulls the list
 * out from under the finger, or out of the fling it left behind.
 */
const HAND_GRACE_MS = 90;

const SCROLL_BUTTON_THRESHOLD = 180;
const THUMB_MIN_HEIGHT = 24;
const THUMB_FADE_MS = 1200;
const MANUAL_SCROLL_SETTLE_MS = 140;
const GESTURE_IDLE_MS = 160;
const PROGRAMMATIC_MS = 700;
/** Within this of the end, a reader's own scroll counts as being back at the latest message. */
const AT_END_PX = 2;

let nextListId = 0;

/** A phone's scroll asks for earlier messages as often as it nears them; a wheel's asks once. */
const newOlderGate = () => new ChatHistoryPaginationGate("start", { oncePerAction: !onPhone() });

/**
 * Each chat's follow gate, by its `paginationKey`, outliving the hook. A live UI swap re-runs this module
 * and remounts the chat while the engine keeps the reader's place; a gate that came back on there pinned
 * the next reply's commit to the end and threw a reader far up the history to the bottom. On `globalThis`
 * because the swap replaces this module's own state too.
 */
const followMemory: Map<string, boolean> = ((globalThis as { __stellaChatFollow?: Map<string, boolean> }).__stellaChatFollow ??= new Map());
const rememberedFollow = (key: string | null): boolean => (key == null ? true : followMemory.get(key) ?? true);

/** The desktop's overlay thumb. A phone's indicator is the engine's (`scrollIndicator` in ChatColumn). */
export type ChatScrollThumb = { top: number; height: number; visible: boolean };
export type ChatScrollThumbHandle = (thumb: ChatScrollThumb) => void;

/** A row the list can bring into view without it being built: `scroll_key_to` in the engine. */
export type ChatListRef = {
  getState: () => { scroll: number; scrollLength: number; contentLength: number; isAtEnd: boolean };
  scrollToEnd: (options?: { animated?: boolean }) => Promise<void>;
  scrollToOffset: (options: { offset: number; animated?: boolean }) => Promise<void>;
  scrollToKey: (key: string, viewPosition?: number) => void;
  getScrollableNode: () => null;
};

/**
 * The Rune list binding: desktop-ui's `ChatListBinding` shape (ref, dataKey, onScroll, onReady)
 * plus what the engine's scroll box needs. `scrollId` is the `scrollY` box id; its `stickBottom`
 * follows `flags`' `isFollowingLatest`.
 */
export type ChatListBinding = {
  ref: { current: ChatListRef | null };
  dataKey: string | undefined;
  onScroll: (pos?: ScrollPos) => void;
  onReady: () => void;
  scrollId: string;
  flags: ChatScrollFlagStore;
  onViewport: (pos: ScrollPos) => void;
  /**
   * Set by the timeline while the list itself holds the reader at the top of what came in unseen as it
   * followed (its `followStop`). The reader's own navigation (a wheel or finger scroll, the scrollbar, a
   * jump) takes the list back: `released` tells the timeline, which counts what came in as seen.
   */
  unseenHeld: { current: boolean };
  released: { subscribe: (listener: () => void) => () => void };
  /** A jump to the latest is loading its page: the rows that replace the window are where the reader asked to go, not arrivals. */
  jumpingToLatest: { current: boolean };
  /** Glides the list to `y` and stops following its end there: the reader is taken to read from that place. */
  glideTo: (y: number) => void;
  /**
   * Stops following and leaves the list at rest where it is, at its end, once its box no longer sticks
   * there (`stickBottom` off): resolves when the engine has it at rest, so rows added then are laid
   * out around where the reader is, not windowed as pinned to the new end.
   */
  restAtEnd: () => Promise<void>;
  /** Follows the end again from where the list rests at it (after a stop at what came in unseen let go). */
  followEnd: () => void;
  /** The engine's own report of whether the box shows its end (`onAtBottom`), content that grew under a still offset included. */
  onAtBottom: (atBottom: boolean) => void;
  /** The last `onAtBottom`, and a subscription to its changes. */
  atBottom: { get: () => boolean; subscribe: (listener: () => void) => () => void };
  /** The rows a phone's list kept its place among since the app went away are gone (a replaced window): it follows the latest again. */
  letGoOfPlace: () => void;
  /** Set by the timeline: the element keys of the rows in view, top to bottom (a phone notes its place from them). */
  rowsInView: { current: (() => string[]) | null };
  /** Called by the timeline as the working indicator's row takes room in the list (true) or gives it up (false). */
  indicatorRoom: (room: boolean) => void;
};

type ChatScrollManagementOptions = {
  hasOlderEvents?: boolean;
  isLoadingOlder?: boolean;
  onLoadOlder?: () => boolean | void | Promise<boolean>;
  hasNewerEvents?: boolean;
  isLoadingNewer?: boolean;
  onLoadNewer?: () => boolean | void | Promise<boolean>;
  /** `"busy"`: another read is running; the jump stays pending and is tried again once it ends. */
  onLoadLatest?: () => boolean | "busy" | void | Promise<boolean>;
  /** A phone's list read back all it holds to fill its screen: a bound on its history keeps at least that much. */
  onHoldHistory?: () => void;
  paginationKey?: string | null;
  surface?: "full" | "compact";
};

type Metrics = { y: number; maxY: number; viewport: number };

const settleLoad = (
  run: (() => boolean | "busy" | void | Promise<boolean>) | undefined,
  onRejected: () => void,
  onSettled?: () => void,
) => {
  if (!run) return onRejected();
  try {
    const accepted = run();
    if (accepted instanceof Promise) {
      void accepted.then(
        (ok) => {
          if (!ok) onRejected();
          onSettled?.();
        },
        () => {
          onRejected();
          onSettled?.();
        },
      );
    } else if (accepted === false) onRejected();
  } catch {
    onRejected();
  }
};

/**
 * desktop-ui's `useChatScrollManagement` on an engine scroll box. The engine keeps the view
 * pinned to the end while following (`stickBottom`, no bridge lag); this hook mirrors that
 * state, tells user scrolls from content growth, and drives history pagination, the jump
 * button and the overlay thumb exactly as the DOM version does.
 */
export function useChatScrollManagement({
  hasOlderEvents = false,
  isLoadingOlder = false,
  onLoadOlder,
  hasNewerEvents = false,
  isLoadingNewer = false,
  onLoadNewer,
  onLoadLatest,
  onHoldHistory,
  paginationKey = null,
  surface = "full",
}: ChatScrollManagementOptions = {}) {
  const [scrollId] = useState(() => `chat-scroll-${++nextListId}`);
  const metricsRef = useRef<Metrics | null>(null);
  const paginationGateRef = useRef(newOlderGate());
  const newerPaginationGateRef = useRef(new ChatHistoryPaginationGate("end"));
  const jumpToLatestPendingRef = useRef(false);
  const historyOptionsRef = useRef({ hasOlderEvents, isLoadingOlder, onLoadOlder, hasNewerEvents, isLoadingNewer, onLoadNewer, onLoadLatest, onHoldHistory });
  historyOptionsRef.current = { hasOlderEvents, isLoadingOlder, onLoadOlder, hasNewerEvents, isLoadingNewer, onLoadNewer, onLoadLatest, onHoldHistory };

  // Flags flip while the user scrolls: a store, so whoever holds this hook doesn't render with them.
  const [flags] = useState(() => {
    const store = createChatScrollFlags();
    store.set({ isFollowingLatest: rememberedFollow(paginationKey) });
    return store;
  });
  const hasNewerEventsRef = useRef(hasNewerEvents);
  const unseenHeldRef = useRef(false);
  // A phone's list, once a hold at what came in unseen has kept it short of its end, rests there after
  // the hold lifts (the turn ends with the reader partway down a long reply) until the reader or a
  // send reaches the end.
  const restingShortRef = useRef(false);
  const lastReportAtRef = useRef(0);
  const endCheckRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** When a scroll report last said a finger (or the wheel) moved the list (`byHand`). */
  const lastHandAtRef = useRef(0);
  /** Until when a phone's list is rising to an end that grew under it, and the timer for then. */
  const risingUntilRef = useRef(0);
  const risingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * A phone's scroll's own movement: how far its last report moved it (`last`, px, down positive),
   * and its speed (`pxPerS`) over the reports since `from`. Reports are a frame apart on the screen
   * but reach this thread in bursts after it was busy, so speed is taken over a stretch of them.
   */
  const speedRef = useRef({ at: 0, last: 0, from: 0, travelled: 0, pxPerS: 0 });
  /**
   * A batch of earlier messages has arrived and a phone's list hasn't shown it yet: how far the list
   * scrolled then, and until when that is waited for. Asking again before it shows would ask from
   * where the scroll was, for a batch it may not need.
   */
  const landingRef = useRef<{ maxY: number; until: number } | null>(null);
  const wasLoadingOlderRef = useRef(false);
  /**
   * Asks made for a phone's list too short to scroll far, how tall the list was at the last one, and
   * whether it has read back since its history was last held (`onHoldHistory`).
   */
  const fillRef = useRef({ tries: 0, content: 0, readBack: false });
  const [releaseListeners] = useState(() => new Set<() => void>());
  const released = useMemo(
    () => ({
      subscribe: (listener: () => void) => {
        releaseListeners.add(listener);
        return () => {
          releaseListeners.delete(listener);
        };
      },
    }),
    [releaseListeners],
  );
  const showScrollButtonRef = useRef(false);
  const isUserScrollingRef = useRef(false);
  const manualScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // THE follow gate: the one answer to "may anything move this list toward its end?". The engine's
  // `stickBottom` mirrors it (FollowingScrollBox), arrivals that grow the list glide only while it holds,
  // a send goes down only while it holds, and nothing else turns it on. It starts on (a chat opens at its
  // latest message); the user's own scroll up past `NEAR_END_PX` turns it off; it comes back only when
  // the user scrolls back to the end, taps the jump button or the reply peek, or opens another chat.
  // A remount of the same chat (a live UI swap) picks it up where it was: see `followMemory`.
  const followRef = useRef(rememberedFollow(paginationKey));
  const followKeyRef = useRef(paginationKey);
  // Our own scrolls, so their motion isn't read as the hand's. A glide to the end only ever moves down:
  // anything moving up while one runs is the user, and turns following off at once.
  const programmaticUntilRef = useRef(0);
  const programmaticToEndRef = useRef(false);
  const gestureRef = useRef<{ id: number; direction: HistoryScrollDirection; at: number } | null>(null);
  const actionIdRef = useRef(0);

  const thumbRef = useRef<ChatScrollThumbHandle | null>(null);
  const thumbVisibleRef = useRef(false);
  const thumbFadeRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const setThumbRef = useCallback((handle: ChatScrollThumbHandle | null) => {
    thumbRef.current = handle;
  }, []);

  // Scroll events come every frame: the settle and fade timers below re-arm from a timestamp
  // when they fire instead of being replaced per event.
  const manualScrollAtRef = useRef(0);
  const noteManualScroll = useCallback(() => {
    manualScrollAtRef.current = performance.now();
    if (!isUserScrollingRef.current) {
      isUserScrollingRef.current = true;
      flags.set({ isUserScrolling: true });
    }
    if (manualScrollTimerRef.current) return;
    const settle = () => {
      const left = MANUAL_SCROLL_SETTLE_MS - (performance.now() - manualScrollAtRef.current);
      if (left > 1) {
        manualScrollTimerRef.current = setTimeout(settle, left);
        return;
      }
      manualScrollTimerRef.current = null;
      if (!isUserScrollingRef.current) return;
      isUserScrollingRef.current = false;
      flags.set({ isUserScrolling: false });
    };
    manualScrollTimerRef.current = setTimeout(settle, MANUAL_SCROLL_SETTLE_MS);
  }, [flags]);

  /**
   * The phone app went to the background: the list stops following the latest and stays where it
   * is, wherever that was, so coming back finds the chat exactly as it was left, and what comes in
   * meanwhile or with the reconnect's catch-up (seconds after coming back, on a phone that paused
   * the app) waits below it behind the jump button. Only the reader moves it on: their own scroll,
   * a jump, or a send.
   */
  const keepRef = useRef(false);
  const setFollow = useCallback((following: boolean) => {
    if (following) keepRef.current = false;
    const key = followKeyRef.current;
    if (key != null) followMemory.set(key, following);
    if (followRef.current === following) return;
    followRef.current = following;
    flags.set({ isFollowingLatest: following });
  }, [flags]);
  // The reader navigated: a hold at what came in unseen is theirs to leave. `following` is where they
  // left it (at the end, the list follows it again; anywhere else, it stays where they are).
  const releaseHold = useCallback((following?: boolean) => {
    if (!unseenHeldRef.current && !restingShortRef.current) return;
    unseenHeldRef.current = false;
    restingShortRef.current = false;
    if (following !== undefined) setFollow(following);
    for (const listener of releaseListeners) listener();
  }, [releaseListeners, setFollow]);

  // Every glide to the end goes through here, and only callers that passed the gate call it.
  const glideToEnd = useCallback(() => {
    programmaticUntilRef.current = performance.now() + PROGRAMMATIC_MS;
    programmaticToEndRef.current = true;
    void engine().scroll.to(scrollId, "end", { animate: true });
  }, [scrollId]);

  useEffect(() => {
    paginationGateRef.current = newOlderGate();
    fillRef.current = { tries: 0, content: 0, readBack: false };
    landingRef.current = null;
    newerPaginationGateRef.current = new ChatHistoryPaginationGate("end");
    jumpToLatestPendingRef.current = false;
    metricsRef.current = null;
    placeRef.current = null;
    indicatorPendingRef.current = false;
    if (indicatorCheckRef.current) clearTimeout(indicatorCheckRef.current);
    indicatorCheckRef.current = null;
    // Another chat opens at its latest message. The same chat mounting again keeps its gate.
    if (followKeyRef.current === paginationKey) return;
    followKeyRef.current = paginationKey;
    setFollow(true);
  }, [paginationKey, setFollow]);

  /**
   * The row at the top of what a phone's list shows and how far below the viewport's top it starts,
   * noted each time the list comes to rest. Coming back to the app lands that row there again
   * (`scroll.toKey`): the engine lays the list out afresh then, and an offset alone would land on
   * whatever the fresh layout's first frame puts there.
   */
  const rowsInViewRef = useRef<(() => string[]) | null>(null);
  const placeRef = useRef<{ key: string; at: number } | null>(null);
  const placeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const placeAskedAtRef = useRef(0);
  /** Counts the times the app went away: a place measured across one is the fresh layout's, not the reader's. */
  const awayRef = useRef(0);
  const notePlace = useCallback(() => {
    placeTimerRef.current = null;
    const left = PLACE_SETTLE_MS - (performance.now() - placeAskedAtRef.current);
    if (left > 1) {
      placeTimerRef.current = setTimeout(notePlace, left);
      return;
    }
    const keys = rowsInViewRef.current?.() ?? [];
    if (document.visibilityState !== "visible" || keys.length === 0) return;
    const away = awayRef.current;
    const rectOf = (key: string) =>
      engine()
        .control.elements(undefined, key)
        .then((found) => found.find((e) => e.key === key)?.rect ?? null)
        .catch(() => null);
    void Promise.all([rectOf(scrollId), ...keys.slice(0, 3).map(rectOf)]).then(([view, ...rows]) => {
      if (!view || awayRef.current !== away || document.visibilityState !== "visible") return;
      const top = view[1];
      const at = rows.findIndex((r) => r !== null && r[3] > 0 && r[1] + r[3] > top);
      const row = at < 0 ? null : rows[at];
      if (row) placeRef.current = { key: keys[at]!, at: row[1] - top };
    });
  }, [scrollId]);
  const notePlaceSoon = useCallback(() => {
    placeAskedAtRef.current = performance.now();
    if (!placeTimerRef.current) placeTimerRef.current = setTimeout(notePlace, PLACE_SETTLE_MS);
  }, [notePlace]);
  useEffect(() => () => { if (placeTimerRef.current) clearTimeout(placeTimerRef.current); }, []);

  const letGoOfPlace = useCallback(() => {
    if (!keepRef.current) return;
    // A replacement has no surviving anchor. Restoring follow alone leaves
    // the old offset inside the new window when it already fills the screen.
    placeRef.current = null;
    // Old and new offsets aren't comparable. Don't count the jump between
    // them as the reader scrolling up, even when the replacement is shorter.
    metricsRef.current = null;
    programmaticUntilRef.current = performance.now() + PROGRAMMATIC_MS;
    programmaticToEndRef.current = false;
    setFollow(true);
    requestAnimationFrame(() => {
      if (!followRef.current || isUserScrollingRef.current) return;
      void engine().scroll.to(scrollId, "end", { animate: false });
    });
  }, [scrollId, setFollow]);
  /**
   * The working indicator's row took room again while the list keeps its place since the app went
   * away: on a phone back from the background mid-reply, the row collapses while the reconnect
   * catches up and opens again with the turn's live state. A reader who left at the latest gets it
   * as it first appears: the list follows its end again and rises as the row glides open, instead of
   * the row opening behind the composer. One who left reading higher up stays where they are, and so
   * does a list that more came into below than the indicator's room (the catch-up's rows wait
   * behind the jump button, as everything arriving after a return does). It's decided once the
   * reports already on their way are read (a phone's JS reads them late), from where the list stood
   * when the row opened; a row that opened while the app was hidden is decided once it shows again.
   */
  const indicatorCheckRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const indicatorPendingRef = useRef(false);
  const checkIndicatorRoom = useCallback(
    (delay: number, from: Metrics | null) => {
      if (indicatorCheckRef.current) clearTimeout(indicatorCheckRef.current);
      const askedAt = performance.now();
      indicatorCheckRef.current = setTimeout(() => {
        indicatorCheckRef.current = null;
        if (!keepRef.current || document.visibilityState !== "visible") return;
        if (isUserScrollingRef.current || lastHandAtRef.current >= askedAt - HAND_GRACE_MS) return;
        if (hasNewerEventsRef.current || unseenHeldRef.current) return;
        const m = metricsRef.current;
        if (!m) return;
        if (from) {
          if (from.maxY - from.y > NEAR_END_PX || m.maxY - from.maxY > INDICATOR_ROOM_PX) return;
        } else if (m.maxY - m.y > NEAR_END_PX + INDICATOR_ROOM_PX) return;
        setFollow(true);
        glideToEnd();
      }, delay);
    },
    [glideToEnd, setFollow],
  );
  const indicatorRoom = useCallback(
    (room: boolean) => {
      if (!room) {
        indicatorPendingRef.current = false;
        if (indicatorCheckRef.current) clearTimeout(indicatorCheckRef.current);
        indicatorCheckRef.current = null;
        return;
      }
      if (!onPhone() || !keepRef.current) return;
      if (document.visibilityState !== "visible") {
        indicatorPendingRef.current = true;
        return;
      }
      checkIndicatorRoom(INDICATOR_CHECK_MS, metricsRef.current);
    },
    [checkIndicatorRoom],
  );
  useEffect(() => () => { if (indicatorCheckRef.current) clearTimeout(indicatorCheckRef.current); }, []);
  useEffect(() => {
    if (!onPhone()) return;
    const onVisibility = () => {
      if (document.visibilityState !== "visible") {
        if (indicatorCheckRef.current) clearTimeout(indicatorCheckRef.current);
        indicatorCheckRef.current = null;
        awayRef.current += 1;
        keepRef.current = true;
        if (followRef.current) {
          followRef.current = false;
          flags.set({ isFollowingLatest: false });
        }
        return;
      }
      // Back where it was: the row noted at the top of the screen lands where it was, before the
      // first frame draws the list laid out afresh. With no place noted since the list last moved,
      // the offset stays as it is.
      const place = placeRef.current;
      if (place && keepRef.current) {
        markProgrammatic();
        void engine().scroll.toKey(scrollId, place.key, place.at);
      }
      if (indicatorPendingRef.current) {
        indicatorPendingRef.current = false;
        checkIndicatorRoom(INDICATOR_RETURN_CHECK_MS, null);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [checkIndicatorRoom, flags, scrollId]);

  const thumbShownAtRef = useRef(0);
  const hideThumb = useCallback(() => {
    if (thumbFadeRef.current) clearTimeout(thumbFadeRef.current);
    thumbFadeRef.current = null;
    if (!thumbVisibleRef.current) return;
    thumbVisibleRef.current = false;
    thumbRef.current?.({ top: 0, height: 0, visible: false });
  }, []);
  const fadeThumb = useCallback(() => {
    const left = THUMB_FADE_MS - (performance.now() - thumbShownAtRef.current);
    if (left > 1) {
      thumbFadeRef.current = setTimeout(fadeThumb, left);
      return;
    }
    thumbFadeRef.current = null;
    hideThumb();
  }, [hideThumb]);

  const updateThumb = useCallback(
    ({ y, maxY, viewport }: Metrics) => {
      const handle = thumbRef.current;
      if (!handle) return;
      const content = maxY + viewport;
      if (maxY <= 0 || viewport <= 0) return hideThumb();
      const thumbHeight = Math.max(THUMB_MIN_HEIGHT, (viewport / content) * viewport);
      const progress = Math.max(0, Math.min(1, y / Math.max(1, maxY)));
      thumbVisibleRef.current = true;
      handle({ top: progress * Math.max(0, viewport - thumbHeight), height: thumbHeight, visible: true });
      thumbShownAtRef.current = performance.now();
      if (!thumbFadeRef.current) thumbFadeRef.current = setTimeout(fadeThumb, THUMB_FADE_MS);
    },
    [fadeThumb, hideThumb],
  );

  const paginationMetrics = (m: Metrics): HistoryPaginationMetrics => {
    const metrics: HistoryPaginationMetrics = { scrollTop: m.y, viewportHeight: m.viewport, contentHeight: m.maxY + m.viewport };
    if (!onPhone()) return metrics;
    const lead = PHONE_HISTORY_LEAD_VIEWPORTS * m.viewport + speedRef.current.pxPerS * PHONE_HISTORY_LEAD_S;
    return { ...metrics, thresholdPx: Math.min(lead, PHONE_HISTORY_LEAD_MAX_VIEWPORTS * m.viewport) };
  };

  const attemptHistoryLoad = useCallback(
    (actionId: number, direction: HistoryScrollDirection, edge: "older" | "newer") => {
      const m = metricsRef.current;
      if (!m) return;
      const options = historyOptionsRef.current;
      const landing = landingRef.current;
      if (edge === "older" && landing) {
        if (m.maxY === landing.maxY && performance.now() < landing.until) return;
        landingRef.current = null;
      }
      const gate = edge === "older" ? paginationGateRef.current : newerPaginationGateRef.current;
      const load = edge === "older" ? options.onLoadOlder : options.onLoadNewer;
      const metrics = paginationMetrics(m);
      const decision = gate.consider(actionId, direction, metrics, {
        hasMore: (edge === "older" ? options.hasOlderEvents : options.hasNewerEvents) && Boolean(load),
        isLoading: options.isLoadingOlder || options.isLoadingNewer,
      });
      emitChatHistoryPaginationDebug({ type: "threshold-check", surface, detail: { source: "rune-scroll", actionId, direction, edge, ...metrics, ...decision, gate: gate.snapshot() } });
      if (!decision.request || !load) return;
      emitChatHistoryPaginationDebug({ type: "request", surface, detail: { source: "rune-scroll", actionId, edge, metrics } });
      settleLoad(
        load,
        () => gate.rejectRequest(),
        () => {
          if (gate === paginationGateRef.current || gate === newerPaginationGateRef.current) gate.settleRequest();
        },
      );
    },
    [surface],
  );

  /** Where the list stands against its end: what the composer, the jump button and the reply peek go by. */
  const noteEndState = useCallback((m: Metrics) => {
    const distFromEnd = Math.max(0, m.maxY - m.y);
    const atEnd = distFromEnd <= AT_END_PX;
    const nearBottom = atEnd || distFromEnd <= AT_BOTTOM_TOLERANCE_PX;
    chatAtEnd.current = nearBottom;
    // Not following and short of the end: what's below waits behind the jump button instead of moving the view.
    const showButton = distFromEnd > SCROLL_BUTTON_THRESHOLD || (!followRef.current && !atEnd);
    showScrollButtonRef.current = showButton;
    flags.set({ isAtBottom: atEnd, isNearBottom: nearBottom, showScrollButton: showButton || hasNewerEventsRef.current });
  }, [flags]);
  /** A phone's list has had time to reach the end it was rising to: where it stopped is where it stands. */
  const settleRise = useCallback(() => {
    risingTimerRef.current = null;
    const left = risingUntilRef.current - performance.now();
    if (left > 0) risingTimerRef.current = setTimeout(settleRise, left);
    else if (metricsRef.current) noteEndState(metricsRef.current);
  }, [noteEndState]);
  useEffect(() => () => { if (risingTimerRef.current !== null) clearTimeout(risingTimerRef.current); }, []);

  /**
   * A glide to the end a phone's list asks for on its own, never the reader's jump or send. It goes
   * only once the reports already on their way have been read (`HAND_GRACE_MS`), and not at all when
   * one of them says a finger moved the list, or the reader is scrolling: the reader's scroll wins
   * over any end a late report asked for. `follow`: the list follows its end again once it goes.
   */
  const endGlideRef = useRef<{ timer: ReturnType<typeof setTimeout>; follow: boolean } | null>(null);
  const glideToEndOnItsOwn = useCallback(
    (follow: boolean) => {
      const pending = endGlideRef.current;
      if (pending) {
        pending.follow ||= follow;
        return;
      }
      const askedAt = performance.now();
      const entry = {
        follow,
        timer: setTimeout(() => {
          endGlideRef.current = null;
          if (isUserScrollingRef.current || lastHandAtRef.current >= askedAt - HAND_GRACE_MS) return;
          if (entry.follow) setFollow(true);
          glideToEnd();
        }, HAND_GRACE_MS),
      };
      endGlideRef.current = entry;
    },
    [glideToEnd, setFollow],
  );
  useEffect(() => () => { if (endGlideRef.current) clearTimeout(endGlideRef.current.timer); }, []);

  // Content grew below a following list and the view stayed put: the engine let go of its end (the
  // reader nudged it a little up, still within `NEAR_END_PX`, so following held). It glides down to
  // the end, as the engine would have. A list that isn't following never moves here, however close.
  const keepFollowing = useCallback(
    (prev: Metrics, next: Metrics) => {
      const grew = next.maxY - prev.maxY;
      if (grew <= 0.5 || next.y - prev.y >= grew - 0.5) return;
      if (!followRef.current || prev.maxY - prev.y <= 0.5) return;
      // Stopped at the top of what came in unseen on purpose (ChatTimeline's `followStop`).
      if (isUserScrollingRef.current || hasNewerEventsRef.current || unseenHeldRef.current) return;
      if (onPhone()) {
        // A phone's list on its way to the end (a send's eased follow, rows gliding open as the
        // pinned end rises with them) is already going: the engine carries it, and `checkEnd` puts it
        // back should it stop short. Another glide asked for here would only race the reader's
        // finger. One keeping its place since the app went away stays where it is.
        if (performance.now() < programmaticUntilRef.current || keepRef.current) return;
        glideToEndOnItsOwn(false);
        return;
      }
      glideToEnd();
    },
    [glideToEnd, glideToEndOnItsOwn],
  );

  // The viewport grew taller (the composer below it shrank: dictation's bar went away, an attachment was
  // removed, the window grew) and the engine left the offset past the content's new end, showing a blank band
  // above the composer. Nothing else moves it back, so it glides to the end, as a reply landing would.
  const settleOverscrolledEnd = useCallback(
    (prev: Metrics, next: Metrics) => {
      if (next.viewport <= prev.viewport + 0.5 || next.y <= next.maxY + 0.5) return;
      if (isUserScrollingRef.current) return;
      // Past the end is at the end: the reader is there already, so following holds.
      if (onPhone()) return glideToEndOnItsOwn(true);
      setFollow(true);
      glideToEnd();
    },
    [glideToEnd, glideToEndOnItsOwn, setFollow],
  );

  // A phone's list follows its end, nobody is scrolling it, and yet once its rows have settled it
  // stands short of the end: the engine let go of the end without the reader leaving it (rows that
  // landed around an eased follow, a window trimmed or refilled above). A reader who never scrolled
  // away goes back to the latest. Only a hold at a reply's start (or the rest short it left) stays.
  const checkEnd = useCallback(() => {
    endCheckRef.current = null;
    const m = metricsRef.current;
    if (!m || !followRef.current || m.maxY - m.y <= AT_END_PX) return;
    if (isUserScrollingRef.current || hasNewerEventsRef.current || unseenHeldRef.current || restingShortRef.current) return;
    const quietFor = performance.now() - lastReportAtRef.current;
    if (quietFor < STILL_MS) {
      endCheckRef.current = setTimeout(checkEnd, STILL_MS - quietFor);
      return;
    }
    glideToEndOnItsOwn(false);
  }, [glideToEndOnItsOwn]);
  useEffect(() => () => { if (endCheckRef.current !== null) clearTimeout(endCheckRef.current); }, []);

  const handleScroll = useCallback(
    (pos?: ScrollPos) => {
      if (!pos) return;
      const now = performance.now();
      const phone = onPhone();
      lastReportAtRef.current = now;
      if (pos.byHand === true) lastHandAtRef.current = now;
      if (phone && document.visibilityState === "visible") {
        // A place noted before the list moved is no longer where the reader is: until the next is
        // noted, coming back keeps the offset instead.
        const was = metricsRef.current;
        if (was && Math.abs(pos.y - was.y) > 0.5) placeRef.current = null;
        notePlaceSoon();
      }
      if (pos.maxY - pos.y <= AT_END_PX) restingShortRef.current = false;
      else if (phone && unseenHeldRef.current) restingShortRef.current = true;
      const next: Metrics = { y: pos.y, maxY: pos.maxY, viewport: pos.viewport[1] };
      const prev = metricsRef.current;
      metricsRef.current = next;
      // The viewport shrank or grew under a phone's list that follows its end (the keyboard rising):
      // it stays on the latest message, frame by frame as the edge moves.
      if (phone && prev && pos.byHand !== true && Math.abs(next.viewport - prev.viewport) >= 0.5 && followRef.current && prev.maxY - prev.y <= AT_END_PX && next.maxY - next.y > AT_END_PX) {
        programmaticUntilRef.current = now + PROGRAMMATIC_MS;
        programmaticToEndRef.current = true;
        void engine().scroll.to(scrollId, "end", { animate: false });
      }
      // A phone's list rises to an end that grew under it (a sent message, a reply coming in) as the
      // rows' heights glide: until it is there those reports are the list's own movement, and it
      // still counts as on its end (no jump-to-latest button, no peek of the reply it is rising to).
      // A finger on it ends that: what the list does next (its coast) is the reader's too.
      if (phone && prev) {
        if (pos.byHand === true && Math.abs(next.y - prev.y) > 0.5) {
          programmaticUntilRef.current = 0;
          risingUntilRef.current = 0;
        } else if (next.maxY - prev.maxY > 0.5 && followRef.current) {
          programmaticUntilRef.current = now + PROGRAMMATIC_MS;
          programmaticToEndRef.current = true;
          risingUntilRef.current = now + PHONE_RISE_MS;
          if (risingTimerRef.current === null) risingTimerRef.current = setTimeout(settleRise, PHONE_RISE_MS);
        }
      }
      const distFromEnd = Math.max(0, next.maxY - next.y);
      const atEnd = distFromEnd <= AT_END_PX;
      if (prev) {
        const raw = next.y - prev.y;
        const shifted = next.maxY - prev.maxY;
        let moved = raw;
        let byContent = Math.abs(raw - shifted) < 0.5 && shifted !== 0;
        if (phone) {
          // The offset moves with the scroll, and with content that lands above what shows (earlier
          // messages, rows above measuring), which the list holds its place through. Of the two
          // readings of a report whose content changed size (it grew above, or below), the scroll's
          // own movement is the one that goes on as it was going.
          const speed = speedRef.current;
          const going = now - speed.at < SPEED_PAUSE_MS;
          const expected = going ? speed.last : 0;
          moved = shifted !== 0 && Math.abs(raw - shifted - expected) < Math.abs(raw - expected) ? raw - shifted : raw;
          if (!going) {
            speed.from = now;
            speed.travelled = 0;
            speed.pxPerS = 0;
          }
          speed.travelled += Math.abs(moved);
          if (now - speed.from >= SPEED_WINDOW_MS) {
            speed.pxPerS = (speed.travelled / (now - speed.from)) * 1000;
            speed.from = now;
            speed.travelled = 0;
          }
          speed.last = moved;
          speed.at = now;
          byContent = Math.abs(moved) < 0.5 && shifted !== 0;
        }
        // A viewport that changed height (the composer below it grew or shrank) moved it, not the hand.
        const resized = Math.abs(next.viewport - prev.viewport) > 0.5;
        const ours = now <= programmaticUntilRef.current && !(programmaticToEndRef.current && moved < 0);
        const byUser = !byContent && !resized && Math.abs(moved) > 0.5 && !ours;
        if (raw !== 0 || shifted !== 0) updateThumb(next);
        // Only the engine's word that a wheel or finger moved it (`byHand`) takes a hold back: its own
        // eased follow reads as the hand's to the heuristic below.
        if (pos.byHand) releaseHold(atEnd && !hasNewerEventsRef.current);
        if (byUser) {
          programmaticUntilRef.current = 0;
          keepRef.current = false;
          noteManualScroll();
          jumpToLatestPendingRef.current = false;
          const direction: HistoryScrollDirection = moved < 0 ? "up" : "down";
          const g = gestureRef.current;
          const gesture = g && g.direction === direction && now - g.at <= GESTURE_IDLE_MS ? g : { id: ++actionIdRef.current, direction, at: now };
          gesture.at = now;
          gestureRef.current = gesture;
          // The gate's only user-driven transitions: up past the near-end distance lets go, back at the end follows.
          if (direction === "up" && distFromEnd > NEAR_END_PX) setFollow(false);
          if (atEnd && !hasNewerEventsRef.current) setFollow(true);
          attemptHistoryLoad(gesture.id, direction, direction === "up" ? "older" : "newer");
        }
      }
      if (!(phone && now < risingUntilRef.current)) noteEndState(next);
      if (prev) keepFollowing(prev, next);
      if (prev) settleOverscrolledEnd(prev, next);
      if (phone && followRef.current && next.maxY - next.y > AT_END_PX && endCheckRef.current === null) endCheckRef.current = setTimeout(checkEnd, END_SETTLE_MS);
    },
    [attemptHistoryLoad, checkEnd, keepFollowing, noteEndState, noteManualScroll, notePlaceSoon, releaseHold, scrollId, setFollow, settleOverscrolledEnd, settleRise, updateThumb],
  );

  const markProgrammatic = (toEnd = false) => {
    programmaticUntilRef.current = performance.now() + PROGRAMMATIC_MS;
    programmaticToEndRef.current = toEnd;
  };

  const listRef = useMemo(() => {
    const ref: ChatListRef = {
      getState: () => {
        const m = metricsRef.current ?? { y: 0, maxY: 0, viewport: 0 };
        return { scroll: m.y, scrollLength: m.viewport, contentLength: m.maxY + m.viewport, isAtEnd: m.maxY - m.y <= AT_END_PX };
      },
      scrollToEnd: async ({ animated = true } = {}) => {
        markProgrammatic(true);
        // A phone's jump to latest lands as quickly as UIKit's animated scroll does.
        await engine().scroll.to(scrollId, "end", { animate: animated, ...(onPhone() ? { spring: PHONE_JUMP_SPRING } : {}) });
      },
      // The overlay scrollbar's drag (and the welcome chat's start): the hand's scroll, so its motion goes
      // through the gate like a wheel's: dragged up past the near-end distance lets go, to the end follows.
      scrollToOffset: async ({ offset, animated = false }: { offset: number; animated?: boolean }) => {
        releaseHold(false);
        await engine().scroll.to(scrollId, offset, { animate: animated });
      },
      // Jumping to a message is reading there: the list stops following its end.
      scrollToKey: (key: string, viewPosition = 0.2) => {
        releaseHold();
        setFollow(false);
        markProgrammatic();
        void engine().scroll.toKey(scrollId, key, (metricsRef.current?.viewport ?? 0) * viewPosition);
      },
      getScrollableNode: () => null,
    };
    return { current: ref as ChatListRef | null };
  }, [releaseHold, scrollId, setFollow]);

  const dataKey = paginationKey ?? undefined;
  const dataKeyRef = useRef(dataKey);
  dataKeyRef.current = dataKey;
  const [placedDataKey, setPlacedDataKey] = useState<string | undefined>();
  const handleListReady = useCallback(() => setPlacedDataKey(dataKeyRef.current), []);

  // Newer history still to load counts as content below: the jump button shows.
  useEffect(() => {
    hasNewerEventsRef.current = hasNewerEvents;
    flags.set({ showScrollButton: showScrollButtonRef.current || hasNewerEvents });
  }, [flags, hasNewerEvents]);

  const glideTo = useCallback(
    (y: number) => {
      setFollow(false);
      programmaticUntilRef.current = performance.now() + PROGRAMMATIC_MS;
      programmaticToEndRef.current = false;
      void engine().scroll.to(scrollId, Math.max(0, y), { animate: true });
    },
    [scrollId, setFollow],
  );

  // A jump past the end lands at the end, and lands at rest where the box doesn't stick to it: the
  // engine keeps a viewport pinned after `stickBottom` turns off until something moves it.
  const restAtEnd = useCallback(async () => {
    setFollow(false);
    programmaticUntilRef.current = performance.now() + PROGRAMMATIC_MS;
    programmaticToEndRef.current = false;
    await engine().scroll.to(scrollId, Number.MAX_SAFE_INTEGER, { animate: false });
  }, [scrollId, setFollow]);

  // The engine pins a viewport landing at its end only while its box sticks there, so the request
  // goes once the follow has reached the box (`stickBottom`), a frame later.
  // A phone keeping its place across the background stays there: only the reader lets go of it.
  const followEnd = useCallback(() => {
    if (keepRef.current) return;
    setFollow(true);
    requestAnimationFrame(() => {
      if (followRef.current) glideToEnd();
    });
  }, [glideToEnd, setFollow]);

  const [atBottom] = useState(() => {
    let value = true;
    const listeners = new Set<() => void>();
    return {
      get: () => value,
      set: (next: boolean) => {
        if (next === value) return;
        value = next;
        for (const listener of listeners) listener();
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  });

  const list = useMemo<ChatListBinding>(
    () => ({ ref: listRef, dataKey, onScroll: handleScroll, onReady: handleListReady, scrollId, flags, onViewport: handleScroll, unseenHeld: unseenHeldRef, released, jumpingToLatest: jumpToLatestPendingRef, glideTo, restAtEnd, followEnd, onAtBottom: atBottom.set, atBottom, letGoOfPlace, rowsInView: rowsInViewRef, indicatorRoom }),
    [atBottom, dataKey, flags, followEnd, glideTo, handleListReady, handleScroll, indicatorRoom, letGoOfPlace, listRef, released, restAtEnd, scrollId],
  );

  const scrollToBottom = useCallback(
    (behavior: "instant" | "smooth" = "smooth") => {
      releaseHold();
      setFollow(true);
      const history = historyOptionsRef.current;
      if (history.hasNewerEvents) {
        if (!history.onLoadLatest) return;
        jumpToLatestPendingRef.current = true;
        settleLoad(history.onLoadLatest, () => {
          jumpToLatestPendingRef.current = false;
        });
        return;
      }
      void listRef.current?.scrollToEnd({ animated: behavior !== "instant" });
    },
    [listRef, releaseHold, setFollow],
  );

  const getIsFollowing = useCallback(() => followRef.current, []);
  const distanceFromBottom = () => {
    const m = metricsRef.current;
    return m ? Math.max(0, m.maxY - m.y) : null;
  };
  // Resting where a stop at what came in unseen left it is still the list's own place, not the reader's.
  const getShouldFollowSend = useCallback(() => {
    if (followRef.current || unseenHeldRef.current || restingShortRef.current) return true;
    // A phone back from the background stopped following wherever it was: a send from at or
    // near the end still goes down with it.
    if (!onPhone()) return false;
    const d = distanceFromBottom();
    return d !== null && shouldFollowSend({ distanceFromBottomPx: d, isFollowingLatest: false });
  }, []);
  const getIsEffectivelyAtBottom = useCallback(() => {
    const d = distanceFromBottom();
    return d === null ? flags.get().isNearBottom : d <= AT_BOTTOM_TOLERANCE_PX;
  }, [flags]);

  useEffect(
    () => () => {
      if (thumbFadeRef.current) clearTimeout(thumbFadeRef.current);
      if (manualScrollTimerRef.current) clearTimeout(manualScrollTimerRef.current);
    },
    [],
  );

  // A phone's list too short to scroll far (its newest records were mostly a turn's hidden work)
  // gets its earlier messages before anyone scrolls, so the first swipe up has somewhere to go. Once
  // it has read back what it needs (or all there is), that history is held: the phone's bound on its
  // history (use-phone-history-bound) letting it go again would leave the list as short as before,
  // and the two would read back and let go of the same pages for as long as the chat stayed open.
  useEffect(() => {
    if (!onPhone() || isLoadingOlder || isLoadingNewer) return;
    const check = () => {
      const m = metricsRef.current;
      const { onLoadOlder: load, onHoldHistory: hold } = historyOptionsRef.current;
      if (!m || m.viewport <= 0) return;
      const fill = fillRef.current;
      const content = m.maxY + m.viewport;
      if (content < PHONE_HISTORY_MIN_VIEWPORTS * m.viewport && hasOlderEvents && load) {
        if (content > fill.content + 1) fill.tries = 0;
        if (fill.tries < PHONE_HISTORY_FILL_TRIES) {
          fill.tries += 1;
          fill.content = content;
          fill.readBack = true;
          settleLoad(load, () => {});
          return;
        }
      }
      if (!fill.readBack) return;
      fill.readBack = false;
      hold?.();
    };
    // The list reports its size a frame or two after its rows change.
    const timer = setTimeout(check, 250);
    return () => clearTimeout(timer);
  }, [hasOlderEvents, isLoadingNewer, isLoadingOlder, paginationKey]);

  useEffect(() => {
    if (onPhone() && wasLoadingOlderRef.current && !isLoadingOlder && metricsRef.current) {
      landingRef.current = { maxY: metricsRef.current.maxY, until: performance.now() + HISTORY_LANDING_MS };
    }
    wasLoadingOlderRef.current = isLoadingOlder;
    paginationGateRef.current.syncGuards({ hasMore: hasOlderEvents, isLoading: isLoadingOlder });
    newerPaginationGateRef.current.syncGuards({ hasMore: hasNewerEvents, isLoading: isLoadingNewer });
    if (jumpToLatestPendingRef.current && hasNewerEvents && !isLoadingOlder && !isLoadingNewer) {
      settleLoad(historyOptionsRef.current.onLoadLatest, () => {
        jumpToLatestPendingRef.current = false;
      });
    }
    if (jumpToLatestPendingRef.current && !hasNewerEvents && !isLoadingNewer) {
      jumpToLatestPendingRef.current = false;
      void listRef.current?.scrollToEnd({ animated: false });
    }
  }, [listRef, hasNewerEvents, hasOlderEvents, isLoadingNewer, isLoadingOlder]);

  const releaseFollow = useCallback(() => {
    setFollow(false);
  }, [setFollow]);

  // A send goes down with the person when `getShouldFollowSend()` (the gate) said so as it was sent,
  // or the chat held only Stella's welcome; one reading higher up stays put.
  const followAfterSend = useCallback(() => {
    restingShortRef.current = false;
    setFollow(true);
    glideToEnd();
  }, [glideToEnd, setFollow]);

  return {
    list,
    listRef,
    isPlacingInitialScroll: placedDataKey !== dataKey,
    flags,
    noteManualScroll,
    scrollToBottom,
    releaseFollow,
    followAfterSend,
    getIsFollowing,
    getShouldFollowSend,
    getIsEffectivelyAtBottom,
    thumbRef: setThumbRef as unknown as (el: HTMLDivElement | null) => void,
  };
}
