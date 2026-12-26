import path from "path";
import os from "os";
import { createHash, randomBytes } from "crypto";
import { execFile, spawn } from "child_process";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { windowsHiddenSpawnPreloadSource } from "@stella/node-shared/shared/windows-hidden-spawns.js";
import { buildUnixSecurityShimScript } from "../keychain-guard.js";
import { buildUnixKeyringDaemonShimScript, KEYRING_DAEMON_COMMANDS } from "../keyring-guard.js";
import { bunLeaseShLines, ensureHeavyShims, HEAVY_RUNNER_NAME, HEAVY_SHIM_DIR_NAME } from "./heavy-lease.js";

export type ShellStateOptions = {
  enableShellShims?: boolean;
  stellaBrowserBinPath?: string;
  stellaOfficeBinPath?: string;
  stellaComputerCliPath?: string;
  stellaMediaCliPath?: string;
  stellaXApiCliPath?: string;
  getStellaSiteAuth?: () => { baseUrl: string; authToken: string } | null;
  getCloudBackendAuth?: () => { baseUrl: string; authToken: string } | null;
  cliBridgeSocketPath?: string;
  shellsEndWithTurn?: boolean;
};

const WINDOWS_CLI_SHIMS = [
  {
    command: "stella-office",
    optionKey: "stellaOfficeBinPath",
    envVar: "STELLA_OFFICE_BIN",
  },
  {
    command: "stella-computer",
    optionKey: "stellaComputerCliPath",
    envVar: "STELLA_COMPUTER_CLI",
  },
  {
    command: "stella-media",
    optionKey: "stellaMediaCliPath",
    envVar: "STELLA_MEDIA_CLI",
  },
  {
    command: "stella-x-api",
    optionKey: "stellaXApiCliPath",
    envVar: "STELLA_X_API_CLI",
  },
] as const;

const ELECTRON_NODE_ARGV_FIX = "electron-node-argv.cjs";

// Electron-as-Node loads the preload beside the shim (`%~dp0`). It is an
// argument rather than NODE_OPTIONS because a quoted NODE_OPTIONS value
// treats backslashes as escapes; the preload then puts itself into
// NODE_OPTIONS for the processes it starts.
const WINDOWS_ELECTRON_NODE = `"%STELLA_NODE_BIN%" --require "%~dp0${ELECTRON_NODE_ARGV_FIX}"`;

const buildWindowsCliShimScript = (envVar: string): string =>
  [
    "@echo off",
    `if /I "%${envVar}:~-3%"==".ts" (`,
    `  "%STELLA_BUN_PATH%" "%${envVar}%" %*`,
    "  exit /b %ERRORLEVEL%",
    ")",
    'set "ELECTRON_RUN_AS_NODE=1"',
    `${WINDOWS_ELECTRON_NODE} "%${envVar}%" %*`,
    "",
  ].join("\r\n");

const buildWindowsNodeShimScript = (): string =>
  [
    "@echo off",
    'set "ELECTRON_RUN_AS_NODE=1"',
    // Don't loop over %* with cmd: re-parsing can turn quoted arguments into commands.
    "rem The dispatcher forwards ordinary commands to STELLA_NODE_BIN.",
    `"%STELLA_BUN_PATH%" --no-install --no-env-file --config="%~dp0${BUN_DRAFT_CONFIG}" "%~dp0${NODE_CHECK}" %*`,
    "",
  ].join("\r\n");

const buildWindowsPythonShimScript = (): string =>
  ["@echo off", '"%STELLA_PYTHON_BIN%" %*', ""].join("\r\n");

const buildWindowsPipShimScript = (): string =>
  ["@echo off", '"%STELLA_PYTHON_BIN%" -m pip %*', ""].join("\r\n");

/**
 * Preload for every Electron-as-Node process the shims start. `defaultApp`
 * makes argv parsers treat Electron-as-Node like Node. On Windows it also
 * starts every child without a console window: Electron has no console, so
 * a console program a script runs (git, npm, cmd) would otherwise open a
 * blank Terminal window for as long as it runs.
 */
const electronNodePreloadSource = (): string =>
  [
    'Object.defineProperty(process, "defaultApp", { value: true, configurable: true });',
    windowsHiddenSpawnPreloadSource(),
    "",
  ].join("\n");

const writeElectronNodePreload = (shimDir: string): void => {
  writeFileSync(
    path.join(shimDir, ELECTRON_NODE_ARGV_FIX),
    electronNodePreloadSource(),
    "utf-8",
  );
};

