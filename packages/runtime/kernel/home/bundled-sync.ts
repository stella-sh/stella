import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import * as Effect from "effect/Effect";

import { ensurePrivateDir } from "@stella/node-shared/shared/private-fs.js";

const MANIFEST_VERSION = 2 as const;

export type Sha256Hex = string;

export type BundledSyncAction =
  | { type: "seed"; id: string; bundledHash: Sha256Hex }
  | { type: "update"; id: string; bundledHash: Sha256Hex }
  | {
      type: "skip-user-modified";
      id: string;
      reason: "diverged" | "no-manifest";
    }
  | { type: "adopt-identical"; id: string; bundledHash: Sha256Hex }
  | { type: "remove-obsolete"; id: string }
  | { type: "skip-obsolete-user-modified"; id: string }
  | { type: "ignore-user-entry"; id: string };

export type BundledSyncReport = { actions: BundledSyncAction[] };

export type BundledEntryAdapter = {
  listIds: (dir: string) => Promise<string[]>;
  hash: (dir: string, id: string) => Promise<Sha256Hex | null>;
  copy: (srcDir: string, destDir: string, id: string) => Promise<void>;
  remove: (dir: string, id: string) => Promise<void>;
  copyIfUnchanged?: (
    srcDir: string,
    destDir: string,
    id: string,
    expectedHomeHash: Sha256Hex | null,
  ) => Promise<boolean>;
  removeIfUnchanged?: (
    dir: string,
    id: string,
    expectedHomeHash: Sha256Hex,
  ) => Promise<boolean>;
};

export type BundledSyncOptions = {
  manifestFilename?: string;
  includeBundledId?: (id: string) => boolean;
  legacyEntriesKey?: string;
  sourceRevision?: string;
  previouslyShipped?: Readonly<Record<string, readonly Sha256Hex[]>>;
  seedMissingOnly?: boolean;
  removeObsolete?: boolean;
};

const DEFAULT_MANIFEST_FILENAME = ".bundled-manifest.json";

export type BundledManifestEntry = {
  lastSyncedHash: Sha256Hex;
  sourceRevision: string;
  customized: boolean;
};

type BundledManifest = {
  version: typeof MANIFEST_VERSION;
  entries: Record<string, BundledManifestEntry>;
};

const tryIO = <A>(f: () => Promise<A>): Effect.Effect<A, unknown> =>
  Effect.tryPromise({ try: f, catch: (error) => error });

const manifestCache = new Map<
  string,
  { mtimeMs: number; ctimeMs: number; size: number; ino: number; manifest: BundledManifest | null }
>();

const readManifest = async (
  manifestPath: string,
  legacyEntriesKey?: string,
): Promise<BundledManifest | null> => {
  const cacheKey = `${manifestPath}\0${legacyEntriesKey ?? ""}`;
  let stat;
  try {
    stat = await fs.stat(manifestPath);
  } catch {
    manifestCache.delete(cacheKey);
    return null;
  }
  const cached = manifestCache.get(cacheKey);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.ctimeMs === stat.ctimeMs &&
    cached.size === stat.size &&
    cached.ino === stat.ino
  ) {
    return cached.manifest;
  }
  let raw: string;
  try {
    raw = await fs.readFile(manifestPath, "utf-8");
  } catch {
    manifestCache.delete(cacheKey);
    return null;
  }
  let manifest: BundledManifest | null = null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      if (record.version === 1 || record.version === MANIFEST_VERSION) {
        const rawEntries =
          record.entries ??
          (legacyEntriesKey ? record[legacyEntriesKey] : undefined);
        if (rawEntries && typeof rawEntries === "object") {
          const clean: Record<string, BundledManifestEntry> = {};
          for (const [id, value] of Object.entries(
            rawEntries as Record<string, unknown>,
          )) {
            if (typeof value === "string" && /^[0-9a-f]{64}$/.test(value)) {
              clean[id] = {
                lastSyncedHash: value,
                sourceRevision: "bundled:legacy",
                customized: false,
              };
              continue;
            }
            if (value && typeof value === "object") {
              const entry = value as Partial<BundledManifestEntry>;
              if (
                typeof entry.lastSyncedHash === "string" &&
                /^[0-9a-f]{64}$/.test(entry.lastSyncedHash) &&
                typeof entry.sourceRevision === "string" &&
                typeof entry.customized === "boolean"
              ) {
                clean[id] = {
                  lastSyncedHash: entry.lastSyncedHash,
                  sourceRevision: entry.sourceRevision,
                  customized: entry.customized,
                };
              }
            }
          }
          manifest = { version: MANIFEST_VERSION, entries: clean };
        }
      }
    }
  } catch {
  }
  manifestCache.set(cacheKey, {
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    ino: stat.ino,
    manifest,
  });
  if (manifestCache.size > 32) {
    const oldest = manifestCache.keys().next().value;
    if (oldest !== undefined) manifestCache.delete(oldest);
  }
  return manifest;
};

