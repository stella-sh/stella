import { platformCapabilities } from "@/platform/capabilities";
import { subscribeBackendAccount } from "@/platform/backend/backend-client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { translateNow } from "@/shared/i18n";
import type { ViewSnapshot } from "@stella/views/session";
import { HTML_VIEW_DRIVE_OPEN, HTML_VIEW_PICTURE_SCHEME, htmlViewFontFaces, injectHtmlViewBridge, isHtmlViewPageMessage, runeGameDocument, runeGameScript, type HtmlViewHostMessage, type HtmlViewInit, type HtmlViewInsets } from "@stella/views/html-view";
import { viewDriveHrefPath, viewDriveMediaPath, viewDrivePicturePath } from "@stella/views/links";
import { sameViewData } from "@stella/views/live-data";
import type { HtmlPageRequest, HtmlPageState, WebviewMessage, WebviewRequest } from "../../host/rune-jsx/props";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { nativeHtmlAllowed } from "@/platform/desktop/native-html";
import { PageLoadingNote } from "./ViewOpenSurface";
import { ViewFailed } from "./ViewProblemNote";
import { MONA_SANS_FILE } from "../theme/fonts";
import { useHtmlViewAudio } from "./html-view-audio";
import { htmlViewDrive, type PictureResponse } from "./html-view-drive";
import type { ViewDriveGrant } from "./view-drive-access";

type Theme = HtmlViewInit["theme"];

type HtmlPageEngine = {
  htmlpage?: {
    post(id: string, data: unknown): Promise<void>;
    respond?(id: string, rid: number, r: { status?: number; headers?: Record<string, string>; body?: string | Uint8Array }): Promise<void>;
  };
};

/** Both players use the same page bridge, press grants and read-only preview rules. */
export type ScriptedPage = ViewSnapshot & ({ html: string; game?: undefined } | { game: string; html?: undefined });

export function isScriptedPage(snapshot: ViewSnapshot | null): snapshot is ScriptedPage {
  return !!snapshot && !snapshot.tree && (snapshot.game !== undefined || !!snapshot.html);
}

const DRIVE_LINK_RE = /stella:\/\/drive\//iu;
const NATIVE_DRIVE_MEDIA_LOADER_RE = /\bsrcset\b|(?:^|[^\w$.])url\s*\(\s*['"]?\s*(?!#|data:)|\bnew\s+(?:Audio|Image)\s*\(/iu;
const driveDataCache = new WeakMap<object, boolean>();

const valueHasDriveLink = (value: unknown): boolean => {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.length >= 15 && DRIVE_LINK_RE.test(value);
  if (typeof value !== "object") return false;
  const cached = driveDataCache.get(value);
  if (cached !== undefined) return cached;
  const stack: unknown[] = [value];
  let found = false;
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === null || cur === undefined) continue;
    if (typeof cur === "string") {
      if (cur.length >= 15 && DRIVE_LINK_RE.test(cur)) {
        found = true;
        break;
      }
      continue;
    }
    if (typeof cur !== "object") continue;
    const sub = driveDataCache.get(cur);
    if (sub === true) {
      found = true;
      break;
    }
    if (sub === false) continue;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
    } else {
      for (const v of Object.values(cur as Record<string, unknown>)) stack.push(v);
    }
  }
  driveDataCache.set(value, found);
  return found;
};

const hasDriveMedia = (page: ScriptedPage, code: string): boolean =>
  DRIVE_LINK_RE.test(code) ||
  (/\bstella\.data\b/u.test(code) && valueHasDriveLink(page.data)) ||
  (/\bstella\.storage\b/u.test(code) && valueHasDriveLink(page.storage));

export const nativePageAllowed = (page: ScriptedPage): boolean => {
  if (page.html) {
    const code = page.html.includes("<!--") ? page.html.replace(/<!--[\s\S]*?-->/gu, "") : page.html;
    // Responsive selection and CSS images need a browser's media loader when resolving Drive media.
    if (/<(?:video|audio)\b/iu.test(code) || (NATIVE_DRIVE_MEDIA_LOADER_RE.test(code) && hasDriveMedia(page, code))) {
      return false;
    }
  }
  return nativeHtmlAllowed(page.game !== undefined ? ["html-page-bridge", "rune-game-v1"] : ["html-page-bridge"]);
};

