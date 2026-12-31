import { audioFile, type AudioClip } from "../shared/audio.js";
import { promises as fs, type BigIntStats } from "fs";
import path from "path";
import {
  TOOL_RESULT_AUTHORIZED_IMAGES,
  TOOL_RESULT_MEMORY_READ,
  type ToolContext,
  type ToolResult,
} from "./types.js";
import {
  expandHomePath,
  detectLineEnding,
  MAX_FILE_BYTES,
  normalizeToLF,
  restoreLineEndings,
  stripBom,
  toolContextHome,
} from "./utils.js";
import {
  applyAnchoredEdit,
  formatHashLineWindow,
  formatWithHashLines,
  parseAnchor,
  type AnchoredEditResult,
} from "./hashline.js";
import { isBlockedPath } from "./command-safety.js";
import { scopedFileAccess, scopedFileReader } from "./identity-file-io.js";
import { sanitizeToolVisibleText } from "./safety.js";
import { FileChangedError, replaceFileText, withFileWriteLock } from "./file-write-lock.js";
import {
  assertMemoryRewriteFresh,
  assertMemoryWithinLimit,
  assertMemoryWriter,
  isLedgeredMemoryFile,
  recordMemoryAbsent,
  recordMemoryRead,
  recordMemoryWrite,
} from "./memory-read-ledger.js";
import { memorySyncNoteForFile } from "../memory/memory-sync-note.js";
import {
  detectPictureMimeType,
  imageMimeTypeFromPath,
  resolveImageMimeType,
} from "../shared/image-mime.js";
import {
  getSkillReadDedupStub,
  isSkillInstructionPath,
  recordFullSkillRead,
} from "./skill-read-dedup.js";
import { decodeAndValidateImage } from "./image-decode-validation.js";
import { READ_IMAGE_CAPS, READ_IMAGE_MAX_SOURCE_BYTES } from "../shared/image-caps.js";
import {
  detectConvertibleImageType,
  type SupportedImageMediaType,
  unreadablePictureReason,
} from "../shared/image-payload.js";
import { formatDimensionNote, resizeImage } from "../shared/image-resize.js";
import {
  applyEditsToContent,
  applyStringReplacement,
  parseEditSpecs,
  prepareEditArguments,
} from "./edit-text.js";

const isPathInsideRoot = (candidate: string, root: string): boolean => {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
};

export const requireAbsoluteFilePath = (
  rawPath: unknown,
  home?: string,
): string => {
  const raw = String(rawPath ?? "");
  const expandedPath = expandHomePath(raw, home);
  if (!path.isAbsolute(expandedPath)) {
    throw new Error(
      `File tool paths must be absolute. Received relative path '${raw}'. ` +
        `Pass a full absolute path (e.g. /Users/you/projects/foo/bar.ts); ` +
        `the file tools do not resolve relative to the shell's working directory.`,
    );
  }
  return path.resolve(expandedPath);
};

export const resolveFilePath = (
  rawPath: unknown,
  context?: ToolContext,
): string => {
  const resolvedPath = requireAbsoluteFilePath(
    rawPath,
    toolContextHome(context),
  );
  const scopedRoot = context?.toolWorkspaceRoot?.trim()
    ? path.resolve(context.toolWorkspaceRoot)
    : null;

  if (scopedRoot && !isPathInsideRoot(resolvedPath, scopedRoot)) {
    throw new Error("Path is outside the shared session workspace.");
  }

  return resolvedPath;
};

const inIdentityWriteRoot = (filePath: string, context: ToolContext | undefined): boolean =>
  Boolean(
    context?.toolWorkspaceRoot?.trim() &&
      context.toolProcessIdentity &&
      context.toolIdentityWriteRoots?.some((root) => isPathInsideRoot(filePath, root)),
  );

type FileStatWitness = {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};

const toFileStatWitness = (stat: BigIntStats): FileStatWitness => ({
  dev: stat.dev,
  ino: stat.ino,
  size: stat.size,
  mtimeNs: stat.mtimeNs,
  ctimeNs: stat.ctimeNs,
});

