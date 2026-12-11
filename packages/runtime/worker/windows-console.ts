type Kernel32 = {
  GetConsoleWindow: () => unknown;
  AttachConsole: (pid: number) => number;
};

const ATTACH_PARENT_PROCESS = 0xffff_ffff;

/**
 * Windows: the host starts the worker detached (DETACHED_PROCESS) so it outlives the host, which also leaves
 * it without a console. Console programs it starts would then each get a console window of their own; on the
 * parent's console (hidden in the app) they get none, and that console lasts while the worker is attached.
 */
export const attachParentConsole = (): void => {
  if (process.platform !== "win32") return;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    const { symbols } = ffi.dlopen("kernel32.dll", {
      GetConsoleWindow: { args: [], returns: ffi.FFIType.ptr },
      AttachConsole: { args: [ffi.FFIType.u32], returns: ffi.FFIType.i32 },
    });
    const kernel32 = symbols as unknown as Kernel32;
    if (!kernel32.GetConsoleWindow()) kernel32.AttachConsole(ATTACH_PARENT_PROCESS);
  } catch {
    // Not on Bun, or kernel32 unavailable: console programs then open their own console.
  }
};
