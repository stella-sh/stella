import { realpathSync } from "node:fs";
import { dlopen, FFIType, ptr } from "bun:ffi";

const PROCESS_TERMINATE = 0x0001;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const MAX_PATH_CHARS = 32_768;

const realPath = (file: string) => realpathSync.native(file).toLowerCase();

/**
 * Windows: ends the engine that started this host, with `code`. Its own ExitProcess never returns once WebView2 has
 * run: Windows ends every other thread first, then WebView2's unloading waits for one of them.
 *
 * False when the parent isn't surely that engine. Windows reuses process ids, but a reused one belongs to a process
 * younger than this host.
 */
export function endEngine(code: number): boolean {
  const engineExe = process.env.STELLA_RUNE_ENGINE_EXE;
  if (process.platform !== "win32" || !engineExe) return false;
  try {
    const { symbols: kernel32 } = dlopen("kernel32.dll", {
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.i64 },
      GetCurrentProcess: { args: [], returns: FFIType.i64 },
      GetProcessTimes: { args: [FFIType.i64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      QueryFullProcessImageNameW: { args: [FFIType.i64, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      TerminateProcess: { args: [FFIType.i64, FFIType.u32], returns: FFIType.i32 },
    });
    const startedAt = (handle: bigint) => {
      const times = new BigUint64Array(4);
      if (!kernel32.GetProcessTimes(handle, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24))) throw new Error("GetProcessTimes failed");
      return times[0]!;
    };
    const imagePath = (handle: bigint) => {
      const name = new Uint16Array(MAX_PATH_CHARS);
      const length = new Uint32Array([name.length]);
      if (!kernel32.QueryFullProcessImageNameW(handle, 0, ptr(name), ptr(length))) throw new Error("QueryFullProcessImageNameW failed");
      return Buffer.from(name.buffer, 0, length[0]! * 2).toString("utf16le");
    };
    const parent = kernel32.OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, process.ppid);
    if (!parent) throw new Error("OpenProcess failed");
    if (startedAt(parent) > startedAt(kernel32.GetCurrentProcess())) throw new Error("the engine is already gone");
    if (realPath(imagePath(parent)) !== realPath(engineExe)) throw new Error("this host's parent isn't the engine");
    if (!kernel32.TerminateProcess(parent, code)) throw new Error("TerminateProcess failed");
    return true;
  } catch (error) {
    console.error(`[quit] the engine ends by itself: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}