import { writeSync } from "node:fs";
import type { P2pNodeEvent } from "@stella/contracts/p2p";
import { drawnMenus, drawsMenus } from "../services/drawn-menus";

export const now = () => performance.timeOrigin + performance.now();

const OP = { CREATE: 1, PROPS: 2, APPEND: 4, INSERT: 5, REMOVE: 6, COMMIT: 9, CMD: 10, BLOB: 11, FREE_BLOB: 12, TEXT: 13, FREE_TEXT: 14 } as const;

const HAS_BUFFER = typeof Buffer === "function";
const enc = HAS_BUFFER ? null : new TextEncoder();
const allocBytes = (size: number): Uint8Array => (HAS_BUFFER ? Buffer.allocUnsafe(size) : new Uint8Array(size));

const BASE_BUF = 1 << 16;
let buf: Uint8Array = allocBytes(BASE_BUF);
let view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
let len = 4;
let accountedLen = 4;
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
function utf8U32(s: string) {
  const maxBytes = s.length * 3;
  ensure(4 + maxBytes);
  const written = HAS_BUFFER
    ? (buf as Buffer).write(s, len + 4, maxBytes, "utf8")
    : enc!.encodeInto(s, buf.subarray(len + 4)).written;
  writeU32At(buf, len, written);
  len += 4 + written;
}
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

export const commitCtx = { ack: 0, t0: 0, kind: 0 };
let generation = 0;
export const currentGeneration = () => generation;

let outFd = -1;
function fdOut(): number {
  if (outFd < 0) outFd = Number(process.env.STELLA_RUNE_BRIDGE_OUT_FD ?? 1);
  return outFd;
}

/** The engine's in-process link when the host runs inside the engine's VM (INTERFACES.md "T2a hermes-core"). */
const inProcessEngine = (globalThis as { __stellaNative?: { rune?: { send(frame: Uint8Array): void; listen(fn: (chunk: Uint8Array | ArrayBuffer) => void): void } } }).__stellaNative?.rune ?? null;

function writeAll(frame: Uint8Array) {
  if (inProcessEngine) {
    inProcessEngine.send(frame);
    return;
  }
  const fd = fdOut();
  let off = 0;
  while (off < frame.length) off += writeSync(fd, frame, off, frame.length - off);
}

const EMPTY_COMMIT_FRAME = 4 + 18;
let held: Uint8Array[] | null = null;
let heldAt = 0;
let taskScheduled = false;
let pendingDirectCommit = false;

const SHRINK_AFTER_QUIET_MS = 5000;
let shrinkTimer: ReturnType<typeof setTimeout> | null = null;
let largeFrameAt = 0;

function shrinkBuf() {
  buf = allocBytes(BASE_BUF);
  view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
}

function armShrink(ms: number) {
  shrinkTimer = setTimeout(shrinkWhenQuiet, ms);
  (shrinkTimer as { unref?: () => void }).unref?.();
}

function shrinkWhenQuiet() {
  shrinkTimer = null;
  if (len !== 4 || buf.length <= BASE_BUF) return;
  const quietFor = now() - largeFrameAt;
  if (quietFor < SHRINK_AFTER_QUIET_MS) armShrink(SHRINK_AFTER_QUIET_MS - quietFor);
  else shrinkBuf();
}

