import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const READ_TIMEOUT_MS = 5_000;

const linuxMachineId = async (): Promise<string> => {
  for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    const value = (await readFile(path, "utf8").catch(() => "")).trim();
    if (value) return value;
  }
  return "";
};

const macPlatformUuid = async (): Promise<string> => {
  const { stdout } = await run("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { timeout: READ_TIMEOUT_MS });
  return /"IOPlatformUUID"\s*=\s*"([^"]+)"/u.exec(stdout)?.[1] ?? "";
};

const windowsMachineGuid = async (): Promise<string> => {
  const { stdout } = await run(
    "reg",
    ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
    { timeout: READ_TIMEOUT_MS, windowsHide: true },
  );
  return /MachineGuid\s+REG_SZ\s+(\S+)/u.exec(stdout)?.[1] ?? "";
};

const rawMachineId = async (): Promise<string> => {
  try {
    if (process.platform === "linux") return await linuxMachineId();
    if (process.platform === "darwin") return await macPlatformUuid();
    if (process.platform === "win32") return await windowsMachineGuid();
  } catch {
    return "";
  }
  return "";
};

let cached: Promise<string | undefined> | undefined;

/**
 * This computer's id for the signed-out trial, so a reinstall (a new device
 * key) carries on the computer's one allowance instead of starting another.
 * Only a hash of the OS's machine id leaves the computer.
 */
export const trialMachineId = (): Promise<string | undefined> =>
  (cached ??= rawMachineId().then((raw) =>
    raw ? createHash("sha256").update(`stella-anon-trial-machine:${raw.toLowerCase()}`).digest("hex") : undefined,
  ));
