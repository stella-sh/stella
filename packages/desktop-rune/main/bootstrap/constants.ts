export const STELLA_APP_NAME = "Stella";
export const STELLA_DEV_APP_NAME = "Stella v2 Development";
export const STELLA_WINDOWS_APP_USER_MODEL_ID = "com.stella.app";
export const STELLA_WINDOWS_DEV_APP_USER_MODEL_ID = "com.stella.app.dev";
export const AUTH_PROTOCOL = "Stella";
export const STELLA_SESSION_PARTITION = "persist:Stella";
export const STARTUP_STAGE_DELAY_MS = 250;
export const STARTUP_FIRST_PAINT_FALLBACK_MS = 30_000;
export const STARTUP_RUNTIME_WARMUP_DELAY_MS =
  process.platform === "win32" ? 2_000 : 0;
export const HARD_RESET_MUTABLE_HOME_PATHS = [
  "electron-user-data",
  "office-previews",
  "raw",
  "tmp",
  "skills/user-profile",
  "memory-sync",
  "discovery_categories.json",
  "device.json",
  "local-scheduler.json",
  "preferences.json",
  "ui-state.json",
  "composer-attachments.json",
  "browser-extension-routing.json",
  "stella.sqlite",
  "stella.sqlite-shm",
  "stella.sqlite-wal",
  "stella-runs.sqlite",
  "stella-runs.sqlite-shm",
  "stella-runs.sqlite-wal",
  "agent",
  // This computer's own owner store (signed-out Views, their data, board and Drive): the Rune host
  // closes and reopens it around the reset (hard-reset-participants.ts).
  "local-owner",
] as const;
