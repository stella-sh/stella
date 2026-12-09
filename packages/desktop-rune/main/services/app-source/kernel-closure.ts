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

/**
 * The app files that stay loaded in the host's kernel for the life of the process, as repo-relative paths: the
 * static and literal dynamic imports reachable from the kernel modules of either host (Bun's `main.tsx`, the
 * engine VM's `hermes-main.ts`), and the boot linker the engine reads. A swap replaces none of them.
 */
export const residentKernelPaths = async (root: string): Promise<Set<string>> => {
  const seen = new Set<string>();
  const pending = KERNEL_MODULE_REL_PATHS.map((rel) => path.join(root, RUNE, rel));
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

const memo = new Map<string, Promise<Set<string>>>();

/** `residentKernelPaths` of the checkout at `cwd`, once per commit it runs. */
export const residentKernelPathsAt = (cwd: string, commit: string): Promise<Set<string>> => {
  const key = `${cwd}\0${commit}`;
  let found = memo.get(key);
  if (!found) {
    if (memo.size > 8) memo.clear();
    found = residentKernelPaths(cwd);
    found.catch(() => memo.delete(key));
    memo.set(key, found);
  }
  return found;
};