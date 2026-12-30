import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { noteChild } from "@stella/node-shared/app-source/child-scope.js";
import { git } from "@stella/node-shared/app-source/git.js";
import { bundledGitRuntimeEnv } from "@stella/node-shared/app-source/git-env.js";

// Annotated tags travel in both the Git fork and incremental share bundles. Never fetch into
// the local namespace that authorizes signing. An account tip, even if checked out, isn't a draft.
export const CHANGE_PROOFS = "refs/tags/stella-proof/";
export const RECEIVED_PROOFS = "refs/stella/received-proofs/";
export const PROOF_FETCH = `+${CHANGE_PROOFS}*:${RECEIVED_PROOFS}*`;
const LOCAL = "refs/stella/authored/";
const SHA = /^[a-f0-9]{40}$/;
const env = { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" };
export type ChangeSigner = (digest: () => Promise<string>) => Promise<string | null>;
export type ChangeVerifier = (digest: string, proof: string) => Promise<boolean>;
export type ChangeProof = { tag: string; digest: string; proof: string };

/** SHA-512 over the raw, length-framed commit and reachable tree objects, not just Git's SHA-1
 * names. Trees include the exact path bytes, file modes, symlinks and gitlink IDs. Never walk
 * parents or descend into submodules. --batch is binary, independent of checkout filters/EOL. */
export const changeDigest = async (cwd: string, commit: string, signal?: AbortSignal) => {
  if (!SHA.test(commit)) throw new Error("Invalid change");
  const options = { env, signal, background: true };
  const [tree, listing] = await Promise.all([
    git(cwd, ["rev-parse", `${commit}^{tree}`], options),
    git(cwd, ["ls-tree", "-rt", "--format=%(objecttype) %(objectname)", commit], options),
  ]);
  const ids = new Set([commit, tree]);
  for (const line of listing.split("\n")) {
    const [kind, id] = line.split(" ");
    if (!id || !SHA.test(id)) throw new Error("Incomplete change");
    if (kind !== "commit") ids.add(id);
  }
  const hash = createHash("sha512");
  const child = spawn(process.env.STELLA_GIT_BIN?.trim() || "git", ["cat-file", "--batch", "--buffer"], {
    cwd, env: { ...process.env, ...bundledGitRuntimeEnv(), ...env }, signal, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  noteChild(child.pid, child);
  await new Promise<void>((resolve, reject) => {
    const fail = (error: Error) => { child.kill(); reject(error); };
    child.once("error", reject);
    child.stdout.once("error", fail);
    child.stdin.once("error", fail);
    child.stdout.on("data", (bytes: Buffer) => hash.update(bytes));
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error("Cannot read change")));
    child.stdin.end(`${[...ids].join("\n")}\n`);
  });
  return hash.digest("hex");
};

export const markAuthored = async (cwd: string, commit: string) => {
  if (SHA.test(commit)) await git(cwd, ["update-ref", `${LOCAL}${commit}`, commit]);
};

/** Called only for a locally resolved version or a marked, locally applied draft. In particular
 * don't attest an automatic merge with the account fork: the other parent is untrusted. */
export const proofRefspec = async (cwd: string, commit: string, sign: ChangeSigner, localResolution = false) => {
  if (!SHA.test(commit)) return [];
  if (!localResolution && await git(cwd, ["rev-parse", "--verify", `${LOCAL}${commit}`], { env }) !== commit) return [];
  const proof = await sign(() => changeDigest(cwd, commit));
  if (!proof || proof.length > 16_384) return [];
  const input = `object ${commit}\ntype commit\ntag stella-proof/${commit}\ntagger Stella <stella@localhost> ${Math.floor(Date.now() / 1000)} +0000\n\n${Buffer.from(proof).toString("base64url")}\n`;
  const tag = await git(cwd, ["mktag"], { env, input });
  return [`+${tag}:${CHANGE_PROOFS}${commit}`];
};

export const verifyChange = async (
  cwd: string, commit: string, tree: string, verify: ChangeVerifier, signal?: AbortSignal, previous?: ChangeProof,
): Promise<ChangeProof | null> => {
  if (!SHA.test(commit) || !SHA.test(tree)) return null;
  const options = { env, signal };
  const tag = await git(cwd, ["rev-parse", "--verify", `${RECEIVED_PROOFS}${commit}`], options);
  if (!SHA.test(tag) || (previous && previous.tag !== tag)) return null;
  const [size, actual] = await Promise.all([
    git(cwd, ["cat-file", "-s", tag], options),
    git(cwd, ["rev-parse", `${commit}^{tree}`], options),
  ]);
  if (tree !== actual || !(Number(size) <= 24_000)) return null;
  const raw = await git(cwd, ["cat-file", "tag", tag], options);
  if (!raw.startsWith(`object ${commit}\ntype commit\ntag stella-proof/${commit}\n`)) return null;
  const encoded = raw.split("\n\n")[1];
  if (!encoded || !/^[\w-]+$/.test(encoded)) return null;
  const proof = Buffer.from(encoded, "base64url").toString();
  const digest = await changeDigest(cwd, commit, signal);
  if (previous && previous.digest !== digest) return null;
  return await verify(digest, proof) ? { tag, digest, proof } : null;
};