const fileStatWitnessMatches = (a: FileStatWitness, b: BigIntStats): boolean =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs;

const readTextForEdit = async (
  filePath: string,
  context: ToolContext | undefined,
): Promise<{ content: string; witness: FileStatWitness | null }> => {
  const read = scopedFileReader(context);
  if (read) {
    return { content: (await read(filePath)).toString("utf8"), witness: null };
  }
  const handle = await fs.open(filePath, "r");
  try {
    const stat = await handle.stat({ bigint: true });
    const content = await handle.readFile("utf-8");
    return { content, witness: toFileStatWitness(stat) };
  } finally {
    await handle.close();
  }
};

const WRITE_HEAD_SNIFF_BYTES = 4096;

const sniffLineEndingWithWitness = async (
  filePath: string,
): Promise<{
  existed: boolean;
  ending: "\r\n" | "\n";
  witness: FileStatWitness | null;
}> => {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { existed: false, ending: "\n", witness: null };
    }
    throw error;
  }
  try {
    const stat = await handle.stat({ bigint: true });
    const witness = toFileStatWitness(stat);
    if (stat.size === 0n) {
      return { existed: true, ending: "\n", witness };
    }
    const readSize = Number(
      stat.size < BigInt(WRITE_HEAD_SNIFF_BYTES) ? stat.size : BigInt(WRITE_HEAD_SNIFF_BYTES),
    );
    const buf = Buffer.allocUnsafe(readSize);
    const { bytesRead } = await handle.read(buf, 0, readSize, 0);
    const slice = buf.subarray(0, bytesRead);
    const lfIdx = slice.indexOf(0x0a);
    if (lfIdx !== -1) {
      return {
        existed: true,
        ending: lfIdx > 0 && slice[lfIdx - 1] === 0x0d ? "\r\n" : "\n",
        witness,
      };
    }
    if (BigInt(bytesRead) >= stat.size) {
      return { existed: true, ending: "\n", witness };
    }
    const rest = await handle.readFile("utf-8");
    return {
      existed: true,
      ending: detectLineEnding(stripBom(slice.toString("utf8") + rest).text),
      witness,
    };
  } finally {
    await handle.close();
  }
};

const writeAllToHandle = async (handle: fs.FileHandle, buf: Buffer): Promise<void> => {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await handle.write(buf, offset, buf.length - offset, offset);
    offset += bytesWritten;
  }
};

const tryFastInPlaceWrite = async (
  filePath: string,
  content: string,
  witness: FileStatWitness,
): Promise<"ok" | "fallback" | "changed"> => {
  let linkStat: BigIntStats;
  try {
    linkStat = await fs.lstat(filePath, { bigint: true });
  } catch {
    return "fallback";
  }
  if (!linkStat.isFile() || linkStat.isSymbolicLink() || linkStat.nlink > 1n) return "fallback";
  if (!fileStatWitnessMatches(witness, linkStat)) return "changed";

  const handle = await fs.open(filePath, "r+");
  try {
    const openStat = await handle.stat({ bigint: true });
    if (!fileStatWitnessMatches(witness, openStat)) return "changed";
    const buf = Buffer.from(content, "utf8");
    await writeAllToHandle(handle, buf);
    if (BigInt(buf.length) < openStat.size) {
      await handle.truncate(buf.length);
    }
    return "ok";
  } finally {
    await handle.close();
  }
};

const writeToolFile = async (
  filePath: string,
  content: string,
  context: ToolContext | undefined,
  expected: string | null,
  witness?: FileStatWitness | null,
): Promise<void> => {
  assertMemoryWriter(context, filePath);
  assertMemoryWithinLimit(context, filePath, expected, content);
  const access = scopedFileAccess(context);
  if (access) {
    await access.write(filePath, content);
  } else if (
    witness &&
    !isLedgeredMemoryFile(context, filePath) &&
    (await tryFastInPlaceWrite(filePath, content, witness)) === "ok"
  ) {
    // Verified against nanosecond stat witness under file write lock.
  } else {
    await replaceFileText(filePath, content, { expected });
  }
  recordMemoryWrite(context, filePath, expected, content);
};

