import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DocumentMedia } from "./document-media";
import { injectCanvasActionBridge } from "@stella/contracts/canvas-actions";
import { injectCanvasBridge } from "@stella/contracts/canvas-bridge";
import { dispatchComposeText } from "@/shared/lib/stella-orb-chat";
import { useViewerWindow } from "@/shell/workspace-stage/viewer-item-context";
import type { HtmlPageState, Layout, WebviewMessage, WebviewRequest } from "../../../../host/rune-jsx/props";
import { useRetainedSurfaceActive } from "../../../kit";
import { useTokens, fixed } from "../../../theme";
import { onPhone, useViewerInsets } from "../../phone";
import { publishCanvasSelection } from "../../selection/AskStellaSelectionChip";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { useTheme } from "@/context/theme-context";

/** Local HTML documents open in the engine's own renderer unless STELLA_NATIVE_HTML=0. */
const nativeHtmlPages = () => process.env.STELLA_NATIVE_HTML !== "0";

export type CanvasFrameSource = { src: string } | { html: string; media?: DocumentMedia };

/**
 * Added on the phone: the WebView's box ends above the keyboard and shrinks as it rises, so the field being
 * typed in is scrolled back into view (as HtmlViewFrame's KEEP_FIELD_IN_VIEW does for saved Views).
 */
const KEEP_FIELD_IN_VIEW = `addEventListener("resize", () => {
  const e = document.activeElement;
  if (e && (e.isContentEditable || /^(INPUT|TEXTAREA)$/.test(e.tagName))) e.scrollIntoView({ block: "nearest" });
});`;

const OUTGOING = ["stella:canvas-link", "stella:canvas-open-external", "stella:canvas-compose", "stella:canvas-selection", "stella:canvas-scrolled", "stella:rune-canvas-port-out"];

/**
 * In an `<iframe>` the canvas bridges talk to `window.parent` and take the action port from a
 * message whose `source` is the parent. A top-level WebView has no parent, so the page is its own
 * parent: host messages are posted by the page to itself (`source === parent` holds), the bridges'
 * outgoing messages are forwarded to the host, and the action port is a channel made in the page.
 * On the web the page is an iframe (the web host's canvas host) whose parent is the app: the
 * bridges talk to it as they are; only the action port is made in the page, as here, and handed to
 * the bridge as if from the parent, since the host's `engine.webview.post` carries no ports.
 */
const CANVAS_PRELOAD = `(() => {
  const bridge = window.__stellaBridge;
  const framed = !bridge && window.parent !== window;
  if (framed ? window.__stellaCanvasPreload : !bridge || bridge.canvas) return;
  const host = window.parent;
  const toHost = framed ? (data) => host.postMessage(data, "*") : bridge.post;
  const outgoing = new Set(${JSON.stringify(OUTGOING)});
  let port = null;
  const openPort = (handOver) => {
    if (port) port.close();
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = (event) => toHost({ type: "stella:rune-canvas-port-out", data: event.data }, "*");
    handOver(channel.port2);
  };
  if (framed) {
    window.__stellaCanvasPreload = true;
    window.addEventListener("message", (event) => {
      const data = event.data;
      if (event.source !== host || !data) return;
      if (data.type === "stella:rune-canvas-port") {
        event.stopImmediatePropagation();
        openPort((theirs) => window.dispatchEvent(new MessageEvent("message", { data: { type: "stella:canvas-port" }, source: host, ports: [theirs] })));
      } else if (data.type === "stella:rune-canvas-port-in") {
        event.stopImmediatePropagation();
        if (port) port.postMessage(data.data);
      }
    }, true);
  } else {
    try { Object.defineProperty(window, "parent", { get: () => window, configurable: true }); } catch {}
    try { Object.defineProperty(window, "top", { get: () => window, configurable: true }); } catch {}
    bridge.canvas = true;
    bridge.receive = (data) => {
      if (data && data.type === "stella:rune-canvas-port") {
        openPort((theirs) => window.postMessage({ type: "stella:canvas-port" }, "*", [theirs]));
        return;
      }
      if (data && data.type === "stella:rune-canvas-port-in") {
        if (port) port.postMessage(data.data);
        return;
      }
      if (data && data.type === "stella:web-insets") {
        if (lastBg) toHost({ ...data, bg: lastBg }, "*");
        else toHost(data, "*");
        return;
      }
      window.postMessage(data, "*");
    };
    window.addEventListener("message", (event) => {
      if (event.source !== window || !event.data || !outgoing.has(event.data.type)) return;
      toHost(event.data, "*");
    }, true);
  }
  let scheme = null;
  let lastBg = null;
  const toHex = (css) => {
    if (!css) return null;
    const m = css.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/);
    if (!m) return null;
    if (m[4] !== undefined && Number(m[4]) < 0.05) return null;
    return "#" + [m[1], m[2], m[3]].map((v) => Number(v).toString(16).padStart(2, "0")).join("");
  };
  const reportScheme = () => {
    const root = document.documentElement;
    let next = root ? getComputedStyle(root).colorScheme : "normal";
    if (!next || next === "normal") next = document.querySelector('meta[name="color-scheme"]')?.content || "normal";
    const bg = toHex(document.body && getComputedStyle(document.body).backgroundColor) || toHex(root && getComputedStyle(root).backgroundColor);
    if (next === scheme && bg === lastBg) return;
    scheme = next;
    lastBg = bg;
    if (bg) toHost({ type: "stella:web-insets-bg", bg }, "*");
    toHost({ type: "stella:rune-canvas-color-scheme", scheme, bg }, "*");
  };
  const watchScheme = () => {
    reportScheme();
    const watch = new MutationObserver(reportScheme);
    watch.observe(document.documentElement, { attributes: true });
    if (document.head) watch.observe(document.head, { childList: true, subtree: true, attributes: true, characterData: true });
    if (window.matchMedia) {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      if (mq.addEventListener) mq.addEventListener("change", () => requestAnimationFrame(reportScheme));
    }
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", watchScheme, { once: true });
  else watchScheme();
  window.addEventListener("load", reportScheme);
})();`;

