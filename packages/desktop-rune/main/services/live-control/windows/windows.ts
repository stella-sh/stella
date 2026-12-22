import { dlopen, FFIType as F, ptr, type Pointer } from 'bun:ffi';
import type { LiveRect } from '@stella/contracts/desktop/live-control';
import { appNamed } from './apps.js';
import { wideAt } from './com.js';

/** The windows on screen and what they belong to, in physical pixels. The process that uses this must be per-monitor DPI aware. */
const user32 = dlopen('user32.dll', {
  SetProcessDpiAwarenessContext: { args: [F.i64], returns: F.i32 },
  GetForegroundWindow: { args: [], returns: F.ptr },
  GetTopWindow: { args: [F.ptr], returns: F.ptr },
  GetWindow: { args: [F.ptr, F.u32], returns: F.ptr },
  GetAncestor: { args: [F.ptr, F.u32], returns: F.ptr },
  FindWindowExW: { args: [F.ptr, F.ptr, F.ptr, F.ptr], returns: F.ptr },
  IsWindow: { args: [F.ptr], returns: F.i32 },
  IsWindowVisible: { args: [F.ptr], returns: F.i32 },
  IsIconic: { args: [F.ptr], returns: F.i32 },
  GetWindowRect: { args: [F.ptr, F.ptr], returns: F.i32 },
  GetWindowTextW: { args: [F.ptr, F.ptr, F.i32], returns: F.i32 },
  GetClassNameW: { args: [F.ptr, F.ptr, F.i32], returns: F.i32 },
  GetWindowLongPtrW: { args: [F.ptr, F.i32], returns: F.i64 },
  GetWindowThreadProcessId: { args: [F.ptr, F.ptr], returns: F.u32 },
}).symbols;
const dwmapi = dlopen('dwmapi.dll', { DwmGetWindowAttribute: { args: [F.ptr, F.u32, F.ptr, F.u32], returns: F.i32 } }).symbols;
const kernel32 = dlopen('kernel32.dll', {
  OpenProcess: { args: [F.u32, F.i32, F.u32], returns: F.ptr },
  CloseHandle: { args: [F.ptr], returns: F.i32 },
  QueryFullProcessImageNameW: { args: [F.ptr, F.u32, F.ptr, F.ptr], returns: F.i32 },
  GetApplicationUserModelId: { args: [F.ptr, F.ptr, F.ptr], returns: F.i32 },
  GetCurrentProcess: { args: [], returns: F.ptr },
}).symbols;
const advapi32 = dlopen('advapi32.dll', {
  OpenProcessToken: { args: [F.ptr, F.u32, F.ptr], returns: F.i32 },
  GetTokenInformation: { args: [F.ptr, F.u32, F.ptr, F.u32, F.ptr], returns: F.i32 },
}).symbols;
const version = dlopen('version.dll', {
  GetFileVersionInfoSizeW: { args: [F.ptr, F.ptr], returns: F.u32 },
  GetFileVersionInfoW: { args: [F.ptr, F.u32, F.u32, F.ptr], returns: F.i32 },
  VerQueryValueW: { args: [F.ptr, F.ptr, F.ptr, F.ptr], returns: F.i32 },
}).symbols;

const PER_MONITOR_V2 = -4n;
export const useRealPixels = () => void user32.SetProcessDpiAwarenessContext(PER_MONITOR_V2);

export type AppWindow = {
  hwnd: number;
  /** The process whose app this is: a Store app's own, not the frame Windows puts around it. */
  pid: number;
  appName: string;
  /** Which program, as one short word: its file name. */
  app: string;
  title: string;
  frame: LiveRect;
  active: boolean;
};

const text = new Uint16Array(1024);
/** What was just written into `text`. Its address alone would let it be collected. */
const written = (length?: number): string => wideAt(ptr(text), length);
const NEXT = 2;
const OWNER = 4;
const ROOT = 2;
const EX_STYLE = -20;
const TOPMOST = 0x8;
const TOOL_WINDOW = 0x80;
const NO_ACTIVATE = 0x0800_0000;
const CLOAKED = 14;
const FRAME_BOUNDS = 9;

