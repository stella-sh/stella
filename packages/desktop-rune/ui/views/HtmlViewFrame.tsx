import { useHtmlViewAudio } from "./html-view-audio";
import { useOwnAudioGrant } from "./view-audio-grant";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { ViewSnapshot } from "@stella/views/session";
import { injectHtmlViewBridge, isHtmlViewPageMessage, type HtmlViewHostMessage, type HtmlViewInit, type HtmlViewInsets } from "@stella/views/html-view";
import type { WebviewMessage } from "../../host/rune-jsx/props";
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

/** The engine draws HTML views itself (Blitz + Hermes, with the page bridge) unless STELLA_NATIVE_HTML=0. */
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
  /** Only a live View or App in this account, never a share or card. */
  ownAudio?: boolean;
  snapshot: ViewSnapshot & { html: string };
  theme: Theme;
  title?: string;
  kind?: "view" | "app";
  insets?: HtmlViewInsets;
  /** A picture of the view (a card): never live. Only the phone draws one (in its WebView, calls refused). */
  still?: boolean;
  /** On the phone, a still lays its page out this wide (CSS px) and the WebView scales it to its box. */
  layoutWidth?: number;
  /** Rounds the phone's WebView (a card's tile), which Rune's clip doesn't reach. */
  radius?: number;
  /** The WebView finished loading the page. */
  onLoaded?: () => void;
};

/**
 * An HTML view's page: the view's document with `window.stella` put in first, in the platform's
 * WebView (this engine has no `<htmlpage>`; on the phone, iOS NativeWebViews.swift / Android
 * NativeWebViews.kt). Calls from the page go to the view's session (`stella.views.call`), presses
 * the WebView saw grant the session its gesture, and saved values, data and the theme reach the
 * page as messages (`webview.post` → `window.__stellaBridge.receive`).
 */
export function HtmlViewFrame({ id, filePath, ownAudio = false, snapshot, theme: given, title, kind, insets, still = false, layoutWidth, radius, onLoaded }: HtmlViewFrameProps) {
  // A page on the phone hears its own platform, so it can lay out for touch.
  const platform = phonePlatform();
  const theme = useMemo<Theme>(() => (platform && given.platform !== platform ? { ...given, platform } : given), [given, platform]);
  const views = globalThis.stella.views;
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
    const page = still && layoutWidth && platform ? withLayoutWidth(snapshot.html, layoutWidth) : snapshot.html;
    return injectHtmlViewBridge(page, {
      storage,
      data: s.data ?? null,
      theme: th,
      ...(ins ? { insets: ins } : {}),
      ...(kind ? { kind } : {}),
      ...(title ? { title } : {}),
      ...(still ? { live: false } : {}),
    });
    // The page restarts only for new source, a theme flip or a renderer change; everything else reaches it as a message.
  }, [snapshot.html, theme.dark, still, kind, title, layoutWidth, platform]);

  const post = useCallback(
    (message: HtmlViewHostMessage) => {
      void stella.engine.webview.post(id, message).catch(() => undefined);
    },
    [id],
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

  const grant = useOwnAudioGrant(ownAudio && !still ? filePath : null);
  const { audio, player } = useHtmlViewAudio(html, grant, post);

  const onPage = useCallback(
    (raw: unknown, fromWebview: boolean) => {
      const m = messageData(raw);
      if (!isHtmlViewPageMessage(m) || still || !views) return;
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
          if (method === "drive.audio") return audio.command(args);
          if (!views.call) throw new Error("This Stella can't answer an HTML view's calls.");
          return views.call(filePath, method, args, progress);
        })
        .then(
          (v) => post({ type: "stella:view-reply", id: callId, ok: true, v: v === undefined ? null : v }),
          (e: unknown) => post({ type: "stella:view-reply", id: callId, ok: false, e: e instanceof Error ? e.message : String(e) }),
        );
    },
    [views, filePath, post, audio, still],
  );

  // A still needs the engine's page everywhere but the phone, whose WebView draws the card's page (calls refused).
  if (still && !platform) return null;
  return (
    <>
      <webview
        id={id}
        grow={1}
        minH={0}
        w="full"
        {...(radius ? { radius } : {})}
        label={title ?? "View"}
        onLoad={(e: { phase: string }) => {
          if (e.phase === "started") audio.reset();
          if (e.phase === "finished") onLoaded?.();
        }}
        transparent
        html={html}
        onMessage={(m: WebviewMessage) => {
          // The phone's WebView says whether the user's own tap or typing in the page made this
          // message (WebviewMessage.activated): that is the press a gated call (send) needs, as
          // the engine's pagePress is on the desktop. The page can't set it.
          if (m.activated && !still) {
            audio.pressed();
            views?.press?.(filePath);
          }
          onPage(m.data, true);
        }}
      />
      {player}
    </>
  );
}