/** The engine serves a native page the picture links the frame answers (`protocols`, `pageRequest`); without it a natively drawn page shows no Drive pictures. */
const nativePictures = (): boolean => nativeHtmlAllowed(["html-page-bridge", "html-page-schemes"]);

const PICTURE_PROTOCOLS = [HTML_VIEW_PICTURE_SCHEME];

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

const sameValue = sameViewData;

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
  snapshot: ScriptedPage;
  theme: Theme;
  title?: string;
  kind?: "view" | "app";
  insets?: HtmlViewInsets;
  /** Never live. Only a dedicated offscreen window or a sandboxed web card can use a WebView for a still. */
  still?: boolean | "webview";
  /** The page painted (natively) or must leave for the WebView, for a still that waits on it. */
  onPainted?: (state: { native: true; ms: number } | { native: false; reason: string }) => void;
  /** Whether the surface is currently visible (used to nudge warm apps to refresh live feeds on reopen). */
  active?: boolean;
  /** The page is on screen: painted by the engine, or written into the WebView. */
  onShown?: () => void;
  onError?: (message: string) => void;
  /**
   * This View's reach into the account's Drive (`ownViewDrive`), given only on the owner's own surfaces (as `ViewRoot`'s
   * `openDrive`): the page's Drive links open and its Drive pictures show, unless the View was taken from a shared link.
   * Without it (a shared page) they do neither.
   */
  drive?: ViewDriveGrant;
};

/**
 * A Rune game script (`<runegame>`) or a legacy HTML document (`<htmlpage>`), with the same
 * sandboxed WebView fallback. Calls from the page go to the
 * view's session (`stella.views.call`), presses the renderer saw grant the session its gesture,
 * and saved values, data and the theme reach the page as messages.
 */
