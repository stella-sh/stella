import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createChatScrollFlags, type ChatScrollFlagStore } from "@/features/chat/chat-scroll-flags";
import { AT_BOTTOM_TOLERANCE_PX, NEAR_END_PX } from "@/shell/chat-follow-target";
import {
  ChatHistoryPaginationGate,
  emitChatHistoryPaginationDebug,
  type HistoryPaginationMetrics,
  type HistoryScrollDirection,
} from "@/shell/chat-history-pagination";
import type { ScrollPos } from "../rune";

import { rune as engine } from "./engine";


const SCROLL_BUTTON_THRESHOLD = 180;
const THUMB_MIN_HEIGHT = 24;
const THUMB_FADE_MS = 1200;
const MANUAL_SCROLL_SETTLE_MS = 140;
const GESTURE_IDLE_MS = 160;
const PROGRAMMATIC_MS = 700;
/** Within this of the end, a reader's own scroll counts as being back at the latest message. */
const AT_END_PX = 2;

let nextListId = 0;

/**
 * Each chat's follow gate, by its `paginationKey`, outliving the hook. A live UI swap re-runs this module
 * and remounts the chat while the engine keeps the reader's place; a gate that came back on there pinned
 * the next reply's commit to the end and threw a reader far up the history to the bottom. On `globalThis`
 * because the swap replaces this module's own state too.
 */
