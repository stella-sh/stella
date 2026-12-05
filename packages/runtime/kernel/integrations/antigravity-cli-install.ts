import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  findExternalCliPath,
  findUnrunnableExternalCliPath,
} from "@stella/node-shared/integrations/external-cli-resolution.js";
import { waitForCliInstall } from "@stella/node-shared/integrations/cli-install-lock.js";
import { claudeCliCommandEnv, runCliCommand } from "./claude-cli-command.js";
import { antigravityHomeFor, askAntigravityCli } from "./antigravity-cli-status.js";
import { CLI_REPAIR_TIMEOUT_MS, cliRealPath, createCliKeeper, type CliInstall, type CliRepairOutcome } from "./cli-keeper.js";
import { updateCli, type CliUpdateOutcome } from "./cli-update.js";
import { isAntigravityStandIn, standInAntigravityLaunch } from "./stand-in/antigravity-cli-launch.js";

const INSTALLER_SH = "https://antigravity.google/cli/install.sh";
const INSTALLER_PS1 = "https://antigravity.google/cli/install.ps1";
const DOWNLOAD_TIMEOUT_MS = 30_000;
const MINIMUM_VERSION = "1.5.14";

const STAGING_PREFIX = ".stella-agy-";

export type AntigravityCliInstallMethod = "google" | "other";
type Install = CliInstall<AntigravityCliInstallMethod>;

const PROGRAM = process.platform === "win32" ? "agy.exe" : "agy";

const installDirectory = (env: NodeJS.ProcessEnv): string =>
  process.platform === "win32"
    ? path.join(env.LOCALAPPDATA?.trim() || path.join(os.homedir(), "AppData", "Local"), "agy", "bin")
    : path.join(env.HOME?.trim() || os.homedir(), ".local", "bin");

const installedAt = (env: NodeJS.ProcessEnv): string => path.join(installDirectory(env), PROGRAM);

export const findAntigravityCli = (env: NodeJS.ProcessEnv = process.env): string | undefined =>
  isAntigravityStandIn() ? standInAntigravityLaunch().executable : (findExternalCliPath("agy", { env }) ?? undefined);

const olderThan = (version: string, minimum: string): boolean => {
  const left = version.split(".").map(Number);
  const right = minimum.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if ((left[index] ?? 0) !== (right[index] ?? 0)) return (left[index] ?? 0) < (right[index] ?? 0);
  }
  return false;
};

const methodOf = (launcher: string, env: NodeJS.ProcessEnv): AntigravityCliInstallMethod =>
  cliRealPath(launcher) === cliRealPath(installedAt(env)) ? "google" : "other";

const currentInstall = async (env: NodeJS.ProcessEnv): Promise<Install> => {
  const launcher = findAntigravityCli(env);
  if (launcher) return { launcher, method: methodOf(launcher, env), executable: launcher };
  const unrunnable = findUnrunnableExternalCliPath("agy", { env });
  if (unrunnable) {
    return { launcher: unrunnable, method: methodOf(unrunnable, env), executable: unrunnable, problem: "is there but can't be run." };
  }
  return { launcher: installedAt(env), method: "google", executable: null, problem: "isn't installed." };
};

const commandEnv = (executable: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => claudeCliCommandEnv(executable, env);

const runInstaller = async (
  directory: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
): Promise<{ exitCode: number | null; output: string }> => {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "stella-agy-install-"));
  try {
    const windows = process.platform === "win32";
    const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    const response = await fetch(windows ? INSTALLER_PS1 : INSTALLER_SH, { redirect: "follow", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!response.ok) return { exitCode: null, output: `Google's download page answered ${response.status}.` };
    const script = path.join(work, windows ? "install.ps1" : "install.sh");
    await fs.writeFile(script, await response.text(), { mode: 0o700 });
    const home = path.join(work, "home");
    await fs.mkdir(home);
    const [command, args, overrides] = windows
      ? [
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "--dir", directory, "--skip-path", "--skip-aliases"],
          {},
        ]
      : ["bash", [script, "--dir", directory], { HOME: home, SHELL: "/bin/sh", ZDOTDIR: home, XDG_CONFIG_HOME: path.join(home, ".config") }];
    const result = await runCliCommand(command, args, {
      env: { ...commandEnv(path.join(directory, PROGRAM), env), ...overrides },
      timeoutMs: CLI_REPAIR_TIMEOUT_MS,
      cwd: work,
      ...(signal ? { signal } : {}),
    });
    return { exitCode: result.exitCode, output: result.spawnError ?? result.output };
  } catch (error) {
    return { exitCode: null, output: error instanceof Error ? error.message : String(error) };
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
};

