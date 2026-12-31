
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
} from "../agent-core/types.js";
import type { HookEmitter } from "../extensions/hook-emitter.js";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { AgentModelConfigSnapshot } from "@stella/contracts/agent-engine";
import type { CodeAgentToolSpec } from "@stella/contracts/worker-code-mode";
import type {
  AuthorizedToolImage,
  ToolContext,
  ToolMetadata,
  ToolHeldCallback,
  ToolResult,
  ToolUpdateCallback,
} from "../tools/types.js";
import { TOOL_RESULT_AUTHORIZED_IMAGES, TOOL_RESULT_MEMORY_READ } from "../tools/types.js";
import type { RuntimeStore } from "../storage/runtime-store.js";
import { TOOL_IDS } from "@stella/contracts/agent-runtime";
import { resolveAgentWorkingDirectory } from "./shared.js";
import { audioPart, type AudioClip } from "../shared/audio.js";
import { formatToolResult } from "../tools/tool-result-format.js";
import { dispatchLocalTool } from "../tools/local-tool-dispatch.js";
import { runToolCallPipeline } from "../tools/tool-call-pipeline.js";
import { enterToolCall, TOOL_CALL_NOT_RUN } from "../shared/update-drain.js";
import { resolveImageMimeType } from "../shared/image-mime.js";
import { readImageFileSettled } from "../shared/read-image-file.js";
import { formatDimensionNote, resizeImage } from "../shared/image-resize.js";
import {
  detectImageMediaType,
  isCompleteImage,
  MAX_IMAGE_BASE64_BYTES,
} from "../shared/image-payload.js";
import {
  maxInlineImageBase64Bytes,
  resolveImageCaps,
  type ImageCapTarget,
} from "../shared/image-caps.js";
import { decodeAndValidateImage } from "../tools/image-decode-validation.js";
import { spillSanitizedToolOutput } from "./tool-output-spill.js";
import { COMMAND_OUTPUT_BYTES_PER_TOKEN, COMMAND_OUTPUT_MAX_BYTES } from "../tools/command-output-budget.js";
import {
  countLines,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  extractHeadSlice,
  extractTailSlice,
  truncateStringToBytesFromStart,
  utf8ByteLength,
} from "../tools/truncate.js";

const COMMAND_OUTPUT_TOOL_NAMES = new Set(["Bash", "exec_command", "write_stdin"]);
const MULTI_TOOL_USE_PARALLEL_TOOL_NAME = "multi_tool_use_parallel";
export const MODEL_VISIBLE_COMMAND_RESULT_MAX_BYTES = COMMAND_OUTPUT_MAX_BYTES;
const APPROX_COMMAND_OUTPUT_BYTES_PER_TOKEN = COMMAND_OUTPUT_BYTES_PER_TOKEN;
const COMMAND_RESULT_LIMITS = Object.freeze({
  maxBytes: MODEL_VISIBLE_COMMAND_RESULT_MAX_BYTES,
  maxLines: Number.MAX_SAFE_INTEGER,
});

const containsCommandOutput = (
  toolName: string,
  toolResult: ToolResult,
): boolean => {
  if (COMMAND_OUTPUT_TOOL_NAMES.has(toolName)) return true;
  if (toolName !== MULTI_TOOL_USE_PARALLEL_TOOL_NAME) return false;
  const results = (
    toolResult.details as
      | { results?: Array<{ tool_name?: unknown }> }
      | undefined
  )?.results;
  return (
    Array.isArray(results) &&
    results.some(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        typeof entry.tool_name === "string" &&
        COMMAND_OUTPUT_TOOL_NAMES.has(entry.tool_name),
    )
  );
};

const commandResultLimitsFor = (
  toolResult: ToolResult,
): ModelVisibleLimits & { previewMaxBytes: number } => {
  const requestedTokens =
    typeof toolResult.modelOutputTokens === "number" &&
    Number.isFinite(toolResult.modelOutputTokens)
      ? Math.max(0, Math.floor(toolResult.modelOutputTokens))
      : undefined;
  const requestedBytes =
    requestedTokens === undefined ||
    requestedTokens >=
      Math.ceil(
        MODEL_VISIBLE_COMMAND_RESULT_MAX_BYTES /
          APPROX_COMMAND_OUTPUT_BYTES_PER_TOKEN,
      )
      ? MODEL_VISIBLE_COMMAND_RESULT_MAX_BYTES
      : requestedTokens * APPROX_COMMAND_OUTPUT_BYTES_PER_TOKEN;
  return { ...COMMAND_RESULT_LIMITS, previewMaxBytes: requestedBytes };
};