export const writeTextFile = async (
  rawPath: unknown,
  content: string,
  context?: ToolContext,
): Promise<{ path: string; created: boolean }> => {
  const filePath = resolveFilePath(rawPath, context);
  const pathBlock = isBlockedPath(filePath, context);
  if (pathBlock) {
    throw new Error(pathBlock);
  }

  return withFileWriteLock(filePath, async () => {
    let previous: string | null = null;
    let existed = false;
    let witness: FileStatWitness | null = null;
    let detectedEnding: "\r\n" | "\n" | null = null;
    const access = scopedFileAccess(context);
    if (access && inIdentityWriteRoot(filePath, context)) {
      existed = await access.exists(filePath);
    } else if (!access && !isLedgeredMemoryFile(context, filePath)) {
      try {
        const sniffed = await sniffLineEndingWithWitness(filePath);
        existed = sniffed.existed;
        detectedEnding = sniffed.existed ? sniffed.ending : null;
        witness = sniffed.witness;
      } catch {
        previous = null;
      }
    } else {
      try {
        const read = await readTextForEdit(filePath, context);
        previous = read.content;
        witness = read.witness;
      } catch (error) {
        if (access && (error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new Error(`Error reading file: ${(error as Error).message}`);
        }
        previous = null;
      }
    }
    assertMemoryRewriteFresh(context, filePath, previous);

    const finalContent =
      detectedEnding !== null
        ? restoreLineEndings(normalizeToLF(content), detectedEnding)
        : previous === null
          ? content
          : restoreLineEndings(
              normalizeToLF(content),
              detectLineEnding(stripBom(previous).text),
            );

    if (witness && !access && !isLedgeredMemoryFile(context, filePath)) {
      assertMemoryWriter(context, filePath);
      const status = await tryFastInPlaceWrite(filePath, finalContent, witness);
      if (status === "ok") {
        recordMemoryWrite(context, filePath, previous, finalContent);
        return { path: filePath, created: false };
      }
      if (status === "changed") {
        throw new FileChangedError(filePath);
      }
      // Symlink or non-regular file: fall back to atomic replaceFileText.
      await replaceFileText(filePath, finalContent, {});
      recordMemoryWrite(context, filePath, previous, finalContent);
      return { path: filePath, created: false };
    }

    await writeToolFile(filePath, finalContent, context, previous, witness);

    return { path: filePath, created: previous === null && !existed };
  });
};

export const replaceTextInFile = async (
  args: {
    filePath: unknown;
    oldString: string;
    newString: string;
    replaceAll?: boolean;
  },
  context?: ToolContext,
): Promise<{ path: string; replacements: number; noChange?: boolean }> => {
  const filePath = resolveFilePath(args.filePath, context);
  const replaceAll = Boolean(args.replaceAll ?? false);

  const pathBlock = isBlockedPath(filePath, context);
  if (pathBlock) {
    throw new Error(pathBlock);
  }

  return withFileWriteLock(filePath, async () => {
    let rawContent: string;
    let witness: FileStatWitness | null;
    try {
      const read = await readTextForEdit(filePath, context);
      rawContent = read.content;
      witness = read.witness;
    } catch (error) {
      throw new Error(`Error reading file: ${(error as Error).message}`);
    }

    const { bom, text: content } = stripBom(rawContent);
    const originalEnding = detectLineEnding(content);
    const applied = applyStringReplacement(
      normalizeToLF(content),
      args.oldString,
      args.newString,
      replaceAll,
    );
    if (applied.noChange) {
      return { path: filePath, replacements: 0, noChange: true };
    }

    const final = bom + restoreLineEndings(applied.content, originalEnding);
    await writeToolFile(filePath, final, context, rawContent, witness);

    return { path: filePath, replacements: applied.replacements };
  });
};

export const applyAnchoredEditToFile = async (
  args: {
    filePath: unknown;
    anchor: unknown;
    endAnchor?: unknown;
    newText: string;
    insertAfter?: boolean;
  },
  context?: ToolContext,
): Promise<{ path: string } & AnchoredEditResult> => {
  const filePath = resolveFilePath(args.filePath, context);
  const pathBlock = isBlockedPath(filePath, context);
  if (pathBlock) {
    throw new Error(pathBlock);
  }

  const anchor = parseAnchor(args.anchor);
  const endAnchor =
    args.endAnchor === undefined ||
    args.endAnchor === null ||
    args.endAnchor === ""
      ? undefined
      : parseAnchor(args.endAnchor);

  return withFileWriteLock(filePath, async () => {
    let rawContent: string;
    let witness: FileStatWitness | null;
    try {
      const read = await readTextForEdit(filePath, context);
      rawContent = read.content;
      witness = read.witness;
    } catch (error) {
      throw new Error(`Error reading file: ${(error as Error).message}`);
    }

    const { bom, text } = stripBom(rawContent);
    const originalEnding = detectLineEnding(text);
    const normalizedContent = normalizeToLF(text);

    const applied = applyAnchoredEdit(normalizedContent, {
      anchor,
      newText: args.newText,
      ...(endAnchor ? { endAnchor } : {}),
      ...(args.insertAfter ? { insertAfter: true } : {}),
    });

    if (applied.content === normalizedContent) {
      return { path: filePath, ...applied };
    }

    const final = bom + restoreLineEndings(applied.content, originalEnding);
    await writeToolFile(filePath, final, context, rawContent, witness);
    return { path: filePath, ...applied };
  });
};

export const applyEditsToFile = async (
  args: { filePath: unknown; edits: unknown },
  context?: ToolContext,
): Promise<{ path: string; edits: number; lines: number[] }> => {
  const filePath = resolveFilePath(args.filePath, context);
  const pathBlock = isBlockedPath(filePath, context);
  if (pathBlock) {
    throw new Error(pathBlock);
  }
  const specs = parseEditSpecs(args.edits);

  return withFileWriteLock(filePath, async () => {
    let rawContent: string;
    let witness: FileStatWitness | null;
    try {
      const read = await readTextForEdit(filePath, context);
      rawContent = read.content;
      witness = read.witness;
    } catch (error) {
      throw new Error(`Error reading file: ${(error as Error).message}`);
    }

    const { bom, text } = stripBom(rawContent);
    const originalEnding = detectLineEnding(text);
    const applied = applyEditsToContent(normalizeToLF(text), specs);
    const final = bom + restoreLineEndings(applied.content, originalEnding);
    await writeToolFile(filePath, final, context, rawContent, witness);
    return { path: filePath, edits: specs.length, lines: applied.lines };
  });
};

const readImageResult = async (
  filePath: string,
  bytes: Buffer,
  imageMimeType: string,
): Promise<ToolResult> => {
  const convertible = detectConvertibleImageType(bytes);
  const decoded = convertible ? null : await decodeAndValidateImage(bytes);
  if (!convertible && decoded?.mimeType !== imageMimeType) {
    return {
      result: `Image file could not be decoded safely: ${filePath}`,
      details: { path: filePath, mimeType: imageMimeType },
    };
  }
  const resized = await resizeImage(bytes, imageMimeType, READ_IMAGE_CAPS);
  if (!resized) {
    return {
      result: convertible
        ? `Image file could not be read: ${filePath} (${unreadablePictureReason(convertible)})`
        : `Image file could not be fitted to the model's image limits: ${filePath} (${decoded?.width}x${decoded?.height}, ${bytes.length} bytes)`,
      details: { path: filePath, mimeType: imageMimeType },
    };
  }
  const note = formatDimensionNote(resized, {
    bytes: bytes.length,
    mimeType: imageMimeType,
  });
  const data = resized.wasResized
    ? Buffer.from(resized.data, "base64")
    : bytes;
  return {
    result: `Image file: ${filePath} (${resized.originalWidth}x${resized.originalHeight})${note ? `\n${note}` : ""}`,
    details: {
      path: filePath,
      mimeType: resized.mimeType,
      width: resized.width,
      height: resized.height,
      ...(resized.wasResized
        ? {
            originalMimeType: imageMimeType,
            originalWidth: resized.originalWidth,
            originalHeight: resized.originalHeight,
            originalBytes: bytes.length,
          }
        : {}),
    },
    [TOOL_RESULT_AUTHORIZED_IMAGES]: [
      {
        data,
        mimeType: resized.mimeType as SupportedImageMediaType,
        sourcePath: filePath,
      },
    ],
  };
};

const READ_CHUNK_BYTES = 256 * 1024;
const READ_HEAD_BYTES = 16;
const READ_PROBE_BYTES = 16 * 1024;

/**
 * One open of a file outside a scoped workspace, read to its end but never past the budget its
 * first bytes choose: a file that grows, is replaced, or reports size 0 (procfs) can't make Read
 * hold more than that.
 */
const readFileWithinBudget = async (
  filePath: string,
  budget: (head: Uint8Array) => number,
) => {
  const handle = await fs.open(filePath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(`Path is not a file: ${filePath}`);
    }
    const tooLarge = (size: number, limit: number) =>
      new Error(`File too large to read safely (${size} bytes, limit ${limit}): ${filePath}`);
    const chunks: Buffer[] = [];
    let total = 0;
    let limit = 0;
    // The first read is sized by the stat hint (at least the 16 bytes the budget sniffs) so a small file
    // neither zero-fills nor copies 256 KiB; later reads follow the hint, then probe for EOF or growth.
    // Only the bytes each read reports are ever kept.
    let firstRoom = 0;
    for (;;) {
      let room: number;
      if (total === 0) {
        room = stat.size > 0 ? Math.min(READ_CHUNK_BYTES, Math.max(READ_HEAD_BYTES, stat.size)) : READ_CHUNK_BYTES;
        firstRoom = room;
      } else {
        const hinted = stat.size - total;
        room = Math.min(READ_CHUNK_BYTES, limit + 1 - total, hinted > 0 ? hinted : READ_PROBE_BYTES);
      }
      const chunk = total === 0 ? Buffer.allocUnsafeSlow(room) : Buffer.allocUnsafe(room);
      const { bytesRead } = await handle.read(chunk, 0, room, total);
      if (total === 0) {
        limit = budget(chunk.subarray(0, Math.min(bytesRead, READ_HEAD_BYTES)));
        if (stat.size > limit) throw tooLarge(stat.size, limit);
      }
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
      if (total > limit) throw tooLarge(total, limit);
    }
    // One read that filled its whole (unpooled) buffer is returned as is: no copy, and no unread bytes behind it.
    const only = chunks.length === 1 && chunks[0]!.length === firstRoom ? chunks[0]! : undefined;
    return { path: filePath, bytes: only ?? Buffer.concat(chunks, total), stat };
  } finally {
    await handle.close();
  }
};

