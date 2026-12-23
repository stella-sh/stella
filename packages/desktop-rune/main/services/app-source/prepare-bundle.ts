/**
 * Prepares an update from the signed app bundle published for that release (scripts/build-app-bundle.mjs,
 * scripts/publish-app-bundle.mjs: `<base>/<namespace>/<commit>/app-bundle.json`, the archives the launchers' first
 * install lays down) instead of local git scratch trees, package installs and builds. Only for a clean install moving
 * to the signed tip of its own upstream branch (update-prepare.ts decides): what goes in is still the git commit the
 * release gate verified, moved to the same way as ever; the bundle only stands in for the local check build (the
 * release's own build of this exact tree, signed) and brings its prebuilt boot bundles for the first start.
 *
 * Trust: the catalog's `release` envelope must open with a pinned key (app-release-keys.ts) for the install's
 * namespace and name exactly this commit, its git tree, the namespace and branch the source note verified, and the
 * same release generation (source issuedAt). The archive is taken only when its sha256 is the one that statement
 * signs for this platform. Nothing unsigned, or signed for anything else, is used, whatever the ratchet state.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, promises as fs } from "node:fs";
import path from "node:path";
import { createGunzip } from "node:zlib";
import { appReleaseKeysFor, openAppRelease, type AppReleasePublicKey } from "@stella/contracts/app-release";
import { noteChild } from "@stella/node-shared/app-source/child-scope.js";
import { PrepareStepError, type PrepareStep } from "./prepare-ledger.js";
import { releaseFetch } from "./release-fetch.js";

export const DEFAULT_APP_BUNDLES_URL = "https://dl.stella.sh/app-bundles";

/** The verified identity of the release being prepared (the release gate's verdict on its source note). */
export type VerifiedRelease = { namespace: string; branch: string; issuedAt: number; keyId: string };

export const bundlePlatform = (): string | null => {
  const os = ({ darwin: "darwin", linux: "linux", win32: "win" } as Record<string, string>)[process.platform];
  return os && (process.arch === "x64" || process.arch === "arm64") ? `${os}-${process.arch}` : null;
};

const MAX_CATALOG_BYTES = 1 << 20;
const MAX_ARCHIVE_BYTES = 1 << 30;
const BOOT_PREFIX = "packages/desktop-rune/.cache/";
const BOOT_PARTS = ["host", "ui"] as const;
// source-stamps.ts UNSTAMPED_ENTRIES: names a folder stamp leaves out (and, in a checkout, any name git does not track,
// which a commit's tree has none of).
const UNSTAMPED = new Set(["node_modules", ".git", ".cache", "out", "dist", "dist-electron"]);

type Track = (step: PrepareStep) => void;
type Log = (event: string, data: Record<string, unknown>) => void;

export type BundleArgs = {
  cwd: string;
  commit: string;
  tree: string;
  release: VerifiedRelease;
  keys: readonly AppReleasePublicKey[];
  base: string;
  work: string;
  /** Where the prepared boot bundles go (inside the record's folder), or null when the host runs in the engine. */
  bootInto: string | null;
  signal: AbortSignal;
  track: Track;
  log: Log;
};

export type BundleResult = { bootBundles?: string; archiveBytes: number; ms: number };

const readCapped = async (response: Response, cap: number): Promise<Buffer> => {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      throw new PrepareStepError("bundle_fetch", `the bundle catalog is over ${cap} bytes`, "signature");
    }
    parts.push(value);
  }
  return Buffer.concat(parts);
};

const absent = (message: string) => new PrepareStepError("bundle_fetch", message, "absent");
const refused = (message: string) => new PrepareStepError("bundle_verify", message, "signature");