const writeManifest = async (
  manifestPath: string,
  manifest: BundledManifest,
): Promise<void> => {
  await ensurePrivateDir(path.dirname(manifestPath));
  const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
  const tempPath = `${manifestPath}.tmp`;
  await fs.writeFile(tempPath, serialized, "utf-8");
  await fs.rename(tempPath, manifestPath);
};

export const listTrackedBundledEntryIds = async (
  homeDir: string,
  options: Pick<
    BundledSyncOptions,
    "manifestFilename" | "legacyEntriesKey"
  > = {},
): Promise<string[]> => {
  const manifest = await readManifest(
    path.join(homeDir, options.manifestFilename ?? DEFAULT_MANIFEST_FILENAME),
    options.legacyEntriesKey,
  );
  return Object.keys(manifest?.entries ?? {}).sort((a, b) =>
    a.localeCompare(b),
  );
};

const manifestEntriesEqual = (
  a: Readonly<Record<string, BundledManifestEntry>>,
  b: Readonly<Record<string, BundledManifestEntry>>,
): boolean => {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    const left = a[key];
    const right = b[key];
    if (
      !left ||
      !right ||
      left.lastSyncedHash !== right.lastSyncedHash ||
      left.sourceRevision !== right.sourceRevision ||
      left.customized !== right.customized
    ) {
      return false;
    }
  }
  return true;
};

