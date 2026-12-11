import { createElement, useImperativeHandle, useLayoutEffect, useMemo, useReducer, useRef, type ReactNode, type Ref } from "react";
import type { BoxProps, IconProps, ImageProps, ListProps, MediaProps, Run, SurfaceProps, TextProps, VectorProps, WebviewProps, WindowProps } from "../../host/rune-jsx/props";
import { useHost } from "./host";
import { answerHost, clearLoadedHtml, HOSTED_SANDBOX, hostedPageUrl, loadedHtml, withPreload } from "./hosted-html";
import { matchChord, modsOf, register, unregister } from "./registry";
import { textStyle, type Css } from "./style";

type Patch = Record<string, unknown>;

/** A ref's `set(patch)`: props changed outside React, kept over React's own until set again (host/reconciler.ts). */
function useDirect<P extends object>(props: P, onPatch?: (patch: Patch) => boolean): P {
  const direct = useRef<Patch | null>(null);
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const ref = (props as { ref?: Ref<unknown> }).ref;
  useImperativeHandle(ref, () => ({
    set(patch: Patch) {
      direct.current = { ...direct.current, ...patch };
      if (!onPatch?.(patch)) bump();
    },
  }), []);
  return direct.current ? { ...props, ...direct.current } : props;
}

const BOX_CLASS = { row: "r", col: "r col", box: "r" } as const;

export function Box(kind: "row" | "col" | "box") {
  const Component = (raw: BoxProps) => {
    const p = useDirect(raw);
    const h = useHost(p, BOX_CLASS[kind]);
    return h.wrap(createElement("div", h.props, p.children));
  };
  Component.displayName = kind;
  return Component;
}

function runStyle(r: Run): Css | undefined {
  const s: Css = {};
  if (r.w) s.fontWeight = r.w;
  if (r.c) s.color = r.c;
  if (r.m) s.fontFamily = "var(--rune-mono)";
  if (r.bg) {
    s.backgroundColor = r.bg;
    s.borderRadius = `${r.box?.radius ?? 3}px`;
    s.boxDecorationBreak = "clone";
    if (r.box?.pad) s.paddingInline = `${r.box.pad}px`;
    if (r.box?.margin) s.marginInline = `${r.box.margin}px`;
  }
  if (r.i) s.fontStyle = "italic";
  if (r.u) {
    s.textDecorationLine = "underline";
    s.textDecorationColor = r.u;
  }
  if (r.st) s.textDecorationLine = r.u ? "underline line-through" : "line-through";
  if (r.s) s.fontSize = `${r.s}px`;
  return Object.keys(s).length ? s : undefined;
}

function textOf(children: ReactNode): string | null {
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children) && children.every((c) => typeof c === "string" || typeof c === "number" || c == null || c === false)) return children.filter((c) => c != null && c !== false).join("");
  return null;
}

/** `truncate="middle"`: the head ellipsizes, the tail (about a third, from a word boundary when one is near) always shows. */
function middle(text: string): ReactNode {
  const cut = Math.max(1, Math.floor(text.length * 0.62));
  const boundary = text.slice(cut).search(/[\s._-]/);
  const at = boundary >= 0 && boundary < 6 ? cut + boundary : cut;
  return [
    createElement("span", { key: "h", className: "tmh" }, text.slice(0, at)),
    createElement("span", { key: "t", className: "tmt" }, text.slice(at)),
  ];
}

