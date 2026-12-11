import { useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { BoxProps, Effect, FadeEdge } from "../../host/rune-jsx/props";
import { registerAll } from "./files";
import { pushModal, topLayerRoot, trackAnchor } from "./overlay";
import { focusIsKeyboard, matchChord, modsOf, register, unregister, watchLayout } from "./registry";
import { boxStyle, presenceEffect, springCurve, transformCss, type Css } from "./style";
import { hideTip, showTip } from "./tooltip";

type DomProps = Record<string, unknown> & { className: string; style: Css; ref: (el: HTMLElement | null) => void };

const FOCUSABLE = "[tabindex]:not([tabindex='-1']), input:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href]";
const DRAG_THRESHOLD = 3;
const AT_BOTTOM_PX = 4;
/** A pinned viewport eases to its grown end by this share of the way each frame, as desktop-ui's chat follow does. */
const FOLLOW_LERP = 0.12;
/** A glide to the end starts at most this many viewports above it; a longer trip cuts first (the engine's `GLIDE_REACH`). */
const GLIDE_REACH = 2;

type Pinnable = HTMLElement & { __runePin?: () => void; __runeUnpin?: () => void; __runeGlideToEnd?: () => void };

let pressKeys = false;

/** Whether the press being handled came from Return or Space (a `click` with `detail` 0), as the native host's `stella.pressedByKeys`; it holds until React DOM has flushed the press's render. */
export const pressedByKeys = () => pressKeys;

function pressFrom(keys: boolean, press: () => void) {
  pressKeys = keys;
  queueMicrotask(() => {
    pressKeys = false;
  });
  press();
}

const effectFrame = (e: Effect, base: string | undefined): Keyframe => ({
  opacity: e.opacity ?? 1,
  transform: `${base ? `${base} ` : ""}translate(${e.x ?? 0}px, ${e.y ?? 0}px) scale(${e.scale ?? 1})`,
  ...(e.blur ? { filter: `blur(${e.blur}px)` } : {}),
});

function playPresence(el: HTMLElement, p: BoxProps, which: "enter" | "exit"): Animation | null {
  const spec = which === "enter" ? p.enter : p.exit;
  if (!spec || spec === "none" || typeof el.animate !== "function") return null;
  const e = presenceEffect(spec);
  const base = transformCss(p);
  const rest: Keyframe = { opacity: p.opacity ?? 1, transform: base ?? "none", ...(e.blur ? { filter: "blur(0px)" } : {}) };
  const from = effectFrame(e, base);
  const frames = which === "enter" ? [from, rest] : [rest, from];
  return el.animate(frames, { duration: (e.dur ?? 0.3) * 1000, easing: springCurve(e.bounce ?? 0), fill: which === "exit" ? "forwards" : "none" });
}

/** Keeps the element on screen after React removes it, playing its `exit` (Rune keeps exiting nodes until they finish). */
function playExit(el: HTMLElement, p: BoxProps) {
  if (p.exit === "none" || !el.isConnected || !el.parentNode) return;
  const clone = el.cloneNode(true) as HTMLElement;
  delete clone.dataset.rid;
  for (const n of clone.querySelectorAll<HTMLElement>("[data-rid]")) delete n.dataset.rid;
  clone.style.pointerEvents = "none";
  clone.setAttribute("aria-hidden", "true");
  clone.inert = true;
  el.parentNode.insertBefore(clone, el.nextSibling);
  if (el.scrollTop) clone.scrollTop = el.scrollTop;
  const anim = playPresence(clone, p, "exit");
  const done = () => clone.remove();
  if (anim) {
    anim.onfinish = done;
    anim.oncancel = done;
  } else done();
}

function maskFor(el: HTMLElement, p: BoxProps): string {
  const top: FadeEdge | undefined = p.scrollFade?.top ?? (p.edgeFade ? { size: p.edgeFade } : undefined);
  const bottom: FadeEdge | undefined = p.scrollFade?.bottom ?? (p.edgeFade ? { size: p.edgeFade } : undefined);
  const above = el.scrollTop;
  const below = el.scrollHeight - el.clientHeight - el.scrollTop;
  const strength = (edge: FadeEdge, room: number) => Math.max(0, Math.min(1, room / (edge.fullAt ?? edge.size)));
  const stopsOf = (edge: FadeEdge): [number, number][] => edge.stops?.length ? edge.stops : edge.linear ? [[0, 0], [1, 1]] : [[0, 0], [0.5, 0.6], [1, 1]];
  const parts: string[] = [];
  if (top) {
    const k = strength(top, above);
    for (const [pos, alpha] of stopsOf(top)) parts.push(`rgba(0,0,0,${(1 - k * (1 - alpha)).toFixed(3)}) ${(pos * top.size).toFixed(1)}px`);
  } else parts.push("#000 0px");
  if (bottom) {
    const k = strength(bottom, below);
    for (const [pos, alpha] of [...stopsOf(bottom)].reverse()) parts.push(`rgba(0,0,0,${(1 - k * (1 - alpha)).toFixed(3)}) calc(100% - ${(pos * bottom.size).toFixed(1)}px)`);
  } else parts.push("#000 100%");
  return `linear-gradient(to bottom, ${parts.join(", ")})`;
}

function wireScroll(el: HTMLElement, get: () => BoxProps): () => void {
  let atBottom: boolean | null = null;
  let far: boolean | null = null;
  let pinned = true;
  let programmatic = false;
  let lastMask = "";
  const report = () => {
    const p = get();
    // Pinned, the end leads: the browser's scroll anchoring would carry the view part of the way down
    // to content added below before the glide starts. Reading above the end, anchoring holds the view.
    const anchor = p.stickBottom && pinned ? "none" : "";
    if (el.style.overflowAnchor !== anchor) el.style.overflowAnchor = anchor;
    const scrollH = el.scrollHeight;
    const clientH = el.clientHeight;
    const scrollT = el.scrollTop;
    const max = scrollH - clientH;
    const distance = max - scrollT;
    if (p.onScroll) p.onScroll({ x: el.scrollLeft, y: scrollT, maxX: el.scrollWidth - el.clientWidth, maxY: Math.max(0, max), viewport: [el.clientWidth, clientH] });
    const nowAt = distance <= AT_BOTTOM_PX;
    if (nowAt !== atBottom) {
      atBottom = nowAt;
      p.onAtBottom?.(nowAt);
    }
    const nowFar = distance > (p.farFromBottom ?? 180);
    if (nowFar !== far) {
      far = nowFar;
      p.onFarFromBottom?.(nowFar);
    }
    if (p.scrollFade || p.edgeFade) {
      const mask = maskFor(el, p);
      if (mask !== lastMask) {
        lastMask = mask;
        el.style.maskImage = mask;
        el.style.webkitMaskImage = mask;
      }
    } else if (lastMask) {
      lastMask = "";
      el.style.maskImage = "";
      el.style.webkitMaskImage = "";
    }
  };
  let scrollFrame = 0;
  const scheduleReport = () => {
    if (!scrollFrame) {
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = 0;
        report();
      });
    }
  };
  const onScroll = () => {
    if (!programmatic) pinned = el.scrollHeight - el.clientHeight - el.scrollTop <= AT_BOTTOM_PX;
    programmatic = false;
    if (get().onScroll) report();
    else scheduleReport();
  };
  const setTop = (top: number) => {
    programmatic = true;
    el.scrollTop = top;
  };
  // Content that grows at the end (a sent message, a reply) glides the pinned view down to it, as the
  // native engine's growth rows do. A resized viewport, a trip over `GLIDE_REACH` viewports, reduced motion,
  // or content changing above what shows (a conversation swapped in) lands at the end at once.
  let glide = 0;
  // An asked-for glide (`scroll.to(id, "end", { animate })`) runs before the box's `stickBottom` turns on.
  let asked = false;
  let lastStep: number | null = null;
  let viewH = el.clientHeight;
  let mark: { node: Element; y: number } | null = null;
  const contentY = (node: Element) => node.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
  const markTop = () => {
    if (!get().stickBottom) {
      mark = null;
      return;
    }
    const r = el.getBoundingClientRect();
    const hit = r.height > 0 ? document.elementFromPoint(r.left + r.width / 2, r.top + 1) : null;
    mark = hit && hit !== el && el.contains(hit) ? { node: hit, y: contentY(hit) } : null;
  };
  const aboveChanged = () => !!mark && (!mark.node.isConnected || Math.abs(contentY(mark.node) - mark.y) > 0.5);
  const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const stopGlide = () => {
    if (glide) cancelAnimationFrame(glide);
    glide = 0;
    asked = false;
    lastStep = null;
  };
  const step = () => {
    glide = 0;
    if ((!get().stickBottom && !asked) || !pinned) {
      asked = false;
      lastStep = null;
      return;
    }
    const max = el.scrollHeight - el.clientHeight;
    const at = el.scrollTop;
    if (max - at <= 1 || at === lastStep) {
      if (Math.abs(max - at) > 0.5) setTop(max);
      asked = false;
      lastStep = null;
      markTop();
      return;
    }
    lastStep = at;
    setTop(at + (max - at) * FOLLOW_LERP);
    glide = requestAnimationFrame(step);
  };
  const glideToEnd = () => {
    const max = el.scrollHeight - el.clientHeight;
    if (reducedMotion()) {
      stopGlide();
      setTop(max);
      return;
    }
    const reach = GLIDE_REACH * el.clientHeight;
    if (max - el.scrollTop > reach) setTop(max - reach);
    asked = true;
    if (!glide) glide = requestAnimationFrame(step);
  };
  let followFrame = 0;
  const runFollow = () => {
    followFrame = 0;
    const resized = el.clientHeight !== viewH;
    viewH = el.clientHeight;
    const p = get();
    if (p.stickBottom && pinned) {
      const max = el.scrollHeight - el.clientHeight;
      const behind = max - el.scrollTop;
      if (behind > 0.5 && !glide) {
        if (resized || reducedMotion() || behind > GLIDE_REACH * el.clientHeight || aboveChanged()) setTop(max);
        else glide = requestAnimationFrame(step);
      }
      if (!glide) markTop();
    }
    report();
  };
  const scheduleFollow = () => {
    if (!followFrame) followFrame = requestAnimationFrame(runFollow);
  };
  el.addEventListener("scroll", onScroll, { passive: true });
  const observed = new WeakSet<Element>();
  // ResizeObserver already runs coalesced once per frame right before paint; running follow directly
  // avoids pushing maskImage / scroll-state updates into a second layout/paint frame.
  const ro = new ResizeObserver(() => {
    if (followFrame) {
      cancelAnimationFrame(followFrame);
      followFrame = 0;
    }
    runFollow();
  });
  ro.observe(el);
  const observeChildren = () => {
    for (let i = 0; i < el.children.length; i++) {
      const c = el.children[i]!;
      if (!observed.has(c)) {
        observed.add(c);
        ro.observe(c);
      }
    }
  };
  observeChildren();
  const initialStick = !!get().stickBottom;
  const mo = new MutationObserver(() => {
    observeChildren();
    scheduleFollow();
  });
  mo.observe(el, initialStick ? { childList: true, subtree: true, characterData: true } : { childList: true });
  const userScroll = () => { pinned = el.scrollHeight - el.clientHeight - el.scrollTop <= AT_BOTTOM_PX; };
  el.addEventListener("wheel", userScroll, { passive: true });
  el.addEventListener("touchmove", userScroll, { passive: true });
  if (initialStick) {
    programmatic = true;
    el.scrollTop = el.scrollHeight;
  }
  const initFrame = requestAnimationFrame(() => {
    markTop();
    report();
  });
  const pinnable = el as Pinnable;
  pinnable.__runeUnpin = () => {
    pinned = false;
    stopGlide();
  };
  pinnable.__runePin = () => { pinned = true; };
  pinnable.__runeGlideToEnd = () => {
    pinned = true;
    glideToEnd();
  };
  return () => {
    stopGlide();
    cancelAnimationFrame(initFrame);
    if (followFrame) cancelAnimationFrame(followFrame);
    if (scrollFrame) cancelAnimationFrame(scrollFrame);
    el.removeEventListener("scroll", onScroll);
    el.removeEventListener("wheel", userScroll);
    el.removeEventListener("touchmove", userScroll);
    ro.disconnect();
    mo.disconnect();
  };
}

