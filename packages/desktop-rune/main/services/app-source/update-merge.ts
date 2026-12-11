import { promises as fs } from "node:fs";
import path from "node:path";
import { BUILTIN_MERGE_CONFIG, git, gitRaw, run } from "@stella/node-shared/app-source/git.js";
import { removeScratchDir } from "@stella/node-shared/app-source/dir-links.js";
import { ensurePackageSet, ignoreLinkedModules, linkPackageSet } from "@stella/node-shared/app-source/draft-deps.js";
import { copyEnvFiles } from "./update-gate.js";

export type ModelResolve = (request: { system: string; user: string }) => Promise<string>;

export type BackgroundMerge =
  | { ok: true; to: string; how: "rerere" | "model"; files: string[] }
  | {
      ok: false;
      unresolved: string[];
      reason: "conflicts" | "unsure" | "typecheck" | "failed";
      detail?: string;
    };

type Log = (event: string, data: Record<string, unknown>) => void;

const SCRATCH_CONFIG = [
  ...BUILTIN_MERGE_CONFIG,
  "-c",
  "rerere.enabled=true",
  "-c",
  "rerere.autoUpdate=true",
  "-c",
  "merge.conflictStyle=diff3",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "advice.detachedHead=false",
  // Paths given to git here are file names, never patterns: `app/[slug]/page.tsx` must not also match `app/s/page.tsx`.
  "--literal-pathspecs",
];
const TRAINED_FILE = "stella-rerere-trained";
const TRAIN_MERGES = 8;
const MAX_FILE_BYTES = 240_000;
const MAX_HUNKS = 40;
const MAX_DIFF_CHARS = 24_000;
const TYPECHECK_TIMEOUT_MS = 10 * 60_000;
const MODEL_TIMEOUT_MS = 8 * 60_000;
// Never incremental: build info would be written through the linked node_modules into the checkout.
const TYPECHECKS: string[][] = [
  ["-p", "packages/desktop-rune/tsconfig.json"],
  ["-p", "packages/runtime/tsconfig.json"],
].map((project) => [...project, "--noEmit", "--incremental", "false"]);

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const STRUCTURED = /\.json$/i;

/** Rewrites `text` outside its JSON strings, a character at a time (`step` returns what to emit and how far to go). */
const outsideStrings = (text: string, step: (index: number) => { emit: string; next: number }) => {
  let out = "";
  let index = 0;
  while (index < text.length) {
    if (text[index] === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      out += text.slice(index, end + 1);
      index = end + 1;
      continue;
    }
    const { emit, next } = step(index);
    out += emit;
    index = next;
  }
  return out;
};

/** JSONC (tsconfig, VS Code settings) as strict JSON: comments, then trailing commas, dropped; strings untouched. */
const jsoncToJson = (text: string) => {
  const uncommented = outsideStrings(text, (index) => {
    if (text.startsWith("//", index)) {
      const end = text.indexOf("\n", index);
      return { emit: "", next: end < 0 ? text.length : end };
    }
    if (text.startsWith("/*", index)) {
      const end = text.indexOf("*/", index + 2);
      return { emit: " ", next: end < 0 ? text.length : end + 2 };
    }
    return { emit: text[index]!, next: index + 1 };
  });
  return outsideStrings(uncommented, (index) => {
    if (uncommented[index] !== ",") return { emit: uncommented[index]!, next: index + 1 };
    let after = index + 1;
    while (after < uncommented.length && /\s/.test(uncommented[after]!)) after += 1;
    const closes = uncommented[after] === "}" || uncommented[after] === "]";
    return { emit: closes ? "" : ",", next: index + 1 };
  });
};

/** Valid JSON, or valid JSONC (the comments and trailing commas `.json` config files often carry). */
const parsesAsJson = (text: string) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    try {
      JSON.parse(jsoncToJson(text));
      return true;
    } catch {
      return false;
    }
  }
};

