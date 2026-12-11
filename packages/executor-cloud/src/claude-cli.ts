import { spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import * as Effect from "effect/Effect";
import {
  readClaudeCliVersion,
  runClaudeCliCommand,
} from "@stella/runtime/kernel/integrations/claude-cli-update.js";

const CLI_HOME = "/opt/stella/claude-cli";
const NATIVE_CLI = path.join(CLI_HOME, ".local", "bin", "claude");
const IMAGE_CLI = "/usr/local/bin/claude";
const IMAGE_CLI_PACKAGE =
  "/opt/stella/node_modules/@anthropic-ai/claude-code/package.json";
// Turns run the official Claude Code the image ships (pinned in
// workers/cloud-builder/scripts/prepare-image.mjs, bumped with each release),
// so a container writes no CLI to its disk and its snapshot stays small. This
// is the oldest copy a turn may run: 2.1.294 takes every flag Stella passes
// (--thinking, --resume-session-at and --system-prompt-snapshot included) and
// renews a login the way the store expects. Raise it when Stella starts
// relying on something newer; below it, the container installs the current
// release and the turn waits for it.
const IMAGE_CLI_FLOOR = [2, 1, 294] as const;
const STATUS_FILE = path.join(CLI_HOME, "refresh.json");
const LOCK_DIR = path.join(CLI_HOME, "refresh.lock");

const CHECK_INTERVAL_MS = 12 * 60 * 60_000;
const REFRESH_TIMEOUT_MS = 10 * 60_000;
const FIRST_INSTALL_WAIT_MS = 60_000;
const EXECUTOR = "/opt/stella/bin/stella-executor";
export const CLAUDE_CLI_REFRESH_FLAG = "--claude-cli-refresh";
export const CLAUDE_CLI_LOCK_HELD_FLAG = "--lock-held";

const isExecutable = (file: string): boolean => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const nativeStarts = async (): Promise<boolean> =>
  isExecutable(NATIVE_CLI) &&
  (await readClaudeCliVersion(NATIVE_CLI, installerEnv()).catch(() => null)) !== null;

const PASSED_ENV = /^(PATH|LANG|TZ|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|(https?|all|no)_proxy)$/i;

const installerEnv = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => PASSED_ENV.test(name)),
  ),
  HOME: CLI_HOME,
  CLAUDE_CONFIG_DIR: path.join(CLI_HOME, ".claude"),
  IS_SANDBOX: "1",
});

type RefreshStatus = {
  checkedAt: number;
  ok: boolean;
  version: string | null;
  output: string;
};

const readStatus = async (): Promise<RefreshStatus | null> => {
  try {
    return JSON.parse(await readFile(STATUS_FILE, "utf8")) as RefreshStatus;
  } catch {
    return null;
  }
};

const refreshInFlight = async (): Promise<boolean> => {
  const lock = await stat(LOCK_DIR).catch(() => null);
  if (!lock) return false;
  if (Date.now() - lock.mtimeMs < REFRESH_TIMEOUT_MS + 60_000) return true;
  await rm(LOCK_DIR, { recursive: true, force: true });
  return false;
};

const takeRefreshLock = async (): Promise<boolean> => {
  await mkdir(CLI_HOME, { recursive: true, mode: 0o755 });
  if (await refreshInFlight()) return false;
  try {
    await mkdir(LOCK_DIR);
    return true;
  } catch {
    return false;
  }
};

const runRefresh = async (): Promise<void> => {
  const installed = await nativeStarts();
  const last = await readStatus();
  const env = installerEnv();
  const result = installed
    ? await runClaudeCliCommand(NATIVE_CLI, ["update"], {
        env,
        timeoutMs: REFRESH_TIMEOUT_MS,
      })
    : await runClaudeCliCommand(IMAGE_CLI, ["install", "latest", ...(isExecutable(NATIVE_CLI) ? ["--force"] : [])], {
        env,
        timeoutMs: REFRESH_TIMEOUT_MS,
      });
  const version = isExecutable(NATIVE_CLI)
    ? await readClaudeCliVersion(NATIVE_CLI, env)
    : null;
  const status: RefreshStatus = {
    checkedAt: Date.now(),
    ok: result.exitCode === 0 && version !== null,
    version,
    output: result.output.slice(-500),
  };
  await writeFile(STATUS_FILE, `${JSON.stringify(status)}\n`, { mode: 0o644 });
  console.error(
    JSON.stringify({
      event: status.ok ? "claude_cli_refreshed" : "claude_cli_refresh_failed",
      action: installed ? "update" : "install",
      from: last?.version ?? null,
      ...status,
    }),
  );
};

