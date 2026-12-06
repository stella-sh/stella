import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SIGNER = path.join(repoRoot, "scripts", "app-release.ts");

export const APP_RELEASE_NOTES_REF = "refs/notes/stella-release";

const trailer = (message, name) => message.match(new RegExp(`^${name}: (\\S+)$`, "m"))?.[1] ?? null;

const runSigner = (args, input, env = process.env) => {
  const result = spawnSync("bun", [SIGNER, ...args], { cwd: repoRoot, input, encoding: "utf8", maxBuffer: 1 << 24, env });
  return { status: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
};

/**
 * The publisher's app release signer (scripts/app-release.ts under Bun), or null when no key is
 * configured and the namespace may publish unsigned. The key comes from STELLA_APP_RELEASE_SIGNING_KEY
 * or a key file; it never goes on a command line. A namespace that desktops pin a key for signs only
 * with that key, and a pinned key never signs another namespace.
 */
export const releaseSigner = ({ keyFile = "", required, namespace, log }) => {
  const fromEnv = Boolean(process.env.STELLA_APP_RELEASE_SIGNING_KEY?.trim());
  if (!keyFile && !fromEnv) {
    if (required) {
      throw new Error(
        `${namespace} needs a signed release: set STELLA_APP_RELEASE_SIGNING_KEY or pass --release-key <file>. Nothing was published.`,
      );
    }
    log(`Unsigned: no app release key (STELLA_APP_RELEASE_SIGNING_KEY or --release-key <file>); fine for ${namespace}, refused by installs whose release ratchet is engaged.`);
    return null;
  }
  if (keyFile) readFileSync(keyFile);
  const keyArgs = [...(keyFile ? ["--key-file", keyFile] : []), "--namespace", namespace];
  const pub = runSigner(["public", ...keyArgs]);
  if (pub.status !== 0) throw new Error(`The app release key is unusable: ${pub.stderr || pub.stdout}`);
  const publicKey = pub.stdout;
  log(`Signing as ${publicKey.split(":")[0]} (ed25519+mldsa65).`);
  const verifyEnv = { ...process.env, STELLA_APP_RELEASE_PUBLIC_KEY: "" };
  const opened = (checked, what) => {
    if (checked.status === 0) return JSON.parse(checked.stdout);
    if (checked.status === 2 || checked.status === 3) return { ok: false, ...JSON.parse(checked.stdout) };
    throw new Error(`Verifying ${what} failed: ${checked.stderr}`);
  };
  return {
    publicKey,
    sign(kind, fields) {
      const signed = runSigner(["sign", kind, ...keyArgs], JSON.stringify({ namespace, ...fields }));
      if (signed.status !== 0) throw new Error(`Signing the ${kind} release failed: ${signed.stderr || signed.stdout}`);
      return JSON.parse(signed.stdout);
    },
    verify(kind, envelope) {
      return opened(runSigner(["verify", kind, "--key", publicKey], JSON.stringify(envelope ?? null), verifyEnv), `the ${kind} release`);
    },
    verifyNote(text, branch) {
      return opened(runSigner(["note-verify", "--branch", branch, "--key", publicKey], text, verifyEnv), "the release note");
    },
    noteWith(existing, envelope, branch) {
      const merged = runSigner(["note-with", "--branch", branch], JSON.stringify({ existing, envelope }));
      if (merged.status !== 0) throw new Error(`Writing the release note failed: ${merged.stderr || merged.stdout}`);
      return merged.stdout;
    },
  };
};

const fetchNotes = (git, remote) => {
  const listed = git(["ls-remote", remote, APP_RELEASE_NOTES_REF]);
  if (listed.status !== 0) throw new Error(`Could not list ${APP_RELEASE_NOTES_REF}: ${listed.stderr.slice(-400)}`);
  if (!listed.stdout.trim()) {
    git(["update-ref", "-d", APP_RELEASE_NOTES_REF]);
    return;
  }
  const fetched = git(["fetch", "-q", "--no-tags", remote, `+${APP_RELEASE_NOTES_REF}:${APP_RELEASE_NOTES_REF}`]);
  if (fetched.status !== 0) throw new Error(`Could not fetch ${APP_RELEASE_NOTES_REF}: ${fetched.stderr.slice(-400)}`);
};

const readNote = (git, commit) => {
  if (git(["rev-parse", "--verify", "--quiet", APP_RELEASE_NOTES_REF]).status !== 0) return null;
  const listed = git(["notes", "--ref", APP_RELEASE_NOTES_REF, "list"]);
  if (listed.status !== 0) throw new Error(`Could not list the release notes: ${listed.stderr.slice(-300)}`);
  const oid = listed.stdout.split("\n").map((row) => row.trim().split(" ")).find(([, annotated]) => annotated === commit)?.[0];
  if (!oid) return null;
  const shown = git(["cat-file", "blob", oid]);
  if (shown.status !== 0) throw new Error(`Could not read the release note of ${commit}: ${shown.stderr.slice(-300)}`);
  return shown.stdout;
};

/**
 * <commit>'s app-source release statement for <branch> in the remote's refs/notes/stella-release,
 * verified under the signer's key against the commit, its tree, the branch and the namespace; null
 * when the note has no envelope for the branch. Throws when the note is there but doesn't verify.
 */
export const verifiedReleaseNote = ({ git, remote, commit, branch, namespace, signer }) => {
  const tree = git(["rev-parse", `${commit}^{tree}`]).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(tree)) throw new Error(`No tree for ${commit}.`);
  fetchNotes(git, remote);
  const text = readNote(git, commit);
  if (text === null) return null;
  const opened = signer.verifyNote(text, branch);
  if (!opened.ok && opened.reason === "none") return null;
  if (!opened.ok) throw new Error(`${commit.slice(0, 12)}'s release note doesn't verify (${opened.reason}${opened.detail ? `: ${opened.detail}` : ""}).`);
  const statement = opened.statement;
  const wrong = ["namespace", "branch", "commit", "tree"].filter(
    (field) => statement[field] !== { namespace, branch, commit, tree }[field],
  );
  if (wrong.length) throw new Error(`${commit.slice(0, 12)}'s release note names another ${wrong.join(", ")}.`);
  return { keyId: opened.keyId, statement };
};

