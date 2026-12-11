// Process-lifetime bridge I/O to the Rune engine (Kernel anchor).
// Owns the binary frame buffer, fd4/fd5 streams, request/reply correlation, blobs, and engine event
// dispatch so reloadable host/main generations can swap in place without breaking the engine pipe.

import { writeSync } from "node:fs";
import type { P2pNodeEvent } from "@stella/contracts/p2p";
import { drawnMenus, drawsMenus } from "../services/drawn-menus";

export const now = () => performance.timeOrigin + performance.now();

const OP = { CREATE: 1, PROPS: 2, APPEND: 4, INSERT: 5, REMOVE: 6, COMMIT: 9, CMD: 10, BLOB: 11, FREE_BLOB: 12, TEXT: 13, FREE_TEXT: 14 } as const;

const HAS_BUFFER = typeof Buffer === "function";
const enc = HAS_BUFFER ? null : new TextEncoder();
const allocBytes = (size: number): Uint8Array => (HAS_BUFFER ? Buffer.allocUnsafe(size) : new Uint8Array(size));

let buf: Uint8Array = allocBytes(1 << 16);
let view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
let len = 4;
/** Offset up to which bytes in `buf` have already been accounted in `stats.bytes`. */
let accountedLen = 4;
/** Whether any tree/props/text op has been queued since the last `OP.COMMIT`. */
let uncommittedOps = false;

function ensure(n: number) {
  if (len + n <= buf.length) return;
  let size = buf.length * 2;
  while (size < len + n) size *= 2;
  const next = allocBytes(size);
  next.set(buf.subarray(0, len));
  buf = next;
  view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
}
const u8 = (v: number) => { ensure(1); buf[len++] = v; };
const u32 = (v: number) => {
  ensure(4);
  buf[len] = v & 0xff;
  buf[len + 1] = (v >>> 8) & 0xff;
  buf[len + 2] = (v >>> 16) & 0xff;
  buf[len + 3] = (v >>> 24) & 0xff;
  len += 4;
};
const writeU32At = (target: Uint8Array, off: number, v: number) => {
  target[off] = v & 0xff;
  target[off + 1] = (v >>> 8) & 0xff;
  target[off + 2] = (v >>> 16) & 0xff;
  target[off + 3] = (v >>> 24) & 0xff;
};
const f64 = (v: number) => { ensure(8); view.setFloat64(len, v, true); len += 8; };
function bytes(b: Uint8Array) { ensure(b.length); buf.set(b, len); len += b.length; }
/** Writes a u32 length-prefixed UTF-8 string directly into `buf` without allocating a subarray on Bun/Node. */
function utf8U32(s: string) {
  const maxBytes = s.length * 3;
  ensure(4 + maxBytes);
  const written = HAS_BUFFER
    ? (buf as Buffer).write(s, len + 4, maxBytes, "utf8")
    : enc!.encodeInto(s, buf.subarray(len + 4)).written;
  writeU32At(buf, len, written);
  len += 4 + written;
}
/** Pre-encoded `[len, ...utf8]` byte arrays for element type names (small fixed vocabulary). */
const typeBytes = new Map<string, Uint8Array>();
function utf8U8(s: string) {
  let encoded = typeBytes.get(s);
  if (!encoded) {
    const raw = HAS_BUFFER ? Buffer.from(s, "utf8") : enc!.encode(s);
    encoded = new Uint8Array(1 + raw.length);
    encoded[0] = raw.length;
    encoded.set(raw, 1);
    if (typeBytes.size < 128) typeBytes.set(s, encoded);
  }
  ensure(encoded.length);
  buf.set(encoded, len);
  len += encoded.length;
}

/** Bridge counters (`/stats`): frames and ops sent, engine frames sealed (`commits`: React commits and
 *  direct `set` flushes), React commits alone (`renders`), and events read from the engine (`events`). */
export const stats = { frames: 0, bytes: 0, ops: 0, commits: 0, renders: 0, events: 0 };

