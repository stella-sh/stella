import { promises as fs } from "node:fs";
import path from "node:path";

const GENERATED_SKILL_MARKERS = [
  "<!-- stella-connect-native-skill -->",
  "<!-- stella-connect-mcp-skill -->",
];

export const isGeneratedConnectorSkill = (skillMarkdown: string): boolean =>
  GENERATED_SKILL_MARKERS.some((marker) => skillMarkdown.includes(marker));

const MAX_NON_GENERATED_CACHE = 1_024;
const nonGeneratedSkillCache = new Map<
  string,
  { mtimeMs: number; ctimeMs: number; size: number; ino: number }
>();

export const removeGeneratedConnectorSkills = async (
  stellaDataDir: string,
): Promise<string[]> => {
  const root = path.join(stellaDataDir, "skills");
  const entries = await fs
    .readdir(root, { withFileTypes: true })
    .catch(() => []);
  const dirs = entries.filter((entry) => entry.isDirectory());
  const checks = await Promise.all(
    dirs.map(async (entry): Promise<string | null> => {
      const skillDir = path.join(root, entry.name);
      const skillPath = path.join(skillDir, "SKILL.md");
      const stat = await fs.stat(skillPath).catch(() => null);
      if (!stat?.isFile()) {
        nonGeneratedSkillCache.delete(skillPath);
        return null;
      }
      const cached = nonGeneratedSkillCache.get(skillPath);
      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.ctimeMs === stat.ctimeMs &&
        cached.size === stat.size &&
        cached.ino === stat.ino
      ) {
        return null;
      }
      const content = await fs.readFile(skillPath, "utf-8").catch(() => null);
      if (!content) return null;
      if (!isGeneratedConnectorSkill(content)) {
        nonGeneratedSkillCache.delete(skillPath);
        nonGeneratedSkillCache.set(skillPath, {
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          size: stat.size,
          ino: stat.ino,
        });
        while (nonGeneratedSkillCache.size > MAX_NON_GENERATED_CACHE) {
          const oldest = nonGeneratedSkillCache.keys().next().value;
          if (oldest === undefined) break;
          nonGeneratedSkillCache.delete(oldest);
        }
        return null;
      }
      nonGeneratedSkillCache.delete(skillPath);
      await fs.rm(skillDir, { recursive: true, force: true });
      return entry.name;
    }),
  );
  return checks.filter((name): name is string => name !== null);
};
