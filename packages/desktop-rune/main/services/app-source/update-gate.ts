import { promises as fs } from "node:fs";
import path from "node:path";
import { DirectoryLinkError, linkDirectory, removeScratchDir } from "@stella/node-shared/app-source/dir-links.js";
import { git, gitRaw, run } from "@stella/node-shared/app-source/git.js";
import { installs, LAUNCHER_MANIFEST } from "./update-plan.js";
import { hostRunsInEngine } from "@stella/node-shared/shared/engine-native";
import { bunExecutable } from "@stella/node-shared/shared/bun-executable";
import { ensurePackageSet, linkPackageSet, pruneUnusedPackageSets, sharedWorkspaceDirs } from "@stella/node-shared/app-source/draft-deps.js";
import { RUNTIME_EXTENSIONS_DIR, touchesRuntimeSource } from "@stella/node-shared/shared/runtime-source-stamp.js";
import { randomUUID } from "node:crypto";

export type GateResult = { ok: true; bootBundles?: string; runtimeChecked?: boolean } | { ok: false; output: string };

type Log = (event: string, data: Record<string, unknown>) => void;

const BUILD_TIMEOUT_MS = 5 * 60_000;
const OUTPUT_LIMIT = 4_000;
const RUNE_HOST_BUILDER = path.join("packages", "desktop-rune", "host", "services", "host-bundle-build.ts");
const RUNE_HOST_BUILD = path.join("packages", "desktop-rune", ".cache", "host", "current.json");

type ScratchOptions = { background?: boolean; signal?: AbortSignal };

const SCRATCH_SKIP_PREFIXES = [
  "packages/website/",
  "packages/stella-office/",
  "packages/mobile/",
  "packages/mobile-screenshots/",
  "packages/desktop-rune/engine/",
  "packages/desktop-rune/web/",
  "packages/desktop-rune/demo/",
  "packages/executor-cloud/",
  "workers/",
  "launcher/",
  "infra/",
  "packaging/",
  ".github/",
  ".agents/",
];

const keepInHostScratch = (file: string): boolean => {
  if (!file) return false;
  for (const prefix of SCRATCH_SKIP_PREFIXES) {
    if (file.startsWith(prefix)) {
      return file === `${prefix}package.json`;
    }
  }
  return true;
};

export const writeTree = async (
  cwd: string,
  commit: string,
  scratch: string,
  options: ScratchOptions & { filter?: boolean; stage?: boolean; gitEnv?: NodeJS.ProcessEnv },
): Promise<{ skipped: number }> => {
  await removeScratchDir(scratch);
  await fs.mkdir(scratch, { recursive: true });
  const index = `${scratch}.index`;
  const env = { ...options.gitEnv, GIT_INDEX_FILE: index };
  const gitOptions = { env, background: options.background, signal: options.signal };
  try {
    await git(cwd, ["read-tree", commit], gitOptions);
    if (options.filter === false) {
      await git(cwd, ["checkout-index", "-a", "-f", `--prefix=${scratch}${path.sep}`], gitOptions);
      return { skipped: 0 };
    }
    const allFiles = (await git(cwd, ["ls-files", "-z"], gitOptions)).split("\0").filter(Boolean);
    const kept = allFiles.filter(keepInHostScratch);
    const skipped = allFiles.length - kept.length;
    if (options.stage) {
      // A private index with the filtered checkout's stat cache. At take time detect edits,
      // dropped files and untracked additions (including ignored files) before running anything.
      const omitted = allFiles.filter((file) => !keepInHostScratch(file));
      if (omitted.length) await git(cwd, ["update-index", "--force-remove", "-z", "--stdin"], { ...gitOptions, input: `${omitted.join("\0")}\0` });
      await git(cwd, [`--work-tree=${scratch}`, "checkout-index", "-a", "-u"], gitOptions);
      await fs.rename(index, `${scratch}.ready`);
      return { skipped };
    }
    if (kept.length > 0) {
      await git(cwd, ["checkout-index", "-f", "-z", "--stdin", `--prefix=${scratch}${path.sep}`], {
        ...gitOptions,
        input: `${kept.join("\0")}\0`,
      });
    }
    return { skipped };
  } finally {
    await fs.rm(index, { force: true });
  }
};

/** What `commit`'s packages are made from: its root files, patches, every package.json, and the source of the workspace
 * packages its overrides put in place of registry ones (draft-deps.ts `sharedWorkspaceDirs`). */
