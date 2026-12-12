import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { enginePid, hostRunsInEngine } from "@stella/node-shared/shared/engine-native";

// Whether the person at this computer is busy in something an update restart must not interrupt: a full-screen app,
// game or presentation, or a call / screen share. Read only from what the OS itself says (its notification state, the
// window list, who holds the microphone, camera or a screen capture), never from a list of app names. Stella's own
// windows and its own microphone use never count. Anything unknown reads as not occupied.

export type UserOccupiedWhy = "fullscreen" | "presentation" | "game" | "call" | "screen-share";

export type UserOccupiedReading =
  | { occupied: false; source: string }
  | { occupied: true; why: UserOccupiedWhy; detail: string; source: string };

export type UserOccupied = {
  read(): Promise<UserOccupiedReading>;
  dispose(): void;
  /** What the OS reported last, for diagnosis (macOS: the on-screen window list as bounds/layer/owner). */
  debug(): Promise<unknown>;
};

export type UserOccupiedOptions = {
  /** The process at the top of Stella's own tree (it and everything under it is Stella): the engine by default. */
  ownRootPid?: () => number;
  /** More processes to count as Stella's own. */
  isOwnPid?: (pid: number) => boolean;
  /** Stella's own microphone or camera is open right now: settles a capture the OS can't pin on one process. */
  ownMediaOpen?: () => boolean;
};

type Log = (event: string, data: Record<string, unknown>) => void;

type Busy = { why: UserOccupiedWhy; detail: string };
type Probe = { source: string; read(): Promise<Busy | null>; close(): void; debug?(): unknown };

// A capture held this long without a break is a background listener (a wake word, a noise filter), not a call.
const LISTENER_MS = 4 * 60 * 60_000;
const OWN_TREE_TTL_MS = 5_000;
const COMMAND_TIMEOUT_MS = 2_000;
// How far up a capturing process's parents a window may be (a browser's audio process → the browser).
const WINDOW_ANCESTRY = 4;

/** Remembers when each capture was first seen held, so a long one can be told from a call. */
class HeldSince {
  private seen = new Map<string, number>();
  private now = new Set<string>();
  begin() {
    this.now.clear();
  }
  /** How long `key` has been held, as far as this reader saw (or as the OS says, when it knows). */
  held(key: string, startedAt?: number) {
    this.now.add(key);
    const first = this.seen.get(key) ?? Math.min(Date.now(), startedAt ?? Date.now());
    this.seen.set(key, first);
    return Date.now() - first;
  }
  end() {
    for (const key of this.seen.keys()) if (!this.now.has(key)) this.seen.delete(key);
  }
}

const run = (file: string, args: string[]) =>
  new Promise<string | null>((resolve) => {
    execFile(file, args, { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (error, stdout) =>
      resolve(error ? null : String(stdout)),
    );
  });

const cString = (text: string) => Buffer.from(`${text}\0`, "utf8");
const wideString = (text: string) => Buffer.from(`${text}\0`, "utf16le");
const fourCC = (code: string) =>
  ((code.charCodeAt(0) << 24) | (code.charCodeAt(1) << 16) | (code.charCodeAt(2) << 8) | code.charCodeAt(3)) >>> 0;

// ─── Linux ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const linuxParent = (pid: number): number | null => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const parent = Number(fields[1]);
    return Number.isFinite(parent) ? parent : null;
  } catch {
    return null;
  }
};

const ancestry = (pid: number, parent: (pid: number) => number | null, limit = 64): number[] => {
  const chain = [pid];
  let at = pid;
  for (let i = 0; i < limit; i++) {
    const up = parent(at);
    if (!up || up <= 1 || up === at || chain.includes(up)) break;
    chain.push(up);
    at = up;
  }
  return chain;
};

const hyprlandSocket = () => {
  const signature = process.env.HYPRLAND_INSTANCE_SIGNATURE?.trim();
  const runtime = process.env.XDG_RUNTIME_DIR?.trim();
  return signature && runtime && process.env.WAYLAND_DISPLAY ? path.join(runtime, "hypr", signature, ".socket.sock") : null;
};

const hyprland = (socket: string, command: string) =>
  new Promise<unknown>((resolve) => {
    const chunks: Buffer[] = [];
    const conn = net.createConnection(socket);
    const timer = setTimeout(() => {
      conn.destroy();
      resolve(null);
    }, COMMAND_TIMEOUT_MS);
    conn.on("connect", () => conn.write(command));
    conn.on("data", (chunk) => chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
    conn.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    conn.on("close", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve(null);
      }
    });
  });

type X11Reader = { active(): { pid: number | null; fullscreen: boolean } | null; windowPids(): Set<number>; close(): void };

const openX11 = async (): Promise<X11Reader> => {
  const { dlopen, FFIType, read, ptr } = await import("bun:ffi");
  const x11 = dlopen("libX11.so.6", {
    XOpenDisplay: { args: [FFIType.ptr], returns: FFIType.ptr },
    XCloseDisplay: { args: [FFIType.ptr], returns: FFIType.i32 },
    XDefaultRootWindow: { args: [FFIType.ptr], returns: FFIType.u64 },
    XInternAtom: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.u64 },
    XGetWindowProperty: {
      args: [
        FFIType.ptr, FFIType.u64, FFIType.u64, FFIType.i64, FFIType.i64, FFIType.i32, FFIType.u64,
        FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr,
      ],
      returns: FFIType.i32,
    },
    XFree: { args: [FFIType.ptr], returns: FFIType.i32 },
  });
  const display = x11.symbols.XOpenDisplay(null);
  if (!display) {
    x11.close();
    throw new Error("no X display");
  }
  const atom = (name: string) => x11.symbols.XInternAtom(display, cString(name), 0);
  const root = x11.symbols.XDefaultRootWindow(display);
  const [activeAtom, stateAtom, fullscreenAtom, pidAtom, clientsAtom] = [
    atom("_NET_ACTIVE_WINDOW"),
    atom("_NET_WM_STATE"),
    atom("_NET_WM_STATE_FULLSCREEN"),
    atom("_NET_WM_PID"),
    atom("_NET_CLIENT_LIST"),
  ];
  const actualType = new BigUint64Array(1);
  const format = new Int32Array(1);
  const items = new BigUint64Array(1);
  const after = new BigUint64Array(1);
  const data = new BigUint64Array(1);
  // Format-32 properties come back as an array of C longs (8 bytes here), whatever their type.
  const longs = (window: bigint | number, property: bigint | number, most = 64): bigint[] | null => {
    data[0] = 0n;
    const status = x11.symbols.XGetWindowProperty(
      display, window, property, 0, most, 0, 0, ptr(actualType), ptr(format), ptr(items), ptr(after), ptr(data),
    );
    const at = Number(data[0]);
    if (status !== 0 || !at) return null;
    try {
      if (format[0] !== 32) return null;
      return Array.from({ length: Number(items[0]) }, (_, i) => read.u64(at as never, i * 8));
    } finally {
      x11.symbols.XFree(at as never);
    }
  };
  return {
    active() {
      const window = longs(root, activeAtom)?.[0];
      if (!window) return null;
      const states = longs(window, stateAtom) ?? [];
      const pid = longs(window, pidAtom)?.[0];
      return { pid: pid ? Number(pid) : null, fullscreen: states.includes(BigInt(fullscreenAtom)) };
    },
    windowPids() {
      const pids = new Set<number>();
      for (const window of longs(root, clientsAtom, 4096) ?? []) {
        const pid = longs(window, pidAtom)?.[0];
        if (pid) pids.add(Number(pid));
      }
      return pids;
    },
    close() {
      x11.symbols.XCloseDisplay(display);
      x11.close();
    },
  };
};

