import Reconciler from "react-reconciler";
import { ConcurrentRoot, ContinuousEventPriority, DefaultEventPriority, DiscreteEventPriority } from "react-reconciler/constants";
import { createContext, type ReactNode } from "react";
import { blob, command, commitCtx, currentGeneration, ID_BASE, flushFrame, freeBlob, joinTask, ops, opsPending, scheduleDirectCommit, setBatchRunner, setChunkRunner, setElementDispatch, stats, type ElementEvent } from "./kernel/bridge-io";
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
  /** Set when `samePropsFast` elided sending `value`, so a subsequent programmatic reset to the old `inst.json` value still sends `OP.PROPS`. */
  engineEchoStale?: boolean;
  /** The engine's `rev` for `engineEchoValue`. */
  engineEchoRev?: number;
  /** The last `rev` React's controlled `value` caught up with, sent as `inputSeen` so the engine stops treating older reports as late echoes. */
  inputSeen?: number;
  /** Built by a render React hasn't committed yet: the engine and `instances` don't know it, so a
   *  render React throws away (an interrupted or restarted concurrent render) leaves nothing
   *  behind. Its children wait here until `place` sends the whole subtree. */
  unplaced?: Instance[];
  text?: string;
  /** The host element it sits in (set as it's appended or inserted, cleared as it's removed): a
   *  field's scroll chain is a walk up these (`fieldScrollChain`), no engine query. Undefined at a
   *  root's top (a window) and for an element no host element holds. */
  parent?: Instance;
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