export function Text(raw: TextProps) {
  const p = useDirect(raw);
  const cls = ["rt"];
  const clamp = p.maxLines && (p.maxLines > 1 || !p.truncate) ? p.maxLines : 0;
  const truncate = clamp ? undefined : p.truncate === true ? "end" : p.truncate;
  if (truncate === "end") cls.push("tr");
  else if (truncate === "fade") cls.push("tf");
  else if (truncate === "head") cls.push("th");
  else if (truncate === "middle") cls.push("tm");
  else if (p.nowrap) cls.push("nw");
  if (clamp) cls.push("ml");
  if (p.selectable) cls.push("sel");
  if (p.selectionColor) cls.push("rsel");
  if (p.antialias) cls.push("aa");
  const h = useHost(p, cls.join(" "));
  const s = h.props.style;
  textStyle(p, s);
  if (clamp) s.WebkitLineClamp = clamp;
  if (p.balance) s.textWrap = "balance";
  if (p.selectionColor) s["--rsel"] = p.selectionColor;
  let content: ReactNode;
  if (p.spans) {
    content = p.spans.map((r, i) => {
      const style = runStyle(r);
      if (r.href) {
        return createElement("span", {
          key: i, className: "lk", style, role: "link", tabIndex: -1,
          onClick: (e: React.MouseEvent) => {
            if (!p.onLink) return;
            e.stopPropagation();
            p.onLink(r.href!);
          },
        }, r.t);
      }
      return style ? createElement("span", { key: i, style }, r.t) : r.t;
    });
  } else {
    const t = textOf(p.children);
    content = t !== null && truncate === "middle" ? middle(t) : truncate === "head" && t !== null ? createElement("span", { className: "ltr" }, t) : p.children;
  }
  return h.wrap(createElement("div", h.props, content));
}

export function Icon(raw: IconProps) {
  const p = useDirect(raw);
  const h = useHost(p, "ri");
  const px = p.size ?? 16;
  const s = h.props.style;
  s.width ??= `${px}px`;
  s.height ??= `${px}px`;
  if (p.color) s.color = p.color;
  if (p.spin) s.animation = `rune-spin ${Math.max(0.05, p.spin)}s linear infinite`;
  const view = p.view ?? 24;
  const html = useMemo(() => ({ __html: p.svg }), [p.svg]);
  return h.wrap(createElement("svg", { ...h.props, xmlns: "http://www.w3.org/2000/svg", viewBox: `0 0 ${view} ${view}`, fill: "none", "aria-hidden": h.props.role || h.props["aria-label"] ? undefined : true, dangerouslySetInnerHTML: html }));
}

