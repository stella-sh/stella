// How long since anyone touched a keyboard or mouse anywhere on this computer, not just in Stella's windows.
//
// An unattended computer keeps keyboard focus where it was (Hyprland, a Mac with Stella in front, a Windows desk
// left alone), so "a Stella window has focus" says nothing about whether someone is there. The update service asks
// this before it restarts Stella under a focused window (app-source-service.ts `leftAlone`).
//
// - Linux, Wayland: the compositor's idle notifications (ext-idle-notify-v1; Hyprland, sway and other wlroots
//   compositors, KDE, COSMIC), spoken over the Wayland socket here: no library, no fd passing. Version 2's input
//   idle ignores idle inhibitors (a playing video, Stella's own sleep block), which would otherwise keep a computer
//   "busy" for good. GNOME (Mutter has no such protocol): its IdleMonitor over D-Bus.
// - Linux, X11: the MIT-SCREEN-SAVER extension (libXss).
// - macOS: CGEventSourceSecondsSinceLastEventType over the HID system state.
// - Windows: GetLastInputInfo (the session's last input).
//
// `read()` answers null when this computer gives no reading; the caller decides what that means.

import { execFile } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export type SystemIdleReading = {
  /** Milliseconds since the last keyboard or mouse input anywhere on this computer (a lower bound on Wayland). */
  ms: number;
  source: "wayland" | "wayland-v1" | "gnome" | "x11" | "macos" | "windows";
};

export type SystemIdle = {
  read(): Promise<SystemIdleReading | null>;
  dispose(): void;
};

type Log = (event: string, data: Record<string, unknown>) => void;

// Wayland: the notification fires after this long without input and is withdrawn at the next input, so a reading
// is exact from here up and 0 below it. Short enough for any wait of minutes; long enough not to chatter.
const WAYLAND_IDLE_STEP_MS = 10_000;
const WAYLAND_CONNECT_WAIT_MS = 2_000;
const WAYLAND_RETRY_MS = 60_000;
const GDBUS_TIMEOUT_MS = 2_000;

// ------------------------------------------------------------------ Wayland (ext-idle-notify-v1)

const DISPLAY_ID = 1;
const REGISTRY_ID = 2;
const SYNC_ID = 3;
const NOTIFIER_ID = 4;
const FIRST_FREE_ID = 5;

const waylandSocketPath = (): string | null => {
  const display = process.env.WAYLAND_DISPLAY?.trim();
  if (!display) return null;
  if (path.isAbsolute(display)) return display;
  const runtime = process.env.XDG_RUNTIME_DIR?.trim();
  return runtime ? path.join(runtime, display) : null;
};

const message = (object: number, opcode: number, args: Buffer[]) => {
  const body = Buffer.concat(args);
  const head = Buffer.alloc(8);
  head.writeUInt32LE(object, 0);
  head.writeUInt32LE(((8 + body.length) << 16) | opcode, 4);
  return Buffer.concat([head, body]);
};

const u32 = (value: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value >>> 0, 0);
  return b;
};

const str = (value: string) => {
  const bytes = Buffer.from(`${value}\0`, "utf8");
  const padded = Buffer.alloc(Math.ceil(bytes.length / 4) * 4);
  bytes.copy(padded);
  return Buffer.concat([u32(bytes.length), padded]);
};

const readStr = (buf: Buffer, at: number): [string, number] => {
  const len = buf.readUInt32LE(at);
  const text = buf.toString("utf8", at + 4, at + 4 + Math.max(0, len - 1));
  return [text, at + 4 + Math.ceil(len / 4) * 4];
};

/** One seat's idle notification: `idleSince` is set while the seat has had no input for the step. */
type Seat = { seat: number; notification: number; idleSince: number | null };

class WaylandIdle {
  private socket: net.Socket | null = null;
  private pending: Buffer = Buffer.alloc(0);
  private notifier: { name: number; version: number } | null = null;
  /** Every seat, by its global name: a multiseat compositor's user may be on any of them. */
  private seats = new Map<number, Seat>();
  private seatGlobals: number[] = [];
  private nextId = FIRST_FREE_ID;
  private bound = false;
  private ready: Promise<boolean> | null = null;
  private settle: ((ok: boolean) => void) | null = null;
  private failedAt = 0;
  /** No idle notifier on this compositor: asked once per session. */
  unsupported = false;

