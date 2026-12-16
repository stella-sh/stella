import { useCallback, useEffect, useRef, useState } from "react";
import type { HostElement } from "../../host/reconciler";
import type { Drag, Magnify } from "../../host/rune-jsx/props";

/** The closest a pinch or double press zooms a picture. */
export const ZOOM_MAX = 5;
const ZOOM_DOUBLE = 2.5;
export const ZOOM_GLIDE = { dur: 0.3, bounce: 0 };
/** Lands a change in the frame it's made (a finger's move), on that element alone. */
const AT_ONCE = { dur: 0 };
/** The picture's own `motion`: its decode scale changes in the frame the wrapper's does, whatever spring an ancestor has. */
export const PICTURE_MOTION = AT_ONCE;
export type ZoomView = { scale: number; x: number; y: number };
type Size = { w: number; h: number };
const FIT: ZoomView = { scale: 1, x: 0, y: 0 };

/** Keeps a zoomed image covering its middle: it can't be panned past its own edges. */
const clampPan = (v: ZoomView, image: Size | null): ZoomView => {
  if (!image || v.scale <= 1) return { ...v, x: 0, y: 0 };
  const mx = ((v.scale - 1) * image.w) / 2;
  const my = ((v.scale - 1) * image.h) / 2;
  return { scale: v.scale, x: Math.max(-mx, Math.min(mx, v.x)), y: Math.max(-my, Math.min(my, v.y)) };
};

/**
 * Pinch to zoom about the fingers while they pan it, pan a zoomed image with one finger, double-tap to zoom in and back (packages/mobile's image viewer).
 *
 * Nothing here re-renders while a finger moves. The zoom rides `wrap`, a box around the picture the
 * size of its frame, set straight on the engine (`HostElement.set`) for each move: a React render per
 * move (the viewer, its strip, its chrome) on a JIT-less phone left the picture a frame or two
 * behind the fingers, and every move also rebuilt the picture's element.
 *
 * Keep the active picture at a single decode scale: swapping its raster after each glide can
 * leave a frame with no pixels. Give the image `scale={ZOOM_MAX}`. The phone engine
 * decodes for the image's own scale (capped at its natural size and 4096 px); the wrapper divides
 * that scale back out. Only the wrapper changes during a zoom, including when it comes to rest.
 */
export function useImageZoom(resetKey: unknown) {
  // Whether the picture is in past its fit: the one thing a render needs (chrome hides, cursors, the pager).
  const [zoomed, setZoomed] = useState(false);
  const wrapEl = useRef<HostElement | null>(null);
  const frame = useRef<Size>({ w: 0, h: 0 });
  const image = useRef<Size | null>(null);
  // Where the picture is going (or stands): what a gesture starts from.
  const current = useRef<ZoomView>(FIT);
  const pinching = useRef(false);
  const panFrom = useRef<ZoomView | null>(null);
  const overflow = useRef(0);

  /** Draws `v` on the wrapper, at once (a finger's move) or gliding there. */
  const draw = useCallback((v: ZoomView, motion: { dur: number; bounce?: number }) => {
    current.current = v;
    wrapEl.current?.set({ scale: v.scale / ZOOM_MAX, x: v.x, y: v.y, motion });
    setZoomed(v.scale > 1);
  }, []);

  useEffect(() => {
    pinching.current = false;
    panFrom.current = null;
    pinchFrom.current = null;
    draw(FIT, AT_ONCE);
  }, [resetKey, draw]);

  const settle = (v: ZoomView) => {
    draw(v.scale <= 1.02 ? FIT : clampPan({ ...v, scale: Math.min(ZOOM_MAX, v.scale) }, image.current), ZOOM_GLIDE);
  };

  /** Where the pinch began: the view then, and the fingers' midpoint from the frame's middle. */
  const pinchFrom = useRef<{ view: ZoomView; fx: number; fy: number } | null>(null);
  const onMagnify = (m: Magnify) => {
    const fx = m.x - frame.current.w / 2;
    const fy = m.y - frame.current.h / 2;
    if (m.phase === "start" || !pinchFrom.current) {
      pinching.current = true;
      panFrom.current = null;
      pinchFrom.current = { view: current.current, fx, fy };
    }
    const from = pinchFrom.current;
    // packages/mobile's pinch: the point that began under the fingers stays under them, so
    // spreading zooms about them and moving them together pans, at the same time.
    const scale = Math.max(0.6, Math.min(ZOOM_MAX * 1.25, current.current.scale * (1 + m.delta)));
    const k = scale / from.view.scale;
    const next = { scale, x: fx - (from.fx - from.view.x) * k, y: fy - (from.fy - from.view.y) * k };
    if (m.wheel || m.phase === "end") {
      pinchFrom.current = null;
      pinching.current = false;
      settle(next);
    } else draw(next, AT_ONCE);
  };

  /** Pans a zoomed image; returns whether it took the drag (an image at its fit leaves it for swiping between files). */
  const onDrag = (d: Drag): boolean => {
    if (pinching.current) return true;
    if (d.phase === "start") {
      overflow.current = 0;
      panFrom.current = current.current.scale > 1 ? current.current : null;
      return Boolean(panFrom.current);
    }
    const from = panFrom.current;
    if (!from) return false;
    const next = clampPan({ scale: from.scale, x: from.x + d.dx, y: from.y + d.dy }, image.current);
    // How far the finger has gone on sideways past where the picture's edge stopped it.
    overflow.current = from.x + d.dx - next.x;
    if (d.phase === "end") {
      panFrom.current = null;
      settle(next);
    } else draw(next, AT_ONCE);
    return true;
  };

  /** Double tap: back to the fit, or in to `ZOOM_DOUBLE` about `at` (the frame's own points), the point staying under the finger. */
  const toggle = (at?: { x: number; y: number }) => {
    const v = current.current;
    if (v.scale > 1) draw(FIT, ZOOM_GLIDE);
    else {
      const fx = at ? at.x - frame.current.w / 2 : 0;
      const fy = at ? at.y - frame.current.h / 2 : 0;
      draw(clampPan({ scale: ZOOM_DOUBLE, x: fx * (1 - ZOOM_DOUBLE), y: fy * (1 - ZOOM_DOUBLE) }, image.current), ZOOM_GLIDE);
    }
  };
  const onFrame = (s: Size) => {
    frame.current = s;
  };
  const onImage = (s: Size) => {
    image.current = s;
  };
  /** The box the zoom rides on: around the picture, the frame's size, with no transform of its own. */
  const wrap = useCallback((el: HostElement | null) => {
    wrapEl.current = el;
    const v = current.current;
    el?.set({ scale: v.scale / ZOOM_MAX, x: v.x, y: v.y, motion: AT_ONCE });
  }, []);
  /** How far the current one-finger pan of a zoomed image has gone on past its left or right edge (0 at its fit), for a pager to take over. */
  const overflowX = () => overflow.current;
  return { zoomed, wrap, onMagnify, onDrag, overflowX, toggle, onFrame, onImage };
}