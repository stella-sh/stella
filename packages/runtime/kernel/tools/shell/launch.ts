import path from "path";
import os from "os";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "fs";
import { toolStateEnvironment } from "@stella/contracts/cloud-tool-home";
import type { ToolContext, ToolProcessIdentity } from "../types.js";
import { purgeExpiredDeferredDeletes } from "@stella/node-shared/tools/deferred-delete.js";
import { resolveToolFallbackCwd } from "../cwd.js";
import { getStellaComputerSessionId } from "../stella-computer-session.js";
import { stellaAgentShellEnvironment } from "../stella-agent-env.js";
import type { ShellState } from "./sessions.js";
import { isStellaShellShim, isStellaShellShimDir, powerShellShimFallback } from "./shims.js";
import { fetchMissingRipgrep, stellaCliToolsDir } from "../ripgrep.js";
import { withHeavyShimPath } from "./heavy-lease.js";
import { bunExecutable } from "../../shared/bun-executable.js";
import { inWorkOf, OtherAccountError } from "../../shared/work-accounts.js";
import { agentGitConfigEnvironment } from "./git-config-env.js";
import { applyBundledGitRuntimeEnv } from "@stella/node-shared/app-source/git-env.js";
import { GIT_GUARD_SOURCE_PREFIX } from "./git-guard.js";
import { driveShellPrefix } from "../../drive-sync/drive-open.js";

const DEFERRED_DELETE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * A POSIX shell (sh, bash, zsh) first sources Stella's git guard when its environment names one (agent shells,
 * tools/shell/git-guard.ts). It goes in the command rather than a startup file because a login shell's profile can
 * put another git ahead of Stella's on PATH, and zsh reads no file Stella can point it at. bash and zsh also source
 * what downloads a Drive file kept online only as a command is about to read it (drive-sync/drive-shell-hook.ts).
 */
export const buildShellCommand = (
  command: string,
  state: ShellState,
  platform: NodeJS.Platform = process.platform,
  shell?: string,
): string => {
  if (platform === "win32" || !shell) return command;
  const kind = path.posix.basename(shell.trim());
  // The heavy-build lease's shims go first on PATH after the profile has run, for the same reason (heavy-lease.ts).
  const leased = withHeavyShimPath(command, state.heavyShimDir, shell);
  return kind === "sh" || kind === "bash" || kind === "zsh" || kind === "dash" || kind === "ksh"
    ? `${GIT_GUARD_SOURCE_PREFIX}${kind === "bash" || kind === "zsh" ? driveShellPrefix() : ""}${leased}`
    : leased;
};

const resolveStellaDataDirFromState = (
  state: ShellState,
): string | undefined => {
  const stateRoot = path.resolve(state.secretStateRoot);
  if (path.basename(stateRoot) === "state") {
    return path.dirname(stateRoot);
  }
  return stateRoot;
};

export const maybeSweepDeferredDeletes = (state: ShellState) => {
  const now = Date.now();
  if (
    state.lastDeferredDeleteSweepAt > 0 &&
    now - state.lastDeferredDeleteSweepAt < DEFERRED_DELETE_SWEEP_INTERVAL_MS
  ) {
    return;
  }
  state.lastDeferredDeleteSweepAt = now;
  void purgeExpiredDeferredDeletes({
    stellaDataDir: resolveStellaDataDirFromState(state),
    now,
  }).catch(() => undefined);
};

export const resolveShellNodeBinary = (
  env: NodeJS.ProcessEnv = process.env,
): string => {
  const explicit = env.STELLA_NODE_BIN?.trim();
  if (explicit && existsSync(explicit)) return explicit;

  const hostExecutable = env.STELLA_HOST_EXECUTABLE_PATH?.trim();
  if (hostExecutable && existsSync(hostExecutable)) return hostExecutable;

  return bunExecutable();
};

const DETERMINISTIC_PIPE_ENV: NodeJS.ProcessEnv = {
  NO_COLOR: "1",
  CLICOLOR: "0",
  FORCE_COLOR: "0",
  TERM: "dumb",
  COLORTERM: "",
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  LC_CTYPE: "C.UTF-8",
  PAGER: "cat",
  GIT_PAGER: "cat",
  GH_PAGER: "cat",
};

const GIT_HELPER_SELECTOR = /^(\s*helper\s*=\s*)helper-selector\s*$/m;
let gitSystemConfigCopy: { source: string; stamp: string; copy: string } | null = null;