type PulseOutput = { index: number; corked?: boolean; client?: number | string; source?: number | string; properties?: Record<string, string> };
type PwObject = { id: number; type: string; info?: { state?: string; props?: Record<string, unknown>; "output-node-id"?: number; "input-node-id"?: number } };

const linuxProbe = (log: Log, isOwn: (pid: number) => boolean, ownMediaOpen: () => boolean): Probe => {
  const socket = hyprlandSocket();
  const held = new HeldSince();
  let x11: Promise<X11Reader | null> | null = null;
  let closed = false;
  let pipewire: boolean | null = null;
  const note = new Set<string>();
  const once = (event: string, data: Record<string, unknown>) => {
    if (note.has(event)) return;
    note.add(event);
    log(event, data);
  };

  const x11Reader = () =>
    (x11 ??= openX11().catch((error) => {
      once("user-occupied.x11-unavailable", { message: error instanceof Error ? error.message : String(error) });
      return null;
    }));
  const pureX11 = () => Boolean(process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);

  // Which processes have a window, to tell a call (an app on screen) from a background listener (a wake word daemon).
  const windowPids = async (): Promise<Set<number> | null> => {
    if (!socket) {
      const reader = pureX11() ? await x11Reader() : null;
      return reader && !closed ? reader.windowPids() : null;
    }
    const clients = await hyprland(socket, "j/clients");
    if (!Array.isArray(clients)) return null;
    return new Set(clients.filter((c) => c?.mapped !== false).map((c) => Number(c?.pid)).filter((pid) => pid > 0));
  };

  const fullscreen = async (): Promise<Busy | null> => {
    if (socket) {
      const active = (await hyprland(socket, "j/activewindow")) as Record<string, unknown> | null;
      if (!active || typeof active !== "object") return null;
      // fullscreen: 0 none, 1 maximized, 2 fullscreen, 3 both.
      const mode = Number(active.fullscreen ?? 0);
      const pid = Number(active.pid ?? 0);
      if (!(mode & 2) || active.mapped === false || (pid > 0 && isOwn(pid))) return null;
      const detail = String(active.class || active.initialClass || "a window");
      // content-type-v1 is the app's own word for what it shows.
      return { why: active.contentType === "game" ? "game" : "fullscreen", detail };
    }
    if (pureX11()) {
      const reader = await x11Reader();
      if (!reader || closed) return null;
      const active = reader.active();
      if (!active?.fullscreen || (active.pid && isOwn(active.pid))) return null;
      return { why: "fullscreen", detail: active.pid ? `pid ${active.pid}` : "a window" };
    }
    once("user-occupied.fullscreen-unknown", { why: "no Hyprland or X11 on this desktop" });
    return null;
  };

  const captures = async (): Promise<Busy | null> => {
    if (pipewire !== false) {
      const raw = await run("pw-dump", []);
      if (raw) {
        pipewire = true;
        return fromPipewire(JSON.parse(raw) as PwObject[]);
      }
      if (pipewire === null) once("user-occupied.pipewire-unavailable", {});
      pipewire = false;
    }
    const raw = await run("pactl", ["-f", "json", "list", "source-outputs"]);
    if (!raw) {
      once("user-occupied.calls-unknown", { why: "neither pw-dump nor pactl answered" });
      return null;
    }
    const outputs = (JSON.parse(raw) as PulseOutput[]).filter((output) => !output.corked);
    if (!outputs.length) return null;
    const [clients, sources] = await Promise.all([run("pactl", ["-f", "json", "list", "clients"]), run("pactl", ["-f", "json", "list", "sources"])]);
    return fromPulse(
      outputs,
      clients ? (JSON.parse(clients) as Array<{ index: number; properties?: Record<string, string> }>) : [],
      sources ? (JSON.parse(sources) as Array<{ index: number; name?: string; monitor_of_sink?: unknown }>) : [],
    );
  };

  const listener = async (key: string, pid: number) => {
    if (held.held(key) >= LISTENER_MS) return true;
    const windows = await windowPids();
    if (!windows) return false;
    return !ancestry(pid, linuxParent, WINDOW_ANCESTRY).some((up) => windows.has(up));
  };

  const fromPipewire = async (objects: PwObject[]): Promise<Busy | null> => {
    const byId = new Map(objects.map((o) => [o.id, o]));
    const props = (o: PwObject | undefined) => o?.info?.props ?? {};
    // The client's socket credentials (pipewire.sec.pid) hold even for sandboxed apps, whose own word is a namespace pid.
    const pidOf = (node: PwObject) => {
      const client = props(byId.get(Number(props(node)["client.id"])));
      const pid = Number(client["pipewire.sec.pid"] ?? client["application.process.id"] ?? props(node)["application.process.id"] ?? 0);
      return Number.isFinite(pid) ? pid : 0;
    };
    const feeding = new Map<number, PwObject[]>();
    for (const o of objects) {
      if (o.type !== "PipeWire:Interface:Link") continue;
      const into = o.info?.["input-node-id"];
      const from = byId.get(Number(o.info?.["output-node-id"]));
      if (into == null || !from) continue;
      feeding.set(into, [...(feeding.get(into) ?? []), from]);
    }
    held.begin();
    let found: Busy | null = null;
    for (const node of objects) {
      if (found || node.type !== "PipeWire:Interface:Node" || node.info?.state !== "running") continue;
      const p = props(node);
      const kind = String(p["media.class"] ?? "");
      if (kind !== "Stream/Input/Audio" && kind !== "Stream/Input/Video") continue;
      const pid = pidOf(node);
      if (pid > 0 && isOwn(pid)) continue;
      const name = String(p["application.name"] ?? p["node.name"] ?? "an app");
      const sources = feeding.get(node.id) ?? [];
      if (kind === "Stream/Input/Audio") {
        // Recording what plays (a sink's monitor) is not a microphone.
        if (p["stream.capture.sink"] === true || p["stream.monitor"] === true) continue;
        if (sources.length && sources.every((s) => String(props(s)["media.class"] ?? "").includes("Sink"))) continue;
        if (pid <= 0 && ownMediaOpen()) continue;
        if (pid > 0 && (await listener(`pw:${pid}:${p["node.name"]}`, pid))) {
          once(`user-occupied.listener:${name}`, { pid, name });
          continue;
        }
        found = { why: "call", detail: `${name} is using the microphone` };
        continue;
      }
      const camera = sources.some((s) => props(s)["device.api"] != null || String(props(s)["media.role"] ?? "") === "Camera");
      found = camera
        ? { why: "call", detail: `${name} is using the camera` }
        : { why: "screen-share", detail: `${name} is capturing the screen` };
    }
    held.end();
    return found;
  };

  const fromPulse = async (
    outputs: PulseOutput[],
    clients: Array<{ index: number; properties?: Record<string, string> }>,
    sources: Array<{ index: number; name?: string; monitor_of_sink?: unknown }>,
  ) => {
    const clientPid = new Map(
      clients.map((c) => [c.index, Number(c.properties?.["pipewire.sec.pid"] ?? c.properties?.["application.process.id"] ?? 0)]),
    );
    const monitors = new Set(
      sources
        .filter((s) => s.name?.endsWith(".monitor") || (s.monitor_of_sink != null && s.monitor_of_sink !== "n/a"))
        .map((s) => s.index),
    );
    held.begin();
    let found: Busy | null = null;
    for (const output of outputs) {
      if (found) continue;
      const p = output.properties ?? {};
      // Recording what plays (a sink's monitor) is not a microphone.
      if (monitors.has(Number(output.source))) continue;
      const pid = Number(p["application.process.id"] ?? clientPid.get(Number(output.client)) ?? 0);
      if (pid > 0 && isOwn(pid)) continue;
      if (pid <= 0 && ownMediaOpen()) continue;
      const name = p["application.name"] ?? "an app";
      if (pid > 0 && (await listener(`pa:${pid}:${output.index}`, pid))) {
        once(`user-occupied.listener:${name}`, { pid, name });
        continue;
      }
      found = { why: "call", detail: `${name} is using the microphone` };
    }
    held.end();
    return found;
  };

  const desktop = socket ? "hyprland" : pureX11() ? "x11" : "wayland";
  return {
    get source() {
      return `${desktop}+${pipewire === false ? "pulse" : "pipewire"}`;
    },
    async read() {
      return (await fullscreen()) ?? (await captures());
    },
    close() {
      closed = true;
      void x11?.then((reader) => reader?.close()).catch(() => undefined);
    },
  };
};

