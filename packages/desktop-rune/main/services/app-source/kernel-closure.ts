import { promises as fs } from "node:fs";
import path from "node:path";
import { KERNEL_MODULE_REL_PATHS, normalizeRepoPath } from "../../../host/kernel/kernel-files.ts";
import { getWorkspaceMap, WORKSPACE_SPECIFIER } from "../../../host/services/workspace-packages.ts";

const RUNE = "packages/desktop-rune";

/** Files the engine reads at VM boot outside any import graph. */
const BOOT_READS = ["packages/hermes-host/boot/linker.js"];

const IMPORT_SPECIFIERS = [
  /\b(?:import|export)\s+(?!type\b)[^'";]*?\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
];

const EXTENSIONS = [".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".jsx", ".json"];

const isFile = (file: string) => fs.stat(file).then((s) => s.isFile(), () => false);

const probe = async (base: string): Promise<string | null> => {
  if (await isFile(base)) return base;
  const stripped = base.replace(/\.(m?js|cjs|jsx)$/, "");
  for (const ext of EXTENSIONS) if (await isFile(stripped + ext)) return stripped + ext;
  for (const ext of EXTENSIONS) if (await isFile(path.join(base, `index${ext}`))) return path.join(base, `index${ext}`);
  return null;
};

const exportTarget = (exports: Record<string, string | null>, subpath: string): string | null => {
  const exact = exports[subpath];
  if (typeof exact === "string") return exact;
  for (const [key, target] of Object.entries(exports)) {
    const star = key.indexOf("*");
    if (star < 0 || typeof target !== "string") continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length) {
      return target.split("*").join(subpath.slice(prefix.length, subpath.length - suffix.length));
    }
  }
  return null;
};

const resolveIn = async (root: string, from: string, spec: string): Promise<string | null> => {
  if (spec.startsWith(".")) return probe(path.resolve(path.dirname(from), spec));
  if (spec.startsWith("@/")) return probe(path.join(root, RUNE, "ui", spec.slice(2)));
  const match = WORKSPACE_SPECIFIER.exec(spec);
  const pkg = match ? getWorkspaceMap(root).get(match[1]!) : undefined;
  if (!match || !pkg) return null;
  const subpath = `.${match[2] ?? ""}`;
  const target = pkg.exports ? exportTarget(pkg.exports, subpath) : subpath;
  return target ? probe(path.join(pkg.dir, target)) : null;
};

/** The host's runtime entry: main and the host services, everything the host process runs besides the kernel. */
const HOST_RUNTIME_ENTRY = "host/services/host-runtime.ts";

/** Where the host bundle records every file it was built from (its `stamps`, keyed by repo-relative or absolute path). */
const HOST_BUNDLE_RECORD = path.join(RUNE, ".cache", "host", "current.json");

const recordedHostInputs = async (root: string, record = HOST_BUNDLE_RECORD): Promise<string[]> => {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(root, record), "utf8")) as { stamps?: Record<string, unknown> };
    return Object.keys(parsed.stamps ?? {})
      .map((key) => normalizeRepoPath(path.isAbsolute(key) ? path.relative(root, key) : key))
      .filter((rel) => rel && !rel.startsWith(".."));
  } catch {
    return [];
  }
};

/**
 * Every app file the host process holds loaded (kernel and host runtime: static and literal dynamic imports, plus what
 * the host bundle recorded it was built from), as repo-relative paths. A change to one of them goes in only by restart.
 */
export const hostLoadedPaths = async (root: string): Promise<Set<string>> => {
  const [walked, recorded, ui] = await Promise.all([
    importClosure(root, [...KERNEL_MODULE_REL_PATHS, HOST_RUNTIME_ENTRY]),
    recordedHostInputs(root),
    recordedHostInputs(root, path.join(RUNE, ".cache", "ui", "current.json")),
  ]);
  for (const rel of recorded) walked.add(rel);
  for (const rel of ui) if (!rel.startsWith(`${RUNE}/ui/`)) walked.add(rel);
  return walked;
};

/**
 * The app files reachable from `entries` (paths inside desktop-rune) as repo-relative paths: their static and literal
 * dynamic imports, workspace packages and `@/` included, node_modules left out, plus the boot linker the engine reads.
 * The kernel entries cover either host (Bun's `main.tsx`, the engine VM's `hermes-main.ts`).
 */
const importClosure = async (root: string, entries: readonly string[]): Promise<Set<string>> => {
  const seen = new Set<string>();
  const pending = entries.map((rel) => path.join(root, RUNE, rel));
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.(m?[jt]sx?|cjs)$/.test(file)) continue;
    let source: string;
    try {
      source = await fs.readFile(file, "utf8");
    } catch {
      continue;
    }
    const specs = new Set<string>();
    for (const pattern of IMPORT_SPECIFIERS) for (const match of source.matchAll(pattern)) specs.add(match[1]!);
    for (const spec of specs) {
      const target = await resolveIn(root, file, spec);
      if (target && !target.includes(`${path.sep}node_modules${path.sep}`) && !seen.has(target)) pending.push(target);
    }
  }
  const relative = [...seen].map((file) => normalizeRepoPath(path.relative(root, file))).filter((rel) => !rel.startsWith(".."));
  return new Set([...relative, ...BOOT_READS]);
};

const hostMemo = new Map<string, Promise<Set<string>>>();

/** `hostLoadedPaths` of the checkout at `cwd`, once per commit it runs. */
export const hostLoadedPathsAt = (cwd: string, commit: string): Promise<Set<string>> => {
  const key = `${cwd}\0${commit}`;
  let found = hostMemo.get(key);
  if (!found) {
    if (hostMemo.size > 8) hostMemo.clear();
    found = hostLoadedPaths(cwd);
    found.catch(() => hostMemo.delete(key));
    hostMemo.set(key, found);
  }
  return found;
};

