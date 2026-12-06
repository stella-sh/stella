#!/usr/bin/env bun
// Fetches the pinned, hash-verified JavaScriptCore build (Bun's WebKit fork), Bun's mimalloc fork and
// zstd, and builds the small embedding shim into a content-addressed cache. `cargo build --features jsc`
// only links what this leaves behind; nothing here builds WebKit.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const SCRIPT_VERSION = 3;
const here = import.meta.dir;
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const hostTarget = () => {
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  if (process.platform === "darwin") return `${arch}-apple-darwin`;
  if (process.platform === "win32") return `${arch}-pc-windows-msvc`;
  return `${arch}-unknown-linux-gnu`;
};

const target = flag("--target") ?? hostTarget();
const pin = JSON.parse(readFileSync(join(here, "pin.json"), "utf8"));
const webkit = pin.webkit.targets[target];
if (!webkit) throw new Error(`no JavaScriptCore pin for ${target}`);
const cacheRoot = resolve(flag("--cache") ?? process.env.STELLA_JSC_CACHE ?? join(homedir(), ".cache", "stella-jsc"));

export function cacheKey(target: string): string {
  const h = createHash("sha256");
  for (const f of ["pin.json", "shim.cpp", "config.h"]) h.update(readFileSync(join(here, f)));
  h.update(`${SCRIPT_VERSION}\0${target}`);
  return h.digest("hex").slice(0, 16);
}

const key = cacheKey(target);
const out = join(cacheRoot, `${target}-${key}`);
if (args.includes("--print-dir")) {
  console.log(out);
  process.exit(0);
}
if (existsSync(join(out, "manifest.json")) && !args.includes("--force")) {
  console.log(out);
  process.exit(0);
}

const run = (cmd: string, argv: string[], opts: { cwd?: string } = {}) => {
  console.error(`$ ${cmd} ${argv.length > 12 ? `${argv.slice(0, 12).join(" ")} …` : argv.join(" ")}`);
  const r = spawnSync(cmd, argv, { stdio: ["ignore", "inherit", "inherit"], cwd: opts.cwd });
  if (r.status !== 0) throw new Error(`${cmd} failed (${r.status})`);
};
const sha256File = (file: string) => {
  const h = createHash("sha256");
  h.update(readFileSync(file));
  return h.digest("hex");
};

function download(url: string, sha256: string): string {
  const dir = join(cacheRoot, "dl");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, sha256);
  if (existsSync(file)) return file;
  const part = `${file}.part-${process.pid}`;
  run("curl", ["-fsSL", "--retry", "3", "-o", part, url]);
  const got = sha256File(part);
  if (got !== sha256) {
    rmSync(part, { force: true });
    throw new Error(`${url}: sha256 ${got}, pinned ${sha256}`);
  }
  renameSync(part, file);
  return file;
}

function unpack(url: string, sha256: string, exclude: string[] = []): string {
  const dir = join(cacheRoot, "src", sha256.slice(0, 16));
  if (existsSync(join(dir, ".done"))) return dir;
  const archive = download(url, sha256);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // GNU tar (Git Bash, MSYS) reads "C:\\…" as a remote host; Windows' own bsdtar takes drive paths.
  const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  run(tar, ["xzf", archive, "-C", dir, ...exclude.flatMap((e) => ["--exclude", e])]);
  writeFileSync(join(dir, ".done"), "");
  return dir;
}

const only = (dir: string) => {
  const entries = readdirSync(dir).filter((e) => !e.startsWith("."));
  if (entries.length !== 1) throw new Error(`${dir}: expected one top-level directory`);
  return join(dir, entries[0]);
};