export const reconcileBundledEntriesEffect = (
  bundledDir: string,
  homeDir: string,
  adapter: BundledEntryAdapter,
  options: BundledSyncOptions = {},
): Effect.Effect<BundledSyncReport, unknown> =>
  Effect.gen(function* () {
    yield* tryIO(() => ensurePrivateDir(homeDir));

    const manifestPath = path.join(
      homeDir,
      options.manifestFilename ?? DEFAULT_MANIFEST_FILENAME,
    );
    const loadedManifest = yield* tryIO(() =>
      readManifest(manifestPath, options.legacyEntriesKey),
    );
    const manifest: BundledManifest = loadedManifest ?? {
      version: MANIFEST_VERSION,
      entries: {},
    };
    const sourceRevision = options.sourceRevision?.trim() || "bundled";
    const seedMissingOnly = options.seedMissingOnly === true;

    const includeBundledId = options.includeBundledId ?? (() => true);
    const [rawBundledIds, homeIds] = yield* tryIO(() =>
      Promise.all([adapter.listIds(bundledDir), adapter.listIds(homeDir)]),
    );
    const bundledIds = rawBundledIds.filter(includeBundledId);

    const actions: BundledSyncAction[] = [];
    const nextEntries: Record<string, BundledManifestEntry> = {
      ...manifest.entries,
    };

    // Pre-hash immutable bundled sources in parallel; defer each home hash until just before its own reconciliation.
    const bundledHashes = yield* tryIO(() =>
      Promise.all(
        bundledIds.map(async (id) => ({
          id,
          bundledHash: await adapter.hash(bundledDir, id),
        })),
      ),
    );

    const recordDiverged = (
      id: string,
      bundledHash: Sha256Hex,
      recorded: BundledManifestEntry | undefined,
    ) => {
      const recordedHash = recorded?.lastSyncedHash;
      nextEntries[id] = {
        lastSyncedHash: recordedHash ?? bundledHash,
        sourceRevision: recorded?.sourceRevision ?? sourceRevision,
        customized: true,
      };
      actions.push({
        type: "skip-user-modified",
        id,
        reason: recordedHash === undefined ? "no-manifest" : "diverged",
      });
    };

    const copyEntry = (id: string, expectedHomeHash: Sha256Hex | null) =>
      tryIO(() =>
        adapter.copyIfUnchanged
          ? adapter.copyIfUnchanged(bundledDir, homeDir, id, expectedHomeHash)
          : adapter.copy(bundledDir, homeDir, id).then(() => true),
      );

    for (const { id, bundledHash } of bundledHashes) {
      if (!bundledHash) continue;

      const homeHash = yield* tryIO(() => adapter.hash(homeDir, id));
      const recorded = manifest.entries[id];
      const recordedHash = recorded?.lastSyncedHash;

      if (homeHash === null) {
        const swapped = yield* copyEntry(id, null);
        if (swapped) {
          nextEntries[id] = {
            lastSyncedHash: bundledHash,
            sourceRevision,
            customized: false,
          };
          actions.push({ type: "seed", id, bundledHash });
          continue;
        }
        const concurrentHash = yield* tryIO(() => adapter.hash(homeDir, id));
        if (concurrentHash === bundledHash) {
          nextEntries[id] = {
            lastSyncedHash: bundledHash,
            sourceRevision,
            customized: false,
          };
          if (recordedHash !== bundledHash) {
            actions.push({ type: "adopt-identical", id, bundledHash });
          }
          continue;
        }
        recordDiverged(id, bundledHash, recorded);
        continue;
      }

      if (seedMissingOnly) {
        if (recorded) {
          nextEntries[id] = recorded;
          continue;
        }
        if (homeHash !== bundledHash) {
          actions.push({
            type: "skip-user-modified",
            id,
            reason: "no-manifest",
          });
          continue;
        }
      }

      if (homeHash === bundledHash) {
        nextEntries[id] = {
          lastSyncedHash: bundledHash,
          sourceRevision,
          customized: false,
        };
        if (recordedHash !== bundledHash) {
          actions.push({ type: "adopt-identical", id, bundledHash });
        }
        continue;
      }

      const untouched =
        (recordedHash !== undefined && recordedHash === homeHash) ||
        options.previouslyShipped?.[id]?.includes(homeHash) === true;
      if (!seedMissingOnly && untouched) {
        const swapped = yield* copyEntry(id, homeHash);
        if (swapped) {
          nextEntries[id] = {
            lastSyncedHash: bundledHash,
            sourceRevision,
            customized: false,
          };
          actions.push({ type: "update", id, bundledHash });
          continue;
        }
        const concurrentHash = yield* tryIO(() => adapter.hash(homeDir, id));
        if (concurrentHash === bundledHash) {
          nextEntries[id] = {
            lastSyncedHash: bundledHash,
            sourceRevision,
            customized: false,
          };
          if (recordedHash !== bundledHash) {
            actions.push({ type: "adopt-identical", id, bundledHash });
          }
          continue;
        }
        recordDiverged(id, bundledHash, recorded);
        continue;
      }

      recordDiverged(id, bundledHash, recorded);
    }

    const bundledIdSet = new Set(bundledIds);
    for (const id of options.removeObsolete === false ? [] : homeIds) {
      if (bundledIdSet.has(id)) continue;
      const recorded = manifest.entries[id];
      const recordedHash = recorded?.lastSyncedHash;
      if (recordedHash === undefined) {
        actions.push({ type: "ignore-user-entry", id });
        continue;
      }
      const homeHash = yield* tryIO(() => adapter.hash(homeDir, id));
      if (homeHash !== null && homeHash === recordedHash) {
        const removed = yield* tryIO(() =>
          adapter.removeIfUnchanged
            ? adapter.removeIfUnchanged(homeDir, id, recordedHash)
            : adapter.remove(homeDir, id).then(() => true),
        );
        if (removed) {
          delete nextEntries[id];
          actions.push({ type: "remove-obsolete", id });
          continue;
        }
      }
      nextEntries[id] = { ...recorded, customized: true };
      actions.push({ type: "skip-obsolete-user-modified", id });
    }

    if (
      loadedManifest === null ||
      !manifestEntriesEqual(manifest.entries, nextEntries)
    ) {
      yield* tryIO(() =>
        writeManifest(manifestPath, {
          version: MANIFEST_VERSION,
          entries: nextEntries,
        }),
      );
    }

    return { actions };
  });