const writeManifests = async (cwd: string, commit: string, scratch: string, signal?: AbortSignal) => {
  await removeScratchDir(scratch);
  await fs.mkdir(scratch, { recursive: true });
  const index = `${scratch}.index`;
  const gitOptions = { env: { GIT_INDEX_FILE: index }, background: true, signal };
  const checkout = (files: string[]) =>
    git(cwd, ["checkout-index", "-f", "-z", "--stdin", `--prefix=${scratch}${path.sep}`], {
      ...gitOptions,
      input: `${files.join("\0")}\0`,
    });
  try {
    await git(cwd, ["read-tree", commit], gitOptions);
    const all = (await git(cwd, ["ls-files", "-z"], gitOptions)).split("\0").filter(Boolean);
    const manifests = all.filter(
      (file) => !file.includes("/") || file.startsWith("patches/") || path.posix.basename(file) === "package.json",
    );
    await checkout(manifests);
    const shared = sharedWorkspaceDirs(scratch).map((dir) => `${dir}/`);
    const sources = all.filter((file) => shared.some((dir) => file.startsWith(dir)) && path.posix.basename(file) !== "package.json");
    if (sources.length > 0) await checkout(sources);
  } finally {
    await fs.rm(index, { force: true });
  }
};

const realPath = (file: string) => fs.realpath(file).catch(() => null);

/** `source`'s module folder as real folders in `scratch`: each package is a link to the one `source` installed, except
 * a workspace package, which links to the scratch tree's own copy so the scratch build resolves the staged source. */
const linkModuleEntries = async (fromDir: string, toDir: string, workspace: (target: string) => Promise<string | null>) => {
  const entries = await fs.readdir(fromDir, { withFileTypes: true }).catch(() => null);
  if (!entries) return;
  await fs.mkdir(toDir, { recursive: true }).catch((error: unknown) => {
    throw new DirectoryLinkError(toDir, error);
  });
  await Promise.all(
    entries.map(async (entry) => {
      const from = path.join(fromDir, entry.name);
      const to = path.join(toDir, entry.name);
      if (entry.isDirectory() && entry.name.startsWith("@")) return linkModuleEntries(from, to, workspace);
      const target = (await realPath(from)) ?? from;
      const isFile = entry.isFile() || (entry.isSymbolicLink() && (await fs.stat(target).then((s) => s.isFile(), () => false)));
      if (!isFile) return linkDirectory((await workspace(target)) ?? target, to);
      await fs.copyFile(target, to).catch((error: unknown) => {
        throw new DirectoryLinkError(to, error);
      });
    }),
  );
};

const linksWorkspace = async (dir: string, workspace: (target: string) => Promise<string | null>): Promise<boolean> => {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const from = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name.startsWith("@")) {
      if (await linksWorkspace(from, workspace)) return true;
    } else if (entry.isSymbolicLink()) {
      const target = await realPath(from);
      if (target && (await workspace(target))) return true;
    }
  }
  return false;
};

/** Links `cwd`'s installed packages into `scratch`, with every workspace package resolving to the scratch tree's own
 * copy. The root folder stays one link when it holds no workspace package, so package files keep the ids they have in
 * `cwd` (the transpiler names them by the root's real `node_modules`). */
export const linkNodeModules = async (cwd: string, scratch: string) => {
  const source = (await realPath(cwd)) ?? path.resolve(cwd);
  const workspace = async (target: string) => {
    const relative = path.relative(source, target);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || relative.split(path.sep).includes("node_modules")) return null;
    const own = path.join(scratch, relative);
    return (await fs.stat(own).catch(() => null))?.isDirectory() ? own : null;
  };
  const rootModules = path.join(cwd, "node_modules");
  const packages = await fs.readdir(path.join(scratch, "packages"), { withFileTypes: true }).catch(() => []);
  await Promise.all([
    linksWorkspace(rootModules, workspace).then((mixed) =>
      mixed ? linkModuleEntries(rootModules, path.join(scratch, "node_modules"), workspace) : linkDirectory(rootModules, path.join(scratch, "node_modules")),
    ),
    ...packages.map((entry) =>
      entry.isDirectory()
        ? linkModuleEntries(path.join(cwd, "packages", entry.name, "node_modules"), path.join(scratch, "packages", entry.name, "node_modules"), workspace)
        : undefined,
    ),
  ]);
};

export const linkFailureOutput = (error: DirectoryLinkError) =>
  [
    "The build check couldn't run on this computer, because the app's packages could not be linked into the check's scratch folder:",
    error.message,
    "Nothing is known to be wrong with the change itself. Make it in a draft, link the draft's packages there (packages/desktop/scripts/draft-deps.ts), and check that the host bundle builds (packages/desktop-rune/host/services/host-bundle-build.ts).",
  ].join("\n");

export const copyEnvFiles = async (cwd: string, scratch: string) => {
  const dir = path.join("packages", "desktop-rune");
  const names = await fs.readdir(path.join(cwd, dir)).catch(() => [] as string[]);
  const envNames = names.filter((name) => name.startsWith(".env"));
  if (envNames.length === 0) return;
  await fs.mkdir(path.join(scratch, dir), { recursive: true });
  await Promise.all(
    envNames.map(async (name) => {
      const target = path.join(scratch, dir, name);
      if (await fs.stat(target).catch(() => null)) return;
      await fs.copyFile(path.join(cwd, dir, name), target).catch(() => undefined);
    }),
  );
};

