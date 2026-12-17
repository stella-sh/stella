import { createContext, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { HostElement } from "../../host/reconciler";
import type { Drag, Magnify } from "../../host/rune-jsx/props";
import { holdPhoneLightboxCovers, usePhoneSafeTop } from "../shell/phone";
import { layer, look } from "../theme";
import { useT } from "../i18n";
import { Icon, Icons } from "./icons";
import { PICTURE_MOTION, useImageZoom, ZOOM_MAX } from "./image-zoom";

export type PhonePhoto = { src: string; alt?: string; referrer?: "none" };

/** The pictures an image tile's lightbox can swipe between (a message's images), in order. */
export const PhotoGallery = createContext<readonly string[] | null>(null);

/** packages/mobile's `ZoomableImageView`: a drag a fifth of the width (or a flick) turns the page; a sixth of the height (or a flick) down or up closes. */
const SWIPE_FRACTION = 0.22;
const SWIPE_VELOCITY = 700;
const EDGE_RESISTANCE = 0.3;
const DISMISS_FRACTION = 0.16;
const DISMISS_VELOCITY = 900;
const AXIS_SLOP = 8;
const PAGE_GAP = 16;
const PAGE_GLIDE = { dur: 0.32, bounce: 0 };
/** How long the viewer takes to fade in (its layer's `enter`), and a pull to spring home: what is under it shows till then. */
const ENTER = { opacity: 0, dur: 0.22 };
const SETTLE_MS = 40;
/** Lands a change in the frame it's made: a finger's move. */
const AT_ONCE = { dur: 0 };

type Axis = "none" | "x" | "y";

/**
 * The phone's photo viewer (the old app's): black, edge to edge, the photo fitted. Swipe sideways
 * between `photos`, pinch about the fingers and pan a zoomed photo, double-tap to zoom in and back,
 * and drag a photo at its fit down or up to close, the black thinning as it goes.
 *
 * A finger's moves never re-render it: the strip (sideways), the photo's page (a pull), the black
 * and the chrome are set straight on the engine (`HostElement.set`), and the zoom rides its own
 * wrapper (`useImageZoom`). React renders only when the page turns, the zoom crosses the fit, or it
 * closes.
 */
export function PhonePhotoViewer({ id, photos, start, onClose }: { id: string; photos: readonly PhonePhoto[]; start: number; onClose: () => void }) {
  const t = useT();
  const safeTop = usePhoneSafeTop();
  const [index, setIndex] = useState(() => Math.max(0, Math.min(start, photos.length - 1)));
  const [frame, setFrame] = useState({ w: 0, h: 0 });
  const [closing, setClosing] = useState(false);
  const zoom = useImageZoom(index);
  const axis = useRef<Axis>("none");
  const track = useRef<{ at: number; dx: number; dy: number; vx: number; vy: number }>({ at: 0, dx: 0, dy: 0, vx: 0, vy: 0 });
  // What the handlers read between renders: the page shown (ahead of React when a swipe turns it) and the frame.
  const now = useRef({ index, frame, count: photos.length, closing });
  now.current = { ...now.current, frame, count: photos.length, closing: now.current.closing || closing };
  const strip = useRef<HostElement | null>(null);
  const backdrop = useRef<HostElement | null>(null);
  const chrome = useRef<HostElement | null>(null);
  const pages = useRef(new Map<number, HostElement>());
  const page = frame.w + PAGE_GAP;

  // Once faded in and still, it covers the screen: what is under it (the chat, a tab page) isn't
  // drawn, until a pull starts to show it again or it closes.
  const [covers, setCovers] = useState(false);
  const coverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const coverAfter = useCallback((ms: number) => {
    if (coverTimer.current) clearTimeout(coverTimer.current);
    coverTimer.current = setTimeout(() => {
      coverTimer.current = null;
      if (!now.current.closing) setCovers(true);
    }, ms);
  }, []);
  const uncover = useCallback(() => {
    if (coverTimer.current) clearTimeout(coverTimer.current);
    coverTimer.current = null;
    setCovers(false);
  }, []);
  useEffect(() => {
    coverAfter(ENTER.dur * 1000 + SETTLE_MS);
    return () => {
      if (coverTimer.current) clearTimeout(coverTimer.current);
    };
  }, [coverAfter]);
  const shows = index < photos.length;
  useEffect(() => (covers && !closing && shows ? holdPhoneLightboxCovers() : undefined), [covers, closing, shows]);

  /** The strip at the page shown, `swipe` points along (the finger's), at once or gliding there. */
  const placeStrip = useCallback((swipe: number, motion: { dur: number; bounce?: number }) => {
    const n = now.current;
    strip.current?.set({ x: -n.index * (n.frame.w + PAGE_GAP) + swipe, motion });
  }, []);
  /** The page shown pulled `y` down (or up): it shrinks, and the black and the chrome thin, with the pull. */
  const placePull = useCallback((y: number, motion: { dur: number; bounce?: number }) => {
    const n = now.current;
    const progress = n.frame.h > 0 ? Math.min(1, Math.abs(y) / (n.frame.h * 0.5)) : 0;
    pages.current.get(n.index)?.set({ y, scale: 1 - progress * 0.12, motion });
    backdrop.current?.set({ opacity: 1 - progress, motion });
    chrome.current?.set({ opacity: 1 - progress, motion });
  }, []);

  // The strip stands at the page React shows whenever the frame or the page change without a swipe
  // (a rotation, a new gallery); a swipe's turn already set it gliding there, and React only catches up.
  // Until the frame has its width the strip's `x` is React's, so it lands with the pages' in one commit.
  const placedW = useRef(0);
  useLayoutEffect(() => {
    const n = now.current;
    if (frame.w <= 0) return;
    if (n.index === index && placedW.current === frame.w) return;
    n.index = index;
    placedW.current = frame.w;
    placeStrip(0, AT_ONCE);
  }, [index, frame.w, placeStrip]);

  const photo = photos[index];
  if (!photo) return null;

  const close = () => {
    if (now.current.closing) return;
    now.current.closing = true;
    setClosing(true);
    onClose();
  };

  const onMagnify = (m: Magnify) => {
    if (m.phase === "start" && axis.current !== "none") {
      // Two fingers take over from a swipe or a dismiss drag the first one started.
      if (axis.current === "y") coverAfter(PAGE_GLIDE.dur * 1000 + SETTLE_MS);
      axis.current = "none";
      placeStrip(0, PAGE_GLIDE);
      placePull(0, PAGE_GLIDE);
    }
    zoom.onMagnify(m);
  };

  const onDrag = (d: Drag) => {
    if (now.current.closing) return;
    if (zoom.onDrag(d)) return;
    const n = now.current;
    const at = Date.now();
    if (d.phase === "start") {
      axis.current = "none";
      track.current = { at, dx: 0, dy: 0, vx: 0, vy: 0 };
      return;
    }
    // Points per second from the last move, softened so one jittery sample can't flick.
    const prev = track.current;
    const dt = Math.max(1, at - prev.at) / 1000;
    const vx = d.phase === "end" && at - prev.at > 80 ? 0 : 0.5 * prev.vx + 0.5 * ((d.dx - prev.dx) / dt);
    const vy = d.phase === "end" && at - prev.at > 80 ? 0 : 0.5 * prev.vy + 0.5 * ((d.dy - prev.dy) / dt);
    track.current = { at, dx: d.dx, dy: d.dy, vx, vy };
    if (axis.current === "none" && Math.max(Math.abs(d.dx), Math.abs(d.dy)) > AXIS_SLOP) {
      axis.current = Math.abs(d.dy) > Math.abs(d.dx) ? "y" : "x";
      // A pull shows what is under the viewer as the black thins.
      if (axis.current === "y") uncover();
    }
    const hasPrevious = n.index > 0;
    const hasNext = n.index < n.count - 1;
    if (d.phase !== "end") {
      if (axis.current === "x") {
        const blocked = (d.dx > 0 && !hasPrevious) || (d.dx < 0 && !hasNext);
        placeStrip(blocked ? d.dx * EDGE_RESISTANCE : d.dx, AT_ONCE);
      } else if (axis.current === "y") placePull(d.dy, AT_ONCE);
      return;
    }
    if (d.cancelled) {
      // A touch the system took back (a call, the app leaving) closes nothing and turns no page.
      if (axis.current === "y") coverAfter(PAGE_GLIDE.dur * 1000 + SETTLE_MS);
      placeStrip(0, PAGE_GLIDE);
      placePull(0, PAGE_GLIDE);
      axis.current = "none";
      return;
    }
    if (axis.current === "y") {
      if (Math.abs(d.dy) > n.frame.h * DISMISS_FRACTION || Math.abs(vy) > DISMISS_VELOCITY) {
        // It carries on the way it was thrown as the viewer fades.
        placePull(Math.sign(d.dy || vy) * n.frame.h * 0.6, PAGE_GLIDE);
        backdrop.current?.set({ opacity: 0, motion: PAGE_GLIDE });
        chrome.current?.set({ opacity: 0, motion: PAGE_GLIDE });
        close();
      } else {
        placePull(0, PAGE_GLIDE);
        coverAfter(PAGE_GLIDE.dur * 1000 + SETTLE_MS);
      }
    } else if (axis.current === "x") {
      const far = Math.abs(d.dx) > n.frame.w * SWIPE_FRACTION || Math.abs(vx) > SWIPE_VELOCITY;
      const forward = d.dx < 0;
      if (far && Math.abs(d.dx) > AXIS_SLOP && (forward ? hasNext : hasPrevious)) {
        // The page beside glides in from where the finger left it; React catches up with which page shows.
        n.index += forward ? 1 : -1;
        placeStrip(0, PAGE_GLIDE);
        setIndex(n.index);
      } else placeStrip(0, PAGE_GLIDE);
    }
    axis.current = "none";
  };

  // The photos either side wait a gap apart on the strip, so the next one slides in with the swipe.
  const slots = frame.w > 0 ? [index - 1, index, index + 1].filter((i) => i >= 0 && i < photos.length) : [index];
  const label = photo.alt || t("ui.imageLightbox.title");

  return (
    <col id={`${id}-layer`} role="dialog" label={label} fixed inset={0} raise={layer.lightbox} modal={{ clickOutside: false }} onDismiss={close} enter={ENTER} exit={{ opacity: 0, dur: 0.18 }}>
      <box ref={backdrop} absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill="#000000" inert />
      <box
        id={`${id}-frame`}
        absolute={{ left: 0, top: 0, right: 0, bottom: 0 }}
        clip={0}
        onSize={(r) => {
          setFrame((f) => (f.w === r.w && f.h === r.h ? f : { w: r.w, h: r.h }));
          zoom.onFrame(r);
        }}
        onDoublePress={(at) => zoom.toggle(at)}
        onMagnify={onMagnify}
        onDrag={onDrag}
      >
        <box ref={strip} absolute={{ left: 0, top: 0 }} w={frame.w || "full"} h={frame.h || "full"} x={-index * page} inert>
          {slots.map((i) => {
            const p = photos[i]!;
            const current = i === index;
            return (
              <box
                key={`${i}:${p.src}`}
                ref={(el: HostElement | null) => {
                  if (el) pages.current.set(i, el);
                  else if (pages.current.get(i)) pages.current.delete(i);
                }}
                absolute={{ left: 0, top: 0 }}
                w={frame.w || "full"}
                h={frame.h || "full"}
                center
                x={i * page}
                inert
              >
                <box ref={current ? zoom.wrap : undefined} scale={current ? 1 / ZOOM_MAX : 1} w="full" h="full" center>
                  <image
                    scale={current ? ZOOM_MAX : 1}
                    warmImage
                    src={p.src}
                    {...(p.referrer ? { referrer: p.referrer } : {})}
                    fit="contain"
                    w="full"
                    h="full"
                    label={p.alt}
                    onSize={current ? zoom.onImage : undefined}
                    motion={PICTURE_MOTION}
                  />
                </box>
              </box>
            );
          })}
        </box>
      </box>
      <row absolute={{ left: 0, right: 0, top: safeTop + 6 }} h={44} opacity={zoom.zoomed || closing ? 0 : 1} motion={PAGE_GLIDE}>
        <row ref={chrome} w="full" h={44} px={12} align="center">
          <box
            id={`${id}-close`}
            role="button"
            label={t("ui.imageLightbox.close")}
            focusable
            w={40}
            h={40}
            radius={20}
            center
            fill="#0000004d"
            backdropBlur={20}
            pressScale={0.92}
            onPress={close}
          >
            <Icon icon={Icons.stella.X} size={20} color="#ffffff" />
          </box>
          {photos.length > 1 ? (
            <row absolute={{ left: 0, right: 0, top: 8 }} justify="center" inert>
              <box h={28} px={12} radius={14} center fill="#0000004d" backdropBlur={20}>
                <text {...look(15, 600)} features="'tnum' 1" color="#ffffff">
                  {`${index + 1} / ${photos.length}`}
                </text>
              </box>
            </row>
          ) : null}
        </row>
      </row>
    </col>
  );
}