export const summarizeBundledSync = (report: BundledSyncReport): string => {
  const tally = {
    seeded: 0,
    updated: 0,
    adopted: 0,
    preserved: 0,
    removed: 0,
    preservedObsolete: 0,
    ignored: 0,
  };
  for (const action of report.actions) {
    switch (action.type) {
      case "seed":
        tally.seeded += 1;
        break;
      case "update":
        tally.updated += 1;
        break;
      case "adopt-identical":
        tally.adopted += 1;
        break;
      case "skip-user-modified":
        tally.preserved += 1;
        break;
      case "remove-obsolete":
        tally.removed += 1;
        break;
      case "skip-obsolete-user-modified":
        tally.preservedObsolete += 1;
        break;
      case "ignore-user-entry":
        tally.ignored += 1;
        break;
    }
  }
  const parts: string[] = [];
  if (tally.seeded) parts.push(`seeded=${tally.seeded}`);
  if (tally.updated) parts.push(`updated=${tally.updated}`);
  if (tally.adopted) parts.push(`adopted=${tally.adopted}`);
  if (tally.preserved) parts.push(`preserved=${tally.preserved}`);
  if (tally.removed) parts.push(`removed=${tally.removed}`);
  if (tally.preservedObsolete)
    parts.push(`preservedObsolete=${tally.preservedObsolete}`);
  if (tally.ignored) parts.push(`ignored=${tally.ignored}`);
  return parts.length === 0 ? "no-op" : parts.join(" ");
};

const listSubdirectoryIds = async (dir: string): Promise<string[]> => {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
};

type DirectoryFileStat = { rel: string; full: string; sig: string };

const listDirectoryFilesWithStats = async (
  dir: string,
  prefix = "",
): Promise<DirectoryFileStat[]> => {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const nested = await Promise.all(
    entries.map(async (entry): Promise<DirectoryFileStat[]> => {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        return await listDirectoryFilesWithStats(full, rel);
      }
      if (entry.isFile()) {
        const stat = await fs.stat(full, { bigint: true }).catch(() => null);
        if (!stat) return [];
        return [
          {
            rel,
            full,
            sig: `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.ino}`,
          },
        ];
      }
      return [];
    }),
  );
  const out = nested.flat();
  if (!prefix) out.sort((a, b) => a.rel.localeCompare(b.rel));
  return out;
};

const pathExists = async (target: string): Promise<boolean> => {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
};

export const hashBundledUnitFiles = async (
  relativePaths: readonly string[],
  read: (relativePath: string) => Promise<Uint8Array>,
): Promise<Sha256Hex> => {
  const sorted = [...relativePaths].sort((a, b) => a.localeCompare(b));
  const contents = await Promise.all(sorted.map((rel) => read(rel)));
  const hash = createHash("sha256");
  for (let i = 0; i < sorted.length; i += 1) {
    hash.update(sorted[i]!, "utf8");
    hash.update("\0");
    hash.update(contents[i]!);
    hash.update("\0");
  }
  return hash.digest("hex");
};

const MAX_DIR_HASH_CACHE = 256;
const dirHashCache = new Map<string, { treeSig: string; hash: Sha256Hex }>();

const hashDirectoryUnit = async (
  dir: string,
  id: string,
): Promise<Sha256Hex | null> => {
  const unitDir = path.join(dir, id);
  const unitStat = await fs.stat(unitDir, { bigint: true }).catch(() => null);
  if (!unitStat) {
    dirHashCache.delete(unitDir);
    return null;
  }
  const files = await listDirectoryFilesWithStats(unitDir);
  const treeSig = files.map((file) => `${file.rel}=${file.sig}`).join("\0");
  const cached = dirHashCache.get(unitDir);
  if (cached && cached.treeSig === treeSig) {
    return cached.hash;
  }
  const contents = await Promise.all(files.map((file) => fs.readFile(file.full)));
  const hash = createHash("sha256");
  for (let i = 0; i < files.length; i += 1) {
    hash.update(files[i]!.rel, "utf8");
    hash.update("\0");
    hash.update(contents[i]!);
    hash.update("\0");
  }
  const digest = hash.digest("hex");
  dirHashCache.delete(unitDir);
  dirHashCache.set(unitDir, { treeSig, hash: digest });
  while (dirHashCache.size > MAX_DIR_HASH_CACHE) {
    const oldest = dirHashCache.keys().next().value;
    if (oldest === undefined) break;
    dirHashCache.delete(oldest);
  }
  return digest;
};

