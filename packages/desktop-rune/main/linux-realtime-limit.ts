import { app, clipboard, dialog, type BrowserWindow } from "../host/platform/index.ts";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { rm, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { getMainLogger } from "./observability/main-logger.js";
import { visibleDialogParent } from "./windows/dialog-parent.js";
import { t } from "./services/i18n-service.js";

/**
 * Linux real-time CPU limit (RLIMIT_RTTIME).
 *
 * Without RealtimeKit, xdg-desktop-portal reports a real-time budget of 0 and
 * PipeWire's client library sets RLIMIT_RTTIME to 0 in every process that
 * loads it: the desktop shell or app menu that starts Stella, and Stella's own
 * main process once Show Stella captures the screen. Children inherit it, and
 * the kernel SIGKILLs a process under a hard limit of 0 as soon as one of its
 * threads arms a CPU-time timer: Stella's GPU process, renderers and services
 * die at random with no log line.
 *
 * The launcher raises a low soft limit, restarts itself under the user's
 * systemd when the hard limit is 0, and sets DISABLE_RTKIT=1 when RealtimeKit
 * is missing so PipeWire inside Stella leaves the limit alone. Here main does
 * the same check for starts without the launcher (a checkout), logs what it
 * finds, and tells the user once when the limit is still 0, since only their
 * system can lift it.
 */

type LimitValue = number | "unlimited";
type RealtimeCpuLimit = { soft: LimitValue; hard: LimitValue };
type RtkitState = "present" | "absent" | "unknown";

type RealtimeLimitCheck = {
  limit: RealtimeCpuLimit | null;
  rtkit: RtkitState;
  zero: boolean;
  curedOnNextStart: boolean;
};

const RTKIT_BUS_NAME = "org.freedesktop.RealtimeKit1";
const NOTICE_FILE = "realtime-limit-notice.json";
const PIPEWIRE_FIX_COMMAND =
  "mkdir -p ~/.config/pipewire/client.conf.d && " +
  "printf '%s\\n' 'module.rt.args = { rtportal.enabled = false rtkit.enabled = false }' " +
  "> ~/.config/pipewire/client.conf.d/50-no-zero-rttime.conf";

let check: Promise<RealtimeLimitCheck> | null = null;

const parseLimitValue = (value: string | undefined): LimitValue | null => {
  if (value === "unlimited") return "unlimited";
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export const readRealtimeCpuLimit = (): RealtimeCpuLimit | null => {
  try {
    const line = readFileSync("/proc/self/limits", "utf8")
      .split("\n")
      .find((entry) => entry.startsWith("Max realtime timeout"));
    if (!line) return null;
    const [soft, hard] = line
      .slice("Max realtime timeout".length)
      .trim()
      .split(/\s+/);
    const parsedSoft = parseLimitValue(soft);
    const parsedHard = parseLimitValue(hard);
    return parsedSoft === null || parsedHard === null
      ? null
      : { soft: parsedSoft, hard: parsedHard };
  } catch {
    return null;
  }
};

const gdbusCall = (method: string, args: string[] = []): Promise<string | null> =>
  new Promise((resolve) => {
    execFile(
      "gdbus",
      [
        "call",
        "--system",
        "--dest",
        "org.freedesktop.DBus",
        "--object-path",
        "/org/freedesktop/DBus",
        "--method",
        `org.freedesktop.DBus.${method}`,
        ...args,
      ],
      { timeout: 3_000 },
      (error, stdout) => resolve(error ? null : String(stdout)),
    );
  });

const RTKIT_INSTALL_PATHS = [
  "/usr/share/dbus-1/system-services/org.freedesktop.RealtimeKit1.service",
  "/etc/dbus-1/system-services/org.freedesktop.RealtimeKit1.service",
  "/usr/local/share/dbus-1/system-services/org.freedesktop.RealtimeKit1.service",
  "/usr/lib/rtkit-daemon",
  "/usr/libexec/rtkit-daemon",
  "/usr/sbin/rtkit-daemon",
] as const;

const rtkitInstalledLocally = (): boolean => RTKIT_INSTALL_PATHS.some((p) => existsSync(p));

const probeRtkit = async (): Promise<RtkitState> => {
  if (!rtkitInstalledLocally()) return "absent";
  const owned = await gdbusCall("NameHasOwner", [RTKIT_BUS_NAME]);
  if (owned === null) return "unknown";
  if (owned.includes("true")) return "present";
  const activatable = await gdbusCall("ListActivatableNames");
  if (activatable === null) return "unknown";
  return activatable.includes(`'${RTKIT_BUS_NAME}'`) ? "present" : "absent";
};

const isZero = (limit: RealtimeCpuLimit | null) =>
  limit !== null && (limit.soft === 0 || limit.hard === 0);

const launcherCuresOnNextStart = () =>
  process.env.STELLA_LAUNCHER?.trim() === "1" &&
  !process.env.STELLA_LAUNCHER_RTKIT?.trim();

const runCheck = async (syncRtkit: RtkitState | null): Promise<RealtimeLimitCheck> => {
  const rtkit: RtkitState = syncRtkit ?? (await probeRtkit());
  // Started without the launcher: keep PipeWire in this process (screen
  // capture) and what it starts from setting the limit to 0.
  if (rtkit === "absent" && !process.env.DISABLE_RTKIT) {
    process.env.DISABLE_RTKIT = "1";
  }
  const limit = readRealtimeCpuLimit();
  const zero = isZero(limit);
  const curedOnNextStart = zero && launcherCuresOnNextStart();
  const fields = {
    soft: limit?.soft ?? "unknown",
    hard: limit?.hard ?? "unknown",
    rtkit,
    disableRtkit: process.env.DISABLE_RTKIT ?? "",
    launcher: curedOnNextStart
      ? "predates-fix: cured on the next start"
      : (process.env.STELLA_LAUNCHER_RTTIME ?? ""),
  };
  const logger = getMainLogger();
  if (zero) {
    logger?.error("linux.realtime-limit-zero", fields);
    console.warn(
      `[linux] Real-time CPU limit (RLIMIT_RTTIME) is ${fields.soft}/${fields.hard}: ` +
        "Linux will kill Stella's processes that use CPU-time timers.",
    );
  } else {
    logger?.process("linux.realtime-limit", fields);
  }
  return { limit, rtkit, zero, curedOnNextStart };
};

export const startLinuxRealtimeLimitCheck = (): void => {
  if (process.platform !== "linux" || check) return;
  const fromLauncher = process.env.STELLA_LAUNCHER_RTKIT?.trim();
  const syncRtkit: RtkitState | null =
    fromLauncher === "present" || fromLauncher === "absent"
      ? fromLauncher
      : !rtkitInstalledLocally()
        ? "absent"
        : null;
  if (syncRtkit === "absent" && !process.env.DISABLE_RTKIT) {
    process.env.DISABLE_RTKIT = "1";
  }
  check = runCheck(syncRtkit).catch((error) => {
    console.debug(
      "[linux] Real-time limit check failed:",
      error instanceof Error ? error.message : String(error),
    );
    return {
      limit: null,
      rtkit: "unknown" as const,
      zero: false,
      curedOnNextStart: false,
    };
  });
};

const noticeText = (rtkit: RtkitState) => {
  const ok = t("desktop.dialog.realtimeLimit.ok");
  if (rtkit === "absent") {
    const copyCommand = t("desktop.dialog.realtimeLimit.copyCommand");
    return {
      detail: t("desktop.dialog.realtimeLimit.detailNoRtkit", {
        pacman: "sudo pacman -S rtkit",
        apt: "sudo apt install rtkit",
        button: copyCommand,
      }),
      buttons: [copyCommand, ok],
      copyIndex: 0,
    };
  }
  return {
    detail: t("desktop.dialog.realtimeLimit.detailInherited", {
      command: "ulimit -r",
    }),
    buttons: [ok],
    copyIndex: -1,
  };
};

export const noticeLinuxRealtimeLimitOnce = async (options: {
  showDialog: boolean;
  window?: BrowserWindow | null;
}): Promise<void> => {
  if (!check) return;
  const { zero, rtkit, curedOnNextStart } = await check;
  const marker = path.join(app.getPath("userData"), NOTICE_FILE);
  if (!zero) {
    await rm(marker, { force: true }).catch(() => {});
    return;
  }
  if (!options.showDialog || curedOnNextStart) return;
  const told = await readFile(marker, "utf8").then(
    () => true,
    () => false,
  );
  if (told) return;
  await writeFile(
    marker,
    `${JSON.stringify({ toldAt: new Date().toISOString(), rtkit })}\n`,
  ).catch(() => {});
  const { detail, buttons, copyIndex } = noticeText(rtkit);
  const dialogOptions = {
    type: "warning" as const,
    title: "Stella",
    message: t("desktop.dialog.realtimeLimit.message"),
    detail,
    buttons,
    defaultId: buttons.length - 1,
    cancelId: buttons.length - 1,
  };
  const parent = visibleDialogParent(null, options.window);
  const result = parent
    ? await dialog.showMessageBox(parent, dialogOptions)
    : await dialog.showMessageBox(dialogOptions);
  getMainLogger()?.process("linux.realtime-limit-notice", {
    rtkit,
    choice: result.response === copyIndex ? "copy-command" : "ok",
  });
  if (result.response === copyIndex) {
    clipboard.writeText(PIPEWIRE_FIX_COMMAND);
  }
};
