#!/usr/bin/env node
// stella-engine builds made on our own machines (scripts/build-engine-local.mjs), for the workflows and the pin gate to
// use instead of compiling on GitHub. The bytes sit in R2, named by their hash; what makes one count is its hash in
// packages/desktop-rune/engine-builds.json at the commit being built, so only someone who can push that commit decides
// what gets signed and shipped. The file is outside the engine's tree: recording builds doesn't change the engine version.
//   node scripts/local-engine-builds.mjs upload --dir <build dir>       puts the builds of <dir> in R2 (wrangler, or aws with R2_*)
//   node scripts/local-engine-builds.mjs record [--commit <ref>] <platform>=<sha256>...
//                                                                       checks each one in R2 and writes the file
//   node scripts/local-engine-builds.mjs fetch --platform <p> --out <dir> [--app] [--file <engine-builds.json>]
//                                                                       downloads one, as a stored GitHub build looks
// A build is stella-engine-<platform>[.exe] with its .sha256 and .json; a Mac one may come with its signed app,
// stella-engine-<platform>.zip with .zip.sha256 and .zip.json. Take the hashes for `record` from the machine that built them.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BUILDS_FILE = "packages/desktop-rune/engine-builds.json";
const PREFIX = "runtimes/stella-engine/builds";
const BUCKET = process.env.R2_BUCKET || "stella-files";
const BASE = `${process.env.STELLA_RELEASES_URL || "https://dl.stella.sh"}/${PREFIX}`;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HEX = /^[0-9a-f]{64}$/;

export const binaryName = (platform) => `stella-engine-${platform}${platform.startsWith("win-") ? ".exe" : ""}`;

// The recorded build of a platform when it is of this engine version and recipe, else null.
export const recordedBuild = (file, { version, profile, features }, platform) => {
  if (!file || file.engineVersion !== version || file.profile !== profile || file.features !== features) return null;
  const build = file.platforms?.[platform];
  return build && HEX.test(build.sha256 ?? "") ? build : null;
};

