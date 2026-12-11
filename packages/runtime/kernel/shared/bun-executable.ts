import path from "node:path";

/** Worker executables of the runtime's AOT build (kernel/shared/runtime-aot.ts, which keeps its own copy). */
const AOT_WORKER_NAME = /^worker-[0-9a-f]{16}(?:\.exe)?$/;

/** This process is the runtime worker compiled ahead of time, not Bun running a script. */
export const isCompiledWorkerExecutable = (): boolean =>
  AOT_WORKER_NAME.test(path.basename(process.execPath).toLowerCase());

/**
 * A Bun that runs scripts, for commands this process hands to other programs
 * (hooks, MCP bridges, shims). That is `process.execPath`, except in a worker
 * compiled ahead of time, whose executable only runs the worker: there it is
 * the Bun the host started it beside (`STELLA_BUN_PATH`).
 */
export const bunExecutable = (): string =>
  isCompiledWorkerExecutable()
    ? process.env.STELLA_BUN_PATH?.trim() || "bun"
    : process.execPath;