// Bytes whose presence means sanitizeToolVisibleText may change a file's text, or that CR normalization would:
// CR, ESC (stripAnsi), a private-key armour line, a JWT start.
const READ_PLAIN_BLOCKERS = ["\r", "\x1b", "-----BEGIN ", "eyJ"].map((text) => Buffer.from(text, "latin1"));
// Every secret prefix safety.ts (and the wrapped-token redactor it calls) masks; each needs a word boundary first.
const READ_SECRET_PREFIXES = [
  "sk-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "xox", "hf_", "r8_", "npm_", "pypi-",
  "glpat-", "AKIA", "AIza", "ya29.", "syt_",
].map((text) => Buffer.from(text, "latin1"));
const SCHEME_SEPARATOR = Buffer.from("://", "latin1");
const AUTHORIZATION = "authorization";

const isWordByte = (byte: number) =>
  (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) || byte === 0x5f;
const isAsciiSpace = (byte: number) => byte === 0x20 || (byte >= 0x09 && byte <= 0x0d);

/**
 * True when `sanitizeToolVisibleText(text, { codeFile: true })` returns the decoded file unchanged and it
 * holds no CR, judged on the raw bytes as a superset of every trigger in safety.ts: CR or ESC, a UTF-8
 * C1 control (C2 80..9F, what stripAnsi's \x80-\x9f range decodes from), a private-key armour line, a JWT
 * start, `authorization:` in any ASCII case, a URL with `@` or `?` before its next ASCII space, and a
 * secret prefix at a word boundary (a byte before it that is not [A-Za-z0-9_], non-ASCII included). A
 * false alarm only costs the whole-file path. Keep this in step with safety.ts.
 */
