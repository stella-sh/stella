import { promises as fs } from "node:fs";
import path from "node:path";

import * as Effect from "effect/Effect";

import {
  createDirectoryEntryAdapter,
  listTrackedBundledEntryIds,
  reconcileBundledEntriesEffect,
  type BundledSyncReport,
} from "./bundled-sync.js";

export { summarizeBundledSync as summarizeSkillsSync } from "./bundled-sync.js";

const USER_PROFILE_SKILL_ID = "user-profile";
const PLATFORM_SKILL_IDS: Partial<Record<NodeJS.Platform, readonly string[]>> =
  {
    darwin: ["stella-computer-macos"],
    win32: ["stella-computer-windows"],
    linux: ["stella-computer-linux"],
  };
const PLATFORM_EXCLUSIVE_SKILL_IDS = new Set(
  Object.values(PLATFORM_SKILL_IDS).flat(),
);

export type SkillsSyncOptions = {
  platform?: NodeJS.Platform;
};

export type SkillsSyncReport = BundledSyncReport;

const isBundledSkillIncludedForPlatform = (
  skillId: string,
  platform: NodeJS.Platform,
): boolean => {
  if (!PLATFORM_EXCLUSIVE_SKILL_IDS.has(skillId)) {
    return true;
  }
  return PLATFORM_SKILL_IDS[platform]?.includes(skillId) === true;
};

export const SHIPPED_SKILL_HASHES_FILENAME = "shipped-skill-hashes.json";

const shippedSkillHashesCache = new Map<
  string,
  { sig: string; hashes: Record<string, string[]> }
>();

const readShippedSkillHashes = async (
  bundledSkillsDir: string,
): Promise<Record<string, string[]>> => {
  const filePath = path.join(
    path.dirname(bundledSkillsDir),
    SHIPPED_SKILL_HASHES_FILENAME,
  );
  try {
    const stat = await fs.stat(filePath, { bigint: true });
    const sig = `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.ino}`;
    const cached = shippedSkillHashesCache.get(filePath);
    if (cached && cached.sig === sig) return cached.hashes;
    const parsed = JSON.parse(await fs.readFile(filePath, "utf-8")) as unknown;
    const hashes =
      parsed && typeof parsed === "object"
        ? Object.fromEntries(
            Object.entries(parsed as Record<string, unknown>).filter(
              (entry): entry is [string, string[]] =>
                Array.isArray(entry[1]) &&
                entry[1].every((hash) => typeof hash === "string"),
            ),
          )
        : {};
    shippedSkillHashesCache.clear();
    shippedSkillHashesCache.set(filePath, { sig, hashes });
    return hashes;
  } catch {
    shippedSkillHashesCache.delete(filePath);
    return {};
  }
};

const bundledSkillAdapter = createDirectoryEntryAdapter(
  (id) => id !== USER_PROFILE_SKILL_ID,
);

export const reconcileBundledSkillsEffect = (
  bundledSkillsDir: string,
  homeSkillsDir: string,
  options: SkillsSyncOptions = {},
): Effect.Effect<SkillsSyncReport, unknown> => {
  const platform = options.platform ?? process.platform;
  return Effect.flatMap(
    Effect.promise(() => readShippedSkillHashes(bundledSkillsDir)),
    (previouslyShipped) =>
      reconcileBundledEntriesEffect(
        bundledSkillsDir,
        homeSkillsDir,
        bundledSkillAdapter,
        {
          includeBundledId: (id) =>
            isBundledSkillIncludedForPlatform(id, platform),
          legacyEntriesKey: "skills",
          previouslyShipped,
        },
      ),
  );
};

export const listTrackedBundledSkillIds = (
  homeSkillsDir: string,
): Promise<string[]> =>
  listTrackedBundledEntryIds(homeSkillsDir, { legacyEntriesKey: "skills" });
