// #105 rehearsal pieces (Pillar 5): what the aged-transition, custom-fallback and skip-five legs need beyond a staged
// candidate. Everything here is local and signed with keys made for the run (never the release keys, never prod R2):
//  - rehearsal keys: an app release key (ed25519+mldsa65, scripts/app-release.ts keygen) for the candidate's finished
//    bundles, and a launcher release key (Ed25519 + ML-DSA-65 seed, as scripts/sign-launcher-release.ts takes it);
//  - the launcher a pre-#105 install runs: the last C source (launcher/linux/stella-launcher.c before the Rust
//    supervisor replaced it) built with the rehearsal launcher key, so it accepts a staged launcher/stable signed with it;
//  - a local release line: the candidate (and releases after it, made from it) published with the release's own
//    scripts/publish-app-source.mjs onto a local copy of the real upstream's rune, so installs take it by fast-forward;
//  - each release's finished bundle (publish-app-bundle.mjs build), its manifest signed as the release task signs it
//    (stella-app-bundle: commit, tree, generation, platform sha256), served by the stand-in beside a moving channel
//    manifest (app-bundle-rune.json);
//  - a staging launcher/stable (VERSION, SHA256SUMS, SHA256SUMS.hybrid.sig, the binary) signed with
//    scripts/sign-launcher-release.ts.
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { closeSync, openSync } from "node:fs";
import { hostFreeEnv, must, sh } from "./rig.ts";
import { fileUrl } from "./upstream.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../..");
/** The namespace the rehearsal's own releases are signed for: the release keys pin stella-app-prod, and a rehearsal
 *  key may sign only for a namespace no key is pinned to (scripts/app-release.ts). Installs find it the way real ones
 *  find theirs: the stand-in's bootstrap offers the upstream in this namespace with a manifest in it (lib/standin.ts),
 *  and the launcher records it in app-release-state. No namespace is ever set through the environment. */
export const RV_NAMESPACE = "stella-app-rvtest";
const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

export type Keys = {
  appKeyFile: string;
  /** <keyId>:<base64>, as STELLA_APP_RELEASE_PUBLIC_KEY takes it. */
  appPublic: string;
  launcherPem: string;
  launcherSeed: string;
  /** Raw Ed25519 public key, base64 (STELLA_LINUX_UPDATE_PUBLIC_KEY). */
  launcherEd25519: string;
  /** ed25519+mldsa65 public key, base64 (STELLA_LAUNCHER_RELEASE_PUBLIC_KEY). */
  launcherHybrid: string;
};

export async function rehearsalKeys(dir: string): Promise<Keys> {
  mkdirSync(dir, { recursive: true });
  const appKeyFile = path.join(dir, "app-release.key");
  if (!existsSync(appKeyFile)) must("bun", [path.join(REPO, "scripts/app-release.ts"), "keygen", "--key-id", "rv-rehearsal", "--out", appKeyFile], { cwd: REPO });
  const { releaseSigner } = await import(pathToFileURL(path.join(REPO, "scripts/lib/app-release.mjs")).href);
  const appPublic = String(releaseSigner({ keyFile: appKeyFile, required: true, namespace: RV_NAMESPACE, log: () => {} }).publicKey).trim();
  const pemFile = path.join(dir, "launcher-ed25519.pem");
  const seedFile = path.join(dir, "launcher-mldsa65.seed");
  if (!existsSync(pemFile)) {
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(pemFile, privateKey.export({ format: "pem", type: "pkcs8" }) as string, { mode: 0o600 });
    writeFileSync(seedFile, randomBytes(32).toString("base64"), { mode: 0o600 });
  }
  const launcherPem = readFileSync(pemFile, "utf8");
  const launcherSeed = readFileSync(seedFile, "utf8").trim();
  const { createPrivateKey, createPublicKey } = await import("node:crypto");
  const spki = createPublicKey(createPrivateKey(launcherPem)).export({ format: "der", type: "spki" }) as Buffer;
  const launcherEd25519 = spki.subarray(spki.length - 32).toString("base64");
  const { hybridPublicKey } = await import(pathToFileURL(path.join(REPO, "packages/contracts/pq-hybrid.ts")).href);
  const der = createPrivateKey(launcherPem).export({ format: "der", type: "pkcs8" }) as Buffer;
  const secret = new Uint8Array([...der.subarray(der.length - 32), ...Buffer.from(launcherSeed, "base64")]);
  const launcherHybrid = Buffer.from(hybridPublicKey("ed25519+mldsa65", secret)).toString("base64");
  secret.fill(0);
  return { appKeyFile, appPublic, launcherPem, launcherSeed, launcherEd25519, launcherHybrid };
}

