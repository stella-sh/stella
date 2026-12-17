import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { isPrebuiltReleaseDir } from "../../../node-shared/shared/prebuilt-release";
import { bundledGitRuntimeEnv } from "../../../node-shared/app-source/git-env";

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
type VerifiedSidecar = { file: string; key: string; gitHead: string; indexStamp?: string };

const isHexSha = (s: string) => (s.length === 40 || s.length === 64) && /^[0-9a-f]+$/i.test(s);

const resolveGitDirSync = (): string | null => {
  try {
    const gitDir = path.join(REPO_ROOT, ".git");
    if (statSync(gitDir).isDirectory()) return gitDir;
    const line = readFileSync(gitDir, "utf8").trim();
    if (!line.startsWith("gitdir:")) return null;
    const target = line.slice(7).trim();
    return path.isAbsolute(target) ? target : path.resolve(REPO_ROOT, target);
  } catch {
    return null;
  }
};

const readGitIndexStampSync = (gitDir: string): string | null => {
  try {
    const s = statSync(path.join(gitDir, "index"));
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return null;
  }
};

const readCurrentGitHeadSync = (): string | null => {
  try {
    const gitDir = resolveGitDirSync();
    if (!gitDir) return null;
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

// Build output and packages, which lie in a source folder without being source.
const UNSTAMPED_ENTRIES = new Set(["node_modules", ".git", ".cache", "out", "dist", "dist-electron"]);

/**
 * A folder's stamp is the names in it, since a name added or gone can change what an import finds. In a checkout only
 * the names git tracks count: a file something left there (an old build's note, a tool's settings) is not part of the
 * version, and counted it made every build look stale, so updates that could go in live restarted Stella instead.
 * Without git (a release slot, the scratch tree an update is built in), every name counts, as there is nothing but
 * the version there.
 */
let tracked: { index: string; children: Map<string, Set<string>> } | null = null;

const trackedChildren = (dir: string): Set<string> | null => {
  const relative = path.relative(REPO_ROOT, dir);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  const gitDir = resolveGitDirSync();
  const index = gitDir ? readGitIndexStampSync(gitDir) : null;
  if (!index) return null;
  if (tracked?.index !== index) {
    tracked = null;
    try {
      const env: Record<string, string | undefined> = { ...process.env, ...bundledGitRuntimeEnv() };
      for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[key];
      const listed = Bun.spawnSync([process.env.STELLA_GIT_BIN?.trim() || "git", "ls-files", "-z"], { cwd: REPO_ROOT, env, stdout: "pipe", stderr: "ignore", windowsHide: true });
      if (listed.exitCode !== 0) return null;
      const children = new Map<string, Set<string>>();
      for (const file of listed.stdout.toString().split("\0")) {
        const parts = file.split("/");
        for (let i = 0, parent = ""; i < parts.length && parts[i]; parent = parent ? `${parent}/${parts[i]}` : parts[i]!, i++) {
          const set = children.get(parent) ?? new Set<string>();
          set.add(parts[i]!);
          children.set(parent, set);
        }
      }
      tracked = { index, children };
    } catch {
      return null;
    }
  }
  return tracked.children.get(relative.split(path.sep).join("/")) ?? new Set();
};

/** The names in `dir` its stamp counts, sorted. */
const stampedNames = (dir: string, names: string[]): string[] => {
  const known = trackedChildren(dir);
  return names.filter((name) => !UNSTAMPED_ENTRIES.has(name) && (known === null || known.has(name))).sort();
};

const hashNames = (names: string[]): string => {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(names.join("\0"));
  return `d:${hasher.digest("hex").slice(0, 32)}`;
};

export const stampOfSync = (file: string): string | null => {
  try {
    const s = statSync(file);
    if (!s.isDirectory()) return `${s.mtimeMs}:${s.size}`;
    const names = stampedNames(file, readdirSync(file));
    return `dm:${s.mtimeMs}:${hashNames(names)}`;
  } catch {
    return null;
  }
};

export const stampOf = async (file: string): Promise<string | null> => {
  try {
    const s = await stat(file);
    if (!s.isDirectory()) return `${s.mtimeMs}:${s.size}`;
    const names = stampedNames(file, await readdir(file));
    return `dm:${s.mtimeMs}:${hashNames(names)}`;
  } catch {
    return null;
  }
};

const stampMatches = async (file: string, expected: string): Promise<boolean> => {
  try {
    const s = await stat(file);
    if (!s.isDirectory()) return `${s.mtimeMs}:${s.size}` === expected;
    // Directory mtime updates on every entry create/unlink/rename; skip readdir + SHA-256 when unchanged.
    if (expected.startsWith(`dm:${s.mtimeMs}:`)) return true;
    const names = stampedNames(file, await readdir(file));
    const h = hashNames(names);
    return expected === h || expected.endsWith(`:${h}`);
  } catch {
    return false;
  }
};

export const stampedNamesSync = (dir: string): string[] | null => {
  try {
    return stampedNames(dir, readdirSync(dir));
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
export const pathOf = (key: string) => (path.isAbsolute(key) ? key : path.join(REPO_ROOT, key));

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

/**
 * The build `dir` records as current, when every input it was built from is still as it was. `root` is the tree those
 * inputs are in: this host's by default, another release slot's when its build is taken in place.
 */
export async function currentBuild(dir: string, root = REPO_ROOT): Promise<BuildManifest | null> {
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
  // The launcher's verified HEAD speaks for this checkout's builds only.
  const verifiedHead = root === REPO_ROOT ? readBootVerifiedHead() : null;
  const sidecarPath = path.join(dir, VERIFIED_SIDECAR);
  const gitDir = verifiedHead ? resolveGitDirSync() : null;
  const currentHead = gitDir ? readCurrentGitHeadSync() : null;
  const indexStamp = gitDir ? readGitIndexStampSync(gitDir) : null;
  if (verifiedHead && currentHead === verifiedHead) {
    try {
      const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8")) as Partial<VerifiedSidecar>;
      if (
        sidecar.gitHead === verifiedHead &&
        sidecar.file === manifest.file &&
        sidecar.key === manifest.key &&
        (!sidecar.indexStamp || !indexStamp || sidecar.indexStamp === indexStamp)
      ) {
        return { ...manifest, file: path.join(dir, manifest.file) };
      }
    } catch {}
  }
  const keys = Object.keys(manifest.stamps);
  if (keys.length === 0) return null;
  const BATCH = 128;
  for (let offset = 0; offset < keys.length; offset += BATCH) {
    const end = Math.min(keys.length, offset + BATCH);
    const checks: Array<Promise<boolean>> = new Array(end - offset);
    for (let i = offset; i < end; i++) {
      const key = keys[i]!;
      const expected = manifest.stamps[key];
      if (typeof expected !== "string" || expected.length === 0) return null;
      checks[i - offset] = stampMatches(path.isAbsolute(key) ? key : path.join(root, key), expected);
    }
    const results = await Promise.all(checks);
    for (let i = 0; i < results.length; i++) {
      if (!results[i]) return null;
    }
  }
  if (verifiedHead && currentHead === verifiedHead) {
    const sidecar: VerifiedSidecar = {
      file: manifest.file,
      key: manifest.key,
      gitHead: verifiedHead,
      ...(indexStamp ? { indexStamp } : {}),
    };
    const temp = `${sidecarPath}.${process.pid}.tmp`;
    void writeFile(temp, JSON.stringify(sidecar)).then(() => rename(temp, sidecarPath)).catch(() => {});
  }
  return { ...manifest, file: path.join(dir, manifest.file) };
}

export async function buildFolder(dir: string): Promise<{ name: string; path: string }> {
  const name = `b${Date.now().toString(36)}${process.pid.toString(36)}`;
  const out = path.join(dir, name);
  await mkdir(out, { recursive: true });
  return { name, path: out };
}

const HELD = ".held-";

export function holdBuild(file: string, root = REPO_ROOT) {
  // A release slot's builds are never pruned (the slot goes as a whole), and nothing is written into it.
  if (isPrebuiltReleaseDir(root)) return;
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
