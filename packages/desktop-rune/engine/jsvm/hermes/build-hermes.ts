#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const SCRIPT_VERSION = 2;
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
const mimallocPin: { url: string; sha256: string } = JSON.parse(readFileSync(join(here, "..", "jsc", "pin.json"), "utf8")).mimalloc;
// glibc Linux only: Android triples contain "linux" too.
const linuxGnu = (t: string) => t.endsWith("-linux-gnu");
if (!pin.targets[target]) throw new Error(`no pin for ${target}`);
const cacheRoot = resolve(flag("--cache") ?? process.env.STELLA_HERMES_CACHE ?? join(homedir(), ".cache", "stella-hermes"));

export function cacheKey(target: string): string {
  const h = createHash("sha256");
  for (const f of ["pin.json", "shim.cpp", "cmake/CMakeLists.txt"]) h.update(readFileSync(join(here, f)));
  h.update(`${SCRIPT_VERSION}\0${target}`);
  if (linuxGnu(target)) h.update(`\0${mimallocPin.url}\0${mimallocPin.sha256}`);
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

const run = (cmd: string, argv: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) => {
  console.error(`$ ${cmd} ${argv.join(" ")}`);
  const r = spawnSync(cmd, argv, { stdio: ["ignore", "inherit", "inherit"], cwd: opts.cwd, env: { ...process.env, ...opts.env } });
  if (r.status !== 0) throw new Error(`${cmd} failed (${r.status})`);
};
const capture = (cmd: string, argv: string[], cwd?: string) => spawnSync(cmd, argv, { cwd, encoding: "utf8" }).stdout?.trim() ?? "";

function source(): string {
  const given = flag("--src");
  if (given) {
    const head = capture("git", ["-C", given, "rev-parse", "HEAD"]);
    if (!head.startsWith(pin.rev)) throw new Error(`${given} is at ${head}, pin is ${pin.rev}`);
    if (capture("git", ["-C", given, "status", "--porcelain", "--untracked-files=no"]).trim()) throw new Error(`${given} has uncommitted changes`);
    return resolve(given);
  }
  const dir = join(cacheRoot, `src-${pin.rev}`);
  if (existsSync(join(dir, "CMakeLists.txt"))) return dir;
  mkdirSync(dir, { recursive: true });
  run("git", ["init", "-q"], { cwd: dir });
  run("git", ["remote", "add", "origin", pin.repo], { cwd: dir });
  run("git", ["fetch", "--depth", "1", "origin", pin.fullRev ?? pin.rev], { cwd: dir });
  run("git", ["checkout", "-q", "FETCH_HEAD"], { cwd: dir });
  return dir;
}

function windowsCross(triple: string): string[] {
  const xwin = process.env.STELLA_XWIN ?? join(homedir(), ".cache", "xwin-sdk");
  const arch = triple.startsWith("aarch64") ? "aarch64" : "x86_64";
  const inc = ["crt/include", "sdk/include/ucrt", "sdk/include/um", "sdk/include/shared", "sdk/include/winrt"].map((p) => `/imsvc ${xwin}/${p}`).join(" ");
  const flags = `--target=${triple} -Wno-unused-command-line-argument ${inc}`;
  const libs = ["crt/lib", "sdk/lib/um", "sdk/lib/ucrt"].map((p) => `/libpath:${xwin}/${p}/${arch}`).join(" ");
  return [
    "-DCMAKE_SYSTEM_NAME=Windows",
    `-DCMAKE_SYSTEM_PROCESSOR=${arch === "aarch64" ? "ARM64" : "AMD64"}`,
    "-DCMAKE_C_COMPILER=clang-cl",
    "-DCMAKE_CXX_COMPILER=clang-cl",
    "-DCMAKE_AR=/usr/bin/llvm-lib",
    "-DCMAKE_LINKER=lld-link",
    "-DCMAKE_RC_COMPILER=llvm-rc",
    "-DCMAKE_MT=llvm-mt",
    "-DCMAKE_ASM_MASM_COMPILER=llvm-ml",
    `-DCMAKE_ASM_MASM_FLAGS=${arch === "aarch64" ? "" : "-m64"}`,
    ...(arch === "x86_64"
      ? ["-DSTELLA_ASM_GAS=ON", "-DBOOST_CONTEXT_ASSEMBLER=clang_gas", "-DBOOST_CONTEXT_ASM_SUFFIX=.S", "-DCMAKE_ASM_COMPILER=clang-cl", `-DCMAKE_ASM_FLAGS=--target=${triple}`]
      : []),
    `-DCMAKE_C_FLAGS=${flags}`,
    `-DCMAKE_CXX_FLAGS=${flags} /EHs`,
    `-DCMAKE_EXE_LINKER_FLAGS=${libs}`,
    `-DCMAKE_SHARED_LINKER_FLAGS=${libs}`,
    "-DCMAKE_TRY_COMPILE_TARGET_TYPE=STATIC_LIBRARY",
  ];
}

function androidNdk(): string {
  const given = process.env.ANDROID_NDK_HOME ?? process.env.ANDROID_NDK_ROOT;
  if (given) return given;
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? join(homedir(), "Android", "Sdk");
  const versions = existsSync(join(sdk, "ndk")) ? readdirSync(join(sdk, "ndk")).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })) : [];
  if (!versions.length) throw new Error("no Android NDK: set ANDROID_NDK_HOME");
  return join(sdk, "ndk", versions[versions.length - 1]);
}
const ndkBin = (ndk: string) => join(ndk, "toolchains", "llvm", "prebuilt", `${process.platform === "darwin" ? "darwin" : "linux"}-x86_64`, "bin");