export const ops = {
  create(id: number, type: string) { uncommittedOps = true; u8(OP.CREATE); u32(id); utf8U8(type); stats.ops++; },
  props(id: number, json: string) { uncommittedOps = true; u8(OP.PROPS); u32(id); utf8U32(json); stats.ops++; },
  append(parent: number, child: number) { uncommittedOps = true; u8(OP.APPEND); u32(parent); u32(child); stats.ops++; },
  insert(parent: number, child: number, before: number) { uncommittedOps = true; u8(OP.INSERT); u32(parent); u32(child); u32(before); stats.ops++; },
  remove(parent: number, child: number) { uncommittedOps = true; u8(OP.REMOVE); u32(parent); u32(child); stats.ops++; },
  cmd(v: unknown) { u8(OP.CMD); utf8U32(JSON.stringify(v)); stats.ops++; },
  blob(id: number, data: Uint8Array) { u8(OP.BLOB); u32(id); u32(data.length); bytes(data); stats.ops++; },
  freeBlob(id: number) { u8(OP.FREE_BLOB); u32(id); stats.ops++; },
  text(id: number, s: string) { uncommittedOps = true; u8(OP.TEXT); u32(id); utf8U32(s); stats.ops++; },
  freeText(id: number) { uncommittedOps = true; u8(OP.FREE_TEXT); u32(id); stats.ops++; },
};

/** What the next commit answers: which engine event (ack), when the work started (t0), and kind (1 = hot swap). */
export const commitCtx = { ack: 0, t0: 0, kind: 0 };
let generation = 0;
/** The generation of the last sealed commit. */
export const currentGeneration = () => generation;

let outFd = -1;
function fdOut(): number {
  if (outFd < 0) outFd = Number(process.env.STELLA_RUNE_BRIDGE_OUT_FD ?? 1);
  return outFd;
}

function writeAll(frame: Uint8Array) {
  const fd = fdOut();
  let off = 0;
  while (off < frame.length) off += writeSync(fd, frame, off, frame.length - off);
}

/** Length prefix plus a COMMIT op (u8 op, u32 generation, u32 ack, f64 t0, u8 kind). */
const EMPTY_COMMIT_FRAME = 4 + 18;
let held: Uint8Array[] | null = null;
let heldAt = 0;
let taskScheduled = false;
let pendingDirectCommit = false;