const versionOf = async (binary: string, env: NodeJS.ProcessEnv): Promise<string | null> => {
  const result = await runCliCommand(binary, ["--version"], { env: commandEnv(binary, env), timeoutMs: 15_000 });
  return result.exitCode === 0 ? (/\d+\.\d+\.\d+/u.exec(result.stdout)?.[0] ?? null) : null;
};

/**
 * On Windows Google's update sets the version it replaces aside as
 * `agy.exe.<number>.old` and never removes it. One still running can't be
 * removed and goes the next time.
 */
const removeReplacedVersions = async (env: NodeJS.ProcessEnv): Promise<void> => {
  if (process.platform !== "win32") return;
  const directory = installDirectory(env);
  const names = await fs.readdir(directory).catch(() => []);
  for (const name of names) {
    if (/^agy\.exe\.\d+\.old$/u.test(name)) await fs.rm(path.join(directory, name), { force: true }).catch(() => undefined);
  }
};

const runRepair = async (install: Install, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<CliRepairOutcome> => {
  if (await waitForCliInstall("agy", signal)) {
    const now = await currentInstall(env);
    const version = now.executable ? await versionOf(now.executable, env) : null;
    if (version && !olderThan(version, MINIMUM_VERSION)) return { status: "repaired", version, output: "" };
    install = now;
  }
  let output = "";
  if (install.executable && (await versionOf(install.executable, env))) {
    const updated = await runCliCommand(install.launcher, ["update"], {
      env: commandEnv(install.launcher, env),
      timeoutMs: CLI_REPAIR_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
    output = updated.spawnError ?? updated.output;
    const version = await versionOf(install.launcher, env);
    if (version && !olderThan(version, MINIMUM_VERSION)) return { status: "repaired", version, output };
  }
  if (install.method !== "google") return { status: "manual", how: manualRepair(install) };
  const target = installedAt(env);
  let staged: string | undefined;
  try {
    await fs.mkdir(path.dirname(target), { recursive: true });
    for (const name of await fs.readdir(path.dirname(target))) {
      if (name.startsWith(STAGING_PREFIX)) await fs.rm(path.join(path.dirname(target), name), { recursive: true, force: true }).catch(() => undefined);
    }
    staged = await fs.mkdtemp(path.join(path.dirname(target), STAGING_PREFIX));
    const result = await runInstaller(staged, env, signal);
    const fresh = path.join(staged, PROGRAM);
    const version = existsSync(fresh) ? await versionOf(fresh, env) : null;
    if (!version || olderThan(version, MINIMUM_VERSION)) {
      return {
        status: "failed",
        output: [output, result.output].filter((text) => text.trim()).at(-1) || `The installer exited with code ${result.exitCode ?? "unknown"}.`,
      };
    }
    // Windows won't replace a program that is running, but lets it be renamed.
    if (process.platform === "win32") await fs.rename(target, path.join(staged, "replaced.exe")).catch(() => undefined);
    await fs.rename(fresh, target);
    return { status: "repaired", version, output: result.output };
  } catch (error) {
    return { status: "failed", output: error instanceof Error ? error.message : String(error) };
  } finally {
    if (staged) await fs.rm(staged, { recursive: true, force: true }).catch(() => undefined);
  }
};

const manualRepair = (install: Install | null): string =>
  install?.method === "other"
    ? "Reinstall or update `agy` the way it was installed, then try again."
    : "Check your internet connection, then try again.";

const unusable = (detail: { install: Install | null; problem: string; repair?: CliRepairOutcome }): Error => {
  const missing = detail.install?.executable === null;
  const repair = detail.repair;
  const why = repair?.status === "failed" ? ` ${repair.output.trim().split(/\r?\n/u).filter(Boolean).at(-1)?.slice(0, 300) ?? ""}` : "";
  const fix = repair?.status === "manual" ? repair.how : manualRepair(detail.install);
  return Object.assign(
    new Error(
      missing
        ? `Gemini couldn't be set up on this computer.${why} ${fix}`
        : `Gemini can't start on this computer: ${detail.install?.executable ?? "agy"} ${detail.problem}${why} ${fix}`,
    ),
    { code: "ANTIGRAVITY_CLI_UNUSABLE" },
  );
};

const selfCheck = async (executable: string, kept: string, env: NodeJS.ProcessEnv): Promise<string | undefined> => {
  const dataDir = env.STELLA_DATA_DIR?.trim() || process.env.STELLA_DATA_DIR?.trim();
  if (!dataDir) return undefined;
  const home = antigravityHomeFor(path.resolve(dataDir));
  if (!existsSync(home)) return undefined;
  const now = await askAntigravityCli(executable, home, commandEnv(executable, env));
  if (now.ok && now.usable && now.signedIn) return undefined;
  const before = await askAntigravityCli(kept, home, commandEnv(kept, env));
  if (!before.ok) return undefined;
  if (!now.ok) return now.problem;
  if (before.usable && !now.usable) return "no longer has what Stella needs of it.";
  if (before.signedIn && !now.signedIn) return "doesn't see this computer's Google sign-in, which the version before it does.";
  return undefined;
};

export const antigravityCliExecutable = async (): Promise<string | undefined> =>
  await antigravityCliKeeper.select({ repair: "none" }).then(
    (launch) => launch.executable,
    () => undefined,
  );

const realAntigravityCliKeeper = createCliKeeper<AntigravityCliInstallMethod>({
  label: "Google Antigravity",
  log: "antigravity-cli",
  stateDirectory: "antigravity-cli",
  program: "agy",
  commandEnv,
  currentInstall,
  versionProblem: (version) =>
    olderThan(version, MINIMUM_VERSION) ? `is version ${version}, and Stella needs ${MINIMUM_VERSION} or newer.` : undefined,
  selfCheck,
  repairable: ["google", "other"],
  runRepair,
  manualRepair,
  unusable,
});

export const antigravityCliKeeper: typeof realAntigravityCliKeeper = {
  ...realAntigravityCliKeeper,
  select: async (options) => (isAntigravityStandIn() ? standInAntigravityLaunch() : await realAntigravityCliKeeper.select(options)),
  inspect: async (env) => {
    if (!isAntigravityStandIn()) return await realAntigravityCliKeeper.inspect(env);
    const launch = standInAntigravityLaunch();
    return { install: { launcher: launch.executable, method: "other", executable: launch.executable }, check: { ok: true, version: launch.version } };
  },
  repair: async (install, options) =>
    isAntigravityStandIn() ? { status: "skipped", reason: "The stand-in is never repaired." } : await realAntigravityCliKeeper.repair(install, options),
};

const isOn = (value: string | undefined): boolean =>
  value !== undefined && !["", "0", "false", "no", "off"].includes(value.trim().toLowerCase());

export const updateAntigravityCli = async (
  options: { signedIn: boolean; env?: NodeJS.ProcessEnv },
): Promise<CliUpdateOutcome<AntigravityCliInstallMethod>> => {
  const env = options.env ?? process.env;
  if (isAntigravityStandIn()) return { status: "current", version: standInAntigravityLaunch().version, output: "" };
  if (!options.signedIn && (await currentInstall(env)).executable === null) return { status: "not_installed" };
  const outcome = await updateCli(antigravityCliKeeper, {
    env,
    commandEnv,
    turnedOffBy: (values) => (isOn(values.AGY_CLI_DISABLE_AUTO_UPDATE) ? "AGY_CLI_DISABLE_AUTO_UPDATE (environment)" : null),
  });
  await removeReplacedVersions(env);
  return outcome;
};
