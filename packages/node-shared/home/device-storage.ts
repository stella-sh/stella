import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { Bus, sessionBusAddress } from "../shared/dbus.js";
import { createPrivateFileExclusive } from "../shared/private-fs.js";
import { linuxDeviceKeyDirectory, protectValue, readProtectedValue, type ProtectedValueRead } from "../shared/protected-storage.js";

// A minimal Wayland session may have no Secret Service at all. A locked, failed or dismissed
// keyring is different: don't create a less protected identity alongside it.
const noSecretService = async () => {
  const address = sessionBusAddress();
  if (!address) return true;
  let bus: Bus;
  try {
    bus = await Bus.connect(address);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ECONNREFUSED";
  }
  try {
    const dbus = "org.freedesktop.DBus";
    for (const method of ["ListNames", "ListActivatableNames"]) {
      const [names] = await bus.call(dbus, "/org/freedesktop/DBus", dbus, method);
      if (!Array.isArray(names) || names.includes("org.freedesktop.secrets")) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    bus.close();
  }
};

// Only the device signing keys, never saved values, account tokens or provider credentials.
// Like the Linux launcher's file keystore, access relies on the user's filesystem permissions.
// Keep the wrapping key outside the portable records; never replace it to open an existing record.
const deviceKey = async (userData: string, create: boolean) => {
  const dir = path.join(userData, "device-keystore");
  const file = path.join(dir, "wrapping-key");
  if (create) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const folder = await fs.lstat(dir);
  if (!folder.isDirectory() || folder.uid !== process.getuid!() || (folder.mode & 0o077)) throw new Error("Unsafe device keystore directory");
  if (create) await createPrivateFileExclusive(file, randomBytes(32).toString("base64"));
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o077) || stat.size !== 44) throw new Error("Unsafe device keystore file");
    const key = Buffer.from(await handle.readFile("utf8"), "base64");
    if (key.length !== 32) throw new Error("Invalid device keystore file");
    return key;
  } finally {
    await handle.close();
  }
};

const localPrefix = (scope: string) => `stella-protected:${scope}:linux-local-v1:`;

export const protectDeviceValue = async (scope: string, value: string) => {
  try {
    return protectValue(scope, value);
  } catch (error) {
    const dir = linuxDeviceKeyDirectory(true);
    if (!dir || !(await noSecretService())) throw error;
    const prefix = localPrefix(scope);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", await deviceKey(dir, true), nonce);
    cipher.setAAD(Buffer.from(prefix));
    return prefix + Buffer.concat([nonce, cipher.update(value, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64url");
  }
};

export const readDeviceValue = async (scope: string, value: string): Promise<ProtectedValueRead> => {
  const prefix = localPrefix(scope);
  if (typeof value !== "string" || !value.startsWith(prefix)) return readProtectedValue(scope, value);
  const dir = linuxDeviceKeyDirectory(false);
  if (!dir) return { ok: false, reason: "unavailable" };
  try {
    const body = Buffer.from(value.slice(prefix.length), "base64url");
    const decipher = createDecipheriv("aes-256-gcm", await deviceKey(dir, false), body.subarray(0, 12));
    decipher.setAAD(Buffer.from(prefix));
    decipher.setAuthTag(body.subarray(-16));
    return { ok: true, value: Buffer.concat([decipher.update(body.subarray(12, -16)), decipher.final()]).toString("utf8") };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
};
