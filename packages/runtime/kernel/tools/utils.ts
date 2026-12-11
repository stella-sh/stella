import { promises as fs } from "fs";
import type { Dirent } from "fs";
import path from "path";
import os from "os";
import { createHash } from "crypto";
import { resolveRuntimeStatePath } from "@stella/node-shared/home/stella-paths.js";
import { createRuntimeLogger } from "../debug.js";
import picomatch from "picomatch";
import { sanitizeSensitiveData } from "@stella/contracts/sensitive-data";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateHead,
  truncateStringToBytesFromStart,
} from "./truncate.js";

export const MAX_OUTPUT = DEFAULT_MAX_BYTES;
export const MAX_OUTPUT_LINES = DEFAULT_MAX_LINES;
export const MAX_FILE_BYTES = 1_000_000;

const logger = createRuntimeLogger("tools");

let cachedDebugEnv: string | undefined = undefined;
let cachedToolsDebugEnabled = false;
const isToolsDebugEnabled = (): boolean => {
  const raw = process.env.STELLA_RUNTIME_DEBUG ?? "";
  if (raw === cachedDebugEnv) return cachedToolsDebugEnabled;
  cachedDebugEnv = raw;
  if (!raw) {
    cachedToolsDebugEnabled = false;
    return false;
  }
  const selectors = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  cachedToolsDebugEnabled =
    selectors.includes("*") ||
    selectors.includes("1") ||
    selectors.includes("true") ||
    selectors.some((selector) => selector === "tools");
  return cachedToolsDebugEnabled;
};

export const log = (message: string, fields?: unknown) => {
  if (!isToolsDebugEnabled()) return;
  logger.debug(message, sanitizeForLogs(fields));
};
export const logError = (message: string, fields?: unknown) => {
  logger.error(message, sanitizeForLogs(fields));
};

export const sanitizeForLogs = (value: unknown) => sanitizeSensitiveData(value);

export const toPosix = (value: string) => value.replace(/\\/g, "/");

export const toolContextHome = (context?: {
  toolProcessIdentity?: { home: string };
}): string => context?.toolProcessIdentity?.home ?? os.homedir();

export const expandHomePath = (value: string, home: string = os.homedir()) => {
  const userProfile = process.env.USERPROFILE || home;
  const localAppData =
    process.env.LOCALAPPDATA || path.join(userProfile, "AppData", "Local");
  const appData =
    process.env.APPDATA || path.join(userProfile, "AppData", "Roaming");
  const tempDir = process.env.TEMP || process.env.TMP || os.tmpdir();

  let expanded = value.replace(/^~(?=$|[\\/])/, home);

  expanded = expanded
    .replace(/\$USERPROFILE\b/gi, userProfile)
    .replace(/%USERPROFILE%/gi, userProfile)
    .replace(/\$LOCALAPPDATA\b/gi, localAppData)
    .replace(/%LOCALAPPDATA%/gi, localAppData)
    .replace(/\$APPDATA\b/gi, appData)
    .replace(/%APPDATA%/gi, appData)
    .replace(/\$TEMP\b/gi, tempDir)
    .replace(/%TEMP%/gi, tempDir)
    .replace(/\$TMP\b/gi, tempDir)
    .replace(/%TMP%/gi, tempDir)
    .replace(/\$HOME\b/gi, home)
    .replace(/%HOME%/gi, home);

  if (process.platform === "win32") {
    expanded = expanded.replace(/^\/tmp(?=$|[\\/])/, tempDir);
  }

  return expanded;
};

export const truncate = (
  value: string,
  max = MAX_OUTPUT,
  maxLines = MAX_OUTPUT_LINES,
) => {
  const result = truncateHead(value, { maxBytes: max, maxLines });
  if (!result.truncated) return value;
  const content = result.firstLineExceedsLimit
    ? truncateStringToBytesFromStart(value, max)
    : result.content;
  const omittedBytes = Math.max(0, result.totalBytes - Buffer.byteLength(content, "utf8"));
  return `${content}\n\n... (${omittedBytes} bytes truncated)`;
};

export {
  detectLineEnding,
  normalizeToLF,
  restoreLineEndings,
  stripBom,
} from "./edit-diff.js";

export const isIgnoredDir = (name: string) =>
  name === "node_modules" ||
  name === ".git" ||
  name === "dist" ||
  name === "release";

export const globToRegExp = (pattern: string) => {
  const isMatch = picomatch(pattern, { nocase: process.platform === "win32" });
  return { test: (str: string) => isMatch(str) };
};