/**
 * Stella's git on Windows is PortableGit, whose own system config names `credential.helper = helper-selector`:
 * a picker window ("CredentialHelperSelector") that opens for every credential lookup, so an agent's `git push`
 * or a clone of a private repository put it over the person's screen. A Git for Windows install uses Git
 * Credential Manager (`manager`) there instead. Shells get PortableGit's system config with `manager` in the
 * selector's place, through GIT_CONFIG_SYSTEM, so the person's global and repository config (their own helpers)
 * still apply as usual. Stella's own git never uses a helper at all (node-shared/app-source/git-env.ts).
 */
const windowsGitSystemConfig = (env: NodeJS.ProcessEnv, stateRoot: string | undefined): string | undefined => {
  if (!stateRoot || env.GIT_CONFIG_SYSTEM?.trim() || env.GIT_CONFIG_NOSYSTEM?.trim()) return undefined;
  const bin = env.STELLA_GIT_BIN?.trim();
  const root =
    env.LOCAL_GIT_DIRECTORY?.trim() || (bin ? path.win32.dirname(path.win32.dirname(bin)) : "");
  if (!root) return undefined;
  const source = path.win32.join(root, "etc", "gitconfig");
  try {
    const info = statSync(source);
    const stamp = `${info.mtimeMs}:${info.size}`;
    if (gitSystemConfigCopy?.source === source && gitSystemConfigCopy.stamp === stamp && existsSync(gitSystemConfigCopy.copy)) {
      return gitSystemConfigCopy.copy;
    }
    const text = readFileSync(source, "utf8");
    if (!GIT_HELPER_SELECTOR.test(text)) return undefined;
    const copy = path.join(stateRoot, "git", "gitconfig");
    const wanted = text.replace(GIT_HELPER_SELECTOR, "$1manager");
    let current: string | null = null;
    try {
      current = readFileSync(copy, "utf8");
    } catch {}
    if (current !== wanted) {
      mkdirSync(path.dirname(copy), { recursive: true });
      const scratch = `${copy}.${process.pid}`;
      writeFileSync(scratch, wanted);
      renameSync(scratch, copy);
    }
    gitSystemConfigCopy = { source, stamp, copy };
    return copy;
  } catch {
    return undefined;
  }
};

/**
 * Windows treats `Path` and `PATH` as one variable, a plain object doesn't: with both in it (the system's
 * `Path` and an override's `PATH`), a child gets only one of them, and what was added to the other is lost.
 */
const keepOnePath = (env: NodeJS.ProcessEnv, overrides?: Record<string, string>): void => {
  const value = pathEnvironmentValue(overrides ?? {}) ?? pathEnvironmentValue(env);
  for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
  if (value !== undefined) env.PATH = value;
};

