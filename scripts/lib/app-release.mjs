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
    /** <branch>'s envelope in a release note, verified under this key or any key desktops pin for the namespace. */
    verifyNoteAnyPinned(text, branch) {
      return opened(runSigner(["note-verify", "--branch", branch, "--key", publicKey, "--pinned-for", namespace], text, verifyEnv), "a release note");
    },
    /** Like verifyNoteAnyPinned, also accepting keys retired from the namespace's pin: what installs may have taken. */
    verifyNoteHistory(text, branch) {
      return opened(
        runSigner(["note-verify", "--branch", branch, "--key", publicKey, "--pinned-for", namespace, "--retired-for", namespace], text, verifyEnv),
        "an earlier release note",
      );
    },
    noteWith(existing, envelope, branch) {
      const merged = runSigner(["note-with", "--branch", branch], JSON.stringify({ existing, envelope }));
      if (merged.status !== 0) throw new Error(`Writing the release note failed: ${merged.stderr || merged.stdout}`);
      return merged.stdout;
    },
  };
};

/**
 * Sets the local refs/notes/stella-release to the remote's and returns that snapshot's commit, or ""
 * when the remote has none. The snapshot is the only "no notes" signal: everything that reads notes
 * afterwards checks the local ref is still exactly this snapshot and fails on any git error.
 */
const fetchNotes = (git, remote) => {
  const listed = git(["ls-remote", remote, APP_RELEASE_NOTES_REF]);
  if (listed.status !== 0) throw new Error(`Could not list ${APP_RELEASE_NOTES_REF}: ${listed.stderr.slice(-400)}`);
  if (!listed.stdout.trim()) {
    git(["update-ref", "-d", APP_RELEASE_NOTES_REF]);
    if (git(["rev-parse", "--verify", "--quiet", APP_RELEASE_NOTES_REF]).status !== 1) throw new Error(`Could not clear the local ${APP_RELEASE_NOTES_REF}.`);
    return "";
  }
  const fetched = git(["fetch", "-q", "--no-tags", remote, `+${APP_RELEASE_NOTES_REF}:${APP_RELEASE_NOTES_REF}`]);
  if (fetched.status !== 0) throw new Error(`Could not fetch ${APP_RELEASE_NOTES_REF}: ${fetched.stderr.slice(-400)}`);
  const oid = git(["rev-parse", "--verify", "--quiet", APP_RELEASE_NOTES_REF]).stdout.trim();
  if (!/^[0-9a-f]{40,64}$/.test(oid)) throw new Error(`Could not read the fetched ${APP_RELEASE_NOTES_REF}.`);
  return oid;
};

/** Every (note blob, annotated commit) pair of the notes snapshot; [] only for the empty snapshot. */
const noteRows = (git, snapshot) => {
  if (!snapshot) return [];
  const head = git(["rev-parse", "--verify", "--quiet", APP_RELEASE_NOTES_REF]);
  if (head.status !== 0 || head.stdout.trim() !== snapshot) {
    throw new Error(`The local ${APP_RELEASE_NOTES_REF} isn't the fetched ${snapshot.slice(0, 12)}: ${head.stderr.slice(-300)}`);
  }
  const listed = git(["notes", "--ref", APP_RELEASE_NOTES_REF, "list"]);
  if (listed.status !== 0) throw new Error(`Could not list the release notes: ${listed.stderr.slice(-300)}`);
  const rows = [];
  for (const line of listed.stdout.split("\n")) {
    if (!line.trim()) continue;
    const [note, annotated, extra] = line.trim().split(" ");
    if (!/^[0-9a-f]{40,64}$/.test(note ?? "") || !/^[0-9a-f]{40,64}$/.test(annotated ?? "") || extra !== undefined) {
      throw new Error(`Unexpected git notes list line: ${line.slice(0, 160)}`);
    }
    rows.push([note, annotated]);
  }
  return rows;
};

const readNote = (git, commit, snapshot) => {
  const oid = noteRows(git, snapshot).find(([, annotated]) => annotated === commit)?.[0];
  if (!oid) return null;
  const shown = git(["cat-file", "blob", oid]);
  if (shown.status !== 0) throw new Error(`Could not read the release note of ${commit}: ${shown.stderr.slice(-300)}`);
  return shown.stdout;
};

// Notes are read in batches of at most this many bytes, so a long release history never has to fit in
// one git output (callers' spawnSync maxBuffer); one note is at most 16 envelopes, far below it.
const NOTE_BATCH_BYTES = 256 * 1024;
const NOTE_SIZE_BATCH = 2000;

