export type MediaDisk = { key: (name: string) => string; has: (path: string) => Promise<boolean>; write: (path: string, bytes: Uint8Array) => Promise<void> };

const disks = new Map<string, Promise<MediaDisk | null>>();

/**
 * A folder of Messages pictures on this computer, under the data dir's cache, where there is a disk: Node's modules load
 * lazily so a host without them (the phone) gets null and draws from the network instead.
 */
export function openMediaDisk(folder: string): Promise<MediaDisk | null> {
  let disk = disks.get(folder);
  if (!disk) {
    disk = (async () => {
      try {
        const [{ createHash }, fsp, { homedir }, { join }] = await Promise.all([import("node:crypto"), import("node:fs/promises"), import("node:os"), import("node:path")]);
        const root = join(process.env.STELLA_DATA_DIR?.trim() || join(homedir(), ".stella"), "cache", folder);
        return {
          key: (name: string) => join(root, `${createHash("sha256").update(name).digest("hex").slice(0, 32)}.img`),
          has: (path: string) => fsp.stat(path).then(() => true, () => false),
          write: async (path: string, bytes: Uint8Array) => {
            await fsp.mkdir(root, { recursive: true });
            const part = `${path}.${process.pid}.part`;
            await fsp.writeFile(part, bytes);
            await fsp.rename(part, path);
          },
        };
      } catch {
        return null;
      }
    })();
    disks.set(folder, disk);
  }
  return disk;
}