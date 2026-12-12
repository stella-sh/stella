import { messagesOwner, messagesSignedOut, subscribeMessagesOwner } from "./messages-owner";

export type MediaDisk = { key: (name: string) => string; has: (path: string) => Promise<boolean>; write: (path: string, bytes: Uint8Array) => Promise<void> };
type Folder = "messages-attachments" | "messages-emotes";

// Only Rune desktop has a Node disk. Native phones keep using their own network layer.
async function openCache() {
  const [{ createHash }, fs, { homedir }, { join }] = await Promise.all([import("node:crypto"), import("node:fs/promises"), import("node:os"), import("node:path")]);
  const base = join(process.env.STELLA_DATA_DIR?.trim() || join(homedir(), ".stella"), "cache");
  const hash = (name: string) => createHash("sha256").update(name).digest("hex").slice(0, 32);
  return { fs, join, hash, base };
}

let disk: ReturnType<typeof openCache> | undefined;
let owner: string | null | undefined;
let generation = 0;
let tail = Promise.resolve();

// Writes and retirement share one queue. An old download can neither recreate a retired
// directory nor remove a new session's file, even if the same person signs right back in.
function changeOwner() {
  const next = messagesOwner();
  if ((!next && !messagesSignedOut()) || next === owner) return;
  owner = next;
  generation += 1;
  tail = tail.then(async () => {
    const { fs, join, hash, base } = await (disk ??= openCache());
    const keep = next && hash(next);
    for (const folder of ["messages-attachments", "messages-emotes"]) {
      const root = join(base, folder);
      const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        // v1 files were unscoped. Touch only our private cache entries, never Downloads or recordings.
        const legacy = entry.isFile() && /^[a-f0-9]{32}\.img(?:\.\d+\.part)?$/u.test(entry.name);
        const removed = entry.isDirectory() && /^[a-f0-9]{32}$/u.test(entry.name) && entry.name !== keep;
        if (legacy || removed) await fs.rm(join(root, entry.name), { recursive: removed, force: true }).catch(() => undefined);
      }
    }
  }).catch(() => undefined);
}
subscribeMessagesOwner(changeOwner);
queueMicrotask(changeOwner);

export async function openMediaDisk(folder: Folder): Promise<MediaDisk | null> {
  changeOwner();
  const account = messagesOwner();
  if (!account) return null;
  const started = generation;
  const current = () => started === generation && account === messagesOwner();
  try {
    const { fs, join, hash, base } = await (disk ??= openCache());
    const root = join(base, folder, hash(account));
    await tail;
    if (!current()) return null;
    return {
      key: (name) => join(root, `${hash(name)}.img`),
      has: async (path) => current() && await fs.stat(path).then(() => current(), () => false),
      write: (path, bytes) => {
        const done = tail.then(async () => {
          if (!current()) throw new Error("Messages account changed.");
          await fs.mkdir(root, { recursive: true, mode: 0o700 });
          const part = `${path}.${process.pid}.part`;
          await fs.writeFile(part, bytes, { mode: 0o600 });
          await fs.rename(part, path);
        });
        tail = done.catch(() => undefined);
        return done;
      },
    };
  } catch {
    return null;
  }
}