const quoteForShDoubleQuotes = (value: string): string =>
  value.replace(/[\\"$`]/g, (char) => `\\${char}`);

// Git Bash finds no .cmd by its bare name, so each command also gets a script without an extension there.
// It would also turn arguments that start with "/" into Windows paths, which breaks document paths such as
// /body/p[1]; so its conversion is off and only drive and /tmp paths that name a file, or a new one in an
// existing folder, are converted.
const buildGitBashCliShimScript = (envVar: string): string =>
  [
    "#!/bin/sh",
    "is_file() {",
    '  [ -e "$1" ] && return 0',
    '  folder="$(dirname -- "$1")"',
    '  case "$folder" in /?) return 1 ;; esac',
    '  [ -d "$folder" ]',
    "}",
    "for arg do",
    "  shift",
    '  case "$arg" in',
    '    /[A-Za-z]/?*|/tmp/?*) if is_file "$arg"; then arg="$(cygpath -w "$arg")"; fi ;;',
    "    text=*|value=*) ;;",
    '    [A-Za-z]*=/[A-Za-z]/?*|[A-Za-z]*=/tmp/?*)',
    '      if [ -e "${arg#*=}" ]; then arg="${arg%%=*}=$(cygpath -w "${arg#*=}")"; fi ;;',
    "  esac",
    '  set -- "$@" "$arg"',
    "done",
    "export MSYS2_ARG_CONV_EXCL='*'",
    `case "$${envVar}" in *.ts) exec "$STELLA_BUN_PATH" "$${envVar}" "$@" ;; esac`,
    `ELECTRON_RUN_AS_NODE=1 exec "$STELLA_NODE_BIN" "$${envVar}" "$@"`,
    "",
  ].join("\n");

// PowerShell hands a .cmd to cmd.exe, which cuts an argument at "&" (and runs the rest), expands %NAME% and
// stops at a line break. PowerShell picks a .ps1 over the .cmd beside it, and that passes arguments intact,
// once a list it made of an unquoted "red,green" is one argument again.
const buildPowerShellShimScript = (command: string): string =>
  [
    '$list = @(foreach ($arg in $args) { if ($arg -is [array]) { $arg -join "," } elseif ($arg -is [string]) { "$arg" } else { $arg } })',
    `if ($MyInvocation.ExpectingInput) { $input | & ${command} @list } else { & ${command} @list }`,
    "exit $LASTEXITCODE",
    "",
  ].join("\r\n");

const POWERSHELL_NODE = `$env:STELLA_NODE_BIN --require "$PSScriptRoot\\${ELECTRON_NODE_ARGV_FIX}"`;

const buildPowerShellNodeShimScript = (): string =>
  [
    "if ($args -cmatch '^(-c|--check($|=))') {",
    buildPowerShellShimScript(`$env:STELLA_BUN_PATH --no-install --no-env-file "--config=$PSScriptRoot\\${BUN_DRAFT_CONFIG}" "$PSScriptRoot\\${NODE_CHECK}"`).trimEnd(),
    "}",
    buildPowerShellShimScript(POWERSHELL_NODE),
  ].join("\r\n");

const buildPowerShellCliShimScript = (envVar: string): string =>
  [
    `if ($env:${envVar} -like "*.ts") {`,
    buildPowerShellShimScript(`$env:STELLA_BUN_PATH $env:${envVar}`).trimEnd(),
    "}",
    buildPowerShellShimScript(`${POWERSHELL_NODE} $env:${envVar}`),
  ].join("\r\n");

/** Where a company policy blocks every script, the commands a PowerShell source names go to their .cmd instead. */
export const powerShellShimFallback = (source: string): string => {
  const named = ["node", ...WINDOWS_CLI_SHIMS.map((shim) => shim.command)].filter((command) => source.includes(command));
  if (named.length === 0) return "";
  const aliases = named.map(
    (command) =>
      `if ((Get-Command ${command} -ErrorAction Ignore).Path -like "*\\shell-shims\\*") { Set-Alias ${command} "$env:STELLA_NODE_SHIM_DIR\\${command}.cmd" -Scope Global }`,
  );
  return `if ($env:STELLA_NODE_SHIM_DIR -and (Get-ExecutionPolicy) -in "Restricted", "AllSigned") { ${aliases.join("; ")} }; `;
};

// Rune supplies Bun as STELLA_NODE_BIN. Bun ignores --check and uses -c for
// bunfig, so intercept before it can interpret the user's argv, load preloads
// or run an entry point. A preload on the target itself would be too late.
const NODE_CHECK = "node-check.cjs";
const nodeCheckSource = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const args = process.argv.slice(2);
const check = arg => arg === '-c' || arg === '--check' || arg.startsWith('--check=');
function runNormally() {
  const bin = process.env.STELLA_NODE_BIN;
  const preload = path.join(__dirname, '${ELECTRON_NODE_ARGV_FIX}');
  if (process.platform !== 'win32') {
    process.env.NODE_OPTIONS = '--require ' + JSON.stringify(preload) + ' ' + (process.env.NODE_OPTIONS || '');
    process.env.ELECTRON_RUN_AS_NODE = '1';
    process.execve(bin, [bin, ...args], process.env);
  }
  const child = require('node:child_process').spawnSync(bin, ['--require', preload, ...args],
    { stdio: 'inherit', windowsHide: true });
  process.exit(child.status ?? 1);
}
if (!args.some(check)) runNormally();
function format(file) {
  if (file === '-') return;
  file = fs.realpathSync(file);
  if (file.endsWith('.mjs')) return 'module';
  if (file.endsWith('.cjs')) return 'commonjs';
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const manifest = path.join(dir, 'package.json');
    if (fs.existsSync(manifest)) return JSON.parse(fs.readFileSync(manifest, 'utf8')).type;
    if (path.dirname(dir) === dir || path.basename(dir) === 'node_modules') return;
  }
}
let file = '-';
try {
  let checking = false, inputType, unsupported;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (check(arg)) checking = true;
    else if (arg === '--' || arg === '-' || !arg.startsWith('-')) {
      if (!checking && !unsupported) runNormally(); // a script's own --check
      file = arg === '--' ? args[i + 1] ?? '-' : arg;
      break;
    } else if (arg === '--input-type' || arg.startsWith('--input-type=')) {
      inputType = arg === '--input-type' ? args[++i] : arg.slice(13);
      if (inputType !== 'module' && inputType !== 'commonjs') throw Error('invalid --input-type');
    } else if (!['--no-warnings', '--trace-warnings', '--no-deprecation', '--enable-source-maps', '--experimental-vm-modules'].includes(arg)) {
      unsupported = arg;
    }
  }
  if (unsupported) throw Error('unsupported option with --check: ' + unsupported);
  if (!checking) throw Error('invalid --check arguments');
  if (inputType && file !== '-') throw Error('--input-type requires stdin');
  const source = fs.readFileSync(file === '-' ? 0 : file, 'utf8').replace(/^\uFEFF/, '').replace(/^#![^\n]*/, '');
  const type = inputType || format(file);
  // Parse only. Never call the CommonJS function or link/evaluate a module.
  if (type !== 'module') {
    try {
      vm.compileFunction(source, ['exports', 'require', 'module', '__filename', '__dirname']);
      process.exit(0);
    } catch (error) {
      if (type === 'commonjs') {
        // Bun's compileFunction reports only 'Failed to compile function'.
        new vm.Script(source); // get the parser's diagnostic if possible
        throw error;
      }
    }
  }
  new vm.SourceTextModule(source);
} catch (error) {
  console.error('node --check: ' + file + ': ' + error.message);
  process.exit(1);
}
`;

const unixNodeCheck = (dir: string): string[] => [
  'case "$1" in',
  '  -?*) for arg do',
  '    case "$arg" in',
  '      -c|--check|--check=*)',
  `        exec "$STELLA_BUN_PATH" --no-install --no-env-file --config="${dir}/${BUN_DRAFT_CONFIG}" "${dir}/${NODE_CHECK}" "$@" ;;`,
  '    esac',
  '  done ;;',
  'esac',
];

const buildGitBashNodeShimScript = (): string =>
  [
    "#!/bin/sh",
    ...unixNodeCheck('$(cygpath -w "$(dirname -- "$0")")'),
    `ELECTRON_RUN_AS_NODE=1 exec "$STELLA_NODE_BIN" --require "$(cygpath -w "$(dirname -- "$0")/${ELECTRON_NODE_ARGV_FIX}")" "$@"`,
    "",
  ].join("\n");

const buildUnixNodeShimScript = (argvFixPath: string): string =>
  [
    "#!/bin/sh",
    ...unixNodeCheck(quoteForShDoubleQuotes(path.dirname(argvFixPath))),
    `NODE_OPTIONS="--require \\"${quoteForShDoubleQuotes(argvFixPath)}\\" \${NODE_OPTIONS:-}" ELECTRON_RUN_AS_NODE=1 exec "$STELLA_NODE_BIN" "$@"`,
    "",
  ].join("\n");

const buildUnixCliShimScript = (envVar: string): string =>
  [
    "#!/bin/sh",
    `case "$${envVar}" in *.ts) exec "\${STELLA_BUN_PATH:-bun}" "$${envVar}" "$@" ;; esac`,
    `ELECTRON_RUN_AS_NODE=1 exec "$STELLA_NODE_BIN" "$${envVar}" "$@"`,
    "",
  ].join("\n");

const SHIM_SIGNATURES = ["STELLA_REAL_GIT_BIN", "STELLA_NODE_BIN", "STELLA_PYTHON_BIN", "STELLA_REAL_BUN_BIN"];
const SHIM_READ_SCRATCH = Buffer.allocUnsafe(2048);
const NATIVE_SHIM_MAX_BYTES = 131072;
const SHIM_FILE_CACHE_MAX = 256;
const SHIM_DIR_CACHE_MAX = 128;
const shimFileCache = new Map<string, { mtimeMs: number; size: number; isShim: boolean }>();
const shimDirCache = new Map<string, { mtimeMs: number; isShimDir: boolean }>();

export const isStellaShellShim = (file: string): boolean => {
  let stat: ReturnType<typeof statSync> | undefined;
  try {
    stat = statSync(file, { throwIfNoEntry: false });
  } catch {
    return false;
  }
  if (!stat || !stat.isFile()) return false;
  const cached = shimFileCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.isShim;
  }
  if (stat.size > NATIVE_SHIM_MAX_BYTES) {
    if (shimFileCache.size >= SHIM_FILE_CACHE_MAX) shimFileCache.clear();
    shimFileCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, isShim: false });
    return false;
  }
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    let text: string;
    if (stat.size <= SHIM_READ_SCRATCH.length) {
      const read = readSync(fd, SHIM_READ_SCRATCH, 0, SHIM_READ_SCRATCH.length, 0);
      text = SHIM_READ_SCRATCH.subarray(0, read).toString("latin1");
    } else {
      const buf = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < stat.size) {
        const n = readSync(fd, buf, offset, stat.size - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
      text = buf.subarray(0, offset).toString("latin1");
    }
    const isShim = SHIM_SIGNATURES.some((signature) => text.includes(signature));
    if (shimFileCache.size >= SHIM_FILE_CACHE_MAX) shimFileCache.clear();
    shimFileCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, isShim });
    return isShim;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

export const isStellaShellShimDir = (directory: string): boolean => {
  let stat: ReturnType<typeof statSync> | undefined;
  try {
    stat = statSync(directory, { throwIfNoEntry: false });
  } catch {
    return false;
  }
  if (!stat || !stat.isDirectory()) return false;
  const cached = shimDirCache.get(directory);
  if (cached && cached.mtimeMs === stat.mtimeMs) {
    return cached.isShimDir;
  }
  const isShimDir =
    existsSync(path.join(directory, ELECTRON_NODE_ARGV_FIX)) ||
    isStellaShellShim(path.join(directory, "git")) ||
    isStellaShellShim(path.join(directory, "node")) ||
    isStellaShellShim(path.join(directory, "node.cmd"));
  if (shimDirCache.size >= SHIM_DIR_CACHE_MAX) shimDirCache.clear();
  shimDirCache.set(directory, { mtimeMs: stat.mtimeMs, isShimDir });
  return isShimDir;
};

const buildUnixGitShimScript = (): string =>
  [
    "#!/bin/sh",
    'if [ -n "$STELLA_GIT_BIN" ]; then',
    '  __stella_git_bin="$STELLA_GIT_BIN"',
    "else",
    '  __stella_git_bin="$STELLA_REAL_GIT_BIN"',
    "fi",
    'if [ -z "$__stella_git_bin" ]; then',
    '  echo "git executable not found" >&2',
    "  exit 127",
    "fi",
    'case "$__stella_git_bin" in */shell-shims/git) __stella_git_shim=1 ;; *) __stella_git_shim=0 ;; esac',
    'if [ "$__stella_git_shim" -eq 1 ] || [ "$__stella_git_bin" -ef "$0" ]; then',
    '  echo "Stella\'s git shim points at a shim ($__stella_git_bin), not at git. Restart Stella, or set STELLA_GIT_BIN to git." >&2',
    "  exit 127",
    "fi",
    'if [ "$1" = "commit" ]; then',
    "  __stella_has_feature_tag=0",
    '  for __stella_arg in "$@"; do',
    '    case "$__stella_arg" in',
    '      *"[feature:"*) __stella_has_feature_tag=1 ;;',
    "    esac",
    "  done",
    '  if [ "$__stella_has_feature_tag" -eq 1 ]; then',
    '    __stella_repo_root="$("$__stella_git_bin" rev-parse --show-toplevel 2>/dev/null || true)"',
    '    if [ -n "$__stella_repo_root" ]; then',
    "      for __stella_dep_name in package.json bun.lock bun.lockb package-lock.json pnpm-lock.yaml yarn.lock npm-shrinkwrap.json; do",
    '        __stella_dep_file="$__stella_repo_root/$__stella_dep_name"',
    '        if [ -f "$__stella_dep_file" ]; then',
    '          "$__stella_git_bin" add -- "$__stella_dep_file" >/dev/null 2>&1 || true',
    "        fi",
    "      done",
    "    fi",
    "  fi",
    "fi",
    'exec "$__stella_git_bin" "$@"',
    "",
  ].join("\n");

const BUN_DRAFT_CONFIG = "bun-draft-install.toml";
const BUN_DRAFT_CONFIG_SOURCE = "[install]\ndev = true\n";

const buildUnixBunShimScript = (leaseLines: readonly string[] = []): string =>
  [
    "#!/bin/sh",
    ...leaseLines,
    '__stella_bun="${STELLA_REAL_BUN_BIN:-}"',
    'if [ -z "$__stella_bun" ]; then',
    "  __stella_ifs=$IFS",
    "  IFS=:",
    "  for __stella_dir in $PATH; do",
    '    case "$__stella_dir" in */shell-shims) continue ;; esac',
    '    if [ -x "$__stella_dir/bun" ] && ! [ "$__stella_dir/bun" -ef "$0" ]; then',
    '      __stella_bun="$__stella_dir/bun"',
    "      break",
    "    fi",
    "  done",
    "  IFS=$__stella_ifs",
    "fi",
    'if [ -z "$__stella_bun" ]; then __stella_bun="${STELLA_BUN_PATH:-}"; fi',
    'if [ -z "$__stella_bun" ]; then',
    '  echo "bun executable not found" >&2',
    "  exit 127",
    "fi",
    'case "$1" in',
    "  install|i|add|a|remove|rm|update|ci|link|unlink|patch)",
    '    if [ -n "$STELLA_APP_DIR" ] && [ -d "$STELLA_APP_DIR/node_modules" ]; then',
    '      __stella_here="$(pwd -P)"',
    '      __stella_draft=""',
    '      while [ -n "$__stella_here" ]; do',
    '        __stella_shared=""',
    '        if [ -L "$__stella_here/node_modules" ]; then',
    '          if [ "$__stella_here/node_modules" -ef "$STELLA_APP_DIR/node_modules" ]; then __stella_shared=1; fi',
    '          case "$(readlink "$__stella_here/node_modules")" in "$STELLA_APP_DIR/.git/stella-packages/"*) __stella_shared=1 ;; esac',
    "        fi",
    '        if [ -n "$__stella_shared" ]; then',
    '          rm -f "$__stella_here/node_modules"',
    '          echo "Stella: this draft used shared packages; installing its own instead." >&2',
    "        fi",
    '        if [ -f "$__stella_here/.git" ]; then',
    '          case "$(sed -n "s/^gitdir: //p" "$__stella_here/.git")" in "$STELLA_APP_DIR/.git/worktrees/"*) __stella_draft=1 ;; esac',
    "          break",
    "        fi",
    '        [ -d "$__stella_here/.git" ] && break',
    '        [ "$__stella_here" = "/" ] && break',
    '        __stella_here="$(dirname -- "$__stella_here")"',
    "      done",
    '      if [ -n "$__stella_draft" ]; then',
    '        case "$1" in',
    "          install|i|add|a|remove|rm|update|ci)",
    '            __stella_verb="$1"',
    "            shift",
    `            __stella_bun_exec "$__stella_bun" "$__stella_verb" --config="$(dirname -- "$0")/${BUN_DRAFT_CONFIG}" "$@"`,
    "            ;;",
    "        esac",
    "      fi",
    "    fi",
    "    ;;",
    "esac",
    leaseLines.length > 0 ? '__stella_bun_exec "$__stella_bun" "$@"' : 'exec "$__stella_bun" "$@"',
    "",
  ].join("\n");

const BUN_DRAFT_GUARD = "bun-draft-guard.cjs";

const buildWindowsBunShimScript = (): string =>
  [
    "@echo off",
    "setlocal",
    'set "__stella_bun=%STELLA_REAL_BUN_BIN%"',
    'if not defined __stella_bun set "__stella_bun=%STELLA_BUN_PATH%"',
    `if not defined __stella_bun for /f "delims=" %%b in ('where bun.exe 2^>nul') do if not defined __stella_bun set "__stella_bun=%%b"`,
    "if not defined __stella_bun (",
    "  echo bun executable not found 1>&2",
    "  exit /b 127",
    ")",
    "for %%c in (install i add a remove rm update ci link unlink patch) do if /I \"%~1\"==\"%%c\" goto guarded",
    '"%__stella_bun%" %*',
    "exit /b %ERRORLEVEL%",
    ":guarded",
    `"%__stella_bun%" "%~dp0${BUN_DRAFT_GUARD}" %*`,
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");

const bunDraftGuardSource = (): string =>
  [
    '"use strict";',
    'const fs = require("fs");',
    'const path = require("path");',
    'const { spawnSync } = require("child_process");',
    "const args = process.argv.slice(2);",
    "const app = process.env.STELLA_APP_DIR;",
    "const real = (file) => {",
    "  try {",
    "    return fs.realpathSync(file).toLowerCase();",
    "  } catch {",
    "    return null;",
    "  }",
    "};",
    "const shared = app ? real(path.join(app, \"node_modules\")) : null;",
    "let draft = false;",
    "if (shared) {",
    "  const sets = [path.join(app, \".git\", \"stella-packages\"), path.join(path.dirname(app), \"pkgs\")]",
    "    .map(real)",
    "    .filter(Boolean);",
    "  const worktrees = real(path.join(app, \".git\", \"worktrees\"));",
    "  let dir = process.cwd();",
    "  for (;;) {",
    "    const link = path.join(dir, \"node_modules\");",
    "    const stat = fs.lstatSync(link, { throwIfNoEntry: false });",
    "    const target = stat && stat.isSymbolicLink() ? real(link) : null;",
    "    if (target && (target === shared || sets.some((set) => target.startsWith(set + path.sep)))) {",
    "      try {",
    "        fs.unlinkSync(link);",
    "      } catch {",
    "        fs.rmdirSync(link);",
    "      }",
    "      console.error(\"Stella: this draft used shared packages; installing its own instead.\");",
    "    }",
    "    const git = fs.lstatSync(path.join(dir, \".git\"), { throwIfNoEntry: false });",
    "    if (git && git.isFile()) {",
    "      const line = fs.readFileSync(path.join(dir, \".git\"), \"utf8\").match(/^gitdir:\\s*(.+?)\\s*$/m);",
    "      const gitdir = line ? real(path.resolve(dir, line[1])) : null;",
    "      draft = Boolean(worktrees && gitdir && gitdir.startsWith(worktrees + path.sep));",
    "    }",
    "    if (git) break;",
    "    const up = path.dirname(dir);",
    "    if (up === dir) break;",
    "    dir = up;",
    "  }",
    "}",
    "const configured = draft && [\"install\", \"i\", \"add\", \"a\", \"remove\", \"rm\", \"update\", \"ci\"].includes(args[0])",
    `  ? [args[0], "--config=" + path.join(__dirname, "${BUN_DRAFT_CONFIG}"), ...args.slice(1)]`,
    "  : args;",
    "const result = spawnSync(process.execPath, configured, { stdio: \"inherit\" });",
    "process.exit(result.status ?? 1);",
    "",
  ].join("\n");

const NATIVE_SHIM_COMMON_C = String.raw`
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif

static int resolve_self_path(const char *argv0, char *out, size_t out_size) {
#ifdef __APPLE__
  uint32_t sz = (uint32_t)out_size;
  if (_NSGetExecutablePath(out, &sz) == 0) return 1;
#elif defined(__linux__)
  ssize_t n = readlink("/proc/self/exe", out, out_size - 1);
  if (n > 0 && (size_t)n < out_size) {
    out[n] = '\0';
    return 1;
  }
#endif
  if (argv0 && strlen(argv0) < out_size) {
    strcpy(out, argv0);
    return 1;
  }
  return 0;
}

static void build_fallback_script_path(const char *self_path, const char *script_name, char *out, size_t out_size) {
  const char *slash = strrchr(self_path, '/');
  if (slash) {
    size_t dir_len = (size_t)(slash - self_path);
    if (dir_len + 1 + strlen(script_name) + 1 <= out_size) {
      memcpy(out, self_path, dir_len);
      out[dir_len] = '/';
      strcpy(out + dir_len + 1, script_name);
      return;
    }
  }
  snprintf(out, out_size, "%s", script_name);
}

static void delegate_to_sh(const char *sh_path, int argc, char **argv) {
  char **next_argv = (char **)malloc(((size_t)argc + 2) * sizeof(char *));
  if (!next_argv) _exit(127);
  next_argv[0] = (char *)"/bin/sh";
  next_argv[1] = (char *)sh_path;
  for (int i = 1; i < argc; i++) next_argv[i + 1] = argv[i];
  next_argv[argc + 1] = NULL;
  execv("/bin/sh", next_argv);
  _exit(127);
}

