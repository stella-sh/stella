// What a production desktop publication checks before it writes anything customers read: the app
// source (scripts/publish-app-source.mjs) and the app bundles' manifest (scripts/publish-app-bundle.mjs).
//
// Engine pin. packages/desktop/launcher.json pins the stella-engine build a launcher runs the source
// on. A build's version is the engine key of the source it was built from (the first 12 hex digits;
// engineKeyOf, which scripts/engine-version.mjs prints for .github/workflows/publish-rune-engine.yml):
// the git tree of every folder the engine compiles from this repo, packages/desktop-rune/engine and
// the ../p2p crate it links (Cargo.toml's stella-p2p path dependency). So the pin is right exactly
// when it names the key of the source it ships with; a p2p change is a new engine. A SHA-256 only proves the download is the build the
// pin names, not that it understands this source: a pin left on another engine tree (a stale pin
// after an engine change, or a pin for a different line's engine) is refused, as is a pin missing a
// platform. There is no "equivalent tree" escape: when only dependency metadata changed, publish the
// engine for the new tree (the workflow skips nothing it hasn't built) and pin that.
//
// Release approval. A production publication needs an approval minted for the exact source commit
// (scripts/approve-release.mjs): an annotated tag `release-approval/<label>` on origin whose target
// is that commit and whose message records the commit's tree, its engine pin and its upstream
// branch. A branch name, a release number or a file in the tree is not approval; the tag is a
// deliberate, reviewed act for one tree, and every other tree is refused.

import { spawnSync } from "node:child_process";

export const ENGINE_DIR = "packages/desktop-rune/engine";
/** The engine's in-repo path dependencies, beside ENGINE_DIR (engine/Cargo.toml). Each is part of the engine key. */
export const ENGINE_PATH_DEPS = ["packages/desktop-rune/p2p"];
/** Every folder the engine is built from: published verbatim and hashed into the engine key. */
export const ENGINE_SOURCE_DIRS = [ENGINE_DIR, ...ENGINE_PATH_DEPS];
export const ENGINE_PLATFORMS = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "win-x64", "win-arm64"];
export const ELECTRON_ENTRY = "packages/desktop/electron/start.mjs";
export const PRODUCTION_NAMESPACES = new Set(["stella-app-prod"]);
export const APPROVAL_TAG_PREFIX = "release-approval/";
export const APPROVAL_LABEL = /^[0-9]+[a-z0-9.-]*$/;

const git = (cwd, args, options = {}) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 26, ...options });
  return { ok: result.status === 0, out: (result.stdout ?? "").trim(), err: (result.stderr ?? "").trim() };
};

/**
 * `commit`'s engine key (full 40 hex; the build's version is its first 12), null when it has no
 * engine: a git tree holding the engine folder as `engine` and each path dependency by its folder
 * name (`p2p`), so it changes whenever any of them does. A source without the path dependencies
 * (before p2p existed) keys on the engine tree alone, the name its builds were published under.
 * `gitArgs` goes before each git command (["--git-dir", dir] for a bare repository). Writes the
 * small tree object into that repository (git mktree).
 */
export const engineKeyOf = (cwd, commit, gitArgs = []) => {
  const treeAt = (dir) => {
    const tree = git(cwd, [...gitArgs, "rev-parse", "--verify", "--quiet", `${commit}:${dir}`]);
    return tree.ok && /^[0-9a-f]{40}$/.test(tree.out) ? tree.out : null;
  };
  const engine = treeAt(ENGINE_DIR);
  if (!engine) return null;
  const deps = ENGINE_PATH_DEPS.map((dir) => [dir.slice(dir.lastIndexOf("/") + 1), treeAt(dir)]).filter(([, tree]) => tree);
  if (!deps.length) return engine;
  const entries = [["engine", engine], ...deps].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const made = git(cwd, [...gitArgs, "mktree"], { input: entries.map(([name, tree]) => `040000 tree ${tree}\t${name}\n`).join("") });
  if (!made.ok || !/^[0-9a-f]{40}$/.test(made.out)) throw new Error(`Could not compute the engine key of ${commit}: ${made.err.slice(-300)}`);
  return made.out;
};

/** The tree of `dir` at `commit` (null: none). */
export const treeAt = (cwd, commit, dir) => {
  const tree = git(cwd, ["rev-parse", "--verify", "--quiet", `${commit}:${dir}`]);
  return tree.ok && /^[0-9a-f]{40}$/.test(tree.out) ? tree.out : null;
};