const modelVisibleLimitsFor = (
  toolName: string,
  toolResult: ToolResult,
): ModelVisibleLimits | undefined =>
  containsCommandOutput(toolName, toolResult)
    ? commandResultLimitsFor(toolResult)
    : undefined;

type ModelVisibleLimits =
  | number
  | { maxBytes?: number; maxLines?: number; previewMaxBytes?: number };

const resolveModelVisibleLimits = (
  limits?: ModelVisibleLimits,
): { maxBytes: number; maxLines: number; previewMaxBytes: number } => {
  if (typeof limits === "number") {
    const maxBytes = Math.max(0, limits);
    return {
      maxBytes,
      maxLines: Number.MAX_SAFE_INTEGER,
      previewMaxBytes: maxBytes,
    };
  }
  const maxBytes = limits?.maxBytes ?? DEFAULT_MAX_BYTES;
  return {
    maxBytes,
    maxLines: limits?.maxLines ?? DEFAULT_MAX_LINES,
    previewMaxBytes: Math.min(maxBytes, limits?.previewMaxBytes ?? maxBytes),
  };
};

const buildTruncationNotice = (
  totalBytes: number,
  totalLines: number,
  outputBytes: number,
): string => {
  const omittedBytes = Math.max(0, totalBytes - outputBytes);
  return `\n\n[Tool output truncated: ${omittedBytes} bytes omitted. Total output lines: ${totalLines}.]\n\n`;
};

const previewHead = (
  text: string,
  maxBytes: number,
  maxLines: number,
): { content: string; bytes: number } => {
  if (maxBytes <= 0 || maxLines <= 0) return { content: "", bytes: 0 };
  const head = extractHeadSlice(text, maxBytes, maxLines);
  if (head.firstLineExceedsLimit) {
    const partial = truncateStringToBytesFromStart(text, maxBytes);
    return { content: partial, bytes: utf8ByteLength(partial) };
  }
  return { content: head.content, bytes: head.outputBytes };
};

const previewTail = (
  text: string,
  maxBytes: number,
  maxLines: number,
): { content: string; bytes: number; startOffset: number; partial: boolean } => {
  if (maxBytes <= 0 || maxLines <= 0) {
    return { content: "", bytes: 0, startOffset: text.length, partial: false };
  }
  const tail = extractTailSlice(text, maxBytes, maxLines);
  return {
    content: tail.content,
    bytes: tail.outputBytes,
    startOffset: tail.startOffset,
    partial: tail.lastLinePartial,
  };
};

const truncateModelVisibleToolTextWithStats = (
  text: string,
  maxBytes: number,
  maxLines: number,
  originalChars: number,
  originalBytes: number,
  originalLines: number,
): {
  text: string;
  truncated: boolean;
  originalChars: number;
  originalBytes: number;
  originalLines: number;
} => {
  if (originalBytes <= maxBytes && originalLines <= maxLines) {
    return {
      text,
      truncated: false,
      originalChars,
      originalBytes,
      originalLines,
    };
  }
  let notice = buildTruncationNotice(originalBytes, originalLines, 0);
  let noticeBytes = utf8ByteLength(notice);
  let head = "";
  let tail = "";
  let headBytesActual = 0;
  let tailBytesActual = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    const available = maxBytes - noticeBytes;
    if (available <= 0) {
      head = "";
      tail = "";
      headBytesActual = 0;
      tailBytesActual = 0;
      break;
    }
    const headBytes = Math.ceil(available / 2);
    const tailBytes = Math.floor(available / 2);
    const headLines = Math.ceil(maxLines / 2);
    const tailLines = Math.floor(maxLines / 2);
    const h = previewHead(text, headBytes, headLines);
    const t = previewTail(text, tailBytes, tailLines);
    head = h.content;
    headBytesActual = h.bytes;
    tail = t.content;
    tailBytesActual = t.bytes;
    if (head && tail && (t.partial ? text.lastIndexOf(tail) <= head.length : head.length >= t.startOffset)) {
      tail = "";
      tailBytesActual = 0;
    }
    const outputBytes = headBytesActual + tailBytesActual;
    notice = buildTruncationNotice(originalBytes, originalLines, outputBytes);
    noticeBytes = utf8ByteLength(notice);
    if (headBytesActual + noticeBytes + tailBytesActual <= maxBytes) {
      break;
    }
  }
  let rendered = `${head}${notice}${tail}`;
  if (headBytesActual + noticeBytes + tailBytesActual > maxBytes) {
    const fallback = previewHead(text, maxBytes, maxLines).content;
    rendered =
      fallback.length > 0 ? fallback : text.slice(0, Math.max(0, maxBytes));
  }
  return {
    text: rendered,
    truncated: true,
    originalChars,
    originalBytes,
    originalLines,
  };
};

