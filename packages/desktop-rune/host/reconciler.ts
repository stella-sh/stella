// A React host config whose host components are Rune elements (host/ELEMENTS.md). Mutations
// become bridge ops; the engine keeps the retained tree. `on*` function props become handlers:
// the engine wires only the ones an element has and reports them by node id.

import Reconciler from "react-reconciler";
import { ConcurrentRoot, ContinuousEventPriority, DefaultEventPriority, DiscreteEventPriority } from "react-reconciler/constants";
import { createContext, type ReactNode } from "react";
import { blob, command, commitCtx, currentGeneration, ID_BASE, flushFrame, freeBlob, joinTask, ops, opsPending, scheduleDirectCommit, setBatchRunner, setElementDispatch, stats, type ElementEvent } from "./kernel/bridge-io";
import { naturalImageSize } from "./platform/encoded-image-size";
import { TRACE, instrumentReact, traceCommitted, traceCreated, traceRenders, traceSpan, traceUpdate } from "./services/trace";

type Handlers = Record<string, (...args: any[]) => void>;
const EMPTY_HANDLERS: Handlers = Object.freeze({});
/** Props set through a ref, outside React. They stay over React's until set again. */
type Direct = Record<string, unknown>;

class Instance {
  json = "";
  handlers: Handlers = EMPTY_HANDLERS;
  /** Its root's scope (`createScopedRoot`): "" for the app's own tree. */
  scope = "";
  /** Props its root forces onto a `<window>`, and the prefix of its id. */
  forced?: Record<string, unknown>;
  prefix = "";
  /** The `<image src>` whose blob it holds (`srcBlobs`). */
  src?: string;
  /** The source an `<image>` keeps showing (and holding) while `src` loads. */
  shown?: string;
  /** A `src` whose fetch failed: it shows nothing until given another. */
  failed?: string;
  /** The `src` its `onLoad` last heard about. */
  loaded?: string;
  /** The `<markdown images>` and `<markdown emotes>` targets whose blobs it holds (`srcBlobs`). */
  images?: Set<string>;
  /** The shared texts its props refer to (`texts`). */
  texts?: string[];
  /** Top-level shared props JSON held in `texts` (`{"$json": id}` on the wire). */
  wireText?: string;
  /** Whether `json` contains a nested `{"$json":` reference (prevents double wrapping). */
  hasNestedJson = false;
  direct?: Direct;
  /** The size `onSize` last heard. */
  sized?: { w: number; h: number };
  /** Active `onSize` / `onLayout` handlers when `onSize` rides `layout` on an `id`'d element. */
  sizeHandler?: (s: { w: number; h: number }) => void;
  layoutHandler?: (r: Rect) => void;
  /** Cached string `react.id` indexed in `byReactId`. */
  reactId?: string;
  react: Record<string, any> = {};
  /** Built by a render React hasn't committed yet: the engine and `instances` don't know it, so a
   *  render React throws away (an interrupted or restarted concurrent render) leaves nothing
   *  behind. Its children wait here until `place` sends the whole subtree. */
  unplaced?: Instance[];
  /** A text element's content, sent once it's placed. */
  text?: string;
  /** The host element it sits in (set as it's appended or inserted, cleared as it's removed): a
   *  field's scroll chain is a walk up these (`fieldScrollChain`), no engine query. Undefined at a
   *  root's top (a window) and for an element no host element holds. */
  parent?: Instance;
  constructor(readonly id: number, readonly type: string) {}

  /** Changes props without a React render, as code writing the DOM in rAF does: patches made in one task go to the engine as one frame. */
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
    // Always record direct ownership of every patched key even if the effective value matches
    // React's current prop, so subsequent React renders cannot overwrite a directly owned prop.
    if (prevDirect) Object.assign(prevDirect, patch);
    else this.direct = { ...patch };
    if (!effectiveChanged) return;
    const json = serialize(this, this.react);
    if (json === this.json) return;
    this.json = json;
    // Direct `set()` patches (e.g. per-frame scroll thumb / animation coordinates) are ephemeral;
    // write inline without polluting `seenProps` so static UI props stay interned.
    swapWireText(this, undefined);
    ops.props(this.id, json);
    scheduleDirectFlush();
  }
}