export const buildShellEnv = (
  envOverrides?: Record<string, string>,
  options?: {
    secretStateRoot?: string;
    stellaBrowserBinPath?: string;
    stellaOfficeBinPath?: string;
    stellaComputerCliPath?: string;
    stellaMediaCliPath?: string;
    stellaXApiCliPath?: string;
    nodeShimDir?: string;
    windowsCliShimDir?: string;
    cliBridgeSocketPath?: string;
  },
  tty = false,
) => {
  const mergedEnv: NodeJS.ProcessEnv = tty
    ? { ...process.env, ...(envOverrides ?? {}) }
    : { ...process.env, ...DETERMINISTIC_PIPE_ENV, ...(envOverrides ?? {}) };
  if (process.platform === "win32") {
    keepOnePath(mergedEnv, envOverrides);
    // Windows' default policy refuses every .ps1, Stella's own command shims and npm's included.
    mergedEnv.PSExecutionPolicyPreference ??= "Bypass";
  }
  mergedEnv.STELLA_NODE_BIN = resolveShellNodeBinary(mergedEnv);
  mergedEnv.STELLA_BUN_PATH =
    process.env.STELLA_BUN_PATH?.trim() ||
    (process.versions.bun ? bunExecutable() : "bun");
  mergedEnv.STELLA_RUNTIME_WORKER_PID = String(process.pid);
  Object.assign(mergedEnv, agentGitConfigEnvironment(mergedEnv));
  if (options?.secretStateRoot) mergedEnv.STELLA_DATA_DIR = options.secretStateRoot;
  if (options?.stellaOfficeBinPath) {
    mergedEnv.STELLA_OFFICE_BIN = options.stellaOfficeBinPath;
    // Run without its wrapper, the native binary otherwise replaces itself with the newest release (on Windows
    // the command running at that moment then crashes on its next library load) and installs itself.
    mergedEnv.OFFICECLI_SKIP_UPDATE = "1";
    mergedEnv.OFFICECLI_NO_AUTO_INSTALL = "1";
  }
  if (options?.stellaComputerCliPath) mergedEnv.STELLA_COMPUTER_CLI = options.stellaComputerCliPath;
  if (options?.stellaMediaCliPath) mergedEnv.STELLA_MEDIA_CLI = options.stellaMediaCliPath;
  if (options?.stellaXApiCliPath) mergedEnv.STELLA_X_API_CLI = options.stellaXApiCliPath;
  if (options?.cliBridgeSocketPath) mergedEnv.STELLA_CLI_BRIDGE_SOCK = options.cliBridgeSocketPath;
  if (process.platform === "win32") {
    const gitSystemConfig = windowsGitSystemConfig(mergedEnv, options?.secretStateRoot);
    if (gitSystemConfig) mergedEnv.GIT_CONFIG_SYSTEM = gitSystemConfig;
  }
  delete mergedEnv.STELLA_SITE_AUTH_TOKEN;
  delete mergedEnv.STELLA_NATIVE_OAUTH_BACKEND_AUTH_TOKEN;
  delete mergedEnv.STELLA_LLM_PROXY_TOKEN;
  delete mergedEnv.STELLA_AUTH_TOKEN;

  const shellShimDirs: string[] = [];
  if (options?.nodeShimDir) shellShimDirs.push(options.nodeShimDir);
  if (options?.windowsCliShimDir && options.windowsCliShimDir !== options.nodeShimDir) {
    shellShimDirs.push(options.windowsCliShimDir);
  }
  if (shellShimDirs.length > 0) {
    const pathKey =
      process.platform !== "win32" && typeof mergedEnv.PATH === "string"
        ? "PATH"
        : (Object.keys(mergedEnv).find((key) => key.toLowerCase() === "path") ??
          "PATH");
    const rawPath = typeof mergedEnv[pathKey] === "string" ? mergedEnv[pathKey] : "";
    const filteredParts: string[] = [];
    if (rawPath) {
      for (const entry of rawPath.split(path.delimiter)) {
        if (
          entry &&
          !shellShimDirs.includes(entry) &&
          !isStellaShellShimDir(entry)
        ) {
          filteredParts.push(entry);
        }
      }
    }
    const existingPath = filteredParts.join(path.delimiter);
    if (process.platform !== "win32" && options?.nodeShimDir) {
      const isGit = (candidate: string) =>
        existsSync(candidate) && !isStellaShellShim(candidate);
      const configuredGit = mergedEnv.STELLA_GIT_BIN?.trim();
      const validConfiguredGit =
        configuredGit && isGit(configuredGit) ? configuredGit : undefined;
      let realGit = validConfiguredGit;
      if (!realGit) {
        for (const directory of filteredParts) {
          const candidate = path.posix.join(directory, "git");
          if (isGit(candidate)) {
            realGit = candidate;
            break;
          }
        }
      }
      if (!validConfiguredGit) delete mergedEnv.STELLA_GIT_BIN;
      if (realGit) mergedEnv.STELLA_REAL_GIT_BIN = realGit;
      else delete mergedEnv.STELLA_REAL_GIT_BIN;
    }
    // On Windows the shims come last: Stella's own commands exist nowhere else, and the person's own
    // node.exe and python.exe take arguments a .cmd in front of them would break.
    mergedEnv[pathKey] = (
      process.platform === "win32"
        ? [existingPath, ...shellShimDirs]
        : [...shellShimDirs, existingPath]
    )
      .filter(Boolean)
      .join(path.delimiter);
    if (options?.nodeShimDir) {
      mergedEnv.STELLA_NODE_SHIM_DIR = options.nodeShimDir;
    }
    if (options?.windowsCliShimDir) {
      mergedEnv.STELLA_WINDOWS_CLI_SHIM_DIR = options.windowsCliShimDir;
    }
  }

  // The git the shell's git runs (Stella's git runtime on macOS) finds its helpers, so an agent's
  // `git fetch https://…` works (node-shared/app-source/git-env.ts).
  applyBundledGitRuntimeEnv(mergedEnv, mergedEnv.STELLA_GIT_BIN?.trim() || mergedEnv.STELLA_REAL_GIT_BIN);

  return mergedEnv;
};