export const truncateModelVisibleToolText = (
  text: string,
  limits?: ModelVisibleLimits,
): {
  text: string;
  truncated: boolean;
  originalChars: number;
  originalBytes: number;
  originalLines: number;
} => {
  const originalChars = text.length;
  const resolved = resolveModelVisibleLimits(limits);
  const maxBytes = Math.min(resolved.maxBytes, resolved.previewMaxBytes);
  const { maxLines } = resolved;
  const originalBytes = utf8ByteLength(text);
  const originalLines = countLines(text);
  return truncateModelVisibleToolTextWithStats(
    text,
    maxBytes,
    maxLines,
    originalChars,
    originalBytes,
    originalLines,
  );
};

export const preserveModelVisibleToolText = async (
  text: string,
  context: { stellaDataDir?: string; runId: string; toolCallId: string },
  limits?: ModelVisibleLimits,
) => {
  const resolved = resolveModelVisibleLimits(limits);
  const limitBytes = Math.min(resolved.maxBytes, resolved.previewMaxBytes);
  const originalChars = text.length;
  const originalBytes = utf8ByteLength(text);
  const originalLines = countLines(text);
  if (originalBytes <= limitBytes && originalLines <= resolved.maxLines) {
    return {
      text,
      truncated: false,
      originalChars,
      originalBytes,
      originalLines,
      artifact: undefined,
    };
  }
  const artifact = await spillSanitizedToolOutput({
    text,
    stellaDataDir: context.stellaDataDir,
    runId: context.runId,
    toolCallId: context.toolCallId,
  });
  const marker = `\n\n[Output truncated. Full output (${artifact.lineCount} lines, ${artifact.bytes} bytes): ${artifact.path}; Read it with offset/limit.]`;
  const previewBudget = Math.max(0, limitBytes - utf8ByteLength(marker));
  const truncated = truncateModelVisibleToolTextWithStats(
    text,
    previewBudget,
    resolved.maxLines,
    originalChars,
    originalBytes,
    originalLines,
  );
  return {
    ...truncated,
    truncated: true,
    text: `${truncated.text}${marker}`,
    artifact,
  };
};

const STELLA_ATTACH_IMAGE_MARKER = "[stella-attach-image]";
const ATTACH_IMAGE_EXTENSION_RE = /\.(?:png|jpg|jpeg|gif|webp)$/i;
const ABSOLUTE_IMAGE_PATH_RE = /^(?:\/|[A-Za-z]:[\\/])/;

type AttachImageMatch = {
  full: string;
  path: string;
  detailOriginal: boolean;
};

const parseAttachImageMatches = (text: string): AttachImageMatch[] => {
  const matches: AttachImageMatch[] = [];
  let markerStart = text.indexOf(STELLA_ATTACH_IMAGE_MARKER);
  while (markerStart >= 0) {
    const nextMarker = text.indexOf(
      STELLA_ATTACH_IMAGE_MARKER,
      markerStart + STELLA_ATTACH_IMAGE_MARKER.length,
    );
    const newline = text.indexOf("\n", markerStart);
    const markerEnd = Math.min(
      nextMarker < 0 ? text.length : nextMarker,
      newline < 0 ? text.length : newline,
    );
    const marker = text.slice(markerStart, markerEnd);
    const pathAssignment = /\bpath\s*=\s*("(?:\\.|[^"\\])*")/.exec(marker);
    const quotedFallback = pathAssignment
      ? null
      : /(?:^|\s)("(?:\\.|[^"\\])*")/.exec(marker);
    const legacyFallback =
      pathAssignment || quotedFallback
        ? null
        : /(?:^|\s)((?:\/[^\s"]+|[A-Za-z]:[\\/][^\s"]+?)\.(?:png|jpg|jpeg|gif|webp))/i.exec(
            marker,
          );
    const token = pathAssignment?.[1] ?? quotedFallback?.[1];
    let imagePath: string | undefined;
    if (token) {
      try {
        imagePath = JSON.parse(token) as string;
      } catch {
        imagePath = undefined;
      }
    } else if (legacyFallback?.[1]) {
      imagePath = normalizeAttachImagePath(legacyFallback[1]);
    }
    if (
      imagePath &&
      ABSOLUTE_IMAGE_PATH_RE.test(imagePath) &&
      ATTACH_IMAGE_EXTENSION_RE.test(imagePath)
    ) {
      const pathEnd =
        markerStart +
        (pathAssignment?.index ??
          quotedFallback?.index ??
          legacyFallback?.index ??
          0) +
        (pathAssignment?.[0].length ??
          quotedFallback?.[0].length ??
          legacyFallback?.[0].length ??
          marker.length);
      matches.push({
        full: text.slice(markerStart, pathEnd),
        path: imagePath,
        detailOriginal: /\bdetail=original\b/.test(marker),
      });
    }
    markerStart = nextMarker;
  }
  return matches;
};