// ─── Windows ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const windowsProbe = async (log: Log, ownRootPid: () => number, isOwnExtra: (pid: number) => boolean, ownMediaOpen: () => boolean): Promise<Probe> => {
  const { dlopen, FFIType, ptr, read, CFunction } = await import("bun:ffi");
  const ole32 = dlopen("ole32.dll", {
    CoInitializeEx: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    CoUninitialize: { args: [], returns: FFIType.void },
    CoCreateInstance: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  });
  const shell32 = dlopen("shell32.dll", { SHQueryUserNotificationState: { args: [FFIType.ptr], returns: FFIType.i32 } });
  const user32 = dlopen("user32.dll", {
    GetForegroundWindow: { args: [], returns: FFIType.ptr },
    GetWindowThreadProcessId: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u32 },
    GetTopWindow: { args: [FFIType.ptr], returns: FFIType.ptr },
    GetWindow: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.ptr },
    GetShellWindow: { args: [], returns: FFIType.ptr },
    IsWindowVisible: { args: [FFIType.ptr], returns: FFIType.i32 },
    IsIconic: { args: [FFIType.ptr], returns: FFIType.i32 },
    GetWindowRect: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    MonitorFromWindow: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.ptr },
    GetMonitorInfoW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  });
  const dwmapi = dlopen("dwmapi.dll", {
    DwmGetWindowAttribute: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  });

  // The window that fills a monitor: the front-most visible, uncloaked top-level window whose rectangle is its
  // monitor's. The foreground window can be a toast or the shell's flyout while a full-screen app sits under it.
  const fullScreenWindowPid = (): number | null => {
    const shell = user32.symbols.GetShellWindow();
    const rect = new Int32Array(4);
    const info = new Int32Array(10);
    const cloaked = new Uint32Array(1);
    let window = user32.symbols.GetTopWindow(null);
    for (let i = 0; window && i < 4096; i++, window = user32.symbols.GetWindow(window, 2)) {
      if (window === shell || !user32.symbols.IsWindowVisible(window) || user32.symbols.IsIconic(window)) continue;
      cloaked[0] = 0;
      if (dwmapi.symbols.DwmGetWindowAttribute(window, 14, ptr(cloaked), 4) === 0 && cloaked[0]) continue;
      if (!user32.symbols.GetWindowRect(window, ptr(rect))) continue;
      const monitor = user32.symbols.MonitorFromWindow(window, 0);
      if (!monitor) continue;
      info[0] = 40;
      if (!user32.symbols.GetMonitorInfoW(monitor, ptr(info))) continue;
      // MONITORINFO { cbSize; RECT rcMonitor; RECT rcWork; dwFlags }
      if (rect[0]! > info[1]! || rect[1]! > info[2]! || rect[2]! < info[3]! || rect[3]! < info[4]!) continue;
      const pid = new Uint32Array(1);
      user32.symbols.GetWindowThreadProcessId(window, ptr(pid));
      if (pid[0]) return pid[0];
    }
    return null;
  };
  const kernel32 = dlopen("kernel32.dll", {
    CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.ptr },
    Process32FirstW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    Process32NextW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
    QueryFullProcessImageNameW: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
  });
  const advapi32 = dlopen("advapi32.dll", {
    RegOpenKeyExW: { args: [FFIType.i64, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    RegEnumKeyExW: {
      args: [FFIType.i64, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    RegQueryValueExW: { args: [FFIType.i64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    RegCloseKey: { args: [FFIType.i64], returns: FFIType.i32 },
  });

  // HKEY_CURRENT_USER, sign-extended as Windows defines it.
  const HKCU = -2147483647n;
  const KEY_READ = 0x20019;
  const STORE = "Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore";
  const QUNS = ["", "not-present", "busy", "d3d-full-screen", "presentation", "accepts-notifications", "quiet-time", "app"];

  type Proc = { pid: number; parent: number; exe: string };
  let tree: { at: number; procs: Proc[]; own: Set<number> } | null = null;
  const held = new HeldSince();
  const noted = new Set<string>();

  const snapshot = (): Proc[] => {
    const handle = kernel32.symbols.CreateToolhelp32Snapshot(2, 0);
    if (!handle || handle > Number.MAX_SAFE_INTEGER) return [];
    // PROCESSENTRY32W: dwSize@0, th32ProcessID@8, th32ParentProcessID@32, szExeFile[260]@44; 568 bytes on x64.
    const entry = new Uint8Array(568);
    const view = new DataView(entry.buffer);
    view.setUint32(0, 568, true);
    const procs: Proc[] = [];
    try {
      for (let ok = kernel32.symbols.Process32FirstW(handle, ptr(entry)); ok; ok = kernel32.symbols.Process32NextW(handle, ptr(entry))) {
        const name = Buffer.from(entry.buffer, 44, 520).toString("utf16le");
        procs.push({ pid: view.getUint32(8, true), parent: view.getUint32(32, true), exe: name.slice(0, name.indexOf("\0")) });
      }
    } finally {
      kernel32.symbols.CloseHandle(handle);
    }
    return procs;
  };

  const ownTree = () => {
    if (tree && Date.now() - tree.at < OWN_TREE_TTL_MS) return tree;
    const procs = snapshot();
    const children = new Map<number, number[]>();
    for (const p of procs) if (p.pid !== p.parent) children.set(p.parent, [...(children.get(p.parent) ?? []), p.pid]);
    const own = new Set<number>([ownRootPid(), process.pid]);
    const queue = [...own];
    while (queue.length) for (const child of children.get(queue.pop()!) ?? []) if (!own.has(child)) own.add(child), queue.push(child);
    tree = { at: Date.now(), procs, own };
    return tree;
  };
  const isOwn = (pid: number) => ownTree().own.has(pid) || isOwnExtra(pid);

  const imagePath = (pid: number): string | null => {
    const handle = kernel32.symbols.OpenProcess(0x1000, 0, pid);
    if (!handle) return null;
    try {
      const buf = new Uint16Array(1024);
      const size = new Uint32Array([1024]);
      if (!kernel32.symbols.QueryFullProcessImageNameW(handle, 0, ptr(buf), ptr(size))) return null;
      return Buffer.from(buf.buffer, 0, size[0]! * 2).toString("utf16le");
    } finally {
      kernel32.symbols.CloseHandle(handle);
    }
  };

  const openKey = (parent: bigint, sub: string): bigint | null => {
    const out = new BigInt64Array(1);
    return advapi32.symbols.RegOpenKeyExW(parent, wideString(sub), 0, KEY_READ, ptr(out)) === 0 ? out[0]! : null;
  };
  const subkeys = (key: bigint): string[] => {
    const names: string[] = [];
    const name = new Uint16Array(512);
    const size = new Uint32Array(1);
    for (let i = 0; i < 4096; i++) {
      size[0] = name.length;
      if (advapi32.symbols.RegEnumKeyExW(key, i, ptr(name), ptr(size), null, null, null, null) !== 0) break;
      names.push(Buffer.from(name.buffer, 0, size[0]! * 2).toString("utf16le"));
    }
    return names;
  };
  const qword = (key: bigint, value: string): bigint | null => {
    const data = new BigUint64Array(1);
    const type = new Uint32Array(1);
    const size = new Uint32Array([8]);
    const status = advapi32.symbols.RegQueryValueExW(key, wideString(value), null, ptr(type), ptr(data), ptr(size));
    return status === 0 && type[0] === 11 ? data[0]! : null;
  };
  const fileTimeMs = (value: bigint) => Number(value / 10_000n) - 11_644_473_600_000;

  // Live microphone use, per process: every active audio session on a capture endpoint (WASAPI, the documented way;
  // render loopback isn't on a capture endpoint, so recording what plays doesn't count).
  const guid = (text: string) => {
    const hex = text.replace(/[{}-]/g, "");
    const b = Buffer.alloc(16);
    b.writeUInt32LE(parseInt(hex.slice(0, 8), 16), 0);
    b.writeUInt16LE(parseInt(hex.slice(8, 12), 16), 4);
    b.writeUInt16LE(parseInt(hex.slice(12, 16), 16), 6);
    for (let i = 0; i < 8; i++) b[8 + i] = parseInt(hex.slice(16 + i * 2, 18 + i * 2), 16);
    return b;
  };
  const CLSID_MMDeviceEnumerator = guid("BCDE0395-E52F-467C-8E3D-C4579291692E");
  const IID_IMMDeviceEnumerator = guid("A95664D2-9614-4F35-A746-DE8DB63617E6");
  const IID_IAudioSessionManager2 = guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
  const IID_IAudioSessionControl2 = guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D");
  type Arg = (typeof FFIType)[keyof typeof FFIType];
  const methods = new Map<string, ReturnType<typeof CFunction>>();
  // A COM method: slot `index` of the object's vtable, called with the object first.
  const com = (object: number, index: number, args: Arg[], values: unknown[]): number => {
    const fn = read.ptr(read.ptr(object as never, 0) as never, index * 8) as number;
    const key = `${fn}:${args.join(",")}`;
    let method = methods.get(key);
    if (!method) methods.set(key, (method = CFunction({ ptr: fn as never, args: [FFIType.ptr, ...args], returns: FFIType.i32 })));
    return (method as unknown as (...all: unknown[]) => number)(object, ...values);
  };
  const release = (object: number) => object && com(object, 2, [], []);
  const comReady = ole32.symbols.CoInitializeEx(null, 0);
  let enumerator = 0;
  const capturingPids = (): number[] | null => {
    const out = new BigUint64Array(1);
    if (!enumerator) {
      if (ole32.symbols.CoCreateInstance(ptr(CLSID_MMDeviceEnumerator), null, 0x17, ptr(IID_IMMDeviceEnumerator), ptr(out)) !== 0) return null;
      enumerator = Number(out[0]);
    }
    // EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE)
    if (com(enumerator, 3, [FFIType.u32, FFIType.u32, FFIType.ptr], [1, 1, ptr(out)]) !== 0) return null;
    const endpoints = Number(out[0]);
    const pids: number[] = [];
    try {
      const count = new Uint32Array(1);
      com(endpoints, 3, [FFIType.ptr], [ptr(count)]);
      for (let i = 0; i < count[0]!; i++) {
        if (com(endpoints, 4, [FFIType.u32, FFIType.ptr], [i, ptr(out)]) !== 0) continue;
        const device = Number(out[0]);
        try {
          if (com(device, 3, [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], [ptr(IID_IAudioSessionManager2), 0x17, null, ptr(out)]) !== 0) continue;
          const manager = Number(out[0]);
          try {
            if (com(manager, 5, [FFIType.ptr], [ptr(out)]) !== 0) continue;
            const sessions = Number(out[0]);
            try {
              const total = new Int32Array(1);
              com(sessions, 3, [FFIType.ptr], [ptr(total)]);
              for (let j = 0; j < total[0]!; j++) {
                if (com(sessions, 4, [FFIType.i32, FFIType.ptr], [j, ptr(out)]) !== 0) continue;
                const control = Number(out[0]);
                try {
                  if (com(control, 0, [FFIType.ptr, FFIType.ptr], [ptr(IID_IAudioSessionControl2), ptr(out)]) !== 0) continue;
                  const control2 = Number(out[0]);
                  try {
                    const state = new Int32Array(1);
                    const pid = new Uint32Array(1);
                    // GetState: 1 = AudioSessionStateActive. GetProcessId fails for a session shared by processes.
                    if (com(control2, 3, [FFIType.ptr], [ptr(state)]) === 0 && state[0] === 1 && com(control2, 14, [FFIType.ptr], [ptr(pid)]) === 0 && pid[0]) pids.push(pid[0]);
                  } finally {
                    release(control2);
                  }
                } finally {
                  release(control);
                }
              }
            } finally {
              release(sessions);
            }
          } finally {
            release(manager);
          }
        } finally {
          release(device);
        }
      }
    } finally {
      release(endpoints);
    }
    return pids;
  };

  // Who holds the microphone or camera: the records that light the tray's microphone icon. Some Windows builds
  // only write them when a capture ends, so they back up the live sessions above (and are all there is for cameras).
  type Holder = { capability: string; app: string; path: string | null; since: number };
  const holders = (): Holder[] => {
    const found: Holder[] = [];
    for (const capability of ["microphone", "webcam"]) {
      const store = openKey(HKCU, `${STORE}\\${capability}`);
      if (store === null) continue;
      try {
        const visit = (parent: bigint, name: string, nonPackaged: boolean) => {
          const key = openKey(parent, name);
          if (key === null) return;
          try {
            const start = qword(key, "LastUsedTimeStart");
            const stop = qword(key, "LastUsedTimeStop");
            if (start && stop === 0n) {
              const file = nonPackaged ? name.replaceAll("#", "\\") : null;
              found.push({ capability, app: file ? path.win32.basename(file) : name, path: file, since: fileTimeMs(start) });
            }
          } finally {
            advapi32.symbols.RegCloseKey(key);
          }
        };
        for (const name of subkeys(store)) {
          if (name === "NonPackaged") {
            const nonPackaged = openKey(store, name);
            if (nonPackaged === null) continue;
            try {
              for (const app of subkeys(nonPackaged)) visit(nonPackaged, app, true);
            } finally {
              advapi32.symbols.RegCloseKey(nonPackaged);
            }
          } else visit(store, name, false);
        }
      } finally {
        advapi32.symbols.RegCloseKey(store);
      }
    }
    return found;
  };

  const fullscreen = (): Busy | null => {
    const state = new Int32Array(1);
    if (shell32.symbols.SHQueryUserNotificationState(ptr(state)) !== 0) return null;
    const quns = QUNS[state[0]!] ?? `state-${state[0]}`;
    if (quns === "presentation") return { why: "presentation", detail: "presentation mode is on" };
    if (quns !== "busy" && quns !== "d3d-full-screen" && quns !== "app") return null;
    const pid = new Uint32Array([fullScreenWindowPid() ?? 0]);
    if (!pid[0]) {
      const window = user32.symbols.GetForegroundWindow();
      if (window) user32.symbols.GetWindowThreadProcessId(window, ptr(pid));
    }
    if (pid[0] && isOwn(pid[0])) return null;
    const exe = pid[0] ? (imagePath(pid[0]) ?? "") : "";
    const detail = `${exe ? path.win32.basename(exe) : "an app"} is full screen (${quns})`;
    return { why: quns === "d3d-full-screen" ? "game" : "fullscreen", detail };
  };

  const captures = (): Busy | null => {
    held.begin();
    let found: Busy | null = null;
    let live: number[] | null = null;
    try {
      live = capturingPids();
    } catch (error) {
      if (!noted.has("sessions")) noted.add("sessions"), log("user-occupied.sessions-unavailable", { message: error instanceof Error ? error.message : String(error) });
    }
    for (const pid of live ?? []) {
      if (found) break;
      if (isOwn(pid)) continue;
      const app = ownTree().procs.find((p) => p.pid === pid)?.exe ?? `pid ${pid}`;
      if (held.held(`session:${pid}`) >= LISTENER_MS) {
        if (!noted.has(`listener:${app}`)) noted.add(`listener:${app}`), log("user-occupied.listener", { app, capability: "microphone" });
        continue;
      }
      found = { why: "call", detail: `${app} is using the microphone` };
    }
    for (const holder of found ? [] : holders()) {
      if (found) break;
      const what = holder.capability === "webcam" ? "camera" : "microphone";
      if (holder.path) {
        // Unpackaged apps are recorded by path: match it to the processes running that file, Stella's own or not.
        const { procs, own } = ownTree();
        const base = holder.app.toLowerCase();
        const running = procs.filter((p) => p.exe.toLowerCase() === base && imagePath(p.pid)?.toLowerCase() === holder.path!.toLowerCase());
        if (running.length === 0) continue;
        const mine = running.filter((p) => own.has(p.pid) || isOwnExtra(p.pid));
        if (mine.length === running.length) continue;
        if (mine.length && ownMediaOpen()) continue;
      }
      if (held.held(`${holder.capability}:${holder.path ?? holder.app}`, holder.since) >= LISTENER_MS) {
        const key = `listener:${holder.app}`;
        if (!noted.has(key)) noted.add(key), log("user-occupied.listener", { app: holder.app, capability: holder.capability });
        continue;
      }
      found = { why: "call", detail: `${holder.app} is using the ${what}` };
    }
    held.end();
    return found;
  };

  return {
    source: "windows",
    debug() {
      const state = new Int32Array(1);
      const hr = shell32.symbols.SHQueryUserNotificationState(ptr(state));
      const window = user32.symbols.GetForegroundWindow();
      const pid = new Uint32Array(1);
      if (window) user32.symbols.GetWindowThreadProcessId(window, ptr(pid));
      return {
        quns: hr === 0 ? `${state[0]} ${QUNS[state[0]!] ?? "?"}` : `hr ${hr}`,
        foreground: pid[0] ? { pid: pid[0], own: isOwn(pid[0]), exe: imagePath(pid[0]) } : null,
        fullScreenWindowPid: fullScreenWindowPid(),
        holders: holders(),
        capturing: capturingPids(),
      };
    },
    async read() {
      return fullscreen() ?? captures();
    },
    close() {
      try {
        if (enumerator) release(enumerator);
        enumerator = 0;
        if (comReady === 0 || comReady === 1) ole32.symbols.CoUninitialize();
      } catch {}
      for (const lib of [ole32, shell32, user32, dwmapi, kernel32, advapi32]) lib.close();
    },
  };
};

// ─── macOS ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const macProbe = async (log: Log, isOwnBy: (parent: (pid: number) => number | null) => (pid: number) => boolean, ownMediaOpen: () => boolean): Promise<Probe> => {
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const cf = dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", {
    CFArrayGetCount: { args: [FFIType.ptr], returns: FFIType.i64 },
    CFArrayGetValueAtIndex: { args: [FFIType.ptr, FFIType.i64], returns: FFIType.ptr },
    CFDictionaryGetValue: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
    CFNumberGetValue: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.u8 },
    CFStringCreateWithCString: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.ptr },
    CFStringGetCString: { args: [FFIType.ptr, FFIType.ptr, FFIType.i64, FFIType.u32], returns: FFIType.u8 },
    CFRelease: { args: [FFIType.ptr], returns: FFIType.void },
  });
  const cg = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", {
    CGWindowListCopyWindowInfo: { args: [FFIType.u32, FFIType.u32], returns: FFIType.ptr },
    CGRectMakeWithDictionaryRepresentation: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u8 },
    CGGetDisplaysWithPoint: { args: [FFIType.f64, FFIType.f64, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    CGDisplayPixelsWide: { args: [FFIType.u32], returns: FFIType.u64 },
    CGDisplayPixelsHigh: { args: [FFIType.u32], returns: FFIType.u64 },
    CGDisplayIsCaptured: { args: [FFIType.u32], returns: FFIType.u32 },
    CGGetActiveDisplayList: { args: [FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  });
  const audio = dlopen("/System/Library/Frameworks/CoreAudio.framework/CoreAudio", {
    AudioObjectGetPropertyDataSize: { args: [FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    AudioObjectGetPropertyData: { args: [FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  });
  const cmio = dlopen("/System/Library/Frameworks/CoreMediaIO.framework/CoreMediaIO", {
    CMIOObjectGetPropertyDataSize: { args: [FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    CMIOObjectGetPropertyData: {
      args: [FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
  });
  const libc = dlopen("/usr/lib/libSystem.B.dylib", {
    proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    proc_name: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  });

  const UTF8 = 0x08000100;
  const keys = new Map<string, number>();
  const key = (name: string) => {
    let value = keys.get(name);
    if (!value) keys.set(name, (value = cf.symbols.CFStringCreateWithCString(null, ptr(cString(name)), UTF8) as number));
    return value;
  };
  const number = (dict: number, name: string) => {
    const value = cf.symbols.CFDictionaryGetValue(dict as never, key(name) as never);
    if (!value) return null;
    const out = new Float64Array(1);
    // kCFNumberDoubleType = 13
    return cf.symbols.CFNumberGetValue(value, 13, ptr(out)) ? out[0]! : null;
  };
  const text = (dict: number, name: string) => {
    const value = cf.symbols.CFDictionaryGetValue(dict as never, key(name) as never);
    if (!value) return null;
    const buf = new Uint8Array(512);
    return cf.symbols.CFStringGetCString(value, ptr(buf), buf.length, UTF8) ? Buffer.from(buf).toString("utf8").replace(/\0.*$/s, "") : null;
  };

  // proc_bsdinfo (PROC_PIDTBSDINFO = 3, 136 bytes): pbi_ppid at 16.
  const bsd = new Uint8Array(136);
  const parent = (pid: number) => {
    if (libc.symbols.proc_pidinfo(pid, 3, 0, ptr(bsd), bsd.length) !== bsd.length) return null;
    return new DataView(bsd.buffer).getUint32(16, true);
  };
  const isOwn = isOwnBy(parent);
  const procName = (pid: number) => {
    const buf = new Uint8Array(256);
    const len = libc.symbols.proc_name(pid, ptr(buf), buf.length);
    return len > 0 ? Buffer.from(buf.subarray(0, len)).toString("utf8") : `pid ${pid}`;
  };

  const displaysAt = (x: number, y: number) => {
    const ids = new Uint32Array(4);
    const count = new Uint32Array(1);
    if (cg.symbols.CGGetDisplaysWithPoint(x, y, ids.length, ptr(ids), ptr(count)) !== 0) return [];
    return Array.from(ids.subarray(0, count[0]!));
  };

  // A display's bounds in global points, found by asking which display holds a point (CGDisplayBounds returns a struct,
  // which bun:ffi can't take back). About 70 cheap calls, kept a while per display.
  const boundsCache = new Map<number, { at: number; x: number; y: number; w: number; h: number }>();
  const displayBounds = (id: number, x: number, y: number) => {
    const cached = boundsCache.get(id);
    if (cached && Date.now() - cached.at < 10_000 && x >= cached.x && x < cached.x + cached.w && y >= cached.y && y < cached.y + cached.h) return cached;
    const on = (px: number, py: number) => displaysAt(px, py).includes(id);
    const last = (from: number, toward: number, test: (v: number) => boolean) => {
      let [inside, outside] = [from, toward];
      if (test(outside)) return outside;
      while (Math.abs(outside - inside) > 1) {
        const mid = Math.trunc((inside + outside) / 2);
        if (test(mid)) inside = mid;
        else outside = mid;
      }
      return inside;
    };
    const [cx, cy] = [Math.floor(x), Math.floor(y)];
    const left = last(cx, cx - 100_000, (v) => on(v, cy));
    const right = last(cx, cx + 100_000, (v) => on(v, cy)) + 1;
    const top = last(cy, cy - 100_000, (v) => on(cx, v));
    const bottom = last(cy, cy + 100_000, (v) => on(cx, v)) + 1;
    const found = { at: Date.now(), x: left, y: top, w: right - left, h: bottom - top };
    boundsCache.set(id, found);
    return found;
  };

  const fullscreen = (): Busy | null => {
    const ids = new Uint32Array(16);
    const count = new Uint32Array(1);
    if (cg.symbols.CGGetActiveDisplayList(ids.length, ptr(ids), ptr(count)) === 0) {
      for (const id of ids.subarray(0, count[0]!)) if (cg.symbols.CGDisplayIsCaptured(id)) return { why: "game", detail: "a display is captured by an app" };
    }
    // On-screen windows, front to back, without the desktop. Bounds, layer and owner need no Screen Recording permission.
    const list = cg.symbols.CGWindowListCopyWindowInfo(1 | 16, 0);
    if (!list) return null;
    const rect = new Float64Array(4);
    // The menu bar's status items (layer 25: the clock, Control Center, app extras) seen so far. A full-screen Space
    // hides them; the bar itself (layer 24) stays drawn as a black band over the camera housing on notched displays.
    const strips: Array<{ x: number; y: number }> = [];
    let front = 0;
    try {
      const total = Number(cf.symbols.CFArrayGetCount(list));
      for (let i = 0; i < total; i++) {
        const window = cf.symbols.CFArrayGetValueAtIndex(list, i) as number;
        if (!window) continue;
        const layer = number(window, "kCGWindowLayer");
        if (layer !== 0 && layer !== 25) continue;
        if ((number(window, "kCGWindowAlpha") ?? 1) <= 0) continue;
        const bounds = cf.symbols.CFDictionaryGetValue(window as never, key("kCGWindowBounds") as never);
        if (!bounds || !cg.symbols.CGRectMakeWithDictionaryRepresentation(bounds, ptr(rect))) continue;
        const [x, y, w, h] = Array.from(rect, Math.round) as [number, number, number, number];
        if (layer !== 0) {
          if (h > 0 && h <= 64) strips.push({ x, y });
          continue;
        }
        if (w < 64 || h < 64) continue;
        // The front-most ordinary window's app is the active one: only its windows count (a full-screen app may put
        // a toolbar window over its content), and never when it is Stella.
        const pid = number(window, "kCGWindowOwnerPID") ?? 0;
        if (!front) {
          if (pid > 0 && isOwn(pid)) return null;
          front = pid || -1;
        }
        if (pid !== front) continue;
        const [id] = displaysAt(x + w / 2, y + h / 2);
        if (id === undefined) continue;
        const d = displayBounds(id, x + w / 2, y + h / 2);
        const name = text(window, "kCGWindowOwnerName") ?? procName(pid);
        if (x === d.x && y === d.y && w === d.w && h === d.h) return { why: "fullscreen", detail: `${name} covers the display` };
        // Native full screen on a display with a camera housing keeps out of the strip under it; tell it from a
        // window zoomed to fill by the menu bar, which a full-screen Space hides.
        const menuBar = strips.some((s) => s.y === d.y && s.x >= d.x && s.x < d.x + d.w);
        if (!menuBar && x === d.x && w === d.w && y + h === d.y + d.h && y - d.y <= 64) return { why: "fullscreen", detail: `${name} is full screen` };
      }
    } finally {
      cf.symbols.CFRelease(list);
    }
    return null;
  };

  const GLOBAL = fourCC("glob");
  const address = (selector: string, scope = GLOBAL) => new Uint32Array([fourCC(selector), scope, 0]);
  const u32List = (get: typeof audio.symbols, object: number, addr: Uint32Array) => {
    const size = new Uint32Array(1);
    if (get.AudioObjectGetPropertyDataSize(object, ptr(addr), 0, null, ptr(size)) !== 0 || !size[0]) return [];
    const out = new Uint32Array(size[0] / 4);
    if (get.AudioObjectGetPropertyData(object, ptr(addr), 0, null, ptr(size), ptr(out)) !== 0) return [];
    return Array.from(out.subarray(0, size[0] / 4));
  };
  const u32Value = (object: number, addr: Uint32Array) => {
    const size = new Uint32Array([4]);
    const out = new Uint32Array(1);
    return audio.symbols.AudioObjectGetPropertyData(object, ptr(addr), 0, null, ptr(size), ptr(out)) === 0 ? out[0]! : null;
  };
  const cmioList = (addr: Uint32Array) => {
    const size = new Uint32Array(1);
    if (cmio.symbols.CMIOObjectGetPropertyDataSize(1, ptr(addr), 0, null, ptr(size)) !== 0 || !size[0]) return [];
    const out = new Uint32Array(size[0] / 4);
    const used = new Uint32Array(1);
    if (cmio.symbols.CMIOObjectGetPropertyData(1, ptr(addr), 0, null, size[0], ptr(used), ptr(out)) !== 0) return [];
    return Array.from(out.subarray(0, used[0]! / 4));
  };
  const cmioValue = (object: number, addr: Uint32Array) => {
    const out = new Uint32Array(1);
    const used = new Uint32Array(1);
    return cmio.symbols.CMIOObjectGetPropertyData(object, ptr(addr), 0, null, 4, ptr(used), ptr(out)) === 0 ? out[0]! : null;
  };

  const held = new HeldSince();
  const noted = new Set<string>();
  let perProcess: boolean | null = null;

  const microphone = (): Busy | null => {
    // macOS 14+: each process's own input state (kAudioHardwarePropertyProcessObjectList → kAudioProcessPropertyIsRunningInput).
    const processes = perProcess === false ? [] : u32List(audio.symbols, 1, address("prs#"));
    if (perProcess === null) perProcess = processes.length > 0;
    if (perProcess) {
      for (const object of processes) {
        if (u32Value(object, address("piri")) !== 1) continue;
        const pid = u32Value(object, address("ppid")) ?? 0;
        if (pid > 0 && isOwn(pid)) continue;
        const name = pid > 0 ? procName(pid) : "an app";
        if (held.held(`mic:${pid}`) >= LISTENER_MS) {
          if (!noted.has(name)) noted.add(name), log("user-occupied.listener", { app: name });
          continue;
        }
        return { why: "call", detail: `${name} is using the microphone` };
      }
      return null;
    }
    // Older macOS: only whether an input device runs, so Stella's own open microphone settles it.
    if (ownMediaOpen()) return null;
    const INPUT = fourCC("inpt");
    for (const device of u32List(audio.symbols, 1, address("dev#"))) {
      const size = new Uint32Array(1);
      if (audio.symbols.AudioObjectGetPropertyDataSize(device, ptr(address("stm#", INPUT)), 0, null, ptr(size)) !== 0 || !size[0]) continue;
      if (u32Value(device, address("gone")) !== 1) continue;
      if (held.held(`dev:${device}`) >= LISTENER_MS) continue;
      return { why: "call", detail: "the microphone is in use" };
    }
    return null;
  };

  const camera = (): Busy | null => {
    if (ownMediaOpen()) return null;
    for (const device of cmioList(address("dev#"))) {
      if (cmioValue(device, address("gone")) === 1) return { why: "call", detail: "the camera is in use" };
    }
    return null;
  };

  const dump = () => {
    const list = cg.symbols.CGWindowListCopyWindowInfo(1 | 16, 0);
    if (!list) return [];
    const rect = new Float64Array(4);
    const rows: string[] = [];
    try {
      const total = Math.min(30, Number(cf.symbols.CFArrayGetCount(list)));
      for (let i = 0; i < total; i++) {
        const window = cf.symbols.CFArrayGetValueAtIndex(list, i) as number;
        const bounds = cf.symbols.CFDictionaryGetValue(window as never, key("kCGWindowBounds") as never);
        if (bounds) cg.symbols.CGRectMakeWithDictionaryRepresentation(bounds, ptr(rect));
        rows.push(`layer ${number(window, "kCGWindowLayer")} pid ${number(window, "kCGWindowOwnerPID")} ${text(window, "kCGWindowOwnerName")} [${Array.from(rect).join(",")}]`);
      }
    } finally {
      cf.symbols.CFRelease(list);
    }
    const ids = new Uint32Array(16);
    const count = new Uint32Array(1);
    cg.symbols.CGGetActiveDisplayList(ids.length, ptr(ids), ptr(count));
    for (const id of ids.subarray(0, count[0]!)) rows.push(`display ${id} pixelsWide ${cg.symbols.CGDisplayPixelsWide(id)} high ${cg.symbols.CGDisplayPixelsHigh(id)}`);
    return rows;
  };

  return {
    source: "macos",
    debug: () => ({ windows: dump(), bounds: [...boundsCache.entries()] }),
    async read() {
      const fs = fullscreen();
      if (fs) return fs;
      held.begin();
      try {
        return microphone() ?? camera();
      } finally {
        held.end();
      }
    },
    close() {
      for (const value of keys.values()) cf.symbols.CFRelease(value as never);
      keys.clear();
      for (const lib of [cf, cg, audio, cmio, libc]) lib.close();
    },
  };
};

// ─── Shared ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export const createUserOccupied = (log: Log, options: UserOccupiedOptions = {}): UserOccupied => {
  const ownRootPid = options.ownRootPid ?? enginePid;
  const isOwnExtra = options.isOwnPid ?? (() => false);
  const ownMediaOpen = () => {
    try {
      return options.ownMediaOpen?.() === true;
    } catch {
      return false;
    }
  };
  const ownBy = (parent: (pid: number) => number | null) => (pid: number) => {
    const root = ownRootPid();
    if (pid === root || pid === process.pid || isOwnExtra(pid)) return true;
    return ancestry(pid, parent).includes(root);
  };

  let disposed = false;
  let probe: Promise<Probe | null> | null = null;
  let inflight: Promise<UserOccupiedReading> | null = null;
  let last: string | undefined;
  const unknown = new Set<string>();
  const once = (why: string, data: Record<string, unknown> = {}) => {
    if (unknown.has(why)) return;
    unknown.add(why);
    log("user-occupied.unknown", { why, platform: process.platform, ...data });
  };

  const load = () =>
    (probe ??= (async () => {
      try {
        if (hostRunsInEngine()) {
          once("no bun:ffi on the engine's VM");
          return null;
        }
        const made =
          process.platform === "win32"
            ? await windowsProbe(log, ownRootPid, isOwnExtra, ownMediaOpen)
            : process.platform === "darwin"
              ? await macProbe(log, ownBy, ownMediaOpen)
              : process.platform === "linux"
                ? linuxProbe(log, ownBy(linuxParent), ownMediaOpen)
                : null;
        if (!made) once("no signals on this OS");
        if (made && disposed) made.close();
        return made && !disposed ? made : null;
      } catch (error) {
        once("probe failed to load", { message: error instanceof Error ? error.message : String(error) });
        return null;
      }
    })());

  const readOnce = async (): Promise<UserOccupiedReading> => {
    const loaded = disposed ? null : await load();
    if (!loaded || disposed) return { occupied: false, source: "none" };
    try {
      const busy = await loaded.read();
      return busy ? { occupied: true, ...busy, source: loaded.source } : { occupied: false, source: loaded.source };
    } catch (error) {
      once("read failed", { message: error instanceof Error ? error.message : String(error) });
      return { occupied: false, source: loaded.source };
    }
  };

  return {
    read() {
      inflight ??= readOnce()
        .catch((): UserOccupiedReading => ({ occupied: false, source: "none" }))
        .then((reading) => {
          const summary = reading.occupied ? `${reading.why}: ${reading.detail}` : "free";
          if (summary !== last) {
            last = summary;
            log("user-occupied.changed", { ...reading });
          }
          return reading;
        })
        .finally(() => {
          inflight = null;
        });
      return inflight;
    },
    async debug() {
      const loaded = await load();
      try {
        return loaded?.debug?.() ?? null;
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      void probe?.then((loaded) => loaded?.close()).catch(() => undefined);
    },
  };
};