import Reconciler from "react-reconciler";
import { ConcurrentRoot, ContinuousEventPriority, DefaultEventPriority, DiscreteEventPriority } from "react-reconciler/constants";
import { createContext, type ReactNode } from "react";
import { blob, command, request, commitCtx, currentGeneration, ID_BASE, flushFrame, freeBlob, joinTask, ops, opsPending, scheduleDirectCommit, setBatchRunner, setChunkRunner, setElementDispatch, stats, type ElementEvent } from "./kernel/bridge-io";
import { app } from "./platform/app";
import { naturalImageSize } from "./platform/encoded-image-size";
import { noteUiActivity } from "./dom/idle";
import { TRACE, instrumentReact, traceCommitted, traceCreated, traceRenders, traceSpan, traceUpdate } from "./services/trace";

type Handlers = Record<string, (...args: any[]) => void>;
const EMPTY_HANDLERS: Handlers = Object.freeze({});
type Direct = Record<string, unknown>;

class Instance {
  json = "";
  handlers: Handlers = EMPTY_HANDLERS;
  scope = "";
  forced?: Record<string, unknown>;
  prefix = "";
  src?: string;
  shown?: string;
  failed?: string;
  fileSrc?: { url: string; path: string };
  loaded?: string;
  images?: Set<string>;
  texts?: string[];
  wireText?: string;
  hasNestedJson = false;
  direct?: Direct;
  sized?: { w: number; h: number };
  sizeHandler?: (s: { w: number; h: number }) => void;
  layoutHandler?: (r: Rect) => void;
  reactId?: string;
  react: Record<string, any> = {};
  /** Last value reported natively by `stella-engine` for a `Kind::Input` node, so controlled React echoes skip `OP.PROPS`. */
  engineEchoValue?: string;
  /** What the composer held at an Enter just now. */
  sent?: string;
  /** Sent texts on their way out of the composer, which may hold newer words behind them already (`takeSentOut`). */
  taking?: SentText[];
  /** Asked to leave the composer before a new `value` replaced everything in it: the report of that is out of date. */
  stale?: SentText;
  /** What was typed behind sent texts on their way out. The engine knows it only with those in front, so a late render of it
   *  would look like a new `value` there and set the composer back. */
  behind?: Set<unknown>;
  /** The text the composer reported last, with what is on its way out. */
  reported?: string;
  /** Set when `samePropsFast` elided sending `value`, so a subsequent programmatic reset to the old `inst.json` value still sends `OP.PROPS`. */
  engineEchoStale?: boolean;
  /** The composer's text in a last frame: the `value` sent last. What is typed isn't sent back. */
  framed?: string;
  /** The engine's `rev` for `engineEchoValue`. */
  engineEchoRev?: number;
  /** The last `rev` React's controlled `value` caught up with, sent as `inputSeen` so the engine stops treating older reports as late echoes. */
  inputSeen?: number;
  /** Built by a render React hasn't committed yet: the engine and `instances` don't know it, so a
   *  render React throws away (an interrupted or restarted concurrent render) leaves nothing
   *  behind. Its children wait here until `place` sends the whole subtree. */
  unplaced?: Instance[];
  text?: string;
  constructor(readonly id: number, readonly type: string) {}

  set(patch: Direct) {
    if (!instances.has(this.id)) return;
    let effectiveChanged = false;
    const prevDirect = this.direct;
    const react = this.react;
    for (const k in patch) {
      const nv = patch[k];
      const cur = prevDirect && k in prevDirect ? prevDirect[k] : react[k];
      if (!sameData(cur, nv)) {
        effectiveChanged = true;
        break;
      }
    }
    if (prevDirect) Object.assign(prevDirect, patch);
    else this.direct = { ...patch };
    if (!effectiveChanged) return;
    const json = serialize(this, this.react);
    if (json === this.json) return;
    this.json = json;
    swapWireText(this, undefined);
    ops.props(this.id, json);
    scheduleDirectFlush();
  }
}

function scheduleDirectFlush() {
  scheduleDirectCommit();
}
type Container = { id: 0; scope: string; window?: Record<string, unknown>; windowPrefix?: string };

let nextId = ID_BASE;
const instances = new Map<number, Instance>();
const byReactId = new Map<string, Instance | Set<Instance>>();

function indexReactId(inst: Instance, nextIdStr: string | undefined) {
  const prevIdStr = inst.reactId;
  if (prevIdStr === nextIdStr) return;
  if (prevIdStr !== undefined) {
    const cur = byReactId.get(prevIdStr);
    if (cur === inst) byReactId.delete(prevIdStr);
    else if (cur instanceof Set) {
      cur.delete(inst);
      if (cur.size === 0) byReactId.delete(prevIdStr);
      else if (cur.size === 1) byReactId.set(prevIdStr, cur.values().next().value!);
    }
  }
  inst.reactId = nextIdStr;
  if (nextIdStr !== undefined) {
    const cur = byReactId.get(nextIdStr);
    if (!cur) byReactId.set(nextIdStr, inst);
    else if (cur instanceof Set) cur.add(inst);
    else if (cur !== inst) byReactId.set(nextIdStr, new Set([cur, inst]));
  }
}

function textOf(children: unknown): string | undefined {
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) {
    const n = children.length;
    for (let i = 0; i < n; i++) {
      const c = children[i];
      if (typeof c !== "string" && typeof c !== "number") return undefined;
    }
    return children.join("");
  }
  return undefined;
}

const EVENT_NAMES = new Map<string, string>();
function eventName(prop: string): string {
  let name = EVENT_NAMES.get(prop);
  if (name === undefined) {
    name = prop[2]!.toLowerCase() + prop.slice(3);
    EVENT_NAMES.set(prop, name);
  }
  return name;
}

const ARGS: Record<string, (e: ElementEvent) => unknown[]> = {
  press: () => [], doublePress: (e) => [{ x: Number(e.x ?? NaN), y: Number(e.y ?? NaN) }], dismiss: () => [], ready: () => [],
  hover: (e) => [e.inside], focus: (e) => [e.focused, e.visible], focusWithin: (e) => [e.within],
  input: (e) => [e.value], submit: (e) => [e.value], link: (e) => [e.href], dropFiles: (e) => [e.paths], dropText: (e) => [e.text],
  dropHover: (e) => [e.over], atBottom: (e) => [e.atBottom], farFromBottom: (e) => [e.far], title: (e) => [e.title], error: (e) => [e.error],
  layout: (e) => [{ x: e.x, y: e.y, w: e.w, h: e.h }], size: (e) => [{ w: e.w, h: e.h }],
  load: (e) => [e.phase === undefined ? { src: e.src, w: e.w, h: e.h } : { phase: e.phase, url: e.url, kept: e.kept }],
};

function payload(e: ElementEvent): unknown[] {
  const pick = ARGS[e.e];
  if (pick) return pick(e);
  const { t: _t, n: _n, e: _e, seq: _s, at: _a, input: _i, ...rest } = e;
  return [rest];
}

