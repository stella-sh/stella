#!/usr/bin/env node
// Mints the approval a production desktop publication needs (scripts/lib/release-approval.mjs): an
// annotated tag `release-approval/<label>` on origin for one exact, reviewed source commit, recording
// its tree, its stella-engine pin and the upstream branch it goes to. publish-app-source.mjs and
// publish-app-bundle.mjs assemble refuse every production write without a matching approval.
//
//   node scripts/approve-release.mjs --release <n> --ref <commit> [--label <label>] [--branch rune|main]
//
// --release is the release number (the published commit's Stella-Release trailer); --label names the
// approval (default: the release number; a hotfix on the same number takes its own, e.g. 61f2).
// The commit must already be on origin (push the release-only branch first), its engine pin must name
// its own engine tree with every platform published, and an existing approval is never moved to
// another commit. Run it only once the release is reviewed and has its go.

import { spawnSync } from "node:child_process";
import { checkLine } from "./lib/desktop-release.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  APPROVAL_LABEL,
  APPROVAL_TAG_PREFIX,
  approvalMessage,
  engineKeyOf,
  enginePinProblems,
  hasElectronAt,
  publishedEngineProblems,
  requireApproval,
} from "./lib/release-approval.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name, fallback = "") => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const fail = (message) => {
  console.error(`[approve-release] ${message}`);
  process.exit(1);
};
const checked = (check) => {
  try {
    return check();
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
};
const git = (gitArgs, options = {}) => {
  const result = spawnSync("git", gitArgs, { cwd: repoRoot, encoding: "utf8", ...options });
  if (result.status !== 0) fail(`git ${gitArgs.join(" ")} exited ${result.status}: ${(result.stderr ?? "").trim().slice(-400)}`);
  return (result.stdout ?? "").trim();
};

const release = option("release") || fail("Pass --release <n>.");
if (!/^\d{1,6}$/.test(release)) fail(`--release must be a number, got ${release}`);
const label = option("label", release);
if (!APPROVAL_LABEL.test(label)) fail(`Bad --label ${label} (a release number, optionally followed by letters, digits, dots or dashes).`);
const ref = option("ref") || fail("Pass --ref <commit>: the exact reviewed source commit (never a moving branch you haven't reviewed).");
const source = git(["rev-parse", "--verify", `${ref}^{commit}`]);
const tree = git(["rev-parse", `${source}^{tree}`]);
const name = `${APPROVAL_TAG_PREFIX}${label}`;

if (option("branch", "rune") === "rune") checked(() => checkLine(source));
git(["fetch", "-q", "origin"]);
if (!git(["for-each-ref", "--contains", source, "--format=%(refname)", "refs/remotes/origin/"])) {
  fail(`${source.slice(0, 12)} is on no origin branch; push the release branch first.`);
}

const electron = hasElectronAt(repoRoot, source);
const branch = option("branch", electron ? "main" : "rune");
if (branch === "main" && !electron) fail("This tree has no Electron app: it can only be approved for the rune branch.");
if (!["main", "rune"].includes(branch)) fail(`Bad --branch ${branch}.`);

const launcher = JSON.parse(git(["show", `${source}:packages/desktop/launcher.json`]));
const engineTree = engineKeyOf(repoRoot, source);
const problems = enginePinProblems(launcher, engineTree);
if (!problems.length) problems.push(...(await publishedEngineProblems(launcher)));
if (problems.length) fail(`Not approvable:\n  ${problems.join("\n  ")}`);
const engine = launcher.stellaEngine?.version ?? null;

const existing = spawnSync("git", ["ls-remote", "--tags", "origin", `refs/tags/${name}`], { cwd: repoRoot, encoding: "utf8" });
if (existing.status !== 0) fail(`Could not read origin's tags: ${existing.stderr}`);
if (existing.stdout.trim()) {
  const record = checked(() => requireApproval({ cwd: repoRoot, label, source, tree, engine, branch, release }));
  console.log(`[approve-release] ${name} already approves ${source.slice(0, 12)} (tree ${record.tree.slice(0, 12)}, engine ${engine ?? "none"}, ${branch}).`);
  process.exit(0);
}

const env = {
  ...process.env,
  GIT_COMMITTER_NAME: "Stella",
  GIT_COMMITTER_EMAIL: "release@stella.sh",
};
const message = approvalMessage({ label, release, source, tree, engine, branch });
git(["tag", "-a", "-F", "-", name, source], { input: message, env });
const pushed = spawnSync("git", ["push", "-q", "origin", `refs/tags/${name}`], { cwd: repoRoot, encoding: "utf8", stdio: "inherit" });
git(["tag", "-d", name]);
if (pushed.status !== 0) fail(`Pushing ${name} failed; nothing is approved.`);
const record = checked(() => requireApproval({ cwd: repoRoot, label, source, tree, engine, branch, release }));
console.log(
  `[approve-release] ${name}: release ${record.release}, source ${source.slice(0, 12)}, tree ${tree.slice(0, 12)}, engine ${engine ?? "none"}, upstream ${branch}.`,
);