const zeroed = (value: string) => new Uint8Array(Buffer.from(`${value}\0`, 'utf16le'));
export const classOf = (hwnd: number): string => written(user32.GetClassNameW(hwnd as Pointer, text, 256));
export const titleOf = (hwnd: number): string => written(user32.GetWindowTextW(hwnd as Pointer, text, 1024));
const dword = new Uint32Array(2);
const ownerPid = (hwnd: number): number => {
  dword[0] = 0;
  user32.GetWindowThreadProcessId(hwnd as Pointer, ptr(dword));
  return dword[0]!;
};
const cloaked = (hwnd: number): boolean => {
  dword[0] = 0;
  return dwmapi.DwmGetWindowAttribute(hwnd as Pointer, CLOAKED, ptr(dword), 4) === 0 && dword[0] !== 0;
};
const rect = new Int32Array(4);
export function frameOf(hwnd: number): LiveRect {
  if (dwmapi.DwmGetWindowAttribute(hwnd as Pointer, FRAME_BOUNDS, ptr(rect), 16) !== 0 && !user32.GetWindowRect(hwnd as Pointer, ptr(rect))) rect.fill(0);
  return { x: rect[0]!, y: rect[1]!, width: rect[2]! - rect[0]!, height: rect[3]! - rect[1]! };
}
/** The whole window including the invisible edge Windows adds for resizing: where its own picture starts. */
export function outerFrameOf(hwnd: number): LiveRect {
  user32.GetWindowRect(hwnd as Pointer, ptr(rect));
  return { x: rect[0]!, y: rect[1]!, width: rect[2]! - rect[0]!, height: rect[3]! - rect[1]! };
}
const shown = (hwnd: number) => !!user32.IsWindowVisible(hwnd as Pointer) && !user32.IsIconic(hwnd as Pointer) && !cloaked(hwnd);
export const exists = (hwnd: number) => !!user32.IsWindow(hwnd as Pointer);
export const minimized = (hwnd: number) => !!user32.IsIconic(hwnd as Pointer);
export const rootOf = (hwnd: number): number => Number(user32.GetAncestor(hwnd as Pointer, ROOT) ?? 0);
export const ownerOf = (hwnd: number): number => Number(user32.GetWindow(hwnd as Pointer, OWNER) ?? 0);
export const foreground = (): number => Number(user32.GetForegroundWindow() ?? 0);

function* topLevel(): Generator<number> {
  let hwnd = Number(user32.GetTopWindow(null) ?? 0);
  for (let i = 0; hwnd && i < 4096; i++) {
    yield hwnd;
    hwnd = Number(user32.GetWindow(hwnd as Pointer, NEXT) ?? 0);
  }
}

// ---- Which app ----

type Program = { path: string; exe: string; name: string; elevated: boolean };
const programs = new Map<number, Program>();
const QUERY = 0x1000;
const TOKEN_QUERY = 8;
const TOKEN_ELEVATION = 20;

const elevated = (process: Pointer): boolean => {
  const token = new BigUint64Array(1);
  if (!advapi32.OpenProcessToken(process, TOKEN_QUERY, ptr(token))) return false;
  dword.fill(0);
  advapi32.GetTokenInformation(Number(token[0]) as Pointer, TOKEN_ELEVATION, ptr(dword), 4, new Uint32Array(1));
  kernel32.CloseHandle(Number(token[0]) as Pointer);
  return dword[0] !== 0;
};
const selfElevated = elevated(kernel32.GetCurrentProcess() as Pointer);

/** What the program calls itself, from its version details. */
function described(path: string): string {
  const file = zeroed(path);
  const size = version.GetFileVersionInfoSizeW(file, null);
  if (!size) return '';
  const info = new Uint8Array(size);
  if (!version.GetFileVersionInfoW(file, 0, size, ptr(info))) return '';
  const at = new BigUint64Array(1);
  const length = new Uint32Array(1);
  if (!version.VerQueryValueW(ptr(info), zeroed('\\VarFileInfo\\Translation'), ptr(at), ptr(length)) || !length[0]) return '';
  const start = Number(at[0]!) - ptr(info);
  const view = new DataView(info.buffer);
  const codes = [view.getUint16(start, true), view.getUint16(start + 2, true)].map((code) => code.toString(16).padStart(4, '0')).join('');
  if (!version.VerQueryValueW(ptr(info), zeroed(`\\StringFileInfo\\${codes}\\FileDescription`), ptr(at), ptr(length)) || !length[0]) return '';
  return wideAt(Number(at[0])).trim();
}

export function programOf(pid: number): Program {
  const known = programs.get(pid);
  if (known) return known;
  const program: Program = { path: '', exe: '', name: '', elevated: false };
  const process = kernel32.OpenProcess(QUERY, 0, pid) as Pointer | null;
  if (process) {
    dword[0] = 1024;
    if (kernel32.QueryFullProcessImageNameW(process, 0, text, ptr(dword))) program.path = written(dword[0]);
    program.exe = (program.path.split('\\').pop() ?? '').replace(/\.exe$/iu, '');
    dword[0] = 512;
    const store = kernel32.GetApplicationUserModelId(process, ptr(dword), text) === 0 ? written() : '';
    program.elevated = !selfElevated && elevated(process);
    kernel32.CloseHandle(process);
    program.name = (store && appNamed(store)) || described(program.path).replace(/\.exe$/iu, '') || program.exe;
  }
  if (programs.size > 400) programs.clear();
  programs.set(pid, program);
  return program;
}