export async function prepareFromBundle(args: BundleArgs): Promise<BundleResult> {
  const started = Date.now();
  const { commit, tree, release, signal, track } = args;
  const platform = bundlePlatform();
  if (!platform) throw absent(`no app bundles are published for ${process.platform}-${process.arch}`);
  const base = args.base.replace(/\/+$/, "");
  const catalogUrl = `${base}/${release.namespace}/${commit}/app-bundle.json`;

  track("bundle_fetch");
  const response = await releaseFetch(catalogUrl, { signal, headers: { "cache-control": "no-cache" } });
  if (response.status === 404) throw absent(`no app bundle catalog for ${commit.slice(0, 12)} (${catalogUrl})`);
  if (!response.ok) throw new PrepareStepError("bundle_fetch", `the bundle catalog answered HTTP ${response.status}`, "network");
  let catalog: { commit?: unknown; release?: unknown; platforms?: Record<string, { url?: unknown; file?: unknown } | undefined> };
  try {
    catalog = JSON.parse((await readCapped(response, MAX_CATALOG_BYTES)).toString("utf8"));
  } catch (error) {
    if (error instanceof PrepareStepError) throw error;
    throw refused("the bundle catalog is not JSON");
  }

  track("bundle_verify");
  if (!catalog.release) throw refused("the bundle catalog carries no release signature");
  const opened = openAppRelease("stella-app-bundle", catalog.release, appReleaseKeysFor(args.keys, release.namespace));
  if (!opened.ok) throw refused(`the bundle catalog's release signature is refused (${opened.reason})`);
  const statement = opened.statement;
  const mismatch =
    statement.commit !== commit
      ? "commit"
      : statement.tree !== tree
        ? "tree"
        : statement.namespace !== release.namespace
          ? "namespace"
          : statement.branch !== release.branch
            ? "branch"
            : statement.source.issuedAt !== release.issuedAt
              ? "release generation"
              : catalog.commit !== commit
                ? "catalog commit"
                : null;
  if (mismatch) throw refused(`the signed bundle statement names another ${mismatch}`);
  const signedEntry = statement.platforms[platform];
  if (!signedEntry) throw absent(`the signed bundle has no ${platform} archive`);
  const entry = catalog.platforms?.[platform];
  const named = typeof entry?.url === "string" ? entry.url : typeof entry?.file === "string" ? entry.file : null;
  if (!named) throw absent(`the bundle catalog lists no ${platform} archive`);
  const archiveUrl = new URL(named, catalogUrl);
  // The sha256 is what is trusted; the origin rule only keeps the catalog from sending Stella elsewhere.
  if (archiveUrl.origin !== new URL(catalogUrl).origin) throw refused(`the ${platform} archive is not served beside its catalog`);
  args.log("app-source.prepare-bundle-verified", {
    commit: commit.slice(0, 12),
    platform,
    keyId: opened.keyId,
    generation: statement.source.issuedAt,
  });

  track("bundle_fetch");
  await fs.mkdir(args.work, { recursive: true });
  const archive = path.join(args.work, `app-${platform}.tar.gz`);
  const download = await releaseFetch(archiveUrl, { signal });
  if (download.status === 404) throw absent(`the ${platform} archive is not there (HTTP 404)`);
  if (!download.ok || !download.body) throw new PrepareStepError("bundle_fetch", `the ${platform} archive answered HTTP ${download.status}`, "network");
  const hasher = createHash("sha256");
  let bytes = 0;
  const out = createWriteStream(archive);
  try {
    const reader = download.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_ARCHIVE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw refused(`the ${platform} archive is over ${MAX_ARCHIVE_BYTES} bytes`);
      }
      hasher.update(value);
      if (!out.write(value)) await new Promise<void>((resolve) => out.once("drain", resolve));
    }
  } finally {
    await new Promise<void>((resolve) => out.end(resolve));
  }
  track("bundle_verify");
  const sha256 = hasher.digest("hex");
  if (sha256 !== signedEntry.sha256) {
    throw refused(`the ${platform} archive's sha256 ${sha256.slice(0, 16)}… is not the signed ${signedEntry.sha256.slice(0, 16)}…`);
  }
  if (!args.bootInto) return { archiveBytes: bytes, ms: Date.now() - started };

  track("bundle_unpack");
  const unpacked = path.join(args.work, "b");
  const files = await extractTarGzPrefix(archive, BOOT_PREFIX, unpacked, signal);
  await fs.rm(archive, { force: true });
  track("boot_bundles");
  const bootBundles = await bootBundlesFrom(args, path.join(unpacked, ...BOOT_PREFIX.split("/").filter(Boolean)));
  args.log("app-source.prepare-bundle-unpacked", { commit: commit.slice(0, 12), files, bootBundles: Boolean(bootBundles) });
  return { ...(bootBundles ? { bootBundles } : {}), archiveBytes: bytes, ms: Date.now() - started };
}

