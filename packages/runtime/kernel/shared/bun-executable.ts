import path from "node:path";

const AOT_WORKER_NAME = /^worker-[0-9a-f]{16}(?:\.exe)?$/;

export const isCompiledWorkerExecutable = (): boolean =>
  AOT_WORKER_NAME.test(path.basename(process.execPath).toLowerCase());

export const bunExecutable = (): string =>
  isCompiledWorkerExecutable()
    ? process.env.STELLA_BUN_PATH?.trim() || "bun"
    : process.execPath;