const readDisplayIsRaw = (bytes: Buffer): boolean => {
  for (const blocker of READ_PLAIN_BLOCKERS) if (bytes.includes(blocker)) return false;
  for (let at = bytes.indexOf(0xc2); at !== -1; at = bytes.indexOf(0xc2, at + 1)) {
    const next = bytes[at + 1];
    if (next !== undefined && next >= 0x80 && next <= 0x9f) return false;
  }
  for (const prefix of READ_SECRET_PREFIXES) {
    for (let at = bytes.indexOf(prefix); at !== -1; at = bytes.indexOf(prefix, at + 1)) {
      if (at === 0 || !isWordByte(bytes[at - 1]!)) return false;
    }
  }
  for (let at = bytes.indexOf(SCHEME_SEPARATOR); at !== -1; at = bytes.indexOf(SCHEME_SEPARATOR, at + 1)) {
    for (let index = at + SCHEME_SEPARATOR.length; index < bytes.length; index += 1) {
      const byte = bytes[index]!;
      if (isAsciiSpace(byte)) break;
      if (byte === 0x40 || byte === 0x3f) return false;
    }
  }
  for (const colon of [0x6e, 0x4e]) {
    // "n:" or "N:", then the twelve bytes before it, in any ASCII case.
    const needle = Buffer.from([colon, 0x3a]);
    for (let at = bytes.indexOf(needle); at !== -1; at = bytes.indexOf(needle, at + 1)) {
      const start = at - (AUTHORIZATION.length - 1);
      if (start < 0) continue;
      let match = true;
      for (let index = 0; index < AUTHORIZATION.length - 1; index += 1) {
        if ((bytes[start + index]! | 0x20) !== AUTHORIZATION.charCodeAt(index)) {
          match = false;
          break;
        }
      }
      if (match) return false;
    }
  }
  return true;
};
/**
 * The lines a Read of `offset`/`limit` shows, decoded from just their bytes, when that gives exactly
 * what decoding, sanitizing and splitting the whole file would (see readDisplayIsRaw) and the read
 * is a window, not the whole file (whole-file reads keep their memory/skill bookkeeping). LF bytes split
 * lines as `split("\n")` does: an empty file is one empty line, a trailing LF ends in an empty line.
 */
