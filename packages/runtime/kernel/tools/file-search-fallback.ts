import { promises as fs, type Dirent } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import { MAX_OUTPUT_LINES, toPosix } from "./utils.js";

export type FileSearchRequest = {
  basePath: string;
  baseIsFile: boolean;
  pattern: string;
  caseInsensitive: boolean;
  glob?: string;
  type?: string;
  contextLines?: number;
  outputMode: string;
  maxResults: number;
};

/** `unsearched` says what the search left out: with it, finding nothing doesn't mean there is nothing. */
export type FileSearchAnswer = { results: string[]; unsearched?: string[] } | { error: string };

const SEARCH_DEADLINE_MS = 60_000;
const MAX_SEARCHED_FILE_BYTES = 16 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
const SKIPPED_DIRS = new Set([".git", "node_modules"]);

const TYPE_GLOBS: Record<string, string[]> = {
  c: ["*.[chH]"],
  cpp: ["*.{cpp,cc,cxx,hpp,hh,hxx,h,inl}"],
  css: ["*.{css,scss}"],
  go: ["*.go"],
  html: ["*.{htm,html,ejs}"],
  java: ["*.{java,jsp,jspx,properties}"],
  js: ["*.{js,jsx,vue,cjs,mjs}"],
  json: ["*.{json,sarif}", "composer.lock"],
  kotlin: ["*.{kt,kts}"],
  markdown: ["*.{markdown,md,mdown,mdwn,mdx,mkd,mkdn}"],
  py: ["*.{py,pyi}"],
  rust: ["*.rs"],
  sql: ["*.{sql,psql}"],
  swift: ["*.swift"],
  toml: ["*.toml", "Cargo.lock"],
  ts: ["*.{ts,tsx,cts,mts}"],
  txt: ["*.txt"],
  yaml: ["*.{yaml,yml}"],
};
const TYPE_ALIASES: Record<string, string> = { md: "markdown", python: "py", typescript: "ts" };

type PathFilter = (relativePath: string) => boolean;

// Like ripgrep's --glob: a pattern without a slash is about the file's name in any folder, and `!` excludes.
const globFilter = (glob: string): PathFilter => {
  const exclude = glob.startsWith("!");
  const pattern = (exclude ? glob.slice(1) : glob).replace(/\/$/, "");
  const anywhere = !pattern.includes("/");
  const isMatch = picomatch(pattern.replace(/^\//, ""), { dot: true });
  const matches: PathFilter = (file) => isMatch(anywhere ? path.posix.basename(file) : file);
  if (!exclude) return matches;
  return (file) => {
    const parts = file.split("/");
    return !parts.some((_, index) => matches(parts.slice(0, index + 1).join("/")));
  };
};

const typeFilter = (type: string): PathFilter | null => {
  const globs = TYPE_GLOBS[TYPE_ALIASES[type] ?? type];
  if (!globs) return null;
  const isMatch = picomatch(globs, { dot: true });
  return (file) => isMatch(path.posix.basename(file));
};

// What ripgrep counts as part of a word; JavaScript's own \w and \b know only ASCII letters.
const WORD = "\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\u200c\\u200d";
const WORD_START = `(?<![${WORD}])(?=[${WORD}])`;
const WORD_END = `(?<=[${WORD}])(?![${WORD}])`;
const ESCAPES: Record<string, string> = {
  w: `[${WORD}]`,
  W: `[^${WORD}]`,
  b: `(?:${WORD_START}|${WORD_END})`,
  B: `(?:(?<=[${WORD}])(?=[${WORD}])|(?<![${WORD}])(?![${WORD}]))`,
  "<": WORD_START,
  ">": WORD_END,
  A: "^",
  z: "$",
};
const CLASS_ESCAPES: Record<string, string> = { w: WORD };

/** A ripgrep (Rust) pattern as a JavaScript one. Throws where it can't mean the same, rather than quietly match less. */
const compilePattern = (pattern: string, caseInsensitive: boolean): RegExp => {
  const flags = /^\(\?([ims]+)\)/.exec(pattern);
  const body = flags ? pattern.slice(flags[0].length) : pattern;
  let source = "";
  let inClass = false;
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i]!;
    if (char === "\\") {
      const next = body[(i += 1)] ?? "";
      const own = (inClass ? CLASS_ESCAPES : ESCAPES)[next];
      if (next === "n") throw new Error("this search goes line by line, so a pattern can't hold a line break");
      if ((next === "b" && (inClass || body[i + 1] === "{")) || (next === "W" && inClass)) throw new Error(`\\${next} can't be used that way in this search`);
      if (own) source += own;
      else if (next === "d" || next === "D") source += next === "d" ? "\\p{Nd}" : "\\P{Nd}";
      else if (/[!-/:-@[-`{-~ ]/.test(next)) source += `\\x${next.charCodeAt(0).toString(16)}`;
      else source += `\\${next}`;
    } else if (inClass) {
      if (char === "[" && body[i + 1] === ":") throw new Error("classes such as [[:alpha:]] aren't available in this search; write the characters out");
      if ((char === "&" || char === "-" || char === "~") && body[i + 1] === char) throw new Error(`'${char}${char}' inside [...] isn't available in this search`);
      if (char === "]") inClass = false;
      source += char === "[" ? "\\[" : char;
    } else if (char === "[") {
      inClass = true;
      source += char;
      if (body[i + 1] === "^") source += body[(i += 1)];
      if (body[i + 1] === "]") source += `\\${body[(i += 1)]}`;
    } else if (body.startsWith("(?P<", i)) {
      source += "(?<";
      i += 3;
    } else source += char;
  }
  return new RegExp(source, caseInsensitive || flags?.[1]!.includes("i") ? "iu" : "u");
};

type Walked = { files: AsyncGenerator<string>; unreadable: { count: number } };

const walkFiles = (basePath: string): Walked => {
  const unreadable = { count: 0 };
  const files = (async function* () {
    const stack = [basePath];
    while (stack.length > 0) {
      const current = stack.pop()!;
      let entries: Dirent[];
      try {
        entries = await fs.readdir(current, { withFileTypes: true });
      } catch {
        unreadable.count += 1;
        continue;
      }
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRS.has(entry.name)) stack.push(full);
        } else if (entry.isFile()) yield full;
      }
    }
  })();
  return { files, unreadable };
};