function resetBuf() {
  if (len > BASE_BUF) largeFrameAt = now();
  len = 4;
  accountedLen = 4;
  if (buf.length > (1 << 20)) shrinkBuf();
  else if (buf.length > BASE_BUF && !shrinkTimer) armShrink(SHRINK_AFTER_QUIET_MS);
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

export function scheduleDirectCommit() {
  pendingDirectCommit = true;
  joinTask();
}

let heldUntil: (() => boolean) | null = null;

/** Holds frames as `holdFrames` does, and lets each commit meanwhile release them once `ready` says so. */
export function holdFramesUntil(ready: () => boolean) {
  holdFrames();
  heldUntil = ready;
}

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
export const lastHeldAt = () => heldAt;
export const framesHeld = () => held !== null;
export function releaseFrames() {
  heldUntil = null;
  if (held && len > 4) flushBufNow();
  const q = held;
  held = null;
  if (!q?.length) return;
  writeAll(q.length === 1 ? q[0]! : joinFrames(q));
  stats.frames++;
}

export const opsPending = () => uncommittedOps;

export function flushFrame(commit = true) {
  const swapCommit = commit && commitCtx.kind === 1;
  if (commit) {
    uncommittedOps = false;
    stats.commits++;
    u8(OP.COMMIT); u32(++generation); u32(commitCtx.ack); f64(commitCtx.t0 || now()); u8(commitCtx.kind);
    commitCtx.ack = 0; commitCtx.t0 = 0; commitCtx.kind = 0;
    if (held && heldUntil?.()) {
      releaseFrames();
      return;
    }
  }
  if (len === accountedLen) return;
  if (taskScheduled && !held && !swapCommit && len < (1 << 18)) {
    stats.bytes += accountedLen === 4 ? len : len - accountedLen;
    accountedLen = len;
    return;
  }
  flushBufNow();
}

const IMMEDIATE_CMDS = new Set(["quit", "swapfx.begin", "swapfx.warm", "swapfx.cancel", "recStart", "recStop", "view.restore"]);

export function command(v: Record<string, unknown>) {
  const immediate = typeof v.cmd === "string" && IMMEDIATE_CMDS.has(v.cmd);
  if (immediate && !held && pendingDirectCommit) {
    pendingDirectCommit = false;
    if (uncommittedOps) flushFrame(true);
  }
  ops.cmd(v);
  if (held || immediate) {
    flushBufNow();
    return;
  }
  joinTask();
  flushFrame(false);
}

export const ID_BASE =
  (globalThis as { __runeIdBase?: number }).__runeIdBase ??
  (globalThis as { __stellaNative?: { rune?: { idBase?: () => number } } }).__stellaNative?.rune?.idBase?.() ??
  Number(process.env.STELLA_RUNE_ID_BASE ?? 1);

let nextRid = ID_BASE;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

let dialogs = 0;
export const bridgeDialogOpen = () => dialogs > 0;

export function request<T = void>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const rid = nextRid++;
  const result = new Promise<T>((resolve, reject) => {
    pending.set(rid, { resolve, reject });
    command({ ...args, cmd, rid });
  });
  if (!cmd.startsWith("dialog.") && cmd !== "menu.popup") return result;
  dialogs++;
  return result.finally(() => { dialogs--; });
}

let nextBlob = ID_BASE;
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

export type Mods = { mod: boolean; shift: boolean; alt: boolean; ctrl: boolean; meta: boolean };
export type Rect = { x: number; y: number; width: number; height: number };
export type Display = { id: number; label?: string; primary: boolean; scaleFactor: number; bounds: Rect; workArea: Rect };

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
  | { t: "fieldMenu"; window: string | null; n: number; token: number; x: number; y: number; items: MenuItem[] }
  | { t: "tray"; id: string; kind: "click" | "menu"; item?: string }
  | { t: "shortcut"; accelerator: string; accel: string }
  | { t: "notification"; id: string | null; action: string; reply?: string | null }
  | ({ t: "appearance" } & Appearance)
  | { t: "power"; kind: "suspend" | "resume" | "lock-screen" | "unlock-screen"; user?: boolean }
  | { t: "open-url"; url: string }
  | { t: "reopen"; visible: boolean }
  | { t: "gpu-notice"; kind: "software" | "adapter-changed" | "other"; adapter: string; backend: string; previous: string | null }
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

export function onEngineEvent<T extends EngineEvent["t"]>(t: T, fn: (e: EventOf<T>) => void): () => void {
  let set = listeners.get(t);
  if (!set) listeners.set(t, (set = new Set()));
  set.add(fn);
  return () => { set!.delete(fn); };
}

