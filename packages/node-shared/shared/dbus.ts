// A small D-Bus connection: EXTERNAL auth over a unix socket, the wire format for every type a
// desktop service here sends or takes, method calls, replies, errors and signals. No dependencies,
// so nothing has to be installed: the Secret Service helper (os-crypt-secret-service.ts) and the
// Rune test harness's desktop (desktop-rune/scripts/harness-desktop.ts) use it.
//
// Values by signature: s o g → string; y n q i u h → number; x t → bigint (a number is accepted);
// d → number; b → boolean; ay → Uint8Array; a{…} → a plain object for string keys, else a Map
// (both accepted); other arrays → JS arrays; (…) → JS arrays; v → `Variant`.

import net from "node:net";

/**
 * Calls `fire` once after `ms`; the returned function cancels it. Built on the platform's
 * AbortSignal.timeout rather than effect-timers.ts: this file and the Secret Service helper run as
 * raw source before the app's packages are installed, so they may import only node: modules.
 */
export const afterDelay = (ms: number, fire: () => void): (() => void) => {
  const signal = AbortSignal.timeout(ms);
  signal.addEventListener("abort", fire, { once: true });
  return () => signal.removeEventListener("abort", fire);
};

export class Variant {
  constructor(readonly sig: string, readonly value: unknown) {}
}
export const v = (sig: string, value: unknown) => new Variant(sig, value);

export type Message = {
  type: number; flags: number; serial: number;
  path?: string; iface?: string; member?: string; error?: string; replySerial?: number;
  destination?: string; sender?: string; sig: string; body: unknown[];
};

export const METHOD_CALL = 1, METHOD_RETURN = 2, ERROR = 3, SIGNAL = 4;
const NO_REPLY_EXPECTED = 1;

/** The end (exclusive) of the complete type starting at `i`. */
function typeEnd(sig: string, i: number): number {
  const c = sig[i];
  if (c === "a") return typeEnd(sig, i + 1);
  if (c === "(" || c === "{") {
    const close = c === "(" ? ")" : "}";
    let j = i + 1;
    while (sig[j] !== close) {
      if (j >= sig.length) throw new Error(`bad signature ${sig}`);
      j = typeEnd(sig, j);
    }
    return j + 1;
  }
  return i + 1;
}

export function splitSig(sig: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < sig.length; ) { const e = typeEnd(sig, i); out.push(sig.slice(i, e)); i = e; }
  return out;
}

const ALIGN: Record<string, number> = { y: 1, b: 4, n: 2, q: 2, i: 4, u: 4, x: 8, t: 8, d: 8, h: 4, s: 4, o: 4, g: 1, a: 4, "(": 8, "{": 8, v: 1 };

class Writer {
  buf = new Uint8Array(256);
  view = new DataView(this.buf.buffer);
  pos = 0;
  private grow(n: number) {
    if (this.pos + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.pos + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf);
    this.buf = next;
    this.view = new DataView(next.buffer);
  }
  align(n: number) { const pad = (n - (this.pos % n)) % n; this.grow(pad); this.pos += pad; }
  u8(n: number) { this.grow(1); this.view.setUint8(this.pos, n); this.pos += 1; }
  u32(n: number) { this.align(4); this.grow(4); this.view.setUint32(this.pos, n >>> 0, true); this.pos += 4; }
  bytes(b: Uint8Array) { this.grow(b.length); this.buf.set(b, this.pos); this.pos += b.length; }
  write(sig: string, val: unknown): void {
    const c = sig[0]!;
    switch (c) {
      case "y": this.u8(Number(val)); return;
      case "b": this.u32(val ? 1 : 0); return;
      case "n": case "q": this.align(2); this.grow(2); c === "n" ? this.view.setInt16(this.pos, Number(val), true) : this.view.setUint16(this.pos, Number(val), true); this.pos += 2; return;
      case "i": this.align(4); this.grow(4); this.view.setInt32(this.pos, Number(val), true); this.pos += 4; return;
      case "u": case "h": this.u32(Number(val)); return;
      case "x": case "t": this.align(8); this.grow(8); c === "x" ? this.view.setBigInt64(this.pos, BigInt(val as number), true) : this.view.setBigUint64(this.pos, BigInt(val as number), true); this.pos += 8; return;
      case "d": this.align(8); this.grow(8); this.view.setFloat64(this.pos, Number(val), true); this.pos += 8; return;
      case "s": case "o": { const b = new TextEncoder().encode(String(val)); this.u32(b.length); this.bytes(b); this.u8(0); return; }
      case "g": { const b = new TextEncoder().encode(String(val)); this.u8(b.length); this.bytes(b); this.u8(0); return; }
      case "v": { const variant = val instanceof Variant ? val : new Variant("s", String(val)); this.write("g", variant.sig); this.write(variant.sig, variant.value); return; }
      case "(": { this.align(8); const parts = splitSig(sig.slice(1, -1)); const vals = val as unknown[]; parts.forEach((p, i) => this.write(p, vals[i])); return; }
      case "a": {
        const elem = sig.slice(1);
        this.u32(0);
        const lenAt = this.pos - 4;
        this.align(ALIGN[elem[0]!] ?? 1);
        const start = this.pos;
        if (elem === "y") this.bytes(val instanceof Uint8Array ? val : new Uint8Array((val as number[]) ?? []));
        else if (elem[0] === "{") {
          const [ks, vs] = splitSig(elem.slice(1, -1));
          const entries = val instanceof Map ? [...val.entries()] : Object.entries((val ?? {}) as Record<string, unknown>);
          for (const [k, value] of entries) { this.align(8); this.write(ks!, ks === "s" || ks === "o" ? k : Number(k)); this.write(vs!, value); }
        } else for (const item of (val as unknown[]) ?? []) this.write(elem, item);
        this.view.setUint32(lenAt, this.pos - start, true);
        return;
      }
      default: throw new Error(`can't write D-Bus type ${c}`);
    }
  }
}