export type ImageBlock = ImageContent & {
  sourcePath: string;
  width?: number;
  height?: number;
};

type NodeReplImageRequest = {
  type: "image";
  path: string;
  detail?: unknown;
  alreadyAttached?: unknown;
};

const base64Length = (binaryBytes: number) => Math.ceil(binaryBytes / 3) * 4;

const omittedAttachImageNote = (imgPath: string, binaryBytes: number) =>
  `[Image omitted: ${imgPath} is ${(binaryBytes / (1024 * 1024)).toFixed(1)}MB and could not be resized below the inline image size limit.]`;

const unreadableAttachImageNote = (imgPath: string) =>
  `[Image omitted: ${imgPath} could not be decoded as a valid image (it may be corrupt or truncated) and was skipped.]`;

const normalizeAttachImagePath = (filePath: string) =>
  /^[A-Za-z]:\\\\/.test(filePath) ? filePath.replace(/\\\\/g, "\\") : filePath;

const LEGACY_IMAGE_MARKER_DISABLED_NOTE =
  "[Path-based tool image attachment ignored; this runtime accepts only descriptor-authorized image bytes.]";

const neutralizeAttachImageString = (text: string): string => {
  let output = "";
  let cursor = 0;
  while (cursor < text.length) {
    const markerStart = text.indexOf(STELLA_ATTACH_IMAGE_MARKER, cursor);
    if (markerStart < 0) {
      output += text.slice(cursor);
      break;
    }
    output += text.slice(cursor, markerStart);
    const newline = text.indexOf("\n", markerStart);
    const markerEnd = newline < 0 ? text.length : newline;
    output += LEGACY_IMAGE_MARKER_DISABLED_NOTE;
    cursor = markerEnd;
  }
  return output.replace(/\n{3,}/g, "\n\n").trim();
};

export const neutralizeLegacyAttachImageMarkers = (text: string): string => {
  if (!text || !text.includes(STELLA_ATTACH_IMAGE_MARKER)) return text;
  let jsonValue: unknown;
  try {
    jsonValue = JSON.parse(text);
  } catch {
    return neutralizeAttachImageString(text);
  }
  const neutralizeJsonStrings = (value: unknown): unknown => {
    if (typeof value === "string") return neutralizeAttachImageString(value);
    if (Array.isArray(value)) return value.map(neutralizeJsonStrings);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [
          key,
          neutralizeJsonStrings(entry),
        ]),
      );
    }
    return value;
  };
  return JSON.stringify(neutralizeJsonStrings(jsonValue));
};

export const prepareAuthorizedToolImageBlocks = async (
  authorizedImages: readonly AuthorizedToolImage[] | undefined,
  target: ImageCapTarget = {},
): Promise<ImageBlock[]> => {
  if (!authorizedImages?.length) return [];
  const images: ImageBlock[] = [];
  const caps = resolveImageCaps({
    ...target,
    imageCount: authorizedImages.length,
  });
  const hardBase64Bytes = maxInlineImageBase64Bytes(target);
  for (const image of authorizedImages) {
    const bytes = Buffer.from(image.data);
    const decoded = await decodeAndValidateImage(bytes);
    if (!decoded || decoded.mimeType !== image.mimeType) continue;

    const resized = await resizeImage(bytes, decoded.mimeType, caps);
    if (resized) {
      if (
        Buffer.byteLength(resized.data, "utf8") > caps.maxBytes ||
        Buffer.byteLength(resized.data, "utf8") > hardBase64Bytes ||
        resized.width > caps.maxWidth ||
        resized.height > caps.maxHeight
      ) {
        continue;
      }
      images.push({
        type: "image",
        mimeType: resized.mimeType,
        data: resized.data,
        sourcePath: image.sourcePath,
        width: resized.width,
        height: resized.height,
      });
      continue;
    }

    const encoded = bytes.toString("base64");
    if (
      decoded.width > caps.maxWidth ||
      decoded.height > caps.maxHeight ||
      Buffer.byteLength(encoded, "utf8") > caps.maxBytes ||
      Buffer.byteLength(encoded, "utf8") > hardBase64Bytes
    ) {
      continue;
    }
    images.push({
      type: "image",
      mimeType: decoded.mimeType,
      data: encoded,
      sourcePath: image.sourcePath,
      width: decoded.width,
      height: decoded.height,
    });
  }
  return images;
};