const readLineWindow = (
  bytes: Buffer,
  offset: number,
  limit: number,
): { totalLines: number; startLine: number; endLine: number; lines: string[] } | null => {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(limit)) return null;
  const startLine = Math.max(0, offset - 1);
  const wanted = startLine + limit;
  if (!Number.isSafeInteger(wanted)) return null;
  if (!readDisplayIsRaw(bytes)) return null;
  let totalLines = 1;
  let windowStart = startLine === 0 ? 0 : -1;
  let windowEnd = -1;
  for (let at = bytes.indexOf(0x0a); at !== -1; at = bytes.indexOf(0x0a, at + 1)) {
    if (totalLines === startLine) windowStart = at + 1;
    if (totalLines === wanted) windowEnd = at;
    totalLines += 1;
  }
  if (Math.max(1, offset) === 1 && Math.max(0, limit) >= totalLines) return null;
  const endLine = Math.min(totalLines, wanted);
  if (endLine <= startLine) return { totalLines, startLine, endLine, lines: [] };
  const lines = bytes
    .subarray(windowStart, windowEnd === -1 ? bytes.length : windowEnd)
    .toString("utf8")
    .split("\n");
  return { totalLines, startLine, endLine, lines };
};

export const handleRead = async (
  args: Record<string, unknown>,
  context?: ToolContext,
): Promise<ToolResult> => {
  let filePath: string | null = null;
  try {
    filePath = resolveFilePath(args.file_path, context);
    const pathBlock = isBlockedPath(filePath, context);
    if (pathBlock) {
      throw new Error(pathBlock);
    }
    if (audioFile(filePath) && !context?.toolWorkspaceRoot) {
      if (!(await fs.stat(filePath)).isFile()) throw new Error("Not a regular audio file.");
      const clip: AudioClip = { type: "audio", path: filePath,
        ...(typeof args.startSec === "number" ? { startSec: args.startSec } : {}),
        ...(typeof args.endSec === "number" ? { endSec: args.endSec } : {}),
      };
      return { result: clip, details: { code: { content: [clip] } } };
    }
    const readBudget = (head: Uint8Array): number =>
      imageMimeTypeFromPath(filePath!) || detectPictureMimeType(head)
        ? READ_IMAGE_MAX_SOURCE_BYTES
        : MAX_FILE_BYTES;
    const access = scopedFileAccess(context);
    const opened = access
      ? await access.read(
          filePath,
          imageMimeTypeFromPath(filePath)
            ? { maxBytes: READ_IMAGE_MAX_SOURCE_BYTES }
            : { maxBytes: MAX_FILE_BYTES, imageMaxBytes: READ_IMAGE_MAX_SOURCE_BYTES },
        )
      : await readFileWithinBudget(filePath, readBudget);
    const stat = opened.stat;
    const header = opened.bytes.subarray(0, 12);
    const imageMimeType = resolveImageMimeType(opened.path, header);
    if (imageMimeType) {
      return await readImageResult(opened.path, opened.bytes, imageMimeType);
    }

    const skillSignature = `${stat.mtimeMs}:${stat.size}`;
    const skillDedupStub = getSkillReadDedupStub({
      filePath,
      signature: skillSignature,
      ...(context ? { context } : {}),
    });
    if (skillDedupStub) {
      return {
        result: skillDedupStub,
        details: { path: filePath, unchanged: true, dedup: true },
      };
    }

    const textFilePath = opened.path;
    const offset = Number(args.offset ?? 1);
    const limit = Number(args.limit ?? 2000);
    const window = isLedgeredMemoryFile(context, textFilePath)
      ? null
      : readLineWindow(opened.bytes, offset, limit);
    if (window) {
      const formatted = formatHashLineWindow(
        window.totalLines,
        window.startLine,
        window.endLine,
        window.lines,
        window.lines,
      );
      return {
        result: `File: ${textFilePath}\n${formatted.header}\n\n${formatted.body}`,
      };
    }
    const content = opened.bytes.toString("utf8");
    const hasCr = content.indexOf("\r") !== -1;
    const rawNormalized = hasCr ? normalizeToLF(content) : content;
    const rawLines = rawNormalized.split("\n");
    const sanitized = sanitizeToolVisibleText(content, { codeFile: true });
    const sanitizedSame = sanitized === content;
    const displayLines = sanitizedSame
      ? rawLines
      : normalizeToLF(sanitized).split("\n");
    const formatted = formatWithHashLines(
      rawLines,
      displayLines,
      offset,
      limit,
    );
    const startLine = Math.max(1, Number.isFinite(offset) ? offset : 1);
    const safeLimit = Math.max(0, Number.isFinite(limit) ? limit : 2000);
    let servedEveryLine = false;
    if (startLine === 1) {
      if (!hasCr) {
        if (safeLimit >= rawLines.length) {
          servedEveryLine = true;
          for (let i = 0; i < rawLines.length; i++) {
            if (rawLines[i]!.length > 2000) {
              servedEveryLine = false;
              break;
            }
          }
        }
      } else {
        const contentLines = content.split("\n");
        if (safeLimit >= contentLines.length) {
          servedEveryLine = !contentLines.some((line) => line.length > 2000);
        }
      }
    }
    const linesEqual =
      sanitizedSame ||
      (rawLines.length === displayLines.length &&
        rawLines.every((line, index) => line === displayLines[index]));
    const grantWholeRead = recordMemoryRead(
      context,
      textFilePath,
      content,
      servedEveryLine && linesEqual ? formatted.body : null,
    );
    if (isSkillInstructionPath(textFilePath) && servedEveryLine) {
      recordFullSkillRead({
        filePath: textFilePath,
        signature: skillSignature,
        ...(context ? { context } : {}),
      });
    }
    return {
      result: `File: ${textFilePath}\n${formatted.header}\n\n${formatted.body}`,
      ...(grantWholeRead ? { [TOOL_RESULT_MEMORY_READ]: grantWholeRead } : {}),
    };
  } catch (error) {
    if (filePath && (error as NodeJS.ErrnoException).code === "ENOENT") {
      recordMemoryAbsent(context, filePath);
    }
    return { error: `Error reading file: ${(error as Error).message}` };
  }
};

