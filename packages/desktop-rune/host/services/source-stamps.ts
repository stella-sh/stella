// Prebuilt code the host may run instead of its sources (the UI boot bundle, the host bundle),
// each recorded with the size and mtime of every file it was built from and of the folders
// holding them, since a new file can change what an import resolves to. A build is used only
// while every stamp still matches.
//
// Stamps are keyed relative to the app folder, so a build made elsewhere (the app bundle a first
// install opens from, scripts/build-app-bundle.mjs) holds wherever it is unpacked. Installed
// packages count as the lockfile they were installed from rather than file by file: the app
// bundle carries no node_modules, and its builds stay current once the launcher installs them
// behind it. A folder's stamp is the names in it, not its mtime and size: those differ between
// file systems and change with what is installed or built beside the sources, which is also why
// the names leave out node_modules, .git, .cache and build output folders (out, dist,
// and dist-electron, dist's old name: the launcher's install builds some, such as packages/stella-browser/out). For the same reason the app folder itself is not stamped.

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");

const VERIFIED_HEAD_SYM = Symbol.for("stella.launcher.verifiedHead");

function readBootVerifiedHead(): string {
  const g = globalThis as Record<symbol, unknown>;
  if (typeof g[VERIFIED_HEAD_SYM] === "string") return g[VERIFIED_HEAD_SYM] as string;
  const raw = process.env.STELLA_LAUNCHER_VERIFIED_HEAD?.trim() || "";
  if (raw) {
    delete process.env.STELLA_LAUNCHER_VERIFIED_HEAD;
    g[VERIFIED_HEAD_SYM] = raw;
  } else {
    g[VERIFIED_HEAD_SYM] = "";
  }
  return g[VERIFIED_HEAD_SYM] as string;
}

export function invalidateBootVerifiedHead(): void {
  (globalThis as Record<symbol, unknown>)[VERIFIED_HEAD_SYM] = "";
  if (process.env.STELLA_LAUNCHER_VERIFIED_HEAD) delete process.env.STELLA_LAUNCHER_VERIFIED_HEAD;
}

const VERIFIED_SIDECAR = "verified-head.json";
type VerifiedSidecar = { file: string; key: string; gitHead: string };

const isHexSha = (s: string) => (s.length === 40 || s.length === 64) && /^[0-9a-f]+$/i.test(s);

const readCurrentGitHeadSync = (): string | null => {
  try {
    let gitDir = path.join(REPO_ROOT, ".git");
    if (!statSync(gitDir).isDirectory()) {
      const line = readFileSync(gitDir, "utf8").trim();
      if (!line.startsWith("gitdir:")) return null;
      const target = line.slice(7).trim();
      gitDir = path.isAbsolute(target) ? target : path.resolve(REPO_ROOT, target);
    }
    const head = readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    if (isHexSha(head)) return head;
    if (!head.startsWith("ref:")) return null;
    const ref = head.slice(4).trim();
    try {
      const loose = readFileSync(path.join(gitDir, ...ref.split("/")), "utf8").trim();
      if (isHexSha(loose)) return loose;
    } catch {}
    const packed = readFileSync(path.join(gitDir, "packed-refs"), "utf8");
    for (const raw of packed.split(/\r?\n/)) {
      if (!raw || raw.startsWith("#") || raw.startsWith("^")) continue;
      const sp = raw.indexOf(" ");
      if (sp > 0 && raw.slice(sp + 1).trim() === ref) {
        const sha = raw.slice(0, sp);
        if (isHexSha(sha)) return sha;
      }
    }
    return null;
  } catch {
    return null;
  }
};


export type BuildManifest = { key: string; file: string; stamps: Record<string, string> };

const UNSTAMPED_ENTRIES = new Set(["node_modules", ".git", ".cache", "out", "dist", "dist-electron"]);

const hashNames = (names: string[]): string => {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(names.join("\0"));
  return `d:${hasher.digest("hex").slice(0, 32)}`;
};

export const stampOfSync = (file: string): string | null => {
  try {
    const s = statSync(file);
    if (!s.isDirectory()) return `${s.mtimeMs}:${s.size}`;
    const names = readdirSync(file).filter((name) => !UNSTAMPED_ENTRIES.has(name)).sort();
    return hashNames(names);
  } catch {
    return null;
  }
};

export const stampOf = async (file: string): Promise<string | null> => {
  try {
    const s = await stat(file);
    if (!s.isDirectory()) return `${s.mtimeMs}:${s.size}`;
    const names = (await readdir(file)).filter((name) => !UNSTAMPED_ENTRIES.has(name)).sort();
    return hashNames(names);
  } catch {
    return null;
  }
};

/** The names a folder's stamp is taken from; null when it can't be read. */
export const stampedNamesSync = (dir: string): string[] | null => {
  try {
    return readdirSync(dir).filter((name) => !UNSTAMPED_ENTRIES.has(name)).sort();
  } catch {
    return null;
  }
};