/** `<file> --version`, or 0. */
export function launcherVersion(file: string) {
  const r = sh(file, ["--version"], { timeoutMs: 20_000 });
  return Number.parseInt(r.stdout.trim().split("\n").pop() ?? "", 10) || 0;
}

/** Whether `file` is the one Rust supervisor (#105, launcher/supervisor) rather than a C launcher. */
export function isSupervisor(file: string) {
  return launcherVersion(file) >= 305 && readFileSync(file).includes(Buffer.from("rust supervisor"));
}

/** This computer's app bundle platform key, as launchers and publish-app-bundle.mjs name it. */
export function platformKey(platform: NodeJS.Platform = process.platform, arch: string = process.arch) {
  const cpu = arch === "arm64" ? "arm64" : "x64";
  return platform === "darwin" ? `darwin-${cpu}` : platform === "win32" ? `win-${cpu}` : `linux-${cpu}`;
}

/** The newest commit whose tree still has the C launcher (the parent of the one that retired it). */
export function lastCSource(repo = REPO) {
  // First-parent history, so the merge that brought the Rust supervisor in counts as the retirement and its first
  // parent (with every C fix made on master until then) is the last C source.
  const gone = sh("git", ["-C", repo, "log", "-1", "--first-parent", "-m", "--diff-filter=D", "--format=%H", "--", "launcher/linux/stella-launcher.c"]).stdout.trim();
  if (gone) return must("git", ["-C", repo, "rev-parse", `${gone}^1`]).trim();
  return must("git", ["-C", repo, "rev-parse", "HEAD"]).trim();
}

/**
 * Builds the C launcher from `ref` (launcher/linux + launcher/common as they were there) with the rehearsal launcher
 * key baked in, unpublished (so the app it starts honours the rehearsal's test settings, as any local build does).
 */
export function buildCLauncher(ref: string, out: string, keys: Keys, version: number, log: (s: string) => void) {
  if (existsSync(out) && launcherVersion(out) === version) return out;
  const src = path.join(path.dirname(out), `c-launcher-src-${ref.slice(0, 12)}`);
  rmSync(src, { recursive: true, force: true });
  mkdirSync(src, { recursive: true });
  must("bash", ["-c", `git -C "$1" archive "$2" launcher/linux launcher/common | tar -x -C "$3"`, "_", REPO, ref, src]);
  const r = sh("bash", [path.join(src, "launcher/linux/build.sh")], {
    cwd: path.join(src, "launcher/linux"),
    env: { ...hostFreeEnv(), STELLA_LAUNCHER_VERSION: String(version), STELLA_LAUNCHER_PUBLISHED: "0", STELLA_LINUX_UPDATE_PUBLIC_KEY: keys.launcherEd25519, STELLA_LAUNCHER_RELEASE_PUBLIC_KEY: keys.launcherHybrid },
    timeoutMs: 15 * 60_000,
  });
  if (r.code !== 0) throw new Error(`building the C launcher from ${ref.slice(0, 12)} failed: ${(r.stderr || r.stdout).slice(-800)}`);
  copyFileSync(path.join(src, "launcher/linux/build/stella-launcher"), out);
  chmodSync(out, 0o755);
  rmSync(src, { recursive: true, force: true });
  log(`old launcher: C ${version} built from ${ref.slice(0, 12)} (launcher/linux/stella-launcher.c) with the rehearsal launcher key`);
  return out;
}