const pageBackdrop = (scheme: string | null, appDark: boolean): string | undefined => {
  if (scheme === null) return undefined;
  const offered = scheme.split(/\s+/).filter((s) => s === "light" || s === "dark");
  const used = offered.includes(appDark ? "dark" : "light") ? (appDark ? "dark" : "light") : (offered[0] ?? "light");
  if ((used === "dark") === appDark) return undefined;
  return used === "dark" ? fixed.page.dark : fixed.page.light;
};

const scrollMemory = new Map<string, { x: number; y: number }>();

const messageData = (m: WebviewMessage): { type?: unknown; [key: string]: unknown } | null => {
  let data: unknown = m.data;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  return data && typeof data === "object" ? (data as { type?: unknown }) : null;
};

const canvasSelection = (data: { [key: string]: unknown }, frame: Layout | null, host: CanvasFrameHost) => {
  if (!data.selected || !frame || typeof data.text !== "string") return null;
  const rect = data.rect && typeof data.rect === "object" ? (data.rect as Record<string, unknown>) : null;
  const { left, top, width, height } = rect ?? {};
  if (typeof left !== "number" || typeof top !== "number" || typeof width !== "number" || typeof height !== "number") return null;
  return {
    text: data.text,
    rect: { x: frame.x + left, y: frame.y + top, w: width, h: height },
    clear: () => host.post({ type: "stella:canvas-selection-clear" }),
  };
};

/**
 * What the page posted, and whether the user's tap or key in it made it, where the web view can
 * tell (the phone's: `WebviewMessage.activated`); `undefined` where it can't.
 */
export type CanvasFrameListener = (data: unknown, activated: boolean | undefined) => void;

export type CanvasFrameHost = {
  post: (data: unknown) => void;
  openPort: (onMessage: CanvasFrameListener) => { post: (data: unknown) => void; close: () => void };
};

const frameHost = (id: string, portListener: { current: CanvasFrameListener | null }): CanvasFrameHost => ({
  post: (data) => void stella.engine.webview.post(id, data).catch(() => {}),
  openPort: (onMessage) => {
    portListener.current = onMessage;
    void stella.engine.webview.post(id, { type: "stella:rune-canvas-port" }).catch(() => {});
    return {
      post: (data) => void stella.engine.webview.post(id, { type: "stella:rune-canvas-port-in", data }).catch(() => {}),
      close: () => {
        if (portListener.current === onMessage) portListener.current = null;
      },
    };
  },
});

