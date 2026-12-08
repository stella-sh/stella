// Which local helpers may run. A desktop App's helper (`<slug>.helper.py`/`.ts` beside its file) is
// native code with the user's permissions, so a helper file sitting beside a View proves nothing: an
// unpacked project or a download can hold one. A helper runs only for an App Stella saved here, by the
// `view` tool (an agent's call on this computer, which is also how a hand-written helper is brought in):
// the tool records the App's file, its helper's file (both canonical) and the helper's SHA-256, and the
// desktop host starts the helper, and lets the App reach it, only while that record matches what is on
// disk, checked again at every start and every reload. Node only.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { viewKey } from "./paths";

/** One authorized App: its file, its helper's file and the helper's SHA-256 (hex). */
export type HelperTrust = { view: string; helper: string; sha256: string; at: number };

export const helperDigest = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const trustDir = (dataDir: string) => join(dataDir, "views", "helper-trust");

/** A file's canonical path: its folder resolved (symlinks, `..`, macOS /var → /private/var), so the file needn't exist yet. */
const canonical = async (file: string): Promise<string> => join(await realpath(dirname(file)).catch(() => dirname(file)), basename(file));
const canonicalSync = (file: string): string => {
  try {
    return join(realpathSync(dirname(file)), basename(file));
  } catch {
    return join(dirname(file), basename(file));
  }
};

const recordFile = (dataDir: string, canonicalView: string) => join(trustDir(dataDir), `${viewKey(canonicalView)}.json`);

const parse = (text: string | null): HelperTrust | null => {
  if (!text) return null;
  try {
    const record = JSON.parse(text) as Partial<HelperTrust>;
    return typeof record.view === "string" && typeof record.helper === "string" && typeof record.sha256 === "string" ? (record as HelperTrust) : null;
  } catch {
    return null;
  }
};

/**
 * Authorizes `source` as the helper at `helperFile` for the App at `viewFile` (the `view` tool, before it
 * writes the helper, so the host's reload of the new file finds it trusted). Returns the undo, which puts
 * the App's earlier record back (or none), for a save that is rolled back.
 */
export async function trustViewHelper(dataDir: string, viewFile: string, helperFile: string, source: string): Promise<() => Promise<void>> {
  const view = await canonical(viewFile);
  const file = recordFile(dataDir, view);
  const before = await readFile(file, "utf8").catch(() => null);
  const record: HelperTrust = { view, helper: await canonical(helperFile), sha256: helperDigest(source), at: Date.now() };
  await mkdir(trustDir(dataDir), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(record), { encoding: "utf8", mode: 0o600 });
  await rename(tmp, file);
  return async () => {
    if (before === null) await rm(file, { force: true });
    else await writeFile(file, before, { encoding: "utf8", mode: 0o600 });
  };
}

/** Every App this computer's Stella saved with a helper, as recorded (`verifyViewHelper` says which still match). */
export function trustedViewHelpers(dataDir: string): HelperTrust[] {
  let names: string[];
  try {
    names = readdirSync(trustDir(dataDir));
  } catch {
    return [];
  }
  const records: HelperTrust[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const record = parse(readFileSync(join(trustDir(dataDir), name), "utf8"));
      if (record) records.push(record);
    } catch {
      // Gone or half-written.
    }
  }
  return records;
}

/** The folder the trust records live in, for watching. */
export const viewHelperTrustDir = trustDir;

/**
 * The helper `helperFile` as authorized for the App at `viewFile`, or why it isn't: it runs only when
 * the App has a record, the record names these same files, and the file's bytes are the ones recorded.
 * `bytes` are the checked contents, read once here.
 */
export function verifyViewHelper(dataDir: string, viewFile: string, helperFile: string): { ok: true; bytes: Buffer } | { ok: false; reason: "untrusted" | "changed" } {
  const view = canonicalSync(viewFile);
  let record: HelperTrust | null = null;
  try {
    record = parse(readFileSync(recordFile(dataDir, view), "utf8"));
  } catch {
    record = null;
  }
  if (!record || record.view !== view) return { ok: false, reason: "untrusted" };
  if (record.helper !== canonicalSync(helperFile)) return { ok: false, reason: "changed" };
  let bytes: Buffer;
  try {
    bytes = readFileSync(helperFile);
  } catch {
    return { ok: false, reason: "changed" };
  }
  return helperDigest(bytes) === record.sha256 ? { ok: true, bytes } : { ok: false, reason: "changed" };
}