/** A launcher/stable the C launcher's updater reads: VERSION, SHA256SUMS, SHA256SUMS.hybrid.sig, the binary. */
export function stageLauncherRelease(dir: string, binary: string, version: number, keys: Keys) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const name = "stella-launcher-linux-x64";
  copyFileSync(binary, path.join(dir, name));
  writeFileSync(path.join(dir, "VERSION"), `${version}\n`);
  writeFileSync(path.join(dir, "SHA256SUMS"), `${sha256(path.join(dir, name))}  ${name}\n`);
  const r = sh("bun", [path.join(REPO, "scripts/sign-launcher-release.ts"), "--dir", dir, "--expect-public", keys.launcherHybrid], {
    cwd: REPO,
    env: { ...hostFreeEnv(), LAUNCHER_RELEASE_ED25519_KEY: keys.launcherPem, LAUNCHER_RELEASE_MLDSA65_SEED: keys.launcherSeed },
  });
  if (r.code !== 0) throw new Error(`sign-launcher-release.ts failed: ${(r.stderr || r.stdout).slice(-600)}`);
  return r.stdout.trim();
}

export type LocalRelease = { name: string; n: string; commit: string; source: string };

/**
 * A local release line on the real upstream: `cand.git` starts as a copy of the mirror's rune, and each release is
 * published onto it with scripts/publish-app-source.mjs (the release's own publisher: same tree rules, same
 * Stella-Source / Stella-Release trailers), from `sourceRef` and from commits made on top of it in a scratch clone.
 */
export function localReleaseLine(opts: {
  mirror: string;
  work: string;
  sourceRef: string;
  /** The candidate when it is already published (staged, or made by an earlier call): the line continues on it, from
   *  its source (sourceRef), and it isn't published again. */
  candidateCommit?: string;
  candidateGit?: string;
  release: string;
  keys: Keys;
  /** Releases after the candidate: a name, its release number and an edit made on top of the previous source. */
  next: { name: string; n: string; edit: (tree: string) => void }[];
  /** A local engine build this line pins (launcher.json), committed on top of the source before anything publishes. */
  enginePin?: { version: string; edit: (launcherJson: Record<string, any>) => void };
  log: (s: string) => void;
}): { git: string; releases: LocalRelease[] } {
  const git = path.join(opts.work, "cand.git");
  const src = path.join(opts.work, "cand-src");
  rmSync(git, { recursive: true, force: true });
  rmSync(src, { recursive: true, force: true });
  must("git", ["init", "-q", "--bare", git]);
  writeFileSync(path.join(git, "objects/info/alternates"), [opts.mirror, ...(opts.candidateGit && opts.candidateGit !== opts.mirror ? [opts.candidateGit] : [])].map((g) => `${path.join(g, "objects")}\n`).join(""));
  must("git", ["--git-dir", git, "update-ref", "refs/heads/rune", opts.candidateCommit ?? must("git", ["--git-dir", opts.mirror, "rev-parse", "refs/heads/rune"]).trim()]);
  const main = sh("git", ["--git-dir", opts.mirror, "rev-parse", "--verify", "--quiet", "refs/heads/main"]).stdout.trim();
  if (main) must("git", ["--git-dir", git, "update-ref", "refs/heads/main", main]);
  // A candidate made by an earlier call keeps its release note: without it, its bundle gets a generation later than the
  // next release's, which installs then refuse as a rollback.
  const notes = opts.candidateCommit && opts.candidateGit && opts.candidateGit !== opts.mirror ? sh("git", ["--git-dir", opts.candidateGit, "rev-parse", "--verify", "--quiet", "refs/notes/stella-release"]).stdout.trim() : "";
  if (notes) must("git", ["--git-dir", git, "update-ref", "refs/notes/stella-release", notes]);
  must("git", ["clone", "-q", "--no-checkout", REPO, src]);
  must("git", ["-C", src, "checkout", "-q", "-B", "rv-release", opts.sourceRef]);
  const id = ["-c", "user.name=Stella", "-c", "user.email=release@stella.sh"];
  if (opts.enginePin) {
    const file = path.join(src, "packages", "desktop", "launcher.json");
    const json = JSON.parse(readFileSync(file, "utf8"));
    opts.enginePin.edit(json);
    writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
    must("git", ["-C", src, ...id, "commit", "-qam", `rehearsal: pin stella-engine ${opts.enginePin.version} (a local build)`]);
  }
  const out: LocalRelease[] = [];
  const publish = (name: string, n: string) => {
    const ref = must("git", ["-C", src, "rev-parse", "HEAD"]).trim();
    const r = sh("node", [path.join(src, "scripts/publish-app-source.mjs"), "--namespace", "stella-app-rvtest", "--remote", fileUrl(git), "--branch", "rune", "--ref", ref, "--release", n, "--release-key", opts.keys.appKeyFile], { cwd: src, env: { ...hostFreeEnv(), STELLA_APP_RELEASE_SIGNING_KEY: "" }, timeoutMs: 20 * 60_000 });
    if (r.code !== 0) throw new Error(`publish-app-source.mjs for ${name} failed: ${(r.stderr || r.stdout).slice(-1200)}`);
    const commit = must("git", ["--git-dir", git, "rev-parse", "refs/heads/rune"]).trim();
    out.push({ name, n, commit, source: ref });
    opts.log(`local release ${name} (#${n}): ${commit.slice(0, 12)} from source ${ref.slice(0, 12)}`);
  };
  // publish-app-source runs from the source checkout it publishes (its repoRoot), so it needs that tree's packages.
  must("git", ["-C", src, "checkout", "-q", "rv-release"]);
  must("node", ["scripts/deps.mjs", "desktop"], { cwd: src, timeoutMs: 20 * 60_000 });
  if (opts.candidateCommit) out.push({ name: "candidate", n: opts.release, commit: opts.candidateCommit, source: must("git", ["-C", src, "rev-parse", "HEAD"]).trim() });
  else publish("candidate", opts.release);
  for (const step of opts.next) {
    step.edit(src);
    must("git", ["-C", src, ...id, "commit", "-qam", `rehearsal ${step.name}`]);
    publish(step.name, step.n);
  }
  // The line ends where it started: installs see each release only when the scenario serves it.
  return { git, releases: out };
}