let cachedHostInputs: { file: string; mtimeMs: number; size: number; inputs: Set<string> } | null = null;

const recordedHostInputs = async (cwd: string) => {
  const file = path.join(cwd, RUNE_HOST_BUILD);
  try {
    const stat = await fs.stat(file);
    if (
      cachedHostInputs &&
      cachedHostInputs.file === file &&
      cachedHostInputs.mtimeMs === stat.mtimeMs &&
      cachedHostInputs.size === stat.size
    ) {
      return cachedHostInputs.inputs;
    }
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as {
      stamps?: Record<string, unknown>;
    };
    const inputs = new Set<string>();
    for (const key of Object.keys(parsed.stamps ?? {})) {
      const relative = path.isAbsolute(key) ? path.relative(cwd, key) : key;
      if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
        inputs.add(relative.split(path.sep).join("/"));
      }
    }
    cachedHostInputs = { file, mtimeMs: stat.mtimeMs, size: stat.size, inputs };
    return inputs;
  } catch {
    return new Set<string>();
  }
};

const recordedBundleInputs = recordedHostInputs;

export const changesMainBundle = async (cwd: string, files: string[]) => {
  const recorded = await recordedBundleInputs(cwd);
  return files.some((file) => recorded.has(file));
};

export const touchesBundleInputs = async (cwd: string, files: string[]) => {
  const recorded = await recordedBundleInputs(cwd);
  return files.some(
    (file) =>
      recorded.has(file) ||
      !file.includes("/") ||
      file.startsWith("packages/contracts/") ||
      file.startsWith("packages/desktop/") ||
      file.startsWith("packages/node-shared/") ||
      file.startsWith("packages/runtime/") ||
      file.startsWith("packages/desktop-rune/ui/shared/i18n/") ||
      file.startsWith("packages/desktop-rune/.env") ||
      file.startsWith("packages/desktop-rune/host/") ||
      file.startsWith("packages/desktop-rune/main/") ||
      path.posix.basename(file) === "package.json" ||
      path.posix.basename(file).startsWith("tsconfig") ||
      path.posix.basename(file) === "bun.lock",
  );
};

const changedFiles = async (cwd: string, from: string, to: string) => {
  const changed = await gitRaw(cwd, ["diff", "--name-only", "-z", "--no-renames", from, to]);
  return changed.code === 0 ? changed.stdout.split("\0").filter(Boolean) : null;
};

export type ScratchBuild =
  | { ok: true; ms: number; bootBundles?: string; runtimeChecked?: boolean }
  | { ok: false; ms: number; output: string };

export type KeepBootBundles = { into: string; env: Record<string, string | undefined>; log: Log; bun?: string };

export type WarmUnits = { engine: string; log: Log };

/** This engine's VM hosts the app and boots the version being applied: a restart that changes neither the engine nor
 * the installed packages. */
export const engineRunsNextBoot = (mode: string, paths: string[], install: boolean): boolean =>
  hostRunsInEngine() && mode === "restart" && !install && !paths.includes(LAUNCHER_MANIFEST);

const BOOT_BUNDLES = path.join("packages", "desktop-rune", "scripts", "build-boot-bundles.ts");
const ADOPT_BOOT_BUNDLES = path.join("packages", "desktop-rune", "scripts", "adopt-boot-bundles.ts");
const BOOT_CACHE = path.join("packages", "desktop-rune", ".cache");
const BOOT_BUNDLES_TIMEOUT_MS = 3 * 60_000;
const RUNE = path.join("packages", "desktop-rune");
const GRAPH_CONFIGS = path.join(RUNE, ".cache", "js-graphs", "boot-configs");
const WARM_UNITS_TIMEOUT_MS = 3 * 60_000;

/** Compiles the boot graphs of `checkout` with the engine that will run them and keeps their snapshots, so the next
 * launch loads every unit instead of transforming and compiling. `unitsInto`: a checkout whose unit cache receives the
 * units (a staged tree warming the live one). */
export const warmEngineUnits = async (
  engine: string,
  checkout: string,
  log: Log,
  options: ScratchOptions & { unitsInto?: string; timeoutMs?: number } = {},
): Promise<boolean> => {
  const startedAt = Date.now();
  const rune = path.join(checkout, RUNE);
  try {
    const result = await run(engine, ["--warm-units", rune], {
      cwd: rune,
      env: options.unitsInto ? { STELLA_JS_UNIT_ROOT: path.join(options.unitsInto, RUNE) } : {},
      timeoutMs: options.timeoutMs ?? WARM_UNITS_TIMEOUT_MS,
      background: options.background,
      signal: options.signal,
    });
    log("app-source.units-warmed", {
      code: result.code,
      ms: Date.now() - startedAt,
      staged: Boolean(options.unitsInto),
      output: `${result.stdout}\n${result.stderr}`.trim().slice(-OUTPUT_LIMIT),
    });
    return result.code === 0;
  } catch (error) {
    log("app-source.units-warmed", { code: -1, ms: Date.now() - startedAt, message: error instanceof Error ? error.message : String(error) });
    return false;
  }
};