function androidCross(): string[] {
  // Hermes picks its Java (fbjni) Unicode backend for __ANDROID__; the engine has no JVM, so use the self-contained one
  // every other non-Apple build uses (CMake already compiles its tables, since HERMES_IS_ANDROID stays off). The NDK
  // toolchain adds -g to every compile, which makes the archives 10x larger; the desktop builds carry no debug info either.
  const flags = "-g0 -DHERMES_PLATFORM_UNICODE=6";
  return [`-DCMAKE_TOOLCHAIN_FILE=${join(androidNdk(), "build", "cmake", "android.toolchain.cmake")}`, `-DCMAKE_C_FLAGS=${flags}`, `-DCMAKE_CXX_FLAGS=${flags}`];
}

// The SDK, arch and deployment target come from the pin (CMAKE_OSX_*); Ninja builds need the SDK's path, not its name.
// iOS executables default to app bundles, which Hermes' tool targets (configured, never built here) can't install.
function iosCross(triple: string): string[] {
  const sdk = pin.targets[triple].CMAKE_OSX_SYSROOT;
  const path = capture("xcrun", ["--sdk", sdk, "--show-sdk-path"]);
  if (!path) throw new Error(`no ${sdk} SDK: install Xcode and its iOS platform`);
  return ["-DCMAKE_SYSTEM_NAME=iOS", `-DCMAKE_OSX_SYSROOT=${path}`, "-DCMAKE_MACOSX_BUNDLE=OFF", "-DCMAKE_C_COMPILER=clang", "-DCMAKE_CXX_COMPILER=clang++", "-DCMAKE_TRY_COMPILE_TARGET_TYPE=STATIC_LIBRARY"];
}