/** Calls use(commit, text) for every note of the snapshot, reading them in bounded git cat-file batches. */
const eachNote = (git, snapshot, use) => {
  const rows = noteRows(git, snapshot);
  for (let start = 0; start < rows.length; start += NOTE_SIZE_BATCH) {
    const slice = rows.slice(start, start + NOTE_SIZE_BATCH);
    const checked = git(["cat-file", "--batch-check"], `${slice.map(([note]) => note).join("\n")}\n`);
    if (checked.status !== 0) throw new Error(`Could not size the release notes: ${checked.stderr.slice(-300)}`);
    const sizes = checked.stdout.split("\n").filter(Boolean).map((line, index) => {
      const [oid, type, size] = line.split(" ");
      if (oid !== slice[index]?.[0] || type !== "blob" || !/^\d+$/.test(size ?? "")) throw new Error(`Could not size the release note ${slice[index]?.[0]}: ${line.slice(0, 160)}`);
      return Number(size);
    });
    if (sizes.length !== slice.length) throw new Error("Could not size every release note.");
    for (let at = 0; at < slice.length; ) {
      let end = at;
      let bytes = 0;
      while (end < slice.length && (end === at || bytes + sizes[end] <= NOTE_BATCH_BYTES)) bytes += sizes[end++];
      const batch = slice.slice(at, end);
      const shown = git(["cat-file", "--batch"], `${batch.map(([note]) => note).join("\n")}\n`);
      if (shown.status !== 0) throw new Error(`Could not read the release notes: ${shown.stderr.slice(-300)}`);
      const out = Buffer.from(shown.stdout, "utf8");
      let offset = 0;
      for (const [index, [note, annotated]] of batch.entries()) {
        const eol = out.indexOf(10, offset);
        const header = eol < 0 ? [] : out.subarray(offset, eol).toString("utf8").split(" ");
        const size = sizes[at + index];
        if (header[0] !== note || header[1] !== "blob" || Number(header[2]) !== size || out[eol + 1 + size] !== 10) {
          throw new Error(`Could not read the release note ${note} of ${annotated}.`);
        }
        use(annotated, out.subarray(eol + 1, eol + 1 + size).toString("utf8"));
        offset = eol + 2 + size;
      }
      at = end;
    }
  }
};

const treeOf = (git, commit) => {
  const tree = git(["rev-parse", `${commit}^{tree}`]).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(tree)) throw new Error(`No tree for ${commit}.`);
  return tree;
};

/**
 * <commit>'s note for <branch> in the notes snapshot: none (no note, or no envelope for the branch),
 * valid (verifies under the signer's key or a key desktops pin for the namespace, so a release
 * installs could have taken is never re-signed, and names this namespace, branch, commit and tree),
 * or invalid with the reason.
 */
const openReleaseNote = ({ git, commit, tree, branch, namespace, signer }, snapshot) => {
  const text = readNote(git, commit, snapshot);
  if (text === null) return { state: "none" };
  const opened = signer.verifyNoteAnyPinned(text, branch);
  if (!opened.ok && opened.reason === "none") return { state: "none" };
  if (!opened.ok) {
    return { state: "invalid", reason: `${commit.slice(0, 12)}'s release note doesn't verify (${opened.reason}${opened.detail ? `: ${opened.detail}` : ""}).` };
  }
  const statement = opened.statement;
  const wrong = ["namespace", "branch", "commit", "tree"].filter(
    (field) => statement[field] !== { namespace, branch, commit, tree }[field],
  );
  if (wrong.length) return { state: "invalid", reason: `${commit.slice(0, 12)}'s release note names another ${wrong.join(", ")}.` };
  return { state: "valid", keyId: opened.keyId, statement };
};

/**
 * <commit>'s app-source release statement for <branch> in the remote's refs/notes/stella-release,
 * verified under the signer's key (or one desktops pin for the namespace) against the commit, its
 * tree, the branch and the namespace; null when the note has no envelope for the branch. Throws when
 * the note is there but doesn't verify, or the notes can't be read.
 */
export const verifiedReleaseNote = ({ git, remote, commit, branch, namespace, signer }) => {
  const tree = treeOf(git, commit);
  const snapshot = fetchNotes(git, remote);
  const found = openReleaseNote({ git, commit, tree, branch, namespace, signer }, snapshot);
  if (found.state === "invalid") throw new Error(found.reason);
  return found.state === "valid" ? { keyId: found.keyId, statement: found.statement } : null;
};

const sameStatement = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const peekStatement = (envelope) => {
  if (!envelope || typeof envelope !== "object" || typeof envelope.statement !== "string") return null;
  try {
    const statement = JSON.parse(Buffer.from(envelope.statement, "base64url").toString("utf8"));
    return statement && typeof statement === "object" && !Array.isArray(statement) ? statement : null;
  } catch {
    return null;
  }
};

const MAX_FLOOR_REFUSALS = 32;