const isFile = (file: string) => fs.stat(file).then((s) => s.isFile(), () => false);

const moveDir = async (from: string, to: string) => {
  try {
    await fs.rename(from, to);
  } catch {
    await fs.cp(from, to, { recursive: true });
  }
};

const keepBootBundlesFrom = async (
  scratch: string,
  keep: KeepBootBundles,
  options: ScratchOptions,
  filtered: boolean,
): Promise<string | undefined> => {
  const startedAt = Date.now();
  const script = path.join(scratch, BOOT_BUNDLES);
  if (!(await isFile(script))) return undefined;
  const bun = keep.bun ?? bunExecutable();
  try {
    const result = await run(bun, [script, ...(bun === bunExecutable() ? ["--ui-only"] : []), "--record"], {
      cwd: scratch,
      env: keep.env,
      timeoutMs: BOOT_BUNDLES_TIMEOUT_MS,
      ...options,
    });
    const recorded = await Promise.all(
      ["host", "ui"].map((name) => isFile(path.join(scratch, BOOT_CACHE, name, "inputs.json"))),
    );
    if (result.code !== 0 || recorded.some((found) => !found)) {
      keep.log("app-source.boot-bundles-built", {
        code: result.code,
        ms: Date.now() - startedAt,
        output: `${result.stdout}\n${result.stderr}`.trim().slice(-OUTPUT_LIMIT),
      });
      return undefined;
    }
    await fs.rm(keep.into, { recursive: true, force: true });
    await fs.mkdir(keep.into, { recursive: true });
    for (const name of ["host", "ui"]) await moveDir(path.join(scratch, BOOT_CACHE, name), path.join(keep.into, name));
    await fs.writeFile(path.join(keep.into, "left-out.json"), JSON.stringify(filtered ? SCRATCH_SKIP_PREFIXES : []));
    keep.log("app-source.boot-bundles-built", { code: 0, ms: Date.now() - startedAt });
    return keep.into;
  } catch (error) {
    keep.log("app-source.boot-bundles-built", {
      code: -1,
      ms: Date.now() - startedAt,
      message: error instanceof Error ? error.message : String(error),
    });
    await fs.rm(keep.into, { recursive: true, force: true }).catch(() => undefined);
    return undefined;
  }
};

export const adoptBootBundles = async (cwd: string, kept: string, log: Log): Promise<boolean> => {
  const startedAt = Date.now();
  const script = path.join(cwd, ADOPT_BOOT_BUNDLES);
  try {
    if (!(await isFile(script))) return false;
    const result = await run(bunExecutable(), [script, kept], { cwd, timeoutMs: 60_000 });
    const line = result.stdout.trim().split("\n").pop() ?? "";
    type Detail = { checkMs?: number; moveMs?: number; recordMs?: number; read?: number; vouched?: number; moved?: boolean };
    let outcome: Record<string, { adopted: boolean; why?: string; detail?: Detail }> = {};
    try {
      outcome = JSON.parse(line) as typeof outcome;
    } catch {}
    const adopted = Boolean(outcome.host?.adopted && outcome.ui?.adopted);
    log("app-source.boot-bundles-adopted", {
      code: result.code,
      ms: Date.now() - startedAt,
      host: outcome.host?.adopted ? true : (outcome.host?.why ?? "?"),
      ui: outcome.ui?.adopted ? true : (outcome.ui?.why ?? "?"),
      detail: (["host", "ui"] as const)
        .map((name) => {
          const d = outcome[name]?.detail;
          return d ? `${name} check ${d.checkMs} (read ${d.read}, git ${d.vouched}) ${d.moved ? "move" : "copy"} ${d.moveMs} record ${d.recordMs}` : `${name} ?`;
        })
        .join(" | "),
      ...(result.code === 0 ? {} : { output: `${result.stdout}\n${result.stderr}`.trim().slice(-OUTPUT_LIMIT) }),
    });
    return adopted;
  } catch (error) {
    log("app-source.boot-bundles-adopted", {
      code: -1,
      ms: Date.now() - startedAt,
      message: error instanceof Error ? error.message : String(error),
    });
    return false;
  } finally {
    await fs.rm(kept, { recursive: true, force: true }).catch(() => undefined);
  }
};

const START_CHECK = path.join("packages", "runtime", "headless", "start-check.ts");
const START_CHECK_TIMEOUT_MS = 5 * 60_000;

export type RuntimeStartCheck =
  | { ok: true; ms: number; skipped?: string; aot?: string }
  | { ok: false; ms: number; step: string; output: string; definite: boolean };

/** Steps whose failure says the version's own code doesn't start, whatever this computer is doing. */
const DEFINITE_STEPS = new Set(["aot", "worker", "extensions", "harness"]);

