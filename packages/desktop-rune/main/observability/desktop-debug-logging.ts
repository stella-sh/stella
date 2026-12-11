import { app, shell } from "../../host/platform/index.ts";
import { currentHostScope } from "../../host/kernel/host-scope.ts";
// The Node entry: Stella has no renderer processes whose console or IPC it would wire up.
import log from "electron-log/node.js";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { mkdirSync, chmodSync } from "node:fs";
import path from "node:path";
import { resolveLogPaths } from "@stella/node-shared/observability/log-paths";
import { ZipFileWriter } from "@stella/node-shared/shared/zip";
import { resolveAppInstall } from "../app-identity.js";

const MAX_LOG_AGE_DAYS = 7;
const EXPORT_WINDOW_MS = 24 * 60 * 60 * 1_000;
const MAX_EXPORT_FILE_BYTES = 50 * 1024 * 1024;
const MAX_EXPORT_TOTAL_BYTES = 200 * 1024 * 1024;

type DebugPaths = {
  root: string;
  run: string;
};

export type DebugExportEntry = {
  name: string;
  filePath: string;
  size: number;
  mtimeMs: number;
};

let debugPaths: DebugPaths | null = null;
let initialized = false;

const stamp = (): string =>
  new Date()
    .toISOString()
    .replace(/[-:]/gu, "")
    .replace(/\.\d+Z$/u, "");

const safeLogName = (name: string): string =>
  name.replace(/[^a-z0-9_.-]/giu, "_") || "main";

const isBrokenPipe = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  error.code === "EPIPE";

const configureConsoleTransport = (): void => {
  const writeConsole = log.transports.console.writeFn.bind(
    log.transports.console,
  );
  log.transports.console.writeFn = (options) => {
    try {
      writeConsole(options);
    } catch (error) {
      if (!isBrokenPipe(error)) throw error;
      log.transports.console.level = false;
    }
  };
};

const cleanupOldRuns = async (
  root: string,
  currentRun: string,
): Promise<void> => {
  const cutoff = Date.now() - MAX_LOG_AGE_DAYS * 24 * 60 * 60 * 1_000;
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isDirectory()) return;
      const target = path.join(root, entry.name);
      if (target === currentRun) return;
      try {
        const info = await stat(target);
        if (info.mtimeMs < cutoff) {
          await rm(target, { recursive: true, force: true });
        }
      } catch {}
    }),
  );
};

const ORIG_CONSOLE_KEY = Symbol.for("stella.origConsole");

function getOriginalConsole(): Record<string, unknown> {
  const g = globalThis as Record<symbol, Record<string, unknown> | undefined>;
  if (!g[ORIG_CONSOLE_KEY]) {
    g[ORIG_CONSOLE_KEY] = {
      error: console.error.bind(console),
      warn: console.warn.bind(console),
      info: console.info.bind(console),
      log: console.log.bind(console),
      debug: console.debug.bind(console),
      verbose: (console as unknown as Record<string, unknown>).verbose,
      silly: (console as unknown as Record<string, unknown>).silly,
    };
  }
  return g[ORIG_CONSOLE_KEY]!;
}

export const initDesktopDebugLogging = (stellaAppDir: string): void => {
  if (initialized) return;
  initialized = true;

  const root = resolveLogPaths(stellaAppDir).logDir;
  const run = path.join(root, stamp());
  debugPaths = { root, run };

  try {
    mkdirSync(run, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      chmodSync(root, 0o700);
      chmodSync(run, 0o700);
    }
    const origConsole = getOriginalConsole();
    Object.assign(console, origConsole);
    const scopePaths = new Map<string, string>();
    log.transports.file.maxSize = 5 * 1024 * 1024;
    log.transports.file.resolvePathFn = (_variables, message) => {
      const scope = message?.scope ?? "main";
      let resolved = scopePaths.get(scope);
      if (!resolved) {
        resolved = path.join(run, `${safeLogName(scope)}.log`);
        if (scopePaths.size < 64) scopePaths.set(scope, resolved);
      }
      return resolved;
    };
    configureConsoleTransport();
    Object.assign(console, log.functions);
    const CLEANUP_SCHEDULED_KEY = Symbol.for("stella.debugLogCleanupScheduled");
    const g = globalThis as Record<symbol, boolean | undefined>;
    if (!g[CLEANUP_SCHEDULED_KEY]) {
      g[CLEANUP_SCHEDULED_KEY] = true;
      const cleanupTimer = setTimeout(() => {
        void cleanupOldRuns(root, run);
      }, 5_000);
      cleanupTimer.unref?.();
    }
    currentHostScope()?.onDispose(() => {
      Object.assign(console, origConsole);
      log.transports.console.level = false;
    });
  } catch (error) {
    try {
      console.warn("[diagnostics] failed to initialize desktop logging", error);
    } catch {}
  }
};

