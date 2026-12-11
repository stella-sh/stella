import { promises as fs, statSync } from "node:fs";
import path from "node:path";

import { extractFrontmatter } from "../frontmatter.js";
import { renderInlineSkillCatalogBlock } from "./skill-catalog-render.js";

export type SkillCatalogEntry = {
  id: string;
  name: string;
  description: string;
  path: string;
  hasProgram: boolean;
};

export type SkillCatalogRenderOptions = {
  omitSkillIds?: readonly string[];
};

const SKILLS_DIR_NAME = "skills";
const SKILL_FILENAME = "SKILL.md";
const SCRIPTS_DIR_NAME = "scripts";
const PROGRAM_FILENAME = path.join(SCRIPTS_DIR_NAME, "program.ts");
const MAX_CACHED_HOMES = 16;

type SkillLocation = {
  id: string;
  dir: string;
  skillPath: string;
  scriptsDir: string;
  programPath: string;
  displayPath: string;
};

type StatStamp = {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
};

type CachedSkillRecord = {
  skillStamp: StatStamp | null;
  dirStamp: StatStamp | null;
  scriptsDirStamp: StatStamp | null;
  hasProgram: boolean;
  entry: SkillCatalogEntry;
};

type HomeCatalogCache = {
  skillsRoot: string;
  rootStamp: StatStamp | null;
  locations: SkillLocation[];
  byId: Map<string, CachedSkillRecord>;
  entries: SkillCatalogEntry[];
  renderedAll: string | null;
  inFlight: Promise<HomeCatalogCache> | null;
};

const homeCatalogCache = new Map<string, HomeCatalogCache>();

const sameStamp = (
  a: StatStamp | null,
  mtimeMs: number,
  ctimeMs: number,
  size: number,
  ino: number,
): boolean =>
  a !== null &&
  a.mtimeMs === mtimeMs &&
  a.ctimeMs === ctimeMs &&
  a.size === size &&
  a.ino === ino;

const statFileSync = (target: string) => {
  try {
    return statSync(target, { throwIfNoEntry: false }) ?? null;
  } catch {
    return null;
  }
};

const statDirSync = (target: string) => {
  try {
    const s = statSync(target, { throwIfNoEntry: false });
    return s && s.isDirectory() ? s : null;
  } catch {
    return null;
  }
};

const toStamp = (
  s: { mtimeMs: number; ctimeMs: number; size: number; ino: number } | null,
): StatStamp | null =>
  s ? { mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, size: s.size, ino: s.ino } : null;

const asNonEmptyString = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return /[\p{L}\p{N}]/u.test(trimmed) ? trimmed : null;
};