/**
 * Starts `tree`'s runtime the way the app does, in a throwaway data folder with no account and no network, with that
 * tree's own `start-check.ts`: its precompiled build has to compile (unless `aot` is false), its worker has to come up
 * with every extension loaded, and a chat's agent harness has to open. A version without the script predates the check
 * and is let through as before.
 */
export const checkRuntimeStarts = async (
  tree: string,
  log: Log,
  options: ScratchOptions & { work: string; aot?: boolean; interfaceOnly?: boolean; why?: string },
): Promise<RuntimeStartCheck> => {
  const startedAt = Date.now();
  const script = path.join(tree, START_CHECK);
  if (!(await isFile(script))) {
    log("app-source.runtime-check", { ok: true, skipped: "this version has no start check", why: options.why });
    return { ok: true, ms: 0, skipped: "this version has no start check" };
  }
  let result: { code: number; stdout: string; stderr: string } | null = null;
  let failure = "";
  try {
    result = await run(
      bunExecutable(),
      [script, "--work", options.work, ...(options.aot === false ? ["--no-aot"] : []), ...(options.interfaceOnly ? ["--interface-only"] : [])],
      { cwd: tree, timeoutMs: START_CHECK_TIMEOUT_MS, background: options.background, signal: options.signal },
    );
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    await removeScratchDir(options.work).catch(() => undefined);
  }
  const ms = Date.now() - startedAt;
  const verdict = (result?.stdout ?? "")
    .split("\n")
    .reverse()
    .map((line) => {
      try {
        return JSON.parse(line) as { kind?: string; ok?: boolean; step?: string; detail?: string; aot?: string; interface?: string };
      } catch {
        return null;
      }
    })
    .find((line) => line?.kind === "start-check");
  if (verdict?.ok === true && result?.code === 0) {
    log("app-source.runtime-check", { ok: true, ms, aot: verdict.aot, interface: verdict.interface, why: options.why });
    return { ok: true, ms, ...(verdict.aot ? { aot: verdict.aot } : {}) };
  }
  const step = verdict?.step ?? (failure ? "check" : "worker");
  const output = [
    step === "aot"
      ? "Stella's precompiled runtime doesn't build from this version:"
      : step === "check" || step === "timeout"
        ? "Stella's runtime couldn't be started to check this version:"
        : step === "interface"
          ? "Stella's interface doesn't start with this version:"
          : "Stella's runtime doesn't start with this version:",
    verdict?.detail || failure || `${result?.stdout ?? ""}\n${result?.stderr ?? ""}`.trim(),
  ]
    .join("\n")
    .slice(0, OUTPUT_LIMIT);
  const definite = DEFINITE_STEPS.has(step);
  log("app-source.runtime-check", { ok: false, ms, step, definite, why: options.why, output: output.slice(0, 1_500) });
  return { ok: false, ms, step, output, definite };
};
export const buildOnScratch = async (args: {
  cwd: string;
  commit: string;
  scratch: string;
  nodeModulesSource?: string;
  background?: boolean;
  signal?: AbortSignal;
  keepBootBundles?: KeepBootBundles;
  warmUnits?: WarmUnits;
  installPackages?: boolean;
  /**
   * When the build against the linked packages fails, build once more with the commit's own packages
   * installed into the scratch copy. For a change that adds or changes packages: the linked ones are
   * this version's, so a package only the next version has fails the build, and an update that can
   * never pass it strands the install on every release that adds one.
   */
  installPackagesIfLinkedFails?: boolean;
  /** Also start the commit's runtime (checkRuntimeStarts): for a change to what the runtime worker runs. */
  checkRuntime?: { log: Log; interfaceOnly?: boolean };
  /** Only the runtime check: for a change the host bundle doesn't take. */
  skipHostBuild?: boolean;
  stagedTree?: { dir: string; skipped: number; log: Log };
  gitEnv?: NodeJS.ProcessEnv;
}): Promise<ScratchBuild> => {
  const { cwd, commit, scratch } = args;
  const options = { background: args.background, signal: args.signal };
  const startedAt = Date.now();
  // Built once for both attempts: the set depends on the commit, not on which files the scratch tree holds.
  let packageSet: ReturnType<typeof commitPackageSet> | undefined;
  const runAttempt = async (filter: boolean, install = Boolean(args.installPackages)) => {
    let staged = false;
    if (filter && args.stagedTree) {
      const { dir, log } = args.stagedTree;
      await removeScratchDir(scratch);
      try {
        // Consume once, outside the preparer's ownership, before linking in any live packages.
        await fs.rename(dir, scratch);
        const changes = await git(cwd, [`--work-tree=${scratch}`, "ls-files", "--modified", "--others", "-z"], {
          env: { GIT_INDEX_FILE: `${dir}.ready` },
        });
        staged = !changes;
      } catch { /* Evicted or incomplete: reconstruct from the approved Git object. */ }
      log("app-source.scratch-adopted", { staged, ms: Date.now() - startedAt });
    }
    const { skipped } = staged ? args.stagedTree! : await writeTree(cwd, commit, scratch, { ...options, filter, gitEnv: args.gitEnv });
    if (install) {
      packageSet ??= commitPackageSet(cwd, commit, `${scratch}-deps`, args.signal);
      const set = await packageSet;
      if (!set.ok) return { result: set.result, skipped, filter };
      await linkPackageSet(scratch, set.store).catch((error: unknown) => {
        throw error instanceof DirectoryLinkError ? error : new DirectoryLinkError(path.join(scratch, "node_modules"), error);
      });
    } else {
      await linkNodeModules(args.nodeModulesSource ?? cwd, scratch);
    }
    await copyEnvFiles(args.nodeModulesSource ?? cwd, scratch);
    const builder = path.join(scratch, RUNE_HOST_BUILDER);
    // The runtime check has its own work directory. It doesn't consume the host or UI caches.
    // Join both (even on failure) before tearing down or retrying the scratch checkout.
    const build = async () => {
      const result = args.skipHostBuild
        ? { code: 0, stdout: "", stderr: "" }
        : await run(bunExecutable(), [builder], { cwd: path.dirname(builder), timeoutMs: BUILD_TIMEOUT_MS, ...options });
      const bootBundles = result.code === 0 && args.keepBootBundles && !args.signal?.aborted
        ? await keepBootBundlesFrom(scratch, args.keepBootBundles, options, filter && skipped > 0)
        : undefined;
      return { result, bootBundles };
    };
    const [built, checked] = await Promise.allSettled([
      build(),
      args.checkRuntime && !args.signal?.aborted ? checkRuntimeStarts(scratch, args.checkRuntime.log, {
        ...options,
        work: `${scratch}-start-check`,
        ...(args.checkRuntime.interfaceOnly ? { interfaceOnly: true } : {}),
        why: filter ? "check" : "check (whole tree)",
      }) : null,
    ]);
    if (built.status === "rejected") throw built.reason;
    if (checked.status === "rejected") throw checked.reason;
    const { result, bootBundles } = built.value;
    const started = checked.value;
    // Asked about the interface alone, only that answer counts: a check that couldn't run holds nothing back.
    if (result.code !== 0 || !started || (args.checkRuntime?.interfaceOnly && (started.ok || started.step !== "interface"))) {
      return { result, skipped, filter, runtimeChecked: false, bootBundles };
    }
    return started.ok
      ? { result, skipped, filter, runtimeChecked: true, bootBundles }
      : { result: { code: 1, stdout: "", stderr: started.output }, skipped, filter, runtimeChecked: false };
  };
  try {
    let attempt;
    try {
      attempt = await runAttempt(true);
      if (attempt.result.code !== 0 && attempt.skipped > 0 && !args.signal?.aborted) {
        attempt = await runAttempt(false);
      }
      if (attempt.result.code !== 0 && args.installPackagesIfLinkedFails && !args.installPackages && !args.signal?.aborted) {
        attempt = await runAttempt(false, true);
      }
    } catch (error) {
      if (!(error instanceof DirectoryLinkError)) throw error;
      return { ok: false, ms: Date.now() - startedAt, output: linkFailureOutput(error) };
    }
    if (attempt.result.code !== 0) {
      const output = `${attempt.result.stdout}\n${attempt.result.stderr}`.trim();
      return { ok: false, ms: Date.now() - startedAt, output: output.slice(-OUTPUT_LIMIT) };
    }
    const ms = Date.now() - startedAt;
    const bootBundles = "bootBundles" in attempt ? attempt.bootBundles : undefined;
    if (args.warmUnits) {
      await fs.cp(path.join(cwd, GRAPH_CONFIGS), path.join(scratch, GRAPH_CONFIGS), { recursive: true }).catch(() => {});
      await warmEngineUnits(args.warmUnits.engine, scratch, args.warmUnits.log, { ...options, unitsInto: cwd });
    }
    return { ok: true, ms, ...(bootBundles ? { bootBundles } : {}), ...(attempt.runtimeChecked ? { runtimeChecked: true } : {}) };
  } finally {
    await removeScratchDir(scratch);
  }
};

