// Process-wide settings applied before main loads: protected storage on the OS keystore
// (platform/safe-storage), the runtime's host executable, and a launcher's isolated root for
// every path.

import path from "node:path";
import { setProtectedStorageProviderOverride } from "@stella/node-shared/shared/protected-storage";
import { safeStorage } from "../platform/safe-storage";

const requireAvailable = () => {
  if (!safeStorage.isEncryptionAvailable()) throw new Error("OS protected storage is unavailable.");
};

export function applyRuneProcessEnv() {
  setProtectedStorageProviderOverride({
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    encryptString: (plaintext) => { requireAvailable(); return safeStorage.encryptString(plaintext); },
    decryptString: (ciphertext) => { requireAvailable(); return safeStorage.decryptString(ciphertext); },
  });

  process.env.STELLA_HOST_EXECUTABLE_PATH = process.execPath;
  process.env.STELLA_LAUNCHER_ENGINE = "rune";

  const isolatedData = process.env.STELLA_LAUNCHER_USER_DATA_DIR?.trim() ? process.env.STELLA_DATA_DIR?.trim() : undefined;
  if (isolatedData) {
    process.env.STELLA_RUNTIME_STATE_DIR ??= isolatedData;
    // Windows has one browser bridge (its native-messaging host is per user), so a copy there stays
    // on the shared socket dir, where it sees the installed Stella's owner record and defers.
    if (process.platform !== "win32") {
      process.env.STELLA_BROWSER_BRIDGE ??= "isolated";
      process.env.STELLA_BROWSER_SOCKET_DIR ??= path.join(isolatedData, "b");
    }
  }
}