/** A TOML or INI file (`[package]`, `[[bin]]`, `[core]`): its table headers start it with `[`, but it is no JSON. */
const looksLikeTomlOrIni = (text: string) => {
  const lines = text.split("\n");
  return (
    lines.some((line) => /^\s*\[\[?\s*[\w.\-"' ]+\s*\]\]?\s*([#;].*)?$/.test(line)) &&
    lines.some((line) => /^\s*[\w.\-"']+\s*=/.test(line))
  );
};

/**
 * Whether a recorded resolution (rerere keeps no path for it) is a JSON document that doesn't parse: shaped like one
 * whole object or array, no TOML or INI, and not valid JSON or JSONC either.
 */
const brokenJsonDocument = (text: string) => {
  const trimmed = text.trim();
  const first = trimmed[0];
  const last = trimmed.at(-1);
  if (!((first === "{" && last === "}") || (first === "[" && last === "]"))) return false;
  if (first === "[" && looksLikeTomlOrIni(trimmed)) return false;
  return !parsesAsJson(trimmed);
};

/**
 * Whether a resolved file keeps the shape both sides gave it: a JSON file that
 * is valid JSON on both sides must be valid JSON after the merge too. Checked
 * before any resolution is staged, committed or recorded into rerere.
 */
const keepsShape = async (
  raw: (args: string[]) => ReturnType<typeof gitRaw>,
  file: string,
  text: string,
  sides: [string, string],
) => {
  if (!STRUCTURED.test(file) || parsesAsJson(text)) return true;
  const shown = await Promise.all(sides.map((rev) => raw(["show", `${rev}:${file}`])));
  return !shown.every((side) => side.code === 0 && parsesAsJson(side.stdout));
};

/**
 * Drops recorded resolutions that are broken JSON (a whole `{…}`/`[…]` document
 * that parses as neither JSON nor JSONC, and is no TOML or INI), so neither a
 * background merge nor a merge task replays them. Resolutions are only a cache:
 * losing one costs a fresh resolve.
 */
export const dropBrokenResolutions = async (commonDir: string, log: Log) => {
  const cache = path.join(commonDir, "rr-cache");
  const entries = await fs.readdir(cache).catch(() => [] as string[]);
  if (entries.length === 0) return 0;
  let dropped = 0;
  let cursor = 0;
  const checkEntry = async (entry: string) => {
    const dir = path.join(cache, entry);
    const files = await fs.readdir(dir).catch(() => [] as string[]);
    for (const name of files) {
      if (!/^postimage(\.\d+)?$/.test(name)) continue;
      const text = await fs.readFile(path.join(dir, name), "utf8").catch(() => "");
      if (!brokenJsonDocument(text)) continue;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      dropped += 1;
      break;
    }
  };
  const workers = Math.min(16, entries.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (cursor < entries.length) {
        const idx = cursor++;
        await checkEntry(entries[idx]!);
      }
    }),
  );
  if (dropped > 0) log("app-source.rerere-dropped-broken", { entries: dropped });
  return dropped;
};

type Scratch = {
  dir: string;
  g: (args: string[]) => Promise<string>;
  raw: (args: string[], input?: string) => ReturnType<typeof gitRaw>;
  /** The paths a `-z` listing prints, exactly as they are (no trimming, no quoting). */
  names: (args: string[]) => Promise<string[]>;
};

const openScratch = async (
  cwd: string,
  dir: string,
  head: string,
  env: NodeJS.ProcessEnv | undefined,
  signal?: AbortSignal,
): Promise<Scratch> => {
  // Links first: on Windows `git worktree remove` follows a junction and
  // would delete the app's own packages through it.
  await removeScratchDir(dir);
  await gitRaw(cwd, ["worktree", "prune"]);
  await fs.mkdir(path.dirname(dir), { recursive: true });
  await git(cwd, [...SCRATCH_CONFIG, "worktree", "add", "--detach", "--force", dir, head], {
    background: true,
    signal,
    timeoutMs: 5 * 60_000,
  });
  const options = { env, background: true, signal, timeoutMs: 5 * 60_000 };
  const raw = (args: string[], input?: string) => gitRaw(dir, [...SCRATCH_CONFIG, ...args], { ...options, input });
  return {
    dir,
    g: (args) => git(dir, [...SCRATCH_CONFIG, ...args], options),
    raw,
    names: async (args) => {
      const result = await raw(args);
      if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
      return result.stdout.split("\0").filter(Boolean);
    },
  };
};

const closeScratch = async (cwd: string, dir: string) => {
  await removeScratchDir(dir).catch(() => undefined);
  await gitRaw(cwd, ["worktree", "prune"]).catch(() => undefined);
};

const trainRerere = async (common: string, scratch: Scratch, head: string, log: Log): Promise<boolean> => {
  const file = path.join(common, TRAINED_FILE);
  const trained = new Set(
    (await fs.readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean),
  );
  const merges = (await scratch.g(["rev-list", "--merges", `-n${TRAIN_MERGES}`, head]))
    .split("\n")
    .filter((sha) => sha && !trained.has(sha));
  let learned = 0;
  let movedHead = false;
  for (const merge of merges) {
    const parents = (await scratch.g(["rev-list", "--parents", "-n1", merge])).split(" ").slice(1);
    if (parents.length !== 2) {
      trained.add(merge);
      continue;
    }
    movedHead = true;
    await scratch.raw(["checkout", "-q", "--detach", "-f", parents[0]!]);
    const merged = await scratch.raw(["merge", "--no-ff", "--no-commit", "-q", parents[1]!]);
    if (merged.code !== 0) {
      await scratch.raw(["rerere"]);
      const conflicted = await scratch.names(["diff", "--name-only", "-z", "--diff-filter=U"]);
      const marked = new Map<string, Buffer>();
      for (const file of conflicted.filter((name) => STRUCTURED.test(name))) {
        const text = await scratch.raw(["show", `${merge}:${file}`]);
        if (text.code !== 0) continue;
        if (await keepsShape(scratch.raw, file, text.stdout, [parents[0]!, parents[1]!])) continue;
        const conflictedText = await fs.readFile(path.join(scratch.dir, file)).catch(() => null);
        if (conflictedText) marked.set(file, conflictedText);
      }
      await scratch.raw(["checkout", "-q", merge, "--", "."]);
      // A merge commit whose JSON doesn't parse is not learned from: its
      // conflict goes back in place, so rerere records no resolution for it.
      for (const [file, text] of marked) await fs.writeFile(path.join(scratch.dir, file), text);
      await scratch.raw(["rerere"]);
      learned += 1;
    }
    await scratch.raw(["merge", "--abort"]);
    await scratch.raw(["reset", "-q", "--hard"]);
    trained.add(merge);
  }
  if (merges.length > 0) {
    await fs.writeFile(file, `${[...trained].slice(-200).join("\n")}\n`).catch(() => undefined);
    log("app-source.rerere-trained", { merges: merges.length, learned });
  }
  return movedHead;
};

type Hunk = { start: number; end: number };

/**
 * diff3 conflict blocks: `<<<<<<<` … `|||||||` … `=======` … `>>>>>>>`, each
 * marker `size` characters long (the path's `conflict-marker-size`, 7 by default).
 */
const conflictHunks = (lines: string[], size = 7): Hunk[] | null => {
  const hunks: Hunk[] = [];
  const opens = `${"<".repeat(size)} `;
  const closes = `${">".repeat(size)} `;
  let open: number | null = null;
  for (const [index, line] of lines.entries()) {
    if (line.startsWith(opens)) {
      if (open !== null) return null;
      open = index;
    } else if (line.startsWith(closes)) {
      if (open === null) return null;
      hunks.push({ start: open, end: index });
      open = null;
    }
  }
  return open === null ? hunks : null;
};

const REGULAR_FILE = /^100(644|755)$/;
/** What the `merge` attribute says when git merges the file line by line with markers (merge.default is text here). */
const TEXT_MERGE = new Set(["unspecified", "set", "text"]);

type Conflict = {
  /** Index stage ("1" base, "2" ours, "3" theirs) → its file mode. */
  stages: Map<string, string>;
  /** Whether git merged it as text with conflict markers: a regular file on both sides and in the checkout, merged by git's own text driver. */
  text: boolean;
  markerSize: number;
};

/**
 * Every conflicted path in the scratch checkout. A conflict that is not `text`
 * (one side deleted or renamed it, a symlink, a submodule, a `binary` or
 * `merge=…` file) has no markers git put there: git left one side's version in
 * place, and staging it as resolved would silently undo the other side's change.
 */
const conflicts = async (scratch: Scratch) => {
  const found = new Map<string, Conflict>();
  for (const entry of await scratch.names(["ls-files", "-u", "-z"])) {
    const match = /^(\d+) [0-9a-f]+ ([123])\t(.+)$/s.exec(entry);
    if (!match) continue;
    const [, mode, stage, file] = match;
    if (!found.has(file!)) found.set(file!, { stages: new Map(), text: false, markerSize: 7 });
    found.get(file!)!.stages.set(stage!, mode!);
  }
  if (found.size === 0) return found;
  const attrs = await scratch.raw(
    ["check-attr", "-z", "--stdin", "merge", "conflict-marker-size"],
    `${[...found.keys()].join("\0")}\0`,
  );
  const values = new Map<string, string>();
  if (attrs.code === 0) {
    const fields = attrs.stdout.split("\0");
    for (let i = 0; i + 2 < fields.length; i += 3) values.set(`${fields[i]}\0${fields[i + 1]}`, fields[i + 2]!);
  }
  for (const [file, conflict] of found) {
    const size = Number.parseInt(values.get(`${file}\0conflict-marker-size`) ?? "", 10);
    if (Number.isInteger(size) && size > 0) conflict.markerSize = size;
    const merge = values.get(`${file}\0merge`);
    const stat = await fs.lstat(path.join(scratch.dir, file)).catch(() => null);
    conflict.text =
      attrs.code === 0 &&
      merge !== undefined &&
      TEXT_MERGE.has(merge) &&
      conflict.stages.has("2") &&
      conflict.stages.has("3") &&
      [...conflict.stages.values()].every((mode) => REGULAR_FILE.test(mode)) &&
      stat?.isFile() === true;
  }
  return found;
};

const clip = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, limit)}\n…(${text.length - limit} more characters)`;

const SYSTEM = `You resolve git merge conflicts in the source code of Stella, a desktop app (TypeScript, React, Electron) that its user has changed for themselves. "ours" is the user's own version; "theirs" is a newly published version of Stella; the block between ||||||| and ======= is what both started from.

Resolve each conflict so the result is the new version's code with the user's change carried onto it, and both work. Keep every intent of the user's change. Do not add anything neither side has.

Only resolve what you are confident about. If a conflict needs a judgement you cannot make from what you see (the two sides want incompatible things, or the user's change would have to be redesigned), do not guess: answer with "confident": false.

Answer with one JSON object and nothing else:
{"confident": true, "hunks": ["<text that replaces conflict 1, from its <<<<<<< line through its >>>>>>> line, without any markers>", "..."]}
or
{"confident": false, "why": "<one short sentence>"}`;

const resolveFile = async (args: {
  scratch: Scratch;
  file: string;
  base: string;
  head: string;
  tip: string;
  model: ModelResolve;
}): Promise<{ ok: true } | { ok: false; why: string }> => {
  const { scratch, file, base, head, tip, model } = args;
  const conflict = (await conflicts(scratch)).get(file);
  const stages = conflict?.stages ?? new Map<string, string>();
  if (!stages.has("1") || !stages.has("2") || !stages.has("3")) {
    return { ok: false, why: "added, deleted or renamed on one side" };
  }
  if (!conflict?.text) {
    return { ok: false, why: "not a file git merges as text (a link, a submodule, or binary)" };
  }
  const absolute = path.join(scratch.dir, file);
  const buffer = await fs.readFile(absolute);
  if (buffer.length > MAX_FILE_BYTES || buffer.includes(0)) {
    return { ok: false, why: "too large or not text" };
  }
  const lines = buffer.toString("utf8").split("\n");
  const hunks = conflictHunks(lines, conflict.markerSize);
  if (!hunks || hunks.length === 0 || hunks.length > MAX_HUNKS) {
    return { ok: false, why: "conflict markers it can't read" };
  }
  let nextHunk = 0;
  const numbered = lines.map((line, index) => {
    if (nextHunk < hunks.length && hunks[nextHunk]!.start === index) {
      nextHunk += 1;
      return `<<<<<<< ours (conflict ${nextHunk})`;
    }
    return line;
  });
  const [ours, theirs, subjects] = await Promise.all([
    scratch.raw(["diff", base, head, "--", file]),
    scratch.raw(["diff", base, tip, "--", file]),
    scratch.raw(["log", "--no-merges", "--format=- %s", "-n20", `${base}..${head}`]),
  ]);
  const user = `File: ${file}
Conflicts: ${hunks.length}

What the user's own changes were for (their commit subjects):
${subjects.stdout.trim() || "(none recorded)"}

The user's change to this file (merge base → ours):
\`\`\`diff
${clip(ours.stdout.trim(), MAX_DIFF_CHARS)}
\`\`\`

The published version's change to this file (merge base → theirs):
\`\`\`diff
${clip(theirs.stdout.trim(), MAX_DIFF_CHARS)}
\`\`\`

The file with its conflicts:
\`\`\`
${numbered.join("\n")}
\`\`\``;
  let answer: string;
  try {
    answer = await Promise.race([
      model({ system: SYSTEM, user }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("The model took too long.")), MODEL_TIMEOUT_MS).unref?.(),
      ),
    ]);
  } catch (error) {
    return { ok: false, why: errorText(error) };
  }
  const json = /\{[\s\S]*\}/.exec(answer.replace(/^```(?:json)?|```$/gm, ""))?.[0];
  let parsed: { confident?: unknown; hunks?: unknown; why?: unknown };
  try {
    parsed = JSON.parse(json ?? "") as typeof parsed;
  } catch {
    return { ok: false, why: "the model's answer was not readable" };
  }
  if (parsed.confident !== true) {
    return { ok: false, why: typeof parsed.why === "string" ? parsed.why : "not confident" };
  }
  const texts = parsed.hunks;
  if (
    !Array.isArray(texts) ||
    texts.length !== hunks.length ||
    texts.some((text) => typeof text !== "string")
  ) {
    return { ok: false, why: "the model's answer did not cover every conflict" };
  }
  const out: string[] = [];
  let cursor = 0;
  for (const [index, hunk] of hunks.entries()) {
    out.push(...lines.slice(cursor, hunk.start));
    const text = (texts[index] as string).replace(/\n$/, "");
    if (
      text
        .split("\n")
        .some((line) =>
          ["<", "|", "=", ">"].some((mark) =>
            [7, conflict.markerSize].some((size) => line === mark.repeat(size) || line.startsWith(`${mark.repeat(size)} `)),
          ),
        )
    ) {
      return { ok: false, why: "the answer still had conflict markers" };
    }
    if (text !== "") out.push(...text.split("\n"));
    cursor = hunk.end + 1;
  }
  out.push(...lines.slice(cursor));
  const resolved = out.join("\n");
  if (!(await keepsShape(scratch.raw, file, resolved, [head, tip]))) {
    return { ok: false, why: "the resolved file is not valid JSON" };
  }
  await fs.writeFile(absolute, resolved);
  await scratch.g(["add", "--", file]);
  return { ok: true };
};