/** `onError(message)` once the element's source couldn't be fetched: it draws nothing for it. */
function tellFailed(inst: Instance, src: string, message: string) {
  queueMicrotask(() => {
    if (!instances.has(inst.id) || inst.src !== src) return;
    dispatchElement({ t: "ev", n: inst.id, e: "error", seq: 0, at: performance.timeOrigin + performance.now(), error: message });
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
    // These elements show nothing for it; one given it again later (a new source, a remount) tries again.
    const message = err instanceof Error ? err.message : String(err);
    for (const inst of entry.holders) {
      inst.images?.delete(src);
      if (inst.src !== src) continue;
      inst.failed = src;
      if (inst.shown !== undefined) releaseBlob(inst, inst.shown);
      inst.shown = undefined;
      refresh(inst);
      // An `<image onError>` hears that it will draw nothing, so it can say so instead of staying blank.
      if (inst.handlers.error) tellFailed(inst, src, message);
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

const KEEPS_FALSE = new Set(["runeActive", "visible", "activate", "resizable", "spellcheck", "autocorrect", "dark", "checked", "expanded", "selected", "growth"]);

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
    if (k === "children" || k === "ref" || v === undefined || v === null || (v === false && !KEEPS_FALSE.has(k))) continue;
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
  if (UNSEEN_RUN && inst.type === "window") out.clickThrough = true;
  if (inst.type === "text") {
    const t = textOf(props.children);
    if (t !== undefined) out.content = t;
  }
  if (inst.type === "image") {
    if (typeof out.src === "string") out.src = resolveSrc(inst, out.src);
    delete out.preload;
  }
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
/** A text field's focus or edit. A native Rune page reports its fields' focus on the page itself. */
export type FieldWatchEvent = { n: number; id: string | undefined; focused?: boolean; edited?: boolean };
let fieldWatch: ((e: FieldWatchEvent) => void) | null = null;
const ownsFieldFocus = (inst: Instance) => inst.type === "input" || (inst.type === "runepage" && !inst.react.still);
/**
 * Hears every text field's focus and edits, whether or not the element listens for them (on the
 * phone the native fields report both always): the phone keeps the focused field above its keyboard.
 */
export function watchFields(fn: ((e: FieldWatchEvent) => void) | null) {
  fieldWatch = fn;
}

/** A container that is a host element (an `elementPortal`'s), else undefined (a root's container). */
const hostOf = (p: Container | Instance): Instance | undefined => (p instanceof Instance ? p : undefined);

/** An element's Rune key: its `id`, else `n<node>` (the engine's `rune_key`). */
const runeKey = (inst: Instance): string => (typeof inst.react.id === "string" ? inst.react.id : `n${inst.id}`);

/** How many elements around a field can be its box. */
const FIELD_AROUND = 4;

/** A focused field's place in the tree, read off the host's own parent pointers (`fieldScrollChain`). */
export type FieldScrollChain = {
  /** The field's Rune key. */
  key: string;
  /**
   * The elements around the field below its nearest scroller, inner to outer, by Rune key (at most
   * FIELD_AROUND): where its box (border, padding, label) can be.
   */
  around: string[];
  /** The vertical scrollers (`scrollY`) holding it, inner to outer, by Rune key. */
  scrolls: string[];
  /** Whether the field grows with its text (a multiline field without a fixed height). */
  grows: boolean;
};

/**
 * Where text field `n` sits, in O(depth) and without asking the engine: its Rune key and the keys
 * of the vertical scrollers around it. Null when no mounted element is `n`.
 */
export function fieldScrollChain(n: number): FieldScrollChain | null {
  const inst = instances.get(n);
  if (!inst) return null;
  const around: string[] = [];
  const scrolls: string[] = [];
  for (let up = inst.parent; up; up = up.parent) {
    if (up.react.scrollY) scrolls.push(runeKey(up));
    else if (scrolls.length === 0 && around.length < FIELD_AROUND) around.push(runeKey(up));
  }
  const grows = Boolean(inst.react.multiline) && typeof inst.react.h !== "number" && typeof inst.react.maxH !== "number";
  return { key: runeKey(inst), around, scrolls, grows };
}

/**
 * Whether the element with Rune key `key` (its id, or `n<node>` for one without) scrolls
 * vertically (`scrollY`), from its props: undefined when no mounted element has that key.
 */
export function scrollsVertically(key: string): boolean | undefined {
  const node = /^n(\d+)$/.exec(key);
  let inst = node ? instances.get(Number(node[1])) : undefined;
  if (!inst) {
    const hit = byReactId.get(key);
    inst = hit instanceof Set ? hit.values().next().value : hit;
  }
  return inst ? Boolean(inst.react.scrollY) : undefined;
}

function dispatchElement(e: ElementEvent) {
  let inst = instances.get(e.n);
  if (!inst && (inst = heir(e))) e = { ...e, n: inst.id };
  if (fieldWatch && inst && ((e.e === "focus" && ownsFieldFocus(inst)) || (e.e === "input" && inst.type === "input"))) {
    const id = typeof inst.react.id === "string" ? inst.react.id : undefined;
    fieldWatch(e.e === "focus" ? { n: inst.id, id, focused: Boolean(e.focused) } : { n: inst.id, id, edited: true });
  }
  if (e.e === "load" && inst?.fileSrc && e.src === inst.fileSrc.path) e = { ...e, src: inst.fileSrc.url };
  if (inst && e.e === "layout") {
  noteLayout(inst, e);
  if (inst.sizeHandler && !inst.layoutHandler && inst.sized && inst.sized.w === e.w && inst.sized.h === e.h) return;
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
      if (inChunkDepth > 0) chunkNeedsSyncFlush = true;
      else reconciler.flushSyncWork();
    }
  } finally {
    currentPriority = previous;
    pressKeys = false;
    if (TRACE) traceSpan("event", e.e, traceStart, e.n, inst?.react.id ?? inst?.type);
  }
}

let currentPriority = DefaultEventPriority;

/**
 * A host that plays `<audio>` elements itself, told about them as React commits them (the phone:
 * mobile-rune/js/audio-host.ts, whose player must keep going while the engine draws nothing). The
 * engine still gets the element.
 */
export type AudioHost = { mount(n: number, props: any): void; update(n: number, props: any): void; unmount(n: number): void };
let audioHost: AudioHost | null = null;
export function setAudioHost(host: AudioHost | null) {
  audioHost = host;
}
/**
 * A host that plays `<video>` elements itself (Android: mobile-rune/js/audio-host.ts, whose player
 * decodes into the element the engine draws). Same calls as `AudioHost`; the engine still gets the element.
 */
let videoHost: AudioHost | null = null;
export function setVideoHost(host: AudioHost | null) {
  videoHost = host;
}
const mediaHost = (type: string): AudioHost | null => (type === "audio" ? audioHost : type === "video" ? videoHost : null);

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
    mediaHost(inst.type)?.mount(inst.id, props);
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
const noteModal = (inst: Instance, props: any) => { if (props.modal) modals.add(inst.id); else modals.delete(inst.id); };

function release(inst: Instance) {
  // A field removed while it has the keyboard may never report a blur.
  if (fieldWatch && ownsFieldFocus(inst)) fieldWatch({ n: inst.id, id: typeof inst.react.id === "string" ? inst.react.id : undefined, focused: false });
  mediaHost(inst.type)?.unmount(inst.id);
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
  appendInitialChild: (p: Instance, c: Instance) => { c.parent = p; if (p.unplaced) p.unplaced.push(c); else { place(c); ops.append(p.id, c.id); } },
  appendChild: (p: Instance, c: Instance) => { c.parent = p; place(c); ops.append(p.id, c.id); },
  appendChildToContainer: (p: Container | Instance, c: Instance) => { c.parent = hostOf(p); place(c); ops.append(p.id, c.id); },
  insertBefore: (p: Instance, c: Instance, b: Instance) => { c.parent = p; place(c); ops.insert(p.id, c.id, b.id); },
  insertInContainerBefore: (p: Container | Instance, c: Instance, b: Instance) => { c.parent = hostOf(p); place(c); ops.insert(p.id, c.id, b.id); },
  removeChild: (p: Instance, c: Instance) => { if (c.parent === p) c.parent = undefined; release(c); ops.remove(p.id, c.id); },
  removeChildFromContainer: (p: Container | Instance, c: Instance) => { if (c.parent === hostOf(p)) c.parent = undefined; release(c); ops.remove(p.id, c.id); },
  commitUpdate(inst: Instance, _type: string, old: any, next: any) {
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
    mediaHost(inst.type)?.update(inst.id, next);
    const json = serialize(inst, next);
    const changed = forceSend || json !== inst.json;
    if (TRACE) traceUpdate(typeof next.id === "string" ? next.id : inst.type, changed);
    if (changed) { inst.json = json; sendProps(inst, json); }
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
