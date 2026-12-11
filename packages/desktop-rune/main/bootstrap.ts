import { app, Menu } from "../host/platform/index.ts";
import path from "path";
import {
  AUTH_PROTOCOL,
  HARD_RESET_MUTABLE_HOME_PATHS,
  STARTUP_FIRST_PAINT_FALLBACK_MS,
  STARTUP_RUNTIME_WARMUP_DELAY_MS,
  STARTUP_STAGE_DELAY_MS,
  STELLA_APP_NAME,
  STELLA_DEV_APP_NAME,
  STELLA_SESSION_PARTITION,
} from "./bootstrap/constants.js";
import { createBootstrapContext, takePendingHandover } from "../host/services/main-context.ts";
import { initMainProcessLogging } from "./observability/main-logger.js";
import {
  getTotalSystemMemoryMb,
  isLowMemoryWindowsDevice,
} from "@stella/node-shared/shared/resource-profile.js";
import {
  desktopStellaDataMode,
  resolveDesktopStellaDataDirPath,
} from "./data-paths.js";
import { resolveAppInstall } from "./app-identity.js";
import {
  initializeBootstrapSingleInstance,
  registerBootstrapLifecycle,
} from "./bootstrap/lifecycle.js";
import {
  applyDevHarnessOptions,
  resolveDevHarnessOptions,
} from "./bootstrap/dev-harness-options.js";
import {
  connectLauncher,
  quitAsSecondInstance,
} from "./launcher-client.js";
import { startLinuxRealtimeLimitCheck } from "./linux-realtime-limit.js";
import { applyDesktopIdentityEnv } from "@stella/node-shared/renderer/env.js";
import { applySelfHostedServerEnv } from "./services/self-host-service.js";
import { applyWindowsIdentity } from "./windows-identity.js";
import { resolveRendererBuildMode } from "./source/renderer-protocol.js";
import { STELLA_APP_DIR } from "./app-paths.js";
const install = resolveAppInstall({ isPackaged: app.isPackaged });
const isInstalledProduct = install === "product";
const isDeveloperInstance = !isInstalledProduct;
const stellaAppDir = STELLA_APP_DIR;
const devHarnessOptions = resolveDevHarnessOptions({
  isPackaged: app.isPackaged,
  workspaceDir: stellaAppDir,
});

if (devHarnessOptions) {
  applyDevHarnessOptions(app, devHarnessOptions);
} else if (isInstalledProduct) {
  app.setName(STELLA_APP_NAME);
  app.setPath(
    "userData",
    process.env.STELLA_LAUNCHER_USER_DATA_DIR?.trim() ||
      path.join(app.getPath("appData"), STELLA_APP_NAME),
  );
} else {
  // macOS derives safeStorage's Keychain service from app.name. Keep normal
  // development separate from both the product and the harnesses.
  app.setName(STELLA_DEV_APP_NAME);
  app.setPath(
    "userData",
    path.join(app.getPath("appData"), "Stella Development"),
  );
}

const dataMode = desktopStellaDataMode(install);
const usesDevelopmentData = dataMode === "development";
const configuredStatePath = usesDevelopmentData
  ? process.env.STELLA_V2_DEV_DATA_DIR?.trim()
  : process.env.STELLA_DATA_DIR?.trim();
const stellaDataDirPath = resolveDesktopStellaDataDirPath({
  mode: dataMode,
  configuredStatePath,
});
// Establish the selected roots before logging or service construction. The
// worker and Electron main share STELLA_DATA_DIR. Dev runtime control files and
// logs also use the short isolated data root; Electron's Application Support
// path is too long for macOS' bounded Unix-domain socket paths.
process.env.STELLA_DATA_DIR = stellaDataDirPath;
process.env.STELLA_TELEMETRY_ENVIRONMENT = usesDevelopmentData
  ? "development"
  : "production";
applySelfHostedServerEnv();
applyDesktopIdentityEnv(
  path.join(stellaAppDir, "packages", "desktop-rune"),
  resolveRendererBuildMode({ isInstalledProduct }),
);
if (isDeveloperInstance) {
  process.env.STELLA_RUNTIME_STATE_DIR = stellaDataDirPath;
}
const installBrokenPipeGuards = () => {
  const swallowBrokenPipe = (_error: Error & { code?: string }) => {};

  process.stdout.on("error", swallowBrokenPipe);
  process.stderr.on("error", swallowBrokenPipe);
};

export const bootstrapMainProcess = () => {
  const handover = takePendingHandover();
  if (!handover && !app.requestSingleInstanceLock()) {
    void quitAsSecondInstance();
    return;
  }

  connectLauncher({ appDir: stellaAppDir });
  initMainProcessLogging(stellaAppDir);
  installBrokenPipeGuards();
  if (!handover) {
    startLinuxRealtimeLimitCheck();
  }
  // Stella ships its own chrome (custom top bar, custom window controls on
  // Windows). Electron's default application menu otherwise renders an
  // in-window File/Edit/View/Window/Help bar on Windows/Linux directly below
  // the native title bar, doubling up with our top bar. Keep macOS' native
  // app menu so standard Edit roles continue to provide Cmd+C/Cmd+V/etc.
  if (process.platform !== "darwin") {
    Menu.setApplicationMenu(null);
  }
  if (!handover && process.platform === "win32") {
    applyWindowsIdentity({ isInstalledProduct });
  }
  if (!handover && isLowMemoryWindowsDevice()) {
    console.log(
      `[resource] Low-memory Windows profile enabled (${getTotalSystemMemoryMb()} MB total)`,
    );
  }

  const context = createBootstrapContext({
    authProtocol: AUTH_PROTOCOL,
    stellaAppDir,
    stellaDataDirPath,
    hardResetMutableHomePaths: HARD_RESET_MUTABLE_HOME_PATHS,
    install,
    isInstalledProduct,
    isDeveloperInstance,
    telemetryEnvironment: usesDevelopmentData ? "development" : "production",
    sessionPartition: STELLA_SESSION_PARTITION,
    startupStageDelayMs: STARTUP_STAGE_DELAY_MS,
    startupFirstPaintFallbackMs: STARTUP_FIRST_PAINT_FALLBACK_MS,
    startupRuntimeWarmupDelayMs: STARTUP_RUNTIME_WARMUP_DELAY_MS,
  });
  (context.state as Record<string, unknown>).handover = handover;
  if (handover?.uiState) {
    (context as { services?: { uiStateService?: { adopt(previous: unknown): void } } })
      .services?.uiStateService?.adopt(handover.uiState);
  }

  if (install === "harness") {
    (globalThis as { __stellaHarnessContext?: unknown }).__stellaHarnessContext = context;
  }

  initializeBootstrapSingleInstance(context);
  registerBootstrapLifecycle(context);
};
