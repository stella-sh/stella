import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createChatScrollFlags, type ChatScrollFlagStore } from "@/features/chat/chat-scroll-flags";
import { AT_BOTTOM_TOLERANCE_PX, NEAR_END_PX, SEND_FOLLOW_THRESHOLD_PX } from "@/shell/chat-follow-target";
import {
  ChatHistoryPaginationGate,
  emitChatHistoryPaginationDebug,
  type HistoryPaginationMetrics,
  type HistoryScrollDirection,
} from "@/shell/chat-history-pagination";
import type { ScrollPos } from "../rune";
import { COMPOSER_DOCK_REACH } from "../shell/dock/composer-dock-metrics";

import { rune as engine } from "./engine";


const SCROLL_BUTTON_THRESHOLD = 180;
const THUMB_MIN_HEIGHT = 24;
const THUMB_FADE_MS = 1200;
const MANUAL_SCROLL_SETTLE_MS = 140;
const GESTURE_IDLE_MS = 160;
const PROGRAMMATIC_MS = 700;
const AT_END_PX = 2;
/** A card folding open or shut in the chat has landed by then. */
const FOLD_SETTLE_MS = 1_800;

const followMemory: Map<string, boolean> = ((globalThis as { __stellaChatFollow?: Map<string, boolean> }).__stellaChatFollow ??= new Map());
const rememberedFollow = (key: string | null): boolean => (key == null ? true : followMemory.get(key) ?? true);

export type ChatScrollThumb = { top: number; height: number; visible: boolean };
export type ChatScrollThumbHandle = (thumb: ChatScrollThumb) => void;

export type ChatListRef = {
  getState: () => { scroll: number; scrollLength: number; contentLength: number; isAtEnd: boolean };
  scrollToEnd: (options?: { animated?: boolean }) => Promise<void>;
  scrollToOffset: (options: { offset: number; animated?: boolean }) => Promise<void>;
  scrollToKey: (key: string, viewPosition?: number) => void;
  getScrollableNode: () => null;
};

export type ScrollEdgePos = ScrollPos & {
  handStart?: boolean;
  userAway?: boolean;
  nearTop?: boolean;
  nearBottom?: boolean;
  overscrolledEnd?: boolean;
  first?: boolean;
};

const HAS_SCROLL_EDGE =
  typeof process !== "undefined" &&
  (process.env.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/).includes("scroll-edge");

export type ChatListBinding = {
  ref: { current: ChatListRef | null };
  dataKey: string | undefined;
  onScroll?: (pos?: ScrollPos) => void;
  onScrollEdge?: (pos: ScrollEdgePos) => void;
  onFarFromBottom?: (far: boolean) => void;
  farFromBottom?: number;
  onReady: () => void;
  scrollId: string;
  flags: ChatScrollFlagStore;
  onViewport: (pos: ScrollPos) => void;
  unseenHeld: { current: boolean };
  rowsHidden: { set: (older: boolean, newer: boolean) => void };
  released: { subscribe: (listener: () => void) => () => void };
  jumpingToLatest: { current: boolean };
  glideTo: (y: number) => void;
  restAtEnd: () => Promise<void>;
  followEnd: () => void;
  /** A card in the chat is about to fold open or shut: its header stays where it was pressed. */
  holdForFold: (headerId: string) => void;
  /** Where the chat's content ends and where its viewport does, as drawn. */
  onContentEnd: (end: number, viewportEnd: number) => void;
  onAtBottom: (atBottom: boolean) => void;
  atBottom: { get: () => boolean; subscribe: (listener: () => void) => () => void };
};

