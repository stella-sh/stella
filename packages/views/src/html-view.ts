/**
 * HTML Views: a View or App whose source is a complete HTML document (HTML + CSS + JS, with a
 * 2D `<canvas>` or WebGL), drawn by the engine's own HTML renderer on desktop (Blitz + Hermes) and by the
 * platform WebView where that can't take it (web, phones and unsupported desktop pages). It keeps
 * a View's identity, kind, data, history, storage and calls: the document gets `window.stella`
 * (this file's bridge), whose calls go to the same view session a TSX view's do.
 *
 * Transport: every Stella WebView (desktop wry, iOS, Android) and the engine's native page define
 * `window.__stellaBridge = { post(data), receive(data) }`; the web app shows the page in an iframe
 * whose parent is the app. Messages are `{ type: "stella:view-…" }` objects both ways.
 *
 * Drive files: a `stella://drive/<path>` link the person presses (or `stella.openDrive(path)` from a
 * press) is the `drive.open` call, and an `<img src="stella://drive/<path>">` (in the document or
 * added later) asks the host for a link it can load (`stella:view-drive-src`). The frame answers
 * both only on the owner's own surfaces, and never for a View taken from a shared link; elsewhere
 * links do nothing and pictures stay unloaded. The link is never a Drive URL: it is an opaque
 * {@link HTML_VIEW_PICTURE_SCHEME} link only that frame serves, which the page can show but not read.
 */

import { viewDriveHrefPath, viewDriveMediaPath, viewHrefProblem } from "./links";
import { VIEW_LIMITS } from "./protocol";

const DOC_START = /^\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\s+html[^>]*>|<html[\s>])/iu;

/** A source is an HTML view when it is a whole document: `<!doctype html>` or `<html>` first. */
export const isHtmlViewSource = (source: string | null | undefined): boolean => typeof source === "string" && DOC_START.test(source.slice(0, 4096));

export type HtmlViewInsets = { top: number; right: number; bottom: number; left: number };

export type HtmlViewInit = {
  storage: Record<string, unknown>;
  data: unknown;
  theme: { dark: boolean; accent: string; platform: "desktop" | "web" | "ios" | "android" };
  insets?: HtmlViewInsets;
  kind?: "view" | "app";
  title?: string;
  /** False where the page is shown read-only (a card's still picture): calls are refused. */
  live?: boolean;
  /** The sandboxed Rune game player reports a startup error instead of leaving a blank canvas. */
  game?: boolean;
  mediaDocument?: string;
  watchPreloads?: boolean;
  hostMedia?: boolean;
  mediaLabels?: { offline: string; failed: string; retry: string };
};

/** What the page sends. */
export type HtmlViewPageMessage =
  | { type: "stella:view-hello"; nonce: string }
  | { type: "stella:view-press"; nonce: string; next: string }
  | { type: "stella:view-call"; id: number; method: string; args: unknown[]; progress?: boolean }
  | { type: "stella:view-drive-src"; id: number; src: string; document?: string }
  | { type: "stella:game-error"; message: string }
  | { type: "stella:view-ready"; height?: number };

/** What the page is sent. */
export type HtmlViewHostMessage =
  | { type: "stella:view-audio"; key: number; event: "pause" | "ended" | "error" | "time"; time?: number; duration?: number | null }
  | { type: "stella:view-reply"; id: number; ok: true; v: unknown }
  | { type: "stella:view-reply"; id: number; ok: false; e: string }
  | { type: "stella:view-progress"; id: number; v: unknown }
  | { type: "stella:view-storage"; key: string; value: unknown }
  | { type: "stella:view-data"; data: unknown }
  | { type: "stella:view-theme"; theme: HtmlViewInit["theme"] }
  | { type: "stella:view-insets"; insets: HtmlViewInsets }
  | { type: "stella:view-drive-src"; id: number; url: string | null };

/** The scheme of the links a frame gives its page for Drive pictures (WebView2: `https://<scheme>.localhost/…`). */
export const HTML_VIEW_PICTURE_SCHEME = "stella-view-picture";

/** The page's call that opens a Drive file in Stella's file preview; the frame answers it, never the session. */
export const HTML_VIEW_DRIVE_OPEN = "drive.open";

export const isHtmlViewPageMessage = (data: unknown): data is HtmlViewPageMessage => {
  if (!data || typeof data !== "object") return false;
  const type = (data as { type?: unknown }).type;
  return type === "stella:view-hello" || type === "stella:view-press" || type === "stella:view-call" || type === "stella:view-drive-src" || type === "stella:view-ready" || type === "stella:game-error";
};

/** A large offline App keeps a small, ordinary HTML cover in history and the view index. Only an
 * exact declaration on the document root names a bundle; never search scripts, data or markup for a
 * Drive link. This is an immutable document, not permission for the page to read a file. */
