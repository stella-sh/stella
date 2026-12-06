import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, utimesSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ViewCompileStore } from "@stella/views/compile";

const CAP = 32 * 1024 * 1024;
const ENTRY_MAX = 4 * 1024 * 1024;
const PREFIX = "compile-";
const LAYOUT = 2;

const digest = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const hex = (n: number | bigint) => BigInt.asUintN(64, BigInt(n)).toString(16).padStart(16, "0");

function viewsPackage(): string | null {
  const roots = [process.env.STELLA_RUNE_ROOT?.trim() ? join(process.env.STELLA_RUNE_ROOT.trim(), "..", "views") : "", resolve(import.meta.dir, "../../../views")];
  return roots.find((dir) => dir && existsSync(join(dir, "src", "compile.ts"))) ?? null;
}

function compilerId(): string | null {
  const dir = viewsPackage();
  if (!dir) return null;
  const src = join(dir, "src");
  const names = readdirSync(src).filter((name) => /\.[cm]?[jt]sx?$/u.test(name)).sort();
  let sucrase = "";
  try {
    sucrase = readFileSync(Bun.resolveSync("sucrase/package.json", dir), "utf8");
  } catch {
    return null;
  }
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`layout ${LAYOUT}\0sucrase ${sucrase}\0`);
  for (const name of names) {
    hasher.update(`${name}\0`);
    hasher.update(readFileSync(join(src, name)));
    hasher.update("\0");
  }
  return hasher.digest("hex").slice(0, 24);
}

export function createViewCompileStore(base: string): ViewCompileStore & { ready: Promise<void> } {
  let dir: string | null = null;
  let total: number | null = null;
  let writes = 0;
  const fileOf = (fileName: string, source: string, variant: string) =>
    `${hex(Bun.hash(`${variant}\0${fileName}\0${source}`))}${hex(Bun.hash.crc32(source) * 2 ** 21 + source.length)}.json`;

  let id: string | null = null;
  try {
    id = compilerId();
  } catch {}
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
      if (!dir) return null;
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
        const now = new Date();
        try {
          utimesSync(path, now, now);
        } catch {}
        return text;
      } catch {
        return null;
      }
    },
    write(fileName, source, variant, record) {
      const folder = dir;
      if (!folder) return;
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
        if (total === null) total = readdirSync(folder).reduce((n, name) => n + (Bun.file(join(folder, name)).size || 0), 0);
        else total += Buffer.byteLength(record);
        if (total > CAP) await evict(folder);
      })().catch(() => {
        void unlink(tmp).catch(() => {});
      });
    },
  };
}