type ChatScrollManagementOptions = {
  hasOlderEvents?: boolean;
  isLoadingOlder?: boolean;
  onLoadOlder?: () => boolean | void | Promise<boolean>;
  hasNewerEvents?: boolean;
  isLoadingNewer?: boolean;
  onLoadNewer?: () => boolean | void | Promise<boolean>;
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
  const scrollId = `chat-scroll-${surface}-${useId()}`;
  const metricsRef = useRef<Metrics | null>(null);
  const paginationGateRef = useRef(new ChatHistoryPaginationGate());
  const newerPaginationGateRef = useRef(new ChatHistoryPaginationGate("end"));
  const jumpToLatestPendingRef = useRef(false);
  const historyOptionsRef = useRef({ hasOlderEvents, isLoadingOlder, onLoadOlder, hasNewerEvents, isLoadingNewer, onLoadNewer, onLoadLatest });
  historyOptionsRef.current = { hasOlderEvents, isLoadingOlder, onLoadOlder, hasNewerEvents, isLoadingNewer, onLoadNewer, onLoadLatest };

  const [flags] = useState(() => {
    const store = createChatScrollFlags();
    store.set({ isFollowingLatest: rememberedFollow(paginationKey) });
    return store;
  });
  const hasNewerEventsRef = useRef(hasNewerEvents);
  const unseenHeldRef = useRef(false);
  const rowsHiddenRef = useRef({ older: false, newer: false });
  const heldIntentRef = useRef<{ actionId: number; direction: HistoryScrollDirection; edge: "older" | "newer" } | null>(null);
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
  const endBelowComposerRef = useRef(false);
  const isUserScrollingRef = useRef(false);
  const manualScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const followRef = useRef(rememberedFollow(paginationKey));
  const followKeyRef = useRef(paginationKey);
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
  const releaseHold = useCallback((following?: boolean) => {
    if (!unseenHeldRef.current) return;
    unseenHeldRef.current = false;
    if (following !== undefined) setFollow(following);
    for (const listener of releaseListeners) listener();
  }, [releaseListeners, setFollow]);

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
    if (followKeyRef.current === paginationKey) return;
    followKeyRef.current = paginationKey;
    endBelowComposerRef.current = false;
    flags.set({ isUnderDock: false });
    setFollow(true);
  }, [flags, paginationKey, setFollow]);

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
      if (rowsHiddenRef.current[edge]) {
        heldIntentRef.current = { actionId, direction, edge };
        emitChatHistoryPaginationDebug({ type: "threshold-check", surface, detail: { source: "rune-scroll", actionId, direction, edge, ...metrics, reason: "rows-revealing" } });
        return;
      }
      if (heldIntentRef.current?.edge === edge) heldIntentRef.current = null;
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

  const rowsHidden = useMemo(
    () => ({
      set: (older: boolean, newer: boolean) => {
        rowsHiddenRef.current = { older, newer };
        const held = heldIntentRef.current;
        if (!held || rowsHiddenRef.current[held.edge]) return;
        heldIntentRef.current = null;
        queueMicrotask(() => attemptHistoryLoad(held.actionId, held.direction, held.edge));
      },
    }),
    [attemptHistoryLoad],
  );

  const keepFollowing = useCallback(
    (prev: Metrics, next: Metrics) => {
      const grew = next.maxY - prev.maxY;
      if (grew <= 0.5 || next.y - prev.y >= grew - 0.5) return;
      if (!followRef.current || prev.maxY - prev.y <= 0.5) return;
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
        const resized = Math.abs(next.viewport - prev.viewport) > 0.5;
        const ours = performance.now() <= programmaticUntilRef.current && !(programmaticToEndRef.current && moved < 0);
        const byUser = !byContent && !resized && Math.abs(moved) > 0.5 && !ours;
        if (moved !== 0 || shifted !== 0) updateThumb(next);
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
          if (direction === "up" && distFromEnd > NEAR_END_PX) setFollow(false);
          if (atEnd && !hasNewerEventsRef.current) setFollow(true);
          attemptHistoryLoad(gesture.id, direction, direction === "up" ? "older" : "newer");
        }
      }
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
      scrollToOffset: async ({ offset, animated = false }: { offset: number; animated?: boolean }) => {
        releaseHold(false);
        await engine().scroll.to(scrollId, offset, { animate: animated });
      },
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

  // Opening a card is reading it, so the chat stops following its end (which would carry the header off the top) for
  // as long as the card keeps the end out of view; once it has landed with the end showing, the chat follows again.
  const foldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdForFold = useCallback(
    (headerId: string) => {
      setFollow(false);
      void engine().scroll.keepOnScreen(headerId);
      if (foldTimerRef.current) clearTimeout(foldTimerRef.current);
      foldTimerRef.current = setTimeout(() => {
        foldTimerRef.current = null;
        if (atBottom.get() && !hasNewerEventsRef.current) setFollow(true);
      }, FOLD_SETTLE_MS);
    },
    [atBottom, setFollow],
  );

  // A reply the view follows to the end slides up past the dock row on its way: the view counts as at the bottom
  // all along, and the row stays bare. One too long to follow turns that off as the view comes to rest above its end.
  const syncUnderDock = useCallback(() => flags.set({ isUnderDock: endBelowComposerRef.current && !flags.get().isAtBottom }), [flags]);
  const handleContentEnd = useCallback(
    (end: number, viewportEnd: number) => {
      endBelowComposerRef.current = end > viewportEnd - COMPOSER_DOCK_REACH + 0.5;
      syncUnderDock();
    },
    [syncUnderDock],
  );

  const farFromBottomRef = useRef(false);
  const handleAtBottom = useCallback(
    (isAt: boolean) => {
      atBottom.set(isAt);
      if (!HAS_SCROLL_EDGE) return;
      if (isAt && !hasNewerEventsRef.current) setFollow(true);
      const showButton = farFromBottomRef.current || (!followRef.current && !isAt);
      showScrollButtonRef.current = showButton;
      flags.set({ isAtBottom: isAt, isNearBottom: isAt || !farFromBottomRef.current, showScrollButton: showButton || hasNewerEventsRef.current });
      syncUnderDock();
    },
    [atBottom, flags, setFollow, syncUnderDock],
  );
  const handleFarFromBottom = useCallback(
    (far: boolean) => {
      farFromBottomRef.current = far;
      const isAt = atBottom.get();
      const showButton = far || (!followRef.current && !isAt);
      showScrollButtonRef.current = showButton;
      flags.set({ isNearBottom: isAt || !far, showScrollButton: showButton || hasNewerEventsRef.current });
    },
    [atBottom, flags],
  );
  const handleScrollEdge = useCallback(
    (ev: ScrollEdgePos) => {
      const next: Metrics = { y: ev.y, maxY: ev.maxY, viewport: ev.viewport[1] };
      metricsRef.current = next;
      const distFromEnd = Math.max(0, next.maxY - next.y);
      const atEnd = distFromEnd <= AT_END_PX;
      if (ev.byHand) releaseHold(atEnd && !hasNewerEventsRef.current);
      if (ev.handStart) {
        programmaticUntilRef.current = 0;
        noteManualScroll();
        jumpToLatestPendingRef.current = false;
      }
      if (ev.userAway) {
        setFollow(false);
        const showButton = true;
        showScrollButtonRef.current = showButton;
        flags.set({ isAtBottom: false, showScrollButton: true });
      }
      if (ev.nearTop) {
        const id = ++actionIdRef.current;
        attemptHistoryLoad(id, "up", "older");
      }
      if (ev.nearBottom) {
        const id = ++actionIdRef.current;
        attemptHistoryLoad(id, "down", "newer");
      }
      if (ev.overscrolledEnd && !isUserScrollingRef.current) {
        setFollow(true);
        glideToEnd();
      }
    },
    [attemptHistoryLoad, flags, glideToEnd, noteManualScroll, releaseHold, setFollow],
  );

  const list = useMemo<ChatListBinding>(
    () => ({
      ref: listRef,
      dataKey,
      ...(HAS_SCROLL_EDGE ? { onScrollEdge: handleScrollEdge, onFarFromBottom: handleFarFromBottom, farFromBottom: SCROLL_BUTTON_THRESHOLD } : { onScroll: handleScroll }),
      onReady: handleListReady,
      scrollId,
      flags,
      onViewport: handleScroll,
      unseenHeld: unseenHeldRef,
      rowsHidden,
      released,
      jumpingToLatest: jumpToLatestPendingRef,
      glideTo,
      restAtEnd,
      followEnd,
      holdForFold,
      onContentEnd: handleContentEnd,
      onAtBottom: handleAtBottom,
      atBottom,
    }),
    [atBottom, dataKey, flags, followEnd, glideTo, handleAtBottom, handleContentEnd, handleFarFromBottom, handleListReady, handleScroll, handleScrollEdge, holdForFold, listRef, released, restAtEnd, rowsHidden, scrollId],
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

  const followAfterSend = useCallback(() => {
    if (hasNewerEventsRef.current) return setFollow(false);
    if (atBottom.get()) return scrollToBottom();
    // The passive follow band is wider. Don't let it carry the reader with the new row.
    setFollow(false);
    // Edge reports only sample the start of a gesture. Ask for the actual offset before
    // the optimistic row is laid out, and ignore the answer if the reader moved on.
    const hand = manualScrollAtRef.current;
    void engine().scroll.state(scrollId).then((pos) => {
      if (hand !== manualScrollAtRef.current || dataKey !== dataKeyRef.current || hasNewerEventsRef.current) return;
      if (pos && pos.maxY - pos.y <= SEND_FOLLOW_THRESHOLD_PX) scrollToBottom();
    }).catch(() => {});
  }, [atBottom, dataKey, scrollId, scrollToBottom, setFollow]);

  const getIsFollowing = useCallback(() => followRef.current, []);
  const distanceFromBottom = () => {
    const m = metricsRef.current;
    return m ? Math.max(0, m.maxY - m.y) : null;
  };
  const getIsEffectivelyAtBottom = useCallback(() => {
    const d = distanceFromBottom();
    return d === null ? flags.get().isNearBottom : d <= AT_BOTTOM_TOLERANCE_PX;
  }, [flags]);

  useEffect(
    () => () => {
      if (thumbFadeRef.current) clearTimeout(thumbFadeRef.current);
      if (manualScrollTimerRef.current) clearTimeout(manualScrollTimerRef.current);
      if (foldTimerRef.current) clearTimeout(foldTimerRef.current);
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

  return {
    list,
    listRef,
    isPlacingInitialScroll: placedDataKey !== dataKey,
    flags,
    noteManualScroll,
    scrollToBottom,
    followAfterSend,
    releaseFollow,
    getIsFollowing,
    getIsEffectivelyAtBottom,
    thumbRef: setThumbRef as unknown as (el: HTMLDivElement | null) => void,
  };
}