function vectorHtml(p: VectorProps): string {
  if (p.svg) return p.svg.replace(/<svg\b/, '<svg preserveAspectRatio="none" width="100%" height="100%"');
  const [w, h] = p.viewBox ?? [24, 24];
  const body = (p.paths ?? []).map((path) => {
    const attrs = [`d="${path.d}"`];
    attrs.push(`fill="${path.fill ?? "none"}"`);
    if (path.stroke) attrs.push(`stroke="${path.stroke}"`, `stroke-width="${path.strokeWidth ?? 1}"`, `stroke-linecap="${path.cap ?? "round"}"`, `stroke-linejoin="round"`);
    if (path.opacity !== undefined) attrs.push(`opacity="${path.opacity}"`);
    if (path.evenOdd) attrs.push(`fill-rule="evenodd"`);
    return `<path ${attrs.join(" ")}/>`;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" width="100%" height="100%">${body}</svg>`;
}

export function Vector(raw: VectorProps) {
  const holder = useRef<HTMLElement | null>(null);
  const latest = useRef(raw);
  latest.current = raw;
  const p = useDirect(raw, (patch) => {
    if (Object.keys(patch).length !== 1 || !holder.current) return false;
    if (typeof patch.svg === "string") {
      holder.current.innerHTML = vectorHtml({ ...latest.current, svg: patch.svg });
      return true;
    }
    if (Array.isArray(patch.paths)) {
      holder.current.innerHTML = vectorHtml({ ...latest.current, paths: patch.paths as VectorProps["paths"] });
      return true;
    }
    return false;
  });
  const h = useHost(p, "ri");
  holder.current = h.el.current;
  const html = useMemo(() => ({ __html: vectorHtml(p) }), [p.svg, p.viewBox, p.paths]);
  useLayoutEffect(() => { holder.current = h.el.current; });
  return h.wrap(createElement("span", { ...h.props, dangerouslySetInnerHTML: html }));
}

const FIT: Record<string, string> = { cover: "cover", contain: "contain", stretch: "fill" };

const webSrc = (src: string) => (src.startsWith("file://") ? "" : src);

/** Images shown or decoded ahead (`preload`, a source an `<image>` moves to), held so the browser keeps their pixels; the least recently used go first. */
const decoded = new Map<string, HTMLImageElement>();
const DECODED_MAX = 48;

/** `src` loaded and decoded off screen: `complete` at once when the browser already has it. */
function decodedImage(src: string, referrer: ImageProps["referrer"]): HTMLImageElement {
  let img = decoded.get(src);
  if (img) decoded.delete(src);
  else {
    img = new window.Image();
    if (referrer === "none") img.referrerPolicy = "no-referrer";
    img.decoding = "async";
    img.src = src;
  }
  decoded.set(src, img);
  for (const key of decoded.keys()) {
    if (decoded.size <= DECODED_MAX) break;
    decoded.delete(key);
  }
  return img;
}

const ready = (img: HTMLImageElement) => img.complete && img.naturalWidth > 0;

/**
 * The source the `<img>` shows: `src`, once it has decoded, while the one before stays on screen,
 * as the desktop engine does. A source the browser already holds decoded swaps in the same frame.
 */
function useShownSrc(src: string, referrer: ImageProps["referrer"]): string {
  const [shown, setShown] = useReducer((_: string, next: string) => next, src);
  useLayoutEffect(() => {
    if (src === shown) return;
    if (!src || !shown) return setShown(src);
    const img = decodedImage(src, referrer);
    if (ready(img)) return setShown(src);
    let live = true;
    img.decode().then(
      () => live && setShown(src),
      () => live && setShown(src),
    );
    return () => {
      live = false;
    };
  }, [src, shown, referrer]);
  return shown;
}

export function Image(raw: ImageProps) {
  const p = useDirect(raw);
  const h = useHost(p, "rimg");
  const s = h.props.style;
  const wanted = webSrc(p.src);
  const src = useShownSrc(p.preload ? "" : wanted, p.referrer);
  const onLoad = useRef(p.onLoad);
  onLoad.current = p.onLoad;
  // Held past this element's unmount, so the same source mounted again (another tab, a remounted view) paints at once without a fetch.
  useLayoutEffect(() => {
    if (src) decodedImage(src, p.referrer);
  }, [src, p.referrer]);
  useLayoutEffect(() => {
    if (!p.preload || !wanted) return;
    const img = decodedImage(wanted, p.referrer);
    let live = true;
    const tell = () => live && img.naturalWidth > 0 && onLoad.current?.({ src: p.src, w: img.naturalWidth, h: img.naturalHeight });
    if (ready(img)) tell();
    else img.decode().then(tell, () => undefined);
    return () => {
      live = false;
    };
  }, [p.preload, wanted, p.src, p.referrer]);
  if (p.preload) return null;
  if (p.tint) {
    s.backgroundColor = p.tint;
    s.maskImage = `url("${src}")`;
    s.WebkitMaskImage = s.maskImage;
    s.maskSize = p.fit === "cover" ? "cover" : p.fit === "stretch" ? "100% 100%" : "contain";
    s.WebkitMaskSize = s.maskSize;
    s.maskRepeat = "no-repeat";
    s.maskPosition = "center";
    return h.wrap(createElement("div", { ...h.props, role: p.role ?? "img" }));
  }
  s.objectFit = (FIT[p.fit ?? "cover"] ?? "cover") as Css["objectFit"];
  if (p.w === undefined || p.h === undefined) {
    if (p.w === undefined) s.width ??= "auto";
    if (p.h === undefined) s.height ??= "auto";
    s.maxWidth ??= "100%";
    s.maxHeight ??= "100%";
    if (p.w === undefined && p.h === undefined) {
      s.alignSelf ??= "flex-start";
      s.flexShrink = 1;
      s.minWidth ??= 0;
    }
  }
  const loaded = p.onLoad
    ? (e: React.SyntheticEvent<HTMLImageElement>) => {
        const img = e.currentTarget;
        if (img.getAttribute("src") === src) p.onLoad?.({ src: src === wanted ? p.src : src, w: img.naturalWidth, h: img.naturalHeight });
      }
    : undefined;
  return h.wrap(createElement("img", { ...h.props, src: src || undefined, alt: p.label ?? "", draggable: false, decoding: "async", onLoad: loaded, ...(p.referrer === "none" ? { referrerPolicy: "no-referrer" as const } : {}) }));
}

export function Surface(raw: SurfaceProps) {
  const p = useDirect(raw);
  const h = useHost(p, "rimg");
  const s = h.props.style;
  s.objectFit = p.fit === "contain" ? "contain" : "fill";
  const button = (b: number) => (["left", "middle", "right", "back", "forward"][b] ?? "other") as "left";
  const point = (e: React.PointerEvent | React.WheelEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  if (p.onPointer) s.touchAction = p.touch ?? "none";
  const pointer = (kind: "move" | "down" | "up" | "leave") => (e: React.PointerEvent) => {
    if (kind === "down") {
      const target = e.currentTarget as HTMLElement;
      target.focus({ preventScroll: true });
      // Moves keep coming while the button is held outside it, as the engine's surfaces do.
      target.setPointerCapture?.(e.pointerId);
    }
    if (kind === "leave" && e.buttons) return;
    p.onPointer?.({ kind, ...point(e), button: kind === "move" || kind === "leave" ? null : button(e.button), buttons: e.buttons, clicks: e.detail, mods: modsOf(e) });
  };
  // Without an image it's a plain box: an <img> with no source doesn't stretch between absolute
  // edges (a replaced element keeps its own size), so an input layer over a chart or map would have none.
  const src = p.src ? webSrc(p.src) || undefined : undefined;
  return h.wrap(createElement(src ? "img" : "div", {
    ...h.props,
    ...(src ? { src, alt: "", draggable: false } : {}),
    tabIndex: 0,
    onPointerMove: p.onPointer ? pointer("move") : undefined,
    onPointerDown: p.onPointer ? pointer("down") : undefined,
    onPointerUp: p.onPointer ? pointer("up") : undefined,
    onPointerCancel: p.onPointer ? pointer("up") : undefined,
    onPointerLeave: p.onPointer ? pointer("leave") : undefined,
    onWheel: p.onWheel ? (e: React.WheelEvent) => p.onWheel?.({ ...point(e), dx: -e.deltaX, dy: -e.deltaY, mode: e.deltaMode === 1 ? "line" : "pixel", mods: modsOf(e) }) : undefined,
    onKeyDown: p.onKeyRaw ? (e: React.KeyboardEvent) => { e.preventDefault(); p.onKeyRaw?.({ type: "down", key: e.key, text: e.key.length === 1 ? e.key : null, mods: modsOf(e) }); } : undefined,
    onKeyUp: p.onKeyRaw ? (e: React.KeyboardEvent) => p.onKeyRaw?.({ type: "up", key: e.key, text: null, mods: modsOf(e) }) : undefined,
  }));
}

/** An element whose media plays in a frame (`referrer="none"`): the engine's media commands reach it here. */
export type FramedMediaHost = HTMLElement & { __runeMedia?: HTMLMediaElement };

/**
 * The media element inside a `referrer="none"` frame, made on first use. `<video>` and `<audio>`
 * take no `referrerpolicy` (only images, links, frames and fetch do), so a View's media plays in
 * a frame of its own: a same-origin blank document whose referrer meta, set before the element
 * exists, keeps the page's address off every request it makes (the first load and each range
 * request a seek sends). The page's own policy, and what Stripe sees, are unchanged. Styles go on
 * through CSSOM, which no content security policy refuses.
 */
function framedMedia(frame: HTMLIFrameElement | null, kind: "video" | "audio"): HTMLMediaElement | null {
  const doc = frame?.contentDocument;
  if (!doc?.head || !doc.body) return null;
  const found = doc.getElementById("m");
  if (found) return found as HTMLMediaElement;
  const meta = doc.createElement("meta");
  meta.name = "referrer";
  meta.content = "no-referrer";
  doc.head.append(meta);
  for (const el of [doc.documentElement, doc.body]) Object.assign(el.style, { margin: "0", width: "100%", height: "100%", overflow: "hidden", background: "transparent", colorScheme: "normal" });
  const media = doc.createElement(kind);
  media.id = "m";
  Object.assign(media.style, { display: "block", width: "100%", height: "100%" });
  media.setAttribute("playsinline", "");
  doc.body.append(media);
  return media;
}

export function Media(kind: "video" | "audio") {
  const Component = (raw: MediaProps) => {
    const p = useDirect(raw);
    const h = useHost(p, "rimg");
    const framed = p.referrer === "none";
    const frame = useRef<HTMLIFrameElement | null>(null);
    // A frame moved in the page loads a fresh blank document: make the element again.
    const [, reload] = useReducer((n: number) => n + 1, 0);
    h.props.style.objectFit = p.fit ?? "contain";
    const src = webSrc(p.src);
    // React writes `muted` only when the element is made, so later changes (the mute button) and the volume go on the element itself.
    const volume = Math.min(1, Math.max(0, typeof p.volume === "number" && Number.isFinite(p.volume) ? p.volume : 1));
    useLayoutEffect(() => {
      const host = h.el.current as FramedMediaHost | null;
      const media = framed ? framedMedia(frame.current, kind) : (host as HTMLMediaElement | null);
      if (!media) return;
      if (media.muted !== !!p.muted) media.muted = !!p.muted;
      if (media.volume !== volume) media.volume = volume;
      if (!framed || !host) return;
      host.__runeMedia = media;
      media.style.objectFit = p.fit ?? "contain";
      media.autoplay = !!p.autoplay;
      media.loop = !!p.loopMedia;
      media.preload = "metadata";
      if ((media.getAttribute("src") ?? "") !== src) {
        if (src) media.src = src;
        else media.removeAttribute("src");
      }
    });
    if (framed) {
      h.props.style.position ??= "relative";
      return h.wrap(
        createElement(
          "div",
          h.props,
          createElement("iframe", {
            ref: frame,
            onLoad: reload,
            tabIndex: -1,
            "aria-hidden": true,
            style: { position: "absolute", inset: 0, width: "100%", height: "100%", border: 0, pointerEvents: "none", borderRadius: "inherit", background: "transparent", colorScheme: "normal" },
          }),
        ),
      );
    }
    return h.wrap(createElement(kind, { ...h.props, src: src || undefined, autoPlay: p.autoplay, muted: p.muted, loop: p.loopMedia, playsInline: true, preload: "metadata" }));
  };
  Component.displayName = kind;
  return Component;
}

export function List(raw: ListProps) {
  const p = useDirect(raw);
  const h = useHost(p, "r col");
  const last = useRef("");
  const wants = !!p.onVisibleRows;
  const latest = useRef(p);
  latest.current = p;
  useLayoutEffect(() => {
    const el = h.el.current;
    if (!el || !wants) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const scroller = el.closest(".sy") as HTMLElement | null;
      const view = (scroller ?? document.documentElement).getBoundingClientRect();
      // Rows stack down the list: find the first one reaching into view, then walk to the last
      // (a windowed View List has thousands of rows; reading every rect each frame adds up).
      const rows = el.children;
      let lo = 0;
      let hi = rows.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (rows[mid]!.getBoundingClientRect().bottom > view.top) hi = mid;
        else lo = mid + 1;
      }
      let first = -1;
      let lastRow = -1;
      for (let i = lo; i < rows.length; i++) {
        const r = rows[i]!.getBoundingClientRect();
        if (r.top >= view.bottom) break;
        if (r.bottom > view.top) {
          if (first < 0) first = i;
          lastRow = i;
        }
      }
      if (first < 0) first = lastRow = 0;
      const key = `${first}:${lastRow}:${rows.length}`;
      if (key === last.current) return;
      last.current = key;
      latest.current.onVisibleRows?.({ first, last: lastRow, end: rows.length });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    schedule();
    const scroller = el.closest(".sy");
    scroller?.addEventListener("scroll", schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    const mo = new MutationObserver(schedule);
    mo.observe(el, { childList: true });
    return () => {
      cancelAnimationFrame(frame);
      scroller?.removeEventListener("scroll", schedule);
      ro.disconnect();
      mo.disconnect();
    };
  }, [wants]);
  return h.wrap(createElement("div", h.props, p.children));
}

export function Webview(raw: WebviewProps) {
  const p = useDirect(raw);
  const h = useHost({ ...p, id: undefined }, "rwv");
  const frame = useRef<HTMLIFrameElement | null>(null);
  const latest = useRef(p);
  latest.current = p;
  // `html` runs in the canvas host (hosted-html.ts); a new page is a new frame, so nothing of the old one stays.
  const hosted = p.html !== undefined;
  const generation = useRef({ html: p.html, count: 0 });
  if (generation.current.html !== p.html) generation.current = { html: p.html, count: generation.current.count + 1 };
  const pageCount = generation.current.count;
  useLayoutEffect(() => {
    const f = frame.current;
    if (!f || !p.id) return;
    register(p.id, f);
    return () => unregister(p.id!, f);
  }, [p.id, pageCount]);
  useLayoutEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const f = frame.current;
      if (!f || e.source !== f.contentWindow) return;
      const q = latest.current;
      const fromHost = (q.html !== undefined || loadedHtml(f) !== undefined) &&
        answerHost(f, e.data, () => withPreload(loadedHtml(f) ?? q.html ?? "", q.preload), () => q.onLoad?.({ phase: "finished", url: "about:srcdoc" }));
      if (!fromHost) q.onMessage?.({ data: e.data, targetOrigin: e.origin });
    };
    window.addEventListener("message", onMessage);
    latest.current.onReady?.();
    return () => window.removeEventListener("message", onMessage);
  }, []);
  useLayoutEffect(() => {
    if (frame.current) clearLoadedHtml(frame.current);
  }, [p.html, p.url]);
  const s = h.props.style;
  if (!p.transparent) s.colorScheme = "normal";
  return h.wrap(createElement("div", h.props, createElement("iframe", {
    key: hosted ? `html:${pageCount}` : "url",
    ref: frame,
    src: hosted ? hostedPageUrl() : p.url,
    ...(hosted ? { sandbox: HOSTED_SANDBOX, referrerPolicy: "no-referrer" as const } : {}),
    allow: p.microphone ? "microphone; clipboard-read; clipboard-write; autoplay; fullscreen" : "clipboard-read; clipboard-write; autoplay; fullscreen",
    style: { background: p.transparent ? "transparent" : undefined, borderRadius: s.borderRadius },
    onLoad: (e: React.SyntheticEvent<HTMLIFrameElement>) => {
      const q = latest.current;
      // A hosted page has loaded when the host says it has written it (above).
      if (q.html !== undefined || loadedHtml(e.currentTarget) !== undefined) return;
      let url = q.url ?? "about:blank";
      try { url = e.currentTarget.contentWindow?.location.href ?? url; } catch {}
      q.onLoad?.({ phase: "finished", url });
      try {
        const title = e.currentTarget.contentDocument?.title;
        if (title) q.onTitle?.(title);
      } catch {}
    },
  })));
}

/** The main window fills the page; every other window kind has no place in a browser tab and renders nothing. */
export function Window(p: WindowProps) {
  const isMain = !p.kind || p.kind === "main";
  const latest = useRef(p);
  latest.current = p;
  useLayoutEffect(() => {
    if (!isMain) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const chord = matchChord(latest.current.keys, e);
      if (!chord) return;
      e.preventDefault();
      latest.current.onKey?.({ key: e.key, chord, mods: modsOf(e) });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isMain]);
  useLayoutEffect(() => {
    if (isMain && p.title) document.title = p.title;
  }, [isMain, p.title]);
  if (!isMain) return null;
  const style: Css = {};
  const bg = p.bg ?? p.fill;
  if (bg) style.backgroundColor = bg;
  if (p.zoom && p.zoom !== 1) style.zoom = p.zoom;
  return createElement("div", { className: "r win", style, dir: p.dir, "data-window": p.id }, p.children);
}