const parseLooseHeader = (
  content: string,
): {
  name?: string;
  description?: string;
} => {
  const out: { name?: string; description?: string } = {};
  let start = 0;
  for (let count = 0; count < 16 && start <= content.length; count += 1) {
    const nl = content.indexOf("\n", start);
    const end = nl === -1 ? content.length : nl;
    const rawLine =
      end > start && content.charCodeAt(end - 1) === 13
        ? content.slice(start, end - 1)
        : content.slice(start, end);
    const match = rawLine.match(
      /^\s*(?:#+\s*)?(name|description)\s*:\s*(.+?)\s*$/iu,
    );
    if (match) {
      const key = match[1]?.toLowerCase();
      const value = match[2]?.trim();
      if (key && value) {
        if (key === "name") out.name = value;
        if (key === "description") out.description = value;
      }
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return out;
};

type DirStatResult =
  | { kind: "dir"; stat: ReturnType<typeof statSync> & { mtimeMs: number; ctimeMs: number; size: number; ino: number } }
  | { kind: "missing" }
  | { kind: "error" };

const statRootDirSync = (target: string): DirStatResult => {
  try {
    const s = statSync(target, { throwIfNoEntry: false });
    if (!s || !s.isDirectory()) return { kind: "missing" };
    return { kind: "dir", stat: s };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    return { kind: "error" };
  }
};

const listSkillLocations = async (
  skillsRoot: string,
): Promise<{ kind: "ok"; locations: SkillLocation[] } | { kind: "error" }> => {
  let entries;
  try {
    entries = await fs.readdir(skillsRoot, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { kind: "ok", locations: [] };
    }
    return { kind: "error" };
  }
  const locations: SkillLocation[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const id = entry.name;
    const dir = path.join(skillsRoot, id);
    locations.push({
      id,
      dir,
      skillPath: path.join(dir, SKILL_FILENAME),
      scriptsDir: path.join(dir, SCRIPTS_DIR_NAME),
      programPath: path.join(dir, PROGRAM_FILENAME),
      displayPath: path.posix.join(
        "~/.stella",
        SKILLS_DIR_NAME,
        id,
        SKILL_FILENAME,
      ),
    });
  }
  locations.sort((a, b) => a.id.localeCompare(b.id));
  return { kind: "ok", locations };
};

const resolveProgramState = (
  location: SkillLocation,
  prev: CachedSkillRecord | undefined,
): { dirStamp: StatStamp | null; scriptsDirStamp: StatStamp | null; hasProgram: boolean } => {
  if (prev) {
    if (prev.hasProgram) {
      if (statFileSync(location.programPath) !== null) {
        return {
          dirStamp: prev.dirStamp,
          scriptsDirStamp: prev.scriptsDirStamp,
          hasProgram: true,
        };
      }
      const scriptsStat = statDirSync(location.scriptsDir);
      return {
        dirStamp: scriptsStat === null ? toStamp(statDirSync(location.dir)) : prev.dirStamp,
        scriptsDirStamp: toStamp(scriptsStat),
        hasProgram: false,
      };
    }
    if (prev.scriptsDirStamp !== null) {
      const scriptsStat = statDirSync(location.scriptsDir);
      if (
        scriptsStat &&
        sameStamp(
          prev.scriptsDirStamp,
          scriptsStat.mtimeMs,
          scriptsStat.ctimeMs,
          scriptsStat.size,
          scriptsStat.ino,
        )
      ) {
        return {
          dirStamp: prev.dirStamp,
          scriptsDirStamp: prev.scriptsDirStamp,
          hasProgram: false,
        };
      }
      if (!scriptsStat) {
        return {
          dirStamp: toStamp(statDirSync(location.dir)),
          scriptsDirStamp: null,
          hasProgram: false,
        };
      }
      return {
        dirStamp: prev.dirStamp,
        scriptsDirStamp: toStamp(scriptsStat),
        hasProgram: statFileSync(location.programPath) !== null,
      };
    }
    const dirStat = statDirSync(location.dir);
    if (
      dirStat &&
      sameStamp(prev.dirStamp, dirStat.mtimeMs, dirStat.ctimeMs, dirStat.size, dirStat.ino)
    ) {
      return { dirStamp: prev.dirStamp, scriptsDirStamp: null, hasProgram: false };
    }
    const scriptsStat = statDirSync(location.scriptsDir);
    return {
      dirStamp: toStamp(dirStat),
      scriptsDirStamp: toStamp(scriptsStat),
      hasProgram: scriptsStat !== null && statFileSync(location.programPath) !== null,
    };
  }

  // Cold path: check scripts/ first (avoids stating program.ts on skills without scripts/).
  const scriptsStat = statDirSync(location.scriptsDir);
  if (scriptsStat !== null) {
    if (statFileSync(location.programPath) !== null) {
      return { dirStamp: null, scriptsDirStamp: null, hasProgram: true };
    }
    return { dirStamp: null, scriptsDirStamp: toStamp(scriptsStat), hasProgram: false };
  }
  return { dirStamp: toStamp(statDirSync(location.dir)), scriptsDirStamp: null, hasProgram: false };
};

const buildSkillEntry = async (
  location: SkillLocation,
  hasSkillFile: boolean,
  hasProgram: boolean,
): Promise<SkillCatalogEntry> => {
  const skillId = location.id;
  const docs = hasSkillFile
    ? await fs.readFile(location.skillPath, "utf-8").catch(() => "")
    : "";

  const parsed = docs ? extractFrontmatter(docs) : { metadata: {}, body: "" };
  let name = asNonEmptyString(parsed.metadata.name);
  let description = asNonEmptyString(parsed.metadata.description);
  if (docs && (!name || !description)) {
    const looseHeader = parseLooseHeader(docs);
    name ??= asNonEmptyString(looseHeader.name);
    description ??= asNonEmptyString(looseHeader.description);
  }

  return {
    id: skillId,
    name: name ?? skillId,
    description: description ?? skillId,
    path: location.displayPath,
    hasProgram,
  };
};

const getOrCreateHomeCache = (stellaAppDir: string): HomeCatalogCache => {
  const key = path.resolve(stellaAppDir);
  let cached = homeCatalogCache.get(key);
  if (cached) {
    homeCatalogCache.delete(key);
    homeCatalogCache.set(key, cached);
    return cached;
  }
  cached = {
    skillsRoot: path.join(key, SKILLS_DIR_NAME),
    rootStamp: null,
    locations: [],
    byId: new Map(),
    entries: [],
    renderedAll: null,
    inFlight: null,
  };
  homeCatalogCache.set(key, cached);
  while (homeCatalogCache.size > MAX_CACHED_HOMES) {
    const oldest = homeCatalogCache.keys().next().value;
    if (oldest === undefined) break;
    homeCatalogCache.delete(oldest);
  }
  return cached;
};

const refreshHomeCatalog = async (
  stellaAppDir: string,
): Promise<HomeCatalogCache> => {
  const cache = getOrCreateHomeCache(stellaAppDir);
  if (cache.inFlight) return await cache.inFlight;

  const work = (async (): Promise<HomeCatalogCache> => {
    const rootResult = statRootDirSync(cache.skillsRoot);
    if (rootResult.kind === "error") {
      // Transient stat error: preserve prior cached entries and leave rootStamp uncommitted so next call retries.
      return cache;
    }
    if (rootResult.kind === "missing") {
      if (cache.rootStamp !== null || cache.entries.length > 0 || cache.renderedAll === null) {
        cache.rootStamp = null;
        cache.locations = [];
        cache.byId.clear();
        cache.entries = [];
        cache.renderedAll = renderInlineSkillCatalogBlock([]);
      }
      return cache;
    }
    const rootStat = rootResult.stat;

    let structureChanged = false;
    if (
      !sameStamp(
        cache.rootStamp,
        rootStat.mtimeMs,
        rootStat.ctimeMs,
        rootStat.size,
        rootStat.ino,
      )
    ) {
      const listed = await listSkillLocations(cache.skillsRoot);
      if (listed.kind === "ok") {
        const nextLocations = listed.locations;
        const nextIds = new Set(nextLocations.map((loc) => loc.id));
        for (const id of cache.byId.keys()) {
          if (!nextIds.has(id)) cache.byId.delete(id);
        }
        cache.locations = nextLocations;
        cache.rootStamp = toStamp(rootStat);
        structureChanged = true;
      }
      // On transient readdir error (listed.kind === "error"), do NOT commit rootStamp or wipe prior entries.
    }

    const toReload: Array<{
      location: SkillLocation;
      skillStamp: StatStamp | null;
      dirStamp: StatStamp | null;
      scriptsDirStamp: StatStamp | null;
      hasProgram: boolean;
    }> = [];
    let anyChanged = structureChanged;

    for (const location of cache.locations) {
      const prev = cache.byId.get(location.id);
      const skillStat = statFileSync(location.skillPath);
      const skillUnchanged =
        prev !== undefined &&
        (skillStat === null
          ? prev.skillStamp === null
          : sameStamp(
              prev.skillStamp,
              skillStat.mtimeMs,
              skillStat.ctimeMs,
              skillStat.size,
              skillStat.ino,
            ));
      const prog = resolveProgramState(location, prev);

      if (skillUnchanged && prev) {
        if (prev.hasProgram === prog.hasProgram) {
          prev.dirStamp = prog.dirStamp;
          prev.scriptsDirStamp = prog.scriptsDirStamp;
          continue;
        }
        prev.dirStamp = prog.dirStamp;
        prev.scriptsDirStamp = prog.scriptsDirStamp;
        prev.hasProgram = prog.hasProgram;
        prev.entry = { ...prev.entry, hasProgram: prog.hasProgram };
        anyChanged = true;
        continue;
      }

      toReload.push({
        location,
        skillStamp: toStamp(skillStat),
        dirStamp: prog.dirStamp,
        scriptsDirStamp: prog.scriptsDirStamp,
        hasProgram: prog.hasProgram,
      });
    }

    if (toReload.length > 0) {
      const rebuilt = await Promise.all(
        toReload.map(async (item) => ({
          item,
          entry: await buildSkillEntry(
            item.location,
            item.skillStamp !== null,
            item.hasProgram,
          ),
        })),
      );
      for (const { item, entry } of rebuilt) {
        cache.byId.set(item.location.id, {
          skillStamp: item.skillStamp,
          dirStamp: item.dirStamp,
          scriptsDirStamp: item.scriptsDirStamp,
          hasProgram: item.hasProgram,
          entry,
        });
      }
      anyChanged = true;
    }

    if (anyChanged || cache.entries.length !== cache.locations.length) {
      cache.entries = cache.locations.map((loc) => cache.byId.get(loc.id)!.entry);
      cache.renderedAll = null;
    }

    return cache;
  })();

  cache.inFlight = work;
  try {
    return await work;
  } finally {
    if (cache.inFlight === work) cache.inFlight = null;
  }
};

export const listSkillCatalogEntries = async (
  stellaAppDir: string,
  options: SkillCatalogRenderOptions = {},
): Promise<SkillCatalogEntry[]> => {
  const cache = await refreshHomeCatalog(stellaAppDir);
  const omit = options.omitSkillIds;
  if (!omit || omit.length === 0) return [...cache.entries];
  const omitted = new Set(omit);
  return cache.entries.filter((entry) => !omitted.has(entry.id));
};

export const renderSkillCatalogBlock = async (
  stellaAppDir: string,
  options: SkillCatalogRenderOptions = {},
): Promise<string> => {
  const cache = await refreshHomeCatalog(stellaAppDir);
  const omit = options.omitSkillIds;
  if (!omit || omit.length === 0) {
    return (cache.renderedAll ??= renderInlineSkillCatalogBlock(cache.entries));
  }
  const omitted = new Set(omit);
  return renderInlineSkillCatalogBlock(
    cache.entries.filter((entry) => !omitted.has(entry.id)),
  );
};
