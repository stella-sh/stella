// Two-stage fail-closed dependency classifier for zero-restart `bun install`:
//   Stage 1 (static): diffs `bun.lock` (full tuple: spec + resolution + meta + integrity, plus
//     top-level policy keys & workspace declarations), changed `package.json` files (lifecycle
//     scripts, trusted/patched/overrides/resolutions/workspaces), and patch/config files.
//     Fails closed on any unexplained lockfile diff, opaque resolution, or policy/script change.
//   Stage 2 (filesystem): inspects EVERY changed target package inside a background-staged
//     `scratch/node_modules/.bun/` directory, verifying `package.json` `name` & `version` identity,
//     absence of lifecycle scripts, native build metadata/files/extensions, and ELF/Mach-O/PE magic
//     headers. Fails closed if any target package is missing or uninspected.

import { promises as fs } from "node:fs";
import path from "node:path";
import { gitRaw } from "@stella/node-shared/app-source/git.js";
import { KERNEL_PINNED_PACKAGES } from "../../../host/kernel/kernel-files.ts";

export type DepTarget = {
  key: string;
  spec: string;
  name: string;
  version: string;
  integrity: string;
};

export type StaticDepClassification =
  | {
      pureJs: true;
      targets: DepTarget[];
      removed: DepTarget[];
      requiresInstall: boolean;
    }
  | { pureJs: false; reason: string; transient?: boolean };

export type StagedDepInspection =
  | { pureJs: true; inspected: number }
  | { pureJs: false; reason: string };

type LockPkgEntry = {
  key: string;
  spec: string;
  name: string;
  version: string;
  resolution: unknown;
  meta: Record<string, unknown>;
  integrity: unknown;
  tupleLength: number;
  raw: unknown[];
};

type ParsedBunLock = {
  lockfileVersion?: unknown;
  configVersion?: unknown;
  workspaces?: Record<string, Record<string, unknown>>;
  trustedDependencies?: unknown;
  patchedDependencies?: unknown;
  overrides?: unknown;
  packages?: Record<string, unknown>;
};

const NATIVE_TOOL_RE = /(?:^|\/)(node-gyp|node-pre-gyp|prebuild-install|prebuild|cmake-js|napi-rs|@napi-rs\/|node-addon-api|nan)(?:$|@|\/)/i;

const NATIVE_FILE_EXTENSIONS = new Set([
  ".node",
  ".dll",
  ".dylib",
  ".so",
  ".exe",
  ".a",
  ".lib",
  ".o",
  ".obj",
  ".gyp",
  ".gypi",
]);

const NATIVE_FILENAMES = new Set([
  "binding.gyp",
  "cmakelists.txt",
  "wscript",
  "cargo.toml",
  "meson.build",
  "makefile",
  "gnumakefile",
]);

const KNOWN_TEXT_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".mts",
  ".cts",
  ".jsx",
  ".tsx",
  ".json",
  ".jsonc",
  ".md",
  ".markdown",
  ".txt",
  ".map",
  ".css",
  ".scss",
  ".less",
  ".html",
  ".htm",
  ".svg",
  ".xml",
  ".yml",
  ".yaml",
  ".toml",
  ".flow",
  ".d",
]);

const LIFECYCLE_SCRIPT_KEYS = [
  "preinstall",
  "install",
  "postinstall",
  "prepare",
  "preprepare",
  "postprepare",
  "prepack",
  "postpack",
] as const;

const PKG_POLICY_KEYS = [
  "trustedDependencies",
  "patchedDependencies",
  "overrides",
  "resolutions",
  "workspaces",
] as const;

const PKG_DEP_KEYS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "bundleDependencies",
  "bundledDependencies",
] as const;

const OPAQUE_VERSION_PREFIXES = [
  "file:",
  "link:",
  "workspace:",
  "git:",
  "git+",
  "github:",
  "http:",
  "https:",
  "portal:",
  "patch:",
];

export const isHardRestartDepConfigPath = (file: string): boolean => {
  const norm = file.replaceAll("\\", "/").replace(/^\.\//, "");
  return (
    norm.startsWith("patches/") ||
    norm === "bunfig.toml" ||
    norm === ".npmrc" ||
    norm === "packages/desktop/scripts/postinstall-workspace.mjs"
  );
};

/** Strips trailing commas from Bun's JSONC `bun.lock` format and parses JSON. */
function parseBunLock(text: string): ParsedBunLock | null {
  if (!text.trim()) return null;
  try {
    const parsed = JSON.parse(text.replace(/,(\s*[}\]])/g, "$1"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as ParsedBunLock)
      : null;
  } catch {
    return null;
  }
}