const TSC_ERROR = /^(.+?)\(\d+,\d+\): error (TS\d+): (.*)$/;

const typecheck = async (dir: string, signal?: AbortSignal, projects: string[][] = TYPECHECKS) => {
  const errors = new Set<string>();
  const output: string[] = [];
  const failedProjects: string[][] = [];
  const tsc = path.join(dir, "node_modules", "typescript-7", "bin", "tsc");
  const results = await Promise.all(
    projects.map((project) =>
      run(process.execPath, [tsc, ...project, "--pretty", "false"], {
        cwd: dir,
        timeoutMs: TYPECHECK_TIMEOUT_MS,
        background: true,
        signal,
      }),
    ),
  );
  for (let i = 0; i < projects.length; i++) {
    const project = projects[i]!;
    const result = results[i]!;
    if (result.code === 0) continue;
    failedProjects.push(project);
    const text = `${result.stdout}\n${result.stderr}`;
    let found = false;
    for (const line of text.split("\n")) {
      const match = TSC_ERROR.exec(line.trim());
      if (!match) continue;
      found = true;
      errors.add(`${match[1]}: ${match[2]}: ${match[3]}`);
      output.push(line.trim());
    }
    if (!found) {
      errors.add(`${project.join(" ")}: ${text.trim().slice(0, 400)}`);
      output.push(text.trim().slice(0, 400));
    }
  }
  return { errors, output, failedProjects };
};