function scheduleDirectFlush() {
  scheduleDirectCommit();
}
/**
 * A root's container: every root's windows are children of the engine's root node. A scoped root
 * (the draft preview's) keys its elements' layouts apart and forces `window` props onto its
 * `<window>`s, its `windowPrefix` in front of each window id.
 */
type Container = { id: 0; scope: string; window?: Record<string, unknown>; windowPrefix?: string };

let nextId = ID_BASE;
const instances = new Map<number, Instance>();
/** Mounted instances indexed by string `react.id`, for O(1) `setPressOnDown`. */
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

/** What each event hands its `on*` prop. Events not listed pass the whole payload. */
const ARGS: Record<string, (e: ElementEvent) => unknown[]> = {
  press: () => [], doublePress: (e) => [{ x: Number(e.x ?? NaN), y: Number(e.y ?? NaN) }], dismiss: () => [], ready: () => [],
  hover: (e) => [e.inside], focus: (e) => [e.focused, e.visible], focusWithin: (e) => [e.within],
  input: (e) => [e.value], submit: (e) => [e.value], link: (e) => [e.href], dropFiles: (e) => [e.paths],
  dropHover: (e) => [e.over], atBottom: (e) => [e.atBottom], farFromBottom: (e) => [e.far], title: (e) => [e.title], error: (e) => [e.error],
  layout: (e) => [{ x: e.x, y: e.y, w: e.w, h: e.h }], size: (e) => [{ w: e.w, h: e.h }],
  // An image's source landed (`tellLoaded`), or a `<webview>`'s page load started or finished.
  load: (e) => [e.phase === undefined ? { src: e.src, w: e.w, h: e.h } : { phase: e.phase, url: e.url, kept: e.kept }],
};

function payload(e: ElementEvent): unknown[] {
  const pick = ARGS[e.e];
  if (pick) return pick(e);
  const { t: _t, n: _n, e: _e, seq: _s, at: _a, input: _i, ...rest } = e;
  return [rest];
}

const BYTES_SRC = /^(data:|https?:|blob:[0-9a-f]{8}-)/i;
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
/** `<image src>` and `<markdown images>` bytes the engine holds, one blob per source shared by the elements showing it, so an element remounted
 * with the same source reuses it, and the engine its decoded pixels. Once no element shows one it waits in `idle`, the least recently shown
 * freed first past `IDLE_BYTES` or `IDLE_COUNT`, so going back to an image seen a moment ago (another tab, a flip back) draws on the first frame. */
const srcBlobs = new Map<string, SrcBlob>();
const idle = new Map<string, SrcBlob>();
let idleBytes = 0;
const IDLE_BYTES = 64 << 20;
const IDLE_COUNT = 64;

/** `<image src>` that the engine can't read itself (data:, http(s), object URLs and app-scheme URLs like stella-media:) goes over as a blob.
 * Given a new source that is still loading, the element keeps the one it showed (`inst.shown`) until the new one's bytes land. */