function javaScriptCoreSources(): string {
  const dir = join(cacheRoot, `webkit-src-${pin.webkit.rev.slice(0, 16)}`);
  if (existsSync(join(dir, ".done"))) return dir;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  run("git", ["init", "-q"], { cwd: dir });
  // Git for Windows checks text out with CRLF by default; the AOT builtins generator reads its tables as LF.
  run("git", ["config", "core.autocrlf", "false"], { cwd: dir });
  run("git", ["remote", "add", "origin", pin.webkit.repo], { cwd: dir });
  run("git", ["sparse-checkout", "set", "--no-cone", "/Source/JavaScriptCore/"], { cwd: dir });
  run("git", ["fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", pin.webkit.rev], { cwd: dir });
  run("git", ["checkout", "-q", "FETCH_HEAD"], { cwd: dir });
  writeFileSync(join(dir, ".done"), "");
  return dir;
}

const isWindows = target.includes("windows");
const isMac = target.includes("apple");
const arch = target.startsWith("aarch64") ? "aarch64" : "x86_64";
const wk = only(unpack(`${pin.webkit.release}/${webkit.file}`, webkit.sha256));
const mimalloc = only(unpack(pin.mimalloc.url, pin.mimalloc.sha256));
// zstd's tests hold symlinks, which Windows' tar can't make without Developer Mode; only lib/ is built.
const zstd = only(unpack(pin.zstd.url, pin.zstd.sha256, ["*/tests/*"]));
const jscSrc = join(javaScriptCoreSources(), "Source", "JavaScriptCore");

const staging = `${out}.tmp-${process.pid}`;
process.on("exit", () => rmSync(staging, { recursive: true, force: true }));
const objDir = join(staging, "obj");
mkdirSync(objDir, { recursive: true });
const aot = join(staging, "aot");
run(process.execPath, [join(jscSrc, "aot", "builtins", "generator", "engine.ts"), `--javascriptcore=${jscSrc}`, `--out=${aot}`]);

// Bun's macOS WebKit is built with upstream clang 23 against the macOS SDK's libc++. Apple clang lowers some
// libc++ types differently across calls (Apple clang 17 returns std::expected<void, E> through memory, upstream
// clang in registers), so a shim built with Xcode's clang misreads WTF results (every UTF-16 string read as a
// failed conversion). Build the shim with an upstream clang (Homebrew's llvm, or STELLA_JSC_CLANG=<bin dir>) and
// the SDK's libc++ headers, as the WebKit build did.
function macToolchain(): { bin: string; sdk: string } {
  const which = (dir: string) => existsSync(join(dir, "clang++")) && existsSync(join(dir, "clang"));
  const candidates = [
    process.env.STELLA_JSC_CLANG,
    ...["/opt/homebrew/opt", "/usr/local/opt"].flatMap((root) => ["llvm", "llvm@23", "llvm@22", "llvm@21"].map((k) => join(root, k, "bin"))),
  ].filter((d): d is string => !!d);
  const sdk = spawnSync("xcrun", ["--sdk", "macosx", "--show-sdk-path"], { encoding: "utf8" }).stdout.trim();
  if (!sdk) throw new Error("no macOS SDK (xcrun --show-sdk-path failed); install the Xcode Command Line Tools");
  for (const bin of candidates) {
    if (!which(bin)) continue;
    const version = spawnSync(join(bin, "clang++"), ["--version"], { encoding: "utf8" }).stdout ?? "";
    const major = Number(/clang version (\d+)/.exec(version)?.[1] ?? 0);
    if (!version.includes("Apple") && major >= 21) return { bin, sdk };
  }
  throw new Error("building the JavaScriptCore shim for macOS needs upstream clang 21 or newer (Apple clang is ABI-incompatible with Bun's WebKit): `brew install llvm` or set STELLA_JSC_CLANG to its bin directory");
}
const macTools = isMac ? macToolchain() : undefined;