class Reader {
  pos = 0;
  constructor(readonly view: DataView, readonly little: boolean, start = 0) { this.pos = start; }
  align(n: number) { this.pos += (n - (this.pos % n)) % n; }
  u32() { this.align(4); const n = this.view.getUint32(this.pos, this.little); this.pos += 4; return n; }
  str(len: number) { const s = new TextDecoder().decode(new Uint8Array(this.view.buffer, this.view.byteOffset + this.pos, len)); this.pos += len + 1; return s; }
  read(sig: string): unknown {
    const c = sig[0]!;
    const dv = this.view, le = this.little;
    switch (c) {
      case "y": return dv.getUint8(this.pos++);
      case "b": return this.u32() !== 0;
      case "n": { this.align(2); const n = dv.getInt16(this.pos, le); this.pos += 2; return n; }
      case "q": { this.align(2); const n = dv.getUint16(this.pos, le); this.pos += 2; return n; }
      case "i": { this.align(4); const n = dv.getInt32(this.pos, le); this.pos += 4; return n; }
      case "u": case "h": return this.u32();
      case "x": { this.align(8); const n = dv.getBigInt64(this.pos, le); this.pos += 8; return n; }
      case "t": { this.align(8); const n = dv.getBigUint64(this.pos, le); this.pos += 8; return n; }
      case "d": { this.align(8); const n = dv.getFloat64(this.pos, le); this.pos += 8; return n; }
      case "s": case "o": return this.str(this.u32());
      case "g": return this.str(dv.getUint8(this.pos++));
      case "v": { const s = this.read("g") as string; return new Variant(s, this.read(s)); }
      case "(": { this.align(8); return splitSig(sig.slice(1, -1)).map((p) => this.read(p)); }
      case "a": {
        const len = this.u32();
        const elem = sig.slice(1);
        this.align(ALIGN[elem[0]!] ?? 1);
        const end = this.pos + len;
        if (elem === "y") { const b = new Uint8Array(dv.buffer.slice(dv.byteOffset + this.pos, dv.byteOffset + end)); this.pos = end; return b; }
        if (elem[0] === "{") {
          const [ks, vs] = splitSig(elem.slice(1, -1));
          const stringKeys = ks === "s" || ks === "o";
          const out: Record<string, unknown> | Map<unknown, unknown> = stringKeys ? {} : new Map();
          while (this.pos < end) { this.align(8); const k = this.read(ks!); const value = this.read(vs!); out instanceof Map ? out.set(k, value) : (out[k as string] = value); }
          return out;
        }
        const items: unknown[] = [];
        while (this.pos < end) items.push(this.read(elem));
        return items;
      }
      default: throw new Error(`can't read D-Bus type ${c}`);
    }
  }
}

const FIELDS: ["path" | "iface" | "member" | "error" | "replySerial" | "destination" | "sender", number, string][] = [["path", 1, "o"], ["iface", 2, "s"], ["member", 3, "s"], ["error", 4, "s"], ["replySerial", 5, "u"], ["destination", 6, "s"], ["sender", 7, "s"]];

