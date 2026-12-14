import "./services/stdio";
import "./services/bun-guard";
import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// STELLA_RETAINED_BOOT_V1 STELLA_RETAINED_PAINT_V1
const stagedBundle = process.env.STELLA_RUNE_RETAINED_HOST === "1"
  ? await import("./services/retained-boot").then(({ stageRetainedBoot }) => stageRetainedBoot())
  : null;
await import("./services/system-network");

const SYSTEM_FONT_SYMBOL = Symbol.for("stella.rune.systemFontFamily");

function statEntry(target: string): string {
  try {
    const s = statSync(target);
    return `${Math.trunc(s.mtimeMs)}:${s.size}`;
  } catch {
    return "-";
  }
}



function linuxFontConfigStamp(): string {
  const home = os.homedir();
  const xdgConfig = process.env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config");
  const xdgCache = process.env.XDG_CACHE_HOME?.trim() || path.join(home, ".cache");
  const fontconfigFile = process.env.FONTCONFIG_FILE?.trim() || "";
  const fontconfigPath = process.env.FONTCONFIG_PATH?.trim() || "";
  const envPart = [
    process.env.LANG ?? "",
    process.env.LC_ALL ?? "",
    process.env.LC_CTYPE ?? "",
    fontconfigFile,
    fontconfigPath,
    process.env.FONTCONFIG_SYSROOT ?? "",
  ].join("|");
  const files = [
    "/etc/fonts/fonts.conf",
    path.join(xdgConfig, "fontconfig", "fonts.conf"),
    path.join(home, ".fonts.conf"),
    ...(fontconfigFile ? [fontconfigFile] : []),
  ];
  const extraDirs = fontconfigPath ? fontconfigPath.split(":").filter(Boolean) : [];
  const dirs = [
    "/etc/fonts/conf.d",
    path.join(xdgConfig, "fontconfig", "conf.d"),
    path.join(home, ".fonts.conf.d"),
    "/var/cache/fontconfig",
    path.join(xdgCache, "fontconfig"),
    ...extraDirs,
  ];
  const filePart = files.map(statEntry).join(",");
  const dirPart = dirs.map(statEntry).join("|");
  return `${envPart}#${filePart}#${dirPart}`;
}

function writePrivateAtomicFile(targetFile: string, content: string): void {
  mkdirSync(path.dirname(targetFile), { recursive: true, mode: 0o700 });
  const tmp = `${targetFile}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
    writeFileSync(fd, content, "utf8");
    closeSync(fd);
    fd = null;
    renameSync(tmp, targetFile);
  } catch {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
    try { unlinkSync(tmp); } catch {}
  }
}

function prefetchLinuxSystemFont(): void {
  if (process.platform !== "linux") return;
  const xdgCache = process.env.XDG_CACHE_HOME?.trim() || path.join(os.homedir(), ".cache");
  const cacheFile = path.join(xdgCache, "stella", "system-font-v1.json");
  const stamp = linuxFontConfigStamp();
  try {
    const cached = JSON.parse(readFileSync(cacheFile, "utf8")) as { stamp?: unknown; family?: unknown };
    if (
      cached &&
      cached.stamp === stamp &&
      typeof cached.family === "string" &&
      cached.family.trim() &&
      cached.family.trim() !== "sans"
    ) {
      (globalThis as Record<symbol, unknown>)[SYSTEM_FONT_SYMBOL] = cached.family;
      return;
    }
  } catch {}
  void import("../ui/theme/system-font")
    .then((font) => font.prefetchSystemFontFamily())
    .then(() => {
      const resolved = (globalThis as Record<symbol, unknown>)[SYSTEM_FONT_SYMBOL];
      if (typeof resolved !== "string" || !resolved.trim() || resolved.trim() === "sans") return;
      writePrivateAtomicFile(cacheFile, JSON.stringify({ stamp, family: resolved }));
    })
    .catch(() => {});
}

const traceBoot = process.env.STELLA_RUNE_BOOT_TRACE === "1";
const [
  { defineAppRoot },
  bootTrace,
  { currentHostBundle },
  { holdBuild },
  { pinReactBuild },
] = await Promise.all([
  import("../../../scripts/lib/module-paths.mjs"),
  traceBoot ? import("./services/boot-trace") : Promise.resolve({ bootMark: (_label: string) => {} }),
  import("./services/host-bundle"),
  import("./services/source-stamps"),
  import("./services/ui-mode"),
]);
const { bootMark } = bootTrace;

bootMark("host-start");
const bundlePromise = stagedBundle ?? currentHostBundle();
prefetchLinuxSystemFont();
if (!stagedBundle) pinReactBuild();
defineAppRoot(path.resolve(import.meta.dir, "../../.."));
type Host = typeof import("./app");
const fromBundle = (file: string): Host | null => {
  try {
    (globalThis as Record<string, unknown>).__stellaHostBundleDir = path.dirname(file);
    holdBuild(file);
    const host = require(file) as Host;
    try {
      const transparent = JSON.parse(readFileSync(`${file}.transparent.json`, "utf8")) as Record<string, Array<[number, number]>>;
      (globalThis as Record<string, unknown>).__stellaHostBundle = { file, transparent };
    } catch {}
    return host;
  } catch (error) {
    if (stagedBundle) throw error;
    console.error("[host] host bundle failed to load, running the sources:", error);
    return null;
  }
};

const bundle = await bundlePromise;
if ((globalThis as Record<string, unknown>).__stellaSharedExe) {
  const shared = await import("./services/shared-exe");
  if (!shared.sharedExe()?.fresh) await shared.leaveSharedExe("the sources changed since the executable was built");
  else if (!bundle) await shared.leaveSharedExe("the host bundle is not current");
  shared.holdSharedExe();
}
const bundled = bundle ? fromBundle(bundle) : null;
if (stagedBundle) {
  delete process.env.STELLA_RUNE_ID_BASE;
  if (!bundled) throw new Error("[host] retained host bundle did not load");
}
const runtimeBootFile = bundled && bundle ? path.join(path.dirname(bundle), "host-runtime.js") : null;
const host = bundled ?? (await import("./app"));
bootMark(bundled ? "host-bundle-loaded" : "host-source-loaded");
const options = { bundled: !!bundled, runtimeBootFile, requireBootFiles: !!stagedBundle };
await host.runHost(options);