const LOCKFILE = path.join(REPO_ROOT, "bun.lock");
const inPackages = (file: string) => file.includes(`${path.sep}node_modules${path.sep}`) || file.endsWith(`${path.sep}node_modules`);
const keyOf = (file: string) => {
  const relative = path.relative(REPO_ROOT, file);
  return relative.startsWith("..") || path.isAbsolute(relative) ? file : relative.split(path.sep).join("/");
};
/** The file or folder a stamp's key names, in this app folder. */
export const pathOf = (key: string) => (path.isAbsolute(key) ? key : path.join(REPO_ROOT, key));

/** Stamps of the files, every folder holding one (below the repo) and `extra`; null when one is missing. */
export async function stampAll(files: string[], extra: string[] = []): Promise<Record<string, string> | null> {
  const paths = new Set<string>();
  for (const file of [...files, ...extra]) paths.add(inPackages(file) ? LOCKFILE : file);
  for (const file of files) {
    if (inPackages(file)) continue;
    for (let dir = path.dirname(file); dir.startsWith(`${REPO_ROOT}${path.sep}`) && !paths.has(dir); dir = path.dirname(dir)) paths.add(dir);
  }
  const list = [...paths];
  const stamps = await Promise.all(list.map(stampOf));
  const out: Record<string, string> = {};
  for (let i = 0; i < list.length; i++) {
    if (stamps[i] === null) return null;
    out[keyOf(list[i]!)] = stamps[i]!;
  }
  return out;
}

/** The recorded build in `dir` when every stamp matches, else null. */
export async function currentBuild(dir: string): Promise<BuildManifest | null> {
  let manifest: BuildManifest;
  try {
    manifest = JSON.parse(readFileSync(path.join(dir, "current.json"), "utf8")) as BuildManifest;
  } catch {
    return null;
  }
  if (
    !manifest ||
    typeof manifest !== "object" ||
    typeof manifest.key !== "string" ||
    typeof manifest.file !== "string" ||
    manifest.file.length === 0 ||
    !manifest.stamps ||
    typeof manifest.stamps !== "object" ||
    Array.isArray(manifest.stamps)
  ) {
    return null;
  }
  const verifiedHead = readBootVerifiedHead();
  const sidecarPath = path.join(dir, VERIFIED_SIDECAR);
  if (verifiedHead && readCurrentGitHeadSync() === verifiedHead) {
    try {
      const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8")) as Partial<VerifiedSidecar>;
      if (sidecar.gitHead === verifiedHead && sidecar.file === manifest.file && sidecar.key === manifest.key) {
        return { ...manifest, file: path.join(dir, manifest.file) };
      }
    } catch {}
  }
  const keys = Object.keys(manifest.stamps);
  if (keys.length === 0) return null;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const expected = manifest.stamps[key];
    if (typeof expected !== "string" || expected.length === 0) return null;
    if (stampOfSync(pathOf(key)) !== expected) return null;
  }
  if (verifiedHead && readCurrentGitHeadSync() === verifiedHead) {
    // Record verified sidecar (bound to manifest.file + manifest.key + gitHead) without mutating current.json.
    const sidecar: VerifiedSidecar = { file: manifest.file, key: manifest.key, gitHead: verifiedHead };
    const temp = `${sidecarPath}.${process.pid}.tmp`;
    void writeFile(temp, JSON.stringify(sidecar)).then(() => rename(temp, sidecarPath)).catch(() => {});
  }
  return { ...manifest, file: path.join(dir, manifest.file) };
}

/** A fresh folder under `dir` for one build's output. */
export async function buildFolder(dir: string): Promise<{ name: string; path: string }> {
  const name = `b${Date.now().toString(36)}${process.pid.toString(36)}`;
  const out = path.join(dir, name);
  await mkdir(out, { recursive: true });
  return { name, path: out };
}

const HELD = ".held-";

/** Keeps the build folder holding `file` while this process lives: it reads more of it later (lazy UI files). */
export function holdBuild(file: string) {
  try { writeFileSync(path.join(path.dirname(file), `${HELD}${process.pid}`), ""); } catch {}
}

const heldByLiveProcess = async (folder: string) => {
  for (const entry of await readdir(folder).catch(() => [] as string[])) {
    if (!entry.startsWith(HELD)) continue;
    try {
      process.kill(Number(entry.slice(HELD.length)), 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    }
  }
  return false;
};

/** Records `folder`'s `file` as the current build and removes older ones (an open one stays until it can go; a held one until its process ends). */
export async function recordBuild(dir: string, folder: string, file: string, key: string, stamps: Record<string, string>) {
  const current = path.join(dir, "current.json");
  const temp = `${current}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify({ key, file: `${folder}/${file}`, stamps } satisfies BuildManifest));
  await rename(temp, current);
  for (const entry of await readdir(dir).catch(() => [] as string[])) {
    if (entry === folder || entry === "current.json" || entry === VERIFIED_SIDECAR || entry.endsWith(".tmp")) continue;
    if (await heldByLiveProcess(path.join(dir, entry))) continue;
    await rm(path.join(dir, entry), { recursive: true, force: true }).catch(() => {});
  }
}

export const discardFolder = (folder: string) => rm(folder, { recursive: true, force: true }).catch(() => {});
