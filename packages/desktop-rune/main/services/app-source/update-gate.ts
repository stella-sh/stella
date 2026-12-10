import { promises as fs } from "node:fs";
import path from "node:path";
import { DirectoryLinkError, linkDirectory, removeScratchDir } from "@stella/node-shared/app-source/dir-links.js";
import { git, gitRaw, run } from "@stella/node-shared/app-source/git.js";
import { classifyDepsStatic, inspectStagedPackages, type DepTarget } from "./dep-classify.js";
import { installs, LAUNCHER_MANIFEST } from "./update-plan.js";
import { hostRunsInEngine } from "@stella/node-shared/shared/engine-native";
import { bunExecutable } from "@stella/node-shared/shared/bun-executable";
import { manifestEscapes } from "@stella/node-shared/app-source/draft-deps.js";
import { touchesRuntimeSource } from "@stella/node-shared/shared/runtime-source-stamp.js";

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

const writeTree = async (
  cwd: string,
  commit: string,
  scratch: string,
  options: ScratchOptions & { filter?: boolean },
): Promise<{ skipped: number }> => {
  await removeScratchDir(scratch);
  await fs.mkdir(scratch, { recursive: true });
  const index = `${scratch}.index`;
  const env = { GIT_INDEX_FILE: index };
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

const writeManifests = async (cwd: string, commit: string, scratch: string, signal?: AbortSignal) => {
  await removeScratchDir(scratch);
  await fs.mkdir(scratch, { recursive: true });
  const index = `${scratch}.index`;
  const gitOptions = { env: { GIT_INDEX_FILE: index }, background: true, signal };
  try {
    await git(cwd, ["read-tree", commit], gitOptions);
    const files = (await git(cwd, ["ls-files", "-z"], gitOptions))
      .split("\0")
      .filter(
        (file) =>
          file &&
          (!file.includes("/") || file.startsWith("patches/") || path.posix.basename(file) === "package.json"),
      );
    await git(cwd, ["checkout-index", "-f", "-z", "--stdin", `--prefix=${scratch}${path.sep}`], {
      ...gitOptions,
      input: `${files.join("\0")}\0`,
    });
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
  options: ScratchOptions & { work: string; aot?: boolean; why?: string },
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
      [script, "--work", options.work, ...(options.aot === false ? ["--no-aot"] : [])],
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
        return JSON.parse(line) as { kind?: string; ok?: boolean; step?: string; detail?: string; aot?: string };
      } catch {
        return null;
      }
    })
    .find((line) => line?.kind === "start-check");
  if (verdict?.ok === true && result?.code === 0) {
    log("app-source.runtime-check", { ok: true, ms, aot: verdict.aot, why: options.why });
    return { ok: true, ms, ...(verdict.aot ? { aot: verdict.aot } : {}) };
  }
  const step = verdict?.step ?? (failure ? "check" : "worker");
  const output = [
    step === "aot"
      ? "Stella's precompiled runtime doesn't build from this version:"
      : step === "check" || step === "timeout"
        ? "Stella's runtime couldn't be started to check this version:"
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
  checkRuntime?: { log: Log };
  /** Only the runtime check: for a change the host bundle doesn't take. */
  skipHostBuild?: boolean;
}): Promise<ScratchBuild> => {
  const { cwd, commit, scratch } = args;
  const options = { background: args.background, signal: args.signal };
  const startedAt = Date.now();
  const runAttempt = async (filter: boolean, install = Boolean(args.installPackages)) => {
    const { skipped } = await writeTree(cwd, commit, scratch, { ...options, filter });
    if (install) {
      const installed = await installPackagesIn(scratch, args.signal);
      if (installed.code !== 0) return { result: installed, skipped, filter };
    } else {
      await linkNodeModules(args.nodeModulesSource ?? cwd, scratch);
    }
    await copyEnvFiles(cwd, scratch);
    const builder = path.join(scratch, RUNE_HOST_BUILDER);
    const result = args.skipHostBuild
      ? { code: 0, stdout: "", stderr: "" }
      : await run(bunExecutable(), [builder], {
          cwd: path.dirname(builder),
          timeoutMs: BUILD_TIMEOUT_MS,
          ...options,
        });
    if (result.code !== 0 || !args.checkRuntime || args.signal?.aborted) return { result, skipped, filter, runtimeChecked: false };
    const started = await checkRuntimeStarts(scratch, args.checkRuntime.log, {
      ...options,
      work: `${scratch}-start-check`,
      why: filter ? "check" : "check (whole tree)",
    });
    return started.ok
      ? { result, skipped, filter, runtimeChecked: true }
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
    const bootBundles = args.keepBootBundles ? await keepBootBundlesFrom(scratch, args.keepBootBundles, options, attempt.filter && attempt.skipped > 0) : undefined;
    if (args.warmUnits) {
      await fs.cp(path.join(cwd, GRAPH_CONFIGS), path.join(scratch, GRAPH_CONFIGS), { recursive: true }).catch(() => {});
      await warmEngineUnits(args.warmUnits.engine, scratch, args.warmUnits.log, { ...options, unitsInto: cwd });
    }
    return { ok: true, ms, ...(bootBundles ? { bootBundles } : {}), ...(attempt.runtimeChecked ? { runtimeChecked: true } : {}) };
  } finally {
    await removeScratchDir(scratch);
  }
};