const fail = (message) => {
  throw new Error(message);
};
const sha256 = async (file) => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
};
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) fail(`${command} ${args.slice(0, 5).join(" ")} failed (${result.status ?? result.error})`);
};
const put = (key, file, type) => {
  const cache = "public, max-age=31536000, immutable";
  if (process.env.R2_ENDPOINT && process.env.R2_BUCKET) {
    run("aws", ["s3", "cp", file, `s3://${BUCKET}/${key}`, "--endpoint-url", process.env.R2_ENDPOINT, "--content-type", type, "--cache-control", cache, "--only-show-errors"]);
  } else {
    run("bunx", ["wrangler", "r2", "object", "put", `${BUCKET}/${key}`, "--file", file, "--remote", "--content-type", type, "--cache-control", cache], { cwd: path.join(root, "workers/cloud-builder") });
  }
};
const download = async (url, to) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      writeFileSync(to, Buffer.from(await response.arrayBuffer()));
      return;
    } catch (error) {
      if (attempt === 4) fail(`${url}: ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
    }
  }
};
const fetchChecked = async (version, hash, name, dir) => {
  const file = path.join(dir, name);
  await download(`${BASE}/${version}/${hash}/${name}`, file);
  const got = await sha256(file);
  if (got !== hash) {
    rmSync(file, { force: true });
    fail(`${name} is ${got}, expected ${hash}`);
  }
  return file;
};

const main = async () => {
  const [mode, ...args] = process.argv.slice(2);
  const option = (name) => {
    const at = args.indexOf(`--${name}`);
    return at < 0 ? undefined : args.splice(at, 2)[1];
  };
  const flag = (name) => {
    const at = args.indexOf(`--${name}`);
    if (at >= 0) args.splice(at, 1);
    return at >= 0;
  };
  if (mode === "upload") {
    const dir = path.resolve(option("dir") ?? fail("--dir is required"));
    const recorded = [];
    for (const name of readdirSync(dir).filter((entry) => /^stella-engine-[a-z0-9]+-[a-z0-9]+(\.exe|\.zip)?$/.test(entry))) {
      const info = JSON.parse(readFileSync(path.join(dir, `${name}.json`), "utf8"));
      const hash = await sha256(path.join(dir, name));
      if (readFileSync(path.join(dir, `${name}.sha256`), "utf8").trim().split(/\s+/)[0] !== hash) fail(`${name} doesn't match its .sha256`);
      if (!/^[0-9a-f]{12}$/.test(info.engineVersion ?? "")) fail(`${name}.json has no engineVersion`);
      const at = `${PREFIX}/${info.engineVersion}/${hash}`;
      put(`${at}/${name}`, path.join(dir, name), name.endsWith(".zip") ? "application/zip" : "application/octet-stream");
      put(`${at}/${name}.json`, path.join(dir, `${name}.json`), "application/json");
      recorded.push(`${info.platform}${name.endsWith(".zip") ? "-app" : ""}=${hash}`);
    }
    if (!recorded.length) fail(`no builds in ${dir}`);
    console.log(`record them with:\n  node scripts/local-engine-builds.mjs record ${recorded.join(" ")}`);
  } else if (mode === "record") {
    const commit = option("commit") ?? "HEAD";
    const { engineKeyOf } = await import("./lib/release-approval.mjs");
    const version = engineKeyOf(root, commit)?.slice(0, 12) ?? fail(`${commit} has no engine`);
    const target = path.join(root, BUILDS_FILE);
    const before = existsSync(target) ? JSON.parse(readFileSync(target, "utf8")) : {};
    const file = before.engineVersion === version ? before : { engineVersion: version, profile: "dist", features: "hermes", platforms: {} };
    const work = mkdtempSync(path.join(tmpdir(), "stella-engine-record-"));
    try {
      // A Mac's engine before its app, whatever order they came in.
      for (const pair of args.sort((a, b) => a.includes("-app=") - b.includes("-app="))) {
        const [, platform, app, hash] = /^((?:linux|darwin|win)-(?:x64|arm64))(-app)?=([0-9a-f]{64})$/.exec(pair) ?? fail(`bad build '${pair}'`);
        const name = app ? `stella-engine-${platform}.zip` : binaryName(platform);
        await fetchChecked(version, hash, name, work);
        await download(`${BASE}/${version}/${hash}/${name}.json`, path.join(work, "info.json"));
        const info = JSON.parse(readFileSync(path.join(work, "info.json"), "utf8"));
        if (info.engineVersion !== version || info.platform !== platform) fail(`${name} was built from engine ${info.engineVersion} for ${info.platform}, not ${version} for ${platform}`);
        if (app) {
          if (info.signed !== "developer-id") fail(`${name} isn't signed with Developer ID`);
          if (!file.platforms[platform]) fail(`record ${platform} itself before its app`);
          file.platforms[platform].app = { sha256: hash };
        } else {
          if (info.profile !== file.profile || info.features !== file.features) fail(`${name} was built as ${info.profile} with ${info.features}`);
          file.platforms[platform] = { sha256: hash, bytes: info.bytes, buildSeconds: info.buildSeconds, sha: info.sha, machine: info.machine, toolchain: info.toolchain };
        }
        rmSync(path.join(work, name), { force: true });
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
    writeFileSync(target, `${JSON.stringify(file, null, 2)}\n`);
    console.log(`${BUILDS_FILE}: engine ${version}, ${Object.keys(file.platforms).join(", ")}. Commit it with the engine change.`);
  } else if (mode === "fetch") {
    const platform = option("platform") ?? fail("--platform is required");
    const out = path.resolve(option("out") ?? fail("--out is required"));
    const source = option("file") ?? path.join(root, BUILDS_FILE);
    const app = flag("app");
    const file = JSON.parse(readFileSync(source, "utf8"));
    const build = recordedBuild(file, { version: file.engineVersion, profile: "dist", features: file.features }, platform);
    const hash = app ? build?.app?.sha256 : build?.sha256;
    if (!HEX.test(hash ?? "")) fail(`${source} records no ${platform}${app ? " app" : ""}`);
    const name = app ? `stella-engine-${platform}.zip` : binaryName(platform);
    mkdirSync(out, { recursive: true });
    await fetchChecked(file.engineVersion, hash, name, out);
    writeFileSync(path.join(out, `${name}.sha256`), `${hash}  ${name}\n`);
    const info = app
      ? { platform, engineVersion: file.engineVersion, signed: "developer-id", sha: build.sha }
      : { platform, profile: file.profile, features: file.features, engineVersion: file.engineVersion, bytes: build.bytes, buildSeconds: build.buildSeconds, sha: build.sha, machine: build.machine, toolchain: build.toolchain };
    writeFileSync(path.join(out, `${name}.json`), `${JSON.stringify(info)}\n`);
    console.log(`${name}: engine ${file.engineVersion}, built on ${build.machine ?? "our machine"} from ${build.sha}`);
  } else fail("usage: local-engine-builds.mjs upload|record|fetch (see the top of the file)");
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((error) => {
    console.error(`local-engine-builds: ${error.message}`);
    process.exitCode = 1;
  });
}