/**
 * Makes sure <commit> carries a valid app-source release note for <branch> in the remote's
 * refs/notes/stella-release, signing it when missing or not valid here, and pushing the note before
 * anything points a branch at the commit. Other branches' envelopes in the note are kept. git(args,
 * input?) runs git in a repository holding <commit> with access to <remote>; it returns
 * { status, stdout, stderr }. Returns the statement (null when unsigned).
 */
export const ensureReleaseNote = ({ git, remote, commit, branch, namespace, signer, log }) => {
  const tree = git(["rev-parse", `${commit}^{tree}`]).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(tree)) throw new Error(`No tree for ${commit}.`);
  if (!signer) {
    log(`${commit.slice(0, 12)} is published without a release note (no key).`);
    return null;
  }
  try {
    const kept = verifiedReleaseNote({ git, remote, commit, branch, namespace, signer });
    if (kept) {
      log(`${commit.slice(0, 12)} already carries a valid release note for ${branch} (${kept.keyId}).`);
      return kept.statement;
    }
  } catch (error) {
    log(`${error instanceof Error ? error.message : String(error)} Signing it again.`);
  }
  const message = git(["log", "-1", "--format=%B", commit]).stdout;
  const release = trailer(message, "Stella-Release");
  const envelope = signer.sign("stella-app-source", {
    branch,
    commit,
    tree,
    source: trailer(message, "Stella-Source"),
    release: release && /^\d+$/.test(release) ? Number(release) : null,
  });
  for (let attempt = 1; ; attempt += 1) {
    const text = `${signer.noteWith(readNote(git, commit), envelope, branch)}\n`;
    const added = git(["notes", "--ref", APP_RELEASE_NOTES_REF, "add", "-f", "-F", "-", commit], text);
    if (added.status !== 0) throw new Error(`git notes add failed: ${added.stderr.slice(-400)}`);
    const pushed = git(["push", "-q", remote, `${APP_RELEASE_NOTES_REF}:${APP_RELEASE_NOTES_REF}`]);
    if (pushed.status === 0) break;
    if (attempt >= 4) throw new Error(`Could not push ${APP_RELEASE_NOTES_REF}: ${pushed.stderr.slice(-400)}`);
    fetchNotes(git, remote);
  }
  const signed = verifiedReleaseNote({ git, remote, commit, branch, namespace, signer });
  if (!signed) throw new Error(`${commit.slice(0, 12)}'s pushed release note isn't there.`);
  log(`Signed ${commit.slice(0, 12)} (${branch}) and pushed its release note.`);
  return signed.statement;
};