/** Splits `"@scope/name@1.2.3"` or `"pkg@1.2.3"` into `{ name, version }`. */
function splitPkgSpec(spec: string): { name: string; version: string } | null {
  const at = spec.lastIndexOf("@");
  if (at <= 0 || at >= spec.length - 1) return null;
  return { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

/** Structural equality for parsed JSON values without stringifying allocations. */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  let aCount = 0;
  for (const key in ao) {
    if (!Object.prototype.hasOwnProperty.call(ao, key)) continue;
    const av = ao[key];
    if (av === undefined) continue;
    aCount++;
    if (!Object.prototype.hasOwnProperty.call(bo, key) || !jsonEqual(av, bo[key])) return false;
  }
  let bCount = 0;
  for (const key in bo) {
    if (Object.prototype.hasOwnProperty.call(bo, key) && bo[key] !== undefined) bCount++;
  }
  return aCount === bCount;
}

type BatchBlob =
  | { status: "ok"; content: string }
  | { status: "missing" }
  | { status: "error"; reason: string };

const GIT_PATH_MISSING_RE =
  /does not exist in|exists on disk, but not in|Invalid object name/i;

/** Reads multiple `<commit>:<file>` blobs in a single `git cat-file --batch` subprocess, distinguishing missing paths from read/process errors. */
async function showFilesBatch(
  cwd: string,
  specs: string[],
  signal?: AbortSignal,
): Promise<Map<string, BatchBlob>> {
  const result = new Map<string, BatchBlob>();
  if (specs.length === 0) return result;
  const fallback = async (): Promise<Map<string, BatchBlob>> => {
    const out = new Map<string, BatchBlob>();
    await Promise.all(
      specs.map(async (spec) => {
        try {
          const res = await gitRaw(cwd, ["show", spec], { signal });
          if (res.code === 0) {
            out.set(spec, { status: "ok", content: res.stdout });
            return;
          }
          const stderr = res.stderr.trim();
          if (GIT_PATH_MISSING_RE.test(stderr)) {
            out.set(spec, { status: "missing" });
            return;
          }
          out.set(spec, {
            status: "error",
            reason: stderr || `git show exited with code ${res.code}`,
          });
        } catch (error) {
          out.set(spec, {
            status: "error",
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }),
    );
    return out;
  };
  if (specs.some((spec) => spec.includes("\n") || spec.includes("\r"))) {
    return fallback();
  }
  let res;
  try {
    res = await gitRaw(cwd, ["cat-file", "--batch"], {
      input: `${specs.join("\n")}\n`,
      signal,
    });
  } catch {
    return fallback();
  }
  if (res.code !== 0) return fallback();
  const buf = Buffer.from(res.stdout, "utf8");
  let offset = 0;
  for (const spec of specs) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl < 0) return fallback();
    const header = buf.toString("utf8", offset, nl);
    offset = nl + 1;
    if (header.endsWith(" missing")) {
      result.set(spec, { status: "missing" });
      continue;
    }
    if (header.endsWith(" ambiguous")) {
      result.set(spec, { status: "error", reason: `ambiguous git object "${spec}"` });
      continue;
    }
    const lastSpace = header.lastIndexOf(" ");
    const prevSpace = lastSpace > 0 ? header.lastIndexOf(" ", lastSpace - 1) : -1;
    if (prevSpace < 0) return fallback();
    const type = header.slice(prevSpace + 1, lastSpace);
    const size = Number(header.slice(lastSpace + 1));
    if (!Number.isInteger(size) || size < 0 || offset + size > buf.length) return fallback();
    if (type !== "blob") {
      result.set(spec, { status: "error", reason: `expected blob for "${spec}", got ${type}` });
    } else {
      result.set(spec, { status: "ok", content: buf.toString("utf8", offset, offset + size) });
    }
    offset += size;
    if (offset < buf.length && buf[offset] === 0x0a) offset += 1;
  }
  return result;
}

function indexBunStoreByName(entries: readonly { name: string; isDirectory: () => boolean }[]) {
  const byName = new Map<string, string[]>();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const at = entry.name.indexOf("@", entry.name.startsWith("@") ? 1 : 0);
    if (at <= 0) continue;
    const pkgKey = entry.name.slice(0, at);
    let list = byName.get(pkgKey);
    if (!list) {
      list = [];
      byName.set(pkgKey, list);
    }
    list.push(entry.name);
  }
  return byName;
}

function parseJsonSafe(text: string): Record<string, unknown> | null {
  if (!text.trim()) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function extractLockPackages(
  parsed: ParsedBunLock,
): { ok: true; map: Map<string, LockPkgEntry> } | { ok: false; reason: string } {
  const map = new Map<string, LockPkgEntry>();
  const packages = parsed.packages;
  if (packages !== undefined && (typeof packages !== "object" || packages === null || Array.isArray(packages))) {
    return { ok: false, reason: "bun.lock has a malformed packages section." };
  }
  for (const [key, raw] of Object.entries(packages ?? {})) {
    if (!Array.isArray(raw) || raw.length === 0 || typeof raw[0] !== "string") {
      return { ok: false, reason: `bun.lock has a malformed package entry for "${key}".` };
    }
    const spec = raw[0];
    const split = splitPkgSpec(spec);
    if (!split) {
      return { ok: false, reason: `bun.lock has a malformed package spec "${spec}" under "${key}".` };
    }
    const meta =
      raw[2] && typeof raw[2] === "object" && !Array.isArray(raw[2])
        ? (raw[2] as Record<string, unknown>)
        : {};
    map.set(key, {
      key,
      spec,
      name: split.name,
      version: split.version,
      resolution: raw[1],
      meta,
      integrity: raw[3],
      tupleLength: raw.length,
      raw,
    });
  }
  return { ok: true, map };
}

function validateRegistryPureJsCandidate(entry: LockPkgEntry, action: "changed" | "removed"): string | null {
  if (KERNEL_PINNED_PACKAGES.has(entry.name)) {
    return `Kernel-pinned package "${entry.name}" was ${action} (${entry.spec}).`;
  }
  if (NATIVE_TOOL_RE.test(entry.name)) {
    return `Native build/addon package "${entry.spec}" requires restart.`;
  }
  if (entry.meta.os !== undefined || entry.meta.cpu !== undefined || entry.meta.libc !== undefined) {
    return `Platform-specific package "${entry.spec}" declares os/cpu/libc constraints.`;
  }
  if (entry.tupleLength !== 4) {
    return `Non-registry package entry "${entry.spec}" (tuple length ${entry.tupleLength}) requires restart.`;
  }
  if (entry.resolution !== "") {
    return `Package "${entry.spec}" uses a non-default resolution and requires restart.`;
  }
  if (typeof entry.integrity !== "string" || !entry.integrity.startsWith("sha")) {
    return `Package "${entry.spec}" is missing a registry integrity hash and requires restart.`;
  }
  const lowerVersion = entry.version.toLowerCase();
  if (OPAQUE_VERSION_PREFIXES.some((prefix) => lowerVersion.startsWith(prefix))) {
    return `Package "${entry.spec}" uses an opaque/local resolution and requires restart.`;
  }
  return null;
}

function toTarget(entry: LockPkgEntry): DepTarget {
  return {
    key: entry.key,
    spec: entry.spec,
    name: entry.name,
    version: entry.version,
    integrity: String(entry.integrity ?? ""),
  };
}

/** Collects dependency names whose declaration was added or changed in non-root workspaces. */
function changedWorkspaceDepNames(beforeLock: ParsedBunLock, afterLock: ParsedBunLock): {
  changedNames: Set<string>;
  workspaceStructureChanged: boolean;
  anyWorkspaceDiff: boolean;
} {
  const beforeWs = beforeLock.workspaces ?? {};
  const afterWs = afterLock.workspaces ?? {};
  const anyWorkspaceDiff = !jsonEqual(beforeWs, afterWs);
  const beforeKeys = Object.keys(beforeWs).sort();
  const afterKeys = Object.keys(afterWs).sort();
  const workspaceStructureChanged = !jsonEqual(beforeKeys, afterKeys);
  const changedNames = new Set<string>();

  for (const wsPath of afterKeys) {
    if (wsPath === "") continue;
    const prev = beforeWs[wsPath] ?? {};
    const next = afterWs[wsPath] ?? {};
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const) {
      const prevMap = (prev[field] && typeof prev[field] === "object" ? prev[field] : {}) as Record<string, unknown>;
      const nextMap = (next[field] && typeof next[field] === "object" ? next[field] : {}) as Record<string, unknown>;
      for (const [depName, depRange] of Object.entries(nextMap)) {
        if (!jsonEqual(prevMap[depName], depRange)) {
          if (typeof depRange === "string" && depRange.startsWith("workspace:")) continue;
          changedNames.add(depName);
        }
      }
    }
  }
  return { changedNames, workspaceStructureChanged, anyWorkspaceDiff };
}

/** Stage 1: fail-closed static inspection of `bun.lock`, `package.json` diffs, and patch/config files. */
export async function classifyDepsStatic(
  cwd: string,
  from: string,
  to: string,
  changedPaths: string[],
  signal?: AbortSignal,
): Promise<StaticDepClassification> {
  // 1. Any patch file, Bun config, npmrc, or workspace postinstall script change requires full install + restart.
  let lockChanged = false;
  const pkgJsonFiles: Array<{ file: string; norm: string }> = [];
  for (const file of changedPaths) {
    const norm = file.replaceAll("\\", "/").replace(/^\.\//, "");
    if (isHardRestartDepConfigPath(norm)) {
      return {
        pureJs: false,
        reason: `${file} changed (patch/config/postinstall changes require full install & restart).`,
      };
    }
    if (norm === "bun.lock") lockChanged = true;
    else if (norm === "package.json" || norm.endsWith("/package.json")) {
      pkgJsonFiles.push({ file, norm });
    }
  }

  // Batch-read all changed package.json files (and bun.lock ONLY if bun.lock actually changed) in ONE git call.
  const batchSpecs: string[] = [];
  for (const { file } of pkgJsonFiles) {
    batchSpecs.push(`${from}:${file}`, `${to}:${file}`);
  }
  if (lockChanged) {
    batchSpecs.push(`${from}:bun.lock`, `${to}:bun.lock`);
  }
  const blobs = await showFilesBatch(cwd, batchSpecs, signal);

  // 2. Inspect EVERY changed package.json (root and workspace) for policy keys & lifecycle scripts.
  let anyPkgDepFieldChanged = false;
  for (const { file, norm } of pkgJsonFiles) {
    const beforeBlob = blobs.get(`${from}:${file}`);
    const afterBlob = blobs.get(`${to}:${file}`);
    if (!beforeBlob || beforeBlob.status === "error") {
      return {
        pureJs: false,
        reason: `Could not read ${file} at ${from.slice(0, 12)}: ${beforeBlob?.status === "error" ? beforeBlob.reason : "unreadable"} (falling back to restart).`,
        transient: true,
      };
    }
    if (!afterBlob || afterBlob.status === "error") {
      return {
        pureJs: false,
        reason: `Could not read ${file} at ${to.slice(0, 12)}: ${afterBlob?.status === "error" ? afterBlob.reason : "unreadable"} (falling back to restart).`,
        transient: true,
      };
    }
    const beforeRaw = beforeBlob.status === "ok" ? beforeBlob.content : "";
    const afterRaw = afterBlob.status === "ok" ? afterBlob.content : "";
    const before = parseJsonSafe(beforeRaw);
    const after = parseJsonSafe(afterRaw);
    if ((beforeRaw.trim() && !before) || (afterRaw.trim() && !after)) {
      return { pureJs: false, reason: `Could not parse ${file}; falling back to restart.` };
    }
    for (const key of PKG_POLICY_KEYS) {
      if (!jsonEqual(before?.[key] ?? null, after?.[key] ?? null)) {
        return { pureJs: false, reason: `${file} changed "${key}" (requires full install & restart).` };
      }
    }
    const beforeScripts =
      before?.scripts && typeof before.scripts === "object" && !Array.isArray(before.scripts)
        ? (before.scripts as Record<string, unknown>)
        : {};
    const afterScripts =
      after?.scripts && typeof after.scripts === "object" && !Array.isArray(after.scripts)
        ? (after.scripts as Record<string, unknown>)
        : {};
    for (const key of LIFECYCLE_SCRIPT_KEYS) {
      const prevVal = typeof beforeScripts[key] === "string" ? beforeScripts[key] : "";
      const nextVal = typeof afterScripts[key] === "string" ? afterScripts[key] : "";
      if (prevVal !== nextVal) {
        return {
          pureJs: false,
          reason: `${file} changed lifecycle script "${key}" (requires full install & restart).`,
        };
      }
      if (norm !== "package.json" && nextVal.trim().length > 0) {
        return {
          pureJs: false,
          reason: `Workspace ${file} declares lifecycle script "${key}" (requires full install & restart).`,
        };
      }
    }
    if (!anyPkgDepFieldChanged) {
      for (const key of PKG_DEP_KEYS) {
        if (!jsonEqual(before?.[key] ?? null, after?.[key] ?? null)) {
          anyPkgDepFieldChanged = true;
          break;
        }
      }
    }
  }

  // 3. Compare bun.lock thoroughly (only when bun.lock is in changedPaths).
  if (!lockChanged) {
    if (anyPkgDepFieldChanged) {
      return {
        pureJs: false,
        reason: "package.json dependency fields changed without a matching bun.lock update (requires full install & restart).",
      };
    }
    return { pureJs: true, targets: [], removed: [], requiresInstall: false };
  }

  const beforeLockBlob = blobs.get(`${from}:bun.lock`);
  const afterLockBlob = blobs.get(`${to}:bun.lock`);
  if (!beforeLockBlob || beforeLockBlob.status === "error") {
    return {
      pureJs: false,
      reason: `Could not read bun.lock at ${from.slice(0, 12)}: ${beforeLockBlob?.status === "error" ? beforeLockBlob.reason : "unreadable"} (failing closed to restart).`,
      transient: true,
    };
  }
  if (!afterLockBlob || afterLockBlob.status === "error") {
    return {
      pureJs: false,
      reason: `Could not read bun.lock at ${to.slice(0, 12)}: ${afterLockBlob?.status === "error" ? afterLockBlob.reason : "unreadable"} (failing closed to restart).`,
      transient: true,
    };
  }
  if (beforeLockBlob.status === "missing" && afterLockBlob.status === "missing") {
    return {
      pureJs: false,
      reason: "bun.lock was listed as changed but could not be found in either commit (failing closed to restart).",
      transient: true,
    };
  }

  const beforeLockRaw = beforeLockBlob.status === "ok" ? beforeLockBlob.content : "";
  const afterLockRaw = afterLockBlob.status === "ok" ? afterLockBlob.content : "";

  if (beforeLockRaw === afterLockRaw) {
    if (anyPkgDepFieldChanged) {
      return {
        pureJs: false,
        reason: "package.json dependency fields changed without a matching bun.lock update (requires full install & restart).",
      };
    }
    return { pureJs: true, targets: [], removed: [], requiresInstall: false };
  }

  const beforeLock = parseBunLock(beforeLockRaw);
  const afterLock = parseBunLock(afterLockRaw);
  if (!beforeLock || !afterLock) {
    return { pureJs: false, reason: "Could not parse bun.lock cleanly; falling back to restart." };
  }

  // Reject any lockfile version, trustedDependencies, patchedDependencies, or overrides changes.
  for (const key of [
    "lockfileVersion",
    "configVersion",
    "trustedDependencies",
    "patchedDependencies",
    "overrides",
  ] as const) {
    if (!jsonEqual(beforeLock[key] ?? null, afterLock[key] ?? null)) {
      return {
        pureJs: false,
        reason: `bun.lock changed "${key}" (requires full install & restart).`,
      };
    }
  }

  const beforeExtracted = extractLockPackages(beforeLock);
  if (!beforeExtracted.ok) return { pureJs: false, reason: beforeExtracted.reason };
  const afterExtracted = extractLockPackages(afterLock);
  if (!afterExtracted.ok) return { pureJs: false, reason: afterExtracted.reason };

  const beforePkgs = beforeExtracted.map;
  const afterPkgs = afterExtracted.map;

  const targetByKey = new Map<string, DepTarget>();
  const removed: DepTarget[] = [];

  for (const [key, entry] of afterPkgs) {
    const prev = beforePkgs.get(key);
    // Compare the ENTIRE lock tuple (spec, resolution, meta, integrity) — never just `spec`!
    if (
      prev &&
      prev.tupleLength === entry.tupleLength &&
      prev.spec === entry.spec &&
      prev.integrity === entry.integrity &&
      jsonEqual(prev.raw, entry.raw)
    ) {
      continue;
    }
    const problem = validateRegistryPureJsCandidate(entry, "changed");
    if (problem) return { pureJs: false, reason: problem };
    targetByKey.set(key, toTarget(entry));
  }

  let existingStoreIndex: Map<string, string[]> | null | undefined;
  for (const [key, entry] of beforePkgs) {
    if (afterPkgs.has(key)) continue;
    const problem = validateRegistryPureJsCandidate(entry, "removed");
    if (problem) return { pureJs: false, reason: problem };
    if (existingStoreIndex === undefined) {
      const bunStore = path.join(cwd, "node_modules", ".bun");
      const storeEntries = await fs.readdir(bunStore, { withFileTypes: true }).catch(() => null);
      existingStoreIndex = storeEntries ? indexBunStoreByName(storeEntries) : null;
    }
    // Best-effort check of the currently installed copy of a removed package: if it had lifecycle
    // scripts or native binaries, removing it also requires a full restart.
    const existingProblem = existingStoreIndex
      ? await inspectExistingInstalledPackage(cwd, toTarget(entry), existingStoreIndex)
      : null;
    if (existingProblem) {
      return { pureJs: false, reason: `Removed package ${existingProblem} (requires restart).` };
    }
    removed.push(toTarget(entry));
  }

  // Check workspace dependency additions that may reuse an already-locked package (e.g. moving a
  // root-only devDependency into a non-root workspace so `--filter '!./'` newly installs it).
  const wsDiff = changedWorkspaceDepNames(beforeLock, afterLock);
  if (wsDiff.workspaceStructureChanged) {
    return { pureJs: false, reason: "Workspace list in bun.lock changed (requires full install & restart)." };
  }
  if (wsDiff.changedNames.size > 0) {
    const byDepName = new Map<string, LockPkgEntry[]>();
    const addIndex = (name: string, entry: LockPkgEntry) => {
      let list = byDepName.get(name);
      if (!list) {
        list = [];
        byDepName.set(name, list);
      }
      list.push(entry);
    };
    for (const [key, entry] of afterPkgs) {
      addIndex(entry.name, entry);
      if (key !== entry.name) addIndex(key, entry);
      const slash = key.lastIndexOf("/");
      if (slash >= 0) {
        const tail = key.slice(slash + 1);
        if (tail !== entry.name && tail !== key) addIndex(tail, entry);
      }
    }
    for (const depName of wsDiff.changedNames) {
      const matches = byDepName.get(depName);
      let matched = false;
      if (matches) {
        for (const entry of matches) {
          if (entry.name === depName || entry.key === depName || entry.key.endsWith(`/${depName}`)) {
            matched = true;
            const problem = validateRegistryPureJsCandidate(entry, "changed");
            if (problem) return { pureJs: false, reason: problem };
            targetByKey.set(entry.key, toTarget(entry));
          }
        }
      }
      if (!matched) {
        return {
          pureJs: false,
          reason: `Workspace dependency "${depName}" changed without a verifiable registry lock entry.`,
        };
      }
    }
  }

  const targets = [...targetByKey.values()];

  // Fail closed on any unexplained bun.lock diff (never silently inspect zero packages!).
  if (targets.length === 0 && removed.length === 0) {
    return {
      pureJs: false,
      reason: "bun.lock changed without inspectable package additions, updates, or removals (failing closed to restart).",
    };
  }

  return { pureJs: true, targets, removed, requiresInstall: true };
}

/** Checks if the first 4 bytes of a file match ELF, Mach-O, fat Mach-O, or PE/MZ executable headers. */
async function hasNativeBinaryMagic(filePath: string): Promise<{ ok: true; magic: string | null } | { ok: false; error: string }> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const buf = Buffer.alloc(4);
    const { bytesRead } = await handle.read(buf, 0, 4, 0);
    if (bytesRead < 2) return { ok: true, magic: null };
    // PE / Windows DLL/EXE ("MZ")
    if (buf[0] === 0x4d && buf[1] === 0x5a) return { ok: true, magic: "PE/MZ binary" };
    if (bytesRead < 4) return { ok: true, magic: null };
    // ELF ("\x7fELF")
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return { ok: true, magic: "ELF binary" };
    // Mach-O (32/64 big/little endian + universal fat)
    const u32 = buf.readUInt32BE(0);
    if (
      u32 === 0xfeedface ||
      u32 === 0xfeedfacf ||
      u32 === 0xcefaedfe ||
      u32 === 0xcffaedfe ||
      u32 === 0xcafebabe
    ) {
      return { ok: true, magic: "Mach-O binary" };
    }
    return { ok: true, magic: null };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Walks a single installed package directory verifying identity, scripts, and zero native binaries. */
async function inspectPackageDir(pkgDir: string, target: DepTarget): Promise<string | null> {
  const { spec, name, version } = target;
  // 1. package.json MUST exist, parse cleanly, and match the expected package name & version!
  const manifestPath = path.join(pkgDir, "package.json");
  let manifestRaw: string;
  try {
    manifestRaw = await fs.readFile(manifestPath, "utf8");
  } catch {
    return `${spec} is missing package.json at ${pkgDir}`;
  }
  const manifest = parseJsonSafe(manifestRaw);
  if (!manifest) {
    return `${spec} has an unreadable package.json`;
  }
  if (manifest.name !== name || manifest.version !== version) {
    return `${spec} identity mismatch on disk (found ${String(manifest.name)}@${String(manifest.version)})`;
  }
  if (manifest.gypfile === true) return `${spec} declares gypfile: true`;
  if (manifest.binary !== undefined) return `${spec} declares native binary metadata`;
  if (manifest.napi !== undefined) return `${spec} declares N-API native addon metadata`;
  if (manifest.os !== undefined || manifest.cpu !== undefined || manifest.libc !== undefined) {
    return `${spec} declares os/cpu/libc platform constraints`;
  }
  const scripts =
    manifest.scripts && typeof manifest.scripts === "object" && !Array.isArray(manifest.scripts)
      ? (manifest.scripts as Record<string, unknown>)
      : null;
  if (scripts) {
    for (const key of LIFECYCLE_SCRIPT_KEYS) {
      if (typeof scripts[key] === "string" && scripts[key]!.trim().length > 0) {
        return `${spec} has lifecycle script "${key}"`;
      }
    }
  }

  // 2. Walk every file inside the package (skip nested node_modules; each .bun entry is inspected individually).
  const magicCandidates: string[] = [];
  const stack: string[] = [pkgDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      return `${spec} could not be read during inspection (${error instanceof Error ? error.message : String(error)})`;
    }
    const inBinaryDir = dir.includes(`${path.sep}bin`) || dir.includes(`${path.sep}prebuild`);
    for (const entry of entries) {
      if (entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        return `${spec} contains symlink "${path.relative(pkgDir, full)}"`;
      }
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) {
        return `${spec} contains non-regular file "${path.relative(pkgDir, full)}"`;
      }
      const lower = entry.name.toLowerCase();
      if (NATIVE_FILENAMES.has(lower)) {
        return `${spec} contains native build file "${entry.name}"`;
      }
      const ext = path.extname(lower);
      if (NATIVE_FILE_EXTENSIONS.has(ext) || /\.so\.\d/.test(lower)) {
        return `${spec} contains native binary "${entry.name}"`;
      }
      // Check native executable magic bytes on ANY file outside known text extensions (plus anything under bin/ or prebuild/).
      if (!ext || !KNOWN_TEXT_EXTENSIONS.has(ext) || inBinaryDir) {
        magicCandidates.push(full);
      }
    }
  }
  const MAGIC_BATCH = 16;
  for (let i = 0; i < magicCandidates.length; i += MAGIC_BATCH) {
    const batch = magicCandidates.slice(i, i + MAGIC_BATCH);
    const results = await Promise.all(batch.map((full) => hasNativeBinaryMagic(full)));
    for (let j = 0; j < results.length; j++) {
      const res = results[j]!;
      const full = batch[j]!;
      if (!res.ok) {
        return `${spec} failed binary inspection on "${path.relative(pkgDir, full)}": ${res.error}`;
      }
      if (res.magic) {
        return `${spec} contains ${res.magic} "${path.relative(pkgDir, full)}"`;
      }
    }
  }
  return null;
}