/** Whether `commit`'s tree carries the Electron app (only those go to the upstream's `main`). */
export const hasElectronAt = (cwd, commit) => git(cwd, ["cat-file", "-e", `${commit}:${ELECTRON_ENTRY}`]).ok;

/**
 * Why launcher.json's stella-engine pin can't ship with a source whose engine tree is `engineTree`
 * (null when the source has none); empty when it can. `platforms` limits the per-platform check.
 */
export const enginePinProblems = (launcher, engineKey, { platforms = ENGINE_PLATFORMS } = {}) => {
  const pin = launcher?.stellaEngine;
  if (!pin?.version) return engineKey ? [`launcher.json pins no stella-engine build for this source's engine ${engineKey.slice(0, 12)}.`] : [];
  if (!engineKey) return [`launcher.json pins stella-engine ${pin.version}, but this source has no ${ENGINE_DIR}.`];
  const wanted = engineKey.slice(0, 12);
  if (pin.version !== wanted) {
    return [
      `launcher.json pins stella-engine ${pin.version}, but this source's engine key (${ENGINE_SOURCE_DIRS.join(" + ")}) is ${wanted}: ` +
        `publish the engine built from this tree (workflow "Publish Rune Engine") and pin it (node scripts/pin-rune-engine.mjs), ` +
        `or release the source the pinned build was made from.`,
    ];
  }
  const problems = [];
  for (const platform of platforms) {
    const asset = pin.assets?.[platform];
    if (!asset) {
      problems.push(`launcher.json's stella-engine ${pin.version} has no ${platform} build.`);
      continue;
    }
    if (typeof asset.url !== "string" || !asset.url.includes(`/${pin.version}/`)) {
      problems.push(`launcher.json's ${platform} stella-engine URL (${asset.url}) is not the ${pin.version} build.`);
    }
    if (!/^[0-9a-f]{64}$/.test(asset.sha256 ?? "")) problems.push(`launcher.json's ${platform} stella-engine has no sha256.`);
  }
  return problems;
};

/** Why the published build's manifest disagrees with the pin (each pinned asset's sha256 against the build's own manifest.json). */
export const publishedEngineProblems = async (launcher) => {
  const pin = launcher?.stellaEngine;
  if (!pin?.version) return [];
  const first = Object.values(pin.assets ?? {})[0];
  if (!first?.url) return [`launcher.json's stella-engine ${pin.version} names no download.`];
  const manifestUrl = `${first.url.slice(0, first.url.lastIndexOf("/"))}/manifest.json`;
  const response = await fetch(manifestUrl, { signal: AbortSignal.timeout(30_000) }).catch((error) => ({ ok: false, status: error.message }));
  if (!response.ok) return [`Could not read the published stella-engine manifest ${manifestUrl} (${response.status}).`];
  const manifest = await response.json();
  if (manifest.version !== pin.version) return [`${manifestUrl} is for ${manifest.version}, not ${pin.version}.`];
  const problems = [];
  for (const [platform, asset] of Object.entries(pin.assets ?? {})) {
    const published = manifest.assets?.[platform];
    if (!published) problems.push(`The published stella-engine ${pin.version} has no ${platform} build.`);
    else if (published.sha256 !== asset.sha256 || published.url !== asset.url) {
      problems.push(`launcher.json's ${platform} stella-engine differs from the published ${pin.version} build.`);
    }
  }
  return problems;
};

/** The approval tag's message: a line for people, then one `Key: value` per recorded fact. */
export const approvalMessage = ({ label, release, source, tree, engine, branch }) =>
  [
    `Stella release approval ${label}`,
    "",
    `Stella-Approval-Release: ${release}`,
    `Stella-Approval-Source: ${source}`,
    `Stella-Approval-Tree: ${tree}`,
    `Stella-Approval-Engine: ${engine ?? "none"}`,
    `Stella-Approval-Branch: ${branch}`,
    "",
  ].join("\n");

const parseApproval = (text) => {
  const field = (name) => text.match(new RegExp(`^Stella-Approval-${name}: (\\S+)$`, "m"))?.[1] ?? null;
  const record = {
    release: field("Release"),
    source: field("Source"),
    tree: field("Tree"),
    engine: field("Engine"),
    branch: field("Branch"),
  };
  if (record.engine === "none") record.engine = null;
  return record;
};