type DetectedShellKind = "zsh" | "bash" | "sh" | "powershell" | "cmd";

export type ShellDetectionOptions = {
  userShell?: string | null;
  executableExists?: (candidate: string) => boolean;
};

let cachedUserLoginShell: string | null | undefined;
const resolveUserLoginShell = (): string | null => {
  if (cachedUserLoginShell !== undefined) return cachedUserLoginShell;
  try {
    cachedUserLoginShell = os.userInfo().shell?.trim() || null;
  } catch {
    cachedUserLoginShell = null;
  }
  return cachedUserLoginShell;
};

const shellKind = (
  shell: string,
  platform: NodeJS.Platform,
): DetectedShellKind | undefined => {
  const basename =
    platform === "win32"
      ? path.win32.basename(shell.trim()).toLowerCase()
      : path.posix.basename(shell.trim()).toLowerCase();
  switch (basename.replace(/\.exe$/u, "")) {
    case "zsh":
      return "zsh";
    case "bash":
      return "bash";
    case "sh":
      return "sh";
    case "pwsh":
    case "powershell":
      return "powershell";
    case "cmd":
      return "cmd";
    default:
      return undefined;
  }
};

const pathEnvironmentValue = (
  environment: NodeJS.ProcessEnv,
): string | undefined =>
  Object.entries(environment).find(
    ([key]) => key.toLowerCase() === "path",
  )?.[1];

const findOnPath = (
  binary: string,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  executableExists: (candidate: string) => boolean,
): string | undefined => {
  const pathValue = pathEnvironmentValue(environment);
  if (!pathValue) return undefined;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const names =
    platform === "win32" && !path.win32.extname(binary)
      ? [binary, `${binary}.exe`]
      : [binary];
  for (const directory of pathValue.split(pathApi.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = pathApi.join(directory, name);
      if (executableExists(candidate)) return candidate;
    }
  }
  return undefined;
};

const resolveUnixShellKind = (
  kind: "zsh" | "bash" | "sh" | "powershell",
  preferredPath: string | undefined,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  executableExists: (candidate: string) => boolean,
): string | undefined => {
  if (preferredPath && executableExists(preferredPath)) return preferredPath;
  const binary = kind === "powershell" ? "pwsh" : kind;
  const fromPath = findOnPath(binary, platform, environment, executableExists);
  if (fromPath) return fromPath;
  const fallbacks =
    kind === "zsh"
      ? ["/bin/zsh"]
      : kind === "bash"
        ? ["/bin/bash", "/usr/bin/bash"]
        : kind === "sh"
          ? ["/bin/sh"]
          : ["/usr/local/bin/pwsh"];
  return fallbacks.find(executableExists);
};

export const resolveDefaultShell = (
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  detection: ShellDetectionOptions = {},
): string => {
  const executableExists = detection.executableExists ?? existsSync;
  if (platform === "win32") {
    const programFiles =
      environment.ProgramFiles?.trim() || "C:\\Program Files";
    const systemRoot = environment.SystemRoot?.trim() || "C:\\Windows";
    const pwsh =
      findOnPath("pwsh", platform, environment, executableExists) ??
      [path.win32.join(programFiles, "PowerShell", "7", "pwsh.exe")].find(
        executableExists,
      );
    if (pwsh) return pwsh;
    const windowsPowerShell =
      findOnPath("powershell", platform, environment, executableExists) ??
      [
        path.win32.join(
          systemRoot,
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        ),
      ].find(executableExists);
    return windowsPowerShell ?? "cmd.exe";
  }

  const hasInjectedUserShell = Object.prototype.hasOwnProperty.call(
    detection,
    "userShell",
  );
  const userShell = hasInjectedUserShell
    ? detection.userShell?.trim() || null
    : resolveUserLoginShell();
  const userKind = userShell ? shellKind(userShell, platform) : undefined;
  if (userKind && userKind !== "cmd") {
    const resolved = resolveUnixShellKind(
      userKind,
      userShell ?? undefined,
      platform,
      environment,
      executableExists,
    );
    if (resolved) return resolved;
  }

  const fallbackKinds: Array<"zsh" | "bash"> =
    platform === "darwin" ? ["zsh", "bash"] : ["bash", "zsh"];
  for (const kind of fallbackKinds) {
    const resolved = resolveUnixShellKind(
      kind,
      undefined,
      platform,
      environment,
      executableExists,
    );
    if (resolved) return resolved;
  }
  return "/bin/sh";
};

