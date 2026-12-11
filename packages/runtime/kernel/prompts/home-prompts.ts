import fs from "node:fs";
import path from "node:path";

import { resolveRuntimeSourceAsset } from "../shared/runtime-paths.js";
import { getRemotePromptBody } from "./remote-prompts.js";

const MAX_LOCAL_PROMPT_CACHE = 32;
const localPromptCache = new Map<
  string,
  { mtimeMs: number; ctimeMs: number; size: number; ino: number; content: string | undefined }
>();

const promptsDir = (): string =>
  process.env.STELLA_RUNTIME_PROMPTS_DIR?.trim() ||
  resolveRuntimeSourceAsset("extensions", "stella-runtime", "prompts");

export const readRuntimePrompt = (id: string): string | undefined => {
  const served = getRemotePromptBody(`prompts/${id}.md`);
  if (served) return served;
  const filePath = path.join(promptsDir(), `${id}.md`);
  try {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      localPromptCache.delete(filePath);
      return undefined;
    }
    const cached = localPromptCache.get(filePath);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.size === stat.size &&
      cached.ino === stat.ino
    ) {
      return cached.content;
    }
    const content = fs.readFileSync(filePath, "utf-8").trim() || undefined;
    localPromptCache.delete(filePath);
    localPromptCache.set(filePath, {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      ino: stat.ino,
      content,
    });
    while (localPromptCache.size > MAX_LOCAL_PROMPT_CACHE) {
      const oldest = localPromptCache.keys().next().value;
      if (oldest === undefined) break;
      localPromptCache.delete(oldest);
    }
    return content;
  } catch {
    localPromptCache.delete(filePath);
    return undefined;
  }
};