export const walkFiles = async (basePath: string) => {
  const results: string[] = [];
  const stack = [basePath];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;

    let entries: Dirent[];
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!isIgnoredDir(entry.name)) {
          stack.push(fullPath);
        }
        continue;
      }
      if (entry.isFile()) {
        results.push(fullPath);
      }
    }
  }

  return results;
};

export const readFileSafe = async (filePath: string) => {
  const stat = await fs.stat(filePath);
  if (stat.size > MAX_FILE_BYTES) {
    return {
      ok: false as const,
      error: `File too large to read safely (${stat.size} bytes): ${filePath}`,
    };
  }
  try {
    const content = await fs.readFile(filePath, "utf-8");
    return { ok: true as const, content };
  } catch {
    const buffer = await fs.readFile(filePath);
    const base64 = buffer.toString("base64");
    return {
      ok: true as const,
      content: `[binary:${buffer.byteLength} bytes]\n${truncate(base64, 4000)}`,
    };
  }
};

export const loadJson = async <T>(filePath: string, fallback: T) => {
  try {
    const raw = await fs.readFile(filePath, "utf-8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

const getDefaultSecretStateRoot = () => {
  return resolveRuntimeStatePath();
};

const getSecretMountRecordsDir = (stateRoot?: string) =>
  path.join(stateRoot ?? getDefaultSecretStateRoot(), "secret_mounts", "records");

const removeFileIfExists = async (filePath: string) => {
  try {
    await fs.unlink(filePath);
  } catch {
  }
};

const fileExists = async (filePath: string) => {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
};

const hashBuffer = (buffer: Buffer) =>
  createHash("sha256").update(buffer).digest("hex");

type SecretMountRecord = {
  id: string;
  mountPath: string;
  backupPath?: string;
  recordPath: string;
  mountedHash: string;
  createdAt: number;
};

const asSecretMountRecord = (value: unknown): SecretMountRecord | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (
    typeof r.id !== "string" ||
    typeof r.mountPath !== "string" ||
    (r.backupPath !== undefined && typeof r.backupPath !== "string") ||
    typeof r.recordPath !== "string" ||
    typeof r.mountedHash !== "string" ||
    typeof r.createdAt !== "number" ||
    !Number.isFinite(r.createdAt)
  ) {
    return null;
  }
  return {
    id: r.id,
    mountPath: r.mountPath,
    ...(r.backupPath !== undefined ? { backupPath: r.backupPath } : {}),
    recordPath: r.recordPath,
    mountedHash: r.mountedHash,
    createdAt: r.createdAt,
  };
};

const restoreBackup = async (backupPath: string, mountPath: string) => {
  if (!(await fileExists(backupPath))) {
    return;
  }
  await fs.mkdir(path.dirname(mountPath), { recursive: true });
  await removeFileIfExists(mountPath);
  try {
    await fs.rename(backupPath, mountPath);
  } catch {
    await fs.copyFile(backupPath, mountPath);
    await removeFileIfExists(backupPath);
  }
};

export const recoverStaleSecretFiles = async (stateRoot?: string) => {
  const recordsDir = getSecretMountRecordsDir(stateRoot);
  let entries: Dirent[] | undefined;
  try {
    entries = await fs.readdir(recordsDir, { withFileTypes: true });
  } catch {
    return { recovered: 0, skipped: 0 };
  }
  if (!Array.isArray(entries)) {
    return { recovered: 0, skipped: 0 };
  }

  let recovered = 0;
  let skipped = 0;

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    const recordPath = path.join(recordsDir, entry.name);
    const stored = asSecretMountRecord(
      await loadJson<unknown>(recordPath, null),
    );
    if (!stored) {
      await removeFileIfExists(recordPath);
      continue;
    }

    const mountExists = await fileExists(stored.mountPath);
    const backupExists = stored.backupPath
      ? await fileExists(stored.backupPath)
      : false;

    if (mountExists) {
      try {
        const currentBytes = await fs.readFile(stored.mountPath);
        const currentHash = hashBuffer(currentBytes);
        if (currentHash !== stored.mountedHash) {
          skipped += 1;
          continue;
        }
      } catch {
        skipped += 1;
        continue;
      }
    }

    await removeFileIfExists(stored.mountPath);
    if (backupExists && stored.backupPath) {
      try {
        await restoreBackup(stored.backupPath, stored.mountPath);
      } catch {
        skipped += 1;
        continue;
      }
    }

    await removeFileIfExists(recordPath);
    recovered += 1;
  }
  return { recovered, skipped };
};