function encode(m: Omit<Message, "serial">, serial: number): Uint8Array {
  const body = new Writer();
  const parts = splitSig(m.sig);
  parts.forEach((p, i) => body.write(p, m.body[i]));
  const w = new Writer();
  w.u8("l".charCodeAt(0)); w.u8(m.type); w.u8(m.flags); w.u8(1);
  w.u32(body.pos); w.u32(serial);
  const fields: [number, Variant][] = [];
  for (const [key, code, sig] of FIELDS) if (m[key] !== undefined) fields.push([code, v(sig, m[key])]);
  if (m.sig) fields.push([8, v("g", m.sig)]);
  w.write("a(yv)", fields);
  w.align(8);
  w.bytes(body.buf.subarray(0, body.pos));
  return w.buf.slice(0, w.pos);
}

function decode(buf: Uint8Array): { message: Message; size: number } | null {
  if (buf.length < 16) return null;
  const little = buf[0] === "l".charCodeAt(0);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const bodyLen = view.getUint32(4, little);
  const fieldsLen = view.getUint32(12, little);
  const headerEnd = 16 + fieldsLen + ((8 - ((16 + fieldsLen) % 8)) % 8);
  const size = headerEnd + bodyLen;
  if (buf.length < size) return null;
  const r = new Reader(view, little, 12);
  const fields = r.read("a(yv)") as [number, Variant][];
  const message: Message = { type: buf[1]!, flags: buf[2]!, serial: view.getUint32(8, little), sig: "", body: [] };
  for (const [code, value] of fields) {
    const field = FIELDS.find(([, c]) => c === code);
    if (field) (message as Record<string, unknown>)[field[0]] = value.value;
    if (code === 8) message.sig = value.value as string;
  }
  const br = new Reader(new DataView(buf.buffer, buf.byteOffset + headerEnd, bodyLen), little);
  message.body = splitSig(message.sig).map((p) => br.read(p));
  return { message, size };
}

export class DBusError extends Error {
  constructor(readonly name: string, message: string) { super(message); }
}

export type CallHandler = (m: Message) => { sig: string; body: unknown[] } | DBusError | undefined | Promise<{ sig: string; body: unknown[] } | DBusError | undefined>;

export class Bus {
  private socket!: net.Socket;
  private serial = 1;
  private pending = new Map<number, { resolve: (m: Message) => void; reject: (e: Error) => void }>();
  private buffer: Uint8Array = new Uint8Array(0);
  private handlers: CallHandler[] = [];
  private signalHandlers: ((m: Message) => void)[] = [];
  private closeHandlers: (() => void)[] = [];
  uniqueName = "";

  /** `unix:path=…` or `unix:abstract=…` (the first of a list). */
  static async connect(address: string, timeoutMs = 5000): Promise<Bus> {
    const unix = /unix:(path|abstract)=([^,;]+)/.exec(address);
    if (!unix) throw new Error(`only unix:path= and unix:abstract= addresses: ${address}`);
    const socketPath = decodeURIComponent(unix[2]!);
    const bus = new Bus();
    await bus.open(unix[1] === "abstract" ? `\0${socketPath}` : socketPath, timeoutMs);
    try {
      bus.uniqueName = (
        await bus.call(
          "org.freedesktop.DBus",
          "/org/freedesktop/DBus",
          "org.freedesktop.DBus",
          "Hello",
          "",
          [],
          timeoutMs,
        )
      )[0] as string;
    } catch (error) {
      bus.close();
      throw error;
    }
    return bus;
  }

