import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ViewSnapshot } from "@stella/views/session";
import { injectHtmlViewBridge, isHtmlViewPageMessage, type HtmlViewHostMessage, type HtmlViewInit, type HtmlViewInsets } from "@stella/views/html-view";
import type { HtmlPageState, WebviewMessage } from "../../host/rune-jsx/props";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { onPhone } from "../shell/phone";

type Theme = HtmlViewInit["theme"];

const engineFeatures = (): Set<string> =>
  new Set((typeof process !== "undefined" ? (process.env?.STELLA_RUNE_ENGINE_FEATURES ?? "") : "").split(/[\s,]+/u).filter(Boolean));

/** The phone's platform (`__native.env.platform`), or null off the phone. */
const phonePlatform = (): "ios" | "android" | null => {
  if (!onPhone()) return null;
  const platform = (globalThis as { __native?: { env?: { platform?: string } } }).__native?.env?.platform;
  return platform === "android" ? "android" : "ios";
};

/**
 * A card's still page on the phone is a live WebView laid out at `width` CSS px and scaled to its
 * box (the phone has no engine page to take a picture of): the page's own viewport goes, ours stays.
 */
const withLayoutWidth = (html: string, width: number): string => {
  const meta = `<meta name="viewport" content="width=${Math.round(width)}, user-scalable=no">`;
  const stripped = html.replace(/<meta\b[^>]*\bname\s*=\s*["']?viewport["']?[^>]*>/giu, "");
  const head = /<head\b[^>]*>/iu.exec(stripped);
  if (head) return stripped.slice(0, head.index + head[0].length) + meta + stripped.slice(head.index + head[0].length);
  return meta + stripped;
};

/**
 * An inline page in the phone's WebView lays out at the bubble's width, as the engine lays it out, instead of WebKit's
 * 980 px desktop default scaled down; a page that names its own viewport keeps it.
 */
const withDeviceWidth = (html: string): string => {
  if (/<meta\b[^>]*\bname\s*=\s*["']?viewport/iu.test(html)) return html;
  const meta = `<meta name="viewport" content="width=device-width, initial-scale=1">`;
  const head = /<head\b[^>]*>/iu.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + meta + html.slice(head.index + head[0].length);
  return meta + html;
};

/**
 * The engine draws HTML views itself (Blitz + Hermes, with the page bridge) unless STELLA_NATIVE_HTML=0. The phone's
 * engine always has it (its bundle only ever runs on the binary it was built with, js/polyfills.ts).
 */
export const nativeHtmlViews = (): boolean =>
  (typeof process === "undefined" || process.env?.STELLA_NATIVE_HTML !== "0") && engineFeatures().has("html-page-bridge");

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
};

const messageData = (raw: unknown): unknown => {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

export type HtmlViewFrameProps = {
  id: string;
  filePath: string;
  snapshot: ViewSnapshot & { html: string };
  theme: Theme;
  title?: string;
  kind?: "view" | "app";
  insets?: HtmlViewInsets;
  /** A picture of the view (a card): never live. Drawn by the engine, or on the phone in its WebView (calls refused). */
  still?: boolean;
  /** On the phone, a still in the WebView lays its page out this wide (CSS px) and the WebView scales it to its box. */
  layoutWidth?: number;
  /** Rounds the phone's WebView (a card's tile), which Rune's clip doesn't reach. */
  radius?: number;
  /** The WebView finished loading the page. */
  onLoaded?: () => void;
  /** The page painted (natively) or must leave for the WebView, for a still that waits on it. */
  onPainted?: (state: { native: true; ms: number } | { native: false; reason: string }) => void;
  /**
   * A page inside a chat message: laid on the bubble (`transparent`, the bubble's text colour and font, no body margin),
   * `h` tall, reporting its document height to `onContent` and each frame painted at a new size to `onFramed`.
   */
  inline?: { textColor: string; h: number; sleep: 0 | 1 | 2; onContent: (h: number) => void; onFramed: () => void };
};

/**
 * Inline pages on the phone draw at most this many frames a second. A page's animation frames come at the display's
 * rate (60, or 120 on ProMotion), so one animated widget in a reply (a clock, a live chart) kept the phone painting
 * and uploading the page every frame for as long as the chat was open. At 30 its motion still reads as smooth.
 */
const INLINE_PAGE_FPS = 30;

/**
 * Paces the page's `requestAnimationFrame` to `fps`: the page's callbacks run together in a real animation frame at
 * most every 1000/fps ms, and a frame that comes sooner runs nothing (so the page changes nothing and nothing is
 * painted or uploaded for it). A page whose frames already come slower than that runs exactly as before. CSS
 * animations and transitions keep the renderer's own rate. Put first in the document, before the page's scripts.
 */
const framePacing = (fps: number): string =>
  `<script data-stella-frame-pacing>(function () {
  var raf = window.requestAnimationFrame, caf = window.cancelAnimationFrame;
  if (typeof raf !== "function" || window.__stellaFramePacing) return;
  window.__stellaFramePacing = ${fps};
  var step = 1000 / ${fps}, queue = [], nextId = 0, pending = 0, last = -1e9;
  var now = function () { return window.performance && performance.now ? performance.now() : Date.now(); };
  function run(t) {
    pending = 0;
    if (!queue.length) return;
    // Within a few ms of the step counts as on time, so a 60 Hz display runs every other frame, not every third.
    if (now() - last < step - 4) { pending = raf.call(window, run); return; }
    last = now();
    var q = queue;
    queue = [];
    for (var i = 0; i < q.length; i++) {
      try { q[i].f(t); } catch (e) { setTimeout(function () { throw e; }, 0); }
    }
  }
  window.requestAnimationFrame = function (f) {
    var id = ++nextId;
    queue.push({ id: id, f: f });
    if (!pending) pending = raf.call(window, run);
    return id;
  };
  window.cancelAnimationFrame = function (id) {
    for (var i = 0; i < queue.length; i++) if (queue[i].id === id) { queue.splice(i, 1); break; }
    if (!queue.length && pending) { caf.call(window, pending); pending = 0; }
  };
})();</script>`;

/** Puts `script` first in the document (in its head, made if it has none), as the view bridge goes in. */
const withFirstScript = (html: string, script: string): string => {
  const head = /<head\b[^>]*>/iu.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + script + html.slice(head.index + head[0].length);
  const root = /<html\b[^>]*>/iu.exec(html);
  if (root) return html.slice(0, root.index + root[0].length) + `<head>${script}</head>` + html.slice(root.index + root[0].length);
  const doctype = /<!doctype[^>]*>/iu.exec(html);
  if (doctype) return html.slice(0, doctype.index + doctype[0].length) + script + html.slice(doctype.index + doctype[0].length);
  return script + html;
};

/** The bubble's look under an inline page's own CSS (which wins: it comes after). */
const inlineBase = (textColor: string): string =>
  `<style data-stella-inline>html,body{margin:0;padding:0;background:transparent;color:${textColor};font-family:system-ui,-apple-system,"Segoe UI",sans-serif;font-size:14px;line-height:1.45}</style>`;

const withInlineBase = (html: string, textColor: string): string => {
  const head = /<head\b[^>]*>/iu.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + inlineBase(textColor) + html.slice(head.index + head[0].length);
  const root = /<html\b[^>]*>/iu.exec(html);
  if (root) return html.slice(0, root.index + root[0].length) + `<head>${inlineBase(textColor)}</head>` + html.slice(root.index + root[0].length);
  return inlineBase(textColor) + html;
};

/**
 * An HTML view's page: the view's document with `window.stella` put in first, drawn by the engine (`<htmlpage>`: Blitz
 * + Hermes, no WebView) or, where the engine can't take it, by the platform's WebView (on the phone, iOS
 * NativeWebViews.swift / Android NativeWebViews.kt). Calls from the page go to the view's session
 * (`stella.views.call`), presses the renderer saw grant the session its gesture, and saved values, data and the theme
 * reach the page as messages (`htmlpage.post` / `webview.post` → `window.__stellaBridge.receive`).
 */
export function HtmlViewFrame({ id, filePath, snapshot, theme: given, title, kind, insets, still = false, layoutWidth, radius, onLoaded, onPainted, inline }: HtmlViewFrameProps) {
  // A page on the phone hears its own platform, so it can lay out for touch.
  const platform = phonePlatform();
  const theme = useMemo<Theme>(() => (platform && given.platform !== platform ? { ...given, platform } : given), [given, platform]);
  const views = globalThis.stella.views;
  const [refused, setRefused] = useState<string | null>(null);
  const native = !refused && nativeHtmlViews();
  const onPaintedRef = useRef(onPainted);
  onPaintedRef.current = onPainted;
  const inlineRef = useRef(inline);
  inlineRef.current = inline;
  const inlineText = inline?.textColor ?? null;
  const latest = useRef({ snapshot, theme, insets });
  latest.current = { snapshot, theme, insets };
  /** What the page holds: the values it was started with, its own changes and what it was sent since. */
  const known = useRef<{ storage: Record<string, unknown>; data: unknown; theme: Theme; insets: HtmlViewInsets | undefined } | null>(null);
  const nonce = useRef<string | null>(null);

  const html = useMemo(() => {
    const { snapshot: s, theme: th, insets: ins } = latest.current;
    const storage = { ...(s.storage ?? {}) };
    known.current = { storage: { ...storage }, data: s.data ?? null, theme: th, insets: ins };
    nonce.current = null;
    const doc = inlineText === null ? snapshot.html : withInlineBase(snapshot.html, inlineText);
    const page = native || !platform ? doc : still && layoutWidth ? withLayoutWidth(doc, layoutWidth) : inlineText !== null ? withDeviceWidth(doc) : doc;
    const bridged = injectHtmlViewBridge(page, {
      storage,
      data: s.data ?? null,
      theme: th,
      ...(ins ? { insets: ins } : {}),
      ...(kind ? { kind } : {}),
      ...(title ? { title } : {}),
      ...(still ? { live: false } : {}),
    });
    // An inline page on the phone animates at INLINE_PAGE_FPS (a page opened on its own keeps the display's rate).
    return platform && inlineText !== null ? withFirstScript(bridged, framePacing(INLINE_PAGE_FPS)) : bridged;
    // The page restarts only for new source, a theme flip or a renderer change; everything else reaches it as a message.
  }, [snapshot.html, theme.dark, native, still, kind, title, layoutWidth, platform, inlineText]);

  const post = useCallback(
    (message: HtmlViewHostMessage) => {
      const engine = stella.engine as unknown as {
        htmlpage?: { post(id: string, data: unknown): Promise<void> };
        webview: { post(id: string, data: unknown): Promise<void> };
      };
      const sent = native ? engine.htmlpage?.post(`${id}-native`, message) : engine.webview.post(id, message);
      void sent?.catch(() => undefined);
    },
    [id, native],
  );

  useEffect(() => {
    const page = known.current;
    if (!page) return;
    const storage = snapshot.storage ?? {};
    for (const key of new Set([...Object.keys(storage), ...Object.keys(page.storage)])) {
      const value = Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : undefined;
      const held = Object.prototype.hasOwnProperty.call(page.storage, key) ? page.storage[key] : undefined;
      if (sameValue(value, held)) continue;
      if (value === undefined) delete page.storage[key];
      else page.storage[key] = value;
      post({ type: "stella:view-storage", key, value: value === undefined ? null : value });
    }
    const data = snapshot.data ?? null;
    if (!sameValue(data, page.data)) {
      page.data = data;
      post({ type: "stella:view-data", data });
    }
  }, [snapshot.storage, snapshot.data, post]);

  useEffect(() => {
    const page = known.current;
    if (!page) return;
    if (!sameValue(page.theme, theme)) {
      page.theme = theme;
      post({ type: "stella:view-theme", theme });
    }
    if (insets && !sameValue(page.insets, insets)) {
      page.insets = insets;
      post({ type: "stella:view-insets", insets });
    }
  }, [theme, insets, post]);

  // A WebView has no paint report: for an inline page, the document height it sends (on load and as it changes) stands
  // in for the native page's `content` state, and the frame after the bubble took that height for `resized`.
  const [webH, setWebH] = useState<number | null>(null);
  useEffect(() => {
    if (webH !== null) inlineRef.current?.onContent(webH);
  }, [webH]);
  const inlineH = inline?.h;
  useEffect(() => {
    if (webH !== null) inlineRef.current?.onFramed();
  }, [webH, inlineH]);

  const onPage = useCallback(
    (raw: unknown, fromWebview: boolean) => {
      const m = messageData(raw);
      if (!isHtmlViewPageMessage(m)) return;
      if (m.type === "stella:view-ready" || m.type === "stella:view-size") {
        if (fromWebview && typeof m.height === "number" && m.height > 0) setWebH(Math.ceil(m.height));
        return;
      }
      if (still || !views) return;
      if (m.type === "stella:view-hello") {
        if (fromWebview && nonce.current === null && typeof m.nonce === "string" && m.nonce.length >= 16) nonce.current = m.nonce;
        return;
      }
      if (m.type === "stella:view-press") {
        if (fromWebview && nonce.current !== null && m.nonce === nonce.current) views.press?.(filePath);
        return;
      }
      if (m.type !== "stella:view-call") return;
      const { id: callId, method } = m;
      const args = Array.isArray(m.args) ? m.args : [];
      const page = known.current;
      if (page) {
        if (method === "storage.set" && typeof args[0] === "string") page.storage[args[0]] = args[1];
        else if (method === "storage.remove" && typeof args[0] === "string") delete page.storage[args[0]];
        else if (method === "storage.clear") page.storage = {};
      }
      const progress = m.progress ? (v: unknown) => post({ type: "stella:view-progress", id: callId, v: v === undefined ? null : v }) : undefined;
      void Promise.resolve()
        .then(() => {
          if (!views.call) throw new Error("This Stella can't answer an HTML view's calls.");
          return views.call(filePath, method, args, progress);
        })
        .then(
          (v) => post({ type: "stella:view-reply", id: callId, ok: true, v: v === undefined ? null : v }),
          (e: unknown) => post({ type: "stella:view-reply", id: callId, ok: false, e: e instanceof Error ? e.message : String(e) }),
        );
    },
    [views, filePath, post, still],
  );

  if (native) {
    return (
      <htmlpage
        id={`${id}-native`}
        {...(inline ? { h: inline.h, transparent: true, pageSleep: inline.sleep } : { grow: 1, minH: 0 })}
        w="full"
        html={html}
        dark={theme.dark}
        {...(still ? { inert: true } : {})}
        onPageState={(e: HtmlPageState) => {
          if (e.state === "fallback") {
            console.info(`[html-view] ${filePath} opens in the WebView: ${e.reason}`);
            onPaintedRef.current?.({ native: false, reason: e.reason });
            setRefused(e.reason);
          } else if (e.state === "navigate") {
            if (!still && /^https?:\/\//iu.test(e.url)) openExternalUrl(e.url);
          } else if (e.state === "painted") {
            console.info(`[html-view] ${filePath} painted natively in ${Math.round(e.ms)} ms (${theme.dark ? "dark" : "light"}${still ? ", still" : ""}${inline ? ", inline" : ""})`);
            onPaintedRef.current?.({ native: true, ms: e.ms });
            inlineRef.current?.onFramed();
          } else if (e.state === "resized") {
            inlineRef.current?.onFramed();
          } else if (e.state === "content") {
            inlineRef.current?.onContent(e.h);
          }
        }}
        onPageMessage={(e: { data: unknown }) => onPage(e.data, false)}
        onPagePress={() => {
          if (!still) views?.press?.(filePath);
        }}
      />
    );
  }
  // A still in the WebView only on the phone, laid out at `layoutWidth` and scaled by the WebView (calls refused):
  // Rune's own scale doesn't reach a native WebView.
  if (still && (!platform || !layoutWidth)) return null;
  // An inline page far off screen lets its WebView go (each is a process of its own) and keeps its place; it loads
  // again when it comes near. The engine's pages do the same at this level (`pageSleep` 2).
  if (inline?.sleep === 2) return <box w="full" h={inline.h} />;
  return (
    <webview
      id={id}
      {...(inline ? { h: inline.h } : { grow: 1, minH: 0 })}
      w="full"
      {...(radius ? { radius } : {})}
      label={title ?? "View"}
      {...(onLoaded ? { onLoad: (e: { phase: string }) => (e.phase === "finished" ? onLoaded() : undefined) } : {})}
      transparent
      html={html}
      onMessage={(m: WebviewMessage) => {
        // The phone's WebView says whether the user's own tap or typing in the page made this
        // message (WebviewMessage.activated): that is the press a gated call (send) needs, as
        // the engine's pagePress is on the desktop. The page can't set it.
        if (m.activated && !still) views?.press?.(filePath);
        onPage(m.data, true);
      }}
    />
  );
}