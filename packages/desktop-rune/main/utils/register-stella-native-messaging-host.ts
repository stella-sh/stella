import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  STELLA_BROWSER_BRIDGE_SESSION,
  STELLA_BROWSER_EXTENSION_ID,
  STELLA_BROWSER_FIREFOX_EXTENSION_ID,
  STELLA_NATIVE_MESSAGING_HOST_NAME,
  getStellaBrowserSocketDir,
} from "@stella/node-shared/tools/stella-browser-bridge-config";
import {
  activateStagedStellaBrowserBinary,
  resolveStellaBrowserBinaryPath,
} from "./stella-browser-paths.js";
import {
  chromiumUserDataRoots,
  chromiumWindowsRegistryVendorKeys,
} from "./chromium-browsers.js";
import {
  FIREFOX_WINDOWS_REGISTRY_VENDOR_KEY,
  firefoxNativeMessagingHostsDir,
} from "./firefox-browsers.js";

const execFileAsync = promisify(execFile);

export const BROWSER_BRIDGE_MISSING_ERROR =
  "Browser bridge is not installed. Reinstall Stella or run the desktop build so the bridge binary is present.";

function getStellaBrowserBinaryName(): string | null {
  const plat = os.platform();
  const cpuArch = os.arch();

  let osKey: string;
  switch (plat) {
    case "darwin":
      osKey = "darwin";
      break;
    case "linux":
      osKey = "linux";
      break;
    case "win32":
      osKey = "win32";
      break;
    default:
      return null;
  }

  let archKey: string;
  switch (cpuArch) {
    case "x64":
      archKey = "x64";
      break;
    case "arm64":
      archKey = "arm64";
      break;
    default:
      return null;
  }

  const ext = plat === "win32" ? ".exe" : "";
  return `stella-browser-${osKey}-${archKey}${ext}`;
}

const getSocketDir = getStellaBrowserSocketDir;

function buildNativeHostManifest(hostPath: string): Record<string, unknown> {
  return {
    name: STELLA_NATIVE_MESSAGING_HOST_NAME,
    description: "Stella browser extension bridge",
    path: hostPath,
    type: "stdio",
    allowed_origins: [`chrome-extension://${STELLA_BROWSER_EXTENSION_ID}/`],
  };
}

/** Firefox names the extensions it lets in; Chrome names their origins, and each refuses the other's file. */
function buildFirefoxHostManifest(manifest: Record<string, unknown>): Record<string, unknown> {
  const { allowed_origins: _origins, ...shared } = manifest;
  return { ...shared, allowed_extensions: [STELLA_BROWSER_FIREFOX_EXTENSION_ID] };
}

function quoteForSh(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function writeShimAndManifest(
  binaryPath: string,
  socketDir: string,
): {
  manifestPath: string;
  manifest: Record<string, unknown>;
} {
  const plat = os.platform();

  let hostPath: string;
  if (plat === "win32") {
    hostPath = binaryPath;
  } else {
    const shimPath = path.join(socketDir, "stella-native-host.sh");
    const quotedBinaryPath = quoteForSh(binaryPath);
    const quotedSocketDir = quoteForSh(socketDir);
    const body = `#!/bin/sh
export STELLA_BROWSER_SESSION=${STELLA_BROWSER_BRIDGE_SESSION}
export STELLA_BROWSER_SOCKET_DIR=${quotedSocketDir}
# Repair execute bit if stripped (e.g. Bun postinstall skips lifecycle scripts)
test -x ${quotedBinaryPath} || chmod +x ${quotedBinaryPath} 2>/dev/null
exec ${quotedBinaryPath} native-host "$@"
`;
    writeFileSync(shimPath, body, "utf8");
    chmodSync(shimPath, 0o755);
    hostPath = shimPath;
  }

  const manifest = buildNativeHostManifest(hostPath);
  const manifestPath = path.join(
    socketDir,
    `${STELLA_NATIVE_MESSAGING_HOST_NAME}.json`,
  );
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  return { manifestPath, manifest };
}

async function installWindowsRegistry(
  manifestPath: string,
  manifest: Record<string, unknown>,
) {
  const keyFor = (vendor: string) =>
    `HKCU\\Software\\${vendor}\\NativeMessagingHosts\\${STELLA_NATIVE_MESSAGING_HOST_NAME}`;
  const firefoxManifestPath = manifestPath.replace(/\.json$/, ".firefox.json");
  writeFileSync(
    firefoxManifestPath,
    `${JSON.stringify(buildFirefoxHostManifest(manifest), null, 2)}\n`,
    "utf8",
  );
  const entries = [
    ...chromiumWindowsRegistryVendorKeys().map((vendor) => [keyFor(vendor), manifestPath]),
    [keyFor(FIREFOX_WINDOWS_REGISTRY_VENDOR_KEY), firefoxManifestPath],
  ];

  await Promise.allSettled(
    entries.map(async ([key, file]) => {
      try {
        await execFileAsync(
          "reg",
          ["add", key, "/ve", "/t", "REG_SZ", "/d", file, "/f"],
          { windowsHide: true },
        );
      } catch {}
    }),
  );
}

function installUnixSymlinks(manifest: Record<string, unknown>) {
  const plat = os.platform();
  const dirs =
    plat === "darwin" || plat === "linux"
      ? chromiumUserDataRoots().map((root) =>
          path.join(root, "NativeMessagingHosts"),
        )
      : [];

  const fileName = `${STELLA_NATIVE_MESSAGING_HOST_NAME}.json`;
  const payload = `${JSON.stringify(manifest, null, 2)}\n`;

  for (const dir of dirs) {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, fileName), payload, "utf8");
    } catch {}
  }

  try {
    const dir = firefoxNativeMessagingHostsDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, fileName),
      `${JSON.stringify(buildFirefoxHostManifest(manifest), null, 2)}\n`,
      "utf8",
    );
  } catch {}
}

export async function registerStellaNativeMessagingHost(): Promise<{
  ok: boolean;
  error?: string;
}> {
  try {
    activateStagedStellaBrowserBinary();
    if (!getStellaBrowserBinaryName()) {
      return {
        ok: false,
        error:
          "Native messaging host registration is not supported on this system.",
      };
    }

    const binaryPath = resolveStellaBrowserBinaryPath();
    if (!binaryPath || !existsSync(binaryPath)) {
      return {
        ok: false,
        error: BROWSER_BRIDGE_MISSING_ERROR,
      };
    }

    const socketDir = getSocketDir();
    mkdirSync(socketDir, { recursive: true, mode: 0o700 });

    const { manifestPath, manifest } = writeShimAndManifest(
      binaryPath,
      socketDir,
    );

    if (os.platform() === "win32") {
      await installWindowsRegistry(manifestPath, manifest);
    } else {
      installUnixSymlinks(manifest);
    }

    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: `Native messaging host registration failed: ${message}`,
    };
  }
}