export const getDesktopDebugPaths = (): DebugPaths | null => debugPaths;

export const collectDebugRoot = async (
  root: string,
  prefix: string,
  cutoff: number,
): Promise<DebugExportEntry[]> => {
  const entries: DebugExportEntry[] = [];

  const visit = async (directory: string): Promise<void> => {
    let children;
    try {
      children = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const child of children) {
      const filePath = path.join(directory, child.name);
      let info;
      try {
        info = await lstat(filePath);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        await visit(filePath);
        continue;
      }
      if (!info.isFile()) continue;
      if (info.mtimeMs < cutoff || info.size > MAX_EXPORT_FILE_BYTES) continue;
      if (child.name.endsWith(".heapsnapshot")) continue;
      const relative = path.relative(root, filePath);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        continue;
      }
      entries.push({
        name: path.posix.join(prefix, relative.replaceAll(path.sep, "/")),
        filePath,
        size: info.size,
        mtimeMs: info.mtimeMs,
      });
    }
  };

  await visit(root);
  return entries;
};

export const selectDebugExportEntries = (
  entries: DebugExportEntry[],
): DebugExportEntry[] => {
  let total = 0;
  return entries
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .filter((entry) => {
      if (total + entry.size > MAX_EXPORT_TOTAL_BYTES) return false;
      total += entry.size;
      return true;
    });
};

export const writeDebugZip = async (
  output: string,
  manifest: Record<string, unknown>,
  entries: DebugExportEntry[],
): Promise<void> => {
  const temporary = `${output}.${process.pid}.tmp`;
  let zip: ZipFileWriter | null = null;
  try {
    zip = await ZipFileWriter.create(temporary, { flag: "wx", mode: 0o600 });
    await zip.add("manifest.json", JSON.stringify(manifest, null, 2));
    for (const entry of entries) {
      await zip.add(entry.name, await readFile(entry.filePath), {
        modified: new Date(entry.mtimeMs),
      });
    }
    const finished = zip;
    zip = null;
    await finished.close();
    await rename(temporary, output);
  } catch (error) {
    await zip?.abandon();
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
};

export const exportDesktopDebugLogs = async (): Promise<string> => {
  const paths = debugPaths;
  if (!paths) throw new Error("Desktop diagnostics are not initialized.");

  const outputDirectory = app.getPath("downloads");
  await mkdir(outputDirectory, { recursive: true });
  const output = path.join(outputDirectory, `stella-debug-${stamp()}.zip`);
  log.scope("main").info("exporting debug logs", { output });

  const cutoff = Date.now() - EXPORT_WINDOW_MS;
  const entries = selectDebugExportEntries(await collectDebugRoot(paths.root, "logs", cutoff));
  const manifest = {
    generated: new Date().toISOString(),
    version: app.getVersion(),
    name: app.getName(),
    install: resolveAppInstall({ isPackaged: app.isPackaged }),
    platform: process.platform,
    arch: process.arch,
    versions: process.versions,
    uptime: process.uptime(),
    userData: app.getPath("userData"),
    logs: paths.root,
    currentRun: paths.run,
    exportWindowHours: 24,
    includedFiles: entries.map(({ name, size }) => ({ name, size })),
  };

  await writeDebugZip(output, manifest, entries);
  shell.showItemInFolder(output);
  return output;
};