export async function prepareWorkerTree(cwd: string, commit: string, dir: string, log: Log) {
  await fs.mkdir(dir, { recursive: true });
  const root = await fs.mkdtemp(path.join(dir, `${commit}-`));
  try {
    await writeTree(cwd, commit, root, { filter: true });
    await linkNodeModules(cwd, root);
    await copyEnvFiles(cwd, root);
    const checked = await checkRuntimeStarts(root, log, { work: `${root}-start-check`, why: "live runtime" });
    if (!checked.ok || checked.skipped) {
      await removeScratchDir(root);
      return { ok: false as const, output: checked.ok ? checked.skipped! : checked.output };
    }
    await buildRuntimeBytecode(root, bunExecutable(), log);
    return { ok: true as const, root };
  } catch (error) {
    await removeScratchDir(root).catch(() => undefined);
    throw error;
  }
}

const listFiles = async (root: string): Promise<string[]> => {
  const out: string[] = [];
  const walk = async (dir: string, rel: string) => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), relPath);
      else out.push(relPath);
    }
  };
  await walk(root, "");
  return out;
};

const sameBytes = async (a: string, b: string) => {
  const [left, right] = await Promise.all([fs.readFile(a).catch(() => null), fs.readFile(b).catch(() => null)]);
  return left !== null && right !== null && left.equals(right);
};