function resolveSrc(inst: Instance, src: string): string {
  if (!BYTES_SRC.test(src) && !APP_SCHEME_SRC.test(src)) {
    dropSrc(inst);
    return src;
  }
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

/** `onLoad({src, w, h})` once the element's source has its bytes: the size they draw at, read from the header (0 when it can't be). */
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

/** Makes `inst` a holder of `src`'s blob, loading it the first time. */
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

/** `inst` lets go of `src`'s blob, which then waits in `idle` until it is shown again or pushed out. */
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

/** Lets go of every blob `inst` holds. */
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

/** Stands in for a `<markdown emotes>` picture still loading, so its shortcode doesn't flash up as text. */
const LOADING_EMOTE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIAAAUAAeImBZsAAAAASUVORK5CYII=";

/** `<markdown images>` and `<markdown emotes>` targets the engine can't read itself load as blobs, as `<image src>`
 * does: one per source, shared with `<image src>` and freed once no element shows it. */
function resolveImages(inst: Instance, images: Record<string, unknown>, held: Set<string>, loading?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [written, target] of Object.entries(images)) {
    if (typeof target !== "string" || (!BYTES_SRC.test(target) && !APP_SCHEME_SRC.test(target))) {
      out[written] = target;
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

/** A string prop at least this long goes to the engine once as a shared text. */
const SHARED_TEXT_MIN = 4096;
/** Object props that go as shared JSON once their JSON is `SHARED_OBJECT_MIN` long: styles and tracks a component memoizes and repeats. */
const SHARED_OBJECTS = new Set(["mdStyle", "loop", "fx", "linkStyles"]);
const SHARED_OBJECT_MIN = 1024;
const objectJson = new WeakMap<object, string>();
/** Unreferenced shared texts the engine keeps for a later mount, in UTF-16 units. */
const UNHELD_TEXT_BUDGET = 8 << 20;

/**
 * Long strings (a `<vector>`'s drawing, a long markdown source) the engine keeps by content: each
 * goes once as a text op, and every props object showing it sends `{"$text": id}` instead, so a
 * remount, or a re-render that changes something else, sends a few bytes. A text no element
 * refers to stays for the next one (the mark's sheets come back with every working indicator)
 * until the unreferenced ones pass `UNHELD_TEXT_BUDGET`, oldest first.
 */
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

/** Serialized props length range eligible for 2nd-use top-level `{"$json": id}` wire deduplication. */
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

/** Sends `json` for a HostComponent `inst`, deduplicating repeated non-vector props payloads on 2nd+ use via `{"$json": id}`. */
function sendProps(inst: Instance, json: string) {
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

/** Replaces `out`'s long strings and large shared objects with references to shared texts, held by `inst` until its next props. */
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

/** Ids of menu triggers (`setPressOnDown`): pressed as the mouse goes down rather than on release. */
const pressOnDownIds = new Map<string, number>();

/**
 * Marks the element `id` as a menu trigger, or unmarks it: its `onPress` runs as the mouse's
 * primary button goes down, as native menus and Radix/Kobalte triggers open, rather than a
 * click's hold later. Counted, so two menus sharing a trigger keep it marked until both let go.
 */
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

/**
 * A look's element styler (`ui/looks`): called with every element of the app's own tree as it is
 * serialized, it may change the plain props in place (corner radii, springs, font families), so a
 * look reaches every surface without each one asking for it. Scoped roots (Views, the draft
 * preview) and elements marked `noLook` are left as written.
 */
export type ElementStyler = (type: string, props: Record<string, unknown>) => void;
let elementStyler: ElementStyler | null = null;

/** Sets (or clears) the element styler and restyles every mounted element with it, in one frame. */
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

/** Props where `false` differs from leaving them out. */
const KEEPS_FALSE = new Set(["visible", "resizable", "spellcheck", "dark", "checked", "expanded", "selected", "growth"]);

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
    // The engine's `size` event fires only when the size changes, so content moving under a scroll
    // sends nothing. An `id`'d element rides its layout events instead: those are replayed to an
    // element remounted under the same id, which the engine never reports again.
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
  if (inst.type === "text") {
    const t = textOf(props.children);
    if (t !== undefined) out.content = t;
  }
  if (inst.type === "image") {
    if (typeof out.src === "string") out.src = resolveSrc(inst, out.src);
    // The engine decodes every `<image>` it gets; its `preload` is a webview's script, so an image's flag stays here.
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
const DISCRETE = new Set(["press", "pagePress", "doublePress", "dismiss", "input", "submit", "key", "keyRaw", "paste", "link", "linkContextMenu", "contextMenu", "dropFiles", "focus", "focusWithin", "selection"]);
const CONTINUOUS = new Set(["hover", "scroll", "wheel", "pointer", "dropHover", "drag", "edgeDrag", "magnify"]);

let pressKeys = false;

/** Whether the press being dispatched came from Return or Space on a focused control (a DOM `click` with `detail` 0), not the pointer. */
export const pressedByKeys = () => pressKeys;

type Rect = { x: number; y: number; w: number; h: number };
/** The rect each `id`'d element last reported (`owner` is its instance; null when two live elements share the id). */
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

/** Rune reports an element's layout when its rect changes under the same key, and an `id` is the
 *  key: an element remounted under the same id in the same place is never told its rect. Each
 *  such element is handed the rect its predecessor last heard: when the predecessor went in the
 *  same commit (a loading placeholder and the list replacing it, sharing one id), and for every
 *  remount while `replayLayouts(true)` holds (a hot swap, whose old tree goes over several). */
let swapping = false;
let fresh: Instance[] = [];
/** The ids whose reporting element was released since the last replay. */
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
  // Outside a swap, a rect no successor took is never handed on.
  if (!swapping) for (const id of left) { const seen = layoutById.get(id); if (seen && seen.owner !== null && !instances.has(seen.owner)) layoutById.delete(id); }
}

/** The live element holding each `id` with a layout handler, and the ids of released ones, so
 *  a layout reaching the host after its element was replaced under the same id (the engine drew
 *  the old element while the host was still committing its successor; Rune won't report the
 *  same key and rect again) goes to the successor, when that hasn't heard one yet. */
const layoutHolder = new Map<string, Instance>();
const releasedIds = new Map<number, string>();
/** Live host elements, for leak checks (the phone's dev JS perf log). */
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

setElementDispatch(dispatchElement);
/** A text field's focus or edit, as the engine reports it for every `<input>`. */
export type FieldWatchEvent = { n: number; id: string | undefined; focused?: boolean; edited?: boolean };
let fieldWatch: ((e: FieldWatchEvent) => void) | null = null;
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
  if (fieldWatch && inst?.type === "input" && (e.e === "focus" || e.e === "input")) {
    const id = typeof inst.react.id === "string" ? inst.react.id : undefined;
    fieldWatch(e.e === "focus" ? { n: inst.id, id, focused: Boolean(e.focused) } : { n: inst.id, id, edited: true });
  }
  if (inst && e.e === "layout") {
    noteLayout(inst, e);
    // An `onSize`-only element rides `layout` for remount replay; skip React batching if size didn't change.
    if (inst.sizeHandler && !inst.layoutHandler && inst.sized && inst.sized.w === e.w && inst.sized.h === e.h) return;
  }
  const fn = inst?.handlers[e.e];
  if (!fn) return;
  const discrete = DISCRETE.has(e.e);
  const traceStart = TRACE ? performance.now() : 0;
  const previous = currentPriority;
  pressKeys = e.e === "press" && e.keys === true;
  currentPriority = discrete ? DiscreteEventPriority : CONTINUOUS.has(e.e) ? ContinuousEventPriority : DefaultEventPriority;
  try {
    batched(() => {
      if (discrete) {
        commitCtx.ack = e.seq;
        commitCtx.t0 = e.at;
      }
      callHandler(fn, e);
    });
    if (discrete) reconciler.flushSyncWork();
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

/** Sends an element React is committing, and the subtree its render built, to the engine. */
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

/** Mounted elements that hold a modal layer (dialogs, menus, popovers, lightboxes). */
const modals = new Set<number>();
/** Whether a modal layer is open in any window: something that asks the user mustn't open over it. */
export const modalOpen = () => modals.size > 0;
const noteModal = (inst: Instance, props: any) => { if (props.modal) modals.add(inst.id); else modals.delete(inst.id); };

function release(inst: Instance) {
  // A field removed while it has the keyboard may never report a blur.
  if (fieldWatch && inst.type === "input") fieldWatch({ n: inst.id, id: typeof inst.react.id === "string" ? inst.react.id : undefined, focused: false });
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

/** Whether two prop values are the same plain data (arrays and plain objects compared by content), so they serialize the same. */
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
    if (pv !== nv && !sameData(pv, nv)) return false;
  }
  let nextCount = 0;
  for (const k in next) {
    if (!isIgnored(k, next[k])) nextCount++;
  }
  if (nextCount !== prevCount) return false;
  if (handlersChanged && inst.handlers === EMPTY_HANDLERS) return false;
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
    indexReactId(inst, typeof next.id === "string" ? next.id : undefined);
    noteModal(inst, next);
    mediaHost(inst.type)?.update(inst.id, next);
    const json = serialize(inst, next);
    if (TRACE) traceUpdate(typeof next.id === "string" ? next.id : inst.type, json !== inst.json);
    if (json !== inst.json) { inst.json = json; sendProps(inst, json); }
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
  hideInstance(inst: Instance) { const j = JSON.parse(inst.json); j.hidden = true; ops.props(inst.id, JSON.stringify(j)); },
  unhideInstance(inst: Instance) { sendProps(inst, inst.json); },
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
    const needCommit = opsPending() || commitCtx.ack !== 0 || commitCtx.kind !== 0 || currentGeneration() === 0;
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
// A concurrent root batches a task's updates into one render, as createRoot does in a browser;
// discrete element events flush before returning, so each one is answered by its own commit.
const root = reconciler.createContainer(container, ConcurrentRoot, null, false, null, "", console.error, console.error, console.error, () => {}, null);

export function render(el: ReactNode, ctx?: Partial<typeof commitCtx>) {
  if (ctx) Object.assign(commitCtx, ctx);
  reconciler.updateContainerSync(el, root, null, null);
  reconciler.flushSyncWork();
}

export const batched = (fn: () => void) => reconciler.batchedUpdates(fn, null);
setBatchRunner(batched);

/**
 * Runs `change` and commits what it re-renders at once, marked as the commit a swap transition
 * waits for: after `swapfx.begin`, the engine transitions exactly what this change did to the
 * window (a look put on or taken off), as it does for a hot swap.
 */
export function commitAsSwap(change: () => void) {
  commitCtx.kind = 1;
  try {
    reconciler.batchedUpdates(change, null);
    reconciler.flushSyncWork();
  } finally {
    // Nothing re-rendered (or it threw): the transition still gets the commit it is waiting for.
    if (commitCtx.kind === 1) flushFrame(true);
  }
}

/** Renders `children` (a `<window>`) as a root child from anywhere in the tree, keeping context. */
export function windowPortal(children: ReactNode, key?: string | null): ReactNode {
  return reconciler.createPortal(children, container, null, key ?? null) as unknown as ReactNode;
}

/**
 * Renders `children` inside the host element `host` (a ref's current) from anywhere in the tree,
 * keeping context: for content that must sit outside an ancestor's transform or clip (the phone's
 * drawers beside its sliding page). `host` renders no React children of its own.
 */
export function elementPortal(children: ReactNode, host: HostElement, key?: string | null): ReactNode {
  return reconciler.createPortal(children, host, null, key ?? null) as unknown as ReactNode;
}

const prefixed = (prefix: string, id: unknown) => {
  const own = typeof id === "string" ? id : "";
  return own.startsWith(prefix) ? own : `${prefix}${own}`;
};

export type ScopedRoot = {
  render(el: ReactNode): void;
  windowPortal(children: ReactNode, key?: string | null): ReactNode;
  unmount(): void;
};

/**
 * A root of its own beside the app's (the draft preview's): its windows get `window` props (an
 * isolated off-screen window), ids starting with `windowPrefix`, and its elements' layouts are
 * kept apart from the app's, which uses the same ids. A render that throws unmounts only this
 * root and reaches `onError`.
 */
export function createScopedRoot(scope: string, window: Record<string, unknown>, windowPrefix: string, onError: (error: unknown) => void): ScopedRoot {
  const own: Container = { id: 0, scope, window, windowPrefix };
  const report = (error: unknown) => onError(error);
  const r = reconciler.createContainer(own, ConcurrentRoot, null, false, null, `${scope}:`, report, report, console.error, () => {}, null);
  return {
    render(el) {
      reconciler.updateContainerSync(el, r, null, null);
      reconciler.flushSyncWork();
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

/** What a ref to a host element gives. */
export type HostElement = Pick<Instance, "id" | "set">;

/** The engine node id of a host element (from a ref). */
export const nodeId = (ref: unknown): number | undefined => (ref as Instance | null)?.id;

/**
 * Closes the innermost open modal (a dialog, sheet, menu or popover) through its `onDismiss`, as
 * Escape does: what a phone's back button closes first. False when none is open.
 */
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