export type ShellLaunchOptions = {
  shell?: string;
  login?: boolean;
  tty?: boolean;
};

export type ResolvedShellLaunch = {
  shell: string;
  args: string[];
  /**
   * `cmd.exe` parses the raw Windows command line itself instead of using the
   * C runtime argv decoder. Letting Node quote its final command argument turns
   * embedded `"` delimiters into literal `\"` text, breaking executable paths
   * that contain spaces.
   */
  windowsVerbatimArguments?: boolean;
};

const windowsShellName = (shell: string): string =>
  path.win32.basename(shell.trim()).toLowerCase();

const isWindowsCmdShell = (shell: string): boolean =>
  ["cmd", "cmd.exe"].includes(windowsShellName(shell));

const isPowerShell = (shell: string): boolean =>
  ["powershell", "powershell.exe", "pwsh", "pwsh.exe"].includes(
    windowsShellName(shell),
  );

const encodePowerShellCommand = (command: string): string =>
  Buffer.from(command, "utf16le").toString("base64");

const withPowerShellExitPropagation = (command: string): string =>
  [
    // `pwsh -EncodedCommand` otherwise normalizes some native failures to a
    // generic process status. Capture the command's own success bit and native
    // status immediately, before the epilogue itself can overwrite `$?`.
    `${process.platform === "win32" ? powerShellShimFallback(command) : ""}$global:LASTEXITCODE = 0`,
    command,
    "$__stella_command_succeeded = $?",
    "$__stella_native_exit = $global:LASTEXITCODE",
    "if ($__stella_command_succeeded) { exit 0 }",
    "if ($__stella_native_exit -ne 0) { exit $__stella_native_exit }",
    "exit 1",
  ].join("\n");

export const resolveShellLaunch = (
  command: string,
  options: ShellLaunchOptions = {},
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  detection: ShellDetectionOptions = {},
): ResolvedShellLaunch | { error: string } => {
  if (platform !== "win32") {
    const requestedShell = options.shell?.trim();
    const shell =
      requestedShell || resolveDefaultShell(platform, environment, detection);
    if (!isPowerShell(shell)) {
      return {
        shell,
        args: [options.login === false ? "-c" : "-lc", command],
      };
    }
    return {
      shell,
      args: [
        "-NoLogo",
        "-NoProfile",
        ...(options.tty ? [] : ["-NonInteractive"]),
        "-EncodedCommand",
        encodePowerShellCommand(withPowerShellExitPropagation(command)),
      ],
    };
  }

  const shell =
    options.shell?.trim() ||
    resolveDefaultShell(platform, environment, detection);
  if (isPowerShell(shell)) {
    // `-EncodedCommand` avoids routing PowerShell source through the native
    // Windows argv quoting rules at all. PowerShell requires UTF-16LE here.
    return {
      shell,
      args: [
        "-NoLogo",
        "-NoProfile",
        ...(options.tty ? [] : ["-NonInteractive"]),
        "-EncodedCommand",
        encodePowerShellCommand(withPowerShellExitPropagation(command)),
      ],
    };
  }

  if (!isWindowsCmdShell(shell)) {
    return {
      shell,
      args: [options.login === false ? "-c" : "-lc", command],
    };
  }

  return {
    shell,
    // Match Node's own `shell: true` cmd.exe contract: `/s` expects the whole
    // source string to have one outer quote pair, while verbatim arguments
    // preserve every quote inside that source for cmd's parser.
    args: ["/d", "/s", "/c", `"${command}"`],
    windowsVerbatimArguments: true,
  };
};

export const resolveStateShellLaunch = (
  command: string,
  state: ShellState,
  options: ShellLaunchOptions,
): ResolvedShellLaunch | { error: string } => {
  const selectedShell =
    options.shell?.trim() || resolveDefaultShell(process.platform, process.env);
  const shellCommand = buildShellCommand(
    command,
    state,
    process.platform,
    selectedShell,
  );
  return resolveShellLaunch(shellCommand, {
    ...options,
    shell: selectedShell,
  });
};

