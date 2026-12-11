"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { APP_TIMING } from "@/components/stella-demo/app-timing.generated";

/**
 * The desktop chat's scrolling, on a DOM scroller (desktop-rune `use-chat-scroll-management` + the web host's
 * `wireScroll`):
 * - One gate, `follow`, answers "may the chat move to its end". It is on at open; the reader's own scroll up
 *   past `NEAR_END_PX` turns it off; only reaching the end again, the jump button or a send while near the end
 *   turn it back on.
 * - Content growing at the end (a sent bubble, the working indicator, a reply) glides a following view down,
 *   closing 12% of the gap each frame; farther than two viewports it cuts to two viewports first.
 * - A reader within `NEAR_END_PX` of the end (the latest line just out of view) is pulled down too; anyone
 *   farther up is reading, and nothing moves.
 * - A resized viewport (the composer growing, a phone keyboard) or reduced motion lands at the end at once.
 */

const FOLLOW_LERP = APP_TIMING.followLerp;
/** desktop-rune `chat-follow-target` NEAR_END_PX. */
const NEAR_END_PX = 64;
/** The web host's AT_BOTTOM_PX: this close counts as at the end. */
const AT_END_PX = 4;
/** desktop-rune SCROLL_BUTTON_THRESHOLD: farther than this, the jump-to-latest button shows. */
const JUMP_BUTTON_PX = 180;
/** The engine's GLIDE_REACH, in viewports. */
const GLIDE_REACH = 2;

const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

export type FollowScroll = {
  /** Whether the jump-to-latest button shows. */
  showJump: boolean;
  /** The jump button: follow again and glide to the end. */
  jumpToEnd: () => void;
  /** Before the person's own send: whether it takes the chat to its end (near it, or following). */
  noteSend: () => void;
  /** Land at the end with no glide (the chat opening, history loading in). */
  snapToEnd: () => void;
};

export function useFollowScroll(scroller: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>): FollowScroll {
  const follow = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const api = useRef<{ glide: () => void; snap: () => void } | null>(null);

  useEffect(() => {
    const el = scroller.current;
    const inner = content.current;
    if (!el || !inner) return;
    let frame = 0;
    let lastTop = el.scrollTop;
    let lastMax = el.scrollHeight - el.clientHeight;
    let viewH = el.clientHeight;
    let programmatic = false;
    let jump = false;

    const max = () => el.scrollHeight - el.clientHeight;
    const setTop = (top: number) => {
      const before = el.scrollTop;
      el.scrollTop = top;
      // Only a write that moved it fires a scroll event to swallow.
      if (el.scrollTop !== before) programmatic = true;
      lastTop = el.scrollTop;
    };
    const report = () => {
      const distance = max() - el.scrollTop;
      const next = !follow.current && distance > JUMP_BUTTON_PX;
      if (next !== jump) {
        jump = next;
        setShowJump(next);
      }
    };
    let lastStep: number | null = null;
    const stop = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      lastStep = null;
    };
    const step = () => {
      frame = 0;
      if (!follow.current) return void (lastStep = null);
      const end = max();
      const at = el.scrollTop;
      // Within a pixel, or the last step was too small to move it (scrollTop snaps to device pixels): land.
      if (end - at <= 1 || at === lastStep) {
        if (Math.abs(end - at) > 0.5) setTop(end);
        lastStep = null;
        lastMax = max();
        report();
        return;
      }
      lastStep = at;
      setTop(at + (end - at) * FOLLOW_LERP);
      frame = requestAnimationFrame(step);
    };
    const snap = () => {
      stop();
      setTop(max());
      lastMax = max();
      report();
    };
    const glide = () => {
      if (reducedMotion()) return snap();
      const end = max();
      const reach = GLIDE_REACH * el.clientHeight;
      if (end - el.scrollTop > reach) setTop(end - reach);
      if (!frame) frame = requestAnimationFrame(step);
    };
    api.current = { glide, snap };

    // Growth at the end, or the viewport resizing: once per frame, right before paint.
    const ro = new ResizeObserver(() => {
      const end = max();
      const resized = el.clientHeight !== viewH;
      viewH = el.clientHeight;
      const before = lastMax - el.scrollTop;
      lastMax = end;
      if (end - el.scrollTop <= 0.5) return report();
      if (!follow.current && before <= NEAR_END_PX) follow.current = true;
      if (follow.current) {
        if (resized && !frame) snap();
        else glide();
      }
      report();
    });
    ro.observe(el);
    ro.observe(inner);

    const onScroll = () => {
      const top = el.scrollTop;
      const distance = max() - top;
      if (programmatic) {
        programmatic = false;
      } else if (distance <= AT_END_PX) {
        follow.current = true;
      } else if (top < lastTop - 0.5 && distance > NEAR_END_PX) {
        // The reader's own scroll up, past the latest line: they're reading, so nothing moves them.
        follow.current = false;
        stop();
      }
      lastTop = top;
      report();
    };
    // A wheel or touch upward during a glide is the reader taking over.
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0 && frame) {
        stop();
        if (max() - el.scrollTop > NEAR_END_PX) follow.current = false;
      }
    };
    let touchY = 0;
    const onTouchStart = (event: TouchEvent) => {
      touchY = event.touches[0]?.clientY ?? 0;
    };
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY ?? touchY;
      // A finger moving down scrolls the content up: the reader takes over from any glide.
      if (y > touchY + 2) {
        stop();
        if (max() - el.scrollTop > NEAR_END_PX) follow.current = false;
      }
    };
    // A touch that ended still following (a tap, a nudge near the end) carries on to the end.
    const onTouchEnd = () => {
      if (follow.current && max() - el.scrollTop > 1) glide();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
      stop();
      ro.disconnect();
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      api.current = null;
    };
  }, [scroller, content]);

  const jumpToEnd = useCallback(() => {
    follow.current = true;
    setShowJump(false);
    api.current?.glide();
  }, []);
  const noteSend = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    // desktop-rune `shouldFollowSend`: near the end, or following the end (it may trail a reply still gliding in).
    const distance = el.scrollHeight - el.clientHeight - el.scrollTop;
    if (distance <= NEAR_END_PX || (follow.current && distance <= 300)) follow.current = true;
  }, [scroller]);
  const snapToEnd = useCallback(() => {
    follow.current = true;
    api.current?.snap();
  }, []);
  return { showJump, jumpToEnd, noteSend, snapToEnd };
}