export const collectVisibleDemotedTools = (
  toolCatalog: readonly ToolMetadata[] | undefined,
  connectorProvider: string | undefined,
): ToolMetadata[] =>
  (toolCatalog ?? []).filter((tool) => {
    if (!tool.demoted) return false;
    const requiredProvider = tool.demoted.requiredConnectorProvider;
    return !requiredProvider || requiredProvider === connectorProvider;
  });

export const extractAttachImageBlocks = async (
  text: string,
  target: ImageCapTarget = {},
): Promise<{ text: string; images: ImageBlock[] }> => {
  if (!text || !text.includes("[stella-attach-image]")) {
    return { text, images: [] };
  }
  let jsonValue: unknown;
  try {
    jsonValue = JSON.parse(text);
  } catch {
    jsonValue = undefined;
  }
  const jsonStrings: string[] = [];
  const collectJsonStrings = (value: unknown) => {
    if (typeof value === "string") {
      jsonStrings.push(value);
    } else if (Array.isArray(value)) {
      value.forEach(collectJsonStrings);
    } else if (value && typeof value === "object") {
      Object.values(value).forEach(collectJsonStrings);
    }
  };
  if (jsonValue !== undefined) collectJsonStrings(jsonValue);
  const sourceStrings = jsonStrings.length > 0 ? jsonStrings : [text];
  const matches = sourceStrings.flatMap(parseAttachImageMatches);
  if (matches.length === 0) return { text, images: [] };

  const images: ImageBlock[] = [];
  const markerReplacements: Array<{ full: string; replacement: string }> = [];
  for (const { full, path: imgPath, detailOriginal } of matches) {
    try {
      const buf = await readImageFileSettled(imgPath);
      const mimeType = resolveImageMimeType(imgPath, buf);
      if (!mimeType) {
        markerReplacements.push({
          full,
          replacement: unreadableAttachImageNote(imgPath),
        });
        continue;
      }
      const caps = resolveImageCaps({
        ...target,
        imageCount: matches.length,
        detailOriginal,
      });
      const resized = await resizeImage(buf, mimeType, caps);
      if (resized) {
        const note = formatDimensionNote(resized, {
          bytes: buf.length,
          mimeType,
        });
        markerReplacements.push({ full, replacement: note ?? "" });
        images.push({
          type: "image",
          mimeType: resized.mimeType,
          data: resized.data,
          sourcePath: imgPath,
        });
        continue;
      }
      // Resize unavailable: either Photon is missing (image is likely fine)
      // OR Photon threw because the bytes can't be decoded — which is exactly
      // what a truncated/corrupt capture (e.g. a screenshot read mid-write)
      // looks like. Only attach the raw file when it's a structurally
      // complete, supported image; a broken payload inlined into the request
      // 400s fatally ("Could not process image") and, because it lands in
      // thread history, poisons every subsequent resume.
      const detected = detectImageMediaType(buf);
      if (!detected || !isCompleteImage(buf, detected)) {
        markerReplacements.push({
          full,
          replacement: unreadableAttachImageNote(imgPath),
        });
        continue;
      }
      if (base64Length(buf.length) > MAX_IMAGE_BASE64_BYTES) {
        markerReplacements.push({
          full,
          replacement: omittedAttachImageNote(imgPath, buf.length),
        });
        continue;
      }
      markerReplacements.push({ full, replacement: "" });
      images.push({
        type: "image",
        mimeType,
        data: buf.toString("base64"),
        sourcePath: imgPath,
      });
    } catch {
      markerReplacements.push({ full, replacement: full });
      continue;
    }
  }

  let stripped = text;
  if (jsonStrings.length > 0) {
    let replacementIndex = 0;
    const replaceJsonStrings = (value: unknown): unknown => {
      if (typeof value === "string") {
        let replaced = value;
        for (const match of parseAttachImageMatches(value)) {
          const replacement = markerReplacements[replacementIndex++];
          if (replacement?.full === match.full) {
            replaced = replaced.replace(
              replacement.full,
              replacement.replacement,
            );
          }
        }
        return replaced;
      }
      if (Array.isArray(value)) return value.map(replaceJsonStrings);
      if (value && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value).map(([key, entry]) => [
            key,
            replaceJsonStrings(entry),
          ]),
        );
      }
      return value;
    };
    stripped = JSON.stringify(replaceJsonStrings(jsonValue));
    return { text: stripped, images };
  }
  for (const { full, replacement } of markerReplacements) {
    stripped = stripped.replace(full, replacement).replace(/\n{3,}/g, "\n\n");
  }
  stripped = stripped.replace(/[ \t]+\n/g, "\n").trim();
  return { text: stripped, images };
};

