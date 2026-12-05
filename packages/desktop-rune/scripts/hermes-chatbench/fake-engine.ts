type Chatbench = {
  mode: "engine" | "fd" | "headless";
  send: ((frame: Uint8Array) => void) | null;
  pushEvents: (chunk: Uint8Array) => void;
  fake?: (frame: Uint8Array) => void;
};

const cb = (globalThis as { __chatbench?: Chatbench }).__chatbench!;

type FakeNode = { type: string; id?: string; on?: string[]; kids: number; stick?: boolean; laidOut?: boolean };

export const VIEW_W = 1200;
export const VIEW_H = 900;
const ROW_H = 140;

export const fakeStats = { frames: 0, ms: 0, events: 0 };

const nodes = new Map<number, FakeNode>();
const byReactId = new Map<string, number>();
let listNode = -1;
let scrollNode = -1;
let scroll = { y: 0, maxY: 0 };
let shownRows = -1;
let insertedAtTop = 0;
let seq = 1;
let pending: unknown[] = [];
let flushScheduled = false;
const enc = new TextEncoder();
const dec = new TextDecoder();

const nowEpoch = () => performance.timeOrigin + performance.now();

function emit(ev: Record<string, unknown>) {
  pending.push(ev);
  if (flushScheduled) return;
  flushScheduled = true;
  setTimeout(flushEvents, 1);
}

function flushEvents() {
  flushScheduled = false;
  if (!pending.length) return;
  const t0 = performance.now();
  let text = "";
  for (let i = 0; i < pending.length; i++) text += JSON.stringify(pending[i]) + "\n";
  fakeStats.events += pending.length;
  pending = [];
  const bytes = enc.encode(text);
  fakeStats.ms += performance.now() - t0;
  cb.pushEvents(bytes);
}

const elementEvent = (n: number, e: string, rest: Record<string, unknown>) => emit({ t: "ev", n, e, seq: seq++, at: nowEpoch(), ...rest });

function scrollEvent(byHand = false) {
  const node = nodes.get(scrollNode);
  if (!node?.on) return;
  if (node.on.includes("scroll")) elementEvent(scrollNode, "scroll", { x: 0, y: scroll.y, maxX: 0, maxY: scroll.maxY, viewport: [VIEW_W, VIEW_H], ...(byHand ? { byHand: true } : {}) });
  if (node.on.includes("atBottom")) elementEvent(scrollNode, "atBottom", { atBottom: scroll.maxY - scroll.y <= 2 });
}

function settleContent() {
  const list = nodes.get(listNode);
  if (!list) return;
  const rows = list.kids;
  const shifted = insertedAtTop * ROW_H;
  insertedAtTop = 0;
  if (rows === shownRows && shifted === 0) return;
  const grew = shownRows < 0 ? rows * ROW_H : shifted;
  shownRows = rows;
  const wasAtEnd = scroll.maxY - scroll.y <= 2;
  const maxY = Math.max(0, rows * ROW_H + 300 - VIEW_H);
  const stick = nodes.get(scrollNode)?.stick !== false;
  scroll = { maxY, y: wasAtEnd && stick ? maxY : Math.min(maxY, Math.max(0, scroll.y + grew)) };
  if (list.on?.includes("visibleRows")) {
    const perView = Math.ceil(VIEW_H / ROW_H);
    const last = Math.min(rows - 1, Math.floor((scroll.y + VIEW_H) / ROW_H));
    elementEvent(listNode, "visibleRows", { first: Math.max(0, last - perView), last: Math.max(0, last), end: rows });
  }
  scrollEvent();
}

function command(json: string) {
  const c = JSON.parse(json) as { cmd?: string; rid?: number; target?: string; y?: number | "end" };
  if (c.cmd === "scrollTo" && c.target !== undefined) {
    const n = byReactId.get(c.target);
    if (n !== undefined && n === scrollNode) {
      const y = c.y === "end" ? scroll.maxY : Math.min(scroll.maxY, Math.max(0, Number(c.y) || 0));
      scroll = { ...scroll, y };
      scrollEvent();
    }
  }
  if (typeof c.rid === "number") emit({ t: "reply", rid: c.rid, ok: true, value: null });
}

function props(id: number, json: string) {
  const node = nodes.get(id);
  if (!node) return;
  if (json.indexOf('"on":[') < 0 && json.indexOf('"stickBottom"') < 0) return;
  const p = JSON.parse(json) as { id?: unknown; on?: string[]; stickBottom?: boolean };
  if (typeof p.id === "string") {
    node.id = p.id;
    byReactId.set(p.id, id);
  }
  node.on = p.on;
  node.stick = p.stickBottom;
  if (node.type === "list") listNode = id;
  if (p.on?.includes("scroll")) scrollNode = id;
}

function decode(frame: Uint8Array) {
  const t0 = performance.now();
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const u32 = (at: number) => view.getUint32(at, true);
  const fresh: number[] = [];
  let at = 4;
  let committed = false;
  while (at < frame.length) {
    const op = frame[at++]!;
    switch (op) {
      case 1: {
        const id = u32(at);
        const n = frame[at + 4]!;
        const type = dec.decode(frame.subarray(at + 5, at + 5 + n));
        nodes.set(id, { type, kids: 0 });
        fresh.push(id);
        at += 5 + n;
        break;
      }
      case 2: {
        const id = u32(at);
        const n = u32(at + 4);
        props(id, dec.decode(frame.subarray(at + 8, at + 8 + n)));
        at += 8 + n;
        break;
      }
      case 4: {
        const p = nodes.get(u32(at));
        if (p) p.kids++;
        at += 8;
        break;
      }
      case 5: {
        const parent = u32(at);
        const p = nodes.get(parent);
        if (p) p.kids++;
        if (parent === listNode) insertedAtTop++;
        at += 12;
        break;
      }
      case 6: {
        const p = nodes.get(u32(at));
        if (p) p.kids--;
        at += 8;
        break;
      }
      case 9:
        committed = true;
        at += 4 + 4 + 8 + 1;
        break;
      case 10: {
        const n = u32(at);
        command(dec.decode(frame.subarray(at + 4, at + 4 + n)));
        at += 4 + n;
        break;
      }
      case 11: {
        const n = u32(at + 4);
        at += 8 + n;
        break;
      }
      case 12:
      case 14:
        at += 4;
        break;
      case 13: {
        const n = u32(at + 4);
        at += 8 + n;
        break;
      }
      default:
        throw new Error(`chatbench fake engine: unknown op ${op} at ${at - 1}`);
    }
  }
  for (const id of fresh) {
    const node = nodes.get(id);
    if (!node?.on || node.laidOut) continue;
    if (node.on.includes("layout")) {
      node.laidOut = true;
      const big = id === scrollNode || node.type === "window";
      elementEvent(id, "layout", { x: 0, y: 0, w: big ? VIEW_W : Math.min(800, VIEW_W), h: big ? VIEW_H : ROW_H });
    }
  }
  if (committed) settleContent();
  fakeStats.frames++;
  fakeStats.ms += performance.now() - t0;
}

export const scrollTarget = () => (scrollNode >= 0 ? nodes.get(scrollNode)?.id : undefined);

if (cb.mode === "headless") cb.fake = decode;