/**
 * Makes `root`'s runtime extensions (`packages/runtime/extensions/`) the ones `commit` has, file by file: a changed file
 * is replaced by a rename (a reader never sees half a file), a file `commit` lacks is removed. The folder itself stays,
 * so a runtime watching it keeps its watch. For a runtime that runs from its own copy of Stella (a live worker tree):
 * it reads its extensions there, not in the checkout. Returns how many files changed.
 */
export async function syncRuntimeExtensions(cwd: string, commit: string, root: string): Promise<number> {
  const scratch = path.join(root, `.stella-extensions-${randomUUID().slice(0, 8)}`);
  const index = `${scratch}.index`;
  const gitOptions = { env: { GIT_INDEX_FILE: index } };
  try {
    await fs.mkdir(scratch, { recursive: true });
    await git(cwd, ["read-tree", commit], gitOptions);
    const files = (await git(cwd, ["ls-files", "-z", "--", RUNTIME_EXTENSIONS_DIR], gitOptions)).split("\0").filter(Boolean);
    if (files.length > 0) {
      await git(cwd, ["checkout-index", "-f", "-z", "--stdin", `--prefix=${scratch}${path.sep}`], {
        ...gitOptions,
        input: `${files.join("\0")}\0`,
      });
    }
    const from = path.join(scratch, ...RUNTIME_EXTENSIONS_DIR.split("/"));
    const into = path.join(root, ...RUNTIME_EXTENSIONS_DIR.split("/"));
    const wanted = new Set(await listFiles(from));
    let changed = 0;
    for (const rel of wanted) {
      const source = path.join(from, ...rel.split("/"));
      const target = path.join(into, ...rel.split("/"));
      if (await sameBytes(source, target)) continue;
      await fs.mkdir(path.dirname(target), { recursive: true });
      const temp = `${target}.${randomUUID().slice(0, 8)}.tmp`;
      await fs.copyFile(source, temp);
      await fs.rename(temp, target);
      changed += 1;
    }
    for (const rel of await listFiles(into)) {
      if (wanted.has(rel)) continue;
      await fs.rm(path.join(into, ...rel.split("/")), { force: true });
      changed += 1;
    }
    return changed;
  } finally {
    await fs.rm(index, { force: true }).catch(() => undefined);
    await removeScratchDir(scratch).catch(() => undefined);
  }
}

export async function pruneWorkerTrees(dir: string, keep: string) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    if (path.resolve(file) !== path.resolve(keep)) await removeScratchDir(file);
  }
}

const RUNTIME_BYTECODE_BUILDER = path.join("packages", "runtime", "scripts", "build-worker-bytecode.mjs");
const RUNTIME_BYTECODE_TIMEOUT_MS = 2 * 60_000;

/**
 * Builds the runtime worker's bytecode in the checkout at `cwd` with `bun` (the one the next start runs the worker on),
 * so a restart into a version whose runtime changed starts its worker from bytecode instead of transforming its sources.
 * Stamped by the files on disk, so it runs in the live checkout after the move. A failure only costs that speed: the
 * worker starts from source and builds it in the background as before.
 */