/**
 * The latest generation already signed for <namespace>/<branch> on any commit other than <commit>, in
 * the notes snapshot: the highest issuedAt among envelopes for this namespace and branch, on the
 * commit they annotate, that verify under the signer's key, a key desktops pin for the namespace, or a
 * key retired from that pin (APP_RELEASE_RETIRED_KEYS: evidence of what installs took, never release
 * authority). { issuedAt: 0 } when there is none. Any install of the branch took at most this generation.
 */
const generationFloor = ({ git, commit, branch, namespace, signer }, snapshot) => {
  const candidates = [];
  eachNote(git, snapshot, (annotated, text) => {
    if (annotated === commit) return;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    for (const envelope of Array.isArray(parsed) ? parsed : [parsed]) {
      const statement = peekStatement(envelope);
      if (
        statement?.namespace === namespace &&
        statement.branch === branch &&
        statement.commit === annotated &&
        Number.isSafeInteger(statement.issuedAt) &&
        statement.issuedAt > 0
      ) {
        candidates.push({ commit: annotated, text, issuedAt: statement.issuedAt });
      }
    }
  });
  candidates.sort((a, b) => b.issuedAt - a.issuedAt);
  let refused = 0;
  for (const candidate of candidates) {
    const opened = signer.verifyNoteHistory(candidate.text, branch);
    const statement = opened.ok ? opened.statement : null;
    if (statement?.namespace === namespace && statement.branch === branch && statement.commit === candidate.commit) {
      return { issuedAt: statement.issuedAt, commit: candidate.commit };
    }
    refused += 1;
    if (refused >= MAX_FLOOR_REFUSALS) {
      throw new Error(`${refused} ${branch} release notes claiming the latest generations don't verify; refusing to pick a generation below them.`);
    }
  }
  return { issuedAt: 0, commit: null };
};

/** A fresh generation: the wall clock, but always after <floor> (ref-backed, not clock-backed ordering). */
const generationAfter = (floor) => {
  const issuedAt = Math.max(Date.now(), floor.issuedAt + 1);
  if (!Number.isSafeInteger(issuedAt)) {
    throw new Error(`No release generation fits after ${floor.issuedAt} (${floor.commit?.slice(0, 12)}); nothing was signed.`);
  }
  return issuedAt;
};

const noteEnvelopes = (text, what) => {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${what} is not JSON; it needs a repair before a release is added to it. Nothing was pushed.`);
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  if (list.some((envelope) => typeof peekStatement(envelope)?.branch !== "string")) {
    throw new Error(`${what} holds an envelope that can't be read; it needs a repair before a release is added to it. Nothing was pushed.`);
  }
  return list;
};

/**
 * The note text with <branch>'s envelope set to <envelope>, checked before anything is written: every
 * other branch's envelope is kept byte for byte, and the result verifies to <statement> (so a note that
 * would go over the envelope limit, or that couldn't be read, is refused instead of rewritten).
 */
const mergedNote = ({ signer, existing, envelope, branch, statement, commit }) => {
  const others = existing === null ? [] : noteEnvelopes(existing, `${commit.slice(0, 12)}'s release note`).filter(
    (other) => peekStatement(other).branch !== branch,
  );
  const text = signer.noteWith(existing, envelope, branch);
  const kept = new Set(noteEnvelopes(text, "The merged release note").map((one) => JSON.stringify(one)));
  if (kept.size !== others.length + 1 || others.some((other) => !kept.has(JSON.stringify(other)))) {
    throw new Error(`Adding ${branch} would drop another branch's release from ${commit.slice(0, 12)}'s note. Nothing was pushed.`);
  }
  const opened = signer.verifyNoteAnyPinned(text, branch);
  if (!opened.ok || !sameStatement(opened.statement, statement)) {
    throw new Error(
      `${commit.slice(0, 12)}'s release note with ${branch} added wouldn't verify (${opened.ok ? "another statement" : `${opened.reason}${opened.detail ? `: ${opened.detail}` : ""}`}). Nothing was pushed.`,
    );
  }
  return text;
};

/**
 * Makes sure <commit> carries a valid app-source release note for <branch> in the remote's
 * refs/notes/stella-release, signing it when missing or not valid here, and pushing the note before
 * anything points a branch at the commit. Other branches' envelopes in the note are kept. git(args,
 * input?) runs git in a repository holding <commit> with access to <remote>; it returns
 * { status, stdout, stderr }. Returns the statement (null when unsigned).
 *
 * A valid note is never replaced: its issuedAt is the commit's one generation for the branch, which
 * bundles carry as source.issuedAt and installs ratchet on. A fresh signature's issuedAt is strictly
 * after every generation already signed for the namespace and branch on another commit (see
 * generationFloor), whatever the publisher's clock says, so installs that took an earlier release take
 * this one. The notes push is a compare-and-swap on the notes snapshot this publisher checked: when
 * another publish lands first, this one fetches again; it adopts a concurrent publisher's valid
 * envelope for the same commit and branch instead of merging its own over it, and re-signs above any
 * newer generation for another commit. A note read or fetch that fails stops the publish, never re-signs.
 * The statement returned is the one the remote holds afterwards, checked to be the one pushed or adopted.
 */