  constructor(
    private readonly socketPath: string,
    private readonly log: Log,
  ) {}

  async read(): Promise<SystemIdleReading | null> {
    if (this.unsupported) return null;
    if (!this.ready) {
      if (Date.now() - this.failedAt < WAYLAND_RETRY_MS) return null;
      this.ready = this.connect();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ok = await Promise.race([
      this.ready,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), WAYLAND_CONNECT_WAIT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    if (!ok || !this.socket || this.seats.size === 0) return null;
    // The least idle seat: whoever is at any of them is at the computer.
    let since = -Infinity;
    for (const seat of this.seats.values()) since = Math.max(since, seat.idleSince ?? Date.now());
    const ms = Math.max(0, Date.now() - since);
    const v2 = (this.notifier?.version ?? 0) >= 2;
    // Version 1 never says idle while anything inhibits idling (a playing video, a sleep block), so its "not idle"
    // is no reading: the caller falls back to input to Stella's own window. Its "idle" is still a real one.
    if (!v2 && ms === 0) return null;
    return { ms, source: v2 ? "wayland" : "wayland-v1" };
  }

  private connect(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      this.settle = resolve;
      this.pending = Buffer.alloc(0);
      this.notifier = null;
      this.seats.clear();
      this.seatGlobals = [];
      this.nextId = FIRST_FREE_ID;
      this.bound = false;
      const socket = net.createConnection({ path: this.socketPath });
      this.socket = socket;
      socket.on("connect", () => {
        socket.write(
          Buffer.concat([message(DISPLAY_ID, 1, [u32(REGISTRY_ID)]), message(DISPLAY_ID, 0, [u32(SYNC_ID)])]),
        );
      });
      socket.on("data", (chunk: Buffer) => this.onData(socket, chunk));
      socket.on("error", (error) => this.fail(socket, `socket: ${error.message}`));
      socket.on("close", () => this.fail(socket, "closed"));
    });
  }

  private fail(socket: net.Socket, why: string) {
    if (this.socket !== socket) return;
    const wasReady = this.settle === null;
    socket.removeAllListeners("data");
    socket.destroy();
    this.socket = null;
    this.ready = null;
    this.seats.clear();
    this.failedAt = Date.now();
    this.settle?.(false);
    this.settle = null;
    this.log("system-idle.wayland-lost", { why, wasReady });
  }

  private onData(socket: net.Socket, chunk: Buffer) {
    if (this.socket !== socket) return;
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    while (this.pending.length >= 8) {
      const object = this.pending.readUInt32LE(0);
      const word = this.pending.readUInt32LE(4);
      const size = word >>> 16;
      if (size < 8) return this.fail(socket, "bad message");
      if (this.pending.length < size) break;
      const body = this.pending.subarray(8, size);
      this.pending = this.pending.subarray(size);
      this.onEvent(socket, object, word & 0xffff, body);
      if (this.socket !== socket) return;
    }
  }

  private onEvent(socket: net.Socket, object: number, opcode: number, body: Buffer) {
    if (object === DISPLAY_ID && opcode === 0) {
      const [text] = readStr(body, 8);
      this.unsupported = true;
      return this.fail(socket, `protocol error on object ${body.readUInt32LE(0)} code ${body.readUInt32LE(4)}: ${text}`);
    }
    if (object === REGISTRY_ID && opcode === 0) {
      const name = body.readUInt32LE(0);
      const [iface, next] = readStr(body, 4);
      const version = body.readUInt32LE(next);
      if (iface === "ext_idle_notifier_v1" && !this.notifier) this.notifier = { name, version };
      if (iface === "wl_seat") {
        this.seatGlobals.push(name);
        if (this.bound) this.watchSeat(name);
      }
      return;
    }
    if (object === REGISTRY_ID && opcode === 1) {
      const name = body.readUInt32LE(0);
      this.seatGlobals = this.seatGlobals.filter((other) => other !== name);
      const seat = this.seats.get(name);
      if (seat) {
        this.seats.delete(name);
        // The notification goes; the seat object stays until the connection does (wl_seat v1 has no release).
        socket.write(message(seat.notification, 0, []));
      }
      return;
    }
    if (object === SYNC_ID && opcode === 0) return this.bind(socket);
    if (opcode > 1) return;
    for (const seat of this.seats.values()) {
      if (seat.notification !== object) continue;
      seat.idleSince = opcode === 0 ? Date.now() - WAYLAND_IDLE_STEP_MS : null;
      return;
    }
  }