static int ends_with(const char *str, const char *suffix) {
  size_t s_len = strlen(str);
  size_t suf_len = strlen(suffix);
  return s_len >= suf_len && memcmp(str + s_len - suf_len, suffix, suf_len) == 0;
}
`;

const NATIVE_GIT_SHIM_C =
  NATIVE_SHIM_COMMON_C +
  String.raw`
int main(int argc, char **argv) {
  char self_path[PATH_MAX];
  char sh_path[PATH_MAX];
  int have_self = resolve_self_path(argc > 0 ? argv[0] : NULL, self_path, sizeof(self_path));
  build_fallback_script_path(have_self ? self_path : "", "git.sh", sh_path, sizeof(sh_path));

  const char *target = getenv("STELLA_GIT_BIN");
  if (!target || !target[0]) target = getenv("STELLA_REAL_GIT_BIN");
  if (!target || !target[0]) delegate_to_sh(sh_path, argc, argv);

  int is_recursion = ends_with(target, "/shell-shims/git");
  if (!is_recursion && have_self) {
    struct stat st_self, st_target;
    if (stat(self_path, &st_self) == 0 && stat(target, &st_target) == 0 &&
        st_self.st_dev == st_target.st_dev && st_self.st_ino == st_target.st_ino) {
      is_recursion = 1;
    }
  }
  if (is_recursion) {
    fprintf(stderr,
      "Stella's git shim points at a shim (%s), not at git. Restart Stella, or set STELLA_GIT_BIN to git.\n",
      target);
    _exit(127);
  }

  if (argc >= 2 && strcmp(argv[1], "commit") == 0) {
    for (int i = 1; i < argc; i++) {
      if (strstr(argv[i], "[feature:") != NULL) {
        delegate_to_sh(sh_path, argc, argv);
      }
    }
  }

  execv(target, argv);
  delegate_to_sh(sh_path, argc, argv);
  return 127;
}
`;

const NATIVE_BUN_SHIM_C =
  NATIVE_SHIM_COMMON_C +
  String.raw`
