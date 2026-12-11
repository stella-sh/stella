import fs from "node:fs";
import path from "node:path";
import { readRuntimePrompt } from "../prompts/home-prompts.js";

const PERSONALITY_FILE_RELATIVE = "PERSONALITY.md";
const MAX_PERSONALITY_CACHE = 16;

const personalityCache = new Map<
  string,
  { mtimeMs: number; ctimeMs: number; size: number; ino: number; text: string }
>();

const personalityFilePath = (stellaDataDir: string): string =>
  path.join(stellaDataDir, PERSONALITY_FILE_RELATIVE);

const bundledPersonality = (): string => {
  const content = readRuntimePrompt("personality");
  return content?.trim() ?? "";
};

export const readOrSeedPersonality = (stellaDataDir: string): string => {
  const filePath = personalityFilePath(stellaDataDir);
  try {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    if (stat?.isFile()) {
      const cached = personalityCache.get(filePath);
      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.ctimeMs === stat.ctimeMs &&
        cached.size === stat.size &&
        cached.ino === stat.ino
      ) {
        return cached.text.length > 0 ? cached.text : bundledPersonality();
      }
      const existing = fs.readFileSync(filePath, "utf-8").trim();
      personalityCache.delete(filePath);
      personalityCache.set(filePath, {
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        size: stat.size,
        ino: stat.ino,
        text: existing,
      });
      while (personalityCache.size > MAX_PERSONALITY_CACHE) {
        const oldest = personalityCache.keys().next().value;
        if (oldest === undefined) break;
        personalityCache.delete(oldest);
      }
      if (existing.length > 0) {
        return existing;
      }
    } else {
      personalityCache.delete(filePath);
    }
  } catch {
    personalityCache.delete(filePath);
  }

  return bundledPersonality();
};
