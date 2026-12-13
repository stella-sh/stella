import { fstatSync, readSync, realpathSync, statSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { isPrebuiltReleaseDir } from "../../../node-shared/shared/prebuilt-release";
import { appUiSpec } from "./app-ui-spec";
import { currentHostBundle } from "./host-bundle";
import { invalidateBootVerifiedHead } from "./source-stamps";
import { uiCacheKey, validUiCache } from "./ui-cache";
import { applyUiEnv } from "./ui-env";
import { pinReactBuild } from "./ui-mode";

function awaitHandoff(): string {
  const input = Number(process.env.STELLA_RUNE_BRIDGE_IN_FD || NaN);
  const output = Number(process.env.STELLA_RUNE_BRIDGE_OUT_FD || NaN);
  if (![input, output].every((fd) => Number.isInteger(fd) && fd >= 0) || input === output) {
    throw new Error("[host] missing retained bridge descriptors");
  }
  fstatSync(input);
  const staged = "STAGED\n";
  if (writeSync(output, staged) !== staged.length) throw new Error("[host] failed to signal staged host");

  // The first normal bridge event can immediately follow the newline in the same pipe write.
  const byte = Buffer.alloc(1);
  let base = "";
  while (readSync(input, byte, 0, 1, null) === 1) {
    const c = byte[0]!;
    if (c === 10 && Number(base) > 0 && Number(base) <= 0xffffffff) return base;
    if (c < 48 || c > 57 || base.length === 10) break;
    base += String.fromCharCode(c);
  }
  throw new Error("[host] retained handoff cancelled or invalid ID base");
}

async function warmBootFiles(files: string[]) {
  for (const file of files) {
    const info = statSync(file);
    if (!info.isFile() || !info.size) throw new Error(`[host] invalid boot file: ${file}`);
    let bytes = 0;
    for await (const chunk of Bun.file(file).stream()) bytes += chunk.byteLength;
    if (bytes !== info.size) throw new Error(`[host] incomplete boot file: ${file}`);
  }
}

export async function stageRetainedBoot(): Promise<string> {
  const root = process.env.STELLA_RUNNING_APP_DIR;
  const rune = realpathSync(path.resolve(import.meta.dir, "../.."));
  if (!root || !path.isAbsolute(root) || realpathSync(path.join(root, "packages/desktop-rune")) !== rune || realpathSync(process.cwd()) !== rune) {
    throw new Error("[host] retained boot is not running from the target app");
  }
  if ((globalThis as Record<string, unknown>).__stellaSharedExe || process.env.STELLA_RUNE_UI_CACHE === "0") {
    throw new Error("[host] retained boot needs Bun and prebuilt boot files");
  }
  delete process.env.STELLA_RUNE_RETAINED_HOST;
  delete process.env.STELLA_PREBUILT_RELEASE;
  if (isPrebuiltReleaseDir(root)) process.env.STELLA_PREBUILT_RELEASE = "1";
  invalidateBootVerifiedHead();
  applyUiEnv();
  const [bundle, ui] = await Promise.all([currentHostBundle(), validUiCache()]);
  if (!bundle) throw new Error("[host] no matching retained host bundle");
  if (!ui || ui.key !== uiCacheKey({ ...appUiSpec(), modules: process.env.STELLA_RUNE_UI_MODULES === "boot" })) {
    throw new Error("[host] no matching retained UI bundle");
  }
  pinReactBuild();
  const dir = path.dirname(bundle);
  const runtime = path.join(dir, "host-runtime.js");
  await warmBootFiles([
    bundle, `${bundle}.jsc`, runtime, `${runtime}.jsc`, path.join(dir, "lazy-sucrase.js"), path.join(dir, "lazy-zod.js"),
    ui.file, `${ui.file}.jsc`,
  ]);
  // host-runtime exports an inert factory. The host itself captures the engine's ID base on import.
  if (typeof createRequire(import.meta.url)(runtime) !== "function") throw new Error("[host] invalid retained runtime factory");
  process.env.STELLA_RUNE_ID_BASE = awaitHandoff();
  return bundle;
}
