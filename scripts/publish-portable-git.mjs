#!/usr/bin/env node
// Repacks the PortableGit the Windows launcher pins (GIT_ASSETS under cfg(windows) in
// launcher/supervisor/src/git_runtime.rs) as a .tar.zst on dl.stella.sh, which the launcher
// unpacks with Windows' own tar.exe before falling back to the official self-extractor.
//
// Why: files written by tar.exe are scanned by Defender when first read rather than as they
// are written, and every other writer (the 7-Zip self-extractor included) pays ~10 ms of scan
// per file as it writes: PortableGit's 9,300 files took 35-45 s alone and ~185 s beside the
// packages on a first install, against ~1-10 s through tar.exe.
//
// The tree is PortableGit's as released, less what nothing Stella runs uses (vim, docs and
// man pages, Tcl/Tk with gitk and git-gui, nano, Tcl's time zones), with byte-identical copies hardlinked (git's
// libexec holds many). post-install.bat stays: the launcher runs it after unpacking, as the
// self-extractor does.
//
//   node scripts/publish-portable-git.mjs [--arch x64|arm64|all] [--out <dir>] [--upload] [--7z <7zz>]
//
// Unpacking the self-extractor needs 7-Zip (7zz / 7z on PATH, or --7z) except on Windows,
// where it runs itself. --upload puts the archive in R2 (immutable, named by content) with the
// R2 S3 credentials if set, else wrangler. Prints the launcher's kGitArchives entries.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const root = path.resolve(import.meta.dirname, "..");
const BUCKET = "stella-files";
const PUBLIC_BASE = "https://dl.stella.sh";
const MIRROR = `${PUBLIC_BASE}/runtimes/github/`;
const args = process.argv.slice(2);
const option = (name, fallback = "") => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
const log = (message) => console.log(`[portable-git] ${message}`);
const fail = (message) => {
  console.error(`[portable-git] ${message}`);
  process.exit(1);
};
const run = (command, commandArgs, options = {}) => {
  const result = spawnSync(command, commandArgs, { stdio: "inherit", ...options });
  if (result.status !== 0) fail(`${path.basename(command)} ${commandArgs.join(" ")} exited ${result.status}`);
  return result;
};
const sha256File = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

const DROPPED = [
  "usr/share/vim", "usr/bin/vim.exe", "usr/bin/vimdiff.exe", "usr/bin/view.exe", "usr/bin/rvim.exe",
  "usr/bin/rview.exe", "usr/bin/ex.exe", "usr/bin/vimtutor", "usr/share/nano", "usr/bin/nano.exe",
  "mingw64/share/doc", "usr/share/doc", "usr/share/man", "usr/share/info", "usr/share/gtk-doc",
  "mingw64/lib/tcl8.6", "mingw64/lib/tk8.6", "mingw64/lib/tcl8", "mingw64/share/git-gui",
  "mingw64/share/gitk", "mingw64/bin/gitk", "mingw64/bin/wish.exe", "mingw64/bin/wish86.exe",
  "mingw64/bin/tclsh.exe", "mingw64/bin/tclsh86.exe", "mingw64/libexec/git-core/git-gui",
  "mingw64/libexec/git-core/git-gui--askpass", "mingw64/libexec/git-core/git-citool", "cmd/gitk.exe",
  "cmd/git-gui.exe", "mingw64/share/antiword", "mingw64/share/git-doc", "mingw64/share/zoneinfo",
  "clangarm64/share/doc", "clangarm64/lib/tcl8.6", "clangarm64/lib/tk8.6", "clangarm64/lib/tcl8",
  "clangarm64/share/git-gui", "clangarm64/share/gitk", "clangarm64/bin/gitk",
  "clangarm64/libexec/git-core/git-gui", "clangarm64/libexec/git-core/git-gui--askpass",
  "clangarm64/libexec/git-core/git-citool", "clangarm64/share/git-doc", "clangarm64/share/zoneinfo",
];
const dropped = (relative) => DROPPED.some((entry) => relative === entry || relative.startsWith(`${entry}/`));