async function inspectExistingInstalledPackage(
  cwd: string,
  target: DepTarget,
  storeIndex: Map<string, string[]>,
): Promise<string | null> {
  const bunStore = path.join(cwd, "node_modules", ".bun");
  const pkgKey = target.name.replace("/", "+");
  const normalizedPrefix = `${pkgKey}@${target.version}`;
  const candidates = storeIndex.get(pkgKey) ?? [];
  for (const dirName of candidates) {
    if (dirName !== normalizedPrefix && !dirName.startsWith(`${normalizedPrefix}+`)) continue;
    const pkgDir = path.join(bunStore, dirName, "node_modules", ...target.name.split("/"));
    const problem = await inspectPackageDir(pkgDir, target);
    if (problem) return problem;
  }
  return null;
}

/**
 * Stage 2 (fail-closed): inspects EVERY added or updated target package installed under
 * `stagedDir/node_modules/.bun/` to prove it exists on disk with matching name/version, zero
 * lifecycle scripts, and zero native addons or compiled binaries.
 */
export async function inspectStagedPackages(
  stagedDir: string,
  targets: DepTarget[],
  options: { allowEmptyForRemovalOnly?: boolean } = {},
): Promise<StagedDepInspection> {
  if (targets.length === 0) {
    if (options.allowEmptyForRemovalOnly) return { pureJs: true, inspected: 0 };
    return { pureJs: false, reason: "Dependency inspection received zero target packages (failing closed)." };
  }

  const bunStore = path.join(stagedDir, "node_modules", ".bun");
  const storeEntries = await fs.readdir(bunStore, { withFileTypes: true }).catch(() => null);
  if (!storeEntries) {
    return { pureJs: false, reason: "Staged node_modules/.bun was not found after background install." };
  }

  // Deduplicate targets by canonical `name@version` while preserving every distinct package version.
  const uniqueTargets = new Map<string, DepTarget>();
  for (const target of targets) {
    if (!target.name || !target.version) {
      return { pureJs: false, reason: `Malformed dependency target "${target.spec}".` };
    }
    uniqueTargets.set(`${target.name}@${target.version}`, target);
  }

  const storeIndex = indexBunStoreByName(storeEntries);
  const list = [...uniqueTargets.values()];
  let inspected = 0;
  let failureReason: string | null = null;
  let cursor = 0;

  const inspectOne = async (target: DepTarget): Promise<string | null> => {
    const pkgKey = target.name.replace("/", "+");
    const normalizedPrefix = `${pkgKey}@${target.version}`;
    const matchingDirs = (storeIndex.get(pkgKey) ?? []).filter(
      (name) => name === normalizedPrefix || name.startsWith(`${normalizedPrefix}+`),
    );
    if (matchingDirs.length === 0) {
      const fallbackDir = path.join(stagedDir, "node_modules", ...target.name.split("/"));
      const exists = await fs.stat(fallbackDir).then((s) => s.isDirectory(), () => false);
      if (!exists) {
        return `Target package "${target.spec}" was not found in staged node_modules (failing closed to restart).`;
      }
      return await inspectPackageDir(fallbackDir, target);
    }
    let inspectedForTarget = 0;
    for (const dirName of matchingDirs) {
      const pkgDir = path.join(bunStore, dirName, "node_modules", ...target.name.split("/"));
      const exists = await fs.stat(pkgDir).then((s) => s.isDirectory(), () => false);
      if (!exists) {
        return `Expected package directory missing for "${target.spec}" under .bun/${dirName}.`;
      }
      const problem = await inspectPackageDir(pkgDir, target);
      if (problem) return problem;
      inspectedForTarget++;
    }
    if (inspectedForTarget === 0) {
      return `No package directory was inspected for "${target.spec}".`;
    }
    return null;
  };

  const workerCount = Math.min(12, list.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!failureReason) {
        const index = cursor++;
        if (index >= list.length) break;
        const problem = await inspectOne(list[index]!);
        if (problem) {
          failureReason ??= problem;
          break;
        }
        inspected++;
      }
    }),
  );

  if (failureReason) return { pureJs: false, reason: failureReason };

  if (inspected < uniqueTargets.size) {
    return {
      pureJs: false,
      reason: `Only inspected ${inspected} of ${uniqueTargets.size} changed packages (failing closed).`,
    };
  }

  return { pureJs: true, inspected };
}