/** A member name that stays inside the folder it is unpacked into. */
const safeMember = (name: string): string | null => {
  const trimmed = name.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!trimmed || trimmed.startsWith("/") || /[\\:\0]/.test(trimmed)) return null;
  const parts = trimmed.split("/");
  return parts.some((part) => part === "" || part === "." || part === "..") ? null : trimmed;
};

const cString = (block: Buffer, from: number, length: number) => {
  const slice = block.subarray(from, from + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end < 0 ? slice.length : end).toString("utf8");
};

const tarSize = (block: Buffer): number => {
  const field = block.subarray(124, 136);
  if (field[0]! & 0x80) {
    let size = 0;
    for (let i = 1; i < field.length; i++) size = size * 256 + field[i]!;
    return size;
  }
  const text = cString(block, 124, 12).trim();
  return text ? Number.parseInt(text, 8) : 0;
};

const paxPath = (data: Buffer): string | null => {
  let at = 0;
  let found: string | null = null;
  while (at < data.length) {
    const space = data.indexOf(32, at);
    if (space < 0) break;
    const length = Number.parseInt(data.subarray(at, space).toString("ascii"), 10);
    if (!Number.isSafeInteger(length) || length <= 0) break;
    const record = data.subarray(space + 1, at + length - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq > 0 && record.slice(0, eq) === "path") found = record.slice(eq + 1);
    at += length;
  }
  return found;
};

/**
 * Unpacks the regular files and folders under `prefix` from a .tar.gz into `into` (as `into/<member path>`), reading
 * the archive as a stream (ustar, GNU long names, pax paths). Anything else under the prefix (a link, a device) or a
 * member path that would leave `into` refuses the archive. Says how many files it wrote.
 */