const xwin = process.env.STELLA_XWIN ?? join(homedir(), ".cache", "xwin-sdk");
const crossWindows = isWindows && process.platform !== "win32";
const archFlags = isMac ? (arch === "aarch64" ? ["-mcpu=apple-m1"] : ["-march=nehalem"]) : arch === "x86_64" ? ["-march=nehalem"] : ["-march=armv8-a"];
const inc = join(wk, "include");
const jscDefines = [
  "-DNDEBUG=1", "-DU_STATIC_IMPLEMENTATION=1", "-DPAS_BMALLOC=1", "-DUSE_MIMALLOC=1", "-DUSE_EXTERNAL_MIMALLOC=1",
  "-DSTATICALLY_LINKED_WITH_JavaScriptCore=1", "-DSTATICALLY_LINKED_WITH_WTF=1", "-DSTATICALLY_LINKED_WITH_bmalloc=1",
  "-DBUILDING_WITH_CMAKE=1", "-DHAVE_CONFIG_H=1",
  ...(isMac || isWindows ? ["-DBUILDING_JSCONLY__=1", "-DJSC_OBJC_API_ENABLED=0"] : []),
  ...(isWindows ? ["-DNOMINMAX", "-DWIN32_LEAN_AND_MEAN", "-D_HAS_EXCEPTIONS=0", "-DUNICODE", "-D_UNICODE"] : []),
];
const includes = [inc, join(inc, "JavaScriptCore"), join(inc, "wtf"), join(inc, "bmalloc"), join(zstd, "lib")];

type Unit = { src: string; lang: "c" | "c++"; flags: string[] };
const units: Unit[] = [];
const cxxCommon = (extra: string[]) => [...jscDefines, ...extra, ...includes.map((i) => `-I${i}`)];
units.push({ src: join(here, "shim.cpp"), lang: "c++", flags: cxxCommon([]) });
for (const f of ["AOTBuiltinTableAttachments", "AOTBuiltinTableBuiltins", "AOTBuiltinTableNames", "AOTBuiltinTableOverloads", "AOTBuiltinTableTypes"]) {
  units.push({ src: join(aot, `${f}.cpp`), lang: "c++", flags: cxxCommon(["-DBUILDING_JavaScriptCore=1", `-I${here}`, `-I${aot}`]) });
}
units.push({
  src: join(mimalloc, "src", "static.c"),
  lang: "c++",
  flags: ["-DMI_STATIC_LIB", "-DMI_SKIP_COLLECT_ON_EXIT=1", "-DMI_NO_PROCESS_DETACH=1", "-DMI_FREE_USE_PAGEMAP=1", "-DMI_DEFAULT_ALLOW_THP=0", "-DMI_BUILD_RELEASE", "-DNDEBUG", `-I${join(mimalloc, "include")}`, ...(isWindows ? [] : ["-ftls-model=initial-exec", "-fno-builtin-malloc"])],
});
if (!isMac) {
  const zdirs = ["common", "decompress"];
  for (const d of zdirs) {
    for (const f of readdirSync(join(zstd, "lib", d))) {
      if (f.endsWith(".c")) units.push({ src: join(zstd, "lib", d, f), lang: "c", flags: ["-DZSTD_DISABLE_ASM=1", "-DZSTD_MULTITHREAD=0", "-DNDEBUG", `-I${join(zstd, "lib")}`, `-I${join(zstd, "lib", "common")}`] });
    }
  }
}

