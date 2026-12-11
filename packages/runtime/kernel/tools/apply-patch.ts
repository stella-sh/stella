import { promises as fs } from "node:fs";
import path from "node:path";

import { isBlockedPath } from "./command-safety.js";
import type { ToolContext, ToolResult } from "./types.js";
import { memorySyncNoteForFile } from "../memory/memory-sync-note.js";
import {
  assertMemoryRewriteFresh,
  assertMemoryWithinLimit,
  assertMemoryWriter,
  isLedgeredMemoryFile,
  recordMemoryDelete,
  recordMemoryWrite,
} from "./memory-read-ledger.js";
import { expandHomePath, toolContextHome } from "./utils.js";
import {
  replaceFileText,
  withFileWriteLock,
  withFileWriteLocks,
} from "./file-write-lock.js";
import {
  readWorkspaceFileNoFollow,
  unlinkWorkspaceFileNoFollow,
  writeWorkspaceFileNoFollow,
} from "./workspace-file-boundary.js";
import { MAX_FILE_BYTES } from "./utils.js";

type FileOp =
  | { kind: "add"; path: string; lines: string[] }
  | { kind: "delete"; path: string }
  | {
      kind: "update";
      path: string;
      moveTo?: string;
      hunks: Hunk[];
    };

type Hunk = {
  header?: string;
  lines: HunkLine[];
  isEndOfFile?: boolean;
};

type HunkLine =
  | { kind: "context"; text: string }
  | { kind: "remove"; text: string }
  | { kind: "add"; text: string };

const normalizeRawPath = (raw: string, home?: string): string => {
  const expanded = expandHomePath(raw.trim(), home);
  if (!expanded) throw new Error("apply_patch requires a file path.");
  return expanded;
};

const requireAbsolutePatchPath = (raw: string): string => {
  if (!path.isAbsolute(raw)) {
    throw new Error(
      `File tool paths must be absolute. Received relative path '${raw}'. ` +
        `Pass a full absolute path (e.g. /Users/you/projects/foo/bar.ts); ` +
        `the file tools do not resolve relative to the shell's working directory.`,
    );
  }
  return path.resolve(raw);
};

const stripHeredocWrapper = (text: string): string => {
  const lines = text.split("\n");
  if (lines.length < 4) return text;
  const first = lines[0] ?? "";
  const last = lines[lines.length - 1] ?? "";
  const isOpen =
    first === "<<EOF" || first === "<<'EOF'" || first === '<<"EOF"';
  if (isOpen && last.endsWith("EOF")) {
    return lines.slice(1, lines.length - 1).join("\n");
  }
  return text;
};