// ---- Windows a person would call windows ----

const SHELL = /^(?:Progman|WorkerW|Shell_TrayWnd|Shell_SecondaryTrayWnd|Windows\.UI\.Core\.CoreWindow|XamlExplorerHostIslandWindow|TopLevelWindowForOverflowXamlIsland|ForegroundStaging|MultitaskingViewFrame|EdgeUiInputTopWndClass|Windows\.Internal\.Shell.*)$/u;
const STORE_FRAME = 'ApplicationFrameWindow';
/** Stella, whichever copy. Its windows are windows like any other, but not what it floats over everything: the orb, her words, her field, her pointer. */
const OURS = /\\(?:stella|stella-engine)\.exe$/iu;
const floats = (program: Program, style: number) => !!(style & TOPMOST) && OURS.test(program.path);

/** Programs whose own name for themselves isn't the one people use. */
const NAMES: Record<string, string> = { explorer: 'File Explorer', 'stella-engine': 'Stella' };
const called = (program: Program) => NAMES[program.exe.toLowerCase()] ?? program.name;

/** Her orb's strip, her words or her pointer. */
export const isHers = (hwnd: number): boolean => floats(programOf(ownerPid(hwnd)), Number(user32.GetWindowLongPtrW(hwnd as Pointer, EX_STYLE)));

function appWindow(hwnd: number, active: number): AppWindow | null {
  if (!shown(hwnd)) return null;
  const kind = classOf(hwnd);
  if (SHELL.test(kind)) return null;
  const style = Number(user32.GetWindowLongPtrW(hwnd as Pointer, EX_STYLE));
  if (hwnd !== active && style & (TOOL_WINDOW | NO_ACTIVATE)) return null;
  const title = titleOf(hwnd);
  if (!title && hwnd !== active) return null;
  let pid = ownerPid(hwnd);
  if (kind === STORE_FRAME) {
    const inner = Number(user32.FindWindowExW(hwnd as Pointer, null, zeroed('Windows.UI.Core.CoreWindow'), null) ?? 0);
    if (!inner) return null;
    pid = ownerPid(inner);
  }
  const program = programOf(pid);
  if (floats(program, style)) return null;
  return { hwnd, pid, appName: called(program), app: program.exe, title, frame: frameOf(hwnd), active: hwnd === active };
}

/** Front to back. */
export function appWindows(): AppWindow[] {
  const active = rootOf(foreground());
  return [...topLevel()].map((hwnd) => appWindow(hwnd, active)).filter((window) => window !== null);
}
export const frontWindowOf = (pid: number): AppWindow | null => {
  const open = appWindows().filter((window) => window.pid === pid);
  return open.find((window) => window.active) ?? open[0] ?? null;
};
/** A window the person put away, for bringing it back: these are left out of `appWindows`. */
export function putAway(pid: number): number {
  for (const hwnd of topLevel()) if (user32.IsWindowVisible(hwnd as Pointer) && user32.IsIconic(hwnd as Pointer) && !cloaked(hwnd) && titleOf(hwnd) && ownerPid(hwnd) === pid) return hwnd;
  return 0;
}
export function* minimizedWindows(): Generator<{ hwnd: number; name: string }> {
  for (const hwnd of topLevel()) {
    if (!user32.IsWindowVisible(hwnd as Pointer) || !user32.IsIconic(hwnd as Pointer) || cloaked(hwnd) || !titleOf(hwnd) || SHELL.test(classOf(hwnd))) continue;
    const program = programOf(ownerPid(hwnd));
    yield { hwnd, name: called(program) };
  }
}

const NOT_CONTENT = /^(?:tooltips_class32|SysShadow|IME|MSCTFIME UI|Default IME)$/u;
/** Menus and drop-downs open over a window. Windows keeps each in a window of its own. */
export function popupsOver(window: AppWindow): number[] {
  const above: number[] = [];
  const pid = ownerPid(window.hwnd);
  for (const hwnd of topLevel()) {
    if (hwnd === window.hwnd) break;
    if (!shown(hwnd) || (ownerPid(hwnd) !== pid && ownerPid(hwnd) !== window.pid)) continue;
    const kind = classOf(hwnd);
    if (NOT_CONTENT.test(kind) || (kind !== '#32768' && ownerOf(hwnd) !== window.hwnd)) continue;
    const frame = frameOf(hwnd);
    if (frame.width > 12 && frame.height > 12) above.push(hwnd);
  }
  return above;
}