import { MEMORY_FILE_MAX_CHARS, memorySha, type MemoryFileInfo } from "@stella/node-shared/memory/memory-client.js";
import {
  MAIN_MEMORY_INJECTED_MAX_CHARS,
  MAIN_MEMORY_RELATIVE_PATH,
  MEMORIES_DIR,
  RULES_MEMORY_RELATIVE_PATH,
} from "@stella/node-shared/memory/memory-layout.js";
import {
  foldLegacyRules,
  generateRulesCompat,
  hasCurrentRulesCompatMark,
  keepRulesOnLegacyMainWrite,
  MEMORY_LAYOUT_BACKUP_DIR,
  memoryLayoutOf,
  migrateMemoryLayout,
  repairStandingRules,
} from "@stella/node-shared/memory/memory-layout-2.js";
import type { WorldListingEntry } from "../../world/types.js";
import { WORLD_STELLA_DIR, worldStellaPath, type MemoryWorld } from "../../world-memory.js";
import type { Migration, OwnerContext, OwnerDbReader } from "../registry.js";

export const MEMORY_LAYOUT_MIGRATION: Migration = {
  id: "home.5-memory-layout",
  statements: [
    `CREATE TABLE memory_layout (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       memory_epoch TEXT NOT NULL,
       migrated_at INTEGER NOT NULL,
       manifest_json TEXT,
       rules_generated TEXT,
       rules_retired_at INTEGER,
       main_sha TEXT,
       rules_sha TEXT,
       checked_at INTEGER NOT NULL
     )`,
  ],
};

export const MEMORY_LAYOUT_TABLES = ["memory_layout"] as const;

export const MEMORY_LAYOUT_CAPABILITY = "memory-layout-2";
const COMPAT_DEVICE_WINDOW_MS = 30 * 24 * 60 * 60_000;
const COMPAT_CHECK_EVERY_MS = 60 * 60_000;
const COMMIT_ATTEMPTS = 3;
const LIMITS = { mainChars: MAIN_MEMORY_INJECTED_MAX_CHARS, fileChars: MEMORY_FILE_MAX_CHARS };

