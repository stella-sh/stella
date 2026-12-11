import path from "node:path";
import { globToRegExp, readFileSafe, toPosix, walkFiles } from "./utils.js";

export type FileSearchRequest = {
  basePath: string;
  baseIsFile: boolean;
  pattern: string;
  caseInsensitive: boolean;
  glob?: string;
  outputMode: string;
  maxResults: number;
};

export type FileSearchAnswer = { results: string[] } | { error: string };

export const searchFilesInProcess = async (request: FileSearchRequest): Promise<FileSearchAnswer> => {
  const { basePath, pattern, caseInsensitive, glob, outputMode, maxResults } = request;
  const files = request.baseIsFile ? [basePath] : await walkFiles(basePath);
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, caseInsensitive ? "gi" : "g");
  } catch (error) {
    return {
      error: `Invalid regular expression '${pattern}': ${(error as Error).message}. Escape metacharacters to search for literal text.`,
    };
  }
  const results: string[] = [];

  const globRegex = glob ? globToRegExp(toPosix(glob)) : null;

  for (const file of files) {
    if (globRegex) {
      const rel = toPosix(path.relative(basePath, file));
      if (!globRegex.test(rel)) continue;
    }
    try {
      const read = await readFileSafe(file);
      if (!read.ok) continue;
      const lines = read.content.split("\n");
      let matchCount = 0;
      lines.forEach((line, index) => {
        if (regex.test(line)) {
          matchCount += 1;
          if (outputMode === "content") {
            results.push(`${file}:${index + 1}:${line}`);
          }
        }
        regex.lastIndex = 0;
      });
      if (matchCount > 0) {
        if (outputMode === "files_with_matches") {
          results.push(file);
        } else if (outputMode === "count") {
          results.push(`${file}:${matchCount}`);
        }
      }
    } catch {
    }
    if (results.length >= maxResults) break;
  }
  return { results };
};