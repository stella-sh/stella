import { isTaskSaveKey, isWorldUnsyncedPath } from "@stella/contracts/cloud-tool-home";
import type { OwnerContext } from "./owner-store/registry.js";
import { releasingStub } from "./rpc-release.js";
import { isWorldDrivePath, normalizeWorldPath } from "./world/path.js";
import { storedViewPath } from "./world/view.js";
import { WORLD_ROOT, worldName } from "./workspace.js";

// Resolve only through the persisted workspace manifest. In particular, never
// forward a path to a sandbox, follow a symlink, or accept a stored .saves path.
export const cloudFilePath = (deviceId: string, sourcePath: string): string | null => {
  const key = deviceId.slice("cloud:".length);
  if (!deviceId.startsWith("cloud:") || !key || !isTaskSaveKey(key) || !sourcePath.startsWith(`${WORLD_ROOT}/`)) return null;
  const path = sourcePath.slice(WORLD_ROOT.length + 1);
  if (isWorldDrivePath(path) || isWorldUnsyncedPath(path) || /[\x00-\x1f\x7f]/u.test(path)) return null;
  const parts = path.split("/");
  if (parts.some((part, index) => part.startsWith(".") && !(index === 0 && part === ".stella" && parts[1] === "outputs"))) return null;
  if (/^(?:id_(?:rsa|ed25519|dsa|ecdsa)|credentials(?:\.json)?|secrets?(?:\..*)?|.*\.(?:pem|key|p12|pfx|kdbx))$/i.test(parts.at(-1)!)) return null;
  try {
    const stored = storedViewPath({ key }, normalizeWorldPath(path));
    return stored && normalizeWorldPath(stored);
  } catch {
    return null;
  }
};

// Called only with a registered, owner-local row. The hash also pins the
// manifest entry across range requests, even after the same task runs again.
export async function readCloudFileRange(
  ctx: OwnerContext, deviceId: string, sourcePath: string, offset: number, length: number, sizeBytes: number, sha256: string,
): Promise<Uint8Array | null> {
  const path = cloudFilePath(deviceId, sourcePath);
  if (!path || ctx.crew || !/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(length) || length < 0 || length > 2 * 1024 * 1024 || offset + length > sizeBytes) return null;
  try {
    const store = releasingStub(ctx.env.WORLDS.getByName(await worldName(ctx.ownerId)));
    const bytes = await store.readFile(path, { offset, length, sha256 });
    return bytes?.length === length ? bytes : null;
  } catch {
    return null;
  }
}