/** The issuedAt of `commit`'s release note in `git` (refs/notes/stella-release), or null. */
function noteIssuedAt(git: string, commit: string): number | null {
  const note = sh("git", ["--git-dir", git, "notes", "--ref=stella-release", "show", commit]);
  if (note.code !== 0) return null;
  try {
    const envelope = JSON.parse(note.stdout.trim()) as { statement?: string };
    const issuedAt = (JSON.parse(Buffer.from(envelope.statement ?? "", "base64url").toString("utf8")) as { issuedAt?: unknown }).issuedAt;
    return typeof issuedAt === "number" && Number.isSafeInteger(issuedAt) && issuedAt > 0 ? issuedAt : null;
  } catch {
    return null;
  }
}

/**
 * The finished bundle of `commit` (publish-app-bundle.mjs build from the local line; --unpinned when the tree's
 * launcher.json engine pin isn't built for its engine source yet), its manifest signed with the rehearsal key at
 * `generation`, under <files>/app-bundles/${RV_NAMESPACE}/<commit>/.
 */
export function buildSignedBundle(opts: { commit: string; git: string; work: string; files: string; filesUrl: string; keys: Keys; generation: number; unpinned: boolean; log: (s: string) => void; logFile: string }) {
  const out = path.join(opts.work, "bundles");
  const PLATFORM = platformKey();
  const entryFile = path.join(out, opts.commit, `app-${PLATFORM}.json`);
  const t0 = Date.now();
  if (!existsSync(entryFile)) {
    const env: Record<string, string | undefined> = hostFreeEnv();
    for (const k of ["CLOUDFLARE_API_TOKEN", "NODE_ENV", "STELLA_APP_RELEASE_SIGNING_KEY"]) delete env[k];
    const r = sh("node", [path.join(REPO, "scripts/publish-app-bundle.mjs"), "build", "--namespace", "stella-app-rvtest", "--branch", "rune", "--commit", opts.commit, "--source", fileUrl(opts.git), "--backend", process.env.RV_BACKEND || "https://stella-v2-cloud-builder-prod.fromyou.workers.dev", "--out", out, ...(opts.unpinned ? ["--unpinned"] : [])], { cwd: REPO, env, timeoutMs: 40 * 60_000 });
    writeFileSync(opts.logFile, r.stdout + r.stderr);
    if (r.code !== 0 || !existsSync(entryFile)) throw new Error(`publish-app-bundle.mjs build of ${opts.commit.slice(0, 12)} failed: ${(r.stderr || r.stdout).trim().split("\n").slice(-4).join(" | ")}`);
  }
  const entry = JSON.parse(readFileSync(entryFile, "utf8")) as Record<string, unknown> & { file: string; sha256: string; bytes: number };
  const dir = path.join(opts.files, "app-bundles", RV_NAMESPACE, opts.commit);
  mkdirSync(dir, { recursive: true });
  const archive = path.join(dir, entry.file);
  if (!existsSync(archive)) copyFileSync(path.join(out, opts.commit, entry.file), archive);
  const tree = must("git", ["--git-dir", opts.git, "rev-parse", `${opts.commit}^{tree}`]).trim();
  // As publish-app-bundle.mjs signs a published bundle: its generation is the commit's release note issuedAt (the one
  // generation of that commit on the branch), so the git path and the bundle path ratchet on the same numbers. A commit
  // with no note (none published here) takes `generation`.
  const generation = noteIssuedAt(opts.git, opts.commit) ?? opts.generation;
  const history = historyPack(opts.git, opts.commit, dir, `${opts.filesUrl}/app-bundles/${RV_NAMESPACE}/${opts.commit}`);
  // Absolute, as published manifests carry it: the channel's copy (app-bundle-rune.json) sits one folder up.
  const platform = { file: entry.file, url: `${opts.filesUrl}/app-bundles/${RV_NAMESPACE}/${opts.commit}/${entry.file}`, sha256: sha256(archive), bytes: statSync(archive).size, complete: true, ...(entry.engine ? { engine: entry.engine } : {}), ...(entry.files ? { files: entry.files } : {}) };
  const signed = sh("bun", [path.join(REPO, "scripts/app-release.ts"), "sign", "stella-app-bundle", "--key-file", opts.keys.appKeyFile, "--namespace", RV_NAMESPACE], {
    cwd: REPO,
    input: JSON.stringify({ namespace: RV_NAMESPACE, branch: "rune", commit: opts.commit, tree, source: { issuedAt: generation }, platforms: { [PLATFORM]: { sha256: platform.sha256, ...(platform.engine ? { engine: platform.engine } : {}) } }, history: { sha256: history.sha256 } }),
  });
  if (signed.code !== 0) throw new Error(`signing the bundle manifest of ${opts.commit.slice(0, 12)} failed: ${signed.stderr || signed.stdout}`);
  const manifest = { format: 1, complete: true, commit: opts.commit, history, platforms: { [PLATFORM]: platform }, release: JSON.parse(signed.stdout) };
  writeFileSync(path.join(dir, "app-bundle.json"), JSON.stringify(manifest, null, 2));
  opts.log(`bundle ${opts.commit.slice(0, 12)}: ${(platform.bytes / 1e6).toFixed(1)} MB complete, signed (generation ${generation}${generation === opts.generation ? "" : ", its release note's"})${Date.now() - t0 > 2000 ? `, built in ${((Date.now() - t0) / 1000).toFixed(0)}s` : ""}`);
  return { manifestRel: `app-bundles/${RV_NAMESPACE}/${opts.commit}/app-bundle.json`, manifest };
}