function resetBuf() {
  len = 4;
  accountedLen = 4;
  if (buf.length > (1 << 20)) {
    buf = allocBytes(1 << 16);
    view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
}

function flushBufNow() {
  if (len === 4) return;
  writeU32At(buf, 0, len - 4);
  if (accountedLen === 4) {
    stats.bytes += len;
  } else if (len > accountedLen) {
    stats.bytes += len - accountedLen;
  }
  const frame = buf.subarray(0, len);
  if (held) {
    // Buffer#slice() returns a view aliasing `buf`; Uint8Array.from() makes an owning copy so
    // subsequent writes into `buf` never overwrite held frames before `releaseFrames()`.
    held.push(Uint8Array.from(frame));
    if (len > EMPTY_COMMIT_FRAME) heldAt = now();
  } else {
    writeAll(frame);
    stats.frames++;
  }
  resetBuf();
}

/** Frames as one: their ops back to back under one length prefix. */
function joinFrames(q: Uint8Array[]): Uint8Array {
  let body = 0;
  for (let i = 0; i < q.length; i++) body += q[i]!.length - 4;
  const all = allocBytes(body + 4);
  writeU32At(all, 0, body);
  let at = 4;
  for (let i = 0; i < q.length; i++) {
    const f = q[i]!;
    all.set(f.subarray(4), at);
    at += f.length - 4;
  }
  return all;
}

/**
 * Collects every op and commit written until this task's microtasks run and sends them as one
 * zero-copy frame directly from `buf`, which the engine applies in a single poll.
 */
export function joinTask() {
  if (taskScheduled) return;
  taskScheduled = true;
  queueMicrotask(() => {
    taskScheduled = false;
    if (pendingDirectCommit) {
      pendingDirectCommit = false;
      if (uncommittedOps) flushFrame(true);
    }
    if (len > 4) flushBufNow();
  });
}

/** Schedules a commit flush at the end of the current task's microtask queue, coalesced into the same frame. */
export function scheduleDirectCommit() {
  pendingDirectCommit = true;
  joinTask();
}

/** Keeps every frame back (in order) until `releaseFrames`, so the engine goes on showing what it has. */
export function holdFrames() {
  if (!held) {
    if (pendingDirectCommit) {
      pendingDirectCommit = false;
      if (uncommittedOps) flushFrame(true);
    }
    if (len > 4) flushBufNow();
  }
  held ??= [];
  heldAt = now();
}
/** When the last frame carrying ops was held. */
export const lastHeldAt = () => heldAt;
/** Sends the held frames' ops as one frame, which the engine applies in a single poll. */
export function releaseFrames() {
  if (held && len > 4) flushBufNow();
  const q = held;
  held = null;
  if (!q?.length) return;
  writeAll(q.length === 1 ? q[0]! : joinFrames(q));
  stats.frames++;
}

/** Whether uncommitted tree/props ops are waiting for a commit. */
export const opsPending = () => uncommittedOps;

/** Seals the pending ops as one frame (or appends them into the active task's single zero-copy frame). */
export function flushFrame(commit = true) {
  const swapCommit = commit && commitCtx.kind === 1;
  if (commit) {
    uncommittedOps = false;
    stats.commits++;
    u8(OP.COMMIT); u32(++generation); u32(commitCtx.ack); f64(commitCtx.t0 || now()); u8(commitCtx.kind);
    commitCtx.ack = 0; commitCtx.t0 = 0; commitCtx.kind = 0;
  }
  if (len === accountedLen) return;
  if (taskScheduled && !held && !swapCommit && len < (1 << 18)) {
    // Account bytes synchronously for `/trace` and `/stats`; microtask seals & writes `buf` once with zero copies.
    stats.bytes += accountedLen === 4 ? len : len - accountedLen;
    accountedLen = len;
    return;
  }
  flushBufNow();
}

const IMMEDIATE_CMDS = new Set(["quit", "swapfx.begin", "swapfx.warm", "swapfx.cancel", "recStart", "recStop", "view.restore"]);

/** Sends an imperative command, coalescing with other commands/commits in the same task unless immediate. */
export function command(v: Record<string, unknown>) {
  const immediate = typeof v.cmd === "string" && IMMEDIATE_CMDS.has(v.cmd);
  if (immediate && !held && pendingDirectCommit) {
    pendingDirectCommit = false;
    if (uncommittedOps) flushFrame(true);
  }
  ops.cmd(v);
  if (held || immediate) {
    // Physical frame barrier (or isolated held copy while held) even if `taskScheduled` is true,
    // so controls like `swapfx.begin` never coalesce into a subsequent `commitAsSwap` batch.
    flushBufNow();
    return;
  }
  joinTask();
  flushFrame(false);
}

export const ID_BASE = (globalThis as { __runeIdBase?: number }).__runeIdBase ?? 1;

let nextRid = ID_BASE;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

/** Sends a command and resolves with the engine's reply. */
export function request<T = void>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const rid = nextRid++;
  return new Promise<T>((resolve, reject) => {
    pending.set(rid, { resolve, reject });
    command({ ...args, cmd, rid });
  });
}

let nextBlob = ID_BASE;
/** Hands bytes (an image, a PNG, a response body) to the engine; refer to them as `blob:<id>`. */
export function blob(data: Uint8Array): number {
  const id = nextBlob++;
  ops.blob(id, data);
  if (held || len >= (1 << 18)) {
    flushFrame(false);
  } else {
    joinTask();
    flushFrame(false);
  }
  return id;
}
export function freeBlob(id: number) {
  ops.freeBlob(id);
  if (held) {
    flushFrame(false);
  } else {
    joinTask();
    flushFrame(false);
  }
}

// ---------------------------------------------------------------- events

export type Mods = { mod: boolean; shift: boolean; alt: boolean; ctrl: boolean; meta: boolean };
export type Rect = { x: number; y: number; width: number; height: number };
export type Display = { id: number; label?: string; primary: boolean; scaleFactor: number; bounds: Rect; workArea: Rect };