export const ensureReleaseNote = ({ git, remote, commit, branch, namespace, signer, log }) => {
  const tree = treeOf(git, commit);
  if (!signer) {
    log(`${commit.slice(0, 12)} is published without a release note (no key).`);
    return null;
  }
  const at = { git, commit, tree, branch, namespace, signer };
  let snapshot = fetchNotes(git, remote);
  let found = openReleaseNote(at, snapshot);
  if (found.state === "valid") {
    log(`${commit.slice(0, 12)} already carries a valid release note for ${branch} (${found.keyId}, issuedAt ${found.statement.issuedAt}).`);
    let floor = { issuedAt: 0, commit: null };
    try {
      floor = generationFloor(at, snapshot);
    } catch (error) {
      log(`Could not compare it with later releases: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (found.statement.issuedAt <= floor.issuedAt) {
      log(
        `Note: ${floor.commit.slice(0, 12)} was signed later for ${branch} (issuedAt ${floor.issuedAt}); installs that took it won't go back to ${commit.slice(0, 12)}. Its note stays as signed.`,
      );
    }
    return found.statement;
  }
  if (found.state === "invalid") log(`${found.reason} Signing it again.`);
  const described = git(["log", "-1", "--format=%B", commit]);
  if (described.status !== 0) throw new Error(`Could not read ${commit.slice(0, 12)}'s message: ${described.stderr.slice(-300)}`);
  const message = described.stdout;
  const release = trailer(message, "Stella-Release");
  const fields = {
    branch,
    commit,
    tree,
    source: trailer(message, "Stella-Source"),
    release: release && /^\d+$/.test(release) ? Number(release) : null,
  };
  const signAfter = (floor) => {
    const envelope = signer.sign("stella-app-source", { ...fields, issuedAt: generationAfter(floor) });
    const own = signer.verify("stella-app-source", envelope);
    if (!own.ok) throw new Error(`The new release signature doesn't verify (${own.reason}).`);
    return { envelope, statement: own.statement, floor };
  };
  let mine = signAfter(generationFloor(at, snapshot));
  let expected = mine.statement;
  let adopted = null;
  for (let attempt = 1; ; attempt += 1) {
    const text = `${mergedNote({ signer, existing: readNote(git, commit, snapshot), envelope: mine.envelope, branch, statement: mine.statement, commit })}\n`;
    const added = git(["notes", "--ref", APP_RELEASE_NOTES_REF, "add", "-f", "-F", "-", commit], text);
    if (added.status !== 0) throw new Error(`git notes add failed: ${added.stderr.slice(-400)}`);
    // Compare-and-swap against exactly the snapshot checked above: any change on the remote since, even
    // one that would fast-forward, rejects the push and the note is fetched and checked again.
    const pushed = git(["push", "-q", `--force-with-lease=${APP_RELEASE_NOTES_REF}:${snapshot}`, remote, `${APP_RELEASE_NOTES_REF}:${APP_RELEASE_NOTES_REF}`]);
    if (pushed.status === 0) break;
    if (attempt >= 4) throw new Error(`Could not push ${APP_RELEASE_NOTES_REF}: ${pushed.stderr.slice(-400)}`);
    snapshot = fetchNotes(git, remote);
    found = openReleaseNote(at, snapshot);
    if (found.state === "valid") {
      adopted = found;
      expected = found.statement;
      break;
    }
    const floor = generationFloor(at, snapshot);
    if (floor.issuedAt >= mine.statement.issuedAt) {
      mine = signAfter(floor);
      expected = mine.statement;
    }
  }
  const published = verifiedReleaseNote({ git, remote, commit, branch, namespace, signer });
  if (!published) throw new Error(`${commit.slice(0, 12)}'s pushed release note isn't there.`);
  if (!sameStatement(published.statement, expected)) {
    throw new Error(
      `${commit.slice(0, 12)}'s release note for ${branch} changed under this publish (issuedAt ${expected.issuedAt} became ${published.statement.issuedAt}); publish again.`,
    );
  }
  const after = mine.floor.commit ? `, after ${mine.floor.commit.slice(0, 12)}'s ${mine.floor.issuedAt}` : "";
  log(
    adopted
      ? `${commit.slice(0, 12)} (${branch}) was signed by a concurrent publish (${adopted.keyId}, issuedAt ${expected.issuedAt}); kept its release note.`
      : `Signed ${commit.slice(0, 12)} (${branch}, issuedAt ${expected.issuedAt}${after}) and pushed its release note.`,
  );
  return published.statement;
};