  private bind(socket: net.Socket) {
    const notifier = this.notifier;
    if (!notifier || this.seatGlobals.length === 0) {
      this.unsupported = true;
      this.log("system-idle.wayland-unsupported", { seats: this.seatGlobals.length, notifier: Boolean(notifier) });
      this.settle?.(false);
      this.settle = null;
      socket.removeAllListeners();
      socket.destroy();
      this.socket = null;
      return;
    }
    const version = Math.min(2, notifier.version);
    notifier.version = version;
    socket.write(
      message(REGISTRY_ID, 0, [u32(notifier.name), str("ext_idle_notifier_v1"), u32(version), u32(NOTIFIER_ID)]),
    );
    this.bound = true;
    for (const name of this.seatGlobals) this.watchSeat(name);
    this.settle?.(true);
    this.settle = null;
  }

  private watchSeat(name: number) {
    const socket = this.socket;
    if (!socket || !this.notifier || this.seats.has(name)) return;
    const seat = this.nextId++;
    const notification = this.nextId++;
    this.seats.set(name, { seat, notification, idleSince: null });
    socket.write(
      Buffer.concat([
        message(REGISTRY_ID, 0, [u32(name), str("wl_seat"), u32(1), u32(seat)]),
        // 2 = get_input_idle_notification (ignores idle inhibitors), 1 = get_idle_notification.
        message(NOTIFIER_ID, this.notifier.version >= 2 ? 2 : 1, [
          u32(notification),
          u32(WAYLAND_IDLE_STEP_MS),
          u32(seat),
        ]),
      ]),
    );
  }

  dispose() {
    const socket = this.socket;
    this.socket = null;
    this.ready = null;
    this.unsupported = true;
    this.settle?.(false);
    this.settle = null;
    if (!socket) return;
    socket.removeAllListeners();
    socket.on("error", () => {});
    try {
      const goodbye = [...this.seats.values()].map((seat) => message(seat.notification, 0, []));
      if (this.bound) goodbye.push(message(NOTIFIER_ID, 0, []));
      socket.end(Buffer.concat(goodbye));
    } catch {}
    this.seats.clear();
    socket.destroy();
  }
}

// ------------------------------------------------------------------ GNOME (Mutter IdleMonitor)

const gnomeIdleMs = () =>
  new Promise<number | null>((resolve) => {
    execFile(
      "gdbus",
      [
        "call",
        "--session",
        "--dest",
        "org.gnome.Mutter.IdleMonitor",
        "--object-path",
        "/org/gnome/Mutter/IdleMonitor/Core",
        "--method",
        "org.gnome.Mutter.IdleMonitor.GetIdletime",
      ],
      { timeout: GDBUS_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => {
        const match = error ? null : /uint64\s+(\d+)/.exec(String(stdout));
        resolve(match ? Number(match[1]) : null);
      },
    );
  });

// ------------------------------------------------------------------ native readers (bun:ffi)

type NativeReader = { read: () => number | null; close: () => void };

const x11Reader = async (): Promise<NativeReader | null> => {
  const { dlopen, FFIType, read } = await import("bun:ffi");
  const x11 = dlopen("libX11.so.6", {
    XOpenDisplay: { args: [FFIType.ptr], returns: FFIType.ptr },
    XCloseDisplay: { args: [FFIType.ptr], returns: FFIType.i32 },
    XDefaultRootWindow: { args: [FFIType.ptr], returns: FFIType.u64 },
    XFree: { args: [FFIType.ptr], returns: FFIType.i32 },
  });
  let xss: ReturnType<typeof openXss> | null = null;
  function openXss() {
    return dlopen("libXss.so.1", {
      XScreenSaverQueryExtension: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      XScreenSaverAllocInfo: { args: [], returns: FFIType.ptr },
      XScreenSaverQueryInfo: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    });
  }
  const display = x11.symbols.XOpenDisplay(null);
  let info: ReturnType<ReturnType<typeof openXss>["symbols"]["XScreenSaverAllocInfo"]> = null;
  const close = () => {
    if (info) x11.symbols.XFree(info);
    info = null;
    if (display) x11.symbols.XCloseDisplay(display);
    xss?.close();
    x11.close();
  };
  try {
    if (!display) throw new Error("no X display");
    xss = openXss();
    const scratch = new Int32Array(2);
    if (!xss.symbols.XScreenSaverQueryExtension(display, scratch, scratch.subarray(1))) throw new Error("no MIT-SCREEN-SAVER");
    info = xss.symbols.XScreenSaverAllocInfo();
    if (!info) throw new Error("no XScreenSaverInfo");
  } catch (error) {
    close();
    throw error;
  }
  const root = x11.symbols.XDefaultRootWindow(display);
  const query = xss.symbols.XScreenSaverQueryInfo;
  // XScreenSaverInfo { Window window; int state; int kind; unsigned long til_or_since; unsigned long idle; ... }
  return { read: () => (info && query(display, root, info) ? Number(read.u64(info, 24)) : null), close };
};

const macReader = async (): Promise<NativeReader | null> => {
  const { dlopen, FFIType } = await import("bun:ffi");
  const graphics = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", {
    CGEventSourceSecondsSinceLastEventType: { args: [FFIType.i32, FFIType.u32], returns: FFIType.f64 },
  });
  // kCGEventSourceStateHIDSystemState = 1, kCGAnyInputEventType = ~0.
  return {
    read: () => {
      const seconds = graphics.symbols.CGEventSourceSecondsSinceLastEventType(1, 0xffffffff);
      return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : null;
    },
    close: () => graphics.close(),
  };
};

