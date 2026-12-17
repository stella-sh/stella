#!/usr/bin/env bun
// Copies an account's Artifacts fork into its share (app-source-share.ts): only what upstream doesn't have, as
// one bundle. Reads the fork only (fetch with a read token); never writes or deletes it, so the fork stays the way
// back. Then checks that a computer with only upstream gets every one of the fork's refs from the share.
//
//   bun scripts/app-source-share-migrate.ts --upstream <dir with upstream history> --fork <remote> \
//     --fork-token-file <file> --share <backend url> --share-token-file <file> [--upstream-branch rune]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ShareMirror } from "../packages/desktop-rune/main/services/app-source/share-mirror.ts";

const arg = (name: string, fallback?: string) => {
  const at = process.argv.indexOf(`--${name}`);
  const value = at > 0 ? process.argv[at + 1] : fallback;
  if (!value) throw new Error(`--${name} is required`);
  return value;
};
const upstreamDir = arg("upstream");
const forkRemote = arg("fork");
const forkToken = fs.readFileSync(arg("fork-token-file"), "utf8").trim();
const shareBase = arg("share");
const shareToken = fs.readFileSync(arg("share-token-file"), "utf8").trim();
const g = (cwd: string, args: string[], env: Record<string, string> = {}) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...env }, maxBuffer: 64 << 20 }).trim();
const upstreamBranch = arg("upstream-branch", "rune");
const upstream = async () => ({ remote: upstreamDir, env: {}, branch: upstreamBranch });
const log = (event: string, fields: Record<string, unknown>) => console.error(event, JSON.stringify(fields));

const work = fs.mkdtempSync(path.join(os.tmpdir(), "stella-share-migrate-"));
try {
  const repo = path.join(work, "copy.git");
  execFileSync("git", ["clone", "-q", "--bare", "--shared", upstreamDir, repo]);
  g(repo, ["fetch", "-q", upstreamDir, "+refs/heads/*:refs/remotes/stella-upstream/*", "+refs/notes/*:refs/notes/*"]);
  const auth = { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Bearer ${forkToken}`, GIT_CONFIG_KEY_1: "protocol.version", GIT_CONFIG_VALUE_1: "1" };
  g(repo, ["fetch", "-q", "--no-tags", forkRemote, "+refs/heads/*:refs/fork/heads/*", "+refs/tags/*:refs/fork/tags/*"], auth);
  const refs: Record<string, string> = {};
  for (const line of g(repo, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/fork/"]).split("\n")) {
    const [name, sha] = line.split(" ");
    if (name && sha) refs[`refs/${name.slice("refs/fork/".length)}`] = sha;
  }
  const owner = path.basename(forkRemote, ".git");
  const mirror = new ShareMirror({ owner, cwd: repo, commonDir: repo, baseUrl: shareBase, token: async () => shareToken, upstream, log });
  await mirror.copyFork(refs, ["refs/"], "migration");
  const manifest = await mirror.manifest();
  // A computer with only upstream history.
  const fresh = path.join(work, "fresh.git");
  execFileSync("git", ["clone", "-q", "--bare", "--shared", upstreamDir, fresh]);
  g(fresh, ["fetch", "-q", upstreamDir, "+refs/heads/*:refs/remotes/stella-upstream/*", "+refs/notes/*:refs/notes/*"]);
  const check = new ShareMirror({ owner, cwd: fresh, commonDir: fresh, baseUrl: shareBase, token: async () => shareToken, upstream, log });
  await check.sync();
  const got = g(fresh, ["--git-dir", check.dir, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags"]);
  const want = Object.entries(refs).map(([n, s]) => `${n} ${s}`).sort().join("\n");
  const same = got.split("\n").sort().join("\n") === want;
  g(fresh, ["--git-dir", check.dir, "fsck", "--connectivity-only", "--no-dangling"]);
  console.log(JSON.stringify({ refs: Object.keys(refs).length, gen: manifest.gen, bundleBytes: manifest.segments.reduce((s, x) => s + x.bytes, 0), reproduced: same }));
  if (!same) process.exitCode = 1;
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}