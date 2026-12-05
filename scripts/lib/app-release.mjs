import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SIGNER = path.join(repoRoot, "scripts", "app-release.ts");

export const APP_RELEASE_NOTES_REF = "refs/notes/stella-release";

const trailer = (message, name) => message.match(new RegExp(`^${name}: (\\S+)$`, "m"))?.[1] ?? null;

/**
 * The publisher's app release signer (scripts/app-release.ts under Bun), or null when no key is
 * configured and the namespace may publish unsigned. The key comes from STELLA_APP_RELEASE_SIGNING_KEY
 * or a key file; it never goes on a command line.
 */
export const releaseSigner = ({ keyFile = "", required, namespace, log }) => {
  const fromEnv = Boolean(process.env.STELLA_APP_RELEASE_SIGNING_KEY?.trim());
  if (!keyFile && !fromEnv) {
    if (required) {
      throw new Error(
        `${namespace} needs a signed release: set STELLA_APP_RELEASE_SIGNING_KEY or pass --release-key <file>. Nothing was published.`,
      );
    }
    log(`Unsigned: no app release key (STELLA_APP_RELEASE_SIGNING_KEY or --release-key <file>); fine for ${namespace}, refused by desktops whose release ratchet is engaged.`);
    return null;
  }
  if (keyFile) readFileSync(keyFile);
  const call = (args, input) => {
    const result = spawnSync("bun", [SIGNER, ...args, ...(keyFile ? ["--key-file", keyFile] : []), ...(required ? ["--pinned"] : [])], {
      cwd: repoRoot,
      input,
      encoding: "utf8",
      maxBuffer: 1 << 24,
    });
    return { status: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
  };
  const pub = call(["public"]);
  if (pub.status !== 0) throw new Error(`The app release key is unusable: ${pub.stderr || pub.stdout}`);
  const publicKey = pub.stdout;
  log(`Signing as ${publicKey.split(":")[0]} (ed25519+mldsa65).`);
  return {
    publicKey,
    sign(kind, fields) {
      const signed = call(["sign", kind], JSON.stringify(fields));
      if (signed.status !== 0) throw new Error(`Signing the ${kind} release failed: ${signed.stderr || signed.stdout}`);
      return JSON.parse(signed.stdout);
    },
    verify(kind, envelope) {
      const checked = spawnSync("bun", [SIGNER, "verify", kind, "--key", publicKey], {
        cwd: repoRoot,
        input: JSON.stringify(envelope ?? null),
        encoding: "utf8",
        env: { ...process.env, STELLA_APP_RELEASE_PUBLIC_KEY: "" },
      });
      if (checked.status === 0) return JSON.parse(checked.stdout);
      if (checked.status === 2) return { ok: false, reason: JSON.parse(checked.stdout).reason };
      throw new Error(`Verifying the ${kind} release failed: ${checked.stderr}`);
    },
  };
};

/**
 * Makes sure <commit> carries a valid app-source release note in the remote's
 * refs/notes/stella-release, signing it when missing or not valid for this branch, and pushing the
 * note before anything points a branch at the commit. git(args, input?) runs git in a repository
 * holding <commit> with access to <remote>; it returns { status, stdout, stderr }.
 */
export const ensureReleaseNote = ({ git, remote, commit, branch, namespace, signer, log }) => {
  const fetchNotes = () => {
    const fetched = git(["fetch", "-q", "--no-tags", remote, `+${APP_RELEASE_NOTES_REF}:${APP_RELEASE_NOTES_REF}`]);
    if (fetched.status === 0) return;
    if (/couldn't find remote ref/i.test(fetched.stderr)) {
      git(["update-ref", "-d", APP_RELEASE_NOTES_REF]);
      return;
    }
    throw new Error(`Could not fetch ${APP_RELEASE_NOTES_REF}: ${fetched.stderr.slice(-400)}`);
  };
  const tree = git(["rev-parse", `${commit}^{tree}`]).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(tree)) throw new Error(`No tree for ${commit}.`);
  fetchNotes();
  const existing = git(["notes", "--ref", APP_RELEASE_NOTES_REF, "show", commit]);
  if (existing.status === 0 && signer) {
    let envelope = null;
    try {
      envelope = JSON.parse(existing.stdout);
    } catch {}
    const opened = signer.verify("stella-app-source", envelope);
    if (opened.ok && opened.statement.commit === commit && opened.statement.tree === tree && opened.statement.branch === branch) {
      log(`${commit.slice(0, 12)} already carries a valid release note (${opened.keyId}).`);
      return "kept";
    }
  }
  if (!signer) {
    log(existing.status === 0 ? `${commit.slice(0, 12)} keeps its release note; not checked without a key.` : `${commit.slice(0, 12)} has no release note.`);
    return existing.status === 0 ? "kept" : "unsigned";
  }
  const message = git(["log", "-1", "--format=%B", commit]).stdout;
  const release = trailer(message, "Stella-Release");
  const envelope = signer.sign("stella-app-source", {
    namespace,
    branch,
    commit,
    tree,
    source: trailer(message, "Stella-Source"),
    release: release && /^\d+$/.test(release) ? Number(release) : null,
  });
  for (let attempt = 1; ; attempt += 1) {
    const added = git(["notes", "--ref", APP_RELEASE_NOTES_REF, "add", "-f", "-F", "-", commit], `${JSON.stringify(envelope)}\n`);
    if (added.status !== 0) throw new Error(`git notes add failed: ${added.stderr.slice(-400)}`);
    const pushed = git(["push", "-q", remote, `${APP_RELEASE_NOTES_REF}:${APP_RELEASE_NOTES_REF}`]);
    if (pushed.status === 0) break;
    if (attempt >= 4) throw new Error(`Could not push ${APP_RELEASE_NOTES_REF}: ${pushed.stderr.slice(-400)}`);
    fetchNotes();
  }
  log(`Signed ${commit.slice(0, 12)} (${branch}) and pushed its release note.`);
  return "signed";
};