static int is_guarded_bun_subcommand(const char *arg) {
  static const char *const guarded[] = {
    "install", "i", "add", "a", "remove", "rm", "update", "ci", "link", "unlink", "patch"
  };
  for (size_t i = 0; i < sizeof(guarded) / sizeof(guarded[0]); i++) {
    if (strcmp(arg, guarded[i]) == 0) return 1;
  }
  return 0;
}

static int is_heavy_bun_script(const char *name) {
  static const char *const exact[] = {
    "build", "typecheck", "type-check", "check-types", "lint", "tsc", "tsgo", "deps"
  };
  for (size_t i = 0; i < sizeof(exact) / sizeof(exact[0]); i++) {
    if (strcmp(name, exact[i]) == 0) return 1;
  }
  return strncmp(name, "build:", 6) == 0 || strncmp(name, "typecheck:", 10) == 0 ||
    ends_with(name, ":build") || ends_with(name, ":typecheck");
}

static int heavy_lease_wanted(void) {
  const char *held = getenv("STELLA_HEAVY_LEASE_HELD");
  const char *off = getenv("STELLA_HEAVY_LEASE");
  return !(held && held[0]) && !(off && strcmp(off, "0") == 0);
}

int main(int argc, char **argv) {
  char self_path[PATH_MAX];
  char sh_path[PATH_MAX];
  int have_self = resolve_self_path(argc > 0 ? argv[0] : NULL, self_path, sizeof(self_path));
  build_fallback_script_path(have_self ? self_path : "", "bun.sh", sh_path, sizeof(sh_path));

  if (argc >= 2 && is_guarded_bun_subcommand(argv[1])) {
    const char *app_dir = getenv("STELLA_APP_DIR");
    if ((app_dir && app_dir[0]) || heavy_lease_wanted()) delegate_to_sh(sh_path, argc, argv);
  }
  if (argc >= 3 && (strcmp(argv[1], "run") == 0 || strcmp(argv[1], "x") == 0) &&
      is_heavy_bun_script(argv[2]) && heavy_lease_wanted()) {
    delegate_to_sh(sh_path, argc, argv);
  }

  struct stat st_self;
  int have_self_stat = have_self && stat(self_path, &st_self) == 0;

  char candidate[PATH_MAX];
  const char *target = NULL;
  const char *real_bun = getenv("STELLA_REAL_BUN_BIN");
  if (real_bun && real_bun[0]) {
    struct stat st_cand;
    if (!have_self_stat || stat(real_bun, &st_cand) != 0 ||
        st_cand.st_dev != st_self.st_dev || st_cand.st_ino != st_self.st_ino) {
      target = real_bun;
    }
  }

  if (!target) {
    const char *path_env = getenv("PATH");
    if (path_env && path_env[0]) {
      const char *p = path_env;
      while (*p) {
        const char *colon = strchr(p, ':');
        size_t len = colon ? (size_t)(colon - p) : strlen(p);
        if (len > 0 && len + 5 < sizeof(candidate)) {
          char dir[PATH_MAX];
          memcpy(dir, p, len);
          dir[len] = '\0';
          if (strcmp(dir, "shell-shims") != 0 && !ends_with(dir, "/shell-shims")) {
            snprintf(candidate, sizeof(candidate), "%s/bun", dir);
            if (access(candidate, X_OK) == 0) {
              struct stat st_cand;
              if (stat(candidate, &st_cand) == 0 && S_ISREG(st_cand.st_mode) &&
                  (!have_self_stat || st_cand.st_dev != st_self.st_dev || st_cand.st_ino != st_self.st_ino)) {
                target = candidate;
                break;
              }
            }
          }
        }
        if (!colon) break;
        p = colon + 1;
      }
    }
  }

  if (!target) {
    const char *bun_path = getenv("STELLA_BUN_PATH");
    if (bun_path && bun_path[0]) {
      struct stat st_cand;
      if (!have_self_stat || stat(bun_path, &st_cand) != 0 ||
          st_cand.st_dev != st_self.st_dev || st_cand.st_ino != st_self.st_ino) {
        target = bun_path;
      }
    }
  }

  if (!target) delegate_to_sh(sh_path, argc, argv);

  execv(target, argv);
  delegate_to_sh(sh_path, argc, argv);
  return 127;
}
`;

const NATIVE_GIT_HASH = createHash("sha256").update(NATIVE_GIT_SHIM_C).digest("hex").slice(0, 16);
const NATIVE_BUN_HASH = createHash("sha256").update(NATIVE_BUN_SHIM_C).digest("hex").slice(0, 16);
const NATIVE_COMPILER_CANDIDATES = ["/usr/bin/cc", "/usr/bin/clang", "/usr/bin/gcc"];
const nativeBinaryCache = new Map<string, string | null>();
const installedNativeShims = new Set<string>();

type PendingNativeShimInstall = {
  destPath: string;
  shimDir: string;
  name: "git" | "bun";
  installKey: string;
};

const nativeCompileInFlight = new Map<string, PendingNativeShimInstall[]>();

const findNativeCompiler = (): string | null => {
  for (const candidate of NATIVE_COMPILER_CANDIDATES) {
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
};

const resolveNativeShimCacheDir = (): string | null => {
  const uid = process.getuid?.();
  const uidSuffix = uid ?? "u";
  const candidates: string[] = [];
  try {
    const home = os.homedir();
    if (home) {
      candidates.push(path.join(home, ".stella", "cache", `native-shims-${uidSuffix}`));
    }
  } catch {}
  if (process.platform !== "win32") {
    candidates.push(path.join("/var/tmp", `stella-native-shims-${uidSuffix}`));
  }
  candidates.push(path.join(os.tmpdir(), `stella-native-shims-${uidSuffix}`));

  for (const cacheDir of candidates) {
    try {
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      const st = lstatSync(cacheDir);
      if (!st.isDirectory() || st.isSymbolicLink() || (uid !== undefined && st.uid !== uid)) {
        continue;
      }
      chmodSync(cacheDir, 0o700);
      accessSync(cacheDir, fsConstants.W_OK | fsConstants.X_OK);
      return cacheDir;
    } catch {}
  }
  return null;
};

const findCachedNativeShimBinary = (
  key: string,
): { bin: string | null; cacheDir: string | null } => {
  const cached = nativeBinaryCache.get(key);
  if (cached !== undefined) {
    if (cached === null) return { bin: null, cacheDir: null };
    try {
      accessSync(cached, fsConstants.X_OK);
      return { bin: cached, cacheDir: path.dirname(cached) };
    } catch {
      nativeBinaryCache.delete(key);
    }
  }

  const cacheDir = resolveNativeShimCacheDir();
  if (!cacheDir) {
    nativeBinaryCache.set(key, null);
    return { bin: null, cacheDir: null };
  }

  const uid = process.getuid?.();
  const dest = path.join(cacheDir, key);
  try {
    const st = lstatSync(dest);
    if (st.isFile() && !st.isSymbolicLink() && (uid === undefined || st.uid === uid)) {
      accessSync(dest, fsConstants.X_OK);
      nativeBinaryCache.set(key, dest);
      return { bin: dest, cacheDir };
    }
  } catch {}

  return { bin: null, cacheDir };
};

const installBinaryAtomically = (
  nativeBin: string,
  shimDir: string,
  name: "git" | "bun",
  destPath: string,
  installKey: string,
): boolean => {
  const staged = path.join(
    shimDir,
    `.${name}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  try {
    copyFileSync(nativeBin, staged);
    chmodSync(staged, 0o700);
    renameSync(staged, destPath);
    installedNativeShims.add(installKey);
    return true;
  } catch {
    try {
      rmSync(staged, { force: true });
    } catch {}
    return false;
  }
};