/**
 * Lets rerere record what is resolved and apply its earlier resolutions without
 * staging them, then stages each applied one only if it keeps the file's shape.
 * One that doesn't is forgotten and its conflict put back, so the model (or the
 * merge task) resolves it afresh. Only a file rerere actually rewrote counts as
 * replayed: a text conflict (see `conflicts`) that had conflict markers before
 * rerere ran and has none after. Anything else stays unresolved for the model
 * or the merge task.
 */
const stageReplayed = async (scratch: Scratch, head: string, tip: string, log: Log) => {
  const marked = new Map<string, number>();
  for (const [file, conflict] of await conflicts(scratch)) {
    if (!conflict.text) continue;
    const buffer = await fs.readFile(path.join(scratch.dir, file)).catch(() => null);
    if (!buffer || buffer.includes(0)) continue;
    const hunks = conflictHunks(buffer.toString("utf8").split("\n"), conflict.markerSize);
    if ((hunks?.length ?? 0) > 0) marked.set(file, conflict.markerSize);
  }
  await scratch.raw(["-c", "rerere.autoUpdate=false", "rerere"]);
  const conflicted = await scratch.names(["diff", "--name-only", "-z", "--diff-filter=U"]);
  const toStage: string[] = [];
  const forgotten: string[] = [];
  for (const file of conflicted) {
    const markerSize = marked.get(file);
    if (markerSize === undefined) continue;
    const stat = await fs.lstat(path.join(scratch.dir, file)).catch(() => null);
    if (!stat?.isFile()) continue;
    const buffer = await fs.readFile(path.join(scratch.dir, file)).catch(() => null);
    if (!buffer || buffer.includes(0)) continue;
    const text = buffer.toString("utf8");
    if (conflictHunks(text.split("\n"), markerSize)?.length !== 0) continue;
    if (await keepsShape(scratch.raw, file, text, [head, tip])) {
      toStage.push(file);
      continue;
    }
    await scratch.raw(["rerere", "forget", "--", file]);
    await scratch.g(["checkout", "-m", "--", file]);
    forgotten.push(file);
  }
  if (toStage.length > 0) {
    const added = await scratch.raw(
      ["add", "--pathspec-from-file=-", "--pathspec-file-nul"],
      `${toStage.join("\0")}\0`,
    );
    if (added.code !== 0) throw new Error(added.stderr.trim() || "git add failed");
  }
  if (forgotten.length > 0) {
    log("app-source.rerere-forgot-broken", { files: forgotten.length, first: forgotten[0] });
  }
};