// --fetch-only: fetch the pinned sources into the cache and stop, where the network and credentials are (the Linux
// release build compiles in a container without them: engine/linux-build/build.sh).
if (args.includes("--fetch-only")) {
  console.error(`hermes source: ${source()}`);
  if (linuxGnu(target)) console.error(`mimalloc source: ${mimallocSource()}`);
  process.exit(0);
}
const src = source();
const build = join(cacheRoot, `build-${target}-${key}`);
const cmakeArgs = ["-G", "Ninja", "-S", join(here, "cmake"), "-B", build, `-DHERMES_SRC=${src}`];
for (const [k, v] of Object.entries({ ...pin.cmake, ...pin.targets[target] })) cmakeArgs.push(`-D${k}=${v}`);
const crossWindows = target.includes("windows") && process.platform !== "win32";
// The other macOS arch is a cross build too: its hermesc/shermes only run through Rosetta (or not at all on Intel),
// so the bytecode steps use the host build's compilers and the cross build ships libraries only.
const crossDarwin = process.platform === "darwin" && target.endsWith("-apple-darwin") && target !== hostTarget();
// Phone targets (Android, iOS) ship libraries only: hermesc/shermes run on the host and come from the host build. Their
// pins run interpreted: iOS forbids writable executable memory, and Android stays off the JIT until it is proven on a
// device.
const crossAndroid = target.endsWith("-linux-android");
const crossIos = target.includes("-apple-ios");
if (crossIos && process.platform !== "darwin") throw new Error(`${target} builds on macOS with Xcode only`);
const cross = crossWindows || crossDarwin || crossAndroid || crossIos;
const hostCompilers = () => {
  const host = hostTarget();
  // A phone build's environment often puts the NDK's clang on PATH; the host build must use the host's own.
  const sep = process.platform === "win32" ? ";" : ":";
  const PATH = (process.env.PATH ?? "").split(sep).filter((p) => !/[\\/]toolchains[\\/]llvm[\\/]prebuilt[\\/]/.test(p)).join(sep);
  const hostDir = spawnSync(process.execPath, [import.meta.path, "--target", host, ...(flag("--src") ? ["--src", flag("--src")!] : []), "--cache", cacheRoot], { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", env: { ...process.env, PATH } });
  if (hostDir.status !== 0) throw new Error("host build failed");
  const hostBuild = join(cacheRoot, `build-${host}-${cacheKey(host)}`, "ImportHostCompilers.cmake");
  if (!existsSync(hostBuild)) throw new Error(`no ${hostBuild}`);
  return `-DIMPORT_HOST_COMPILERS=${hostBuild}`;
};
if (crossWindows) {
  cmakeArgs.push(...windowsCross(target), hostCompilers());
} else if (crossAndroid) {
  cmakeArgs.push(...androidCross(), hostCompilers());
} else if (crossIos) {
  cmakeArgs.push(...iosCross(target), hostCompilers());
} else if (process.platform !== "win32") {
  cmakeArgs.push("-DCMAKE_C_COMPILER=clang", "-DCMAKE_CXX_COMPILER=clang++");
  if (crossDarwin) cmakeArgs.push(hostCompilers());
}
run("cmake", cmakeArgs);
const jobs = flag("--jobs") ?? "8";
const ninjaTargets = ["stella_hermes_shim", "hermesvm_a", "hermesNapi", "hermesNapiCompile"];
if (!cross) ninjaTargets.push("hermesc", "shermes");
run(process.platform === "win32" ? "ninja" : "nice", [...(process.platform === "win32" ? [] : ["ninja"]), "-C", build, "-j", jobs, ...ninjaTargets]);

const win = target.includes("windows");
const lib = (dir: string, name: string) => join(build, dir, win ? `${name}.lib` : `lib${name}.a`);
const libs: [string, string][] = [
  ["stella_hermes_shim", lib(".", "stella_hermes_shim")],
  ["hermesNapiCompile", lib("hermes/API/napi", "hermesNapiCompile")],
  ["hermesNapi", lib("hermes/API/napi", "hermesNapi")],
  ["hermesvm_a", lib("hermes/lib", "hermesvm_a")],
  ["hermesPublic", lib("hermes/public/hermes/Public", "hermesPublic")],
  ["boost_context", lib("hermes/external/boost/boost_1_86_0/libs/context", "boost_context")],
  ["jsi", lib("hermes/jsi", "jsi")],
  ["asmjit", lib("hermes/external/asmjit/asmjit", "asmjit")],
];
// The engine's JS thread allocates from per-generation mimalloc heaps on Linux (jsvm/src/vmheap.rs). A JSC build links
// the mimalloc its shim compiles; a Hermes-only build links this one, built from the same pinned fork with the same flags.
function mimallocSource(): string {
  const srcRoot = join(cacheRoot, `src-mimalloc-${mimallocPin.sha256.slice(0, 16)}`);
  if (!existsSync(join(srcRoot, ".done"))) {
    rmSync(srcRoot, { recursive: true, force: true });
    mkdirSync(srcRoot, { recursive: true });
    const tarball = join(srcRoot, "src.tar.gz");
    run("curl", ["-fsSL", "-o", tarball, mimallocPin.url]);
    const sum = createHash("sha256").update(readFileSync(tarball)).digest("hex");
    if (sum !== mimallocPin.sha256) throw new Error(`mimalloc tarball sha256 ${sum}, pin is ${mimallocPin.sha256}`);
    run("tar", ["-xzf", tarball, "-C", srcRoot, "--strip-components=1"]);
    writeFileSync(join(srcRoot, ".done"), "");
  }
  return srcRoot;
}
function mimallocLib(): string | undefined {
  if (!linuxGnu(target)) return undefined;
  const srcRoot = mimallocSource();
  const dir = join(build, "stella-mimalloc");
  mkdirSync(dir, { recursive: true });
  const obj = join(dir, "static.o");
  const arch = target.startsWith("aarch64") ? ["-march=armv8-a"] : ["-march=nehalem"];
  run("clang++", ["-x", "c++", "-std=c++23", "-fno-exceptions", "-fno-rtti", "-O2", "-fPIC", "-fvisibility=hidden", "-ffunction-sections", "-fdata-sections", "-Wno-everything", ...arch,
    "-DMI_STATIC_LIB", "-DMI_SKIP_COLLECT_ON_EXIT=1", "-DMI_NO_PROCESS_DETACH=1", "-DMI_FREE_USE_PAGEMAP=1", "-DMI_DEFAULT_ALLOW_THP=0", "-DMI_BUILD_RELEASE", "-DNDEBUG",
    `-I${join(srcRoot, "include")}`, "-ftls-model=initial-exec", "-fno-builtin-malloc", "-c", join(srcRoot, "src", "static.c"), "-o", obj]);
  const archive = join(dir, "libstella_mimalloc.a");
  rmSync(archive, { force: true });
  run("ar", ["rcs", archive, obj]);
  return archive;
}
const mimalloc = mimallocLib();

const staging = `${out}.tmp-${process.pid}`;
rmSync(staging, { recursive: true, force: true });
mkdirSync(join(staging, "lib"), { recursive: true });
const manifestLibs: { name: string; bytes: number; sha256: string; unlessJsc?: boolean }[] = [];
for (const [name, path] of libs) {
  if (!existsSync(path)) continue;
  const file = join(staging, "lib", basename(path));
  cpSync(path, file);
  manifestLibs.push({ name, bytes: statSync(file).size, sha256: createHash("sha256").update(readFileSync(file)).digest("hex") });
}
if (mimalloc) {
  const file = join(staging, "lib", "libstella_mimalloc.a");
  cpSync(mimalloc, file);
  manifestLibs.push({ name: "stella_mimalloc", bytes: statSync(file).size, sha256: createHash("sha256").update(readFileSync(file)).digest("hex"), unlessJsc: true });
}
if (!cross) {
  mkdirSync(join(staging, "bin"), { recursive: true });
  for (const tool of ["hermesc", "shermes"].map((t) => (win ? `${t}.exe` : t))) cpSync(join(build, "bin", tool), join(staging, "bin", tool));
}
const compiler = crossWindows ? capture("clang-cl", ["--version"]).split("\n")[0] : crossAndroid ? capture(join(ndkBin(androidNdk()), "clang"), ["--version"]).split("\n")[0] : capture(process.platform === "win32" ? "clang-cl" : "clang", ["--version"]).split("\n")[0];
writeFileSync(join(staging, "manifest.json"), JSON.stringify({ target, key, scriptVersion: SCRIPT_VERSION, repo: pin.repo, rev: pin.rev, srcHead: capture("git", ["-C", src, "rev-parse", "HEAD"]), cmake: { ...pin.cmake, ...pin.targets[target] }, compiler, libs: manifestLibs }, null, 1));
rmSync(out, { recursive: true, force: true });
renameSync(staging, out);
console.log(out);