export async function extractTarGzPrefix(archive: string, prefix: string, into: string, signal: AbortSignal): Promise<number> {
  await fs.rm(into, { recursive: true, force: true });
  await fs.mkdir(into, { recursive: true });
  const root = path.resolve(into);
  let buffer: Buffer = Buffer.alloc(0);
  type Entry = { name: string; type: string; size: number; padded: number; got: number; keep: Buffer[] | null; wanted: boolean };
  let entry: Entry | null = null;
  let longName: string | null = null;
  let pax: string | null = null;
  let zeros = 0;
  let written = 0;
  const finish = async (done: Entry) => {
    const data = done.keep ? Buffer.concat(done.keep).subarray(0, done.size) : null;
    if (done.type === "x" && data) pax = paxPath(data);
    else if (done.type === "L" && data) longName = cString(data, 0, data.length);
    else if (done.wanted) {
      const member = safeMember(done.name)!;
      const target = path.resolve(root, ...member.split("/"));
      if (!target.startsWith(`${root}${path.sep}`)) throw refused(`the archive member ${member} leaves its folder`);
      if (done.type === "5") {
        await fs.mkdir(target, { recursive: true });
      } else {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, data ?? Buffer.alloc(0), { flag: "wx" });
        written += 1;
      }
    }
  };
  const stream = createReadStream(archive).pipe(createGunzip());
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      if (signal.aborted) throw new Error("Stopped.");
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      for (;;) {
        if (!entry) {
          if (zeros >= 2 || buffer.length < 512) break;
          const block = buffer.subarray(0, 512);
          buffer = buffer.subarray(512);
          if (block.every((byte) => byte === 0)) {
            zeros += 1;
            continue;
          }
          zeros = 0;
          const type = String.fromCharCode(block[156]!) || "0";
          const ustar = cString(block, 257, 6) === "ustar";
          const plain = cString(block, 0, 100);
          const ustarPrefix = ustar ? cString(block, 345, 155) : "";
          const isMeta = type === "x" || type === "L" || type === "g" || type === "K";
          const name = isMeta ? plain : (pax ?? longName ?? (ustarPrefix ? `${ustarPrefix}/${plain}` : plain));
          if (!isMeta) {
            pax = null;
            longName = null;
          }
          const size = tarSize(block);
          const member = isMeta ? null : safeMember(name);
          const under = member !== null && `${member}/`.startsWith(prefix) && member.length >= prefix.length;
          const fileType = type === "0" || type === "\0" || type === "7";
          if (under && !fileType && type !== "5") throw refused(`the archive member ${member} is a link or device`);
          if (!isMeta && member === null && name.replace(/^\.\//, "").startsWith(prefix)) throw refused(`the archive member ${name} leaves its folder`);
          const wanted = under && (fileType || type === "5");
          entry = { name, type: type === "\0" ? "0" : type, size, padded: Math.ceil(size / 512) * 512, got: 0, keep: wanted || type === "x" || type === "L" ? [] : null, wanted };
          if (entry.padded === 0) {
            await finish(entry);
            entry = null;
          }
          continue;
        }
        if (buffer.length === 0) break;
        const take = Math.min(buffer.length, entry.padded - entry.got);
        if (entry.keep) entry.keep.push(buffer.subarray(0, take));
        entry.got += take;
        buffer = buffer.subarray(take);
        if (entry.got === entry.padded) {
          const done = entry;
          entry = null;
          await finish(done);
        }
      }
      if (zeros >= 2) break;
    }
  } finally {
    stream.destroy();
  }
  if (entry) throw refused("the archive ends inside a member");
  return written;
}

type Manifest = { key: string; file: string; stamps: Record<string, string> };

/**
 * Turns the bundle's boot bundles into what adopt-boot-bundles.ts takes after the move (the same folder a local
 * prepare keeps with `build-boot-bundles.ts --record`): each part's build plus `inputs.json`, what it was built from,
 * read here from the release's git commit itself (blob sha256s, and folder names as a checkout of it has them). The
 * adoption checks those against the checkout after the move, so a mismatch only means the first start builds.
 */