export const refreshCloudClaudeCli = async (
  options: { lockHeld?: boolean } = {},
): Promise<void> => {
  if (options.lockHeld) {
    try {
      await runRefresh();
    } finally {
      await rm(LOCK_DIR, { recursive: true, force: true });
    }
    return;
  }
  await mkdir(CLI_HOME, { recursive: true, mode: 0o755 });
  const installed = await nativeStarts();
  const last = await readStatus();
  if (
    installed &&
    last?.ok &&
    Date.now() - last.checkedAt >= 0 &&
    Date.now() - last.checkedAt < CHECK_INTERVAL_MS
  ) {
    return;
  }
  if (!(await takeRefreshLock())) return;
  try {
    await runRefresh();
  } finally {
    await rm(LOCK_DIR, { recursive: true, force: true });
  }
};

const startRefreshHoldingLock = (): void => {
  const release = () => void rm(LOCK_DIR, { recursive: true, force: true });
  const child = spawn(EXECUTOR, [CLAUDE_CLI_REFRESH_FLAG, CLAUDE_CLI_LOCK_HELD_FLAG], {
    detached: true,
    stdio: "ignore",
  });
  child.on("error", release);
  child.unref();
};

const pointAtNativeCli = async (): Promise<boolean> => {
  if (!(await nativeStarts())) {
    if (process.env.STELLA_CLAUDE_CLI_PATH === NATIVE_CLI) {
      delete process.env.STELLA_CLAUDE_CLI_PATH;
    }
    return false;
  }
  process.env.STELLA_CLAUDE_CLI_PATH = NATIVE_CLI;
  return true;
};

const imageCliVersion = async (): Promise<string | null> => {
  try {
    const version = (
      JSON.parse(await readFile(IMAGE_CLI_PACKAGE, "utf8")) as { version?: unknown }
    ).version;
    return typeof version === "string" && isExecutable(IMAGE_CLI) ? version : null;
  } catch {
    return null;
  }
};

const meetsImageFloor = (version: string): boolean => {
  const parts = /^(\d+)\.(\d+)\.(\d+)/u.exec(version)?.slice(1).map(Number);
  if (!parts) return false;
  for (let index = 0; index < IMAGE_CLI_FLOOR.length; index += 1) {
    if (parts[index]! !== IMAGE_CLI_FLOOR[index]) {
      return parts[index]! > IMAGE_CLI_FLOOR[index]!;
    }
  }
  return true;
};

const imageServes = async (): Promise<boolean> => {
  const version = await imageCliVersion();
  return version !== null && meetsImageFloor(version);
};

export const prepareCloudClaudeCli = async (): Promise<void> => {
  if (!existsSync(EXECUTOR)) return;
  if (await imageServes()) {
    // A copy a container installed before the image shipped a current one stays unused.
    if (process.env.STELLA_CLAUDE_CLI_PATH === NATIVE_CLI) delete process.env.STELLA_CLAUDE_CLI_PATH;
    return;
  }
  if (await pointAtNativeCli()) return;
  const startedAt = Date.now();
  if (await takeRefreshLock()) startRefreshHoldingLock();
  while (
    Date.now() - startedAt < FIRST_INSTALL_WAIT_MS &&
    (await refreshInFlight())
  ) {
    await Effect.runPromise(Effect.sleep(500));
  }
  if (!(await pointAtNativeCli())) {
    console.error(
      JSON.stringify({
        event: "claude_cli_image_fallback",
        waitedMs: Date.now() - startedAt,
        last: await readStatus(),
      }),
    );
  }
};

/** Reads the CLI and bundled executor files a turn will start into the page cache (and installs the CLI first when the image's is too old). */
export const warmCloudClaudeCli = async (): Promise<void> => {
  if (!existsSync(EXECUTOR)) return;
  let cli = IMAGE_CLI;
  if (!(await imageServes())) {
    if (!(await nativeStarts())) await refreshCloudClaudeCli().catch(() => undefined);
    if (await nativeStarts()) cli = NATIVE_CLI;
  }
  await Promise.all([
    new Promise<void>((resolve) => {
      const reader = spawn(
        "sh",
        [
          "-c",
          'cat -- "$(readlink -f -- "$0")" /opt/stella/packages/executor-cloud/src/*.ts >/dev/null 2>&1',
          cli,
        ],
        { stdio: "ignore" },
      );
      reader.on("error", () => resolve());
      reader.on("close", () => resolve());
    }),
    readClaudeCliVersion(cli, installerEnv()).catch(() => null),
  ]);
};
