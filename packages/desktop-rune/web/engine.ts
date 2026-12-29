import type { Appearance, engine as BridgeEngine, EngineEvent, MenuItem } from "../host/bridge";
import { registerAll } from "./dom/files";
import { elementOf } from "./dom/registry";
import type { FramedMediaHost } from "./dom/elements";
import { downloadPath } from "./downloads";
import type { createEngineViews } from "./views/wasm-vm";
import { viewOpenableUrl } from "@stella/views/links";

type Engine = typeof BridgeEngine;
type Listener = (e: any) => void;

const listeners = new Map<string, Set<Listener>>();

export function onEngineEvent(t: string, fn: Listener): () => void {
  let set = listeners.get(t);
  if (!set) listeners.set(t, (set = new Set()));
  set.add(fn);
  return () => set!.delete(fn);
}

export function emit(e: EngineEvent) {
  const set = listeners.get(e.t);
  if (!set) return;
  for (const fn of set) {
    try { fn(e); } catch (err) { console.error("[web] listener failed", err); }
  }
}

const unsupported = (what: string) => Promise.reject(new Error(`${what} is not available in the browser`));

function target(id: string): HTMLElement | undefined {
  const el = elementOf(id);
  if (!el) return undefined;
  if (el.dataset.input !== undefined) return el.querySelector<HTMLElement>(".f") ?? el;
  return el;
}

const fieldOf = (id: string) => target(id) as HTMLInputElement | HTMLTextAreaElement | undefined;
const mediaOf = (id: string) => {
  const el = elementOf(id) as FramedMediaHost | undefined;
  return el?.__runeMedia ?? (el as HTMLMediaElement | undefined);
};
const frameOf = (id: string) => elementOf(id) as HTMLIFrameElement | undefined;

type Pinnable = HTMLElement & { __runePin?: () => void; __runeUnpin?: () => void; __runeGlideToEnd?: () => void };

function scrollerOf(id: string): Pinnable | undefined {
  const el = elementOf(id) as Pinnable | undefined;
  if (!el) return undefined;
  if (el.classList.contains("sy") || el.classList.contains("sx")) return el;
  return (el.closest(".sy") as Pinnable | null) ?? el;
}

function selectionNow(): { text: string; rect?: { x: number; y: number; w: number; h: number } } | null {
  const active = document.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    const { selectionStart: s, selectionEnd: e } = active;
    if (s !== null && e !== null && e > s) return { text: active.value.slice(s, e) };
  }
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const text = sel.toString();
  if (!text) return null;
  const r = sel.getRangeAt(0).getBoundingClientRect();
  return { text, rect: { x: r.left, y: r.top, w: r.width, h: r.height } };
}

function pickFiles(o: { multi?: boolean; filters?: { extensions: string[] }[] }): Promise<string[] | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = !!o.multi;
    const exts = o.filters?.flatMap((f) => f.extensions).filter((e) => e !== "*") ?? [];
    if (exts.length) input.accept = exts.map((e) => `.${e.replace(/^\./, "")}`).join(",");
    input.style.display = "none";
    let settled = false;
    const done = (v: string[] | null) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(v);
    };
    input.onchange = () => done(input.files?.length ? registerAll(input.files) : null);
    input.addEventListener("cancel", () => done(null));
    document.body.appendChild(input);
    input.click();
  });
}

let colorMotionTimer: ReturnType<typeof setTimeout> | null = null;
const matches = (query: string) => window.matchMedia(query).matches;
const APPEARANCE_QUERIES = ["(prefers-color-scheme: dark)", "(prefers-reduced-transparency: reduce)", "(prefers-contrast: more)", "(forced-colors: active)"] as const;
const appearance = (): Appearance => ({
  dark: matches(APPEARANCE_QUERIES[0]),
  reduceTransparency: matches(APPEARANCE_QUERIES[1]),
  increaseContrast: matches(APPEARANCE_QUERIES[2]),
  forcedColors: matches(APPEARANCE_QUERIES[3]),
});

