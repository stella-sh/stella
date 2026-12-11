// Entry of the TS host, spawned by the compiled Rune engine, which owns the bridge fds
// (host/ELEMENTS.md); all logging goes to stderr. Runs the host bundle while it matches the
// sources (services/host-bundle.ts), else host/app.tsx from source. Only the stdio redirect and
// the Bun version guard load statically: on a wrong Bun the rest may fail to link.

import "./services/stdio";
import "./services/bun-guard";
import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const SYSTEM_FONT_SYMBOL = Symbol.for("stella.rune.systemFontFamily");

function statEntry(target: string): string {
  try {
    const s = statSync(target);
    return `${Math.trunc(s.mtimeMs)}:${s.size}`;
  } catch {
    return "-";
  }
}

function stampDirAndChildren(dir: string): string {
  const dirStat = statEntry(dir);
  if (dirStat === "-") return "-";
  try {
    const names = readdirSync(dir).sort();
    const parts = [dirStat];
    for (const name of names) {
      parts.push(`${name}=${statEntry(path.join(dir, name))}`);
    }
    return parts.join(";");
  } catch {
    return dirStat;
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
  const dirPart = dirs.map(stampDirAndChildren).join("|");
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
      // Never persist failed/fallback "sans" lookups as authoritative.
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
// Start async host-bundle stamp verification on libuv threads while pinning React CJS modules on the main thread.
const bundlePromise = currentHostBundle();
prefetchLinuxSystemFont();
pinReactBuild();
// The host and UI bundles' paths are relative to the app folder they run from
// (scripts/lib/module-paths.mjs): they may have been built in another folder.
defineAppRoot(path.resolve(import.meta.dir, "../../.."));
type Host = typeof import("./app");
const fromBundle = (file: string): Host | null => {
  try {
    (globalThis as Record<string, unknown>).__stellaHostBundleDir = path.dirname(file);
    // The bundle reads lazy-sucrase.js and lazy-zod.js beside it later: a newer build mustn't remove them meanwhile.
    holdBuild(file);
    const host = require(file) as Host;
    // Which columns of the bundle are host wrapper code, for ui-scope.ts (the bundle's sourcemap is set aside).
    try {
      const transparent = JSON.parse(readFileSync(`${file}.transparent.json`, "utf8")) as Record<string, Array<[number, number]>>;
      (globalThis as Record<string, unknown>).__stellaHostBundle = { file, transparent };
    } catch {}
    return host;
  } catch (error) {
    console.error("[host] host bundle failed to load, running the sources:", error);
    return null;
  }
};

const bundle = await bundlePromise;
const bundled = bundle ? fromBundle(bundle) : null;
const runtimeBootFile = bundled && bundle ? path.join(path.dirname(bundle), "host-runtime.js") : null;
const host = bundled ?? (await import("./app"));
bootMark(bundled ? "host-bundle-loaded" : "host-source-loaded");
await host.runHost({ bundled: !!bundled, runtimeBootFile });