export const buildRuntimeBytecode = async (cwd: string, bun: string, log: Log): Promise<boolean> => {
  const startedAt = Date.now();
  const script = path.join(cwd, RUNTIME_BYTECODE_BUILDER);
  try {
    if (!(await isFile(script))) return false;
    const result = await run(bun, [script, "--no-aot"], {
      cwd,
      env: { STELLA_BUN_PATH: bun },
      timeoutMs: RUNTIME_BYTECODE_TIMEOUT_MS,
    });
    log("app-source.runtime-bytecode-built", {
      code: result.code,
      ms: Date.now() - startedAt,
      ...(result.code === 0 ? {} : { output: `${result.stdout}\n${result.stderr}`.trim().slice(-OUTPUT_LIMIT) }),
    });
    return result.code === 0;
  } catch (error) {
    log("app-source.runtime-bytecode-built", {
      code: -1,
      ms: Date.now() - startedAt,
      message: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
};
export const checkMergedUpdate = async (
  cwd: string,
  commit: string,
  scratch: string,
  log: Log,
  options: { background?: boolean; signal?: AbortSignal; gitEnv?: NodeJS.ProcessEnv; nodeModulesSource?: string; files?: string[]; keepBootBundles?: KeepBootBundles; warmUnits?: WarmUnits; release?: boolean } = {},
): Promise<GateResult> => {
  // A release merged onto the person's changes (`release`) always has its interface started, whatever files it touches.
  const files = options.files ?? (await changedFiles(cwd, "HEAD", commit));
  const runtime = !files || touchesRuntimeSource(files);
  if (files && !runtime && !options.release && !(await touchesBundleInputs(cwd, files))) {
    log("app-source.update-gate", { code: 0, ms: 0, skipped: "no build inputs changed" });
    return { ok: true };
  }
  // A change to the packages is built and checked against its own, installed into the scratch tree: the boot bundles
  // it keeps then hold what the restart installs.
  const hasDepFiles = files ? installs(files) : false;
  const result = await buildOnScratch({
    cwd,
    commit,
    scratch,
    ...options,
    ...(hasDepFiles && !options.nodeModulesSource ? { installPackages: true } : {}),
    ...(runtime ? { checkRuntime: { log } } : options.release ? { checkRuntime: { log, interfaceOnly: true } } : {}),
  });
  log("app-source.update-gate", { code: result.ok ? 0 : 1, ms: result.ms, runtime });
  return result.ok
    ? { ok: true, ...(result.bootBundles ? { bootBundles: result.bootBundles } : {}), ...(result.runtimeChecked ? { runtimeChecked: true } : {}) }
    : { ok: false, output: result.output };
};

export const prepareInstallAhead = async (cwd: string, log: Log): Promise<boolean> => {
  const startedAt = Date.now();
  const bun = process.env.STELLA_BUN_PATH?.trim() || "bun";
  try {
    const result = await run(
      bun,
      [path.join(cwd, "packages", "desktop", "scripts", "prepare-install.mjs")],
      { cwd, timeoutMs: 10 * 60_000 },
    );
    log("app-source.prepare-install", { code: result.code, ms: Date.now() - startedAt });
    return result.code === 0;
  } catch (error) {
    log("app-source.prepare-install", {
      code: -1,
      ms: Date.now() - startedAt,
      message: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
};

const lockedPackages = (text: string) => {
  const found = new Set<string>();
  try {
    const parsed = JSON.parse(text.replace(/,(\s*[}\]])/g, "$1")) as {
      packages?: Record<string, unknown>;
    };
    for (const entry of Object.values(parsed.packages ?? {})) {
      if (!Array.isArray(entry)) continue;
      const [spec, registry] = entry as unknown[];
      if (typeof spec !== "string" || registry !== "") continue;
      const at = spec.lastIndexOf("@");
      if (at <= 0 || !/^\d/.test(spec.slice(at + 1))) continue;
      found.add(spec);
    }
  } catch {}
  return found;
};

/**
 * `commit`'s packages, installed into the short-path package set drafts use (draft-deps.ts), never inside the job's
 * scratch folder: bun's store nests every package as node_modules/.bun/<name>@<version>+<hash>/node_modules/<name>/…,
 * and under a Windows userData job folder those paths pass 260 characters (ENAMETOOLONG). The set is built from the
 * commit's manifests checked out in `manifests`, shared with a draft on the same packages, and kept for the restart.
 */
const commitPackageSet = async (
  cwd: string,
  commit: string,
  manifests: string,
  signal?: AbortSignal,
): Promise<{ ok: true; store: string } | { ok: false; result: { code: number; stdout: string; stderr: string } }> => {
  try {
    await writeManifests(cwd, commit, manifests, signal);
    const set = await ensurePackageSet({
      source: manifests,
      appRoot: cwd,
      timeoutMs: 10 * 60_000,
      background: true,
      ...(signal ? { signal } : {}),
    });
    if (set.built) await pruneUnusedPackageSets(cwd, [set.fingerprint]);
    return { ok: true, store: set.store };
  } catch (error) {
    return { ok: false, result: { code: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) } };
  } finally {
    await removeScratchDir(manifests).catch(() => undefined);
  }
};

export const warmDependencies = async (args: {
  cwd: string;
  from: string;
  to: string;
  scratch: string;
  log: Log;
  signal?: AbortSignal;
}): Promise<void> => {
  const { cwd, from, to, scratch, log, signal } = args;
  const startedAt = Date.now();
  const lock = async (commit: string) =>
    (await gitRaw(cwd, ["show", `${commit}:bun.lock`], { signal })).stdout;
  try {
    const [beforeRaw, afterRaw] = await Promise.all([lock(from), lock(to)]);
    if (beforeRaw === afterRaw) return;
    const before = lockedPackages(beforeRaw);
    const added = [...lockedPackages(afterRaw)].filter((spec) => !before.has(spec));
    if (added.length === 0) return;
    const set = await commitPackageSet(cwd, to, scratch, signal);
    log("app-source.prepare-deps", {
      packages: added.length,
      code: set.ok ? 0 : set.result.code,
      ms: Date.now() - startedAt,
      ...(set.ok ? {} : { output: set.result.stderr.slice(-OUTPUT_LIMIT) }),
    });
  } catch (error) {
    log("app-source.prepare-deps", {
      code: -1,
      ms: Date.now() - startedAt,
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    await fs.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
};