const BYTES_SRC = /^(data:|https?:|blob:[0-9a-f]{8}-)/i;
const FILE_URL = /^file:\/\/([^/?#]*)([^?#]*)/i;
const ON_WINDOWS = typeof process !== "undefined" && process.platform === "win32";

/**
 * A `file:` URL as the path the engine opens (it reads a path, not a URL): percent-escapes decoded,
 * and on Windows `file:///C:/x` as `C:\x` and `file://server/share` as a UNC path. Asset imports
 * name app files this way (`pathToFileURL`), so on Windows every bundled picture, What's New's demo
 * posters among them, reached the engine as `/C:/…` and drew nothing. Anything else is returned as is.
 */
function filePathOf(src: string): string {
  const match = FILE_URL.exec(src);
  if (!match) return src;
  let file: string;
  try {
    file = decodeURIComponent(match[2] || "/");
  } catch {
    return src;
  }
  const host = match[1]!.toLowerCase() === "localhost" ? "" : match[1]!;
  if (!ON_WINDOWS) return host ? src : file;
  if (host) return `\\\\${host}${file.replaceAll("/", "\\")}`;
  return (/^\/[A-Za-z]:/.test(file) ? file.slice(1) : file).replaceAll("/", "\\");
}
const APP_SCHEME_SRC = /^(?!file:|blob:)[a-z][a-z0-9+.-]*:\/\//i;

async function fetchSrc(src: string): Promise<Response> {
  if (!APP_SCHEME_SRC.test(src) || /^(https?|blob):/i.test(src)) return fetch(src);
  const { APP_FRAME, fetchProtocol } = await import("./platform/session");
  const response = await fetchProtocol("", new Request(src), APP_FRAME);
  if (!response) throw new Error(`no protocol handler for ${src}`);
  return response;
}

type ImageSize = { width: number; height: number };
type SrcBlob = { id: number | null; holders: Set<Instance>; bytes: number; size?: ImageSize | null };
const srcBlobs = new Map<string, SrcBlob>();
const idle = new Map<string, SrcBlob>();
let idleBytes = 0;
const IDLE_BYTES = 64 << 20;
const IDLE_COUNT = 64;

function resolveSrc(inst: Instance, src: string): string {
  if (!BYTES_SRC.test(src) && !APP_SCHEME_SRC.test(src)) {
    dropSrc(inst);
    const local = filePathOf(src);
    inst.fileSrc = local === src ? undefined : { url: src, path: local };
    return local;
  }
  inst.fileSrc = undefined;
  if (inst.src !== src) {
    const was = inst.src;
    inst.failed = undefined;
    holdBlob(inst, src);
    inst.src = src;
    if (was !== undefined) {
      if (inst.shown === undefined && srcBlobs.get(was)?.id != null) inst.shown = was;
      else releaseBlob(inst, was);
    }
  }
  if (inst.failed === src) return "";
  const entry = srcBlobs.get(src);
  if (entry?.id != null) {
    if (inst.shown !== undefined && inst.shown !== src) releaseBlob(inst, inst.shown);
    inst.shown = undefined;
    if (inst.loaded !== src && inst.handlers.load) {
      inst.loaded = src;
      tellLoaded(inst, src, entry);
    }
    return `blob:${entry.id}`;
  }
  const kept = inst.shown !== undefined ? srcBlobs.get(inst.shown)?.id : undefined;
  return kept != null ? `blob:${kept}` : "";
}

function tellLoaded(inst: Instance, src: string, entry: SrcBlob) {
  queueMicrotask(() => {
    if (!instances.has(inst.id) || inst.src !== src) return;
    dispatchElement({ t: "ev", n: inst.id, e: "load", seq: 0, at: performance.timeOrigin + performance.now(), src, w: entry.size?.width ?? 0, h: entry.size?.height ?? 0 });
  });
}

function loaded(entry: SrcBlob, bytes: Uint8Array) {
  entry.id = blob(bytes);
  entry.bytes = bytes.byteLength;
  entry.size = naturalImageSize(bytes);
}

function holdBlob(inst: Instance, src: string) {
  let entry = srcBlobs.get(src);
  if (!entry) {
    entry = { id: null, holders: new Set(), bytes: 0 };
    srcBlobs.set(src, entry);
    if (src.startsWith("data:")) loaded(entry, bytesOf(src));
    else loadSrc(src, entry);
  }
  if (idle.delete(src)) idleBytes -= entry.bytes;
  entry.holders.add(inst);
}

function releaseBlob(inst: Instance, src: string) {
  const entry = srcBlobs.get(src);
  if (!entry || !entry.holders.delete(inst) || entry.holders.size) return;
  idle.set(src, entry);
  idleBytes += entry.bytes;
  trimIdle();
}

function trimIdle() {
  for (const [src, entry] of idle) {
    if (idleBytes <= IDLE_BYTES && idle.size <= IDLE_COUNT) break;
    idle.delete(src);
    idleBytes -= entry.bytes;
    srcBlobs.delete(src);
    if (entry.id !== null) freeBlob(entry.id);
  }
}

function loadSrc(src: string, entry: SrcBlob) {
  void fetchSrc(src).then(async (r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (srcBlobs.get(src) !== entry) return;
    loaded(entry, bytes);
    if (idle.has(src)) {
      idleBytes += entry.bytes;
      trimIdle();
    }
    for (const inst of entry.holders) refresh(inst);
    flushFrame(true);
  }).catch((err) => {
    console.error("[ui] image fetch failed", src, err);
    if (srcBlobs.get(src) !== entry) return;
    srcBlobs.delete(src);
    if (idle.delete(src)) idleBytes -= entry.bytes;
    for (const inst of entry.holders) {
      inst.images?.delete(src);
      if (inst.src !== src) continue;
      inst.failed = src;
      if (inst.shown !== undefined) releaseBlob(inst, inst.shown);
      inst.shown = undefined;
      refresh(inst);
    }
    flushFrame(true);
  });
}

function refresh(inst: Instance) {
  if (!instances.has(inst.id)) return;
  const json = serialize(inst, inst.react);
  if (json === inst.json) return;
  inst.json = json;
  sendProps(inst, json);
}

function dropSrc(inst: Instance) {
  if (inst.src !== undefined) {
    releaseBlob(inst, inst.src);
    inst.src = undefined;
  }
  if (inst.shown !== undefined) {
    releaseBlob(inst, inst.shown);
    inst.shown = undefined;
  }
  inst.failed = undefined;
  inst.loaded = undefined;
  if (inst.images) {
    for (const src of inst.images) releaseBlob(inst, src);
    inst.images = undefined;
  }
}

function bytesOf(src: string): Uint8Array {
  const comma = src.indexOf(",");
  const meta = src.slice(5, comma);
  const body = src.slice(comma + 1);
  if (!meta.endsWith(";base64")) return new TextEncoder().encode(decodeURIComponent(body));
  // Bun's Buffer on the desktop; the phone's JS has no Buffer global.
  return typeof Buffer === "function" ? Buffer.from(body, "base64") : Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
}

const LOADING_EMOTE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIAAAUAAeImBZsAAAAASUVORK5CYII=";

function resolveImages(inst: Instance, images: Record<string, unknown>, held: Set<string>, loading?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [written, target] of Object.entries(images)) {
    if (typeof target !== "string" || (!BYTES_SRC.test(target) && !APP_SCHEME_SRC.test(target))) {
      out[written] = typeof target === "string" ? filePathOf(target) : target;
      continue;
    }
    holdBlob(inst, target);
    held.add(target);
    let id = srcBlobs.get(target)?.id;
    if (id == null && loading) {
      holdBlob(inst, loading);
      held.add(loading);
      id = srcBlobs.get(loading)?.id;
    }
    if (id != null) out[written] = `blob:${id}`;
  }
  return out;
}

const SHARED_TEXT_MIN = 4096;
const SHARED_OBJECTS = new Set(["mdStyle", "loop", "fx", "linkStyles"]);
const SHARED_OBJECT_MIN = 1024;
const objectJson = new WeakMap<object, string>();
const UNHELD_TEXT_BUDGET = 8 << 20;

const texts = new Map<string, { id: number; holders: number }>();
const unheldTexts = new Set<string>();
let unheldUnits = 0;
let nextText = ID_BASE;

function holdText(s: string): number {
  const entry = texts.get(s);
  if (!entry) {
    const id = nextText++;
    ops.text(id, s);
    texts.set(s, { id, holders: 1 });
    return id;
  }
  if (entry.holders++ === 0) {
    unheldTexts.delete(s);
    unheldUnits -= s.length;
  }
  return entry.id;
}

function releaseOneText(s: string) {
  const entry = texts.get(s);
  if (!entry || --entry.holders > 0) return;
  unheldTexts.add(s);
  unheldUnits += s.length;
  if (unheldUnits > UNHELD_TEXT_BUDGET) trimUnheldTexts();
}

function trimUnheldTexts() {
  for (const s of unheldTexts) {
    if (unheldUnits <= UNHELD_TEXT_BUDGET) break;
    unheldTexts.delete(s);
    unheldUnits -= s.length;
    ops.freeText(texts.get(s)!.id);
    texts.delete(s);
  }
}

function releaseTexts(inst: Instance) {
  const held = inst.texts;
  if (!held) return;
  inst.texts = undefined;
  for (let i = 0; i < held.length; i++) {
    const s = held[i]!;
    const entry = texts.get(s);
    if (!entry || --entry.holders > 0) continue;
    unheldTexts.add(s);
    unheldUnits += s.length;
  }
  if (unheldUnits > UNHELD_TEXT_BUDGET) trimUnheldTexts();
}

const SHARED_PROPS_MIN = 256;
const SEEN_PROPS_MAX = 1024;
const SEEN_PROPS_ITEM_MAX = 4096;
const SEEN_PROPS_BUDGET = 256 << 10;
const seenProps = new Set<string>();
let seenPropsUnits = 0;

function rememberSeenProp(s: string) {
  if (s.length > SEEN_PROPS_ITEM_MAX || seenProps.has(s)) return;
  while (seenProps.size >= SEEN_PROPS_MAX || seenPropsUnits + s.length > SEEN_PROPS_BUDGET) {
    const oldest = seenProps.values().next().value;
    if (oldest === undefined) break;
    seenProps.delete(oldest);
    seenPropsUnits -= oldest.length;
  }
  seenProps.add(s);
  seenPropsUnits += s.length;
}

function forgetSeenProp(s: string): boolean {
  if (!seenProps.delete(s)) return false;
  seenPropsUnits -= s.length;
  return true;
}

function swapWireText(inst: Instance, nextWire: string | undefined) {
  const prev = inst.wireText;
  inst.wireText = nextWire;
  if (prev !== undefined) releaseOneText(prev);
}

/** `inst.json` keeps the `value` last sent while echoes were elided; re-serialize before re-sending it whole (hide/unhide), or it would rewind the field. */
function freshEchoJson(inst: Instance) {
  if (!inst.engineEchoStale) return;
  inst.engineEchoStale = false;
  inst.json = serialize(inst, inst.react);
}

function sendProps(inst: Instance, json: string) {
  if (inst.inputSeen !== undefined && json.endsWith("}")) json = `${json.length > 2 ? json.slice(0, -1) + "," : "{"}"inputSeen":${inst.inputSeen}}`;
  if (inst.type !== "vector" && !inst.hasNestedJson && json.length >= SHARED_PROPS_MIN && json.length <= SEEN_PROPS_ITEM_MAX && !json.includes('{"$json":')) {
    if (texts.has(json)) {
      const id = holdText(json);
      swapWireText(inst, json);
      ops.props(inst.id, `{"$json":${id}}`);
      return;
    }
    if (forgetSeenProp(json)) {
      const id = holdText(json);
      swapWireText(inst, json);
      ops.props(inst.id, `{"$json":${id}}`);
      return;
    }
    rememberSeenProp(json);
  }
  swapWireText(inst, undefined);
  ops.props(inst.id, json);
}

function shareTexts(inst: Instance, out: Record<string, unknown>) {
  let held: string[] | undefined;
  let hasNestedJson = false;
  for (const k in out) {
    const v = out[k];
    if (typeof v === "string") {
      if (v.length < SHARED_TEXT_MIN) continue;
      out[k] = { $text: holdText(v) };
      (held ??= []).push(v);
    } else if (typeof v === "object" && v !== null && SHARED_OBJECTS.has(k)) {
      let json = objectJson.get(v);
      if (json === undefined) objectJson.set(v, (json = JSON.stringify(v)));
      if (json.length < SHARED_OBJECT_MIN) continue;
      if (json.length < SHARED_TEXT_MIN && !texts.has(json)) {
        if (!forgetSeenProp(json)) {
          rememberSeenProp(json);
          continue;
        }
      }
      out[k] = { $json: holdText(json) };
      hasNestedJson = true;
      (held ??= []).push(json);
    }
  }
  inst.hasNestedJson = hasNestedJson;
  releaseTexts(inst);
  inst.texts = held;
}

const pressOnDownIds = new Map<string, number>();

export function setPressOnDown(id: string, on: boolean) {
  const n = (pressOnDownIds.get(id) ?? 0) + (on ? 1 : -1);
  const was = pressOnDownIds.has(id);
  if (n > 0) pressOnDownIds.set(id, n);
  else pressOnDownIds.delete(id);
  if (was === n > 0) return;
  const hit = byReactId.get(id);
  if (!hit) return;
  const update = (inst: Instance) => {
    const json = serialize(inst, inst.react);
    if (json === inst.json) return;
    inst.json = json;
    sendProps(inst, json);
    scheduleDirectFlush();
  };
  if (hit instanceof Set) {
    for (const inst of hit) update(inst);
  } else {
    update(hit);
  }
}

export type ElementStyler = (type: string, props: Record<string, unknown>) => void;
let elementStyler: ElementStyler | null = null;

export function setElementStyler(styler: ElementStyler | null) {
  if (elementStyler === styler) return;
  elementStyler = styler;
  for (const inst of instances.values()) {
    if (inst.scope || inst.text !== undefined) continue;
    const json = serialize(inst, inst.react);
    if (json === inst.json) continue;
    inst.json = json;
    sendProps(inst, json);
  }
  scheduleDirectFlush();
}

const KEEPS_FALSE = new Set(["visible", "activate", "resizable", "titlebarControls", "spellcheck", "autocorrect", "dark", "checked", "expanded", "selected", "growth"]);

/** A macOS run nobody sees (`RUNE_UNSEEN`: a test or draft copy, scripts/session.ts). Rune keeps its windows at alpha
 * zero on the floating level of every Space so they keep presenting, which is only safe while they take no clicks:
 * every window of it is click-through, whatever its props say. Engines from before windows.rs `takes_no_clicks` put
 * the main window's hit-testing back when the host bound it, and the invisible window swallowed every click over the
 * person's own Stella. The copy is driven through its control port, never the pointer. */
const UNSEEN_RUN = process.platform === "darwin" && !!process.env.RUNE_UNSEEN && process.env.RUNE_UNSEEN !== "0";

function serialize(inst: Instance, reactProps: Record<string, any>): string {
  inst.react = reactProps;
  let props = inst.direct ? { ...reactProps, ...inst.direct } : reactProps;
  if (inst.forced) props = { ...props, ...inst.forced, id: prefixed(inst.prefix, props.id) };
  const out: Record<string, unknown> = {};
  let on: string[] | undefined;
  let handlers: Handlers | undefined;
  for (const k in props) {
    const v = props[k];
    if (k === "children" || k === "ref" || k === "prepareModalRestore" || v === undefined || v === null || (v === false && !KEEPS_FALSE.has(k))) continue;
    if (isEventProp(k, v)) {
      const name = eventName(k);
      (handlers ??= {})[name] = v;
      (on ??= []).push(name);
      continue;
    }
    out[k] = v;
  }
  inst.sizeHandler = undefined;
  inst.layoutHandler = undefined;
  if (handlers) {
    if (handlers.press && typeof props.id === "string" && pressOnDownIds.has(props.id)) out.pressOnDown = true;
    const size = handlers.size;
    if (size && typeof props.id === "string") {
      delete handlers.size;
      on!.splice(on!.indexOf("size"), 1);
      const layout = handlers.layout;
      if (!layout) on!.push("layout");
      inst.sizeHandler = size;
      inst.layoutHandler = layout;
      handlers.layout = (r: Rect) => {
        inst.layoutHandler?.(r);
        if (inst.sized && inst.sized.w === r.w && inst.sized.h === r.h) return;
        inst.sized = { w: r.w, h: r.h };
        inst.sizeHandler?.({ w: r.w, h: r.h });
      };
    }
    inst.handlers = handlers;
    if (on!.length) out.on = on;
  } else {
    inst.handlers = EMPTY_HANDLERS;
  }
  if (inst.taking || (inst.behind?.has(out.value) && out.value !== inst.engineEchoValue)) delete out.value;
  if (inst.handlers.earlySubmit) inst.framed = typeof out.value === "string" ? out.value : "";
  if (UNSEEN_RUN && inst.type === "window") out.clickThrough = true;
  if (inst.type === "text") {
    const t = textOf(props.children);
    if (t !== undefined) out.content = t;
  }
  if (inst.type === "image") {
    if (typeof out.src === "string") out.src = resolveSrc(inst, out.src);
    delete out.preload;
  }
  if (inst.type === "icon" && out.label === undefined && out.title === undefined && out.role === undefined && out.on === undefined) out.a11yHidden = true;
  if (inst.type === "markdown") {
    const held = new Set<string>();
    if (out.images && typeof out.images === "object") out.images = resolveImages(inst, out.images as Record<string, unknown>, held);
    if (out.emotes && typeof out.emotes === "object") out.emotes = resolveImages(inst, out.emotes as Record<string, unknown>, held, LOADING_EMOTE);
    for (const src of inst.images ?? []) if (!held.has(src)) releaseBlob(inst, src);
    inst.images = held.size ? held : undefined;
  }
  if (out.noLook !== undefined) delete out.noLook;
  else if (elementStyler && !inst.scope) {
    try {
      elementStyler(inst.type, out);
    } catch (err) {
      console.error("[ui] look styler failed; elements keep their own style:", err);
      elementStyler = null;
    }
  }
  shareTexts(inst, out);
  return JSON.stringify(out);
}

/** Event priorities as React DOM assigns them: user actions commit before the handler returns,
 *  pointer motion and scrolling batch per task, and everything the engine reports by itself
 *  (layout, scroll position, page state) waits for the next default render. */
const DISCRETE = new Set(["press", "pagePress", "doublePress", "dismiss", "input", "submit", "key", "keyRaw", "paste", "link", "linkContextMenu", "contextMenu", "dropFiles", "dropText", "focus", "focusWithin", "selection"]);
const CONTINUOUS = new Set(["hover", "scroll", "wheel", "pointer", "dropHover", "drag", "edgeDrag", "magnify"]);

/** The field whose text from the launch's last frame came last: that text's Enter follows it. */
let lastFrameField: number | undefined;
/** Whether the text typed into the launch's last frame can't arrive anymore. A host that took over from another one never had
 *  that frame: there, and after someone used the window, a field's text without an `input` time is an update's or a command's. */
let lastFrameOver = ID_BASE !== 1;
const USES = new Set(["input", "key", "keyRaw", "press", "doublePress", "pagePress", "paste"]);

/** Whether `value` is `text` with something put into it at most. */
const stillIn = (text: string, value: string) => {
  let same = 0;
  while (same < text.length && text[same] === value[same]) same++;
  return value.length >= text.length && value.endsWith(text.slice(same));
};

/** Whether an Enter's text is taken out of the composer instead of the composer being emptied: the first one after a launch,
 *  if it comes soon after the composer is there: the interface may still be behind the keys then. From then on `value`
 *  empties it, as in any field. */
let takesSentOut = ID_BASE === 1;
const TAKES_SENT_OUT_MS = 10_000;
let takesSentOutTimer: ReturnType<typeof setTimeout> | undefined;

/** A text Enter just sent, on its way out of the composer. */
type SentText = { text: string; asked?: boolean };

/** Takes the texts Enter just sent out of the composer and leaves what was typed since: an empty `value` would wipe that.
 *  A text that was changed meanwhile stays, all of it. */
async function takeSentOut(inst: Instance) {
  const at = { n: inst.id };
  for (let next = inst.taking?.[0]; next; next = inst.taking?.[0]) {
    const { text } = next;
    /** Stops here: the composer shows what the field really holds. */
    const leave = (value?: string) => {
      inst.taking = undefined;
      renewFrameSoon(inst);
      if (value === undefined) return;
      inst.engineEchoValue = value;
      batched(() => inst.handlers.input?.(value));
    };
    const now = await request<{ value: string; start: number; end: number }>("input.get", at).catch(() => null);
    if (inst.taking?.[0] !== next) return;
    if (!now?.value.startsWith(text)) return leave(now?.value);
    // The caret stays where the person types: behind the last letter, also one typed until this gets there.
    const caret = (n: number) => (n === now.value.length ? Number.MAX_SAFE_INTEGER : Math.max(0, n - text.length));
    next.asked = true;
    void request("input.select", { ...at, start: 0, end: text.length }).catch(() => {});
    const taken = request<{ value: string } | null>("input.paste", { ...at, text: "" }).catch(() => null);
    void request("input.select", { ...at, start: caret(now.start), end: caret(now.end) }).catch(() => {});
    const left = await taken;
    if (inst.stale === next) inst.stale = undefined;
    // Its report comes before this answer.
    if (inst.taking?.[0] === next) return leave(left?.value);
  }
}

/** Whether `e` is the field's report of `sent` taken out by `takeSentOut`. */
const isTakenOut = (inst: Instance, sent: SentText, e: ElementEvent) =>
  typeof e.input !== "number" && inst.reported?.startsWith(sent.text) === true && e.value === inst.reported.slice(sent.text.length);

/** Whether no last frame is kept for the next launch, because its composer would show another text than this one holds. */
let frameDropped = false;
const FRAME_QUIET_MS = 500;
let frameTimer: ReturnType<typeof setTimeout> | undefined;

/** The composer holds `value` now, or sends it (`leaves`). A last frame with another text would bring back at the next
 *  launch what was deleted or sent, and an Enter there would send it. */
function noteComposer(inst: Instance, value: unknown, leaves = false) {
  if (!frameDropped && (leaves || value !== inst.framed)) {
    frameDropped = true;
    app.dropLastFrame();
  }
  if (frameDropped) renewFrameSoon(inst);
}

function renewFrameSoon(inst: Instance) {
  clearTimeout(frameTimer);
  frameTimer = setTimeout(renewFrame, FRAME_QUIET_MS, inst);
}

/** A last frame is kept again once the engine was sent the text the composer holds. It isn't sent for that: a field takes
 *  the same `value` a second time for a new one, and a letter typed right then would be lost. */
function renewFrame(inst: Instance) {
  if (!frameDropped) return;
  const current = inst.framed === inst.react.value && (inst.engineEchoValue ?? inst.framed) === inst.framed;
  if (instances.has(inst.id) && (!current || inst.taking || inst.behind)) return;
  frameDropped = false;
  app.renewLastFrame();
}

let pressKeys = false;

export const pressedByKeys = () => pressKeys;

type Rect = { x: number; y: number; w: number; h: number };
const layoutById = new Map<string, { rect: Rect; owner: number | null }>();
const layoutKey = (inst: Instance): string | undefined => (typeof inst.react.id === "string" ? (inst.scope ? `${inst.scope}\0${inst.react.id}` : inst.react.id) : undefined);

function noteLayout(inst: Instance, e: ElementEvent) {
  const id = layoutKey(inst);
  if (id === undefined) return;
  const seen = layoutById.get(id);
  const owner = seen && seen.owner !== inst.id && seen.owner !== null && instances.has(seen.owner) ? null : inst.id;
  if (seen) {
    seen.rect.x = Number(e.x);
    seen.rect.y = Number(e.y);
    seen.rect.w = Number(e.w);
    seen.rect.h = Number(e.h);
    seen.owner = owner;
  } else {
    layoutById.set(id, { rect: { x: Number(e.x), y: Number(e.y), w: Number(e.w), h: Number(e.h) }, owner });
  }
}

let swapping = false;
let fresh: Instance[] = [];
const gone = new Set<string>();
export function replayLayouts(on: boolean) {
  swapping = on;
  if (!on) for (const [id, seen] of layoutById) if (seen.owner !== null && !instances.has(seen.owner)) layoutById.delete(id);
}

function replayFresh() {
  const list = fresh;
  const left = [...gone];
  fresh = [];
  gone.clear();
  for (const inst of list) {
    const id = layoutKey(inst);
    const seen = id !== undefined ? layoutById.get(id) : undefined;
    if (id === undefined || !seen || seen.owner === null || seen.owner === inst.id || instances.has(seen.owner) || !instances.has(inst.id) || !inst.handlers.layout) continue;
    if (!swapping && !left.includes(id)) continue;
    layoutById.set(id, { rect: seen.rect, owner: inst.id });
    dispatchElement({ t: "ev", n: inst.id, e: "layout", seq: 0, at: performance.timeOrigin + performance.now(), ...seen.rect });
  }
  if (!swapping) for (const id of left) { const seen = layoutById.get(id); if (seen && seen.owner !== null && !instances.has(seen.owner)) layoutById.delete(id); }
}

const layoutHolder = new Map<string, Instance>();
const releasedIds = new Map<number, string>();
export const liveInstances = () => instances.size;

function heir(e: ElementEvent): Instance | undefined {
  if (e.e !== "layout") return undefined;
  const id = releasedIds.get(e.n);
  const next = id !== undefined ? layoutHolder.get(id) : undefined;
  return next && layoutById.get(id!)?.owner !== next.id ? next : undefined;
}

function callHandler(fn: (...args: unknown[]) => void, e: ElementEvent) {
  switch (e.e) {
    case "press":
    case "dismiss":
    case "ready":
      fn();
      return;
    case "input":
    case "submit":
      fn(e.value);
      return;
    case "hover":
      fn(e.inside);
      return;
    case "focus":
      fn(e.focused, e.visible);
      return;
    case "focusWithin":
      fn(e.within);
      return;
    case "layout":
      fn({ x: e.x, y: e.y, w: e.w, h: e.h });
      return;
    case "size":
      fn({ w: e.w, h: e.h });
      return;
    case "atBottom":
      fn(e.atBottom);
      return;
    case "farFromBottom":
      fn(e.far);
      return;
    case "link":
      fn(e.href);
      return;
    case "dropFiles":
      fn(e.paths);
      return;
    case "dropText":
      fn(e.text);
      return;
    case "dropHover":
      fn(e.over);
      return;
    case "title":
      fn(e.title);
      return;
    case "error":
      fn(e.error);
      return;
    case "doublePress":
      fn({ x: Number(e.x ?? NaN), y: Number(e.y ?? NaN) });
      return;
    case "load":
      fn(e.phase === undefined ? { src: e.src, w: e.w, h: e.h } : { phase: e.phase, url: e.url, kept: e.kept });
      return;
    default:
      fn(...payload(e));
  }
}

/** Engines that number input reports (`rev`) and read `inputSeen`; older ones need every `value` echo to drain their echo queue. */
const ELIDE_INPUT_ECHO = (process.env.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/).includes("input-echo-rev");

let inChunkDepth = 0;
let chunkNeedsSyncFlush = false;
let echoInputOnly = false;

setChunkRunner((fn) => {
  inChunkDepth++;
  try {
    batched(fn);
  } finally {
    inChunkDepth--;
    if (inChunkDepth === 0 && chunkNeedsSyncFlush) {
      chunkNeedsSyncFlush = false;
      reconciler.flushSyncWork();
    }
  }
});

setElementDispatch(dispatchElement);
function dispatchElement(e: ElementEvent) {
  // Enter in the same chunk as the text it sends (the host was busy): its handler reads what was last rendered, so the
  // text is rendered first. Otherwise a field that still looked empty drops the Enter.
  if (e.e === "submit" && inChunkDepth > 0 && chunkNeedsSyncFlush) reconciler.flushSyncWork();
  let inst = instances.get(e.n);
  if (!inst && (inst = heir(e))) e = { ...e, n: inst.id };
  if (e.e === "load" && inst?.fileSrc && e.src === inst.fileSrc.path) e = { ...e, src: inst.fileSrc.url };
  if (inst && e.e === "layout") {
    noteLayout(inst, e);
    if (inst.sizeHandler && !inst.layoutHandler && inst.sized && inst.sized.w === e.w && inst.sized.h === e.h) return;
  }
  // (Keys over that frame do reach the window itself.)
  if (inst && inst.type !== "window" && ((typeof e.input === "number" && USES.has(e.e)) || e.e === "dropText")) lastFrameOver = true;
  // Text and Enter that went into the launch's last frame before this field showed: `replay` in last_frame.rs hands them
  // on as this field's own, without a `rev` or an `input` time, though it never held that text and may hold newer words.
  if (inst?.handlers.earlySubmit && e.e === "input") {
    lastFrameField = typeof e.rev === "number" ? undefined : e.n;
    if (lastFrameField !== undefined) return;
    // The text typed into that frame takes this field's place at the handover, also a saved draft's that frame didn't show.
    const had = inst.react.value;
    if (!lastFrameOver && typeof e.input !== "number") inst.handlers.earlySubmit(typeof had === "string" && !stillIn(had, String(e.value)) ? had : "", false, String(e.value));
    lastFrameOver = true;
  }
  if (inst?.handlers.earlySubmit && e.e === "submit" && lastFrameField === e.n && typeof e.input !== "number") {
    lastFrameField = undefined;
    noteComposer(inst, e.value, true);
    batched(() => inst.handlers.earlySubmit!(e.value, true));
    return;
  }
  if (inst?.stale && e.e === "input" && isTakenOut(inst, inst.stale, e)) {
    inst.stale = undefined;
    return;
  }
  const reported = e.value;
  if (inst?.taking && (e.e === "input" || e.e === "submit" || e.e === "selection")) {
    // Until the field reports the text taken out, what it reports still begins with it.
    if (e.e === "input" && inst.taking[0].asked && isTakenOut(inst, inst.taking[0], e)) inst.taking.shift();
    const out = inst.taking.map((sent) => sent.text).join("");
    if (!out || (typeof e.value === "string" && !e.value.startsWith(out))) inst.taking = undefined;
    else {
      const less = (n: unknown) => (typeof n === "number" ? Math.max(0, n - out.length) : n);
      e = { ...e, start: less(e.start), end: less(e.end), ...(typeof e.value === "string" && { value: e.value.slice(out.length) }) };
      if (e.value) (inst.behind ??= new Set()).add(e.value);
    }
  }
  if (inst?.handlers.earlySubmit && typeof reported === "string") {
    inst.reported = reported;
    if (!inst.taking && inst.react.value === e.value) inst.behind = undefined;
    if (e.e === "submit" && takesSentOut) inst.sent = String(e.value);
    if (e.e === "input" || e.e === "submit") noteComposer(inst, reported, e.e === "submit" && reported !== "");
  }
  if (ELIDE_INPUT_ECHO && inst && inst.type === "input" && e.e === "input" && typeof e.value === "string") {
    inst.engineEchoValue = e.value;
    inst.engineEchoRev = typeof e.rev === "number" ? e.rev : undefined;
  }
  const fn = inst?.handlers[e.e];
  const selFn = e.e === "input" && typeof e.start === "number" && typeof e.end === "number" ? inst?.handlers.selection : undefined;
  if (!fn && !selFn) return;
  const discrete = DISCRETE.has(e.e);
  if (discrete || CONTINUOUS.has(e.e)) noteUiActivity();
  const traceStart = TRACE ? performance.now() : 0;
  const previous = currentPriority;
  pressKeys = e.e === "press" && e.keys === true;
  currentPriority = discrete ? DiscreteEventPriority : CONTINUOUS.has(e.e) ? ContinuousEventPriority : DefaultEventPriority;
  const isEchoEvent = e.e === "input" || e.e === "selection";
  if (discrete) {
    if (inChunkDepth > 0 && chunkNeedsSyncFlush) {
      echoInputOnly = echoInputOnly && isEchoEvent;
    } else {
      echoInputOnly = isEchoEvent;
    }
  }
  try {
    batched(() => {
      if (discrete) {
        commitCtx.ack = e.seq;
        commitCtx.t0 = e.at;
      }
      if (fn) callHandler(fn, e);
      if (selFn) selFn({ start: e.start, end: e.end });
    });
    if (discrete) {
      // The composer empties before letters that came right behind Enter are read.
      if (inChunkDepth > 0 && inst?.sent === undefined) chunkNeedsSyncFlush = true;
      else reconciler.flushSyncWork();
    }
  } finally {
    // A composer that takes a message empties right then (`commitUpdate`); emptied later, it is for another reason.
    if (e.e === "submit" && inst) inst.sent = undefined;
    currentPriority = previous;
    pressKeys = false;
    if (TRACE) traceSpan("event", e.e, traceStart, e.n, inst?.react.id ?? inst?.type);
  }
}

let currentPriority = DefaultEventPriority;

function place(inst: Instance) {
  const kids = inst.unplaced;
  if (!kids) return;
  inst.unplaced = undefined;
  ops.create(inst.id, inst.type);
  if (inst.text !== undefined) {
    // Raw HostText (tag 6) does not receive `detachDeletedInstance` when an ancestor unmounts:
    // send inline so it never pins a shared `wireText` refcount.
    inst.json = `{"content":${JSON.stringify(inst.text)}}`;
    inst.text = undefined;
    ops.props(inst.id, inst.json);
  } else {
    instances.set(inst.id, inst);
    const props = inst.react;
    if (typeof props.id === "string") indexReactId(inst, props.id);
    if (TRACE) traceCreated(props.id);
    noteModal(inst, props);
    inst.json = serialize(inst, props);
    sendProps(inst, inst.json);
    if (takesSentOut && inst.handlers.earlySubmit) takesSentOutTimer ??= setTimeout(() => (takesSentOut = false), TAKES_SENT_OUT_MS);
    if (typeof props.id === "string" && inst.handlers.layout) {
      fresh.push(inst);
      layoutHolder.set(layoutKey(inst)!, inst);
    }
  }
  for (let i = 0; i < kids.length; i++) {
    const kid = kids[i]!;
    place(kid);
    ops.append(inst.id, kid.id);
  }
}

const modals = new Set<number>();
export const modalOpen = () => modals.size > 0;
/** Only a lone, explicitly restorable dialog can cross a host replacement. Never dismiss it. */
export function prepareModalRestore(): boolean {
  if (!modalOpen()) return true;
  if (modals.size !== 1) return false;
  const [id] = modals;
  const inst = instances.get(id!);
  return inst?.scope === "" && inst.react.prepareModalRestore?.() === true;
}
const noteModal = (inst: Instance, props: any) => { if (props.modal) modals.add(inst.id); else modals.delete(inst.id); };

function release(inst: Instance) {
  modals.delete(inst.id);
  indexReactId(inst, undefined);
  const id = layoutKey(inst);
  if (id !== undefined && layoutById.get(id)?.owner === inst.id) gone.add(id);
  if (id !== undefined && inst.handlers.layout) {
    if (layoutHolder.get(id) === inst) layoutHolder.delete(id);
    releasedIds.set(inst.id, id);
    if (releasedIds.size > 256) releasedIds.delete(releasedIds.keys().next().value!);
  }
  instances.delete(inst.id);
  dropSrc(inst);
  releaseTexts(inst);
  swapWireText(inst, undefined);
}

let commitTrace: { start: number; ops: number; bytes: number } | null = null;

const isIgnored = (k: string, v: unknown) =>
  k === "children" || k === "ref" || v === undefined || v === null || (v === false && !KEEPS_FALSE.has(k));

function isEventProp(k: string, v: unknown): v is (...args: any[]) => void {
  if (typeof v !== "function" || k.length <= 2) return false;
  if (k.charCodeAt(0) !== 111 || k.charCodeAt(1) !== 110) return false;
  const c = k.charCodeAt(2);
  return c >= 65 && c <= 90;
}

function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") return a !== a && b !== b;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b)) return false;
    const n = a.length;
    if (n !== b.length) return false;
    for (let i = 0; i < n; i++) if (!sameData(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  if (a.constructor !== Object || b.constructor !== Object) {
    const proto = Object.getPrototypeOf(a);
    if ((proto !== Object.prototype && proto !== null) || Object.getPrototypeOf(b) !== proto) return false;
  }
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  let keys = 0;
  for (const k in x) {
    const xv = x[k];
    const yv = y[k];
    if (xv === undefined ? !(k in y) || yv !== undefined : !sameData(xv, yv)) return false;
    keys++;
  }
  for (const _ in y) keys--;
  return keys === 0;
}

/**
 * Fast path for `commitUpdate`: React hands every host element of a re-rendered component to
 * `commitUpdate` (its props object is new each render), and most render the same data again in
 * fresh object literals (`absolute={{ left: 0, top: 0 }}`, a loop's track) with new closures. When
 * the data is the same, refresh the handler table in place without serializing. An `<image>` that
 * failed or changed `src` (and a markdown whose pictures changed) serializes again.
 */
function samePropsFast(inst: Instance, prev: Record<string, any>, next: Record<string, any>): boolean {
  if (inst.direct || inst.forced) return false;
  if (prev === next) return true;
  if (inst.type === "image" && (inst.failed !== undefined || prev.src !== next.src)) return false;
  if (inst.type === "markdown" && (prev.images !== next.images || prev.emotes !== next.emotes)) return false;
  if (inst.type === "text" && textOf(prev.children) !== textOf(next.children)) return false;
  let prevCount = 0;
  let handlersChanged = false;
  let elidedEchoValue = false;
  for (const k in prev) {
    const pv = prev[k];
    if (isIgnored(k, pv)) continue;
    prevCount++;
    const nv = next[k];
    if (isEventProp(k, pv)) {
      if (!isEventProp(k, nv)) return false;
      if (pv !== nv) handlersChanged = true;
      continue;
    }
    if (k === "value" && inst.type === "input" && typeof nv === "string" && nv === inst.engineEchoValue) {
      if (pv !== nv) elidedEchoValue = true;
      if (inst.engineEchoRev !== undefined) inst.inputSeen = inst.engineEchoRev;
      continue;
    }
    if (pv !== nv && !sameData(pv, nv)) return false;
  }
  let nextCount = 0;
  for (const k in next) {
    if (!isIgnored(k, next[k])) nextCount++;
  }
  if (nextCount !== prevCount) return false;
  if (handlersChanged && inst.handlers === EMPTY_HANDLERS) return false;
  if (elidedEchoValue) inst.engineEchoStale = true;
  inst.react = next;
  if (handlersChanged) {
    const hasSizeWrapper = inst.sizeHandler !== undefined;
    for (const k in next) {
      const nv = next[k];
      if (!isEventProp(k, nv) || nv === prev[k]) continue;
      if (hasSizeWrapper) {
        if (k === "onSize") { inst.sizeHandler = nv; continue; }
        if (k === "onLayout") { inst.layoutHandler = nv; continue; }
      }
      inst.handlers[eventName(k)] = nv;
    }
  }
  return true;
}

const config: any = {
  rendererPackageName: "stella-rune",
  rendererVersion: "1.0.0",
  supportsMutation: true,
  supportsPersistence: false,
  supportsHydration: false,
  isPrimaryRenderer: true,
  supportsMicrotasks: true,
  scheduleMicrotask: queueMicrotask,
  scheduleTimeout: setTimeout,
  cancelTimeout: clearTimeout,
  noTimeout: -1,
  NotPendingTransition: null,
  HostTransitionContext: createContext(null),

  // Render-phase work only builds the element: `place` sends it to the engine when React
  // commits it, since React never says when it drops a render it built elements for.
  createInstance(type: string, props: any, root: Container): Instance {
    const inst = new Instance(nextId++, type);
    if (root?.scope) {
      inst.scope = root.scope;
      if (type === "window") {
        inst.forced = root.window ?? {};
        inst.prefix = root.windowPrefix ?? "";
      }
    }
    inst.react = props;
    inst.unplaced = [];
    return inst;
  },
  createTextInstance(text: string): Instance {
    const inst = new Instance(nextId++, "text");
    inst.text = text;
    inst.unplaced = [];
    return inst;
  },
  shouldSetTextContent: (type: string, props: any) => type === "text" || (textOf(props.children) !== undefined && type !== "row" && type !== "col" && type !== "box" && type !== "window"),
  appendInitialChild: (p: Instance, c: Instance) => { if (p.unplaced) p.unplaced.push(c); else { place(c); ops.append(p.id, c.id); } },
  appendChild: (p: Instance, c: Instance) => { place(c); ops.append(p.id, c.id); },
  appendChildToContainer: (p: Container | Instance, c: Instance) => { place(c); ops.append(p.id, c.id); },
  insertBefore: (p: Instance, c: Instance, b: Instance) => { place(c); ops.insert(p.id, c.id, b.id); },
  insertInContainerBefore: (p: Container | Instance, c: Instance, b: Instance) => { place(c); ops.insert(p.id, c.id, b.id); },
  removeChild: (p: Instance, c: Instance) => { release(c); ops.remove(p.id, c.id); },
  removeChildFromContainer: (p: Container | Instance, c: Instance) => { release(c); ops.remove(p.id, c.id); },
  commitUpdate(inst: Instance, _type: string, old: any, next: any) {
    if (inst.handlers.earlySubmit && next.value !== old.value) noteComposer(inst, next.value);
    if (inst.sent !== undefined && next.value === "" && old.value !== "" && inst.engineEchoValue !== "") {
      takesSentOut = false;
      inst.engineEchoValue = "";
      const busy = inst.taking;
      if (!busy) inst.behind = undefined;
      (inst.taking ??= []).push({ text: inst.sent });
      inst.sent = undefined;
      if (!busy) void takeSentOut(inst);
    } else if ((inst.taking || inst.behind) && next.value !== old.value && next.value !== inst.engineEchoValue && !inst.behind?.has(next.value)) {
      // Something else belongs in the field now, such as another chat's draft: it replaces everything.
      if (inst.taking?.[0].asked) inst.stale = inst.taking[0];
      inst.taking = inst.behind = undefined;
    } else if (inst.behind && !inst.taking && next.value === inst.engineEchoValue) {
      inst.behind = undefined;
    }
    if (samePropsFast(inst, old, next)) {
      if (TRACE) traceUpdate(typeof next.id === "string" ? next.id : inst.type, false);
      return;
    }
    let forceSend = false;
    if (inst.type === "input" && inst.engineEchoValue !== undefined && next.value === inst.engineEchoValue && inst.engineEchoRev !== undefined) {
      inst.inputSeen = inst.engineEchoRev;
    } else if (inst.type === "input" && next.value !== inst.engineEchoValue) {
      forceSend = inst.engineEchoStale === true;
      inst.engineEchoValue = undefined;
      inst.engineEchoRev = undefined;
      inst.engineEchoStale = false;
    }
    indexReactId(inst, typeof next.id === "string" ? next.id : undefined);
    noteModal(inst, next);
    const json = serialize(inst, next);
    const changed = forceSend || json !== inst.json;
    if (TRACE) traceUpdate(typeof next.id === "string" ? next.id : inst.type, changed);
    if (changed) { inst.json = json; sendProps(inst, json); }
    if (frameDropped && inst.handlers.earlySubmit) renewFrameSoon(inst);
  },
  commitTextUpdate(inst: Instance, old: string, text: string) {
    if (old === text) return;
    inst.json = `{"content":${JSON.stringify(text)}}`;
    ops.props(inst.id, inst.json);
  },
  finalizeInitialChildren: (_inst: Instance, _type: string, props: any) => props.autoFocus === true,
  commitMount(inst: Instance) { command({ cmd: "focus", n: inst.id }); },
  resetTextContent() {},
  clearContainer() {},
  hideInstance(inst: Instance) { freshEchoJson(inst); const j = JSON.parse(inst.json); j.hidden = true; if (inst.inputSeen !== undefined) j.inputSeen = inst.inputSeen; ops.props(inst.id, JSON.stringify(j)); },
  unhideInstance(inst: Instance) { freshEchoJson(inst); sendProps(inst, inst.json); },
  hideTextInstance(inst: Instance) { ops.props(inst.id, '{"content":""}'); },
  unhideTextInstance(inst: Instance) { ops.props(inst.id, inst.json); },
  detachDeletedInstance(inst: Instance) {
    release(inst);
  },
  getRootHostContext: () => ({}),
  getChildHostContext: (ctx: object) => ctx,
  getPublicInstance: (i: Instance) => i,
  prepareForCommit: () => {
    if (TRACE) commitTrace = { start: performance.now(), ops: stats.ops, bytes: stats.bytes };
    return null;
  },
  resetAfterCommit: () => {
    stats.renders++;
    noteUiActivity();
    const hasOps = opsPending();
    const skipEchoAck = !hasOps && echoInputOnly && commitCtx.kind === 0 && currentGeneration() > 0;
    echoInputOnly = false;
    if (skipEchoAck) {
      commitCtx.ack = 0;
      commitCtx.t0 = 0;
    }
    const needCommit = hasOps || commitCtx.ack !== 0 || commitCtx.kind !== 0 || currentGeneration() === 0;
    if (needCommit) {
      joinTask();
      flushFrame(true);
    } else {
      commitCtx.t0 = 0;
    }
    if (TRACE && commitTrace) {
      traceSpan("commit", "commit", commitTrace.start, stats.ops - commitTrace.ops, stats.bytes - commitTrace.bytes);
      if (needCommit) traceCommitted(currentGeneration());
      commitTrace = null;
    }
    if (fresh.length && (swapping || gone.size)) queueMicrotask(replayFresh);
    else if (!swapping) { fresh = []; gone.clear(); }
  },
  preparePortalMount() {},
  getCurrentUpdatePriority: () => currentPriority,
  setCurrentUpdatePriority: (p: number) => { currentPriority = p; },
  resolveUpdatePriority: () => currentPriority || DefaultEventPriority,
  resolveEventType: () => null,
  resolveEventTimeStamp: () => -1.1,
  shouldAttemptEagerTransition: () => false,
  trackSchedulerEvent() {},
  maySuspendCommit: () => false,
  maySuspendCommitOnUpdate: () => false,
  maySuspendCommitInSyncRender: () => false,
  preloadInstance: () => true,
  startSuspendingCommit() {},
  suspendOnActiveViewTransition() {},
  suspendInstance() {},
  waitForCommitToBeReady: () => null,
  getSuspendedCommitReason: () => null,
  requestPostPaintCallback() {},
  resetFormInstance() {},
  getInstanceFromNode: () => null,
  beforeActiveInstanceBlur() {}, afterActiveInstanceBlur() {},
  prepareScopeUpdate() {}, getInstanceFromScope: () => null,
  bindToConsole: (methodName: string, args: unknown[]) => (console as any)[methodName].bind(console, ...args),
};

instrumentReact(config);

// @types/react-reconciler (0.32) lags the 0.34 runtime's sync APIs; type what we use.
const reconciler = Reconciler(config) as ReturnType<typeof Reconciler> & {
  updateContainerSync(el: ReactNode, root: unknown, parent: null, cb: null): void;
  flushSyncWork(): void;
};
traceRenders(reconciler);
const container: Container = { id: 0, scope: "" };
let renderFailures: Array<{ error: unknown }> | null = null;
const componentError = (error: unknown, info?: { componentStack?: string | null }) => {
  renderFailures?.push({ error });
  console.error(error, info?.componentStack ?? "");
};
const root = reconciler.createContainer(container, ConcurrentRoot, null, false, null, "", componentError, componentError, console.error, () => {}, null);

export function render(el: ReactNode, ctx?: Partial<typeof commitCtx>) {
  if (ctx) Object.assign(commitCtx, ctx);
  reconciler.updateContainerSync(el, root, null, null);
  reconciler.flushSyncWork();
}

/**
 * Renders and commits like `render`, and returns the first error a component threw on the way (caught by an error
 * boundary or not), or null when the tree rendered and committed cleanly.
 */
export function renderChecked(el: ReactNode, ctx?: Partial<typeof commitCtx>): { error: unknown } | null {
  const outer = renderFailures;
  const failures: Array<{ error: unknown }> = [];
  renderFailures = failures;
  try {
    render(el, ctx);
  } catch (error) {
    failures.push({ error });
  } finally {
    renderFailures = outer;
  }
  outer?.push(...failures);
  return failures[0] ?? null;
}

export const batched = (fn: () => void) => reconciler.batchedUpdates(fn, null);
setBatchRunner(batched);
export const flushPendingUpdates = () => reconciler.flushSyncWork();

export function commitAsSwap(change: () => void) {
  commitCtx.kind = 1;
  try {
    reconciler.batchedUpdates(change, null);
    reconciler.flushSyncWork();
  } finally {
    if (commitCtx.kind === 1) flushFrame(true);
  }
}

export function windowPortal(children: ReactNode, key?: string | null): ReactNode {
  return reconciler.createPortal(children, container, null, key ?? null) as unknown as ReactNode;
}

export function elementPortal(children: ReactNode, host: HostElement, key?: string | null): ReactNode {
  return reconciler.createPortal(children, host, null, key ?? null) as unknown as ReactNode;
}

const prefixed = (prefix: string, id: unknown) => {
  const own = typeof id === "string" ? id : "";
  return own.startsWith(prefix) ? own : `${prefix}${own}`;
};

export type ScopedRoot = {
  render(el: ReactNode): void;
  /** Renders and commits, returning the first error a component threw (caught by a boundary or not), or null. */
  renderChecked(el: ReactNode): { error: unknown } | null;
  windowPortal(children: ReactNode, key?: string | null): ReactNode;
  unmount(): void;
};

export function createScopedRoot(scope: string, window: Record<string, unknown>, windowPrefix: string, onError: (error: unknown) => void): ScopedRoot {
  const own: Container = { id: 0, scope, window, windowPrefix };
  let failures: Array<{ error: unknown }> | null = null;
  const report = (error: unknown) => {
    if (failures) failures.push({ error });
    else onError(error);
  };
  const r = reconciler.createContainer(own, ConcurrentRoot, null, false, null, `${scope}:`, report, report, console.error, () => {}, null);
  return {
    render(el) {
      reconciler.updateContainerSync(el, r, null, null);
      reconciler.flushSyncWork();
    },
    renderChecked(el) {
      const seen: Array<{ error: unknown }> = [];
      failures = seen;
      try {
        reconciler.updateContainerSync(el, r, null, null);
        reconciler.flushSyncWork();
      } catch (error) {
        seen.push({ error });
      } finally {
        failures = null;
      }
      return seen[0] ?? null;
    },
    windowPortal(children, key) {
      return reconciler.createPortal(children, own, null, key ?? null) as unknown as ReactNode;
    },
    unmount() {
      reconciler.updateContainerSync(null, r, null, null);
      reconciler.flushSyncWork();
    },
  };
}

export type HostElement = Pick<Instance, "id" | "set">;

export const nodeId = (ref: unknown): number | undefined => (ref as Instance | null)?.id;

export function dismissTopModal(): boolean {
  let top: Instance | undefined;
  for (const id of modals) {
    const inst = instances.get(id);
    if (!inst) continue;
    const p = inst.react;
    if (inst.scope !== "" || !p.modal || p.hidden || p.inert || !inst.handlers.dismiss) continue;
    if (!top || inst.id > top.id) top = inst;
  }
  const dismiss = top?.handlers.dismiss;
  if (!dismiss) return false;
  const previous = currentPriority;
  currentPriority = DiscreteEventPriority;
  try {
    batched(() => dismiss());
    reconciler.flushSyncWork();
  } finally {
    currentPriority = previous;
  }
  return true;
}