  private open(socketPath: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ path: socketPath });
      this.socket = socket;
      let authed = false;
      let settled = false;
      let line = "";
      const cancelTimeout = afterDelay(timeoutMs, () => {
        if (settled) return;
        socket.destroy();
        fail(new Error("D-Bus auth timed out"));
      });
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cancelTimeout();
        socket.off("error", fail);
        socket.on("error", () => {});
        reject(error);
      };
      const succeed = () => {
        if (settled) return;
        settled = true;
        cancelTimeout();
        socket.off("error", fail);
        socket.on("error", () => {});
        resolve();
      };
      socket.once("error", fail);
      socket.on("connect", () => {
        const uid = Buffer.from(String(process.getuid?.() ?? 0)).toString("hex");
        socket.write(Buffer.concat([Buffer.from([0]), Buffer.from(`AUTH EXTERNAL ${uid}\r\n`)]));
      });
      socket.on("data", (chunk: Buffer) => {
        if (!authed) {
          line += chunk.toString("latin1");
          if (!line.includes("\r\n")) return;
          if (!line.startsWith("OK ")) {
            socket.destroy();
            fail(new Error(`D-Bus auth refused: ${line.trim()}`));
            return;
          }
          authed = true;
          socket.write("BEGIN\r\n");
          succeed();
          return;
        }
        const next = new Uint8Array(this.buffer.length + chunk.length);
        next.set(this.buffer); next.set(chunk, this.buffer.length);
        this.buffer = next;
        for (;;) {
          const decoded = decode(this.buffer);
          if (!decoded) break;
          this.buffer = this.buffer.slice(decoded.size);
          void this.dispatch(decoded.message);
        }
      });
      socket.on("close", () => {
        if (!settled) {
          fail(new Error("D-Bus connection closed before auth completed"));
        }
        for (const p of this.pending.values()) p.reject(new Error("D-Bus connection closed"));
        this.pending.clear();
        for (const h of this.closeHandlers) h();
      });
    });
  }

  private send(m: Omit<Message, "serial">): number {
    const serial = this.serial++;
    this.socket.write(encode(m, serial));
    return serial;
  }

  private async dispatch(m: Message) {
    if (m.type === METHOD_RETURN || m.type === ERROR) {
      const p = this.pending.get(m.replySerial ?? -1);
      if (!p) return;
      this.pending.delete(m.replySerial!);
      if (m.type === ERROR) p.reject(new DBusError(m.error ?? "org.freedesktop.DBus.Error.Failed", String(m.body[0] ?? m.error)));
      else p.resolve(m);
      return;
    }
    if (m.type === SIGNAL) { for (const h of this.signalHandlers) h(m); return; }
    if (m.type !== METHOD_CALL) return;
    let result: Awaited<ReturnType<CallHandler>>;
    try {
      for (const h of this.handlers) { result = await h(m); if (result) break; }
    } catch (error) {
      result = new DBusError("org.freedesktop.DBus.Error.Failed", error instanceof Error ? error.message : String(error));
    }
    if (m.flags & NO_REPLY_EXPECTED) return;
    if (!result) {
      const known = m.path && m.iface ? "UnknownMethod" : "UnknownObject";
      result = new DBusError(`org.freedesktop.DBus.Error.${known}`, `No such method ${m.iface}.${m.member} at ${m.path}`);
    }
    if (result instanceof DBusError) this.send({ type: ERROR, flags: NO_REPLY_EXPECTED, error: result.name, replySerial: m.serial, destination: m.sender, sig: "s", body: [result.message] });
    else this.send({ type: METHOD_RETURN, flags: NO_REPLY_EXPECTED, replySerial: m.serial, destination: m.sender, sig: result.sig, body: result.body });
  }

  call(destination: string, path: string, iface: string, member: string, sig = "", body: unknown[] = [], timeoutMs = 5000): Promise<unknown[]> {
    return new Promise((resolve, reject) => {
      const serial = this.send({ type: METHOD_CALL, flags: 0, destination, path, iface, member, sig, body });
      const cancelTimeout = afterDelay(timeoutMs, () => { this.pending.delete(serial); reject(new Error(`${iface}.${member}: no reply`)); });
      this.pending.set(serial, { resolve: (m) => { cancelTimeout(); resolve(m.body); }, reject: (e) => { cancelTimeout(); reject(e); } });
    });
  }

  signal(path: string, iface: string, member: string, sig = "", body: unknown[] = [], destination?: string) {
    this.send({ type: SIGNAL, flags: NO_REPLY_EXPECTED, path, iface, member, sig, body, ...(destination ? { destination } : {}) });
  }

  onCall(handler: CallHandler) { this.handlers.push(handler); }
  onSignal(handler: (m: Message) => void) { this.signalHandlers.push(handler); }
  onClose(handler: () => void) { this.closeHandlers.push(handler); }
  unref() { this.socket.unref(); }

  /** Owns `name` outright (DO_NOT_QUEUE); throws when someone else has it. */
  async own(name: string) {
    const [reply] = await this.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "RequestName", "su", [name, 4]);
    if (reply !== 1 && reply !== 4) throw new Error(`could not own ${name} (reply ${reply})`);
  }

  addMatch(rule: string) {
    return this.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "AddMatch", "s", [rule]);
  }

  close() { this.socket.destroy(); }
}

/** The session bus's address: DBUS_SESSION_BUS_ADDRESS, else the systemd user bus. */
export const sessionBusAddress = (env: NodeJS.ProcessEnv = process.env): string | null => {
  const address = env.DBUS_SESSION_BUS_ADDRESS?.trim();
  if (address) return address;
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  return runtimeDir ? `unix:path=${runtimeDir}/bus` : null;
};