const parsePatch = (input: string, home?: string): FileOp[] => {
  const normalized = input.replace(/\r\n/g, "\n").trim();
  const text = stripHeredocWrapper(normalized);
  const lines = text.split("\n");
  let i = 0;
  if ((lines[i] ?? "").trim() !== "*** Begin Patch") {
    throw new Error("apply_patch input must start with `*** Begin Patch`.");
  }
  i++;

  const ops: FileOp[] = [];
  while (i < lines.length) {
    const line = lines[i];
    if (line === undefined) break;
    if (line.trim() === "*** End Patch") {
      i++;
      return ops;
    }
    if (line.startsWith("*** Add File: ")) {
      const filePath = normalizeRawPath(line.slice("*** Add File: ".length), home);
      i++;
      const collected: string[] = [];
      while (i < lines.length) {
        const next = lines[i] ?? "";
        if (next.startsWith("*** ")) break;
        if (!next.startsWith("+")) {
          throw new Error(
            `apply_patch: lines under '*** Add File: ${filePath}' must start with '+'. Saw: '${next}'`,
          );
        }
        collected.push(next.slice(1));
        i++;
      }
      ops.push({ kind: "add", path: filePath, lines: collected });
      continue;
    }
    if (line.startsWith("*** Delete File: ")) {
      const filePath = normalizeRawPath(
        line.slice("*** Delete File: ".length),
        home,
      );
      ops.push({ kind: "delete", path: filePath });
      i++;
      continue;
    }
    if (line.startsWith("*** Update File: ")) {
      const filePath = normalizeRawPath(
        line.slice("*** Update File: ".length),
        home,
      );
      i++;
      let moveTo: string | undefined;
      if (lines[i]?.startsWith("*** Move to: ")) {
        moveTo = normalizeRawPath(
          lines[i]!.slice("*** Move to: ".length),
          home,
        );
        i++;
      }
      const hunks: Hunk[] = [];
      while (i < lines.length) {
        const next = lines[i] ?? "";
        if (next.startsWith("*** ") && next !== "*** End of File") break;
        if (next.trim() === "") {
          i++;
          continue;
        }

        const hunk: Hunk = { lines: [] };
        if (next.startsWith("@@")) {
          const header = next.slice(2).trim();
          if (header) hunk.header = header;
          i++;
        } else if (hunks.length > 0) {
          throw new Error(
            `apply_patch: expected '@@' header inside Update File '${filePath}'. Saw: '${next}'`,
          );
        }

        while (i < lines.length) {
          const candidate = lines[i] ?? "";
          if (candidate === "*** End of File") {
            hunk.isEndOfFile = true;
            i++;
            break;
          }
          if (candidate.startsWith("*** ")) break;
          if (candidate.startsWith("@@")) break;
          if (candidate === "") {
            hunk.lines.push({ kind: "context", text: "" });
            i++;
            continue;
          }
          const head = candidate[0];
          const body = candidate.slice(1);
          if (head === "+") hunk.lines.push({ kind: "add", text: body });
          else if (head === "-")
            hunk.lines.push({ kind: "remove", text: body });
          else if (head === " ")
            hunk.lines.push({ kind: "context", text: body });
          else {
            throw new Error(
              `apply_patch: hunk lines must start with '+', '-', or ' '. Saw: '${candidate}'`,
            );
          }
          i++;
        }

        if (hunk.lines.length === 0 && !hunk.isEndOfFile) {
          throw new Error(
            `apply_patch: empty hunk inside Update File '${filePath}'.`,
          );
        }
        hunks.push(hunk);
      }
      if (hunks.length === 0) {
        throw new Error(`apply_patch: Update File '${filePath}' has no hunks.`);
      }
      ops.push({
        kind: "update",
        path: filePath,
        ...(moveTo ? { moveTo } : {}),
        hunks,
      });
      continue;
    }
    if (line.trim() === "") {
      i++;
      continue;
    }
    throw new Error(`apply_patch: unexpected line outside of an op: '${line}'`);
  }
  throw new Error("apply_patch: missing `*** End Patch` terminator.");
};

const fuzzyChar = (ch: string): string => {
  switch (ch) {
    case "\u2010":
    case "\u2011":
    case "\u2012":
    case "\u2013":
    case "\u2014":
    case "\u2015":
    case "\u2212":
      return "-";
    case "\u2018":
    case "\u2019":
    case "\u201A":
    case "\u201B":
      return "'";
    case "\u201C":
    case "\u201D":
    case "\u201E":
    case "\u201F":
      return '"';
    case "\u00A0":
    case "\u2002":
    case "\u2003":
    case "\u2004":
    case "\u2005":
    case "\u2006":
    case "\u2007":
    case "\u2008":
    case "\u2009":
    case "\u200A":
    case "\u202F":
    case "\u205F":
    case "\u3000":
      return " ";
    default:
      return ch;
  }
};

const fuzzyNormalize = (text: string): string => {
  const trimmed = text.trim();
  const len = trimmed.length;
  for (let i = 0; i < len; i++) {
    if (trimmed.charCodeAt(i) >= 0x80) {
      let out = trimmed.slice(0, i);
      for (const ch of trimmed.slice(i)) out += fuzzyChar(ch);
      return out;
    }
  }
  return trimmed;
};

const matchExact = (
  lines: string[],
  pattern: string[],
  at: number,
): boolean => {
  for (let j = 0; j < pattern.length; j++) {
    if (lines[at + j] !== pattern[j]) return false;
  }
  return true;
};