const source = fs.readFileSync(path.join(root, "launcher", "supervisor", "src", "git_runtime.rs"), "utf8");
const block = source.match(/#\[cfg\(windows\)\]\npub const GIT_ASSETS: &\[Asset\] = &\[([\s\S]*?)\n\];/)?.[1] ?? fail("No Windows GIT_ASSETS in launcher/supervisor/src/git_runtime.rs.");
const pins = [...block.matchAll(/key: "(x64|arm64)", url: "(https:[^"]+)", sha256: "([0-9a-f]{64})"/g)].map(([, arch, url, sha256]) => ({ arch, url, sha256 }));
if (pins.length === 0) fail("Could not read GIT_ASSETS.");
const wantedArch = option("arch", "all");
const targets = pins.filter((pin) => wantedArch === "all" || pin.arch === wantedArch);
if (targets.length === 0) fail(`No PortableGit pinned for ${wantedArch}.`);

const sevenZip = () => {
  const named = option("7z");
  if (named) return named;
  for (const name of ["7zz", "7z"]) {
    if (spawnSync(name, ["i"], { stdio: "ignore" }).status === 0) return name;
  }
  return fail("Unpacking PortableGit needs 7-Zip: put 7zz or 7z on PATH or pass --7z <path>.");
};

const zstdCompress = (input, output) => {
  if (zlib.zstdCompressSync) {
    const level = zlib.constants.ZSTD_c_compressionLevel;
    fs.writeFileSync(output, zlib.zstdCompressSync(fs.readFileSync(input), { params: { [level]: 19 } }));
    return;
  }
  for (const name of ["zstd", "/opt/homebrew/bin/zstd", "/usr/local/bin/zstd"]) {
    if (spawnSync(name, ["--version"], { stdio: "ignore" }).status === 0) {
      run(name, ["-q", "-19", "-T0", "-f", input, "-o", output]);
      return;
    }
  }
  fail("Compressing needs zstd (Node 22.15+ has it built in, or the zstd command).");
};

const r2Put = (key, file) => {
  const contentType = "application/zstd";
  const cacheControl = "public, max-age=31536000, immutable";
  if (process.env.R2_ENDPOINT && process.env.R2_BUCKET) {
    run("aws", ["s3", "cp", file, `s3://${process.env.R2_BUCKET}/${key}`, "--endpoint-url", process.env.R2_ENDPOINT, "--content-type", contentType, "--cache-control", cacheControl, "--only-show-errors"]);
  } else {
    run("bunx", ["wrangler", "r2", "object", "put", `${BUCKET}/${key}`, "--file", file, "--remote", "--content-type", contentType, "--cache-control", cacheControl], { cwd: root });
  }
  log(`uploaded ${key}`);
};

const outRoot = path.resolve(option("out") || fs.mkdtempSync(path.join(os.tmpdir(), "portable-git-")));
fs.mkdirSync(outRoot, { recursive: true });
const entries = [];
for (const pin of targets) {
  const version = pin.url.match(/PortableGit-([\d.]+)-/)?.[1] ?? fail(`No version in ${pin.url}.`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `portable-git-${pin.arch}-`));
  try {
    const sfx = path.join(work, "PortableGit.7z.exe");
    for (const url of [MIRROR + pin.url.slice("https://github.com/".length), pin.url]) {
      const got = spawnSync("curl", ["-fsSL", "--retry", "3", "-o", sfx, url], { stdio: "inherit" });
      if (got.status === 0 && sha256File(sfx) === pin.sha256) break;
      fs.rmSync(sfx, { force: true });
    }
    if (!fs.existsSync(sfx)) fail(`Could not download ${pin.url} with sha256 ${pin.sha256}.`);
    const full = path.join(work, "full");
    // -nr: unpack only; post-install.bat runs on the user's machine, after the launcher unpacks it.
    if (process.platform === "win32") run(sfx, ["-y", `-o${full}`, "-nr"]);
    else run(sevenZip(), ["x", "-y", `-o${full}`, sfx], { stdio: ["ignore", "ignore", "inherit"] });
    if (!fs.existsSync(path.join(full, "cmd", "git.exe")) || !fs.existsSync(path.join(full, "post-install.bat"))) {
      fail(`${path.basename(pin.url)} did not unpack to a PortableGit (cmd/git.exe, post-install.bat).`);
    }

    const tree = path.join(work, "tree");
    const firstCopy = new Map();
    let files = 0;
    let linked = 0;
    const walk = (dir, relative) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = relative ? `${relative}/${entry.name}` : entry.name;
        if (dropped(rel)) continue;
        const from = path.join(dir, entry.name);
        const to = path.join(tree, rel);
        if (entry.isDirectory()) {
          fs.mkdirSync(to, { recursive: true });
          walk(from, rel);
        } else if (entry.isFile()) {
          const bytes = fs.readFileSync(from);
          const hash = createHash("sha256").update(bytes).digest("hex");
          const first = bytes.length > 4096 ? firstCopy.get(hash) : undefined;
          if (first) {
            fs.linkSync(first, to);
            linked += 1;
          } else {
            fs.writeFileSync(to, bytes);
            if (bytes.length > 4096) firstCopy.set(hash, to);
          }
          files += 1;
        } else {
          fail(`${rel} is neither a file nor a folder.`);
        }
      }
    };
    fs.mkdirSync(tree);
    walk(full, "");

    const plain = path.join(work, "PortableGit.tar");
    const tarArgs = process.platform === "darwin" ? ["--no-mac-metadata", "--no-xattrs", "--no-acls"] : [];
    const tarBin = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
    run(tarBin, [...tarArgs, "-cf", plain, "-C", tree, ...fs.readdirSync(tree)], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const packed = path.join(work, "PortableGit.tar.zst");
    zstdCompress(plain, packed);
    const sha256 = sha256File(packed);
    const name = `PortableGit-${version}-${pin.arch}-${sha256.slice(0, 16)}.tar.zst`;
    const key = `runtimes/portable-git/${version}/${name}`;
    const out = path.join(outRoot, name);
    fs.copyFileSync(packed, out);
    const bytes = fs.statSync(out).size;
    log(`${pin.arch}: ${files} files (${linked} hardlinked), ${(bytes / 1e6).toFixed(1)} MB -> ${out}`);
    if (args.includes("--upload")) r2Put(key, out);
    entries.push({ arch: pin.arch, url: `${PUBLIC_BASE}/${key}`, sha256 });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
log("GIT_ARCHIVES entries for launcher/supervisor/src/git_runtime.rs:");
for (const entry of entries) console.log(`    Asset { key: "${entry.arch}", url: "${entry.url}", sha256: "${entry.sha256}" },`);