/** The approval tags on `remote`: tag name → the commit each one approves. */
const remoteApprovals = (cwd, remote) => {
  const listed = git(cwd, ["ls-remote", "--tags", remote, `refs/tags/${APPROVAL_TAG_PREFIX}*`]);
  if (!listed.ok) throw new Error(`Could not list the release approvals on ${remote}: ${listed.err.slice(-400)}`);
  const tags = new Map();
  for (const line of listed.out.split("\n").filter(Boolean)) {
    const [sha, ref] = line.split(/\s+/);
    if (ref.endsWith("^{}")) tags.set(ref.slice("refs/tags/".length, -3), { ...tags.get(ref.slice("refs/tags/".length, -3)), commit: sha });
    else tags.set(ref.slice("refs/tags/".length), { ...tags.get(ref.slice("refs/tags/".length)), object: sha });
  }
  return tags;
};

/**
 * The approval on `remote` for `source` (a full commit sha): the tag `release-approval/<label>`
 * when `label` is given, else the one tag whose target is `source`. Checks that it is an annotated
 * tag pointing at `source`, that the tree it records is that commit's, and that its record matches
 * what is being published: `tree`, `engine` (launcher.json's pin, null when none), `branch` and
 * `release` (each checked when given). Returns the record, or throws with what is wrong.
 */
export const requireApproval = ({ cwd, remote = "origin", label, source, tree, engine, branch, release }) => {
  if (label && !APPROVAL_LABEL.test(label)) throw new Error(`Bad approval label ${label}.`);
  const tags = remoteApprovals(cwd, remote);
  const candidates = label
    ? [`${APPROVAL_TAG_PREFIX}${label}`].filter((name) => tags.has(name))
    : [...tags].filter(([, tag]) => tag.commit === source).map(([name]) => name);
  if (!candidates.length) {
    throw new Error(
      label
        ? `${remote} has no release approval ${APPROVAL_TAG_PREFIX}${label}. Mint it for the reviewed commit with scripts/approve-release.mjs.`
        : `No release approval on ${remote} names ${source.slice(0, 12)}: production publishes only a commit approved with scripts/approve-release.mjs.`,
    );
  }
  if (candidates.length > 1) throw new Error(`Several approvals name ${source.slice(0, 12)} (${candidates.join(", ")}); pass the one to use.`);
  const name = candidates[0];
  const tag = tags.get(name);
  if (!tag.commit || tag.commit === tag.object) throw new Error(`${name} is not an annotated approval tag.`);
  if (tag.commit !== source) throw new Error(`${name} approves ${tag.commit.slice(0, 12)}, not ${source.slice(0, 12)}.`);
  // Read the tag object itself from the remote (never a local tag of the same name).
  const scratchRef = `refs/stella-approval-check/${name}`;
  const shallow = git(cwd, ["rev-parse", "--is-shallow-repository"]).out === "true";
  const fetched = git(cwd, ["fetch", "-q", "--no-tags", ...(shallow ? ["--depth=1"] : []), remote, `+refs/tags/${name}:${scratchRef}`]);
  if (!fetched.ok) throw new Error(`Could not fetch ${name} from ${remote}: ${fetched.err.slice(-400)}`);
  try {
    if (git(cwd, ["rev-parse", scratchRef]).out !== tag.object) throw new Error(`${name} moved while it was read.`);
    const body = git(cwd, ["cat-file", "tag", scratchRef]);
    if (!body.ok) throw new Error(`${name} is not an annotated tag.`);
    const record = parseApproval(body.out);
    if (!body.out.startsWith(`object ${source}\ntype commit\n`) || record.source !== source) {
      throw new Error(`${name} does not record ${source.slice(0, 12)}.`);
    }
    const actualTree = git(cwd, ["rev-parse", `${scratchRef}^{tree}`]).out;
    if (record.tree !== actualTree) throw new Error(`${name} records tree ${String(record.tree).slice(0, 12)}, but its commit's tree is ${actualTree.slice(0, 12)}.`);
    if (tree && record.tree !== tree) throw new Error(`${name} approved tree ${String(record.tree).slice(0, 12)}, not ${tree.slice(0, 12)}.`);
    if (engine !== undefined && record.engine !== (engine ?? null)) {
      throw new Error(`${name} approved stella-engine ${record.engine ?? "none"}, but this publishes ${engine ?? "none"}.`);
    }
    if (branch && record.branch !== branch) throw new Error(`${name} approved the upstream ${record.branch} branch, not ${branch}.`);
    if (release && record.release !== String(release)) throw new Error(`${name} approved release ${record.release}, not ${release}.`);
    return { name, label: name.slice(APPROVAL_TAG_PREFIX.length), ...record };
  } finally {
    git(cwd, ["update-ref", "-d", scratchRef]);
  }
};
