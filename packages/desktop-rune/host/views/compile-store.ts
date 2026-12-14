import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ViewCompileStore } from "@stella/views/compile";
import { VIEW_COMPILER_ID } from "@stella/views/runtime";

// The portable Rune VM normally caches the full source alongside the compiled code.
export const PRIVATE_SHOT_FILE = "draft-shot:preview";

const CAP = 32 * 1024 * 1024;
const ENTRY_MAX = 4 * 1024 * 1024;
const PREFIX = "compile-";
const TOUCH_EVERY = 8;

const digest = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const hex = (n: number | bigint) => BigInt.asUintN(64, BigInt(n)).toString(16).padStart(16, "0");

export function createViewCompileStore(base: string): ViewCompileStore & { ready: Promise<void> } {
  const id = VIEW_COMPILER_ID || null;
  let dir: string | null = id ? join(base, `${PREFIX}${id}`) : null;
  let total: number | null = null;
  let writes = 0;
  let reads = 0;
  const fileOf = (fileName: string, source: string, variant: string) =>
    `${hex(Bun.hash(`${variant}\0${fileName}\0${source}`))}${hex(Bun.hash.crc32(source) * 2 ** 21 + source.length)}.json`;

  const ready = (async () => {
    if (!id) return;
    const name = `${PREFIX}${id}`;
    dir = join(base, name);
    for (const entry of await readdir(base).catch(() => [] as string[])) {
      if (entry.startsWith(PREFIX) && entry !== name) void rm(join(base, entry), { recursive: true, force: true }).catch(() => {});
    }
  })().catch(() => {});

  const evict = async (folder: string) => {
    const files = await Promise.all(
      (await readdir(folder).catch(() => [] as string[])).map(async (name) => {
        const s = await stat(join(folder, name)).catch(() => null);
        return s?.isFile() ? { path: join(folder, name), size: s.size, at: s.mtimeMs } : null;
      }),
    );
    const all = files.filter((f): f is { path: string; size: number; at: number } => f !== null).sort((a, b) => a.at - b.at);
    let sum = all.reduce((n, f) => n + f.size, 0);
    for (const f of all) {
      if (sum <= (CAP / 4) * 3) break;
      if (await unlink(f.path).then(() => true, () => false)) sum -= f.size;
    }
    total = sum;
  };

  return {
    ready,
    read(fileName, source, variant) {
      if (!dir || fileName === PRIVATE_SHOT_FILE) return null;
      try {
        const path = join(dir, fileOf(fileName, source, variant));
        const fd = openSync(path, "r");
        let text: string;
        try {
          const s = fstatSync(fd);
          if (!s.isFile() || s.size > ENTRY_MAX) return null;
          const buf = Buffer.allocUnsafe(s.size);
          if (readSync(fd, buf, 0, s.size, 0) !== s.size) return null;
          const file = buf.toString("utf8");
          const nl = file.indexOf("\n");
          if (nl !== 64) return null;
          text = file.slice(65);
          if (digest(text) !== file.slice(0, 64)) return null;
        } finally {
          closeSync(fd);
        }
        if ((++reads % TOUCH_EVERY) === 0) {
          const now = new Date();
          void utimes(path, now, now).catch(() => {});
        }
        return text;
      } catch {
        return null;
      }
    },
    write(fileName, source, variant, record) {
      const folder = dir;
      if (!folder || fileName === PRIVATE_SHOT_FILE) return;
      let path: string;
      try {
        path = join(folder, fileOf(fileName, source, variant));
      } catch {
        return;
      }
      const tmp = `${path}.${process.pid}.${++writes}.tmp`;
      void (async () => {
        await mkdir(folder, { recursive: true });
        await writeFile(tmp, `${digest(record)}\n${record}`);
        await rename(tmp, path);
        if (total === null) {
          const names = await readdir(folder).catch(() => [] as string[]);
          const sizes = await Promise.all(names.map((name) => stat(join(folder, name)).then((s) => (s.isFile() ? s.size : 0), () => 0)));
          total = sizes.reduce((a, b) => a + b, 0);
        } else {
          total += Buffer.byteLength(record);
        }
        if (total > CAP) await evict(folder);
      })().catch(() => {
        void unlink(tmp).catch(() => {});
      });
    },
  };
}
