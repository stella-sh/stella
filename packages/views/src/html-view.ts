/**
 * HTML Views: a View or App whose source is a complete HTML document (HTML + CSS + JS, with a native
 * 2D `<canvas>`), drawn by the engine's own HTML renderer on desktop (Blitz + Hermes) and by the
 * platform WebView where that can't take it (web, phones, pages the native check refuses). It keeps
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
 * both only on the owner's own surfaces; elsewhere links do nothing and pictures stay unloaded.
 */

import { viewDriveMediaPath, viewHrefProblem } from "./links";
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
  /** Bound to the owner's injected document; a later navigation doesn't inherit its media bridge. */
  mediaDocument?: string;
  watchPreloads?: boolean;
  /** A sandboxed Rune game reports startup failures rather than leaving a blank surface. */
  game?: boolean;
};

/** What the page sends. */
export type HtmlViewPageMessage =
  | { type: "stella:game-error"; message: string }
  | { type: "stella:view-hello"; nonce: string }
  | { type: "stella:view-press"; nonce: string }
  | { type: "stella:view-call"; id: number; method: string; args: unknown[]; progress?: boolean }
  | { type: "stella:view-drive-src"; id: number; src: string; document?: string }
  | { type: "stella:view-ready"; height?: number }
  /** The document's height (CSS px) changed after it loaded, for a host that sizes the page's box to it. */
  | { type: "stella:view-size"; height: number };

/** What the page is sent. */
export type HtmlViewHostMessage =
  | { type: "stella:view-active"; active: boolean }
  | { type: "stella:view-audio"; key: number; event: "pause" | "ended" | "error" | "time"; time?: number; duration?: number | null }
  | { type: "stella:view-reply"; id: number; ok: true; v: unknown }
  | { type: "stella:view-reply"; id: number; ok: false; e: string }
  | { type: "stella:view-progress"; id: number; v: unknown }
  | { type: "stella:view-storage"; key: string; value: unknown }
  | { type: "stella:view-data"; data: unknown }
  | { type: "stella:view-theme"; theme: HtmlViewInit["theme"] }
  | { type: "stella:view-insets"; insets: HtmlViewInsets }
  | { type: "stella:view-drive-src"; id: number; url: string | null; problem?: string; retry?: string };

/** The page's call that opens a Drive file in Stella's file preview; the frame answers it, never the session. */
export const HTML_VIEW_DRIVE_OPEN = "drive.open";

export const isHtmlViewPageMessage = (data: unknown): data is HtmlViewPageMessage => {
  if (!data || typeof data !== "object") return false;
  const type = (data as { type?: unknown }).type;
  return type === "stella:game-error" || type === "stella:view-hello" || type === "stella:view-press" || type === "stella:view-call" || type === "stella:view-drive-src" || type === "stella:view-ready" || type === "stella:view-size";
};