const withMemorySyncNote = async (
  result: string,
  filePath: string,
  context: ToolContext | undefined,
): Promise<string> => {
  const note = await memorySyncNoteForFile(filePath, context?.stellaDataDir, scopedFileReader(context));
  return note ? `${result}\n\n${note}` : result;
};

export const handleWrite = async (
  args: Record<string, unknown>,
  context?: ToolContext,
): Promise<ToolResult> => {
  const content = String(args.content ?? "");

  try {
    const { path: filePath, created } = await writeTextFile(
      args.file_path,
      content,
      context,
    );
    return {
      result: await withMemorySyncNote(
        created ? `Created ${filePath}` : `Wrote ${filePath}`,
        filePath,
        context,
      ),
    };
  } catch (error) {
    return { error: `Error writing file: ${(error as Error).message}` };
  }
};

export const handleEdit = async (
  args: Record<string, unknown>,
  context?: ToolContext,
): Promise<ToolResult> => {
  try {
    const prepared = prepareEditArguments(args);
    if (prepared.edits !== undefined) {
      if (prepared.replace_all === true) {
        throw new Error(
          "replace_all is not supported with edits[]; make a single old_string call with replace_all=true instead.",
        );
      }
      const applied = await applyEditsToFile(
        { filePath: prepared.file_path, edits: prepared.edits },
        context,
      );
      return {
        result: await withMemorySyncNote(
          `Applied ${applied.edits} edit(s) to ${applied.path} (at line${applied.lines.length === 1 ? "" : "s"} ${applied.lines.join(", ")})`,
          applied.path,
          context,
        ),
      };
    }

    if (args.new_string === undefined || args.new_string === null) {
      throw new Error(
        'new_string is required (use "" to delete), or pass edits[] for several replacements.',
      );
    }
    const hasAnchor =
      args.anchor !== undefined && args.anchor !== null && args.anchor !== "";
    if (hasAnchor) {
      const { path: filePath, ...applied } = await applyAnchoredEditToFile(
        {
          filePath: args.file_path,
          anchor: args.anchor,
          endAnchor: args.end_anchor,
          newText: String(args.new_string ?? ""),
          insertAfter: Boolean(args.insert_after ?? false),
        },
        context,
      );
      const range =
        applied.startLine === applied.endLine
          ? `line ${applied.startLine}`
          : `lines ${applied.startLine}-${applied.endLine}`;
      const action = applied.linesRemoved === 0 ? "Inserted after" : "Replaced";
      return {
        result: await withMemorySyncNote(
          `${action} ${range} in ${filePath} (-${applied.linesRemoved}/+${applied.linesAdded} lines)`,
          filePath,
          context,
        ),
      };
    }

    const {
      path: filePath,
      replacements,
      noChange,
    } = await replaceTextInFile(
      {
        filePath: args.file_path,
        oldString: String(args.old_string ?? ""),
        newString: String(args.new_string ?? ""),
        replaceAll: Boolean(args.replace_all ?? false),
      },
      context,
    );
    if (noChange) {
      return {
        result: `Edit already applied to ${filePath}; no write was needed.`,
      };
    }
    return {
      result: await withMemorySyncNote(
        `Replaced ${replacements} occurrence(s) in ${filePath}`,
        filePath,
        context,
      ),
    };
  } catch (error) {
    return { error: (error as Error).message };
  }
};