export const extractCodeImageBlocks = async (
  details: unknown,
  target: ImageCapTarget = {},
): Promise<ImageBlock[]> => {
  const codeRuntime =
    details && typeof details === "object" && !Array.isArray(details)
      ? ((details as Record<string, unknown>).code ??
        (details as Record<string, unknown>).nodeRepl)
      : undefined;
  const content =
    codeRuntime &&
    typeof codeRuntime === "object" &&
    !Array.isArray(codeRuntime)
      ? (codeRuntime as Record<string, unknown>).content
      : undefined;
  if (!Array.isArray(content)) return [];

  const requests = content.filter(
    (item: unknown): item is NodeReplImageRequest =>
      Boolean(item) &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      (item as Record<string, unknown>).type === "image" &&
      (item as Record<string, unknown>).alreadyAttached !== true &&
      typeof (item as Record<string, unknown>).path === "string" &&
      ABSOLUTE_IMAGE_PATH_RE.test(
        (item as Record<string, unknown>).path as string,
      ) &&
      ATTACH_IMAGE_EXTENSION_RE.test(
        (item as Record<string, unknown>).path as string,
      ),
  );
  const images: ImageBlock[] = [];
  for (const item of requests) {
    try {
      const buf = await readImageFileSettled(item.path);
      const mimeType = resolveImageMimeType(item.path, buf);
      if (!mimeType) continue;
      const caps = resolveImageCaps({
        ...target,
        imageCount: requests.length,
        detailOriginal: item.detail === "original",
      });
      const resized = await resizeImage(buf, mimeType, caps);
      if (resized) {
        images.push({
          type: "image",
          mimeType: resized.mimeType,
          data: resized.data,
          sourcePath: item.path,
          width: resized.width,
          height: resized.height,
        });
        continue;
      }
      const detected = detectImageMediaType(buf);
      if (
        !detected ||
        !isCompleteImage(buf, detected) ||
        base64Length(buf.length) > MAX_IMAGE_BASE64_BYTES
      ) {
        continue;
      }
      images.push({
        type: "image",
        mimeType,
        data: buf.toString("base64"),
        sourcePath: item.path,
      });
    } catch {
    }
  }
  return images;
};

type RuntimeToolContextArgs = {
  executionHost: "device" | "sandbox";
  toolCallId: string;
  runId: string;
  rootRunId?: string;
  agentId?: string;
  conversationId: string;
  storageMode?: "cloud" | "local";
  ownerGeneration?: string;
  agentType: string;
  deviceId: string;
  stellaAppDir?: string;
  stellaDataDir?: string;
  toolWorkspaceRoot?: string;
  agentWorkingDirectory?: string;
  parentAgentId?: string;
  agentDepth?: number;
  maxAgentDepth?: number;
  modelConfigSnapshot?: AgentModelConfigSnapshot;
  allowedToolNames?: string[];
  codeAgentTools?: readonly CodeAgentToolSpec[];
  deferImageDeliveryAck?: boolean;
  connectorDeliveryTarget?: {
    requestId: string;
    conversationId: string;
    provider?: string;
    externalMessageId?: string;
  };
};

export const buildRuntimeToolContext = (
  args: RuntimeToolContextArgs,
): ToolContext => {
  const workingDirectory = resolveAgentWorkingDirectory({
    agentType: args.agentType,
    stellaAppDir: args.stellaAppDir,
    stellaDataDir: args.stellaDataDir,
    workingDirectory: args.toolWorkspaceRoot ?? args.agentWorkingDirectory,
  });
  return {
    executionHost: args.executionHost,
    conversationId: args.conversationId,
    deviceId: args.deviceId,
    requestId: args.toolCallId,
    runId: args.runId,
    ...(args.rootRunId ? { rootRunId: args.rootRunId } : {}),
    agentType: args.agentType,
    ...(workingDirectory ? { workingDirectory } : {}),
    ...(args.stellaAppDir ? { stellaAppDir: args.stellaAppDir } : {}),
    ...(args.stellaDataDir ? { stellaDataDir: args.stellaDataDir } : {}),
    ...(args.toolWorkspaceRoot
      ? { toolWorkspaceRoot: args.toolWorkspaceRoot }
      : {}),
    ...(args.agentWorkingDirectory
      ? { agentWorkingDirectory: args.agentWorkingDirectory }
      : {}),
    storageMode: args.storageMode ?? "local",
    ...(args.ownerGeneration ? { ownerGeneration: args.ownerGeneration } : {}),
    ...(args.agentId ? { agentId: args.agentId } : {}),
    ...(args.parentAgentId ? { parentAgentId: args.parentAgentId } : {}),
    ...(typeof args.agentDepth === "number"
      ? { agentDepth: args.agentDepth }
      : {}),
    ...(typeof args.maxAgentDepth === "number"
      ? { maxAgentDepth: args.maxAgentDepth }
      : {}),
    ...(args.modelConfigSnapshot
      ? { modelConfigSnapshot: args.modelConfigSnapshot }
      : {}),
    ...(Array.isArray(args.allowedToolNames) && args.allowedToolNames.length > 0
      ? { allowedToolNames: args.allowedToolNames }
      : {}),
    ...(args.codeAgentTools && args.codeAgentTools.length > 0
      ? { codeAgentTools: args.codeAgentTools }
      : {}),
    ...(args.deferImageDeliveryAck ? { deferImageDeliveryAck: true } : {}),
    ...(args.connectorDeliveryTarget
      ? { connectorDeliveryTarget: args.connectorDeliveryTarget }
      : {}),
  };
};

