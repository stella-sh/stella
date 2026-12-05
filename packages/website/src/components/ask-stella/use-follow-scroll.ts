"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { APP_TIMING } from "@/components/stella-demo/app-timing.generated";

const FOLLOW_LERP = APP_TIMING.followLerp;
const NEAR_END_PX = 64;
const AT_END_PX = 4;
const JUMP_BUTTON_PX = 180;
const GLIDE_REACH = 2;

const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

export type FollowScroll = {
  showJump: boolean;
  jumpToEnd: () => void;
  noteSend: () => void;
  snapToEnd: () => void;
};

export function useFollowScroll(scroller: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>): FollowScroll {
  const follow = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const api = useRef<{ glide: () => void; snap: () => void; noteSend: () => void } | null>(null);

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
    const noteSend = () => {
      const distance = max() - el.scrollTop;
      if (distance <= NEAR_END_PX || (follow.current && distance <= 300)) follow.current = true;
    };
    api.current = { glide, snap, noteSend };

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
        follow.current = false;
        stop();
      }
      lastTop = top;
      report();
    };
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
      if (y > touchY + 2) {
        stop();
        if (max() - el.scrollTop > NEAR_END_PX) follow.current = false;
      }
    };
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
  const noteSend = useCallback(() => api.current?.noteSend(), []);
  const snapToEnd = useCallback(() => {
    follow.current = true;
    api.current?.snap();
  }, []);
  return { showJump, jumpToEnd, noteSend, snapToEnd };
}