const hashDirectoryPathUncached = async (
  unitDir: string,
): Promise<Sha256Hex | null> => {
  const unitStat = await fs.stat(unitDir, { bigint: true }).catch(() => null);
  if (!unitStat) return null;
  const files = await listDirectoryFilesWithStats(unitDir);
  const contents = await Promise.all(files.map((file) => fs.readFile(file.full)));
  const hash = createHash("sha256");
  for (let i = 0; i < files.length; i += 1) {
    hash.update(files[i]!.rel, "utf8");
    hash.update("\0");
    hash.update(contents[i]!);
    hash.update("\0");
  }
  return hash.digest("hex");
};

const copyDirectoryUnit = async (
  srcDir: string,
  destDir: string,
  id: string,
  expectedHomeHash?: Sha256Hex | null,
): Promise<boolean> => {
  const checkExpected = expectedHomeHash !== undefined;
  await ensurePrivateDir(destDir);
  const source = path.join(srcDir, id);
  const target = path.join(destDir, id);
  const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const staging = path.join(destDir, `.${id}.staging-${nonce}`);
  const backup = path.join(destDir, `.${id}.backup-${nonce}`);
  await fs.rm(staging, { recursive: true, force: true });
  await fs.cp(source, staging, {
    recursive: true,
    force: true,
  });
  let movedExisting = false;
  try {
    const targetExists = await pathExists(target);
    if (checkExpected && expectedHomeHash === null && targetExists) {
      return false;
    }
    if (checkExpected && expectedHomeHash !== null && !targetExists) {
      return false;
    }
    if (targetExists) {
      if (checkExpected) {
        const liveHash = await hashDirectoryPathUncached(target);
        if (liveHash !== expectedHomeHash) {
          dirHashCache.delete(target);
          return false;
        }
      }
      await fs.rename(target, backup);
      movedExisting = true;
      if (checkExpected) {
        // Revalidate the isolated backup directory after rename so any edit racing the rename is preserved.
        const backupHash = await hashDirectoryPathUncached(backup);
        if (backupHash !== expectedHomeHash) {
          await fs.rename(backup, target);
          movedExisting = false;
          dirHashCache.delete(target);
          return false;
        }
      }
    }
    await fs.rename(staging, target);
    dirHashCache.delete(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (
      checkExpected &&
      expectedHomeHash === null &&
      !movedExisting &&
      (code === "EEXIST" || code === "ENOTEMPTY" || code === "EISDIR")
    ) {
      dirHashCache.delete(target);
      return false;
    }
    if (movedExisting && !(await pathExists(target))) {
      await fs.rename(backup, target).catch(() => {});
    }
    dirHashCache.delete(target);
    throw error;
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
  if (movedExisting) {
    await fs.rm(backup, { recursive: true, force: true }).catch(() => {});
  }
  return true;
};

export const createDirectoryEntryAdapter = (
  isValidId: (id: string) => boolean = () => true,
): BundledEntryAdapter => ({
  listIds: async (dir) => (await listSubdirectoryIds(dir)).filter(isValidId),
  hash: hashDirectoryUnit,
  copy: async (srcDir, destDir, id) => {
    await copyDirectoryUnit(srcDir, destDir, id);
  },
  copyIfUnchanged: async (srcDir, destDir, id, expectedHomeHash) =>
    await copyDirectoryUnit(srcDir, destDir, id, expectedHomeHash),
  remove: async (dir, id) => {
    const target = path.join(dir, id);
    await fs.rm(target, { recursive: true, force: true });
    dirHashCache.delete(target);
  },
  removeIfUnchanged: async (dir, id, expectedHomeHash) => {
    const target = path.join(dir, id);
    if (!(await pathExists(target))) {
      dirHashCache.delete(target);
      return false;
    }
    const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const backup = path.join(dir, `.${id}.remove-${nonce}`);
    await fs.rename(target, backup);
    const backupHash = await hashDirectoryPathUncached(backup);
    if (backupHash !== expectedHomeHash) {
      await fs.rename(backup, target);
      dirHashCache.delete(target);
      return false;
    }
    await fs.rm(backup, { recursive: true, force: true });
    dirHashCache.delete(target);
    return true;
  },
});