type RuntimeToolExecutionArgs = RuntimeToolContextArgs & {
  toolName: string;
  args: Record<string, unknown>;
  store: RuntimeStore;
  toolExecutor: (
    toolName: string,
    args: Record<string, unknown>,
    context: ToolContext,
    signal?: AbortSignal,
    onUpdate?: ToolUpdateCallback,
    onHeld?: ToolHeldCallback,
  ) => Promise<ToolResult>;
  hookEmitter?: HookEmitter;
  signal?: AbortSignal;
  onUpdate?: ToolUpdateCallback;
  onHeld?: ToolHeldCallback;
};

export const executeRuntimeToolCall = async (
  args: RuntimeToolExecutionArgs,
): Promise<ToolResult> => {
  if (args.toolName === TOOL_IDS.NO_RESPONSE) {
    const localResult = await dispatchLocalTool(args.toolName, args.args, {
      conversationId: args.conversationId,
      ...(args.signal ? { signal: args.signal } : {}),
    });
    if (localResult.handled) {
      return {
        result: localResult.text,
        details: { text: localResult.text },
      };
    }
  }

  const context = buildRuntimeToolContext(args);
  return await runToolCallPipeline({
    toolName: args.toolName,
    args: args.args,
    context,
    ...(args.hookEmitter ? { hookEmitter: args.hookEmitter } : {}),
    agentType: args.agentType,
    execute: (effectiveArgs) =>
      args.toolExecutor(
        args.toolName,
        effectiveArgs,
        context,
        args.signal,
        args.onUpdate,
        args.onHeld,
      ),
  });
};

export type ModelToolCallOptions = {
  executionHost: "device" | "sandbox";
  runId: string;
  rootRunId?: string;
  agentId?: string;
  conversationId: string;
  storageMode?: "cloud" | "local";
  ownerGeneration?: string;
  agentType: string;
  deviceId: string;
  stellaAppDir?: string;
  stellaDataDir?: string;
  toolWorkspaceRoot?: string;
  agentWorkingDirectory?: string;
  parentAgentId?: string;
  agentDepth?: number;
  maxAgentDepth?: number;
  modelConfigSnapshot?: AgentModelConfigSnapshot;
  connectorDeliveryTarget?: {
    requestId: string;
    conversationId: string;
    provider?: string;
    externalMessageId?: string;
  };
  store: RuntimeStore;
  toolExecutor: (
    toolName: string,
    args: Record<string, unknown>,
    context: ToolContext,
    signal?: AbortSignal,
    onUpdate?: ToolUpdateCallback,
    onHeld?: ToolHeldCallback,
  ) => Promise<ToolResult>;
  hookEmitter?: HookEmitter;
  imageCapTarget?: ImageCapTarget;
  allowedToolNames: string[];
  codeAgentTools?: readonly CodeAgentToolSpec[];
};

type ModelToolCall = {
  toolName: string;
  toolCallId: string;
  params: unknown;
  signal?: AbortSignal;
  onUpdate?: AgentToolUpdateCallback;
  onHeld?: ToolHeldCallback;
};

/** A model's tool call. A runtime update waits for it to end and holds new ones meanwhile (update-drain.ts). */
export const executeModelToolCall = async (
  opts: ModelToolCallOptions,
  call: ModelToolCall,
): Promise<AgentToolResult<unknown>> => {
  const leave = await enterToolCall();
  if (!leave) {
    return { content: [{ type: "text", text: TOOL_CALL_NOT_RUN }], details: undefined, isError: true } as AgentToolResult<unknown>;
  }
  try {
    return await runModelToolCall(opts, call);
  } finally {
    leave();
  }
};

