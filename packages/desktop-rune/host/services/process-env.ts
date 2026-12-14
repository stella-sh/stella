import path from "node:path";
import { applyBundledGitRuntimeEnv } from "@stella/node-shared/app-source/git-env";
import { bunExecutable } from "@stella/node-shared/shared/bun-executable";
import { setProtectedStorageProviderOverride } from "@stella/node-shared/shared/protected-storage";
import { app } from "../platform/app";
import { safeStorage } from "../platform/safe-storage";

const requireAvailable = () => {
  if (!safeStorage.isEncryptionAvailable()) throw new Error("OS protected storage is unavailable.");
};

export function applyRuneProcessEnv() {
  // A restart from an agent shell isn't an agent turn. resolveStellaDataDir sets
  // Stella's own app paths; only stellaAgentShellEnvironment owns these markers.
  delete process.env.STELLA_AGENT_ID;
  delete process.env.STELLA_DRAFTS_DIR;

  setProtectedStorageProviderOverride({
    linuxDeviceKeyDirectory: () => app.getPath("userData"),
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    encryptString: (plaintext) => { requireAvailable(); return safeStorage.encryptString(plaintext); },
    decryptString: (ciphertext) => { requireAvailable(); return safeStorage.decryptString(ciphertext); },
  });

  // Stella's git runtime finds its helpers (git-remote-https) only through these; set here, every service,
  // runtime worker and agent shell inherits them, whichever launcher started Stella.
  applyBundledGitRuntimeEnv(process.env);

  process.env.STELLA_HOST_EXECUTABLE_PATH = bunExecutable();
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