const seekSequence = (
  lines: string[],
  pattern: string[],
  start: number,
  eof: boolean,
): number => {
  const patLen = pattern.length;
  if (patLen === 0) return start;
  if (patLen > lines.length) return -1;

  const upper = lines.length - patLen;
  if (start > upper) return -1;
  const searchStart = eof ? upper : start;
  const firstExact = pattern[0];

  for (let i = searchStart; i <= upper; i++) {
    if (lines[i] !== firstExact) continue;
    let ok = true;
    for (let j = 1; j < patLen; j++) {
      if (lines[i + j] !== pattern[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }

  const patTrimEnd = pattern.map((line) => line.trimEnd());
  const firstTrimEnd = patTrimEnd[0]!;
  for (let i = searchStart; i <= upper; i++) {
    if ((lines[i] ?? "").trimEnd() !== firstTrimEnd) continue;
    let ok = true;
    for (let j = 1; j < patLen; j++) {
      if ((lines[i + j] ?? "").trimEnd() !== patTrimEnd[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }

  const patTrim = pattern.map((line) => line.trim());
  const firstTrim = patTrim[0]!;
  for (let i = searchStart; i <= upper; i++) {
    if ((lines[i] ?? "").trim() !== firstTrim) continue;
    let ok = true;
    for (let j = 1; j < patLen; j++) {
      if ((lines[i + j] ?? "").trim() !== patTrim[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }

  const patFuzzy = pattern.map(fuzzyNormalize);
  const firstFuzzy = patFuzzy[0]!;
  for (let i = searchStart; i <= upper; i++) {
    if (fuzzyNormalize(lines[i] ?? "") !== firstFuzzy) continue;
    let ok = true;
    for (let j = 1; j < patLen; j++) {
      if (fuzzyNormalize(lines[i + j] ?? "") !== patFuzzy[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
};

const findExactSequenceLocations = (
  lines: string[],
  pattern: string[],
): number[] => {
  if (pattern.length === 0 || pattern.length > lines.length) return [];
  const locations: number[] = [];
  const upper = lines.length - pattern.length;
  for (let index = 0; index <= upper; index += 1) {
    if (matchExact(lines, pattern, index)) locations.push(index);
  }
  return locations;
};

const isAlreadyAppliedHunk = (
  fileLines: string[],
  oldLines: string[],
  newLines: string[],
): boolean => {
  const newText = newLines.join("\n");
  if (newText.length < 8 || newLines.length === 0) return false;
  return (
    findExactSequenceLocations(fileLines, newLines).length > 0 &&
    findExactSequenceLocations(fileLines, oldLines).length === 0
  );
};

const visualizeLeadingWhitespace = (line: string): string => {
  const leading = line.match(/^[\t ]*/)?.[0] ?? "";
  const visible = leading.replaceAll("\t", "→").replaceAll(" ", "·");
  return `${visible}${line.slice(leading.length)}`;
};

const formatLineSnippet = (line: string): string => {
  const compact = line.trim().replace(/\s+/g, " ");
  return compact.length > 100 ? `${compact.slice(0, 100)}…` : compact;
};

const buildPatchMissHint = (
  fileLines: string[],
  expectedLines: string[],
): string => {
  const anchors = expectedLines
    .map((line) => ({ line, normalized: fuzzyNormalize(line) }))
    .filter((entry) => entry.normalized.length >= 4)
    .sort((left, right) => right.normalized.length - left.normalized.length);
  const fallbackAnchor = anchors[0];
  if (!fallbackAnchor) {
    return "Re-read the file and retry with a non-empty, unique context anchor.";
  }

  let anchor = fallbackAnchor;
  let locations: number[] = [];
  for (const candidate of anchors) {
    const candidateLocations: number[] = [];
    for (let index = 0; index < fileLines.length; index += 1) {
      if (fuzzyNormalize(fileLines[index] ?? "") === candidate.normalized) {
        candidateLocations.push(index);
      }
    }
    if (candidateLocations.length > 0) {
      anchor = candidate;
      locations = candidateLocations;
      break;
    }
  }

  const parts: string[] = [];
  if (locations.length > 0) {
    const shown = locations
      .slice(0, 5)
      .map(
        (index) =>
          `L${index + 1}: ${formatLineSnippet(fileLines[index] ?? "")}`,
      );
    parts.push(
      `Matching anchor location${locations.length === 1 ? "" : "s"}:\n${shown.join("\n")}` +
        (locations.length > shown.length
          ? `\n… and ${locations.length - shown.length} more.`
          : ""),
    );
  }

  const whitespaceLocation = locations.find(
    (index) =>
      (fileLines[index] ?? "").trim() === anchor.line.trim() &&
      fileLines[index] !== anchor.line,
  );
  if (whitespaceLocation !== undefined) {
    parts.push(
      [
        "Leading whitespace differs:",
        `file has: ${visualizeLeadingWhitespace(fileLines[whitespaceLocation] ?? "")}`,
        `you sent: ${visualizeLeadingWhitespace(anchor.line)}`,
      ].join("\n"),
    );
  }

  parts.push(
    locations.length > 0
      ? "Re-read around those lines and retry with the exact surrounding context."
      : "No matching anchor line was found. Re-read the file and retry with current context.",
  );
  return parts.join("\n\n");
};

const oldLinesOf = (hunk: Hunk): string[] =>
  hunk.lines.filter((entry) => entry.kind !== "add").map((entry) => entry.text);

const newLinesOf = (hunk: Hunk): string[] =>
  hunk.lines
    .filter((entry) => entry.kind !== "remove")
    .map((entry) => entry.text);

type Replacement = { startIdx: number; oldLen: number; newLines: string[] };

type ReplacementPlan = {
  replacements: Replacement[];
  alreadyAppliedHunks: number;
};

const computeReplacements = (
  fileLines: string[],
  hunks: Hunk[],
  filePath: string,
): ReplacementPlan => {
  const replacements: Replacement[] = [];
  let alreadyAppliedHunks = 0;
  let cursor = 0;

  for (const hunk of hunks) {
    if (hunk.header) {
      const headerIdx = seekSequence(fileLines, [hunk.header], cursor, false);
      if (headerIdx === -1) {
        throw new Error(
          `apply_patch: failed to find context '${hunk.header}' in ${filePath}.\n\n${buildPatchMissHint(fileLines, [hunk.header])}`,
        );
      }
      cursor = headerIdx + 1;
    }

    const oldLines = oldLinesOf(hunk);
    const newLines = newLinesOf(hunk);

    if (oldLines.length === 0) {
      const insertionIdx = fileLines.length;
      replacements.push({ startIdx: insertionIdx, oldLen: 0, newLines });
      cursor = insertionIdx;
      continue;
    }

    let pattern = oldLines;
    let replacementLines = newLines;
    let found = seekSequence(
      fileLines,
      pattern,
      cursor,
      hunk.isEndOfFile === true,
    );

    if (found === -1 && pattern[pattern.length - 1] === "") {
      const trimmedPattern = pattern.slice(0, -1);
      const trimmedReplacement =
        replacementLines[replacementLines.length - 1] === ""
          ? replacementLines.slice(0, -1)
          : replacementLines;
      const retry = seekSequence(
        fileLines,
        trimmedPattern,
        cursor,
        hunk.isEndOfFile === true,
      );
      if (retry !== -1) {
        pattern = trimmedPattern;
        replacementLines = trimmedReplacement;
        found = retry;
      }
    }

    if (found === -1) {
      if (hunk.isEndOfFile === true && fileLines.length - pattern.length < cursor) {
        throw new Error(
          `apply_patch: end-of-file hunk in ${filePath} overlaps an earlier hunk (starts at line ${fileLines.length - pattern.length + 1}, but prior hunks already consumed through line ${cursor}).`,
        );
      }
      if (isAlreadyAppliedHunk(fileLines, pattern, replacementLines)) {
        alreadyAppliedHunks += 1;
        continue;
      }
      throw new Error(
        `apply_patch: failed to find expected lines in ${filePath}:\n${oldLines.join("\n")}\n\n${buildPatchMissHint(fileLines, oldLines)}`,
      );
    }
    if (found < cursor) {
      throw new Error(
        `apply_patch: hunk in ${filePath} overlaps an earlier hunk (starts at line ${found + 1}, but prior hunks already consumed through line ${cursor}).`,
      );
    }
    replacements.push({
      startIdx: found,
      oldLen: pattern.length,
      newLines: replacementLines,
    });
    cursor = found + pattern.length;
  }

  return { replacements, alreadyAppliedHunks };
};

const applyReplacements = (
  fileLines: string[],
  replacements: Replacement[],
  filePath?: string,
): string[] => {
  if (replacements.length === 0) return fileLines;
  const sorted = [...replacements].sort((a, b) => a.startIdx - b.startIdx);
  const out: string[] = [];
  let cursor = 0;
  for (let r = 0; r < sorted.length; r++) {
    const { startIdx, oldLen, newLines } = sorted[r]!;
    if (startIdx < cursor) {
      throw new Error(
        `apply_patch: overlapping hunks${filePath ? ` in ${filePath}` : ""} (line ${startIdx + 1} overlaps prior hunk ending at line ${cursor}).`,
      );
    }
    for (let i = cursor; i < startIdx; i++) {
      out.push(fileLines[i]!);
    }
    for (let i = 0; i < newLines.length; i++) {
      out.push(newLines[i]!);
    }
    cursor = startIdx + oldLen;
  }
  for (let i = cursor; i < fileLines.length; i++) {
    out.push(fileLines[i]!);
  }
  return out;
};

const scopedWorkspaceRoot = (context?: ToolContext): string | undefined =>
  context?.toolWorkspaceRoot?.trim() || undefined;

const readPatchText = async (
  filePath: string,
  context?: ToolContext,
): Promise<string> => {
  const workspaceRoot = scopedWorkspaceRoot(context);
  if (!workspaceRoot) return await fs.readFile(filePath, "utf8");
  const read = await readWorkspaceFileNoFollow(
    filePath,
    workspaceRoot,
    MAX_FILE_BYTES,
    context?.toolProcessIdentity
      ? { owner: context.toolProcessIdentity }
      : undefined,
  );
  return read.bytes.toString("utf8");
};

const writePatchText = async (
  filePath: string,
  content: string,
  context: ToolContext | undefined,
  options: { exclusive?: boolean; expected?: string | null } = {},
): Promise<void> => {
  const exclusive = options.exclusive ?? false;
  const before = options.expected ?? null;
  assertMemoryWriter(context, filePath);
  assertMemoryWithinLimit(context, filePath, before, content);
  const workspaceRoot = scopedWorkspaceRoot(context);
  if (workspaceRoot) {
    await writeWorkspaceFileNoFollow(filePath, workspaceRoot, content, {
      exclusive,
      ...(context?.toolProcessIdentity
        ? { owner: context.toolProcessIdentity }
        : {}),
    });
  } else {
    await replaceFileText(filePath, content, options);
  }
  if (exclusive || options.expected !== undefined) {
    recordMemoryWrite(context, filePath, before, content);
  }
};

const deletePatchFile = async (
  filePath: string,
  context?: ToolContext,
): Promise<void> => {
  assertMemoryWriter(context, filePath);
  const workspaceRoot = scopedWorkspaceRoot(context);
  if (workspaceRoot) {
    await unlinkWorkspaceFileNoFollow(
      filePath,
      workspaceRoot,
      context?.toolProcessIdentity
        ? { owner: context.toolProcessIdentity }
        : undefined,
    );
    return;
  }
  await fs.unlink(filePath);
};

const applyUpdate = async (
  op: Extract<FileOp, { kind: "update" }>,
  context?: ToolContext,
) => {
  const block = isBlockedPath(op.path, context);
  if (block) throw new Error(block);

  const lockPaths = op.moveTo ? [op.path, op.moveTo] : [op.path];
  return withFileWriteLocks(lockPaths, async () => {
    let original: string;
    try {
      original = await readPatchText(op.path, context);
    } catch {
      throw new Error(`apply_patch: file not found for Update: ${op.path}`);
    }

    const trailingNewline = original.endsWith("\n");
    let fileLines = original.split("\n");
    if (trailingNewline) {
      fileLines = fileLines.slice(0, -1);
    }

    const plan = computeReplacements(fileLines, op.hunks, op.path);
    if (plan.replacements.length === 0 && plan.alreadyAppliedHunks > 0) {
      return {
        kind: "noop" as const,
        path: op.path,
        note: `Patch already applied to ${op.path}; no write was needed.`,
      };
    }
    fileLines = applyReplacements(fileLines, plan.replacements, op.path);

    let newContent = fileLines.join("\n");
    if (trailingNewline) newContent += "\n";

    const targetPath = op.moveTo ?? op.path;
    if (op.moveTo) {
      const moveBlock = isBlockedPath(op.moveTo, context);
      if (moveBlock) throw new Error(moveBlock);
      if (op.moveTo !== op.path && isLedgeredMemoryFile(context, op.moveTo)) {
        const replaced = await readPatchText(op.moveTo, context).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw error;
        });
        assertMemoryRewriteFresh(context, op.moveTo, replaced);
        await writePatchText(op.moveTo, newContent, context, { expected: replaced });
      } else {
        await writePatchText(op.moveTo, newContent, context);
      }
      if (op.moveTo !== op.path) {
        try {
          await deletePatchFile(op.path, context);
          recordMemoryDelete(context, op.path);
        } catch {
          throw new Error(
            `apply_patch: failed to remove original '${op.path}' after move to '${op.moveTo}'.`,
          );
        }
      }
    } else {
      await writePatchText(op.path, newContent, context, { expected: original });
    }

    return {
      kind: "update" as const,
      path: op.path,
      ...(op.moveTo ? { movedTo: op.moveTo } : {}),
      written: targetPath,
    };
  });
};

const applyAdd = async (
  op: Extract<FileOp, { kind: "add" }>,
  context?: ToolContext,
) => {
  const block = isBlockedPath(op.path, context);
  if (block) throw new Error(block);
  return withFileWriteLock(op.path, async () => {
    const content = op.lines.join("\n") + (op.lines.length > 0 ? "\n" : "");
    assertMemoryRewriteFresh(context, op.path, null);
    await writePatchText(op.path, content, context, { exclusive: true });
    return { kind: "add" as const, path: op.path };
  });
};

const applyDelete = async (
  op: Extract<FileOp, { kind: "delete" }>,
  context?: ToolContext,
) => {
  const block = isBlockedPath(op.path, context);
  if (block) throw new Error(block);
  return withFileWriteLock(op.path, async () => {
    await deletePatchFile(op.path, context);
    recordMemoryDelete(context, op.path);
    return { kind: "delete" as const, path: op.path };
  });
};

const isPathInsideRoot = (candidate: string, root: string): boolean => {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
};

const ensurePatchOpsWithinRoot = (
  ops: FileOp[],
  root: string,
): ToolResult | null => {
  const normalizedRoot = path.resolve(root);
  for (const op of ops) {
    if (!isPathInsideRoot(path.resolve(op.path), normalizedRoot)) {
      return {
        error: `apply_patch path is outside the shared session workspace: ${op.path}`,
      };
    }
    if (
      "moveTo" in op &&
      op.moveTo &&
      !isPathInsideRoot(path.resolve(op.moveTo), normalizedRoot)
    ) {
      return {
        error: `apply_patch move target is outside the shared session workspace: ${op.moveTo}`,
      };
    }
  }
  return null;
};

const resolveOp = <T extends FileOp>(op: T): T => {
  if (op.kind === "update") {
    return {
      ...op,
      path: requireAbsolutePatchPath(op.path),
      ...(op.moveTo ? { moveTo: requireAbsolutePatchPath(op.moveTo) } : {}),
    } as T;
  }
  return { ...op, path: requireAbsolutePatchPath(op.path) } as T;
};

export const handleApplyPatch = async (
  args: Record<string, unknown>,
  context?: ToolContext,
): Promise<ToolResult> => {
  const patch = String(args.input ?? args.patch ?? "").trim();
  if (!patch) {
    return { error: "apply_patch requires a patch envelope." };
  }

  try {
    const ops = parsePatch(patch, toolContextHome(context)).map((op) =>
      resolveOp(op),
    );
    if (context?.toolWorkspaceRoot && context.toolWorkspaceRoot.trim()) {
      const scopeError = ensurePatchOpsWithinRoot(
        ops,
        context.toolWorkspaceRoot,
      );
      if (scopeError) return scopeError;
    }
    const results: Array<{
      kind: string;
      path: string;
      movedTo?: string;
      note?: string;
    }> = [];
    for (const op of ops) {
      switch (op.kind) {
        case "add":
          results.push(await applyAdd(op, context));
          break;
        case "update":
          results.push(await applyUpdate(op, context));
          break;
        case "delete":
          results.push(await applyDelete(op, context));
          break;
        default:
          break;
      }
    }
    for (const entry of results) {
      if (entry.kind === "delete" || entry.kind === "noop") continue;
      const note = await memorySyncNoteForFile(
        entry.movedTo ?? entry.path,
        context?.stellaDataDir,
      );
      if (note) entry.note = entry.note ? `${entry.note} ${note}` : note;
    }
    return {
      result: { results },
      details: { results },
    };
  } catch (error) {
    return { error: (error as Error).message };
  }
};
