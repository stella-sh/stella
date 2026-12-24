import { useHtmlViewAudio } from "./html-view-audio";
import { useOwnMediaGrant } from "./view-media-grant";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { translateNow } from "@/shared/i18n";
import type { ViewSnapshot } from "@stella/views/session";
import { HTML_VIEW_DRIVE_OPEN, injectHtmlViewBridge, isHtmlViewPageMessage, runeGameDocument, type HtmlViewHostMessage, type HtmlViewInit, type HtmlViewInsets } from "@stella/views/html-view";
import { isLinkedFilePath } from "@stella/contracts/device-files";
import { viewDriveHrefPath } from "@stella/views/links";
import type { HtmlPageState, WebviewMessage } from "../../host/rune-jsx/props";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { onPhone } from "../shell/phone";
import { htmlViewDrive, htmlViewMedia } from "./html-view-drive";
import { ViewFailed } from "./ViewProblemNote";
import type { OpenViewDrive } from "./ViewRenderer";

type Theme = HtmlViewInit["theme"];

const engineFeatures = (): Set<string> =>
  new Set((typeof process !== "undefined" ? (process.env?.STELLA_RUNE_ENGINE_FEATURES ?? "") : "").split(/[\s,]+/u).filter(Boolean));

/** The phone's platform (`__native.env.platform`), or null off the phone. */
export const phonePlatform = (): "ios" | "android" | null => {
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

/**
 * A page someone can type in: a text input, a textarea or editable text, in its markup or made by its script. The
 * phone's native page only hears a hardware keyboard, so these go to the WebView, whose fields raise the phone's own.
 */
const takesTyping = (html: string): boolean =>
  /<textarea\b|\bcontenteditable\b|createElement\(\s*["'`](?:input|textarea)["'`]/iu.test(html) ||
  (html.match(/<input\b[^>]*/giu) ?? []).some((tag) => !/\btype\s*=\s*\\?["']?(?:button|checkbox|color|file|hidden|image|radio|range|reset|submit)\b/iu.test(tag));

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

export type FramePage = ViewSnapshot & ({ html: string } | { game: string });
export const isFramePage = (snapshot?: ViewSnapshot | null): snapshot is FramePage =>
  !!snapshot && !snapshot.tree && (snapshot.game !== undefined || snapshot.html !== undefined);

export type HtmlViewFrameProps = {
  id: string;
  filePath: string;
  /** Only an opened View or App in this account. Never a share, a still or an inline reply. */
  ownAudio?: boolean;
  snapshot: FramePage;
  /** Retained games pause their frame loop while covered, without losing state. */
  active?: boolean;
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
  /** Whether the page is in the platform's WebView (true) or drawn by the engine; false again when it goes. */
  onWebView?: (on: boolean) => void;
  /** The WebView finished loading the page. */
  onLoaded?: () => void;
  /** The page painted (natively) or must leave for the WebView, for a still that waits on it. */
  onPainted?: (state: { native: true; ms: number } | { native: false; reason: string }) => void;
  /** The page is on screen: painted natively, or its WebView finished loading. */
  onShown?: () => void;
  /**
   * A page inside a chat message: laid on the bubble (`transparent`, the bubble's text colour and font, no body margin),
   * `h` tall, reporting its document height to `onContent` and each frame painted at a new size to `onFramed`.
   */
  inline?: { textColor: string; h: number; sleep: 0 | 1 | 2; onContent: (h: number) => void; onFramed: () => void };
  /**
   * Opens a `stella://drive/<path>` file of this account's Drive, given only on the owner's own surfaces (as `ViewRoot`'s):
   * the page's Drive links open and its Drive pictures load. Without it (a shared page) they do neither.
   */
  openDrive?: OpenViewDrive;
};

/** Run in the phone's WebView page: its box ends above the keyboard and shrinks as that rises, and the field being typed in stays in view. */
const KEEP_FIELD_IN_VIEW = `<script>addEventListener("resize", () => {
  const e = document.activeElement;
  if (e && (e.isContentEditable || /^(INPUT|TEXTAREA)$/.test(e.tagName))) e.scrollIntoView({ block: "nearest" });
});</script>`;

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
export function HtmlViewFrame({ id, filePath, ownAudio = false, snapshot, theme: given, title, kind, insets, still = false, active = true, layoutWidth, radius, onWebView, onLoaded, onPainted, onShown, inline, openDrive }: HtmlViewFrameProps) {
  const onShownRef = useRef(onShown);
  onShownRef.current = onShown;
  // A page on the phone hears its own platform, so it can lay out for touch.
  const platform = phonePlatform();
  const theme = useMemo<Theme>(() => (platform && given.platform !== platform ? { ...given, platform } : given), [given, platform]);
  const views = globalThis.stella.views;
  const [refused, setRefused] = useState<string | null>(null);
  // The phone's native HTML leaf isn't a game player. Use the sandboxed WebView even for stills.
  const game = snapshot.game;
  const phoneGame = game !== undefined && platform !== null;
  const [failedGame, setFailedGame] = useState<string | null>(null);
  // Drive media needs the page-local scheme handler. A dynamically added source can also request this fallback below.
  const typing = useMemo(() => platform !== null && !still && takesTyping(snapshot.html ?? ""), [platform, still, snapshot.html]);
  const native = game === undefined && !refused && !typing && nativeHtmlViews() && !(platform && ownAudio && /stella:\/\/drive\/|stella\.data/iu.test(snapshot.html ?? ""));
  useLayoutEffect(() => {
    if (!onWebView) return;
    onWebView(!native);
    return () => onWebView(false);
  }, [native, onWebView]);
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
  const openDriveRef = useRef(openDrive);
  openDriveRef.current = openDrive;
  const drive = useMemo(() => htmlViewDrive(() => openDriveRef.current), []);

  const mediaDocument = useMemo(() => platform && ownAudio && !still && !inline && game === undefined
    ? crypto.randomUUID() : undefined, [platform, ownAudio, still, !!inline, game, filePath, snapshot.html]);
  const html = useMemo(() => {
    const { snapshot: s, theme: th, insets: ins } = latest.current;
    const storage = { ...(s.storage ?? {}) };
    known.current = { storage: { ...storage }, data: s.data ?? null, theme: th, insets: ins };
    nonce.current = null;
    const init: HtmlViewInit = {
      storage,
      mediaDocument,
      data: s.data ?? null,
      theme: th,
      ...(ins ? { insets: ins } : {}),
      ...(kind ? { kind } : {}),
      ...(title ? { title } : {}),
      ...(still ? { live: false } : {}),
    };
    if (game !== undefined) {
      const doc = runeGameDocument(game, init);
      return platform && still && layoutWidth ? withLayoutWidth(doc, layoutWidth) : doc;
    }
    const doc = inlineText === null ? snapshot.html! : withInlineBase(snapshot.html!, inlineText);
    const page = native || !platform ? doc : still && layoutWidth ? withLayoutWidth(doc, layoutWidth) : inlineText !== null ? withDeviceWidth(doc) : doc;
    return injectHtmlViewBridge(page, init, platform && !native && !still ? KEEP_FIELD_IN_VIEW : "");
    // A theme flip reloads legacy documents, but a game hears it live, without a restart.
  }, [snapshot.html, game, game === undefined && theme.dark, native, still, kind, title, layoutWidth, platform, inlineText, mediaDocument]);

  // A native chat card is a picture, not another live copy of the app. Match the desktop
  // engine's settling window, starting after paint and again for late data or Drive images.
  // The phone's pageSleep 1 keeps the last pixels and parks the entire page (including timers).
  const nativeStill = onPhone() && native && still;
  const [revision, setRevision] = useState(0);
  const [frozen, setFrozen] = useState<{ html: string; revision: number } | null>(null);
  const refreshStill = useCallback(() => {
    if (nativeStill) setRevision((n) => n + 1);
  }, [nativeStill]);
  useEffect(() => {
    if (!nativeStill || !revision) return;
    const timer = setTimeout(() => setFrozen({ html, revision }), 1200);
    return () => clearTimeout(timer);
  }, [nativeStill, html, revision]);

  /** The document the WebView last finished loading. */
  const loadedHtml = useRef<string | null>(null);
  const post = useCallback(
    (message: HtmlViewHostMessage) => {
      refreshStill();
      const engine = stella.engine as unknown as {
        htmlpage?: { post(id: string, data: unknown): Promise<void> };
        webview: { post(id: string, data: unknown): Promise<void> };
      };
      const sent = native ? engine.htmlpage?.post(`${id}-native`, message) : engine.webview.post(id, message);
      void sent?.catch(() => undefined);
    },
    [id, native, refreshStill],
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

  const liveGame = phoneGame && !still;
  useEffect(() => {
    if (liveGame) post({ type: "stella:view-active", active });
  }, [active, liveGame, post]);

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

  const grant = useOwnMediaGrant(ownAudio && !still && !inline ? filePath : null);
  const { audio, player } = useHtmlViewAudio(html, grant.allowed, post);
  const media = useMemo(() => htmlViewMedia(id, platform, grant), [id, platform, grant, html]);
  useEffect(media.follow, [media]);
  useEffect(() => { media.setVisible(active); }, [media, active]);

  const onPage = useCallback(
    (raw: unknown, fromWebview: boolean) => {
      const m = messageData(raw);
      if (!isHtmlViewPageMessage(m)) return;
      if (m.type === "stella:game-error") {
        if (game !== undefined && !still) {
          setFailedGame(game);
          onShownRef.current?.();
        }
        return;
      }
      if (m.type === "stella:view-ready" || m.type === "stella:view-size") {
        if (fromWebview && typeof m.height === "number" && m.height > 0) setWebH(Math.ceil(m.height));
        return;
      }
      if (m.type === "stella:view-drive-src") {
        if (!mediaDocument || m.document !== mediaDocument) return;
        if (!fromWebview) { setRefused("Drive media"); return; }
        const pictureId = m.id;
        if (typeof pictureId !== "number") return;
        void media.resolve(m.src).catch(() => null).then((url) => {
          const problem = !url && grant.allowed() ? (isLinkedFilePath(viewDriveHrefPath(m.src) ?? "")
            ? translateNow("cloudDrive.file.peerOffline") : translateNow("cloudDrive.file.copyLoadFailed")) : undefined;
          post({ type: "stella:view-drive-src", id: pictureId, url, ...(problem ? { problem, retry: translateNow("common.tryAgain") } : {}) });
        });
        return;
      }
      if (still || !views) return;
      // Phone WebViews have platform-attested activation. Do not also trust a game's own
      // iframe handshake; only the web player needs it.
      if (phoneGame && (m.type === "stella:view-hello" || m.type === "stella:view-press")) return;
      if (m.type === "stella:view-hello") {
        if (fromWebview && nonce.current === null && typeof m.nonce === "string" && m.nonce.length >= 16) nonce.current = m.nonce;
        return;
      }
      if (m.type === "stella:view-press") {
        if (fromWebview && nonce.current !== null && m.nonce === nonce.current) {
          audio.pressed();
          drive.pressed();
          views.press?.(filePath);
        }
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
      if (method === HTML_VIEW_DRIVE_OPEN) {
        try {
          drive.open(args[0]);
          post({ type: "stella:view-reply", id: callId, ok: true, v: null });
        } catch (e) {
          post({ type: "stella:view-reply", id: callId, ok: false, e: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      const progress = m.progress ? (v: unknown) => post({ type: "stella:view-progress", id: callId, v: v === undefined ? null : v }) : undefined;
      void Promise.resolve()
        .then(() => {
          if (method === "drive.audio") return audio.command(args);
          if (!views.call) throw new Error("This Stella can't answer an HTML view's calls.");
          return views.call(filePath, method, args, progress);
        })
        .then(
          (v) => post({ type: "stella:view-reply", id: callId, ok: true, v: v === undefined ? null : v }),
          (e: unknown) => post({ type: "stella:view-reply", id: callId, ok: false, e: e instanceof Error ? e.message : String(e) }),
        );
    },
    [views, filePath, post, audio, still, drive, game, phoneGame, mediaDocument, media, grant],
  );

  if (game !== undefined && failedGame === game) {
    return <col grow={1} center pad={24}><ViewFailed onRetry={() => setFailedGame(null)} /></col>;
  }
  if (native) {
    return (
      <>
        <htmlpage
          id={`${id}-native`}
          {...(inline ? { h: inline.h, transparent: true, pageSleep: inline.sleep } : { grow: 1, minH: 0 })}
          w="full"
          html={html}
          dark={theme.dark}
          {...(still ? { inert: true } : {})}
          {...(nativeStill ? { pageSleep: frozen?.html === html && frozen.revision === revision ? 1 as const : 0 as const } : {})}
          onPageState={(e: HtmlPageState) => {
            if (e.state === "fallback") {
              console.info(`[html-view] ${filePath} opens in the WebView: ${e.reason}`);
              onPaintedRef.current?.({ native: false, reason: e.reason });
              setRefused(e.reason);
            } else if (e.state === "navigate") {
              if (still) return;
              if (/^https?:\/\//iu.test(e.url)) openExternalUrl(e.url);
              else if (viewDriveHrefPath(e.url)) {
                // A Drive link the bridge didn't take (`location.href = …`): the same rule, one file per press.
                try {
                  drive.open(e.url);
                } catch {
                  // Not after a press, or not on the owner's own surface: the link does nothing.
                }
              }
            } else if (e.state === "painted") {
              refreshStill();
              console.info(`[html-view] ${filePath} painted natively in ${Math.round(e.ms)} ms (${theme.dark ? "dark" : "light"}${still ? ", still" : ""}${inline ? ", inline" : ""})`);
              onPaintedRef.current?.({ native: true, ms: e.ms });
              onShownRef.current?.();
              inlineRef.current?.onFramed();
            } else if (e.state === "resized") {
              refreshStill();
              inlineRef.current?.onFramed();
            } else if (e.state === "content") {
              inlineRef.current?.onContent(e.h);
            }
          }}
          onPageMessage={(e: { data: unknown }) => onPage(e.data, false)}
          onPagePress={() => {
            if (still) return;
            audio.pressed();
            drive.pressed();
            views?.press?.(filePath);
          }}
        />
        {player}
      </>
    );
  }
  // A still in the WebView only on the phone, laid out at `layoutWidth` and scaled by the WebView (calls refused):
  // Rune's own scale doesn't reach a native WebView.
  if (still && (!platform || !layoutWidth)) return null;
  // An inline page far off screen lets its WebView go (each is a process of its own) and keeps its place; it loads
  // again when it comes near. The engine's pages do the same at this level (`pageSleep` 2).
  if (inline?.sleep === 2) return <box w="full" h={inline.h} />;
  return (
    <>
      <webview
        id={id}
        {...(inline ? { h: inline.h } : { grow: 1, minH: 0 })}
        w="full"
        {...(radius ? { radius } : {})}
        label={title ?? translateNow("shell.display.viewKit.view")}
        onLoad={(e: { phase: string }) => {
          if (e.phase === "started") { audio.reset(); media.reset(); nonce.current = null; }
          if (e.phase !== "finished") return;
          const held = known.current;
          if (loadedHtml.current === html && held) {
            // The same document again (the phone reloads a page whose process iOS ended): it starts with the
            // values it was built with, so it's handed what it saved and was sent since.
            for (const [key, value] of Object.entries(held.storage)) post({ type: "stella:view-storage", key, value });
            post({ type: "stella:view-data", data: held.data });
            post({ type: "stella:view-theme", theme: held.theme });
          }
          loadedHtml.current = html;
          if (liveGame) post({ type: "stella:view-active", active });
          onLoaded?.();
          onShownRef.current?.();
        }}
        transparent
        html={html}
        onMessage={(m: WebviewMessage) => {
          // The phone's WebView says whether the user's own tap or typing in the page made this
          // message (WebviewMessage.activated): that is the press a gated call (send) needs, as
          // the engine's pagePress is on the desktop. The page can't set it.
          if (m.activated && !still) {
            audio.pressed();
            drive.pressed();
            views?.press?.(filePath);
          }
          onPage(m.data, true);
        }}
      />
      {player}
    </>
  );
}