async function bootBundlesFrom(args: BundleArgs, cache: string): Promise<string | undefined> {
  const into = args.bootInto!;
  const manifests: Partial<Record<(typeof BOOT_PARTS)[number], Manifest>> = {};
  for (const part of BOOT_PARTS) {
    try {
      const manifest = JSON.parse(await fs.readFile(path.join(cache, part, "current.json"), "utf8")) as Manifest;
      const [folder, ...rest] = String(manifest.file ?? "").split("/");
      if (!folder || rest.length === 0 || !manifest.stamps || typeof manifest.stamps !== "object") throw new Error("unexpected build record");
      await fs.access(path.join(cache, part, folder));
      manifests[part] = manifest;
    } catch (error) {
      args.log("app-source.prepare-bundle-boot-skipped", { part, why: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }
  const fileKeys = new Set<string>();
  const folderKeys = new Set<string>();
  for (const manifest of Object.values(manifests)) {
    for (const [key, stamp] of Object.entries(manifest!.stamps)) {
      if (path.isAbsolute(key) || !safeMember(key)) {
        args.log("app-source.prepare-bundle-boot-skipped", { why: `input outside the tree: ${key}` });
        return undefined;
      }
      if (stamp.startsWith("d:") || stamp.startsWith("dm:")) folderKeys.add(key);
      else fileKeys.add(key);
    }
  }
  const blobs = await blobSha256s(args.cwd, args.commit, [...fileKeys], args.signal);
  const names = await folderNames(args.cwd, args.commit, [...folderKeys], args.signal);
  await fs.rm(into, { recursive: true, force: true });
  await fs.mkdir(into, { recursive: true });
  for (const part of BOOT_PARTS) {
    const inputs: Record<string, { sha256: string } | { names: string[] }> = {};
    for (const [key, stamp] of Object.entries(manifests[part]!.stamps)) {
      const found = stamp.startsWith("d:") || stamp.startsWith("dm:") ? names.get(key) : blobs.get(key);
      if (!found) {
        args.log("app-source.prepare-bundle-boot-skipped", { part, why: `${key} is not in ${args.commit.slice(0, 12)}` });
        await fs.rm(into, { recursive: true, force: true });
        return undefined;
      }
      inputs[key] = Array.isArray(found) ? { names: found } : { sha256: found };
    }
    await fs.rename(path.join(cache, part), path.join(into, part));
    await fs.writeFile(path.join(into, part, "inputs.json"), JSON.stringify(inputs));
  }
  await fs.writeFile(path.join(into, "left-out.json"), "[]");
  return into;
}

const gitBin = () => process.env.STELLA_GIT_BIN?.trim() || "git";

/** sha256 of each path's blob at `commit` (git cat-file --batch, read as it answers). */
async function blobSha256s(cwd: string, commit: string, keys: string[], signal: AbortSignal): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const asked = keys.filter((key) => !/[\n\r]/.test(key));
  if (asked.length === 0) return out;
  const cat = Bun.spawn([gitBin(), "cat-file", "--batch"], { cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore", windowsHide: true });
  noteChild(cat.pid, cat.exited);
  const stop = () => cat.kill();
  signal.addEventListener("abort", stop, { once: true });
  try {
    const reading = new Response(cat.stdout).arrayBuffer();
    cat.stdin.write(asked.map((key) => `${commit}:${key}\n`).join(""));
    await cat.stdin.end();
    const bytes = new Uint8Array(await reading);
    if ((await cat.exited) !== 0) throw new PrepareStepError("boot_bundles", "git cat-file failed");
    const decoder = new TextDecoder();
    let at = 0;
    for (const key of asked) {
      const end = bytes.indexOf(10, at);
      if (end < 0) break;
      const header = decoder.decode(bytes.subarray(at, end)).split(" ");
      at = end + 1;
      if (header[1] === "missing" || header.length < 3) continue;
      const size = Number(header[2]);
      if (header[1] !== "blob" || !Number.isSafeInteger(size) || at + size > bytes.length) break;
      out.set(key, createHash("sha256").update(bytes.subarray(at, at + size)).digest("hex"));
      at += size + 1;
    }
    return out;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** The names in each folder of `commit`, without the ones folder stamps leave out, sorted as source-stamps.ts sorts them. */
async function folderNames(cwd: string, commit: string, keys: string[], signal: AbortSignal): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (keys.length === 0) return out;
  const listed = Bun.spawn([gitBin(), "ls-tree", "-r", "-t", "-z", "--name-only", commit], {
    cwd,
    stdout: "pipe",
    stderr: "ignore",
    windowsHide: true,
  });
  noteChild(listed.pid, listed.exited);
  const stop = () => listed.kill();
  signal.addEventListener("abort", stop, { once: true });
  try {
    const text = await new Response(listed.stdout).text();
    if ((await listed.exited) !== 0) throw new PrepareStepError("boot_bundles", "git ls-tree failed");
    const wanted = new Set(keys);
    const children = new Map<string, string[]>(keys.map((key) => [key, []]));
    for (const entry of text.split("\0")) {
      if (!entry) continue;
      const slash = entry.lastIndexOf("/");
      const parent = slash < 0 ? "" : entry.slice(0, slash);
      if (!wanted.has(parent)) continue;
      const name = entry.slice(slash + 1);
      if (!UNSTAMPED.has(name)) children.get(parent)!.push(name);
    }
    for (const [key, list] of children) if (list.length > 0) out.set(key, list.sort());
    return out;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}