import { resolveLogPaths } from "./log-paths.js";
import { errorDiagnosticFields, isPeerDisconnectError } from "./error-fields.js";
import {
  createObservabilityLogger,
  type FileLoggerOptions,
  type Interface as ObservabilityLoggerInterface,
  type LogFields,
} from "./logger.js";

export type {
  LogFields,
  FileLoggerOptions,
} from "./logger.js";

export class FileLogger {
  private readonly logger: ObservabilityLoggerInterface;

  constructor(options: FileLoggerOptions) {
    this.logger = createObservabilityLogger(options);
  }

  process(event: string, fields?: LogFields): void {
    this.logger.process(event, fields);
  }

  warn(event: string, fields?: LogFields): void {
    this.logger.warn(event, fields);
  }

  error(event: string, fields?: LogFields): void {
    this.logger.error(event, fields);
  }

  crash(event: string, error: unknown, fields?: LogFields): void {
    this.logger.crash(event, error, fields);
  }

  close(): void {
    this.logger.close();
  }
}

let sharedLogger: FileLogger | null = null;

export const initFileLogger = (
  stellaAppDir: string,
  component: string,
  options?: { retentionDays?: number; runtimeStateDir?: string },
): FileLogger => {
  if (sharedLogger) return sharedLogger;
  const { logDir } = resolveLogPaths(stellaAppDir, {
    ...(options?.runtimeStateDir
      ? { runtimeStateDir: options.runtimeStateDir }
      : {}),
  });
  sharedLogger = new FileLogger({
    logDir,
    component,
    ...(options?.retentionDays != null
      ? { retentionDays: options.retentionDays }
      : {}),
  });
  return sharedLogger;
};

export const getFileLogger = (): FileLogger | null => sharedLogger;

// Main keeps running after an uncaught exception: it is logged (and in the debug export), never
// shown as a blocking dialog with a raw stack, which one bad request can repeat several times.
export const installMainCrashHandling = (logger: FileLogger): void => {
  process.on("unhandledRejection", (reason) => {
    logger.crash("process.unhandledRejection", reason);
  });
  process.on("uncaughtException", (error) => {
    if (isPeerDisconnectError(error)) {
      logger.warn(
        "process.peer-disconnect-survived",
        errorDiagnosticFields(error),
      );
      console.warn(
        "[main] A peer closed its end of a pipe or socket; Stella keeps running:",
        error,
      );
      return;
    }
    logger.crash("process.uncaughtException", error);
    console.error("[main] Uncaught exception; Stella keeps running:", error);
  });
};

export const installWorkerCrashHandling = (
  logger: FileLogger,
  options: { context: () => LogFields; beforeFatalExit: () => void },
): void => {
  const context = (): LogFields => {
    try {
      return options.context();
    } catch {
      return {};
    }
  };
  process.on("unhandledRejection", (reason) => {
    logger.crash("process.unhandledRejection", reason, {
      ...errorDiagnosticFields(reason),
      ...context(),
    });
  });
  process.on("uncaughtException", (error) => {
    const fields = { ...errorDiagnosticFields(error), ...context() };
    if (isPeerDisconnectError(error)) {
      logger.warn("process.peer-disconnect-survived", fields);
      console.warn(
        "[runtime-worker] A peer closed its end of a pipe or socket; the worker keeps running:",
        error,
      );
      return;
    }
    logger.crash("process.uncaughtException", error, fields);
    console.error(error);
    try {
      options.beforeFatalExit();
    } finally {
      process.exit(1);
    }
  });
};