const startsBinary = async (file: string): Promise<boolean> => {
  const handle = await fs.open(file, "r");
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(BINARY_SNIFF_BYTES), 0, BINARY_SNIFF_BYTES, 0);
    return buffer.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
};

const matchingLines = (lines: string[], regex: RegExp, limit: number): number[] => {
  const found: number[] = [];
  for (let index = 0; index < lines.length && found.length < limit; index += 1) {
    if (regex.test(lines[index]!)) found.push(index);
  }
  return found;
};

const contentRows = (file: string, lines: string[], found: number[], context: number): string[] => {
  if (context <= 0) return found.map((index) => `${file}:${index + 1}:${lines[index]}`);
  const hits = new Set(found);
  const rows: string[] = [];
  let last = -1;
  for (const hit of found) {
    const from = Math.max(last + 1, hit - context);
    if (last >= 0 && from > last + 1) rows.push("--");
    for (let index = from; index <= Math.min(lines.length - 1, hit + context); index += 1) {
      const mark = hits.has(index) ? ":" : "-";
      rows.push(`${file}${mark}${index + 1}${mark}${lines[index]}`);
      last = index;
    }
  }
  return rows;
};

export const searchFilesInProcess = async (request: FileSearchRequest): Promise<FileSearchAnswer> => {
  const { basePath, pattern, outputMode, maxResults } = request;
  let regex: RegExp;
  try {
    regex = compilePattern(pattern, request.caseInsensitive);
  } catch (error) {
    return { error: `Can't search for '${pattern}': ${(error as Error).message}. Escape metacharacters to search for literal text.` };
  }
  const ofType = request.type ? typeFilter(request.type) : null;
  if (request.type && !ofType) {
    return { error: `This search can't filter by the file type '${request.type}'. Name the files with glob instead, for example glob="*.${request.type}".` };
  }
  const inGlob = request.glob ? globFilter(toPosix(request.glob)) : null;

  const results: string[] = [];
  const unsearched: string[] = [];
  const deadline = performance.now() + SEARCH_DEADLINE_MS;
  const walked: Walked = request.baseIsFile
    ? { files: (async function* () { yield basePath; })(), unreadable: { count: 0 } }
    : walkFiles(basePath);
  let tooLarge = 0;
  for await (const file of walked.files) {
    if (performance.now() > deadline) {
      unsearched.push(`it stopped after ${SEARCH_DEADLINE_MS / 1000} seconds with files left; search a smaller folder`);
      break;
    }
    const relative = toPosix(request.baseIsFile ? path.basename(file) : path.relative(basePath, file));
    if ((ofType && !ofType(relative)) || (inGlob && !inGlob(relative))) continue;
    let content: Buffer;
    try {
      if ((await fs.stat(file)).size > MAX_SEARCHED_FILE_BYTES) {
        if (!(await startsBinary(file))) tooLarge += 1;
        continue;
      }
      content = await fs.readFile(file);
    } catch {
      walked.unreadable.count += 1;
      continue;
    }
    if (content.subarray(0, BINARY_SNIFF_BYTES).includes(0)) continue;
    const lines = content.toString("utf8").split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    const found = matchingLines(lines, regex, outputMode === "files_with_matches" ? 1 : maxResults);
    if (found.length === 0) continue;
    if (outputMode === "content") results.push(...contentRows(file, lines, found, request.contextLines ?? 0));
    else results.push(outputMode === "count" ? `${file}:${found.length}` : file);
    if (results.length > MAX_OUTPUT_LINES) {
      unsearched.push("it stopped at the most results it can show; narrow the pattern or the folder");
      break;
    }
  }
  if (walked.unreadable.count > 0) unsearched.push(`files or folders that couldn't be read: ${walked.unreadable.count}`);
  if (tooLarge > 0) unsearched.push(`text files over ${MAX_SEARCHED_FILE_BYTES / 1024 / 1024} MB, skipped: ${tooLarge}`);
  return unsearched.length > 0 ? { results, unsearched } : { results };
};