const runModelToolCall = async (
  opts: ModelToolCallOptions,
  call: ModelToolCall,
): Promise<AgentToolResult<unknown>> => {
  const { toolName, toolCallId, params, signal, onUpdate, onHeld } = call;
  const args = (params as Record<string, unknown>) ?? {};
  const toolResult = await executeRuntimeToolCall({
    toolCallId,
    executionHost: opts.executionHost,
    toolName,
    args,
    runId: opts.runId,
    rootRunId: opts.rootRunId,
    agentId: opts.agentId,
    conversationId: opts.conversationId,
    storageMode: opts.storageMode,
    ownerGeneration: opts.ownerGeneration,
    agentType: opts.agentType,
    deviceId: opts.deviceId,
    stellaAppDir: opts.stellaAppDir,
    stellaDataDir: opts.stellaDataDir,
    toolWorkspaceRoot: opts.toolWorkspaceRoot,
    agentWorkingDirectory: opts.agentWorkingDirectory,
    parentAgentId: opts.parentAgentId,
    agentDepth: opts.agentDepth,
    maxAgentDepth: opts.maxAgentDepth,
    modelConfigSnapshot: opts.modelConfigSnapshot,
    connectorDeliveryTarget: opts.connectorDeliveryTarget,
    allowedToolNames: opts.allowedToolNames,
    ...(opts.codeAgentTools ? { codeAgentTools: opts.codeAgentTools } : {}),
    store: opts.store,
    toolExecutor: opts.toolExecutor,
    hookEmitter: opts.hookEmitter,
    signal,
    ...(onHeld ? { onHeld } : {}),
    onUpdate: onUpdate
      ? (partialResult: ToolResult) => {
          const formattedPartial = formatToolResult(partialResult, !COMMAND_OUTPUT_TOOL_NAMES.has(toolName));
          const truncatedPartial = truncateModelVisibleToolText(
            formattedPartial.text,
            modelVisibleLimitsFor(toolName, partialResult),
          );
          onUpdate({
            content: [{ type: "text", text: truncatedPartial.text }],
            details: formattedPartial.details,
          });
        }
      : undefined,
  });
  const formatted = formatToolResult(toolResult, !COMMAND_OUTPUT_TOOL_NAMES.has(toolName));
  const { text: forwardedText, images: legacyImages } =
    opts.executionHost === "sandbox"
      ? {
          text: neutralizeLegacyAttachImageMarkers(formatted.text),
          images: [],
        }
      : await extractAttachImageBlocks(formatted.text, opts.imageCapTarget);
  const codeImages =
    opts.executionHost === "sandbox"
      ? []
      : await extractCodeImageBlocks(formatted.details, opts.imageCapTarget);
  const textOnly = opts.imageCapTarget?.acceptsImages === false;
  const pictures = toolResult[TOOL_RESULT_AUTHORIZED_IMAGES];
  const authorizedImages = await prepareAuthorizedToolImageBlocks(
    textOnly ? pictures?.filter((image) => !image.alt) : pictures,
    opts.imageCapTarget,
  );
  const pictureTexts = textOnly ? (pictures ?? []).flatMap((image) => (image.alt ? [image.alt] : [])) : [];
  const preservedText = await preserveModelVisibleToolText(
    pictureTexts.length > 0 ? [forwardedText, ...pictureTexts].filter(Boolean).join("\n\n") : forwardedText,
    {
      stellaDataDir: opts.stellaDataDir,
      runId: opts.runId,
      toolCallId,
    },
    modelVisibleLimitsFor(toolName, toolResult),
  );
  const truncatedText = preservedText.text;
  toolResult[TOOL_RESULT_MEMORY_READ]?.(truncatedText);
  const content: Array<TextContent | ImageBlock> = [];
  const attachedImages = [...codeImages, ...legacyImages, ...authorizedImages];
  const screenshotNote =
    attachedImages.length > 0
      ? "\n\n[Image attached below.]"
      : "";
  if (truncatedText || attachedImages.length === 0) {
    content.push({
      type: "text" as const,
      text: `${truncatedText}${screenshotNote}`,
    });
  } else if (screenshotNote) {
    content.push({
      type: "text" as const,
      text: screenshotNote.trim(),
    });
  }
  content.push(...attachedImages);
  if (opts.executionHost === "device" && !opts.toolWorkspaceRoot && (toolName === "code" || toolName === "Read")) {
    const media = (formatted.details as { code?: { content?: unknown[] } } | undefined)?.code?.content;
    if (Array.isArray(media)) for (const entry of media) {
      const clip = entry as AudioClip;
      if (clip?.type === "audio" && typeof clip.path === "string") content.push(audioPart(clip));
    }
  }
  return {
    content,
    details: formatted.details,
    isError: Boolean(toolResult.error),
    ...(typeof toolResult.modelOutputTokens === "number"
      ? { modelOutputTokens: toolResult.modelOutputTokens }
      : {}),
  };
};