type LayoutRow = {
  memory_epoch: string;
  migrated_at: number;
  rules_generated: string | null;
  rules_retired_at: number | null;
  main_sha: string | null;
  rules_sha: string | null;
  checked_at: number;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const shaOf = (text: string) => memorySha(encoder.encode(text));

const readRow = (db: OwnerDbReader): LayoutRow | null =>
  db.one<LayoutRow>(
    `SELECT memory_epoch, migrated_at, rules_generated, rules_retired_at, main_sha, rules_sha, checked_at
       FROM memory_layout WHERE id = 1`,
  );

/** The rules.md the migration backed up, for a memory the first compatibility generator left with its legacy rules at
 *  the end of the preferences. */
const backedUpRules = async (db: OwnerDbReader, world: MemoryWorld): Promise<string | null> => {
  const row = db.one<{ manifest_json: string | null }>(`SELECT manifest_json FROM memory_layout WHERE id = 1`);
  let backup: unknown;
  try {
    backup = row?.manifest_json ? (JSON.parse(row.manifest_json) as { backup?: unknown }).backup : undefined;
  } catch {
    return null;
  }
  if (typeof backup !== "string" || !backup) return null;
  const bytes = await world.readFile(`${backup}/${RULES_MEMORY_RELATIVE_PATH}`).catch(() => null);
  return bytes ? decoder.decode(bytes) : null;
};

/** Layout 2 is in place for this memory epoch. */
export const memoryLayoutDone = (db: OwnerDbReader, epoch: string): boolean => readRow(db)?.memory_epoch === epoch;

export type MemoryLayoutAccess = {
  world: () => Promise<MemoryWorld>;
  epoch: string;
  fence: () => Promise<string>;
};

const saveRow = (ctx: OwnerContext, row: LayoutRow, manifest?: unknown): void => {
  ctx.db.run(
    `INSERT INTO memory_layout
       (id, memory_epoch, migrated_at, manifest_json, rules_generated, rules_retired_at, main_sha, rules_sha, checked_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       memory_epoch = excluded.memory_epoch, migrated_at = excluded.migrated_at,
       manifest_json = COALESCE(excluded.manifest_json, memory_layout.manifest_json),
       rules_generated = excluded.rules_generated, rules_retired_at = excluded.rules_retired_at,
       main_sha = excluded.main_sha, rules_sha = excluded.rules_sha, checked_at = excluded.checked_at`,
    row.memory_epoch,
    row.migrated_at,
    manifest === undefined ? null : JSON.stringify(manifest),
    row.rules_generated,
    row.rules_retired_at,
    row.main_sha,
    row.rules_sha,
    row.checked_at,
  );
};

const memoryFiles = async (world: MemoryWorld): Promise<MemoryFileInfo[]> => {
  const listed = await world.list(worldStellaPath(MEMORIES_DIR), { limit: 10_000 });
  if (listed.cursor !== undefined) throw new Error("Cloud memory holds more files than the layout update handles.");
  return listed.entries.flatMap((entry) =>
    entry.kind === "file" && entry.sha256
      ? [{ path: entry.path.slice(WORLD_STELLA_DIR.length + 1), size: entry.size, sha: entry.sha256, updatedAt: entry.mtime }]
      : [],
  );
};

const readTexts = async (world: MemoryWorld, paths: readonly string[]): Promise<Record<string, string>> => {
  const full = paths.map(worldStellaPath);
  const bytes = world.readFiles ? await world.readFiles(full) : await Promise.all(full.map((path) => world.readFile(path)));
  const out: Record<string, string> = {};
  paths.forEach((path, index) => {
    const value = bytes[index];
    if (value) out[path] = decoder.decode(value);
  });
  return out;
};

type Change = { writes: Record<string, string>; deletes: string[]; copies?: Array<{ path: string; from: MemoryFileInfo }> };

/** One atomic world commit of `change` over exactly the revision `reads` were taken at. */
const commit = async (
  world: MemoryWorld,
  revision: number,
  reads: readonly string[],
  change: Change,
): Promise<"committed" | "conflict"> => {
  const entries: WorldListingEntry[] = [];
  for (const [path, text] of Object.entries(change.writes)) {
    const bytes = encoder.encode(text);
    const sha = await memorySha(bytes);
    await world.putBlob(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      { sha256: sha, size: bytes.byteLength },
    );
    entries.push({ path: worldStellaPath(path), kind: "file", mode: 0o644, size: bytes.byteLength, sha256: sha });
  }
  for (const copy of change.copies ?? []) {
    entries.push({ path: copy.path, kind: "file", mode: 0o644, size: copy.from.size, sha256: copy.from.sha });
  }
  const committed = await world.commitShell({
    baseRevision: revision,
    reads: {
      paths: reads.map(worldStellaPath),
      children: [worldStellaPath(MEMORIES_DIR), worldStellaPath(`${MEMORIES_DIR}/areas`)],
    },
    entries,
    deleted: change.deletes.map(worldStellaPath),
  });
  if (committed.status === "committed") return "committed";
  if (committed.status === "missing_blobs") throw new Error("The workspace did not keep the memory layout update's content.");
  return "conflict";
};

const compatStillNeeded = async (ctx: OwnerContext): Promise<boolean> => {
  const devices = await ctx.host.deviceDestinations().catch(() => null);
  if (!devices) return true;
  const recent = devices.filter((device) => device.online || (device.lastSeenAt ?? 0) >= ctx.now - COMPAT_DEVICE_WINDOW_MS);
  return recent.some((device) => !device.availability?.capabilities?.includes(MEMORY_LAYOUT_CAPABILITY));
};

const backupStamp = (now: number) => new Date(now).toISOString().replace(/[:.]/gu, "-");

/**
 * Puts this owner's cloud memory on layout 2 and keeps it there: migrates once per memory epoch (backup and every
 * change in one commit), folds a rules.md an older Stella wrote back into main.md, regenerates the compatibility
 * rules.md, and retires it once every recent desktop understands layout 2. Returns 2 once the layout is in place.
 */
export const ensureMemoryLayout = async (ctx: OwnerContext, access: MemoryLayoutAccess): Promise<2 | undefined> => {
  for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt += 1) {
    const world = await access.world();
    const { revision } = await world.head();
    await access.fence();
    const files = await memoryFiles(world);
    const shaAt = (path: string) => files.find((file) => file.path === path)?.sha ?? null;
    const mainSha = shaAt(MAIN_MEMORY_RELATIVE_PATH);
    const rulesSha = shaAt(RULES_MEMORY_RELATIVE_PATH);
    const row = readRow(ctx.db);
    const current = row?.memory_epoch === access.epoch ? row : null;
    if (
      current &&
      current.main_sha === mainSha &&
      current.rules_sha === rulesSha &&
      (current.rules_retired_at !== null ||
        (hasCurrentRulesCompatMark(current.rules_generated) && ctx.now - current.checked_at < COMPAT_CHECK_EVERY_MS))
    ) {
      return 2;
    }
    const texts = await readTexts(world, [MAIN_MEMORY_RELATIVE_PATH, RULES_MEMORY_RELATIVE_PATH]);
    const main = texts[MAIN_MEMORY_RELATIVE_PATH] ?? "";
    const rules = texts[RULES_MEMORY_RELATIVE_PATH] ?? null;

    if (memoryLayoutOf(main) !== 2) {
      const all = await readTexts(world, files.map((file) => file.path));
      const migration = migrateMemoryLayout(all, { rules: "compat", limits: LIMITS });
      if (!migration) {
        saveRow(ctx, {
          memory_epoch: access.epoch,
          migrated_at: ctx.now,
          rules_generated: null,
          rules_retired_at: null,
          main_sha: mainSha,
          rules_sha: rulesSha,
          checked_at: ctx.now,
        });
        return 2;
      }
      const backup = `${WORLD_STELLA_DIR}/${MEMORY_LAYOUT_BACKUP_DIR}/${backupStamp(ctx.now)}`;
      const outcome = await commit(world, revision, files.map((file) => file.path), {
        ...migration,
        copies: files.map((file) => ({ path: `${backup}/${file.path}`, from: file })),
      });
      if (outcome === "conflict") continue;
      const rulesText = migration.writes[RULES_MEMORY_RELATIVE_PATH] ?? null;
      saveRow(
        ctx,
        {
          memory_epoch: access.epoch,
          migrated_at: ctx.now,
          rules_generated: rulesText,
          rules_retired_at: null,
          main_sha: await shaOf(migration.writes[MAIN_MEMORY_RELATIVE_PATH]!),
          rules_sha: rulesText === null ? null : await shaOf(rulesText),
          checked_at: ctx.now,
        },
        { ...migration.manifest, backup, files: files.length },
      );
      console.log(JSON.stringify({ event: "memory_layout.migrated", ownerId: ctx.ownerId, ...migration.manifest }));
      return 2;
    }

    const lastGenerated = current?.rules_generated ?? null;
    const retired = current?.rules_retired_at ?? null;
    const fold = rules === null ? null : foldLegacyRules({ main, rules, lastGenerated: lastGenerated ?? generateRulesCompat(main) });
    const folded = fold?.changed ? fold.main : main;
    // Migrated by the first generator (no mark yet): its legacy rules went to the end of the preferences; move them
    // into their own section first so the compatibility copy leads with them. Once per memory.
    const repaired =
      retired === null && current && !hasCurrentRulesCompatMark(lastGenerated)
        ? repairStandingRules(folded, await backedUpRules(ctx.db, world))
        : null;
    const nextMain = repaired ?? folded;
    const retireNow = retired === null && !(await compatStillNeeded(ctx));
    const keepCompat = retired === null && !retireNow;
    const generated = generateRulesCompat(nextMain);
    const change: Change = { writes: {}, deletes: [] };
    if (nextMain !== main) change.writes[MAIN_MEMORY_RELATIVE_PATH] = nextMain;
    if (keepCompat && rules !== generated) change.writes[RULES_MEMORY_RELATIVE_PATH] = generated;
    if (!keepCompat && rules !== null) change.deletes.push(RULES_MEMORY_RELATIVE_PATH);
    if (Object.keys(change.writes).length || change.deletes.length) {
      const outcome = await commit(world, revision, [MAIN_MEMORY_RELATIVE_PATH, RULES_MEMORY_RELATIVE_PATH], change);
      if (outcome === "conflict") continue;
    }
    if (fold?.changed) {
      console.log(JSON.stringify({ event: "memory_layout.folded", ownerId: ctx.ownerId, added: fold.added.length, removed: fold.removed.length }));
    }
    saveRow(ctx, {
      memory_epoch: access.epoch,
      migrated_at: current?.migrated_at ?? ctx.now,
      rules_generated: keepCompat ? generated : lastGenerated ?? generated,
      rules_retired_at: retired ?? (retireNow ? ctx.now : null),
      main_sha: await shaOf(nextMain),
      rules_sha: keepCompat ? await shaOf(generated) : null,
      checked_at: ctx.now,
    });
    return 2;
  }
  return memoryLayoutDone(ctx.db, access.epoch) ? 2 : undefined;
};

/** A main.md write from a client that doesn't know layout 2: keep the preference lines it dropped that are still in
 *  the generated rules.md (its prompt keeps rules in rules.md). */
export const legacyMainWrite = async (
  ctx: OwnerContext,
  access: MemoryLayoutAccess,
  content: string,
): Promise<string> => {
  const row = readRow(ctx.db);
  if (row?.memory_epoch !== access.epoch) return content;
  const before = (await readTexts(await access.world(), [MAIN_MEMORY_RELATIVE_PATH]))[MAIN_MEMORY_RELATIVE_PATH] ?? null;
  return keepRulesOnLegacyMainWrite({ before, incoming: content, generatedRules: row.rules_generated }).main;
};