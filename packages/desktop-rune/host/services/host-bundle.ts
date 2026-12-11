import { existsSync } from "node:fs";
import { setPriority } from "node:os";
import path from "node:path";
import type { Subprocess } from "bun";
import { requestSharedExeBuild } from "./shared-exe";
import { currentBuild } from "./source-stamps";
import { hostRunsInEngine } from "../../../node-shared/shared/engine-native";
import { bunExecutable } from "../../../node-shared/shared/bun-executable";
import { isPrebuiltReleaseDir } from "../../../node-shared/shared/prebuilt-release";

export const HOST_CACHE_DIR = path.resolve(import.meta.dir, "../../.cache/host");
const BUILDER = path.join(import.meta.dir, "host-bundle-build.ts");

export const hostBundleKey = () => JSON.stringify({ v: 3, bun: `${Bun.version}+${Bun.revision}`, platform: process.platform, arch: process.arch });

export async function currentHostBundle(): Promise<string | null> {
  if (process.env.STELLA_RUNE_HOST_BUNDLE === "0" || hostRunsInEngine()) return null;
  const build = await currentBuild(HOST_CACHE_DIR).catch(() => null);
  if (!build || build.key !== hostBundleKey()) return null;
  const dir = path.dirname(build.file);
  return existsSync(build.file) &&
    existsSync(`${build.file}.jsc`) &&
    existsSync(path.join(dir, "host-runtime.js")) &&
    existsSync(path.join(dir, "host-runtime.js.jsc")) &&
    existsSync(path.join(dir, "lazy-sucrase.js")) &&
    existsSync(path.join(dir, "lazy-zod.js"))
    ? build.file
    : null;
}

let builder: Subprocess | null = null;

export async function buildHostBundle(): Promise<void> {
  if (builder || process.env.STELLA_RUNE_HOST_BUNDLE === "0" || hostRunsInEngine() || (await currentHostBundle())) return;
  // A release slot is immutable: it ships its host bundle, and nothing is built into it.
  if (isPrebuiltReleaseDir(path.resolve(import.meta.dir, "../../../.."))) return;
  const child = Bun.spawn([bunExecutable(), BUILDER], { cwd: path.dirname(BUILDER), env: process.env, stdio: ["ignore", "ignore", "inherit"] });
  builder = child;
  try { setPriority(child.pid, 10); } catch {}
  const stop = () => child.kill();
  process.once("exit", stop);
  const code = await child.exited;
  process.off("exit", stop);
  builder = null;
  if (code === 0) requestSharedExeBuild("host bundle");
}