/** `commit`'s whole history as one pack beside its bundle (history-<sha256>.pack and history.json), as
 *  publish-app-bundle.mjs publishes it: a fresh slot install's source syncer builds the checkout from it. */
function historyPack(git: string, commit: string, dir: string, url: string) {
  const json = path.join(dir, "history.json");
  if (existsSync(json)) return JSON.parse(readFileSync(json, "utf8")) as { file: string; url: string; sha256: string; bytes: number };
  const staged = path.join(dir, "history.pack.tmp");
  const fd = openSync(staged, "w");
  try {
    const packed = spawnSync("git", ["--git-dir", git, "pack-objects", "--revs", "--stdout", "-q"], { input: `${commit}\n`, stdio: ["pipe", fd, "pipe"], maxBuffer: 1 << 26 });
    if (packed.status !== 0) throw new Error(`git pack-objects for ${commit.slice(0, 12)} exited ${packed.status}: ${String(packed.stderr ?? "").slice(-400)}`);
  } finally {
    closeSync(fd);
  }
  const digest = sha256(staged);
  const file = `history-${digest.slice(0, 16)}.pack`;
  copyFileSync(staged, path.join(dir, file));
  rmSync(staged, { force: true });
  const entry = { file, url: `${url}/${file}`, sha256: digest, bytes: statSync(path.join(dir, file)).size };
  writeFileSync(json, `${JSON.stringify(entry, null, 2)}\n`);
  return entry;
}

