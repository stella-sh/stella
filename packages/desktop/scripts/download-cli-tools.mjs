#!/usr/bin/env node
// Fetches the command-line programs Stella carries (packages/desktop/cli-tools/manifest.json) into
// packages/native/out/bin, each pinned to one checksum. packages/runtime/kernel/tools/ripgrep.ts looks there.
//   [--platform <darwin|linux|win>-<arm64|x64>] [--best-effort]
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const hostPlatform = `${process.platform === "win32" ? "win" : process.platform}-${process.arch}`;
const platform = option("--platform") ?? hostPlatform;
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const binDir = path.join(repoRoot, "packages", "native", "out", "bin");
const installedFile = path.join(binDir, ".cli-tools.json");
const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "packages", "desktop", "cli-tools", "manifest.json"), "utf8"));

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const installed = (() => {
  try {
    return JSON.parse(fs.readFileSync(installedFile, "utf8"));
  } catch {
    return {};
  }
})();

const download = async (url, asset) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(60_000), headers: { "User-Agent": "stella-cli-tools" } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (sha256(bytes) !== asset.sha256) throw new Error("the checksum doesn't match");
      return bytes;
    } catch (error) {
      if (attempt >= 4) throw new Error(`${url}: ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 1_000));
    }
  }
};

const install = async (name, tool) => {
  const asset = tool.assets[platform];
  if (!asset) return console.log(`[cli-tools] no ${name} build for ${platform}`);
  const fileName = platform.startsWith("win-") ? `${name}.exe` : name;
  const target = path.join(binDir, fileName);
  const intact = installed[name]?.archive === asset.sha256 && fs.existsSync(target) && sha256(fs.readFileSync(target)) === installed[name].program;
  if (intact) return console.log(`[cli-tools] ${name} ${tool.version} is in place`);

  const work = fs.mkdtempSync(path.join(binDir, ".download-"));
  try {
    const archive = path.join(work, asset.file);
    fs.writeFileSync(archive, await download(tool.url + asset.file, asset));
    // Windows' own tar reads zip files; the GNU tar Git Bash puts first on PATH doesn't, and takes "C:" for a host.
    const tar = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
    const unpack = platform.startsWith("win-") && process.platform === "linux" ? ["unzip", ["-q", archive, "-d", work]] : [tar, ["-xf", archive, "-C", work]];
    const unpacked = spawnSync(unpack[0], unpack[1], { encoding: "utf8", windowsHide: true });
    if (unpacked.status !== 0) throw new Error(`${asset.file} didn't unpack: ${unpacked.stderr || unpacked.error?.message}`);
    const files = fs.readdirSync(work, { recursive: true }).map(String);
    const program = files.find((file) => path.basename(file) === fileName);
    if (!program) throw new Error(`${asset.file} has no ${fileName}`);
    const source = path.join(work, program);
    fs.chmodSync(source, 0o755);
    if (platform === hostPlatform) {
      const ran = spawnSync(source, ["--version"], { encoding: "utf8", windowsHide: true });
      if (ran.status !== 0) throw new Error(`${name} doesn't run here: ${ran.stderr || ran.error?.message || ran.signal}`);
    }
    const licenseDir = path.join(binDir, "licenses", name);
    fs.mkdirSync(licenseDir, { recursive: true });
    for (const license of tool.licenses) {
      const file = files.find((candidate) => path.basename(candidate) === license);
      if (!file) throw new Error(`${asset.file} has no ${license}`);
      fs.copyFileSync(path.join(work, file), path.join(licenseDir, license));
    }
    const programSha = sha256(fs.readFileSync(source));
    fs.renameSync(source, target);
    installed[name] = { version: tool.version, platform, archive: asset.sha256, program: programSha };
    fs.writeFileSync(installedFile, `${JSON.stringify(installed, null, 2)}\n`);
    console.log(`[cli-tools] installed ${name} ${tool.version} for ${platform}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
};

fs.mkdirSync(binDir, { recursive: true });
let failed = false;
for (const [name, tool] of Object.entries(manifest)) {
  try {
    await install(name, tool);
  } catch (error) {
    failed = true;
    console.error(`[cli-tools] ${name}: ${error.message}`);
  }
}
if (failed && !args.includes("--best-effort")) process.exit(1);
