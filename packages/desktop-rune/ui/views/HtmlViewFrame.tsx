import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ViewSnapshot } from "@stella/views/session";
import { htmlViewFontFaces, injectHtmlViewBridge, isHtmlViewPageMessage, type HtmlViewHostMessage, type HtmlViewInit, type HtmlViewInsets } from "@stella/views/html-view";
import type { HtmlPageState, WebviewMessage } from "../../host/rune-jsx/props";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { MONA_SANS_FILE } from "../theme/fonts";

type Theme = HtmlViewInit["theme"];

const engineFeatures = (): Set<string> =>
  new Set((typeof process !== "undefined" ? (process.env?.STELLA_RUNE_ENGINE_FEATURES ?? "") : "").split(/[\s,]+/u).filter(Boolean));

/** The engine draws HTML views itself (Blitz + Hermes, with the page bridge) unless STELLA_NATIVE_HTML=0. */
export const nativeHtmlViews = (): boolean =>
  (typeof process === "undefined" || process.env?.STELLA_NATIVE_HTML !== "0") && engineFeatures().has("html-page-bridge");

/** A local file path as a `file:` URL (POSIX or Windows), or null for anything else (a web asset URL). */
const fileUrl = (file: string): string | null => {
  const posix = file.replace(/\\/gu, "/");
  const drive = /^[A-Za-z]:\//u.test(posix);
  if (!drive && !posix.startsWith("/")) return null;
  const parts = posix.split("/").map((part, i) => (drive && i === 0 ? part : encodeURIComponent(part)));
  return `file://${drive ? "/" : ""}${parts.join("/")}`;
};

/** Stella's Mona Sans for pages the engine draws (it reads the app's own font file), so views can name it; the WebView and the web keep the page's fallback fonts. */
const nativeFontFaces = (() => {
  let faces: string | undefined;
  return () => {
    if (faces === undefined) {
      const url = fileUrl(MONA_SANS_FILE);
      faces = url ? htmlViewFontFaces(url) : "";
    }
    return faces;
  };
})();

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
  /** A picture of the view (a card or the tool's shot): drawn, never live, and never in a WebView. */
  still?: boolean;
  /** The page painted (natively) or must leave for the WebView, for a still that waits on it. */
  onPainted?: (state: { native: true; ms: number } | { native: false; reason: string }) => void;
  /** The page is on screen: painted by the engine, or written into the WebView. */
  onShown?: () => void;
  /**
   * A page inside a chat message: laid on the bubble (`transparent`, the bubble's text colour and font, no body margin),
   * `h` tall, reporting its document height to `onContent` and each frame painted at a new size to `onFramed`.
   */
  inline?: { textColor: string; h: number; sleep: 0 | 1 | 2; onContent: (h: number) => void; onFramed: () => void };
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
 * An HTML view's page: the view's document with `window.stella` put in first, drawn by the engine
 * (`<htmlpage>`) or, where the engine can't take it, by the WebView. Calls from the page go to the
 * view's session (`stella.views.call`), presses the renderer saw grant the session its gesture,
 * and saved values, data and the theme reach the page as messages.
 */
export function HtmlViewFrame({ id, filePath, snapshot, theme, title, kind, insets, still = false, onPainted, onShown, inline }: HtmlViewFrameProps) {
  const views = globalThis.stella.views;
  const [refused, setRefused] = useState<string | null>(null);
  const native = !refused && nativeHtmlViews();
  const latest = useRef({ snapshot, theme, insets });
  latest.current = { snapshot, theme, insets };
  /** What the page holds: the values it was started with, its own changes and what it was sent since. */
  const known = useRef<{ storage: Record<string, unknown>; data: unknown; theme: Theme; insets: HtmlViewInsets | undefined } | null>(null);
  const nonce = useRef<string | null>(null);
  const onPaintedRef = useRef(onPainted);
  onPaintedRef.current = onPainted;
  const onShownRef = useRef(onShown);
  onShownRef.current = onShown;
  const inlineRef = useRef(inline);
  inlineRef.current = inline;
  const inlineText = inline?.textColor ?? null;

  const html = useMemo(() => {
    const { snapshot: s, theme: th, insets: ins } = latest.current;
    const storage = { ...(s.storage ?? {}) };
    known.current = { storage: { ...storage }, data: s.data ?? null, theme: th, insets: ins };
    nonce.current = null;
    return injectHtmlViewBridge(inlineText === null ? snapshot.html : withInlineBase(snapshot.html, inlineText), {
      storage,
      data: s.data ?? null,
      theme: th,
      ...(ins ? { insets: ins } : {}),
      ...(kind ? { kind } : {}),
      ...(title ? { title } : {}),
      ...(still ? { live: false } : {}),
    }, native ? nativeFontFaces() : "");
    // The page restarts only for new source, a theme flip or a renderer change; everything else reaches it as a message.
  }, [snapshot.html, theme.dark, native, still, kind, title, inlineText]);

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
            onShownRef.current?.();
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
  if (still) return null;
  // An inline page far off screen lets its WebView go (each is a process of its own) and keeps its place; it loads
  // again when it comes near. The engine's pages do the same at this level (`pageSleep` 2).
  if (inline?.sleep === 2) return <box w="full" h={inline.h} />;
  return (
    <webview
      id={id}
      {...(inline ? { h: inline.h } : { grow: 1, minH: 0 })}
      w="full"
      label={title ?? "View"}
      transparent
      html={html}
      onMessage={(m: WebviewMessage) => onPage(m.data, true)}
      onLoad={(e: { phase: string }) => {
        if (e.phase === "finished") onShownRef.current?.();
      }}
    />
  );
}