function compile(u: Unit, i: number): Promise<string> {
  const obj = join(objDir, `${i}-${basename(u.src).replace(/\.\w+$/, "")}.${isWindows ? "obj" : "o"}`);
  let cmd: string;
  let argv: string[];
  if (isWindows) {
    const triple = arch === "aarch64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
    cmd = "clang-cl";
    const sys = crossWindows ? ["crt/include", "sdk/include/ucrt", "sdk/include/um", "sdk/include/shared"].map((p) => `/imsvc${join(xwin, p)}`) : [];
    argv = [`--target=${triple}`, "/nologo", "/O2", "/MT", "/GR-", "/Gy", "/Gw", "-Wno-everything", ...sys, ...(u.lang === "c++" ? ["/std:c++latest", "/TP", "/Zc:__cplusplus"] : ["/TC"]), ...(arch === "x86_64" ? ["-msse4.2"] : []), ...u.flags, "/c", u.src, `/Fo${obj}`];
  } else {
    cmd = (macTools ? `${macTools.bin}/` : "") + (u.lang === "c++" ? "clang++" : "clang");
    argv = [
      ...(u.lang === "c++" ? ["-x", "c++", "-std=c++23", "-fno-exceptions", "-fno-rtti"] : ["-std=c11"]),
      "-O2", "-fPIC", "-fvisibility=hidden", "-ffunction-sections", "-fdata-sections", "-Wno-everything", ...archFlags,
      // -arch picks the target slice, so an Apple Silicon host also builds the x86_64 cache (and vice versa).
      ...(macTools ? ["-isysroot", macTools.sdk, ...(u.lang === "c++" ? ["-nostdinc++", "-isystem", join(macTools.sdk, "usr", "include", "c++", "v1")] : [])] : []),
      ...(isMac ? ["-arch", arch === "aarch64" ? "arm64" : "x86_64", "-mmacosx-version-min=13.0"] : []),
      ...u.flags, "-c", u.src, "-o", obj,
    ];
  }
  return new Promise((ok, fail) => {
    const child = Bun.spawn([cmd, ...argv], { stdout: "inherit", stderr: "inherit" });
    child.exited.then((code) => (code === 0 ? ok(obj) : fail(new Error(`${cmd} ${u.src} failed (${code})`))));
  });
}

const jobs = Number(flag("--jobs") ?? "8");
const objects: string[] = [];
for (let i = 0; i < units.length; i += jobs) {
  objects.push(...(await Promise.all(units.slice(i, i + jobs).map((u, k) => compile(u, i + k)))));
}

const shimLib = join(staging, "lib", isWindows ? "stella_jsc_shim.lib" : "libstella_jsc_shim.a");
mkdirSync(dirname(shimLib), { recursive: true });
if (isWindows) run("llvm-lib", ["/nologo", `/out:${shimLib}`, ...objects]);
else run(isMac ? "libtool" : "ar", isMac ? ["-static", "-o", shimLib, ...objects] : ["crs", shimLib, ...objects]);

const lib = (name: string) => join(wk, "lib", isWindows ? `${name}.lib` : `lib${name}.a`);
const libs = isWindows
  ? ["JavaScriptCore", "WTF", "bmalloc", "sicudt", "sicuin", "sicuuc"].map(lib)
  : isMac
    ? ["JavaScriptCore", "WTF", "bmalloc"].map(lib)
    : ["JavaScriptCore", "WTF", "bmalloc", "icui18n", "icuuc", "icudata"].map(lib);
for (const l of libs) if (!existsSync(l)) throw new Error(`missing ${l}`);
const system = isWindows
  ? ["advapi32", "user32", "ws2_32", "winmm", "ole32", "shell32", "dbghelp", "bcrypt", "ntdll", "synchronization"]
  : isMac
    ? ["dylib=icucore", "dylib=c++", "framework=CoreFoundation", "framework=Foundation", "framework=Security"]
    : ["stdc++", "dl", "pthread", "m", "atomic"];
// Linkers that resolve across archives (lld, ld64, link.exe) take the libraries in any order.
const link = { search: [join(out, "lib"), join(wk, "lib")], libs: ["stella_jsc_shim", ...libs.map((l) => basename(l).replace(/^lib/, "").replace(/\.(a|lib)$/, ""))] };
writeFileSync(
  join(staging, "manifest.json"),
  JSON.stringify(
    {
      target,
      key,
      scriptVersion: SCRIPT_VERSION,
      webkitRev: pin.webkit.rev,
      webkitArchive: webkit,
      link,
      system,
      bytes: Object.fromEntries([shimLib, ...libs].map((l) => [basename(l), statSync(l).size])),
    },
    null,
    1,
  ),
);
rmSync(objDir, { recursive: true, force: true });
rmSync(out, { recursive: true, force: true });
renameSync(staging, out);
console.log(out);