import { spawnSync } from "node:child_process";

export const ENGINE_DIR = "packages/desktop-rune/engine";
export const ENGINE_PATH_DEPS = ["packages/desktop-rune/p2p"];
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

export const treeAt = (cwd, commit, dir) => {
  const tree = git(cwd, ["rev-parse", "--verify", "--quiet", `${commit}:${dir}`]);
  return tree.ok && /^[0-9a-f]{40}$/.test(tree.out) ? tree.out : null;
};

export const hasElectronAt = (cwd, commit) => git(cwd, ["cat-file", "-e", `${commit}:${ELECTRON_ENTRY}`]).ok;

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