/** An element event, delivered to the element's `on*` prop by the reconciler. */
export type ElementEvent = { t: "ev"; n: number; e: string; seq: number; at: number; input?: number; [k: string]: unknown };

export type WindowEventKind =
  | "close-requested" | "closed" | "focus" | "blur" | "resize" | "maximize" | "unmaximize"
  | "enter-full-screen" | "leave-full-screen";

export type Appearance = { dark: boolean; accentColor?: string; reducedMotion?: boolean; reduceTransparency: boolean; increaseContrast: boolean; forcedColors: boolean };

export type MenuSheet = { title?: string; message?: string; destructive?: string; cancel?: string; alert?: boolean };

export type MenuItem = {
  id?: string; label?: string; type?: "normal" | "separator" | "checkbox" | "radio" | "submenu";
  enabled?: boolean; checked?: boolean; visible?: boolean; accelerator?: string; role?: string; submenu?: MenuItem[];
  selected?: boolean; icon?: string; destructive?: boolean;
};

export type EngineEvent =
  | ElementEvent
  | { t: "reply"; rid: number; ok: boolean; value?: unknown; error?: string }
  | { t: "window"; id: string | null; n: number; kind: WindowEventKind; w?: number; h?: number }
  | { t: "menu"; id: string }
  | { t: "webviewPressed"; window: string | null }
  | { t: "webviewMenu"; token: number; window: string | null; x: number; y: number; minWidth?: number; items: MenuItem[] }
  /** Linux: a text field's own menu (Cut, Copy, Paste, Select all, spelling), Rune-built, to draw at a window point; answer with `menu.fieldPicked`. */
  | { t: "fieldMenu"; window: string | null; n: number; token: number; x: number; y: number; items: MenuItem[] }
  | { t: "tray"; id: string; kind: "click" | "menu"; item?: string }
  | { t: "shortcut"; accelerator: string; accel: string }
  | { t: "notification"; id: string | null; action: string; reply?: string | null }
  | ({ t: "appearance" } & Appearance)
  | { t: "power"; kind: "suspend" | "resume" | "lock-screen" | "unlock-screen"; user?: boolean }
  | { t: "open-url"; url: string }
  | { t: "reopen"; visible: boolean }
  | { t: "app.visible"; visible: boolean }
  | { t: "stage"; kind: "swipe"; side: "start" | "end" }
  | { t: "stage"; kind: "release"; open: boolean }
  | { t: "stage"; kind: "rest"; v: number }
  | { t: "rec"; result: unknown }
  | { t: "swapfx"; stage: "run" | "none" }
  | { t: "selection"; window: string | null; n: number; text: string; rect: SelectionRect }
  | { t: "selection"; window: string | null; n: number; cleared: true }
  | { t: "capture"; id: string; kind: "frame"; at: number; path: string }
  | ({ t: "inputhook"; type: InputHookType } & InputHookEvent)
  | { t: "audio"; id: string; kind: "ended" | "error"; message?: string }
  | { t: "mic"; gen: number; kind: "live" | "signal" | "audio" | "ended" | "failed"; ms?: number; pcm?: string; message?: string }
  | { t: "wake"; gen: number; kind: "listening" | "wake" | "failed" | "ended"; score?: number; device?: string; isa?: string; message?: string }
  | { t: "views"; id: string; gen: number; kind: "posts" | "warning" | "exit"; posts?: unknown[]; message?: string; exit?: "finished" | "failed" | "stopped" }
  | { t: "views"; id: ""; kind: "frame"; at: number; started?: number; presentsAt?: number; hz?: number }
  | ({ t: "p2p" } & P2pNodeEvent);

export type SelectionRect = { x: number; y: number; w: number; h: number };

export type InputHookType = "mousemove" | "mousedown" | "mouseup" | "wheel" | "keydown" | "keyup";
export type InputHookEvent = {
  x: number;
  y: number;
  time: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  button?: number;
  clicks?: number;
  keycode?: number;
  rawcode?: number;
  rotation?: number;
  direction?: number;
  amount?: number;
};

type EventOf<T extends EngineEvent["t"]> = Extract<EngineEvent, { t: T }>;
const listeners = new Map<string, Set<(e: any) => void>>();