export type StagedDepResult =
  | { ok: true; pureJs: true; inspected: number; stagedDir: string; ms: number; cleanup: () => Promise<void> }
  | { ok: true; pureJs: false; reason: string; ms: number }
  | { ok: false; output: string; ms: number };

export const stageAndClassifyDependencies = async (args: {
  cwd: string;
  to: string;
  scratch: string;
  targets: DepTarget[];
  allowEmptyForRemovalOnly?: boolean;
  log: Log;
  background?: boolean;
  signal?: AbortSignal;
}): Promise<StagedDepResult> => {
  const { cwd, to, scratch, targets, allowEmptyForRemovalOnly, log, background, signal } = args;
  const startedAt = Date.now();
  const cleanup = async () => {
    await removeScratchDir(scratch).catch(() => undefined);
  };
  try {
    await writeManifests(cwd, to, scratch, signal);
    const install = await installPackagesIn(scratch, signal, background ?? true);
    if (install.code !== 0) {
      await cleanup();
      const output = `${install.stdout}\n${install.stderr}`.trim().slice(-OUTPUT_LIMIT);
      log("app-source.stage-deps-failed", { code: install.code, ms: Date.now() - startedAt });
      return { ok: false, output: output || `bun install exited with code ${install.code}`, ms: Date.now() - startedAt };
    }
    const inspected = await inspectStagedPackages(scratch, targets, { allowEmptyForRemovalOnly });
    const ms = Date.now() - startedAt;
    log("app-source.stage-deps", {
      code: 0,
      pureJs: inspected.pureJs,
      ...(inspected.pureJs ? { inspected: inspected.inspected } : { reason: inspected.reason }),
      ms,
    });
    if (!inspected.pureJs) {
      await cleanup();
      return { ok: true, pureJs: false, reason: inspected.reason, ms };
    }
    return { ok: true, pureJs: true, inspected: inspected.inspected, stagedDir: scratch, ms, cleanup };
  } catch (error) {
    await cleanup();
    return {
      ok: false,
      output: error instanceof Error ? error.message : String(error),
      ms: Date.now() - startedAt,
    };
  }
};

export const checkMergedUpdate = async (
  cwd: string,
  commit: string,
  scratch: string,
  log: Log,
  options: { background?: boolean; signal?: AbortSignal; nodeModulesSource?: string; files?: string[]; keepBootBundles?: KeepBootBundles; warmUnits?: WarmUnits } = {},
): Promise<GateResult> => {
  const files = options.files ?? (await changedFiles(cwd, "HEAD", commit));
  const runtime = !files || touchesRuntimeSource(files);
  if (files && !runtime && !(await touchesBundleInputs(cwd, files))) {
    log("app-source.update-gate", { code: 0, ms: 0, skipped: "no build inputs changed" });
    return { ok: true };
  }
  let stagedCleanup: (() => Promise<void>) | null = null;
  let nodeModulesSource = options.nodeModulesSource;
  try {
    const hasDepFiles = files ? installs(files) : false;
    if (!nodeModulesSource && hasDepFiles && files) {
      const staticCls = await classifyDepsStatic(cwd, "HEAD", commit, files, options.signal);
      if (staticCls.pureJs && staticCls.requiresInstall) {
        const staged = await stageAndClassifyDependencies({
          cwd,
          to: commit,
          scratch: `${scratch}-gate-deps`,
          targets: staticCls.targets,
          allowEmptyForRemovalOnly: staticCls.removed.length > 0,
          log,
          background: options.background,
          signal: options.signal,
        });
        if (!staged.ok) {
          return { ok: false, output: staged.output };
        }
        if (staged.pureJs) {
          nodeModulesSource = staged.stagedDir;
          stagedCleanup = staged.cleanup;
        }
      }
    }
    const result = await buildOnScratch({
      cwd,
      commit,
      scratch,
      ...options,
      nodeModulesSource,
      installPackagesIfLinkedFails: hasDepFiles && !nodeModulesSource,
      ...(runtime ? { checkRuntime: { log } } : {}),
    });
    log("app-source.update-gate", { code: result.ok ? 0 : 1, ms: result.ms, runtime });
    return result.ok
      ? { ok: true, ...(result.bootBundles ? { bootBundles: result.bootBundles } : {}), ...(result.runtimeChecked ? { runtimeChecked: true } : {}) }
      : { ok: false, output: result.output };
  } finally {
    await stagedCleanup?.();
  }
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

const installPackagesIn = async (dir: string, signal?: AbortSignal, background = true) => {
  const escapes = manifestEscapes(dir);
  if (escapes.length > 0) {
    return { code: 1, stdout: "", stderr: `The change's package manifests name paths outside it or through a link: ${escapes.slice(0, 5).join(", ")}` };
  }
  return run(process.env.STELLA_BUN_PATH?.trim() || "bun", ["install", "--frozen-lockfile", "--ignore-scripts", "--no-summary", "--filter", "!./"], {
    cwd: dir,
    timeoutMs: 10 * 60_000,
    background,
    signal,
  });
};

const installManifests = async (cwd: string, to: string, scratch: string, signal?: AbortSignal) => {
  await writeManifests(cwd, to, scratch, signal);
  return installPackagesIn(scratch, signal);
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
    const install = await installManifests(cwd, to, scratch, signal);
    log("app-source.prepare-deps", { packages: added.length, code: install.code, ms: Date.now() - startedAt });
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