const scheduleNativeShimCompile = (
  source: string,
  key: string,
  cacheDir: string,
  target: PendingNativeShimInstall,
): void => {
  const existing = nativeCompileInFlight.get(key);
  if (existing) {
    existing.push(target);
    return;
  }

  const compiler = findNativeCompiler();
  if (!compiler) {
    nativeBinaryCache.set(key, null);
    return;
  }

  const targets: PendingNativeShimInstall[] = [target];
  nativeCompileInFlight.set(key, targets);

  const dest = path.join(cacheDir, key);
  const tmp = path.join(
    cacheDir,
    `${key}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
  );

  const cleanup = () => {
    nativeCompileInFlight.delete(key);
    try {
      rmSync(tmp, { force: true });
    } catch {}
  };

  const finalize = () => {
    try {
      chmodSync(tmp, 0o700);
      renameSync(tmp, dest);
      nativeBinaryCache.set(key, dest);
      nativeCompileInFlight.delete(key);
      for (const pending of targets) {
        installBinaryAtomically(
          dest,
          pending.shimDir,
          pending.name,
          pending.destPath,
          pending.installKey,
        );
      }
    } catch {
      cleanup();
    }
  };

  try {
    const child = spawn(compiler, ["-O2", "-Wall", "-x", "c", "-", "-o", tmp], {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin" },
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.unref();
    child.stdin?.on("error", () => {});
    child.stdin?.end(source);
    child.once("error", () => cleanup());
    child.once("close", (code) => {
      if (code !== 0) {
        cleanup();
        return;
      }
      if (process.platform === "darwin") {
        try {
          const sign = execFile(
            "codesign",
            ["--force", "--sign", "-", tmp],
            { cwd: "/", env: { PATH: "/usr/bin:/bin" } },
            () => finalize(),
          );
          sign.unref();
          return;
        } catch {}
      }
      finalize();
    });
  } catch {
    cleanup();
  }
};

const installUnixFastShim = (
  shimDir: string,
  name: "git" | "bun",
  scriptSource: string,
  cSource: string,
  hash: string,
): void => {
  const scriptPath = path.join(shimDir, `${name}.sh`);
  writeFileSync(scriptPath, scriptSource, "utf-8");
  chmodSync(scriptPath, 0o700);

  const destPath = path.join(shimDir, name);
  const installKey = `${destPath}:${hash}`;
  if (installedNativeShims.has(installKey) && existsSync(destPath)) {
    return;
  }

  const key = `${name}-${process.platform}-${process.arch}-${hash}`;
  const { bin: nativeBin, cacheDir } = findCachedNativeShimBinary(key);
  if (
    nativeBin &&
    installBinaryAtomically(nativeBin, shimDir, name, destPath, installKey)
  ) {
    return;
  }

  writeFileSync(destPath, scriptSource, "utf-8");
  chmodSync(destPath, 0o700);

  if (cacheDir) {
    scheduleNativeShimCompile(cSource, key, cacheDir, {
      destPath,
      shimDir,
      name,
      installKey,
    });
  }
};

const isOnPathOutside = (command: string, shimDir: string): boolean =>
  [...(process.env.PATH ?? "").split(path.delimiter), "/usr/bin", "/usr/local/bin"].some((dir) => {
    if (!dir || path.resolve(dir) === path.resolve(shimDir) || path.basename(dir) === "shell-shims") return false;
    try {
      accessSync(path.join(dir, command), fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  });

export const ensureNodeShim = (
  secretStateRoot: string,
  options?: ShellStateOptions,
): string | undefined => {
  const shimDir = path.join(secretStateRoot, "shell-shims");
  const shimPath = path.join(
    shimDir,
    process.platform === "win32" ? "node.cmd" : "node",
  );
  try {
    mkdirSync(shimDir, { recursive: true });
    writeFileSync(
      shimPath,
      process.platform === "win32"
        ? buildWindowsNodeShimScript()
        : buildUnixNodeShimScript(path.join(shimDir, ELECTRON_NODE_ARGV_FIX)),
      "utf-8",
    );
    writeFileSync(path.join(shimDir, NODE_CHECK), nodeCheckSource, "utf-8");
    writeElectronNodePreload(shimDir);
    if (process.platform === "win32") {
      writeFileSync(path.join(shimDir, "node"), buildGitBashNodeShimScript(), "utf-8");
      writeFileSync(path.join(shimDir, "node.ps1"), buildPowerShellNodeShimScript(), "utf-8");
      writeFileSync(path.join(shimDir, "bun.cmd"), buildWindowsBunShimScript(), "utf-8");
      writeFileSync(path.join(shimDir, BUN_DRAFT_GUARD), bunDraftGuardSource(), "utf-8");
    }
    writeFileSync(path.join(shimDir, BUN_DRAFT_CONFIG), BUN_DRAFT_CONFIG_SOURCE, "utf-8");
    if (process.platform === "win32" && process.env.STELLA_PYTHON_BIN?.trim()) {
      for (const command of ["python", "python3", "py"]) {
        writeFileSync(
          path.join(shimDir, `${command}.cmd`),
          buildWindowsPythonShimScript(),
          "utf-8",
        );
      }
      for (const command of ["pip", "pip3"]) {
        writeFileSync(
          path.join(shimDir, `${command}.cmd`),
          buildWindowsPipShimScript(),
          "utf-8",
        );
      }
    }
    if (process.platform !== "win32") {
      const unixShimPaths = [shimPath];
      installUnixFastShim(shimDir, "git", buildUnixGitShimScript(), NATIVE_GIT_SHIM_C, NATIVE_GIT_HASH);
      const heavy = ensureHeavyShims(shimDir);
      const bunLease = heavy ? bunLeaseShLines(heavy.perl, heavy.runner) : [];
      installUnixFastShim(shimDir, "bun", buildUnixBunShimScript(bunLease), NATIVE_BUN_SHIM_C, NATIVE_BUN_HASH);
      if (process.platform === "darwin") {
        const securityShimPath = path.join(shimDir, "security");
        writeFileSync(securityShimPath, buildUnixSecurityShimScript(), "utf-8");
        unixShimPaths.push(securityShimPath);
      }
      if (process.platform === "linux") {
        for (const command of KEYRING_DAEMON_COMMANDS) {
          const keyringShimPath = path.join(shimDir, command);
          if (!isOnPathOutside(command, shimDir)) {
            rmSync(keyringShimPath, { force: true });
            continue;
          }
          writeFileSync(keyringShimPath, buildUnixKeyringDaemonShimScript(), "utf-8");
          unixShimPaths.push(keyringShimPath);
        }
      }
      for (const shim of WINDOWS_CLI_SHIMS) {
        const cliPath = options?.[shim.optionKey];
        if (typeof cliPath !== "string" || !existsSync(cliPath)) continue;
        const cliShimPath = path.join(shimDir, shim.command);
        writeFileSync(
          cliShimPath,
          buildUnixCliShimScript(shim.envVar),
          "utf-8",
        );
        unixShimPaths.push(cliShimPath);
      }
      for (const unixShimPath of unixShimPaths) {
        chmodSync(unixShimPath, 0o700);
      }
    }
    return shimDir;
  } catch {
    return undefined;
  }
};

/** The lease shims' directory inside a shim directory `ensureNodeShim` wrote, when the lease runs here. */
export const heavyShimDirOf = (shimDir: string | undefined): string | undefined => {
  if (!shimDir || process.platform === "win32") return undefined;
  const dir = path.join(shimDir, HEAVY_SHIM_DIR_NAME);
  return existsSync(path.join(dir, HEAVY_RUNNER_NAME)) ? dir : undefined;
};

export const ensureWindowsCliShims = (
  secretStateRoot: string,
  options?: ShellStateOptions,
): string | undefined => {
  const requested = WINDOWS_CLI_SHIMS.filter(
    (shim) => typeof options?.[shim.optionKey] === "string",
  );
  if (requested.length === 0) {
    return undefined;
  }

  const shimDir = path.join(secretStateRoot, "shell-shims");
  try {
    mkdirSync(shimDir, { recursive: true });
    writeElectronNodePreload(shimDir);
    for (const shim of requested) {
      writeFileSync(
        path.join(shimDir, `${shim.command}.cmd`),
        buildWindowsCliShimScript(shim.envVar),
        "utf-8",
      );
      writeFileSync(path.join(shimDir, shim.command), buildGitBashCliShimScript(shim.envVar), "utf-8");
      writeFileSync(path.join(shimDir, `${shim.command}.ps1`), buildPowerShellCliShimScript(shim.envVar), "utf-8");
    }
    return shimDir;
  } catch {
    return undefined;
  }
};