export const describeShellSpawnFailure = (
  error: Error,
  launch: ResolvedShellLaunch,
  cwd: string,
  options: ShellLaunchOptions,
  runner = "node:child_process.spawn",
): string => {
  const requestedShell = options.shell?.trim() || "platform-default";
  const login = options.login !== false;
  return [
    "Failed to start Bash shell.",
    `runner=${runner} namespace=runtime-worker platform=${process.platform} runtime_pid=${process.pid}`,
    `executable=${JSON.stringify(launch.shell)} requested_shell=${JSON.stringify(requestedShell)} login=${login} tty=${options.tty === true}`,
    `cwd=${JSON.stringify(cwd)}`,
    `cause=${error.name}: ${error.message}`,
  ].join("\n");
};

const shouldUseStellaComputer = (command: string): boolean =>
  /\bstella-computer\b/.test(command);

const shouldUseStellaMedia = (command: string): boolean =>
  /\bstella-media\b/.test(command);

const shouldUseStellaXApi = (command: string): boolean =>
  /\bstella-x-api\b/.test(command);

const pathInside = (candidate: string, root: string): boolean => {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
};

export const resolveToolProcessIdentity = (
  context?: ToolContext,
  platform: NodeJS.Platform = process.platform,
): ToolProcessIdentity | undefined => {
  const identity = context?.toolProcessIdentity;
  if (!identity) return undefined;
  if (platform === "win32") {
    throw new Error("Tool process identity is available only on POSIX hosts.");
  }
  if (
    !Number.isSafeInteger(identity.uid) ||
    identity.uid <= 0 ||
    identity.uid > 2_147_483_647 ||
    !Number.isSafeInteger(identity.gid) ||
    identity.gid <= 0 ||
    identity.gid > 2_147_483_647 ||
    !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(identity.user)
  ) {
    throw new Error("Tool process identity is invalid or privileged.");
  }
  const workspaceRoot = context?.toolWorkspaceRoot?.trim();
  if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) {
    throw new Error(
      "Tool process identity requires an absolute workspace boundary.",
    );
  }
  const home = path.resolve(identity.home);
  const roots = [workspaceRoot, context?.stellaDataDir, context?.toolStateRoot]
    .filter((candidate): candidate is string => Boolean(candidate?.trim()))
    .filter((candidate) => path.isAbsolute(candidate))
    .map((candidate) => path.resolve(candidate));
  if (
    !path.isAbsolute(identity.home) ||
    !roots.some((root) => pathInside(home, root))
  ) {
    throw new Error(
      "Tool process home must stay inside the workspace or its trusted tool-state directory.",
    );
  }
  return { ...identity, home };
};

/** For a shell that is only being set up, another account's sign-in is left out; the commands say so once they are used. */
const shellSignIn = (state: ShellState, context: ToolContext | undefined, command: string | undefined) => {
  if (command !== undefined) return state.getCloudBackendAuth?.();
  try {
    return inWorkOf(context?.conversationId, () => state.getCloudBackendAuth?.());
  } catch (error) {
    if (error instanceof OtherAccountError) return null;
    throw error;
  }
};