/** Why an HTML view can't be saved, or none. */
export function htmlViewProblems(source: string): string[] {
  const problems: string[] = [];
  if (!isHtmlViewSource(source)) problems.push("An HTML view is a whole document: start it with <!doctype html>.");
  if (source.length > VIEW_LIMITS.maxSourceBytes) problems.push(`It is ${Math.round(source.length / 1024)} KB; an HTML view can be at most ${VIEW_LIMITS.maxSourceBytes / 1024} KB. Draw with <canvas> and keep data in the view's data instead of inlining it.`);
  if (!/<\/html\s*>/iu.test(source) && !/<body[\s>]/iu.test(source)) problems.push("The document has no <body>.");
  const external = [...source.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']?\s*(https?:)?\/\//giu)].length;
  if (external > 0) problems.push("Scripts load from nowhere: an HTML view runs only its own inline <script>s (draw charts on a <canvas> yourself).");
  if (/<script\b[^>]*\btype\s*=\s*["']?module/iu.test(source)) problems.push("ES module scripts (type=\"module\") don't run in a view: use a plain <script>.");
  if (/<iframe\b/iu.test(source)) problems.push("<iframe> doesn't work in a view.");
  if (/\bnew\s+WebSocket\b|\bnew\s+Worker\b|getContext\(\s*["']webgl/iu.test(source)) problems.push("WebSocket, Worker and WebGL don't work in a view; use stella.fetch and a 2D <canvas>.");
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

/** An inline block's page stays small: it's part of a message (draw on a <canvas>, don't inline data). */
export const INLINE_HTML_MAX_BYTES = 96 * 1024;

/** Why a reply's ```view block that is a whole HTML document wouldn't draw, or none. */
export function inlineHtmlViewProblems(source: string): string[] {
  const problems = htmlViewProblems(source);
  if (source.length > INLINE_HTML_MAX_BYTES) problems.push(`It is ${Math.round(source.length / 1024)} KB; a \`\`\`view block in a reply can be at most ${INLINE_HTML_MAX_BYTES / 1024} KB. Keep it small, or make it a saved view.`);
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

const viewBridgeScript = (init: HtmlViewInit): string => `window.__stellaViewInit=${safeJson(init)};\n${HTML_VIEW_BRIDGE}`;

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
 * Insert-only: the page's text is otherwise as written.
 */
export function injectHtmlViewBridge(html: string, init: HtmlViewInit, before = ""): string {
  const watchPreloads = /\bnew\s+(?:Audio|Image)\s*\(/u.test(html);
  const tag = `${before}<script data-stella-view-bridge>${viewBridgeScript({ ...init, watchPreloads })}</script>`;
  return withFirstScript(html, tag);
}

function withFirstScript(html: string, tag: string): string {
  const head = /<head\b[^>]*>/iu.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length);
  const root = /<html\b[^>]*>/iu.exec(html);
  if (root) return html.slice(0, root.index + root[0].length) + `<head>${tag}</head>` + html.slice(root.index + root[0].length);
  const doctype = /<!doctype[^>]*>/iu.exec(html);
  if (doctype) return html.slice(0, doctype.index + doctype[0].length) + tag + html.slice(doctype.index + doctype[0].length);
  return tag + html;
}

const MEDIA_BRIDGE = String.raw`
  // Resolve media added in markup or by a script. The returned URL is meaningful only in this WebView.
  var DRIVE = /^\s*stella:\/\/drive\//i;
  var driveUrls = Object.create(null);
  var driveAsked = Object.create(null);
  var drivePending = Object.create(null);
  var driveNext = 1;
  function showDriveMedia(el, attr, src) {
    if (attr === "sheet" || attr === "style" || attr === "srcset") {
      if (driveUrls[src]) driveList(el, attr, true);
      return;
    }
    var url = driveUrls[src];
    if (!url || el.getAttribute(attr) !== src) return;
    if (attr === "poster") el.removeAttribute(attr); // WebKit keeps a failed poster's place until it is taken away
    el.setAttribute(attr, url);
    if (String(el.tagName).toLowerCase() === "source" && el.parentNode && typeof el.parentNode.load === "function") el.parentNode.load();
  }
  // Never leave an empty frame when the source computer is asleep. Keep the original
  // node and event listeners intact so a retry or a later source change can recover it.
  var driveNotices = new WeakMap();
  function clearDriveNotice(el) {
    var notice = driveNotices.get(el);
    if (!notice) return;
    notice.button.remove();
    notice.node.style.display = notice.display;
    driveNotices.delete(el);
  }
  function driveFailure(target, src, message, retry) {
    var el = target.el;
    if (target.attr !== "src" || el.getAttribute("src") !== src || driveNotices.has(el)) return;
    var node = String(el.tagName).toLowerCase() === "source" ? el.parentNode : el;
    if (!node || !node.parentNode || !node.style) return;
    var button = document.createElement("button");
    button.type = "button";
    button.style.cssText = "display:block;width:100%;min-height:64px;padding:12px;border:0;border-radius:8px;background:rgba(128,128,128,.12);color:inherit;font:inherit;font-size:14px;line-height:1.45;white-space:normal;cursor:pointer";
    button.textContent = message + " " + retry;
    driveNotices.set(el, { button: button, node: node, display: node.style.display });
    node.parentNode.insertBefore(button, node);
    node.style.display = "none";
    button.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      clearDriveNotice(el);
      driveSource(el, "src");
    });
  }
  function driveSource(el, attr) {
    var src = el.getAttribute(attr);
    if (!src || !DRIVE.test(src)) return;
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
        if (r.type === "characterData") {
          if (r.target.parentNode && r.target.parentNode.localName === "style") driveList(r.target.parentNode, "sheet");
          continue;
        }
        if (r.target.localName === "style") { driveList(r.target, "sheet"); continue; }
        if (r.type === "attributes" && r.attributeName === "style") { driveList(r.target, "style"); continue; }
        if (r.type === "attributes") { if (r.attributeName === "src") clearDriveNotice(r.target); driveMedia(r.target); }
        else if (!(r.addedNodes && r.addedNodes.length) && !(r.removedNodes && r.removedNodes.length)) driveImagesIn(r.target); // innerHTML reported without its nodes (native engine)
        else for (var j = 0; j < r.addedNodes.length; j++) driveImagesIn(r.addedNodes[j]);
      }
    }).observe(document.documentElement || document, { childList: true, subtree: true, attributes: true, characterData: true, attributeFilter: ["src", "poster", "style", "srcset"] });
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

  function receiveMedia(m) {
    var asked = driveAsked[m.id];
    if (!asked) return true;
    delete driveAsked[m.id];
    delete drivePending[asked.src];
    if (!m.url && m.problem && m.retry) {
      for (var f = 0; f < asked.targets.length; f++) driveFailure(asked.targets[f], asked.src, m.problem, m.retry);
      return true;
    }
    if (typeof m.url !== "string" || !/^((http:\/\/127\.0\.0\.1:\d{1,5}|https:\/\/stella-view-media\.invalid)\/[a-f0-9]{48})$/.test(m.url)) return true;
    driveUrls[asked.src] = m.url;
    for (var n = 0; n < asked.targets.length; n++) showDriveMedia(asked.targets[n].el, asked.targets[n].attr, asked.src);
    return true;
  }
`;

/** Standalone HTML has no View session or APIs. Only install the media observer;
 * its host accepts the embedding loader's placeholders for this page alone. */
export function injectDocumentMedia(html: string, mediaDocument: string): string {
  return withFirstScript(html, `<script>(function () {
    var init = ${safeJson({ mediaDocument, watchPreloads: /\bnew\s+(?:Audio|Image)\s*\(/u.test(html) })};
    function toHost(m) { window.__stellaBridge.post(m, "*"); }
    ${MEDIA_BRIDGE}
    window.addEventListener("message", function (event) {
      var m = event.data;
      if (m && m.type === "stella:view-drive-src") receiveMedia(m);
    });
  })();</script>`);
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
    if (live && (theme.platform === "ios" || theme.platform === "android")) {
      // A retained WebView can keep running behind the chat. Hold pending frames and
      // cancellation handles while covered, without restarting the game on return.
      var raf = window.requestAnimationFrame.bind(window);
      var cancel = window.cancelAnimationFrame.bind(window);
      var frames = new Map();
      var serial = 0;
      var active = true;
      var schedule = function (frame, id) {
        frame.handle = raf(function (time) {
          frames.delete(id);
          frame.callback.call(window, time);
        });
      };
      window.requestAnimationFrame = function (callback) {
        var frame = { callback: callback };
        var id = ++serial;
        frames.set(id, frame);
        if (active) schedule(frame, id);
        return id;
      };
      window.cancelAnimationFrame = function (id) {
        var frame = frames.get(id);
        if (frame && active) cancel(frame.handle);
        frames.delete(id);
      };
      var setGameActive = function (next) {
        if (next === active) return;
        active = next;
        if (active) {
          frames.forEach(schedule);
          delete document.hidden;
          delete document.visibilityState;
        } else {
          frames.forEach(function (frame) { cancel(frame.handle); });
          Object.defineProperty(document, "hidden", { value: true, configurable: true });
          Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
          window.dispatchEvent(new Event("blur"));
        }
        document.dispatchEvent(new Event("visibilitychange"));
      };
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

${MEDIA_BRIDGE}

  function receive(m) {
    if (!m || typeof m !== "object" || typeof m.type !== "string" || m.type.indexOf("stella:view-") !== 0) return false;
    switch (m.type) {
      case "stella:view-active":
        if (setGameActive) setGameActive(!!m.active);
        return true;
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
      case "stella:view-drive-src": return receiveMedia(m);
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

  if (!native || framed) {
    toHost({ type: "stella:view-hello", nonce: nonce });
    var pressed = function (event) {
      if (!event.isTrusted) return;
      if (event.type === "keydown" && (event.key === "Shift" || event.key === "Control" || event.key === "Alt" || event.key === "Meta")) return;
      toHost({ type: "stella:view-press", nonce: nonce });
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
      ok: !!o.ok,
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
    hidden(folder, "remove", function (path) { return op("remove", [rel(path)]); });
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
        var k = String(key);
        if (value === undefined || value === null) delete storage[k];
        else storage[k] = value;
        return call(value === undefined || value === null ? "storage.remove" : "storage.set", value === undefined || value === null ? [k] : [k, value]);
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
      path = String(path === undefined || path === null ? "" : path);
      // A page often passes its picture's src, which is by now the address it was given for it.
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
    var sent = body && body.scrollHeight ? body.scrollHeight : 0;
    toHost({ type: "stella:view-ready", height: sent });
    // Later changes of the document's height (content drawn after load), once per frame, so a host sizing the page's
    // box to its content (an inline page in a chat bubble) follows it.
    if (!body || typeof ResizeObserver !== "function") return;
    var pending = false;
    new ResizeObserver(function () {
      if (pending) return;
      pending = true;
      requestAnimationFrame(function () {
        pending = false;
        var h = body.scrollHeight;
        if (h && h !== sent) {
          sent = h;
          toHost({ type: "stella:view-size", height: h });
        }
      });
    }).observe(body);
  };
  if (document.readyState === "complete") setTimeout(ready, 0);
  else window.addEventListener("load", ready);
})();`;