export function HtmlViewFrame({ id, filePath, snapshot, theme, title, kind = snapshot.game !== undefined ? snapshot.kind : undefined, insets, still = false, active = true, onPainted, onShown, onError, drive: driveGrant }: HtmlViewFrameProps) {
  const views = globalThis.stella.views;
  const [refused, setRefused] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [failedGame, setFailedGame] = useState<string | null>(null);
  const native = still !== "webview" && refused === null && nativePageAllowed(snapshot);
  const latest = useRef({ snapshot, theme, insets });
  latest.current = { snapshot, theme, insets };
  /** What the page holds: the values it was started with, its own changes and what it was sent since. */
  const known = useRef<{ storage: Record<string, unknown>; data: unknown; theme: Theme; insets: HtmlViewInsets | undefined } | null>(null);
  const nonce = useRef<string | null>(null);
  /** Hellos since the page last started loading: the bridge sends one before any page script runs, so a second one is forged. */
  const hellos = useRef(0);
  const onPaintedRef = useRef(onPainted);
  onPaintedRef.current = onPainted;
  const onShownRef = useRef(onShown);
  onShownRef.current = onShown;
  const driveGrantRef = useRef(driveGrant);
  driveGrantRef.current = driveGrant;
  const drive = useMemo(() => htmlViewDrive(() => driveGrantRef.current), [filePath, snapshot.html, snapshot.game, theme.dark, native, still, kind, title]);

  useEffect(() => () => drive.dispose(), [drive]);
  const source = useMemo(() => {
    const { snapshot: s, theme: th, insets: ins } = latest.current;
    const storage = { ...(s.storage ?? {}) };
    known.current = { storage: { ...storage }, data: s.data ?? null, theme: th, insets: ins };
    nonce.current = null;
    hellos.current = 0;
    const init: HtmlViewInit = {
      storage,
      mediaDocument: drive.document,
      hostMedia: platformCapabilities.webChat,
      mediaLabels: {
        offline: translateNow("cloudDrive.file.peerOffline"),
        failed: translateNow("cloudDrive.file.copyLoadFailed"),
        retry: translateNow("common.tryAgain"),
      },
      data: s.data ?? null,
      theme: th,
      ...(ins ? { insets: ins } : {}),
      ...(kind ? { kind } : {}),
      ...(title ? { title } : {}),
      ...(still ? { live: false } : {}),
    };
    if (snapshot.game !== undefined) return native ? runeGameScript(snapshot.game, init) : runeGameDocument(snapshot.game, init);
    return injectHtmlViewBridge(snapshot.html, init, native ? nativeFontFaces() : "");
    // The page restarts only for new source, a theme flip or a renderer change; everything else reaches it as a message.
  }, [drive]);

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

  const { audio, player } = useHtmlViewAudio(source, () => !still && !!driveGrantRef.current?.indexedOwner(), post);

  const hiddenAtRef = useRef<number | null>(null);
  const wasActiveRef = useRef(active);
  useEffect(() => {
    if (still) return;
    if (!active) {
      if (wasActiveRef.current) hiddenAtRef.current = Date.now();
    } else if (!wasActiveRef.current) {
      const hiddenAt = hiddenAtRef.current;
      hiddenAtRef.current = null;
      if (hiddenAt !== null && Date.now() - hiddenAt >= 15_000) {
        post({ type: "stella:view-data", data: latest.current.snapshot.data ?? null });
      }
    }
    wasActiveRef.current = active;
  }, [active, still, post]);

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

  const onPage = useCallback(
    (raw: unknown, fromWebview: boolean) => {
      const m = messageData(raw);
      if (still && snapshot.game && m && typeof m === "object" && "type" in m && m.type === "stella:game-review") {
        if ("message" in m && typeof m.message === "string") onError?.(m.message.slice(0, 1024));
        return;
      }
      if (!isHtmlViewPageMessage(m)) return;
      if (m.type === "stella:game-error") {
        if (snapshot.game === undefined || !fromWebview) return;
        setFailedGame(snapshot.game);
        onError?.(typeof m.message === "string" ? m.message.slice(0, 1024) : "The game could not start.");
        onShownRef.current?.();
        return;
      }
      if (m.type === "stella:view-drive-src") {
        if (platformCapabilities.webChat || m.document !== drive.document) return;
        if (native && viewDriveMediaPath(m.src) && !viewDrivePicturePath(m.src)) {
          const reason = "Drive playback requires a media-capable WebView";
          onPaintedRef.current?.({ native: false, reason });
          setRefused(reason);
          return;
        }
        // Pictures draw in stills too (a card, the tool's picture), as a TSX view's do.
        const pictureId = m.id;
        if (typeof pictureId !== "number") return;
        const picture = native && !nativePictures() ? Promise.resolve(null) : drive.pictureUrl(m.src, native);
        void picture.then(
          (url) => post({ type: "stella:view-drive-src", id: pictureId, url }),
          () => post({ type: "stella:view-drive-src", id: pictureId, url: null }),
        );
        return;
      }
      if (still || !views) return;
      if (m.type === "stella:view-hello") {
        if (!fromWebview) return;
        hellos.current += 1;
        // A page that slips a hello of its own in around a reload loses presses until its next load, rather than holding a token it chose.
        nonce.current = hellos.current === 1 && typeof m.nonce === "string" && m.nonce.length >= 16 ? m.nonce : null;
        return;
      }
      if (m.type === "stella:view-press") {
        // One press per token: each press names the token the last one handed on (the hello's first) and the next. A token
        // the page could somehow have read is spent by the press it came with, so it can't be sent again later.
        if (fromWebview && nonce.current !== null && m.nonce === nonce.current && typeof m.next === "string" && m.next.length >= 16 && m.next !== m.nonce) {
          nonce.current = m.next;
          drive.pressed();
          audio.pressed();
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
      if (method === "drive.audio") {
        void audio.command(args).then(
          () => post({ type: "stella:view-reply", id: callId, ok: true, v: null }),
          () => post({ type: "stella:view-reply", id: callId, ok: false, e: "Tap to play an audio file from your own Drive." }),
        );
        return;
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
          if (!views.call) throw new Error("This Stella can't answer a view's calls.");
          return views.call(filePath, method, args, progress);
        })
        .then(
          (v) => post({ type: "stella:view-reply", id: callId, ok: true, v: v === undefined ? null : v }),
          (e: unknown) => post({ type: "stella:view-reply", id: callId, ok: false, e: e instanceof Error ? e.message : String(e) }),
        );
    },
    [views, filePath, post, still, drive, audio, native, snapshot.game, onError],
  );

  const servePicture = useCallback(
    (url: string, headers: Record<string, string>, respond: (r: PictureResponse) => Promise<unknown> | undefined) => {
      void drive
        .serve(url, headers)
        .catch((): PictureResponse => ({ status: 404, headers: {}, body: "" }))
        .then((r) => respond(r)?.catch(() => undefined));
    },
    [drive],
  );

  if (failedGame === snapshot.game) return <ViewFailed onRetry={still ? undefined : () => setFailedGame(null)} />;
  if (native) {
    const Page = snapshot.game !== undefined ? "runegame" : "htmlpage";
    return (
      <><Page
        id={`${id}-native`}
        grow={1}
        minH={0}
        w="full"
        {...(snapshot.game !== undefined ? { gameSource: source } : { html: source })}
        dark={theme.dark}
        {...(still ? { inert: true, still: true } : {})}
        onPageState={(e: HtmlPageState) => {
          if (e.state === "fallback") {
            console.info(`[${snapshot.game !== undefined ? "rune-game" : "html-view"}] ${filePath} opens in the WebView: ${e.reason}`);
            onPaintedRef.current?.({ native: false, reason: e.reason });
            setWaiting(false);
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
          } else if (e.state === "waiting" || e.state === "resumed") setWaiting(!still && e.state === "waiting");
          else if (e.state === "painted") {
            console.info(`[${snapshot.game !== undefined ? "rune-game" : "html-view"}] ${filePath} painted natively in ${Math.round(e.ms)} ms (${theme.dark ? "dark" : "light"}${still ? ", still" : ""})`);
            onPaintedRef.current?.({ native: true, ms: e.ms });
            onShownRef.current?.();
          }
        }}
        onPageMessage={(e: { data: unknown }) => onPage(e.data, false)}
        {...(nativePictures()
          ? {
              protocols: PICTURE_PROTOCOLS,
              onPageRequest: (r: HtmlPageRequest) =>
                servePicture(r.url, {}, (res) => (stella.engine as unknown as HtmlPageEngine).htmlpage?.respond?.(`${id}-native`, r.rid, res)),
            }
          : {})}
        onPagePress={() => {
          if (still) return;
          drive.pressed();
          audio.pressed();
          views?.press?.(filePath);
        }}
      />{waiting ? <PageLoadingNote id={`${id}-loading`} /> : null}{player}</>
    );
  }
  if (still === true) return null;
  return (
    <><webview
      id={id}
      grow={1}
      minH={0}
      w="full"
      label={title ?? translateNow("shell.display.viewKit.view")}
      transparent
      html={source}
      {...(platformCapabilities.webChat ? { hostMedia: { document: drive.document, live: !still, resolve: drive.browserSource, permitted: drive.permitted, subscribe: subscribeBackendAccount } } : {})}
      protocols={PICTURE_PROTOCOLS}
      onRequest={(r: WebviewRequest) => servePicture(r.url, r.headers, (res) => stella.engine.webview.respond(r.rid, res))}
      onMessage={(m: WebviewMessage) => onPage(m.data, true)}
      onLoad={(e: { phase: string }) => {
        // A new document (a Reload after the page stopped, or the page navigating) starts with a new bridge and its own hello.
        if (e.phase === "started") {
          audio.reset();
          nonce.current = null;
          hellos.current = 0;
        }
        if (e.phase === "finished") onShownRef.current?.();
      }}
      onCrashed={() => {
        if (!still) onShownRef.current?.();
      }}
    />{player}</>
  );
}