const resolveStellaShellEnvOverrides = (
  state: ShellState,
  cwd: string,
  context?: ToolContext,
  command?: string,
  resolvedIdentity?: ToolProcessIdentity,
): Record<string, string> => {
  const envOverrides: Record<string, string> = {};
  const processIdentity =
    resolvedIdentity !== undefined
      ? resolvedIdentity
      : resolveToolProcessIdentity(context);
  if (processIdentity) {
    envOverrides.HOME = processIdentity.home;
    envOverrides.USER = processIdentity.user;
    envOverrides.LOGNAME = processIdentity.user;
    const stateRoot = context?.toolStateRoot?.trim();
    Object.assign(
      envOverrides,
      toolStateEnvironment(
        stateRoot && path.isAbsolute(stateRoot)
          ? path.resolve(stateRoot)
          : processIdentity.home,
      ),
    );
  }
  if (context && context.executionHost !== "sandbox") {
    Object.assign(envOverrides, stellaAgentShellEnvironment(context));
  }
  const stellaComputerSessionId = getStellaComputerSessionId(context);
  const localBinPaths = [
    ...(context?.stellaDataDir
      ? [path.join(path.resolve(context.stellaDataDir), "bin")]
      : []),
    path.join(path.resolve(cwd), "node_modules", ".bin"),
    ...(context?.stellaAppDir
      ? [path.join(path.resolve(context.stellaAppDir), "node_modules", ".bin")]
      : []),
  ].filter(
    (entry, index, entries) =>
      existsSync(entry) && entries.indexOf(entry) === index,
  );

  fetchMissingRipgrep(context);
  const carriedTools = stellaCliToolsDir(context);
  if (localBinPaths.length > 0 || carriedTools) {
    envOverrides.PATH = [...localBinPaths, process.env.PATH ?? "", carriedTools ?? ""]
      .filter(Boolean)
      .join(path.delimiter);
  }

  if (
    (command === undefined || shouldUseStellaComputer(command)) &&
    stellaComputerSessionId
  ) {
    envOverrides.STELLA_COMPUTER_SESSION = stellaComputerSessionId;
  }

  if (command === undefined || shouldUseStellaMedia(command)) {
    const backendAuth = shellSignIn(state, context, command);
    if (backendAuth) {
      envOverrides.STELLA_MEDIA_BASE_URL = backendAuth.baseUrl;
      envOverrides.STELLA_MEDIA_AUTH_TOKEN = backendAuth.authToken;
    }
    if (context?.deviceId) {
      envOverrides.STELLA_DEVICE_ID = context.deviceId;
    }
  }

  if (command === undefined || shouldUseStellaXApi(command)) {
    const backendAuth = shellSignIn(state, context, command);
    if (backendAuth) {
      envOverrides.STELLA_X_API_BASE_URL = backendAuth.baseUrl;
      envOverrides.STELLA_X_API_AUTH_TOKEN = backendAuth.authToken;
    }
  }
  return envOverrides;
};

export const buildAgentShellEnvironment = (
  state: ShellState,
  context: ToolContext,
  cwd: string,
): Record<string, string> => {
  const env = buildShellEnv(
    resolveStellaShellEnvOverrides(state, cwd, context),
    state,
    true,
  );
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
};

export const resolveManagedShellCommand = (
  state: ShellState,
  args: Record<string, unknown>,
  context?: ToolContext,
): {
  command: string;
  cwd: string;
  envOverrides: Record<string, string>;
  launchOptions: ShellLaunchOptions;
  processIdentity?: ToolProcessIdentity;
} => {
  const command = String(args.cmd ?? args.command ?? "");
  const explicitCwd = args.workdir ?? args.working_directory;
  let cwd =
    explicitCwd !== undefined && explicitCwd !== null
      ? String(explicitCwd)
      : resolveToolFallbackCwd(
          context?.toolWorkspaceRoot ??
            context?.agentWorkingDirectory ??
            context?.stellaAppDir,
        );
  if (context?.executionHost === "sandbox") {
    const workspaceRoot = context.toolWorkspaceRoot?.trim();
    if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) {
      throw new Error("Sandbox shell commands require a workspace boundary.");
    }
    const lexicalRoot = path.resolve(workspaceRoot);
    const lexicalCwd = path.resolve(cwd);
    if (!pathInside(lexicalCwd, lexicalRoot)) {
      throw new Error("Sandbox shell workdir must stay inside the workspace.");
    }
    let canonicalRoot: string;
    let canonicalCwd: string;
    try {
      canonicalRoot = realpathSync.native(lexicalRoot);
      canonicalCwd = realpathSync.native(lexicalCwd);
    } catch {
      throw new Error(
        "Sandbox shell workdir must be an existing real directory.",
      );
    }
    if (
      canonicalRoot !== lexicalRoot ||
      canonicalCwd !== lexicalCwd ||
      !pathInside(canonicalCwd, canonicalRoot)
    ) {
      throw new Error(
        "Sandbox shell workdir must be canonical and contain no symbolic links.",
      );
    }
    cwd = canonicalCwd;
  }
  const processIdentity = resolveToolProcessIdentity(context);
  const envOverrides = resolveStellaShellEnvOverrides(
    state,
    cwd,
    context,
    command,
    processIdentity,
  );

  const requestedShell =
    typeof args.shell === "string" && args.shell.trim()
      ? args.shell.trim()
      : undefined;
  return {
    command,
    cwd,
    envOverrides,
    ...(processIdentity ? { processIdentity } : {}),
    launchOptions: {
      ...(requestedShell ? { shell: requestedShell } : {}),
      login: args.login !== false,
      tty: args.tty === true,
    },
  };
};