export function CanvasFrame({
  id,
  source,
  title,
  onDocument,
  onNavigatedAway,
  onMessage,
  native,
}: {
  id: string;
  source: CanvasFrameSource;
  /** The page as a document the engine can draw itself (a local file); it opens natively and falls back to the WebView when the engine refuses it. */
  native?: { url: string } | null;
  title: string;
  onDocument?: (host: CanvasFrameHost) => void;
  onNavigatedAway?: () => void;
  onMessage?: (data: { type?: unknown; [key: string]: unknown }, host: CanvasFrameHost, activated: boolean | undefined) => void;
}) {
  const viewerWindow = useViewerWindow();
  const portListener = useRef<CanvasFrameListener | null>(null);
  const host = useMemo(() => frameHost(id, portListener), [id]);
  const loads = useRef(0);
  const latest = useRef({ onDocument, onNavigatedAway, onMessage });
  latest.current = { onDocument, onNavigatedAway, onMessage };
  const web = stella.host?.web;
  const protocols = useMemo(() => web?.schemes() ?? [], [web]);
  const raw = "html" in source ? source.html : undefined;
  const assets = "html" in source ? source.media : undefined;
  const media = useMemo(() => raw && assets ? assets.mount(id, raw) : null, [assets, id, raw]);
  const html = media?.html ?? raw;
  const frameRect = useRef<Layout | null>(null);
  const showsChip = useRef(false);
  const isMain = viewerWindow === window;
  const active = useRetainedSurfaceActive();
  useEffect(() => media?.follow(), [media]);
  useEffect(() => { media?.setVisible(active); }, [media, active]);
  const activeRef = useRef(active);
  activeRef.current = active;
  const appDark = useTokens().dark;
  // The phone hides a native view covered by controls in another layer. A scroll
  // inset moves the document, not its native view: give the page a real viewport
  // above the filename row and composer. Opening the filmstrip must not reflow it.
  const viewerInsets = useViewerInsets();
  // In the phone's full-bleed viewer, whose bottom controls ride the keyboard up from `keyboardBase`.
  const phone = onPhone() && viewerInsets.keyboardBase > 0;
  // Bottom padding `mediaBottom` with the keyboard down, growing as the controls are lifted (as phoneViewerKeyboardPad).
  const keyboardPad = useMemo(() => ({ pad: [viewerInsets.keyboardBase, viewerInsets.mediaBottom - viewerInsets.keyboardBase] as [number, number] }), [viewerInsets.keyboardBase, viewerInsets.mediaBottom]);
  const [scheme, setScheme] = useState<string | null>(null);
  const [pageBg, setPageBg] = useState<{ dark: boolean; bg: string } | null>(null);
  const appDarkRef = useRef(appDark);
  appDarkRef.current = appDark;
  const insetsRef = useRef(viewerInsets);
  insetsRef.current = viewerInsets;
  const [nativeRefused, setNativeRefused] = useState(false);
  const mountedAt = useRef(performance.now());
  const darkPage = useTheme().resolvedColorMode === "dark";

  useEffect(() => {
  host.post({ type: "stella:canvas-visibility", active });
}, [active, host]);

  useEffect(() => {
    if (viewerInsets.top > 0) {
      host.post({ type: "stella:web-insets", top: viewerInsets.top, bottom: 0, safeTop: viewerInsets.safeTop });
    }
  }, [host, viewerInsets.top, viewerInsets.safeTop]);

  useEffect(
    () => () => {
      if (showsChip.current) publishCanvasSelection(null);
    },
    [],
  );

  const onLoad = useCallback(
    (e: { phase: "started" | "finished" }) => {
      if (e.phase === "started") { media?.reset(); return; }
      if (insetsRef.current.top > 0) {
        host.post({ type: "stella:web-insets", top: insetsRef.current.top, bottom: 0, safeTop: insetsRef.current.safeTop });
      }
      if (loads.current === 0) console.info(`[html-page] ${id} WebView loaded ${Math.round(performance.now() - mountedAt.current)} ms after mount`);
      const saved = scrollMemory.get(id);
      if (loads.current === 0 && saved) host.post({ type: "stella:canvas-scroll", ...saved });
      if (!activeRef.current) host.post({ type: "stella:canvas-visibility", active: false });
      latest.current.onDocument?.(host);
      loads.current += 1;
      if (loads.current > 1) {
        loads.current = 0;
        latest.current.onNavigatedAway?.();
      }
    },
    [host, id, media],
  );

  const onPageMessage = useCallback(
    (m: WebviewMessage) => {
      const data = messageData(m);
      if (!data) return;
      if (data.type === "stella:view-drive-src") {
        void media?.reply(data, host.post);
        return;
      }
      if (data.type === "stella:rune-canvas-port-out") {
        portListener.current?.(data.data, m.activated);
        return;
      }
      if (data.type === "stella:rune-canvas-color-scheme") {
        if (typeof data.scheme === "string") setScheme(data.scheme);
        if (typeof data.bg === "string") setPageBg({ dark: appDarkRef.current, bg: data.bg });
        return;
      }
      if (data.type === "stella:canvas-scrolled") {
        const { x, y } = data as { x?: unknown; y?: unknown };
        if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) scrollMemory.set(id, { x, y });
      } else if (data.type === "stella:canvas-compose" && typeof data.text === "string" && data.text.trim()) {
        if (isMain && showsChip.current) {
          showsChip.current = false;
          publishCanvasSelection(null);
        }
        dispatchComposeText({ text: data.text.trim(), selectedText: null });
        if (!isMain) window.desktop?.window?.show?.();
      } else if (data.type === "stella:canvas-selection" && isMain) {
        const selection = canvasSelection(data, frameRect.current, host);
        if (selection || showsChip.current) publishCanvasSelection(selection);
        showsChip.current = selection !== null;
      }
      latest.current.onMessage?.(data, host, m.activated);
    },
    [host, id, isMain, media],
  );

  if (!media && native && !nativeRefused && nativeHtmlPages()) {
    return (
      <htmlpage
        id={`${id}-native`}
        grow={1}
        minH={0}
        w="full"
        url={native.url}
        dark={darkPage}
        onPageState={(e: HtmlPageState) => {
          if (e.state === "fallback") {
            console.info(`[html-page] ${native.url} opens in the WebView: ${e.reason}`);
            setNativeRefused(true);
          } else if (e.state === "navigate") {
            openExternalUrl(e.url);
          } else if (e.state === "painted") {
            console.info(`[html-page] ${native.url} painted natively ${Math.round(performance.now() - mountedAt.current)} ms after mount (page ${Math.round(e.ms)} ms)`);
          }
        }}
      />
    );
  }
  const page = (
    <webview
      mb={phone ? 0 : viewerInsets.mediaBottom}
      id={id}
      grow={1}
      minH={0}
      w="full"
      label={title}
      transparent
      fill={(pageBg && pageBg.dark === appDark ? pageBg.bg : undefined) ?? pageBackdrop(scheme, appDark)}
      {...(html !== undefined ? { html } : { url: (source as { src: string }).src })}
      preload={phone ? `${CANVAS_PRELOAD};${KEEP_FIELD_IN_VIEW}` : CANVAS_PRELOAD}
      protocols={protocols}
      onRequest={(r: WebviewRequest) => web?.request(undefined, r)}
      onLoad={onLoad}
      onMessage={onPageMessage}
      onLayout={(r) => {
        frameRect.current = r;
      }}
    />
  );
  // A WebView's page hides while anything Rune draws covers it (native.rs check_covers), the viewer's controls riding
  // the keyboard up included (a field in the page, or the viewer's composer): its frame ends above them, keyboard or not.
  return phone ? (
    <col grow={1} minH={0} w="full" pb={viewerInsets.mediaBottom} keyboard={keyboardPad}>
      {page}
    </col>
  ) : page;
}

export function useHtmlCanvasSource(html: string): { source: CanvasFrameSource | null; error: string | null } {
  const display = window.desktop?.display;
  const register = typeof display?.canvasHtmlUrl === "function" ? display.canvasHtmlUrl : null;
  const hosted = useMemo(() => (register ? null : injectCanvasBridge(injectCanvasActionBridge(html))), [html, register]);
  const [registered, setRegistered] = useState<{ html: string; src: string | null; error: string | null } | null>(null);
  useEffect(() => {
    if (!register) return;
    let cancelled = false;
    void register(html).then(
      ({ url }) => {
        if (!cancelled) setRegistered({ html, src: url, error: null });
      },
      (caught: unknown) => {
        if (!cancelled) setRegistered({ html, src: null, error: caught instanceof Error ? caught.message : String(caught) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [html, register]);
  if (hosted !== null) return { source: { html: hosted }, error: null };
  const settled = registered?.html === html ? registered : null;
  return { source: settled?.src ? { src: settled.src } : null, error: settled?.error ?? null };
}