const requests: Record<string, (a: Record<string, any>) => unknown> = {
  "selection.get": () => selectionNow() ?? { text: "" },
  "selection.copy": async () => {
    const s = selectionNow();
    if (!s) return false;
    await navigator.clipboard.writeText(s.text);
    return true;
  },
  "selection.lookUp": () => false,
};

let lastInput: number | null = null;
if (typeof window !== "undefined") {
  for (const type of ["keydown", "pointerdown", "wheel", "touchstart"]) {
    window.addEventListener(type, () => { lastInput = performance.now(); }, { capture: true, passive: true });
  }
}

export const webEngine: Engine = {
  request: (<T>(cmd: string, args: Record<string, unknown> = {}) => {
    const fn = requests[cmd];
    return fn ? Promise.resolve(fn(args)) : unsupported(cmd);
  }) as Engine["request"],
  command: () => {},
  blob: () => 0,
  freeBlob: () => {},
  window: {
    focus: async () => window.focus(),
    activate: async () => window.focus(),
    show: async () => {},
    hide: async () => {},
    close: async () => {},
    minimize: async () => {},
    restore: async () => {},
    maximize: async () => {},
    unmaximize: async () => {},
    toggleMaximize: async () => {},
    setFullScreen: async (_id, on) => {
      if (on) await document.documentElement.requestFullscreen?.().catch(() => {});
      else if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    },
    center: async () => {},
    setTitle: async (_id, title) => { document.title = title; },
    setAlwaysOnTop: async () => {},
    setBounds: async () => {},
    getBounds: async () => ({ x: window.screenX, y: window.screenY, width: window.innerWidth, height: window.innerHeight, scaleFactor: window.devicePixelRatio, maximized: false, minimized: document.hidden, fullScreen: !!document.fullscreenElement }),
    isMaximized: async () => false,
    isFocused: async () => document.hasFocus(),
    stacking: async () => ({ above: null, onActiveDesktop: null, fullscreen: !!document.fullscreenElement }),
  },
  clipboard: {
    read: async () => ({ text: await navigator.clipboard.readText().catch(() => ""), html: null, files: [], image: null, formats: ["text/plain"] }),
    readText: () => navigator.clipboard.readText().catch(() => ""),
    readHTML: async () => "",
    readFiles: async () => [],
    availableFormats: async () => ["text/plain"],
    readImage: async () => null,
    writeText: (text) => navigator.clipboard.writeText(text),
    writeHTML: (html, text = "") => {
      if (typeof ClipboardItem === "undefined") return navigator.clipboard.writeText(text);
      return navigator.clipboard.write([new ClipboardItem({ "text/html": new Blob([html], { type: "text/html" }), "text/plain": new Blob([text], { type: "text/plain" }) })]);
    },
    writeImage: async (png) => {
      if (typeof ClipboardItem === "undefined") return;
      await navigator.clipboard.write([new ClipboardItem({ "image/png": new Blob([png as BlobPart], { type: "image/png" }) })]);
    },
  },
  dialog: {
    openFile: (o = {}) => pickFiles(o),
    openFolder: async () => null,
    saveFile: async (o = {}) => downloadPath(o.defaultPath),
  },
  notify: async (n) => {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const note = new Notification(n.title, { body: n.body, silent: n.silent, tag: n.id });
    note.onclick = () => {
      window.focus();
      emit({ t: "notification", id: n.id, action: "click" });
    };
  },
  app: { setBadge: async () => false, setAppUserModelId: async () => {} },
  power: { block: async () => false, unblock: async () => false },
  menu: {
    popup: async (items: MenuItem[], at) => (await import("./dom/menu")).popupMenu(items, at),
    setApplicationMenu: async () => {},
  },
  tray: {
    create: async (t) => t.id ?? "web-tray",
    setMenu: async () => {},
    setTooltip: async () => {},
    setIcon: async () => {},
    destroy: async () => {},
  },
  shortcut: { register: async () => false, unregister: async () => {}, unregisterAll: async () => {} },
  screen: {
    displays: async () => [screenDisplay()],
    primary: async () => screenDisplay(),
    cursorPoint: () => unsupported("screen.cursorPoint"),
  },
  appearance: { get: async () => appearance() },
  sinceInput: async () => (lastInput === null ? null : Math.round(performance.now() - lastInput)),
  capture: { sources: async () => [], start: () => unsupported("capture"), stop: () => unsupported("capture") },
  audio: { play: () => unsupported("audio"), feed: () => unsupported("audio"), control: () => unsupported("audio"), devices: async () => [] },
  mic: { start: () => {}, stop: () => {}, prepare: () => {} },
  wake: { start: () => {}, stop: () => {} },
  dictation: {
    status: async () => ({ supported: false, loaded: false }),
    load: () => unsupported("dictation"),
    unload: async () => ({ loaded: false }),
    start: () => unsupported("dictation"),
    push: () => {},
    preview: () => unsupported("dictation"),
    pushAcked: () => unsupported("dictation"),
    finish: () => unsupported("dictation"),
    cancel: async (gen) => ({ cancelled: false, gen }),
    transcribePcm: () => unsupported("dictation"),
    transcribe: () => unsupported("dictation"),
  },
  inputHook: { start: () => unsupported("inputhook"), stop: async () => ({ stopped: true }) },
  shell: {
    openExternal: async (url) => {
      const target = viewOpenableUrl(url);
      if (!target) throw new Error(`Only web, mail and phone links open from the browser, not ${String(url).split(":")[0]}:`);
      if (target.protocol.startsWith("http")) window.open(target.toString(), "_blank", "noopener,noreferrer");
      else window.location.href = target.toString();
    },
    openPath: async () => "Opening files isn't available in the browser",
    showItemInFolder: async () => {},
    openPathsWith: async () => "Opening files isn't available in the browser",
    chooseAppFor: async () => "Opening files isn't available in the browser",
    appsFor: async () => [],
  },
  fonts: async (f) => {
    const root = document.documentElement.style;
    if (f.sans) root.setProperty("--rune-sans", `"${f.sans}", "Manrope Fallback", system-ui, -apple-system, sans-serif`);
    if (f.mono) root.setProperty("--rune-mono", `"${f.mono}", ui-monospace, SFMono-Regular, Menlo, monospace`);
    return { loaded: 0, errors: [] };
  },
  background: async (color) => {
    document.documentElement.style.backgroundColor = color;
    document.body.style.backgroundColor = color;
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "theme-color";
      document.head.appendChild(meta);
    }
    meta.content = color;
  },
  reduceMotion: async () => {},
  locale: async () => {},
  colorMotion: async (dur) => {
    const root = document.documentElement;
    if (colorMotionTimer) clearTimeout(colorMotionTimer);
    if (dur <= 0) {
      root.classList.remove("rune-color-motion");
      return;
    }
    root.style.setProperty("--rcm", `${dur}s`);
    root.classList.add("rune-color-motion");
    colorMotionTimer = setTimeout(() => root.classList.remove("rune-color-motion"), dur * 1000 + 100);
  },
  scroll: {
    to: async (id, y, o = {}) => {
      const el = scrollerOf(id);
      if (!el) return;
      if (y === "end" && o.animate && o.x === undefined && el.__runeGlideToEnd) return el.__runeGlideToEnd();
      const top = y === "end" ? el.scrollHeight : y;
      if (y === "end") el.__runePin?.();
      else el.__runeUnpin?.();
      el.scrollTo({ top, left: o.x, behavior: o.animate ? "smooth" : "instant" });
    },
    intoView: async (id) => { elementOf(id)?.scrollIntoView({ block: "nearest", inline: "nearest" }); },
    page: async (id, pages) => {
      const el = scrollerOf(id);
      if (el) el.scrollBy({ top: pages * el.clientHeight * 0.9, behavior: "smooth" });
    },
    stop: async (id) => {
      const el = scrollerOf(id);
      if (el) el.scrollTo({ top: el.scrollTop, behavior: "instant" });
    },
    follow: async () => {},
    toKey: async (id, key, at = 0) => {
      const el = scrollerOf(id);
      const row = elementOf(key.split("/")[0]!);
      if (!el || !row) return;
      el.__runeUnpin?.();
      el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - at;
    },
    keepOnScreen: async () => {},
    state: async (id) => {
      const el = scrollerOf(id);
      return el ? { y: el.scrollTop, maxY: Math.max(0, el.scrollHeight - el.clientHeight), viewport: el.clientHeight } : null;
    },
  },
  selection: {
    get: async () => selectionNow(),
    copy: async () => {
      const s = selectionNow();
      if (!s) return false;
      await navigator.clipboard.writeText(s.text);
      return true;
    },
    lookUp: async () => false,
  },
  focus: async (id) => { target(id)?.focus({ preventScroll: false }); },
  blur: async () => { (document.activeElement as HTMLElement | null)?.blur?.(); },
  input: {
    get: async (id) => {
      const f = fieldOf(id);
      return { value: f?.value ?? "", start: f?.selectionStart ?? 0, end: f?.selectionEnd ?? 0 };
    },
    set: async (id, value, sel) => {
      const f = fieldOf(id);
      if (!f) return;
      f.value = value;
      f.dispatchEvent(new Event("input", { bubbles: true }));
      if (sel) f.setSelectionRange(sel.start, sel.end);
    },
    select: async (id, start, end) => { fieldOf(id)?.setSelectionRange(start, end); },
    paste: async (id, text) => {
      const f = fieldOf(id);
      if (!f || f.readOnly) return null;
      f.focus({ preventScroll: true });
      if (!document.execCommand("insertText", false, text)) {
        f.setRangeText(text, f.selectionStart ?? f.value.length, f.selectionEnd ?? f.value.length, "end");
        f.dispatchEvent(new Event("input", { bubbles: true }));
      }
      return { value: f.value, start: f.selectionStart ?? 0, end: f.selectionEnd ?? 0 };
    },
  },
  media: {
    play: async (id) => { await mediaOf(id)?.play(); },
    pause: async (id) => { mediaOf(id)?.pause(); },
    seek: async (id, time) => {
      const m = mediaOf(id);
      if (m) m.currentTime = time;
    },
    state: async (id) => {
      const m = mediaOf(id);
      const buffered: [number, number][] = [];
      for (let i = 0; m && i < m.buffered.length; i++) buffered.push([m.buffered.start(i), m.buffered.end(i)]);
      return { time: m?.currentTime ?? 0, duration: m && Number.isFinite(m.duration) ? m.duration : null, playing: !!m && !m.paused, buffered, error: m?.error ? m.error.message || `media error ${m.error.code}` : null };
    },
    probe: () => unsupported("media.probe"),
    analyze: () => unsupported("media.analyze"),
    audio: () => unsupported("media.audio"),
  },
  views: (() => {
    let loaded: ReturnType<typeof createEngineViews> | null = null;
    let loading: Promise<ReturnType<typeof createEngineViews>> | null = null;
    const ensure = () => (loading ??= import("./views/wasm-vm").then((m) => (loaded = m.createEngineViews(emit))));
    return {
      start: async (o: Parameters<ReturnType<typeof createEngineViews>["start"]>[0]) => (await ensure()).start(o),
      prelude: async (_o: { key: string; text: string; probe?: string; cacheDir?: string }): Promise<null> => Promise.reject(new Error("unknown command views.prelude")),
      deliver: (id: string, messages: unknown[]) => loaded?.deliver(id, messages),
      stop: (id: string) => loaded?.stop(id),
      pause: async (id: string) => (loaded ? loaded.pause(id) : false),
      resume: async (id: string) => (loaded ? loaded.resume(id) : false),
      visible: (_id: string, _visible: boolean) => {},
      bindCanvas: (_id: string, _cid: number, _binding: { nodeId: number; w: number; h: number; palette: Record<string, string>; textColor: string; hasBg: boolean }) => {},
      unbindCanvas: (_id: string, _cid: number) => {},
      frame: () => {
        requestAnimationFrame((time) => emit({ t: "views", id: "", kind: "frame", at: performance.timeOrigin + time }));
      },
    };
  })(),
  location: () => unsupported("location.get"),
  runepage: { post: () => unsupported("runepage.post") },
  pdf: {
    // The browser build has no <pdf> yet: it is drawn by the native engine.
    load: () => unsupported("pdf.load"), unlock: () => unsupported("pdf.unlock"), reload: () => unsupported("pdf.reload"), goto: () => unsupported("pdf.goto"), zoom: () => unsupported("pdf.zoom"), search: () => unsupported("pdf.search"),
    next: () => unsupported("pdf.next"), previous: () => unsupported("pdf.previous"), copy: () => unsupported("pdf.copy"),
    text: () => unsupported("pdf.text"), state: () => unsupported("pdf.state"),
  },
  htmlpage: {
    // The browser build has no <htmlpage> (it is drawn by the native engine).
    post: () => unsupported("htmlpage.post"),
    respond: () => unsupported("htmlpage.respond"),
  },
  webview: {
    post: async (id, data, origin) => { frameOf(id)?.contentWindow?.postMessage(data, origin ?? "*"); },
    eval: () => unsupported("webview.eval"),
    debugHost: () => unsupported("webview.debugHost"),
    load: async (id, url) => {
      const f = frameOf(id);
      if (f) f.src = url;
    },
    loadHtml: async (id, html) => {
      const f = frameOf(id);
      if (f) (await import("./dom/hosted-html")).loadHostedHtml(f, html);
    },
    reload: async (id) => {
      const f = frameOf(id);
      if (!f) return;
      try {
        f.contentWindow?.location.reload();
      } catch {
        const src = f.src;
        f.src = src;
      }
    },
    back: async (id) => { frameOf(id)?.contentWindow?.history.back(); },
    forward: async (id) => { frameOf(id)?.contentWindow?.history.forward(); },
    focus: async (id) => { frameOf(id)?.focus(); },
    blur: async (id) => { frameOf(id)?.blur(); },
    zoom: async () => {},
    colorScheme: async () => {},
    dataDir: async () => {},
    url: async (id) => {
      const f = frameOf(id);
      try { return f?.contentWindow?.location.href ?? f?.src ?? null; } catch { return f?.src ?? null; }
    },
    state: async (id) => {
      const f = frameOf(id);
      const r = f?.getBoundingClientRect();
      return { rect: r ? [r.left, r.top, r.width, r.height] : [], shown: !!f, covered: false, covering: [], fits: true, clip: null };
    },
    respond: async () => {},
  },
  control: {
    input: () => unsupported("control.input"),
    elements: async () => [],
    screenshot: () => unsupported("control.screenshot"),
    record: () => unsupported("control.record"),
  },
  quit: () => {},
};

function screenDisplay() {
  const s = window.screen;
  const bounds = { x: 0, y: 0, width: s.width, height: s.height };
  return { id: 1, primary: true, scaleFactor: window.devicePixelRatio, bounds, workArea: { ...bounds, width: s.availWidth, height: s.availHeight } };
}

let selectionTimer: ReturnType<typeof setTimeout> | null = null;
let hadSelection = false;

export function startSelectionEvents() {
  const settle = () => {
    if (selectionTimer) clearTimeout(selectionTimer);
    selectionTimer = setTimeout(() => {
      const s = selectionNow();
      if (s?.rect) {
        hadSelection = true;
        emit({ t: "selection", window: "main", n: 0, text: s.text, rect: s.rect });
      } else if (hadSelection) {
        hadSelection = false;
        emit({ t: "selection", window: "main", n: 0, cleared: true });
      }
    }, 60);
  };
  document.addEventListener("pointerup", settle, true);
  document.addEventListener("keyup", settle, true);
  document.addEventListener("selectionchange", () => {
    if (hadSelection && !selectionNow()) settle();
  });
  for (const query of APPEARANCE_QUERIES) window.matchMedia(query).addEventListener("change", () => emit({ t: "appearance", ...appearance() }));
}