export function bridgeListenerCounts(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, set] of listeners) if (set.size > 0) out[k] = set.size;
  return out;
}

let elementDispatch: (e: ElementEvent) => void = () => {};
export function setElementDispatch(fn: (e: ElementEvent) => void) { elementDispatch = fn; }

let batchRunner: (fn: () => void) => void = (fn) => fn();
export function setBatchRunner(fn: (fn: () => void) => void) { batchRunner = fn; }

let chunkRunner: (fn: () => void) => void = (fn) => fn();
export function setChunkRunner(fn: (fn: () => void) => void) { chunkRunner = fn; }

const isGeometryEvent = (e: EngineEvent): boolean =>
  (e.t === "window" && e.kind === "resize") || (e.t === "ev" && (e.e === "layout" || e.e === "size" || e.e === "scroll" || e.e === "visibleRows"));

function geometryCoalesceKey(e: EngineEvent): string {
  if (e.t === "ev") {
    if (e.e === "layout") return `l:${e.n}`;
    if (e.e === "size") return `s:${e.n}`;
    if (e.e === "scroll") return `sc:${e.n}`;
    return `vr:${e.n}`;
  }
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

export async function drawnPopup(items: MenuItem[], at: { window?: string; x?: number; y?: number; anchor?: string }): Promise<string | null> {
  const where = at.anchor ? { anchor: at.anchor } : { x: at.x ?? 0, y: at.y ?? 0 };
  const picked = await drawnMenus.open({ window: at.window ?? null, items, at: where });
  if (picked) dispatchEngineEvent({ t: "menu", id: picked });
  return picked;
}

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
export async function listen(extra?: (e: EngineEvent) => void) {
  if (listening) return;
  listening = true;
  const dec = new TextDecoder();
  const parseChunk = (globalThis as { Bun?: { JSONL?: { parseChunk?: (input: Uint8Array) => { values: EngineEvent[]; read: number; error: Error | null } } } }).Bun?.JSONL?.parseChunk;
  const emit = (e: EngineEvent) => {
    stats.events++;
    dispatchEngineEvent(e);
    extra?.(e);
  };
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

  const emitOrdered = (ev: EngineEvent) => {
    if (isGeometryEvent(ev)) {
      geoQueue.push(ev);
      if (geoTimer === null) geoTimer = setTimeout(flushGeoQueue, GEOMETRY_COALESCE_MS);
      return;
    }
    if (geoQueue.length > 0) flushGeoQueue();
    emit(ev);
  };

  const emitLines = (text: string) => {
    chunkRunner(() => {
      for (const line of text.split("\n")) {
        if (!line) continue;
        let e: EngineEvent;
        try { e = JSON.parse(line); } catch (err) { console.error(`[bridge] an engine event of ${line.length} chars isn't JSON (${err instanceof Error ? err.name : typeof err})`); continue; }
        emitOrdered(e);
      }
    });
  };

  let pending: Uint8Array[] = [];
  let pendingLength = 0;
  const onChunk = (chunk: Uint8Array) => {
    const nl = chunk.lastIndexOf(10);
    if (nl < 0) {
      pending.push(chunk.slice());
      pendingLength += chunk.length;
      return;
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
    if (typeof parseChunk !== "function") {
      emitLines(dec.decode(data));
      return;
    }
    const res = parseChunk(data);
    if (res.values.length > 0) {
      chunkRunner(() => {
        for (let i = 0; i < res.values.length; i++) emitOrdered(res.values[i]!);
      });
    }
    if (res.error) emitLines(dec.decode(data.subarray(res.read)));
  };

  if (inProcessEngine) {
    inProcessEngine.listen((chunk) => onChunk(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)));
    return;
  }
  const inFd = Number(process.env.STELLA_RUNE_BRIDGE_IN_FD ?? 0);
  const stream = inFd === 0 ? Bun.stdin.stream() : Bun.file(inFd).stream();
  for await (const chunk of stream) onChunk(chunk);
  flushGeoQueue();
  process.exit(0);
}