function moveFocusInGroup(group: HTMLElement, e: React.KeyboardEvent, typed: { text: string; at: number }) {
  const items = [...group.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((n) => !n.closest(".hid, .dis") && n.offsetParent !== null && n.closest("[data-focus-group]") === group);
  if (!items.length) return;
  const i = items.indexOf(document.activeElement as HTMLElement);
  const vertical = e.key === "ArrowDown" || e.key === "ArrowUp";
  const horizontal = e.key === "ArrowLeft" || e.key === "ArrowRight";
  let next: HTMLElement | undefined;
  if (vertical || horizontal) {
    const forward = e.key === "ArrowDown" || e.key === "ArrowRight";
    next = items[i < 0 ? (forward ? 0 : items.length - 1) : (i + (forward ? 1 : -1) + items.length) % items.length];
  } else if (e.key === "Home") next = items[0];
  else if (e.key === "End") next = items[items.length - 1];
  else if (e.key.length === 1 && /\S/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
    const now = performance.now();
    typed.text = now - typed.at < 700 ? typed.text + e.key.toLowerCase() : e.key.toLowerCase();
    typed.at = now;
    const start = i < 0 ? 0 : i + (typed.text.length === 1 ? 1 : 0);
    for (let k = 0; k < items.length; k++) {
      const item = items[(start + k) % items.length]!;
      const label = (item.getAttribute("aria-label") ?? item.textContent ?? "").trim().toLowerCase();
      if (label.startsWith(typed.text)) { next = item; break; }
    }
  }
  if (next) {
    e.preventDefault();
    next.focus();
  }
}

export type Host = { props: DomProps; wrap: (node: ReactNode) => ReactNode; el: React.RefObject<HTMLElement | null> };

type HostState = {
  el: { current: HTMLElement | null };
  latest: BoxProps;
  id: string | undefined;
  ref: (node: HTMLElement | null) => void;
  get: () => BoxProps;
  typed: { text: string; at: number } | null;
  dropDepth: number;
  drag: { x: number; y: number; started: boolean; id: number } | null;
  suppressClick: boolean;
  layoutWatch: { update(fn?: (r: { x: number; y: number; w: number; h: number }) => void, needsPos?: boolean): void; stop(): void } | null;
  stopScroll: (() => void) | null;
  stopAnchor: (() => void) | null;
  anchorTo: string | undefined;
  stopModal: (() => void) | null;
};

/** Everything a host element shares (host/ELEMENTS.md, "Common props"): layout, paint, states, motion, events, scroll, overlays. */
export function useHost(p: BoxProps, base: string): Host {
  const stateRef = useRef<HostState | null>(null);
  let st = stateRef.current;
  if (!st) {
    const elBox = { current: null as HTMLElement | null };
    const created: HostState = {
      el: elBox,
      latest: p,
      id: p.id,
      ref: (node: HTMLElement | null) => {
        if (elBox.current && elBox.current !== node && created.id) unregister(created.id, elBox.current);
        elBox.current = node;
        if (node && created.id) register(created.id, node);
      },
      get: () => created.latest,
      typed: null,
      dropDepth: 0,
      drag: null,
      suppressClick: false,
      layoutWatch: null,
      stopScroll: null,
      stopAnchor: null,
      anchorTo: undefined,
      stopModal: null,
    };
    stateRef.current = st = created;
  } else {
    st.latest = p;
    if (st.id !== p.id) {
      if (st.el.current && st.id) unregister(st.id, st.el.current);
      st.id = p.id;
      if (st.el.current && p.id) register(p.id, st.el.current);
    }
  }

  const { className, style } = boxStyle(p, base);
  const layer = p.fixed || p.anchor;
  if (layer) style.pointerEvents = p.inert ? "none" : "auto";
  if (p.anchor) {
    style.position = "fixed";
    style.left ??= 0;
    style.top ??= 0;
    if (p.scrollY) style.overflowY = "auto";
  }

  // Single mount/unmount effect for presence, autoFocus, tooltip cleanup, and active feature teardown.
  useLayoutEffect(() => {
    const node = st.el.current;
    if (!node) return;
    const p0 = st.latest;
    if (p0.enter && !p0.instant) playPresence(node, p0, "enter");
    if (p0.autoFocus) node.focus({ preventScroll: true });
    return () => {
      st.layoutWatch?.stop();
      st.layoutWatch = null;
      st.stopScroll?.();
      st.stopScroll = null;
      st.stopAnchor?.();
      st.stopAnchor = null;
      st.anchorTo = undefined;
      st.stopModal?.();
      st.stopModal = null;
      const p1 = st.latest;
      if (p1.exit && !p1.instant) playExit(node, p1);
      hideTip(node);
    };
  }, []);

  const wantsLayout = !!(p.onLayout || p.onSize);
  const needsPos = !!p.onLayout;
  const scrolls = !!(p.scrollY || p.scrollX);
  const anchorTo = p.anchor?.to;
  const modal = !!p.modal;

  // Consolidated optional feature effect: manages layout, scroll, anchor, and modal independently
  // so toggling one never tears down another, while keeping hook count tiny on every box/text.
  useLayoutEffect(() => {
    const node = st.el.current;
    if (!node) return;

    if (wantsLayout && !st.layoutWatch) {
      let sized: { w: number; h: number } | undefined;
      const onRect = (r: { x: number; y: number; w: number; h: number }) => {
        st.latest.onLayout?.(r);
        if (!st.latest.onSize) return;
        // The engine reports the size layout gives the element, before its own x/y/scale; the client rect includes them.
        const size = node.style.transform ? { w: node.offsetWidth, h: node.offsetHeight } : { w: r.w, h: r.h };
        if (sized && sized.w === size.w && sized.h === size.h) return;
        sized = size;
        st.latest.onSize(sized);
      };
      st.layoutWatch = watchLayout(node, onRect, needsPos);
    } else if (wantsLayout && st.layoutWatch) {
      st.layoutWatch.update(undefined, needsPos);
    } else if (!wantsLayout && st.layoutWatch) {
      st.layoutWatch.stop();
      st.layoutWatch = null;
    }

    if (scrolls && !st.stopScroll) {
      st.stopScroll = wireScroll(node, st.get);
    } else if (!scrolls && st.stopScroll) {
      st.stopScroll();
      st.stopScroll = null;
    }

    if (anchorTo !== st.anchorTo) {
      st.stopAnchor?.();
      st.stopAnchor = null;
      st.anchorTo = anchorTo;
      if (anchorTo) st.stopAnchor = trackAnchor(node, () => st.latest.anchor ?? { to: anchorTo });
    }

    if (modal && !st.stopModal) {
      st.stopModal = pushModal(node, () => ({ modal: st.latest.modal ?? {}, onDismiss: st.latest.onDismiss }));
    } else if (!modal && st.stopModal) {
      st.stopModal();
      st.stopModal = null;
    }
  }, [wantsLayout, needsPos, scrolls, anchorTo, modal]);

  const d: DomProps = { className, style, ref: st.ref };
  if (p.dir) d.dir = p.dir;
  if (p.role) d.role = p.role;
  if (p.label) d["aria-label"] = p.label;
  if (p.checked !== undefined && p.role && /checkbox|switch|radio|menuitemcheckbox|menuitemradio/.test(p.role)) d["aria-checked"] = p.checked;
  if (p.expanded !== undefined) d["aria-expanded"] = p.expanded;
  if (p.selected !== undefined) d["aria-selected"] = p.selected;
  if (p.disabled) d["aria-disabled"] = true;
  if (p.hidden) d["aria-hidden"] = true;
  if (p.inert) d.inert = true;
  if (p.focusGroup) d["data-focus-group"] = "";
  if (p.autoFocus) d["data-autofocus"] = "";
  const tabIndex = p.tabIndex ?? (p.focusable ? 0 : undefined);
  if (tabIndex !== undefined && !p.disabled) d.tabIndex = tabIndex;
  if (p.modal && tabIndex === undefined) d.tabIndex = -1;

  if (p.onPress || p.onDoublePress) {
    d.onClick = (e: React.MouseEvent) => {
      if (st.suppressClick) {
        st.suppressClick = false;
        return;
      }
      const q = st.latest;
      if (!q.onPress || q.disabled) return;
      e.stopPropagation();
      pressFrom(e.detail === 0, q.onPress);
    };
  }
  if (p.onDoublePress) {
    d.onDoubleClick = (e: React.MouseEvent) => {
      const q = st.latest;
      if (q.disabled) return;
      e.stopPropagation();
      const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
      q.onDoublePress?.({ x: e.clientX - box.left, y: e.clientY - box.top });
    };
  }
  if (p.onContextMenu) {
    d.onContextMenu = (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      st.latest.onContextMenu?.({ x: e.clientX, y: e.clientY });
    };
  }
  if (p.onHover || p.title) {
    d.onPointerEnter = (e: React.PointerEvent) => {
      const q = st.latest;
      q.onHover?.(true);
      if (q.title && e.pointerType !== "touch") showTip(e.currentTarget as HTMLElement, q.title, q.titleSide);
    };
    d.onPointerLeave = (e: React.PointerEvent) => {
      st.latest.onHover?.(false);
      hideTip(e.currentTarget as HTMLElement);
    };
  }
  if (p.title) d["aria-description"] = p.title;
  if (p.onFocus || p.onFocusWithin) {
    d.onFocus = (e: React.FocusEvent) => {
      const q = st.latest;
      if (e.target === e.currentTarget) q.onFocus?.(true, focusIsKeyboard());
      if (q.onFocusWithin && !(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) q.onFocusWithin(true);
    };
    d.onBlur = (e: React.FocusEvent) => {
      const q = st.latest;
      if (e.target === e.currentTarget) q.onFocus?.(false, false);
      if (q.onFocusWithin && !(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) q.onFocusWithin(false);
    };
  }
  if (p.keys?.length || p.focusGroup || (p.onPress && tabIndex !== undefined)) {
    d.onKeyDown = (e: React.KeyboardEvent) => {
      const q = st.latest;
      const chord = matchChord(q.keys, e.nativeEvent);
      if (chord) {
        e.preventDefault();
        e.stopPropagation();
        q.onKey?.({ key: e.key, chord, mods: modsOf(e) });
        return;
      }
      if (q.onPress && e.target === e.currentTarget && (e.key === "Enter" || e.key === " ") && !q.disabled) {
        e.preventDefault();
        e.stopPropagation();
        pressFrom(true, q.onPress);
        return;
      }
      if (q.focusGroup && st.el.current) {
        st.typed ??= { text: "", at: 0 };
        moveFocusInGroup(st.el.current, e, st.typed);
      }
    };
  }
  if (p.dragOut?.text || p.dragOut?.paths?.length) {
    d.draggable = true;
    d.onDragStart = (e: React.DragEvent) => {
      const out = st.latest.dragOut;
      if (out?.text) e.dataTransfer.setData("text/plain", out.text);
      else if (out?.paths?.length) e.dataTransfer.setData("text/plain", out.paths.join("\n"));
      e.dataTransfer.effectAllowed = "copy";
    };
  }
  if (p.onDropFiles || p.onDropHover) {
    const hasFiles = (e: React.DragEvent) => [...e.dataTransfer.types].includes("Files");
    d.onDragEnter = (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (st.dropDepth++ === 0) st.latest.onDropHover?.(true);
    };
    d.onDragOver = (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    };
    d.onDragLeave = (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      if (--st.dropDepth <= 0) {
        st.dropDepth = 0;
        st.latest.onDropHover?.(false);
      }
    };
    d.onDrop = (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      st.dropDepth = 0;
      const q = st.latest;
      q.onDropHover?.(false);
      const paths = registerAll(e.dataTransfer.files, q.dropExts);
      if (paths.length) q.onDropFiles?.(paths);
    };
  }
  if (p.onDrag) {
    const local = (e: React.PointerEvent, x: number, y: number) => {
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      return { x: x - r.left, y: y - r.top };
    };
    d.onPointerDown = (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      st.drag = { x: e.clientX, y: e.clientY, started: false, id: e.pointerId };
    };
    d.onPointerMove = (e: React.PointerEvent) => {
      const s = st.drag;
      if (!s || s.id !== e.pointerId) return;
      const dx = e.clientX - s.x;
      const dy = e.clientY - s.y;
      if (!s.started) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
        s.started = true;
        (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
        st.latest.onDrag?.({ phase: "start", dx: 0, dy: 0, ...local(e, s.x, s.y) });
      }
      e.stopPropagation();
      st.latest.onDrag?.({ phase: "move", dx, dy, ...local(e, e.clientX, e.clientY) });
    };
    const end = (e: React.PointerEvent) => {
      const s = st.drag;
      st.drag = null;
      if (!s || !s.started) return;
      st.suppressClick = true;
      setTimeout(() => { st.suppressClick = false; }, 0);
      st.latest.onDrag?.({ phase: "end", dx: e.clientX - s.x, dy: e.clientY - s.y, ...local(e, e.clientX, e.clientY) });
    };
    d.onPointerUp = end;
    d.onPointerCancel = end;
  }

  const wrap = (node: ReactNode) => (layer ? createPortal(node, topLayerRoot()) : node);
  return { props: d, wrap, el: st.el };
}