const followMemory: Map<string, boolean> = ((globalThis as { __stellaChatFollow?: Map<string, boolean> }).__stellaChatFollow ??= new Map());
const rememberedFollow = (key: string | null): boolean => (key == null ? true : followMemory.get(key) ?? true);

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
  paginationKey = null,
  surface = "full",
}: ChatScrollManagementOptions = {}) {
  const [scrollId] = useState(() => `chat-scroll-${++nextListId}`);
  const metricsRef = useRef<Metrics | null>(null);
  const paginationGateRef = useRef(new ChatHistoryPaginationGate());
  const newerPaginationGateRef = useRef(new ChatHistoryPaginationGate("end"));
  const jumpToLatestPendingRef = useRef(false);
  const historyOptionsRef = useRef({ hasOlderEvents, isLoadingOlder, onLoadOlder, hasNewerEvents, isLoadingNewer, onLoadNewer, onLoadLatest });
  historyOptionsRef.current = { hasOlderEvents, isLoadingOlder, onLoadOlder, hasNewerEvents, isLoadingNewer, onLoadNewer, onLoadLatest };

  // Flags flip while the user scrolls: a store, so whoever holds this hook doesn't render with them.
  const [flags] = useState(() => {
    const store = createChatScrollFlags();
    store.set({ isFollowingLatest: rememberedFollow(paginationKey) });
    return store;
  });
  const hasNewerEventsRef = useRef(hasNewerEvents);
  const unseenHeldRef = useRef(false);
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

  const setFollow = useCallback((following: boolean) => {
    const key = followKeyRef.current;
    if (key != null) followMemory.set(key, following);
    if (followRef.current === following) return;
    followRef.current = following;
    flags.set({ isFollowingLatest: following });
  }, [flags]);
  // The reader navigated: a hold at what came in unseen is theirs to leave. `following` is where they
  // left it (at the end, the list follows it again; anywhere else, it stays where they are).
  const releaseHold = useCallback((following?: boolean) => {
    if (!unseenHeldRef.current) return;
    unseenHeldRef.current = false;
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
    paginationGateRef.current = new ChatHistoryPaginationGate();
    newerPaginationGateRef.current = new ChatHistoryPaginationGate("end");
    jumpToLatestPendingRef.current = false;
    metricsRef.current = null;
    // Another chat opens at its latest message. The same chat mounting again keeps its gate.
    if (followKeyRef.current === paginationKey) return;
    followKeyRef.current = paginationKey;
    setFollow(true);
  }, [paginationKey, setFollow]);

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

  const paginationMetrics = (m: Metrics): HistoryPaginationMetrics => ({ scrollTop: m.y, viewportHeight: m.viewport, contentHeight: m.maxY + m.viewport });

  const attemptHistoryLoad = useCallback(
    (actionId: number, direction: HistoryScrollDirection, edge: "older" | "newer") => {
      const m = metricsRef.current;
      if (!m) return;
      const options = historyOptionsRef.current;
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
      glideToEnd();
    },
    [glideToEnd],
  );

  // The viewport grew taller (the composer below it shrank: dictation's bar went away, an attachment was
  // removed, the window grew) and the engine left the offset past the content's new end, showing a blank band
  // above the composer. Nothing else moves it back, so it glides to the end, as a reply landing would.
  const settleOverscrolledEnd = useCallback(
    (prev: Metrics, next: Metrics) => {
      if (next.viewport <= prev.viewport + 0.5 || next.y <= next.maxY + 0.5) return;
      if (isUserScrollingRef.current) return;
      // Past the end is at the end: the reader is there already, so following holds.
      setFollow(true);
      glideToEnd();
    },
    [glideToEnd, setFollow],
  );

  const handleScroll = useCallback(
    (pos?: ScrollPos) => {
      if (!pos) return;
      const next: Metrics = { y: pos.y, maxY: pos.maxY, viewport: pos.viewport[1] };
      const prev = metricsRef.current;
      metricsRef.current = next;
      const distFromEnd = Math.max(0, next.maxY - next.y);
      const atEnd = distFromEnd <= AT_END_PX;
      const nearBottom = atEnd || distFromEnd <= AT_BOTTOM_TOLERANCE_PX;
      if (prev) {
        const moved = next.y - prev.y;
        const shifted = next.maxY - prev.maxY;
        const byContent = Math.abs(moved - shifted) < 0.5 && shifted !== 0;
        // A viewport that changed height (the composer below it grew or shrank) moved it, not the hand.
        const resized = Math.abs(next.viewport - prev.viewport) > 0.5;
        const ours = performance.now() <= programmaticUntilRef.current && !(programmaticToEndRef.current && moved < 0);
        const byUser = !byContent && !resized && Math.abs(moved) > 0.5 && !ours;
        if (moved !== 0 || shifted !== 0) updateThumb(next);
        // Only the engine's word that a wheel or finger moved it (`byHand`) takes a hold back: its own
        // eased follow reads as the hand's to the heuristic below.
        if (pos.byHand) releaseHold(atEnd && !hasNewerEventsRef.current);
        if (byUser) {
          programmaticUntilRef.current = 0;
          noteManualScroll();
          jumpToLatestPendingRef.current = false;
          const direction: HistoryScrollDirection = moved < 0 ? "up" : "down";
          const now = performance.now();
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
      // Not following and short of the end: what's below waits behind the jump button instead of moving the view.
      const showButton = distFromEnd > SCROLL_BUTTON_THRESHOLD || (!followRef.current && !atEnd);
      showScrollButtonRef.current = showButton;
      flags.set({ isAtBottom: atEnd, isNearBottom: nearBottom, showScrollButton: showButton || hasNewerEventsRef.current });
      if (prev) keepFollowing(prev, next);
      if (prev) settleOverscrolledEnd(prev, next);
    },
    [attemptHistoryLoad, flags, keepFollowing, noteManualScroll, releaseHold, setFollow, settleOverscrolledEnd, updateThumb],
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
        await engine().scroll.to(scrollId, "end", { animate: animated });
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
  const followEnd = useCallback(() => {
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
    () => ({ ref: listRef, dataKey, onScroll: handleScroll, onReady: handleListReady, scrollId, flags, onViewport: handleScroll, unseenHeld: unseenHeldRef, released, jumpingToLatest: jumpToLatestPendingRef, glideTo, restAtEnd, followEnd, onAtBottom: atBottom.set, atBottom }),
    [atBottom, dataKey, flags, followEnd, glideTo, handleListReady, handleScroll, listRef, released, restAtEnd, scrollId],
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
  const getShouldFollowSend = useCallback(() => followRef.current || unseenHeldRef.current, []);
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

  useEffect(() => {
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