/** Subscribes to engine events of one type; returns an unsubscribe function. */
export function onEngineEvent<T extends EngineEvent["t"]>(t: T, fn: (e: EventOf<T>) => void): () => void {
  let set = listeners.get(t);
  if (!set) listeners.set(t, (set = new Set()));
  set.add(fn);
  return () => { set!.delete(fn); };
}

/** Diagnostic snapshot of active engine-event listeners per event kind. */
export function bridgeListenerCounts(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, set] of listeners) if (set.size > 0) out[k] = set.size;
  return out;
}

let elementDispatch: (e: ElementEvent) => void = () => {};
/** The reconciler routes element events to `on*` props. */
export function setElementDispatch(fn: (e: ElementEvent) => void) { elementDispatch = fn; }

let batchRunner: (fn: () => void) => void = (fn) => fn();
/** Registers React's `batchedUpdates` so contiguous non-discrete engine events share one batch. */
export function setBatchRunner(fn: (fn: () => void) => void) { batchRunner = fn; }

/** Pure geometry events (`window:resize`, `layout`, `size`) that often arrive in 2-3 rapid pipe
 *  writes (<1 ms apart) for a single display frame and are safely replaceable within an
 *  uninterrupted geometry run. Any other event (input, drag, scroll, hover, reply, lifecycle)
 *  flushes pending geometry synchronously first so causal ordering is never crossed. */
const isGeometryEvent = (e: EngineEvent): boolean =>
  (e.t === "window" && e.kind === "resize") || (e.t === "ev" && (e.e === "layout" || e.e === "size"));

function geometryCoalesceKey(e: EngineEvent): string {
  if (e.t === "ev") return e.e === "layout" ? `l:${e.n}` : `s:${e.n}`;
  if (e.t === "window") return `w:${e.n}`;
  return "";
}

export function dispatchEngineEvent(e: EngineEvent) {
  if (e.t === "reply") {
    const p = pending.get(e.rid);
    if (!p) return;
    pending.delete(e.rid);
    if (e.ok) p.resolve(e.value); else p.reject(new Error(e.error ?? "engine command failed"));
    return;
  }
  if (e.t === "ev") elementDispatch(e);
  const set = listeners.get(e.t);
  if (!set || set.size === 0) return;
  if (set.size === 1) {
    const fn = set.values().next().value!;
    try { fn(e); } catch (err) { console.error("[bridge] listener failed", err); }
    return;
  }
  for (const fn of [...set]) { try { fn(e); } catch (err) { console.error("[bridge] listener failed", err); } }
}

/** `menu.popup` drawn in the window: the pick also comes as a `menu` event, as from the engine's native menu. */
export async function drawnPopup(items: MenuItem[], at: { window?: string; x?: number; y?: number; anchor?: string }): Promise<string | null> {
  const where = at.anchor ? { anchor: at.anchor } : { x: at.x ?? 0, y: at.y ?? 0 };
  const picked = await drawnMenus.open({ window: at.window ?? null, items, at: where });
  if (picked) dispatchEngineEvent({ t: "menu", id: picked });
  return picked;
}

// Kernel-lifetime drawn-menu handlers: installed once per process so hot-reloading host/bridge.ts never duplicates them.
onEngineEvent("window", (e) => {
  if (drawsMenus && e.kind === "blur") drawnMenus.dismiss(e.id);
});
onEngineEvent("webviewPressed", (e) => drawnMenus.dismiss(e.window));
onEngineEvent("webviewMenu", (e) => {
  void drawnMenus.open({ window: e.window, items: e.items, at: { x: e.x, y: e.y }, minWidth: e.minWidth, page: true }).then((id) => request("webview.menuPicked", { token: e.token, id }).catch(() => {}));
});
onEngineEvent("fieldMenu", (e) => {
  void drawnMenus.open({ window: e.window, items: e.items, at: { x: e.x, y: e.y }, returnFocus: true }).then((id) => request("menu.fieldPicked", { window: e.n, token: e.token, id }).catch(() => {}));
});