const windowsReader = async (): Promise<NativeReader | null> => {
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const user32 = dlopen("user32.dll", { GetLastInputInfo: { args: [FFIType.ptr], returns: FFIType.i32 } });
  const kernel32 = dlopen("kernel32.dll", { GetTickCount: { args: [], returns: FFIType.u32 } });
  // LASTINPUTINFO { UINT cbSize; DWORD dwTime; }
  const info = new Uint32Array(2);
  return {
    read: () => {
      info[0] = 8;
      if (!user32.symbols.GetLastInputInfo(ptr(info))) return null;
      return (kernel32.symbols.GetTickCount() - info[1]!) >>> 0;
    },
    close: () => {
      user32.close();
      kernel32.close();
    },
  };
};

// ------------------------------------------------------------------ the reader

export const createSystemIdle = (log: Log): SystemIdle => {
  const wayland =
    process.platform === "linux" && os.endianness() === "LE" && waylandSocketPath()
      ? new WaylandIdle(waylandSocketPath()!, log)
      : null;
  let native: Promise<{ reader: NativeReader; source: SystemIdleReading["source"] } | null> | null = null;
  let gnome: boolean | null = null;
  let disposed = false;
  let lastSource: string | null | undefined;

  const loadNative = () =>
    (native ??= (async () => {
      try {
        const make = async (open: () => Promise<NativeReader | null>, source: SystemIdleReading["source"]) => {
          const reader = await open();
          if (reader && disposed) reader.close();
          return reader && !disposed ? { reader, source } : null;
        };
        if (process.platform === "darwin") return await make(macReader, "macos");
        if (process.platform === "win32") return await make(windowsReader, "windows");
        if (process.platform === "linux" && !process.env.WAYLAND_DISPLAY && process.env.DISPLAY) {
          return await make(x11Reader, "x11");
        }
      } catch (error) {
        log("system-idle.native-unavailable", { message: error instanceof Error ? error.message : String(error) });
      }
      return null;
    })());

  const readOnce = async (): Promise<SystemIdleReading | null> => {
    if (disposed) return null;
    if (wayland && !wayland.unsupported) {
      const reading = await wayland.read();
      if (reading || !wayland.unsupported) return reading;
    }
    if (process.platform === "linux" && process.env.WAYLAND_DISPLAY && gnome !== false) {
      const ms = await gnomeIdleMs();
      if (ms !== null) {
        gnome = true;
        return { ms, source: "gnome" };
      }
      if (gnome === null) gnome = false;
    }
    const native = await loadNative();
    const ms = native && !disposed ? native.reader.read() : null;
    return native && ms !== null ? { ms, source: native.source } : null;
  };

  return {
    async read() {
      const reading = await readOnce().catch(() => null);
      const source = reading?.source ?? null;
      if (source !== lastSource) {
        lastSource = source;
        log("system-idle.source", { source: source ?? "none", platform: process.platform });
      }
      return reading;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      wayland?.dispose();
      void native?.then((loaded) => loaded?.reader.close()).catch(() => undefined);
    },
  };
};