export type HtmlViewBundle = { path: string; sha256: string };
const BUNDLE_ROOT = /^\s*<!doctype\s+html\s*>\s*<html\s+data-stella-bundle\b/iu;
const BUNDLE_VALUE = /^\s*=\s*(["'])sha256:([a-f\d]{64}) (stella:\/\/drive\/[^\s"'<>]+)\1(?=[\s>])/iu;

export function htmlViewBundle(source: string): HtmlViewBundle | null {
  const start = source.slice(0, 4096);
  const root = BUNDLE_ROOT.exec(start);
  if (!root) return null;
  const match = BUNDLE_VALUE.exec(start.slice(root[0].length));
  const path = match && viewDriveHrefPath(match[3]);
  if (!match || !path || path.split("/").some((part) => part.startsWith(".")) || !/\.html?$/iu.test(path)) return null;
  return { path, sha256: match[2]!.toLowerCase() };
}

/** Why an HTML view can't be saved, or none. */
export function htmlViewProblems(source: string): string[] {
  const problems: string[] = [];
  if (!isHtmlViewSource(source)) problems.push("An HTML view is a whole document: start it with <!doctype html>.");
  if (BUNDLE_ROOT.test(source.slice(0, 4096)) && !htmlViewBundle(source)) problems.push('A bundle starts with <!doctype html><html data-stella-bundle="sha256:<64 hex digits> stella://drive/Games/Game.html">. Use a non-hidden HTML file.');
  if (source.length > VIEW_LIMITS.maxSourceBytes) problems.push(`It is ${Math.round(source.length / 1024)} KB; an HTML view can be at most ${VIEW_LIMITS.maxSourceBytes / 1024} KB. Keep data separate. For a large offline desktop game, use a pinned data-stella-bundle cover (see the stella-views skill).`);
  if (!/<\/html\s*>/iu.test(source) && !/<body[\s>]/iu.test(source)) problems.push("The document has no <body>.");
  const external = [...source.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']?\s*(https?:)?\/\//giu)].length;
  if (external > 0) problems.push("An HTML view runs only its own scripts. Bundle scripts inline or use JavaScript data: modules.");
  if (/<iframe\b/iu.test(source)) problems.push("<iframe> doesn't work in a view.");
  if (/\bnew\s+WebSocket\b/iu.test(source)) problems.push("WebSocket doesn't work in a view; use stella.fetch.");
  // Literal Stella links in markup (also markup in a script's string; not `img.src = …` or a template's `${…}`): a
  // link must name a Drive file, a source a Drive image, video or audio file.
  const stellaLinks = new Set<string>();
  for (const match of source.matchAll(/(?<![\w$.])(href|src)\s*=\s*(["'])\s*(stella:[^"'\s>]*)\2/giu)) {
    const value = match[3]!;
    if (value.includes("{")) continue;
    const problem = match[1]!.toLowerCase() === "href"
      ? viewHrefProblem(value)
      : viewDriveMediaPath(value) ? null : `src "${value.slice(0, 80)}" needs stella://drive/<path> of a visible image, video or audio file.`;
    if (problem) stellaLinks.add(problem);
  }
  problems.push(...[...stellaLinks].slice(0, 5));
  return problems;
}

const safeJson = (value: unknown): string =>
  JSON.stringify(value === undefined ? null : value)
    .replace(/</gu, "\\u003c")
    .replace(/\u2028/gu, "\\u2028")
    .replace(/\u2029/gu, "\\u2029");

/**
 * The `@font-face` for Stella's own Mona Sans at `url` (where this platform keeps the file), put in ahead of the page
 * so a page that names "Mona Sans" in its font stack draws in it; a page's own rule for the name still applies.
 */
export const htmlViewFontFaces = (monaSansUrl: string): string =>
  `<style data-stella-view-fonts>@font-face{font-family:"Mona Sans";src:url(${JSON.stringify(monaSansUrl)});font-weight:200 900;font-style:normal}</style>`;

const viewBridgeScript = (init: HtmlViewInit): string => {
  const json = safeJson(init);
  const assign = json.length > 4096 ? `JSON.parse(${safeJson(json)})` : json;
  return `window.__stellaViewInit=${assign};\n${HTML_VIEW_BRIDGE}`;
};

/** Keep the module scope separate from the player, including top-level returns and bundler helpers. */
function gameModule(game: string, synced: boolean): string {
  // Pinned desktop files keep bulky data out of the JS compiler on native players.
  // The sandboxed compatibility player must expose the same ordered URLs to play.
  const assets: string[] = [];
  const prefix = "// @rune/asset ";
  while (!synced && game.startsWith(prefix)) {
    const end = game.indexOf("\n");
    const url = game.slice(prefix.length, end).replace(/\r$/u, "");
    if (end < 0 || assets.length >= 256 || !url.startsWith("data:")) throw new Error("Invalid Rune game asset.");
    assets.push(url);
    game = game.slice(end + 1);
  }
  return `;(function (module) {
    (function (module, exports) {
${game}
    }).call(module.exports, module, module.exports);
    module.exports.play({canvas:globalThis.canvas, hud:globalThis.hud${synced ? ", stella:globalThis.stella" : `, assets:${safeJson(assets)}`}});
  })({exports:{}});`;
}

/** Script only. The native Rune game host owns the two canvases; it never loads a document. */
export function runeGameScript(game: string, init: HtmlViewInit): string {
  return `${viewBridgeScript(init)}\n${gameModule(game, true)}`;
}

/** Only for the existing sandboxed web player. Without init this is an offline, pinned bundle:
 * no bridge, storage or account data. Set script.text from a JSON string, never interpolate code
 * into markup: even a literal </script>, a regexp or a raw template must reach JS unchanged. */
export function runeGameDocument(game: string, init?: HtmlViewInit): string {
  const bridge = init ? `<script>${viewBridgeScript({ ...init, game: true })}</script>` : "";
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;overflow:hidden}canvas{position:absolute;inset:0;width:100%;height:100%;touch-action:none}#hud{pointer-events:none}</style>
${bridge}</head><body><canvas id="canvas"></canvas><canvas id="hud"></canvas><script>
(function () {
  globalThis.canvas = document.getElementById("canvas");
  globalThis.hud = document.getElementById("hud");
  var script = document.createElement("script");
  script.text = ${safeJson(gameModule(game, !!init))};
  document.body.appendChild(script);
})();
</script></body></html>`;
}

/**
 * The document with the bridge as its first script (so `window.stella` and the saved values are
 * there when the page's own scripts run), after `before` (such as {@link htmlViewFontFaces}).
 * Insert-only: the page's text is otherwise as written. The engine's native check (htmlpage `check::scan`) leaves
 * exactly this `<script data-stella-view-bridge>` block out, so the view's data and saved values never decide whether
 * the page opens natively: keep the tag as written and every `<` in the JSON escaped.
 */
export function injectHtmlViewBridge(html: string, init: HtmlViewInit, before = ""): string {
  const watchPreloads = /\bnew\s+(?:Audio|Image)\s*\(/u.test(html);
  const tag = `${before}<script data-stella-view-bridge>${viewBridgeScript({ ...init, watchPreloads })}</script>`;
  const head = /<head\b[^>]*>/iu.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length);
  const root = /<html\b[^>]*>/iu.exec(html);
  if (root) return html.slice(0, root.index + root[0].length) + `<head>${tag}</head>` + html.slice(root.index + root[0].length);
  const doctype = /<!doctype[^>]*>/iu.exec(html);
  if (doctype) return html.slice(0, doctype.index + doctype[0].length) + tag + html.slice(doctype.index + doctype[0].length);
  return tag + html;
}

/** The page side: `window.stella`, the same API a TSX view has, over the message bridge. */
export const HTML_VIEW_BRIDGE = String.raw`(function () {
  "use strict";
  if (window.stella && window.stella.__bridge) return;
  var init = window.__stellaViewInit || {};
  try { delete window.__stellaViewInit; } catch (e) { window.__stellaViewInit = undefined; }
  var live = init.live !== false;
  var storage = {};
  var given = init.storage && typeof init.storage === "object" ? init.storage : {};
  for (var k in given) if (Object.prototype.hasOwnProperty.call(given, k)) storage[k] = given[k];
  var data = init.data === undefined ? null : init.data;
  var theme = init.theme || { dark: false, accent: "#4878db", platform: "desktop" };
  var insets = init.insets || { top: 0, right: 0, bottom: 0, left: 0 };
  var nonce = (function () {
    var out = "";
    try {
      var bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      for (var i = 0; i < bytes.length; i++) out += (bytes[i] + 256).toString(16).slice(1);
    } catch (e) {
      for (var j = 0; j < 4; j++) out += Math.random().toString(36).slice(2);
    }
    return out;
  })();

  var native = window.__stellaBridge || null;
  var framed = !native && window.parent && window.parent !== window;
  var toHost = native
    ? function (m) { native.post(m, "*"); }
    : framed
      ? function (m) { window.parent.postMessage(m, "*"); }
      : function () {};

  if (init.game) {
    if (!live) {
      // Match the native card's settle window. A row of inert previews shouldn't animate forever.
      var requestFrame = window.requestAnimationFrame.bind(window);
      var until = performance.now() + 1200;
      window.requestAnimationFrame = function (frame) { return performance.now() < until ? requestFrame(frame) : 0; };
    }
    var reportBootError = function (event) {
      toHost({ type: "stella:game-error", message: String(event.message || "The game could not start.").slice(0, 1024) });
    };
    window.addEventListener("error", reportBootError, { once: true });
    window.addEventListener("load", function () { window.removeEventListener("error", reportBootError); }, { once: true });
  }

  // Snapshot the control before the page changes its caption (e.g. to "Loading...").
  // Separate from press authorization; this optional string is untrusted display data.
  var actionLabel = "";
  function rememberAction(event) {
    if (!event.isTrusted) return;
    actionLabel = "";
    try {
      var control = event.target.closest('button,[role="button"],a,input[type="submit"],input[type="button"],[onclick]');
      if (!control) return;
      var caption = control.tagName === "INPUT" ? control.value : control.innerText;
      actionLabel = ((caption || "").trim() || control.getAttribute("aria-label") || control.title || "").slice(0, 512);
    } catch (e) {}
  }
  window.addEventListener("pointerdown", rememberAction, true);
  window.addEventListener("keydown", rememberAction, true);
  window.addEventListener("click", rememberAction, true);

  var nextId = 1;
  var waiting = {};
  var listeners = { storage: [], data: [], theme: [] };
  function emit(kind, a, b) {
    var list = listeners[kind].slice();
    for (var i = 0; i < list.length; i++) {
      try { list[i](a, b); } catch (error) { setTimeout(function () { throw error; }, 0); }
    }
    try { window.dispatchEvent(new CustomEvent("stella:" + kind, { detail: kind === "storage" ? { key: a, value: b } : a })); } catch (e) {}
  }
  function on(kind) {
    return function (fn) {
      if (typeof fn !== "function") return function () {};
      listeners[kind].push(fn);
      return function () {
        var i = listeners[kind].indexOf(fn);
        if (i >= 0) listeners[kind].splice(i, 1);
      };
    };
  }
  function applyInsets() {
    var root = document.documentElement;
    if (!root || !root.style) return;
    root.style.setProperty("--stella-inset-top", (insets.top || 0) + "px");
    root.style.setProperty("--stella-inset-right", (insets.right || 0) + "px");
    root.style.setProperty("--stella-inset-bottom", (insets.bottom || 0) + "px");
    root.style.setProperty("--stella-inset-left", (insets.left || 0) + "px");
  }
  function applyTheme() {
    var root = document.documentElement;
    if (!root) return;
    if (root.classList) {
      root.classList.toggle("stella-dark", !!theme.dark);
      root.classList.toggle("stella-light", !theme.dark);
    }
    if (root.style) root.style.setProperty("--stella-accent", theme.accent || "#4878db");
    if (root.setAttribute) root.setAttribute("data-stella-platform", theme.platform || "desktop");
  }
  applyInsets();
  applyTheme();

  // Resolve media added in markup or by a script. Signed links never enter this document.
  var DRIVE = /^\s*stella:\/\/drive\//i;
  var driveUrls = Object.create(null);
  var driveAsked = Object.create(null);
  var drivePending = Object.create(null);
  var driveNext = 1;
  function clearNotice(el) {
    if (!el || !el.__driveNote) return;
    el.__driveNote.remove();
    el.__driveNote = null;
    el.style.display = el.__driveDisplay;
  }
  function unavailable(target, src) {
    var el = String(target.tagName).toLowerCase() === "source" ? target.parentNode : target;
    if (!el || !el.parentNode || el.__driveNote) return;
    var labels = init.mediaLabels || {};
    var note = document.createElement("button");
    note.type = "button";
    var offline = /^\s*stella:\/\/drive\/\.linked\//i.test(src);
    note.textContent = ((offline ? labels.offline : labels.failed) || "File offline or unavailable.") + " " + (labels.retry || "Retry");
    note.style.cssText = "display:block;width:100%;min-height:56px;padding:12px;border:0;border-radius:8px;background:rgba(128,128,128,.12);color:inherit;font:14px system-ui;white-space:normal;cursor:pointer";
    el.parentNode.insertBefore(note, el);
    el.__driveDisplay = el.style.display;
    el.style.display = "none";
    el.__driveNote = note;
    note.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      clearNotice(el);
      if (init.hostMedia) {
        // A fresh slot makes the parent re-resolve even an unchanged source.
        slots.delete(slotIds.get(el));
        slotIds.delete(el);
        hostMedia(el);
      } else {
        delete driveUrls[src];
        if (target.getAttribute("src") !== src) target.setAttribute("src", src);
        else driveSource(target, "src");
      }
    });
  }
  // The web sandbox has an opaque origin. Only the trusted parent loads the file,
  // painting it over a transparent layout placeholder. No URL or pixels cross back.
  var slots = new Map(), slotIds = new WeakMap(), lastLayout = "", layoutFrame = 0;
  // The browser chooses picture/srcset candidates (including sizes, density,
  // media and type). Even a blocked custom-scheme request sets currentSrc.
  var hasBackgrounds = false, scanFrame = 0;
  function scanBackgrounds() {
    scanFrame = 0;
    var nodes = document.querySelectorAll("body,body *");
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (!slotIds.has(node) && !/^(img|video|audio|picture|source)$/.test(node.localName) && background(node)) hostMedia(node, true);
    }
    relayout();
  }
  function background(el) {
    var value = getComputedStyle(el).backgroundImage;
    CSS_URL.lastIndex = 0;
    var match = CSS_URL.exec(value);
    return match && (match[1] || match[2] || match[3]);
  }
  function scanSoon() {
    if (hasBackgrounds && !scanFrame) scanFrame = requestAnimationFrame(scanBackgrounds);
  }
  function layout() {
    layoutFrame = 0;
    var items = [];
    slots.forEach(function (el, id) {
      if (!el.isConnected) { observer.unobserve(el); slots.delete(id); slotIds.delete(el); return; }
      var tag = el.localName, source = el.getAttribute("src"), poster = el.getAttribute("poster");
      var bg = !/^(img|video|audio)$/.test(tag);
      if (bg) { tag = "img"; source = background(el); poster = null; }
      else if (tag === "img" && el.currentSrc && (el.srcset || el.parentNode.localName === "picture")) source = el.currentSrc;
      else if (!source && tag !== "img") {
        var child = el.querySelector("source[src]");
        if (child) source = child.getAttribute("src");
      }
      if (!DRIVE.test(source) && !DRIVE.test(poster)) {
        observer.unobserve(el);
        slots.delete(id);
        slotIds.delete(el);
        if (!bg) el.style.opacity = "";
        return;
      }
      var r = el.getBoundingClientRect(), style = getComputedStyle(el);
      items.push({ id: id, tag: tag, src: source, poster: poster, muted: el.muted,
        x: r.x, y: r.y, w: r.width, h: style.visibility === "hidden" ? 0 : r.height,
        background: bg, behindText: bg && !!el.textContent.trim(),
        fit: bg ? (style.backgroundSize === "contain" ? "contain" : "cover") : style.objectFit, radius: parseFloat(style.borderRadius) || 0 });
    });
    var data = JSON.stringify(items);
    if (data !== lastLayout) {
      lastLayout = data;
      toHost({ type: "stella:view-media-layout", document: init.mediaDocument, items: items });
    }
  }
  function relayout() { if (!layoutFrame) layoutFrame = requestAnimationFrame(layout); }
  var observer;
  if (init.hostMedia) {
    observer = new ResizeObserver(relayout);
    observer.observe(document.documentElement);
    window.addEventListener("scroll", relayout, true);
    window.addEventListener("resize", relayout);
    window.addEventListener("resize", scanSoon);
    document.addEventListener("error", function (event) {
      var el = event.target;
      if (el.localName === "img" && DRIVE.test(el.currentSrc)) hostMedia(el);
    }, true);
    window.addEventListener("load", relayout, true);
  }
  function hostMedia(el, bg) {
    if (el.localName === "source") el = el.parentNode;
    if (el && el.localName === "picture") el = el.querySelector("img");
    if (!el || (!bg && !/^(img|video|audio)$/.test(el.localName))) return;
    var id = slotIds.get(el);
    if (!id) { id = driveNext++; slotIds.set(el, id); }
    slots.set(id, el);
    if (!bg) el.style.opacity = "0";
    observer.observe(el);
    relayout();
  }
  function showDriveMedia(el, attr, src) {
    if (attr === "sheet" || attr === "style" || attr === "srcset") {
      if (driveUrls[src]) driveList(el, attr, true);
      return;
    }
    var url = driveUrls[src];
    if (el.getAttribute(attr) !== src) return;
    if (!url) { if (attr === "src") unavailable(el, src); return; }
    if (attr === "src") el.addEventListener("error", function () {
      if (el.getAttribute(attr) === url && (el.error || el.complete && !el.naturalWidth || el.localName === "source")) unavailable(el, src);
    });
    if (attr === "poster") el.removeAttribute(attr); // WebKit retains a failed poster until removed
    el.setAttribute(attr, url);
    if (String(el.tagName).toLowerCase() === "source" && el.parentNode && typeof el.parentNode.load === "function") el.parentNode.load();
  }
  function driveSource(el, attr) {
    var src = el.getAttribute(attr);
    if (!src || !DRIVE.test(src)) { if (init.hostMedia && slots.size) relayout(); return; }
    if (init.hostMedia) return hostMedia(el);
    if (driveUrls[src]) return showDriveMedia(el, attr, src);
    askDrive(el, attr, src);
  }
  function askDrive(el, attr, src) {
    var id = drivePending[src];
    if (!id) {
      id = driveNext++;
      drivePending[src] = id;
      driveAsked[id] = { src: src, targets: [] };
      try { toHost({ type: "stella:view-drive-src", id: id, src: src, document: init.mediaDocument }); } catch (e) {}
    }
    driveAsked[id].targets.push({ el: el, attr: attr });
  }
  // Only substitute inside actual media sinks. Never rewrite a script, the data it
  // reads or a link. Re-read on reply: a script may already have changed the list.
  var CSS_URL = /url\(\s*(?:"(stella:\/\/drive\/[^"]+)"|'(stella:\/\/drive\/[^']+)'|(stella:\/\/drive\/[^\s)]+))\s*\)/gi;
  var CANDIDATE = /(?:^|,)\s*(stella:\/\/drive\/[^\s,]+)/gi;
  function driveList(el, attr, apply) {
    var text = attr === "sheet" ? el.textContent : el.getAttribute(attr);
    if (!text || !/stella:\/\/drive\//i.test(text)) return;
    var images = attr === "srcset";
    if (init.hostMedia) {
      if (images) hostMedia(el);
      else { hasBackgrounds = true; scanSoon(); }
      return;
    }
    var next = text.replace(images ? CANDIDATE : CSS_URL, function (match, a, b, c) {
      var src = images ? a : a || b || c;
      if (driveUrls[src]) return match.replace(src, driveUrls[src]);
      if (!apply) askDrive(el, attr, src);
      return match;
    });
    if (next === text) return;
    if (attr === "sheet") el.textContent = next;
    else el.setAttribute(attr, next);
  }
  function driveMedia(el) {
    if (!el || !el.getAttribute) return;
    var tag = String(el.tagName).toLowerCase();
    if (tag === "style") driveList(el, "sheet");
    driveList(el, "style");
    if (tag === "img" || tag === "source") driveList(el, "srcset");
    if (tag === "video") driveSource(el, "poster");
    if (tag === "img" || tag === "video" || tag === "audio" || tag === "source") driveSource(el, "src");
  }
  function driveImagesIn(node) {
    if (!node || node.nodeType !== 1) return;
    driveMedia(node);
    if (node.querySelectorAll) {
      var found = node.querySelectorAll("img,video,audio,source,style,[style]");
      for (var i = 0; i < found.length; i++) driveMedia(found[i]);
    }
  }
  function watchDriveImages() {
    driveImagesIn(document.documentElement);
    if (typeof MutationObserver !== "function") return;
    new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var r = records[i];
        if (init.hostMedia && slots.size) relayout();
        if (hasBackgrounds && (r.type === "childList" || r.attributeName === "class")) scanSoon();
        if (r.attributeName === "class") continue;
        if (r.type === "characterData") {
          if (r.target.parentNode && r.target.parentNode.localName === "style") driveList(r.target.parentNode, "sheet");
          continue;
        }
        if (r.target.localName === "style") { driveList(r.target, "sheet"); continue; }
        if (r.type === "attributes" && r.attributeName === "style") { driveList(r.target, "style"); continue; }
        if (r.type === "attributes") {
          var elem = r.target.localName === "source" ? r.target.parentNode : r.target;
          clearNotice(elem);
          driveMedia(r.target);
        }
        else if (!(r.addedNodes && r.addedNodes.length) && !(r.removedNodes && r.removedNodes.length)) driveImagesIn(r.target); // innerHTML reported without its nodes (native engine)
        else for (var j = 0; j < r.addedNodes.length; j++) driveImagesIn(r.addedNodes[j]);
      }
    }).observe(document.documentElement || document, { childList: true, subtree: true, attributes: true, characterData: true, attributeFilter: init.hostMedia ? ["src", "poster", "style", "srcset", "class"] : ["src", "poster", "style", "srcset"] });
  }
  // A preload may never enter the document. Observe just those constructor
  // instances, not every element created by every View. Their normal load,
  // decode and playback still run in the platform media element.
  function watchPreloads(name) {
    var ctor = window[name];
    if (typeof ctor !== "function") return;
    window[name] = new Proxy(ctor, { construct: function (target, args, klass) {
      var el = Reflect.construct(target, args, klass);
      var changes = new MutationObserver(function () {
        if (!el.isConnected) driveMedia(el);
      });
      changes.observe(el, { attributes: true, attributeFilter: ["src", "srcset"] });
      if (name === "Audio" && typeof args[0] === "string" && DRIVE.test(args[0])) driveMedia(el);
      return el;
    }});
  }
  if (init.watchPreloads && !init.hostMedia && typeof Proxy === "function" && typeof MutationObserver === "function") {
    watchPreloads("Image");
    watchPreloads("Audio");
  }
  watchDriveImages();
  document.addEventListener("DOMContentLoaded", function () { driveImagesIn(document.documentElement); });

  function receive(m) {
    if (!m || typeof m !== "object" || typeof m.type !== "string" || m.type.indexOf("stella:view-") !== 0) return false;
    switch (m.type) {
      case "stella:view-audio":
        if (playingAudio && playingAudio.key === m.key) playingAudio.update(m);
        return true;
      case "stella:view-reply": {
        var w = waiting[m.id];
        if (!w) return true;
        delete waiting[m.id];
        if (m.ok) w.resolve(m.v === null ? undefined : m.v);
        else w.reject(new Error(String(m.e || "failed")));
        return true;
      }
      case "stella:view-progress": {
        var p = waiting[m.id];
        if (p && p.progress) {
          try { p.progress(m.v); } catch (error) { setTimeout(function () { throw error; }, 0); }
        }
        return true;
      }
      case "stella:view-storage": {
        var key = String(m.key);
        if (m.value === null || m.value === undefined) delete storage[key];
        else storage[key] = m.value;
        emit("storage", key, storage[key]);
        return true;
      }
      case "stella:view-data":
        data = m.data === undefined ? null : m.data;
        emit("data", data);
        return true;
      case "stella:view-theme":
        if (m.theme && typeof m.theme === "object") {
          theme = m.theme;
          applyTheme();
          emit("theme", theme);
        }
        return true;
      case "stella:view-insets":
        if (m.insets && typeof m.insets === "object") {
          insets = m.insets;
          applyInsets();
        }
        return true;
      case "stella:view-media-size": {
        var el = slots.get(m.id);
        if (!el || !/^(img|video|audio)$/.test(el.localName)) return true;
        if (m.error) unavailable(el, m.src);
        else if (m.width > 0 && m.height > 0) {
          el.style.aspectRatio = m.width + " / " + m.height;
          if (el.localName === "img" && !el.hasAttribute("width") && !el.hasAttribute("height")) el.setAttribute("width", m.width);
        }
        relayout();
        return true;
      }
      case "stella:view-drive-src": {
        var asked = driveAsked[m.id];
        if (!asked) return true;
        delete driveAsked[m.id];
        delete drivePending[asked.src];
        if (typeof m.url === "string" && /^(?:http:\/\/127\.0\.0\.1:\d+\/|stella-view-(?:picture|media):\/\/localhost\/|https:\/\/stella-view-(?:picture\.localhost|media\.invalid)\/)[0-9a-f]{48}$/i.test(m.url)) driveUrls[asked.src] = m.url;
        for (var n = 0; n < asked.targets.length; n++) showDriveMedia(asked.targets[n].el, asked.targets[n].attr, asked.src);
        return true;
      }
    }
    return true;
  }

  if (native) {
    var before = typeof native.receive === "function" ? native.receive : null;
    native.receive = function (m, origin) {
      if (receive(m)) return;
      if (before) before.call(native, m, origin);
    };
  } else if (framed) {
    window.addEventListener("message", function (event) {
      if (event.source !== window.parent) return;
      if (receive(event.data) && event.stopImmediatePropagation) event.stopImmediatePropagation();
    }, true);
  }

  function call(method, args, progress) {
    if (!live) return Promise.reject(new Error("This is a picture of the view; open it to use it."));
    return new Promise(function (resolve, reject) {
      var id = nextId++;
      waiting[id] = { resolve: resolve, reject: reject, progress: progress || null };
      try {
        toHost({ type: "stella:view-call", id: id, method: method, args: args, progress: !!progress });
      } catch (error) {
        delete waiting[id];
        reject(error);
      }
    });
  }

  // Presses: the engine's own page reports real input itself (and the frame ignores these from it); a WebView (desktop,
  // phones) or the web's iframe hears of them only from here. Each press carries the token the host expects (sent in the
  // hello, before any of the page's own code ran) and the next one, so a token is good for one press only. Page script
  // must never see one: what sends them is taken now, while only Stella's code has run. In a WebView that is the native
  // message handler itself (wry's window.ipc and window.__stellaBridge look theirs up on every call, so a page could wrap
  // them), and the token is written into the message text here, with nothing a page can replace (no JSON.stringify,
  // toString or toJSON); the next token's random bytes come from a getRandomValues bound now.
  {
    var applyNow = typeof Reflect === "object" && Reflect && typeof Reflect.apply === "function" ? Reflect.apply : null;
    var Bytes = Uint8Array;
    var HEX = "0123456789abcdef";
    var fillRandom = null;
    try {
      if (typeof crypto === "object" && crypto && typeof crypto.getRandomValues === "function") fillRandom = crypto.getRandomValues.bind(crypto);
    } catch (e) {}
    var randomNow = Math.random;
    var floorNow = Math.floor;
    var freshToken = function () {
      var bytes = new Bytes(16);
      if (fillRandom) fillRandom(bytes);
      else for (var r = 0; r < 16; r++) bytes[r] = floorNow(randomNow() * 256);
      var out = "";
      for (var i = 0; i < 16; i++) out += HEX[bytes[i] >> 4] + HEX[bytes[i] & 15];
      return out;
    };
    var sendPress = (function () {
      if (!applyNow) return null;
      var text = function (token, next) {
        return '{"data":{"type":"stella:view-press","nonce":"' + token + '","next":"' + next + '"},"targetOrigin":"*"}';
      };
      try {
        var handlers = native && window.webkit && window.webkit.messageHandlers;
        var handler = handlers && handlers.ipc;
        var post = handler && handler.postMessage;
        if (typeof post === "function") return function (token, next) { applyNow(post, handler, [text(token, next)]); };
      } catch (e) {}
      try {
        var webview = native && window.chrome && window.chrome.webview;
        var send = webview && webview.postMessage;
        if (typeof send === "function") return function (token, next) { applyNow(send, webview, [text(token, next)]); };
      } catch (e) {}
      try {
        if (framed) {
          var parent = window.parent;
          var postToParent = parent.postMessage;
          return function (token, next) { applyNow(postToParent, parent, [{ type: "stella:view-press", nonce: token, next: next }, "*"]); };
        }
        if (native && typeof native.post === "function") {
          var nativePost = native.post;
          return function (token, next) { applyNow(nativePost, native, [{ type: "stella:view-press", nonce: token, next: next }, "*"]); };
        }
      } catch (e) {}
      return null;
    })();
    var pressToken = nonce;
    toHost({ type: "stella:view-hello", nonce: pressToken });
    var pressed = function (event) {
      if (!event.isTrusted || !sendPress) return;
      if (event.type === "keydown" && (event.key === "Shift" || event.key === "Control" || event.key === "Alt" || event.key === "Meta")) return;
      var token = pressToken;
      pressToken = freshToken();
      try { sendPress(token, pressToken); } catch (e) {}
    };
    window.addEventListener("pointerdown", pressed, true);
    window.addEventListener("keydown", pressed, true);
  }

  var toBase64 = function (bytes) {
    var parts = [];
    for (var i = 0; i < bytes.length; i += 8192) parts.push(String.fromCharCode.apply(null, Array.prototype.slice.call(bytes.subarray(i, i + 8192))));
    return btoa(parts.join(""));
  };
  var fromBase64 = function (text) {
    var s = atob(text);
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  };
  var hidden = function (target, name, value) { Object.defineProperty(target, name, { value: value, enumerable: false }); };
  var fileIds = new Map();
  var rememberFile = function (key, id) {
    if (typeof key !== "string" || !key) return;
    fileIds.delete(key);
    fileIds.set(key, id);
    if (fileIds.size > 2000) fileIds.delete(fileIds.keys().next().value);
  };
  function pickedFile(reply) {
    if (!reply || typeof reply !== "object") return null;
    var file = {};
    for (var k in reply) if (k !== "id") file[k] = reply[k];
    var id = reply.id;
    rememberFile(reply.src, id);
    rememberFile(reply.path, id);
    var read = function () { return call("file.read", [id]); };
    hidden(file, "$file", id);
    hidden(file, "base64", read);
    hidden(file, "bytes", function () { return read().then(fromBase64); });
    return file;
  }
  function fileContent(content) {
    if (content instanceof Uint8Array) return { $bytes: toBase64(content) };
    if (typeof ArrayBuffer === "function" && content instanceof ArrayBuffer) return { $bytes: toBase64(new Uint8Array(content)) };
    if (content && typeof content === "object" && !Array.isArray(content)) {
      if (typeof content.$file === "string") return { $file: content.$file };
      var known = (typeof content.src === "string" && fileIds.get(content.src)) || (typeof content.path === "string" && fileIds.get(content.path));
      if (known) return { $file: known };
      if (typeof content.name === "string" && typeof content.size === "number") {
        if (typeof content.dataUrl === "string") return content.dataUrl;
        if (typeof content.text === "string") return content.text;
      }
    }
    return content;
  }
  var fileName = function (content, fallback) { return content && typeof content === "object" && typeof content.name === "string" && content.name ? content.name : fallback; };
  function response(r) {
    var o = r && typeof r === "object" ? r : {};
    var body = typeof o.body === "string" ? o.body : typeof o.text === "string" ? o.text : "";
    return {
      ok: o.status >= 200 && o.status < 300,
      status: o.status || 0,
      statusText: o.statusText || "",
      headers: o.headers || {},
      url: o.url || "",
      text: function () { return Promise.resolve(body); },
      json: function () { return Promise.resolve().then(function () { return JSON.parse(body); }); },
    };
  }
  function playSound(sound, options) {
    return call("sound.play", [sound === undefined || sound === null ? "chime" : sound, options || {}]).then(function () {}, function () {});
  }
  var sound = function (s, options) { return playSound(s, options); };
  sound.play = playSound;
  function askImage(image) {
    if (image instanceof Uint8Array) return { $bytes: toBase64(image) };
    if (image && typeof image === "object") {
      if (typeof image.dataUrl === "string") return image.dataUrl;
      if (typeof image.src === "string") return image.src;
      if (typeof image.url === "string") return image.url;
    }
    return image;
  }
  function ask(prompt, options) {
    var o = options && typeof options === "object" && !Array.isArray(options) ? options : typeof options === "string" ? { system: options } : {};
    var onStream = typeof o.onStream === "function" ? o.onStream : null;
    var send = {};
    for (var key in o) if (typeof o[key] !== "function" && key !== "signal") send[key] = o[key];
    if (o.images !== undefined || o.image !== undefined) {
      var given = o.images !== undefined ? o.images : o.image;
      send.images = (Array.isArray(given) ? given : [given]).map(askImage);
      delete send.image;
    }
    if (onStream) send.stream = true;
    var text = "";
    var streamed = false;
    var progress = onStream
      ? function (v) {
          if (!v || typeof v !== "object") return;
          streamed = true;
          var delta = typeof v.delta === "string" ? v.delta : "";
          text = typeof v.text === "string" ? v.text : text + delta;
          onStream(text, delta, v.partial);
        }
      : undefined;
    return call("ask", [String(prompt === undefined || prompt === null ? "" : prompt), send], progress).then(function (value) {
      if (onStream && !streamed) {
        var all = typeof value === "string" ? value : JSON.stringify(value);
        onStream(all, all, typeof value === "string" ? undefined : value);
      }
      return value;
    });
  }
  function folderHandle(reply) {
    if (!reply || typeof reply !== "object") return null;
    var folder = {};
    for (var k in reply) folder[k] = reply[k];
    var id = reply.id;
    var op = function (name, args) { return call("folder", [id, name].concat(args)); };
    var rel = function (path) { return path === undefined || path === null ? "" : String(path); };
    hidden(folder, "list", function (path, options) { return path && typeof path === "object" ? op("list", ["", path]) : op("list", [rel(path), options || {}]); });
    hidden(folder, "stat", function (path) { return op("stat", [rel(path)]); });
    hidden(folder, "exists", function (path) { return op("stat", [rel(path)]).then(function (entry) { return entry !== null && entry !== undefined; }); });
    hidden(folder, "readText", function (path) { return op("readText", [rel(path)]); });
    hidden(folder, "readBytes", function (path) { return op("readBytes", [rel(path)]).then(fromBase64); });
    hidden(folder, "file", function (path, options) { return op("file", [rel(path), options || {}]).then(pickedFile); });
    hidden(folder, "writeText", function (path, text) { return op("writeText", [rel(path), String(text === undefined || text === null ? "" : text)]); });
    hidden(folder, "writeBytes", function (path, content) { return op("writeBytes", [rel(path), fileContent(content)]); });
    hidden(folder, "mkdir", function (path) { return op("mkdir", [rel(path)]); });
    var move = function (from, to, options) { return op("move", [rel(from), rel(to), options || {}]); };
    hidden(folder, "move", move);
    hidden(folder, "rename", move);
    hidden(folder, "copy", function (from, to, options) { return op("copy", [rel(from), rel(to), options || {}]); });
    hidden(folder, "remove", function (path, options) {
      var how = { permanently: !!(options && options.permanently) };
      return Array.isArray(path) ? op("removeMany", [path.map(rel), how]) : op("remove", [rel(path), how]);
    });
    return folder;
  }
  function record(options) {
    var o = options && typeof options === "object" ? options : {};
    var onLevel = typeof o.onLevel === "function" ? o.onLevel : null;
    var onState = typeof o.onState === "function" ? o.onState : null;
    var send = {};
    if (typeof o.maxSeconds === "number") send.maxSeconds = o.maxSeconds;
    return new Promise(function (resolve, reject) {
      var recorder = null;
      var setState = function (state) {
        if (!recorder || recorder.state === state) return;
        recorder.state = state;
        if (onState) onState(state);
      };
      var done;
      var progress = function (v) {
        if (!v || typeof v !== "object") return;
        if (v.started && !recorder) {
          var id = v.id;
          var control = function (name) { return call("record.control", [id, name]).then(function () {}); };
          recorder = {
            state: "recording",
            ms: 0,
            pause: function () { return control("pause"); },
            resume: function () { return control("resume"); },
            stop: function () { return control("stop").then(function () { return done; }); },
            cancel: function () { return control("cancel").then(function () { return done; }).then(function () {}); },
          };
          hidden(recorder, "done", done);
          resolve(recorder);
          return;
        }
        if (!recorder) return;
        if (typeof v.ms === "number") recorder.ms = v.ms;
        if (typeof v.state === "string") setState(v.state);
        if (typeof v.level === "number" && onLevel) onLevel(v.level, recorder.ms);
      };
      done = call("record", [send], progress).then(
        function (reply) { setState("stopped"); return reply ? pickedFile(reply) : null; },
        function (error) { setState("stopped"); throw error; },
      );
      done.then(function () { if (!recorder) resolve(null); }, function (error) { if (!recorder) reject(error); });
      done.catch(function () {});
    });
  }
  function audioContent(audio) {
    if (typeof ArrayBuffer === "function" && audio instanceof ArrayBuffer) return { $bytes: toBase64(new Uint8Array(audio)) };
    if (audio && typeof audio === "object" && !(audio instanceof Uint8Array) && typeof audio.$file !== "string" && typeof audio.dataUrl !== "string" && typeof audio.src === "string" && /^(stella:\/\/drive\/|https?:\/\/)/i.test(audio.src)) return audio.src;
    return fileContent(audio);
  }

  // The host owns the media element. A page can control one track at a time but never
  // gets the underlying stream, URL, native player handle or diagnostic text.
  var playingAudio = null, audioSequence = 0;
  function driveAudio(src) {
    var target = document.createDocumentFragment();
    var time = 0, duration = NaN, paused = true, ended = false, pending = null;
    function event(name) { target.dispatchEvent(new Event(name)); }
    function update(m) {
      if (m.event === "time") {
        if (m.duration > 0 && m.duration !== duration) {
          var first = isNaN(duration);
          duration = m.duration;
          if (first) event("loadedmetadata");
          event("durationchange");
        }
        time = m.time;
        event("timeupdate");
        return;
      }
      playingAudio = null;
      paused = true;
      pending = null;
      ended = m.event === "ended";
      event("pause");
      if (ended || m.event === "error") event(m.event);
    }
    function pause() {
      if (!playingAudio || playingAudio.update !== update) return;
      var key = playingAudio.key;
      update({ event: "pause" });
      call("drive.audio", ["pause", key]).catch(function () {});
    }
    function play() {
      if (pending) return pending;
      if (!paused) return Promise.resolve();
      if (playingAudio) playingAudio.pause();
      if (ended) time = 0;
      ended = false;
      var clip = { key: ++audioSequence, update: update, pause: pause };
      playingAudio = clip;
      pending = call("drive.audio", ["play", clip.key, String(src), time]).then(function () {
        if (playingAudio !== clip) return;
        pending = null;
        paused = false;
        event("play");
        event("playing");
      }, function (error) {
        if (playingAudio !== clip) return;
        update({ event: "error" });
        throw error;
      });
      return pending;
    }
    Object.defineProperties(target, {
      src: { value: String(src) }, play: { value: play }, pause: { value: pause },
      paused: { get: function () { return paused; } }, ended: { get: function () { return ended; } },
      duration: { get: function () { return duration; } },
      currentTime: { get: function () { return time; }, set: function (v) {
        if (!isFinite(v)) return;
        time = Math.max(0, Number(v));
        ended = false;
        if (playingAudio && playingAudio.update === update) call("drive.audio", ["seek", playingAudio.key, null, time]).catch(function () {});
        event("timeupdate");
      } }
    });
    return target;
  }
  var stella = {
    audio: driveAudio,
    storage: {
      get: function (key) { return storage[String(key)]; },
      set: function (key, value) {
        var k = String(key), prev = storage[k];
        if (value === undefined || value === null) delete storage[k];
        else storage[k] = value;
        return call(value === undefined || value === null ? "storage.remove" : "storage.set", value === undefined || value === null ? [k] : [k, value, prev]);
      },
      remove: function (key) {
        var k = String(key);
        delete storage[k];
        return call("storage.remove", [k]);
      },
      keys: function () { return Object.keys(storage); },
      all: function () { var out = {}; for (var k in storage) out[k] = storage[k]; return out; },
      clear: function () {
        storage = {};
        return call("storage.clear", []);
      },
      onChange: on("storage"),
    },
    get data() { return data; },
    onData: on("data"),
    get theme() { return theme; },
    onTheme: on("theme"),
    get platform() { return theme.platform; },
    get kind() { return init.kind === "app" ? "app" : "view"; },
    fetch: function (url, options) { return call("fetch", [String(url), options || {}]).then(response); },
    clipboard: {
      writeText: function (text) { return call("clipboard.writeText", [String(text)]); },
      readText: function () { return call("clipboard.readText", []); },
    },
    openUrl: function (url) { return call("openUrl", [String(url)]); },
    notify: function (title, options) { return call("notify", [String(title), options || {}]); },
    haptic: function (kind) { return call("haptic", [kind || "light"]).catch(function () {}); },
    share: function (content) { return call("share", [content]); },
    pickFile: function (options) {
      return call("pickFile", [options || {}, false]).then(function (reply) { return Array.isArray(reply) ? reply.map(pickedFile).filter(Boolean) : pickedFile(reply); });
    },
    pickFiles: function (options) {
      return call("pickFile", [options || {}, true]).then(function (reply) { return (Array.isArray(reply) ? reply : reply ? [reply] : []).map(pickedFile).filter(Boolean); });
    },
    saveFile: function (name, content, options) {
      if (content === undefined && name && typeof name === "object") return call("saveFile", [fileName(name, "file"), fileContent(name), options || {}]);
      return call("saveFile", [String(name), fileContent(content), options || {}]);
    },
    keepFile: function (content, options) {
      var o = options && typeof options === "object" ? options : typeof options === "string" ? { name: options } : {};
      var sendOptions = {};
      for (var k in o) sendOptions[k] = o[k];
      sendOptions.name = o.name ? String(o.name) : fileName(content, "");
      return call("keepFile", [fileContent(content), sendOptions]);
    },
    removeFile: function (src) { return call("removeFile", [src && typeof src === "object" ? src.src : src]); },
    sound: sound,
    ask: ask,
    send: function (message) { return call("send", [String(message), actionLabel]); },
    location: function () { return call("location", []); },
    helper: function () { return call("helper.url", []); },
    pickFolder: function () { return call("pickFolder", []).then(folderHandle); },
    folders: function () { return call("folders", []).then(function (list) { return Array.isArray(list) ? list.map(folderHandle).filter(Boolean) : []; }); },
    record: record,
    transcribe: function (audio, options) { return call("transcribe", [audioContent(audio), options && typeof options === "object" ? options : {}]); },
    openDrive: function (path) {
      path = String(path == null ? "" : path);
      for (var src in driveUrls) if (driveUrls[src] === path) { path = src.trim(); break; }
      return call("drive.open", [path]).then(function () {});
    },
  };
  document.addEventListener("click", function (event) {
    if (event.defaultPrevented) return;
    var el = event.target;
    if (el && el.nodeType !== 1) el = el.parentNode;
    var link = el && el.closest ? el.closest("a[href]") : null;
    var href = link ? link.getAttribute("href") : null;
    if (!href || !DRIVE.test(href)) return;
    event.preventDefault();
    stella.openDrive(href).catch(function () {});
  });
  hidden(stella, "__bridge", true);
  window.stella = stella;

  var ready = function () {
    var body = document.body;
    try { document.documentElement.setAttribute("data-view-ready", "true"); } catch (e) {}
    toHost({ type: "stella:view-ready", height: body && body.scrollHeight ? body.scrollHeight : 0 });
  };
  if (document.readyState === "complete") setTimeout(ready, 0);
  else window.addEventListener("load", ready);
})();`;