/** The channel's manifest URL: what the stand-in's bootstrap offers a #105 fresh install (as prod's offers its channel).
 *  Not an environment override, which every launcher in the install would take, the old C one's first install too. */
export function channelManifestUrl(standinUrl: string) {
  return `${standinUrl}/rv/files/app-bundles/${RV_NAMESPACE}/app-bundle-rune.json`;
}

/** Moves the channel: <files>/app-bundles/${RV_NAMESPACE}/app-bundle-rune.json becomes `commit`'s manifest. */
export function publishChannel(files: string, commit: string) {
  const ns = path.join(files, "app-bundles", RV_NAMESPACE);
  copyFileSync(path.join(ns, commit, "app-bundle.json"), path.join(ns, "app-bundle-rune.json"));
}

/** What a rehearsal install's environment needs to trust and download the rehearsal's releases (test overrides only:
 *  its key and where its files are). Never a namespace: the install finds stella-app-rvtest through its bootstrap. */
export function rehearsalEnv(keys: Keys, standinUrl: string): Record<string, string> {
  return {
    STELLA_APP_RELEASE_PUBLIC_KEY: keys.appPublic,
    STELLA_APP_BUNDLES_URL: `${standinUrl}/rv/files/app-bundles`,
    STELLA_LAUNCHER_UPDATE_URL: `${standinUrl}/rv/files/launcher/stable`,
    STELLA_LAUNCHER_UPDATE_DELAY_SECONDS: "0",
  };
}

/** Untidy state a long-lived checkout really carries: a 0-byte packed-refs.lock, an edited tracked file, a stray. */
/** `what`: "lock" (what a killed git leaves, which a pre-#105 launcher starts over), "tree" (an edit and a stray, which
 *  a pre-#105 launcher refuses to start until the person accepts them, making the install customized; a #105
 *  supervisor starts over them and the source syncer sets them aside), or both. */
export function makeUntidy(app: string, what: "lock" | "tree" | "all" = "all") {
  if (what !== "tree") writeFileSync(path.join(app, ".git", "packed-refs.lock"), "");
  if (what === "lock") return { lock: ".git/packed-refs.lock", edited: "README.md", stray: "stray-notes-rv.txt" };
  const readme = path.join(app, "README.md");
  writeFileSync(readme, `${readFileSync(readme, "utf8")}\nlocal edit nobody committed (release-verify)\n`);
  writeFileSync(path.join(app, "stray-notes-rv.txt"), "a stray file someone left here (release-verify)\n");
  return { lock: ".git/packed-refs.lock", edited: "README.md", stray: "stray-notes-rv.txt" };
}