const replayResolutions = async (scratch: Scratch, head: string, tip: string, log: Log) => {
  await scratch.raw(["-c", "rerere.enabled=false", "merge", "--no-ff", "--no-commit", "-q", tip]);
  await stageReplayed(scratch, head, tip, log);
};

export const mergeInBackground = async (args: {
  cwd: string;
  head: string;
  tip: string;
  subject: string;
  dir: string;
  identityEnv: NodeJS.ProcessEnv | undefined;
  model: ModelResolve | null;
  log: Log;
  signal?: AbortSignal;
}): Promise<BackgroundMerge> => {
  const { cwd, head, tip, subject, dir, identityEnv, model, log, signal } = args;
  const startedAt = Date.now();
  let scratch: Scratch | null = null;
  try {
    const [opened, commonDir] = await Promise.all([
      openScratch(cwd, dir, head, identityEnv, signal),
      git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    ]);
    scratch = opened;
    await dropBrokenResolutions(commonDir, log).catch((error: unknown) =>
      log("app-source.rerere-scan-failed", { message: errorText(error) }),
    );
    const movedHead = await trainRerere(commonDir, scratch, head, log).catch((error: unknown) => {
      log("app-source.rerere-train-failed", { message: errorText(error) });
      return true;
    });
    if (movedHead) {
      await scratch.g(["checkout", "-q", "--detach", "-f", head]);
    }
    const base = await scratch.g(["merge-base", head, tip]);
    await replayResolutions(scratch, head, tip, log);
    const remaining = await scratch.names(["diff", "--name-only", "-z", "--diff-filter=U"]);
    const unresolved: string[] = [];
    const reasons: string[] = [];
    if (remaining.length > 0 && !model) {
      log("app-source.merge-needs-model", { files: remaining.length });
      return { ok: false, unresolved: remaining, reason: "conflicts" };
    }
    for (const file of remaining) {
      // An earlier file's resolution may have settled this one too (rerere
      // applies it wherever the same conflict appears).
      if (!(await scratch.g(["ls-files", "-u", "--", file]))) continue;
      const outcome = await resolveFile({ scratch, file, base, head, tip, model: model! });
      if (!outcome.ok) {
        unresolved.push(file);
        reasons.push(`${file}: ${outcome.why}`);
        continue;
      }
      await stageReplayed(scratch, head, tip, log);
    }
    if (unresolved.length > 0) {
      log("app-source.merge-unsure", { files: unresolved.length, reasons: reasons.join(" | ").slice(0, 2_000) });
      return { ok: false, unresolved, reason: "unsure", detail: reasons.join("\n") };
    }
    const resolved = await scratch.names(["diff", "--cached", "--name-only", "-z", head]);
    await scratch.g(["commit", "-q", "--no-verify", "-m", subject]);
    const to = await scratch.g(["rev-parse", "HEAD"]);
    const { store } = await ensurePackageSet({ source: dir, appRoot: cwd });
    await linkPackageSet(dir, store);
    ignoreLinkedModules(cwd);
    await copyEnvFiles(cwd, dir);
    const merged = await typecheck(dir, signal);
    if (merged.errors.size > 0) {
      await scratch.g(["checkout", "-q", "--detach", "-f", tip]);
      const published = await typecheck(dir, signal, merged.failedProjects);
      const added = [...merged.errors].filter((error) => !published.errors.has(error));
      if (added.length > 0) {
        log("app-source.merge-typecheck-failed", { errors: added.length, first: added[0]?.slice(0, 300) });
        return {
          ok: false,
          unresolved: remaining.length > 0 ? remaining : resolved,
          reason: "typecheck",
          detail: merged.output.slice(0, 40).join("\n"),
        };
      }
    }
    const how = remaining.length > 0 ? "model" : "rerere";
    log("app-source.merged-in-background", {
      tip: tip.slice(0, 12),
      how,
      files: remaining.length,
      ms: Date.now() - startedAt,
    });
    return { ok: true, to, how, files: remaining };
  } catch (error) {
    if (signal?.aborted) throw error;
    log("app-source.background-merge-failed", { message: errorText(error) });
    return { ok: false, unresolved: [], reason: "failed", detail: errorText(error) };
  } finally {
    await closeScratch(cwd, dir);
  }
};