let listening = false;
/** Reads engine events until the engine closes the pipe, then exits. */
export async function listen(extra?: (e: EngineEvent) => void) {
  if (listening) return;
  listening = true;
  const inFd = Number(process.env.STELLA_RUNE_BRIDGE_IN_FD ?? 0);
  const stream = inFd === 0 ? Bun.stdin.stream() : Bun.file(inFd).stream();
  const dec = new TextDecoder();
  const parseChunk = (Bun as { JSONL?: { parseChunk?: (input: Uint8Array) => { values: EngineEvent[]; read: number; error: Error | null } } }).JSONL?.parseChunk;
  const emit = (e: EngineEvent) => {
    stats.events++;
    dispatchEngineEvent(e);
    extra?.(e);
  };
  /** Short (2 ms) coalescing window strictly for uninterrupted `window:resize`/`layout`/`size`
   *  geometry runs. Any other event flushes pending geometry synchronously first so pointer, drag,
   *  scroll, discrete input, reply, and lifecycle ordering are never crossed. */
  const GEOMETRY_COALESCE_MS = 2;
  let geoQueue: EngineEvent[] = [];
  let geoTimer: ReturnType<typeof setTimeout> | null = null;

  const flushGeoQueue = () => {
    if (geoTimer) {
      clearTimeout(geoTimer);
      geoTimer = null;
    }
    if (geoQueue.length === 0) return;
    const queued = geoQueue;
    geoQueue = [];
    const n = queued.length;
    if (n === 1) {
      emit(queued[0]!);
      return;
    }
    const lastIndex = new Map<string, number>();
    for (let j = 0; j < n; j++) lastIndex.set(geometryCoalesceKey(queued[j]!), j);
    joinTask();
    batchRunner(() => {
      for (let j = 0; j < n; j++) {
        const ev = queued[j]!;
        if (lastIndex.get(geometryCoalesceKey(ev)) !== j) {
          stats.events++;
          continue;
        }
        emit(ev);
      }
    });
  };

  /** Single ordered dispatcher used by fast JSONL parsing, error recovery, and fallback decoding. */
  const emitOrdered = (ev: EngineEvent) => {
    if (isGeometryEvent(ev)) {
      geoQueue.push(ev);
      if (geoTimer === null) geoTimer = setTimeout(flushGeoQueue, GEOMETRY_COALESCE_MS);
      return;
    }
    if (geoQueue.length > 0) flushGeoQueue();
    emit(ev);
  };

  if (typeof parseChunk === "function") {
    let pending: Uint8Array[] = [];
    let pendingLength = 0;
    for await (const chunk of stream) {
      const nl = chunk.lastIndexOf(10);
      if (nl < 0) {
        pending.push(chunk.slice());
        pendingLength += chunk.length;
        continue;
      }
      let data = chunk.subarray(0, nl + 1);
      if (pendingLength > 0) {
        const joined = new Uint8Array(pendingLength + data.length);
        let at = 0;
        for (const part of pending) {
          joined.set(part, at);
          at += part.length;
        }
        joined.set(data, at);
        data = joined;
      }
      pending = nl + 1 < chunk.length ? [chunk.slice(nl + 1)] : [];
      pendingLength = pending[0]?.length ?? 0;
      const res = parseChunk(data);
      for (let i = 0; i < res.values.length; i++) emitOrdered(res.values[i]!);
      if (!res.error) continue;
      for (const line of dec.decode(data.subarray(res.read)).split("\n")) {
        if (!line) continue;
        let e: EngineEvent;
        try { e = JSON.parse(line); } catch (err) { console.error("[bridge] bad event", line, err); continue; }
        emitOrdered(e);
      }
    }
    flushGeoQueue();
    process.exit(0);
  }
  let rest = "";
  for await (const chunk of stream) {
    rest += dec.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = rest.indexOf("\n")) >= 0) {
      const line = rest.slice(0, nl);
      rest = rest.slice(nl + 1);
      if (!line) continue;
      let e: EngineEvent;
      try { e = JSON.parse(line); } catch (err) { console.error("[bridge] bad event", line, err); continue; }
      emitOrdered(e);
    }
  }
  flushGeoQueue();
  process.exit(0);
}
