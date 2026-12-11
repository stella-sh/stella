import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { characterEnd, utf8ByteLength } from "@earendil-works/chord/output";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Models,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import {
  defineExtension,
  GenerationTask,
  hook,
  ProviderDoc,
  wrapTool,
  type ConversationId,
  type Extension,
  type HarnessOptions,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Stats } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { StellaAgentDoc } from "./agent-doc.ts";
import type { StellaToolHost, StellaToolOutcome, StellaToolRole } from "./host-tools.ts";

export const STREAM_TOOL_PREP_EXTENSION = "stella-stream-tool-prep";

const MAX_CONCURRENT_PER_CONV = 8;
const MAX_STAGED_BYTES_PER_CONV = 4 * 1024 * 1024;
const MAX_READ_FILE_BYTES = 512 * 1024;
const ENTRY_TTL_MS = 30_000;
const DEFAULT_MAX_LINES = 2000;
const DEFAULT_MAX_BYTES = 50 * 1024;

const UTF8_DECODER = new TextDecoder("utf-8");
const UTF8_ENCODER = new TextEncoder();

const MUTATOR_TOOL_NAMES = [
  "Write",
  "Edit",
  "Bash",
  "exec_command",
  "write_stdin",
  "apply_patch",
  "code",
  "node_repl",
  "spawn_agent",
  "send_message",
  "stop_agent",
] as const;

type ToolResult = Awaited<ReturnType<ToolRegistration["execute"]>>;
type StreamArgs = Parameters<Models["streamSimple"]>;

type StatWitness = {
  path: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  mode: number;
};

type PreparedEntry = {
  key: string;
  conversationId: ConversationId;
  toolName: "Read" | "Grep";
  canonicalArgs: string;
  cwd: string;
  mutationEpoch: number;
  abort: AbortController;
  state: "running" | "done" | "discarded";
  witness?: StatWitness;
  result?: ToolResult;
  byteCharge: number;
  expiresAt: number;
  promise: Promise<void>;
};

type StreamBinding = {
  sessionId: string;
  conversationId: ConversationId;
  cwd: string;
  role: StellaToolRole;
  threadId?: string;
  offeredTools: ReadonlySet<string>;
  abortController: AbortController;
  entryKeys: Set<string>;
  firstMessage?: unknown;
  lastMessage?: unknown;
  createdAt: number;
};

export type StreamToolPrepStats = {
  prepared: number;
  hits: number;
  misses: number;
  invalidated: number;
};

export type StreamToolPrep = {
  models(models: Models): Models;
  extension: Extension;
  stats(): StreamToolPrepStats;
};

export type StreamToolPrepOptions = {
  host?: StellaToolHost;
  env?: HarnessOptions["env"];
};

const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
};

const toStatWitness = (filePath: string, info: Stats): StatWitness => ({
  path: filePath,
  dev: info.dev,
  ino: info.ino,
  size: info.size,
  mtimeMs: info.mtimeMs,
  ctimeMs: info.ctimeMs,
  mode: info.mode,
});

const witnessMatches = (a: StatWitness, b: StatWitness): boolean =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.ctimeMs === b.ctimeMs &&
  a.mode === b.mode;

const resolveToolPath = (rawPath: string, cwd: string): string => {
  let cleaned = rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
  if (cleaned === "~") cleaned = homedir();
  else if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) cleaned = path.join(homedir(), cleaned.slice(2));
  return path.isAbsolute(cleaned) ? path.normalize(cleaned) : path.resolve(cwd, cleaned);
};

const isSkippedMemoryOrPolicyPath = (absolutePath: string): boolean => {
  const normalized = absolutePath.replaceAll("\\", "/").toLowerCase();
  if (
    normalized.startsWith("/proc/") ||
    normalized.startsWith("/sys/") ||
    normalized.startsWith("/dev/") ||
    normalized === "/proc" ||
    normalized === "/sys" ||
    normalized === "/dev" ||
    normalized.includes("/.stella/memories/") ||
    normalized.endsWith("/.stella/memories") ||
    normalized.includes("/.ssh/") ||
    normalized.includes("/.gnupg/") ||
    normalized.includes("/.aws/")
  ) {
    return true;
  }
  const base = path.basename(normalized);
  return (
    base === "agents.md" ||
    base === "claude.md" ||
    base === ".env" ||
    base.startsWith(".env.") ||
    base === ".dev.vars"
  );
};

const looksLikeImage = (bytes: Uint8Array): boolean => {
  if (bytes.length < 4) return false;
  // PNG: 89 50 4E 47
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true;
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
  // GIF: GIF87a / GIF89a
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return true;
  // WEBP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return true;
  }
  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return true;
  return false;
};

const formatSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
};

const sliceIndex = (value: number): number => (Number.isNaN(value) ? 0 : Math.trunc(value));

const splitLinesForCounting = (content: string): string[] => {
  if (content.length === 0) return [];
  const lines = content.split("\n");
  if (content.endsWith("\n")) lines.pop();
  return lines;
};

const truncateHeadLocal = (selected: string) => {
  const lines = splitLinesForCounting(selected);
  const totalLines = lines.length;
  const totalBytes = utf8ByteLength(selected);
  if (totalLines <= DEFAULT_MAX_LINES && totalBytes <= DEFAULT_MAX_BYTES) {
    return {
      content: selected,
      truncated: false,
      truncatedBy: null as "lines" | "bytes" | null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      lastLinePartial: false,
      firstLineExceedsLimit: false,
      maxLines: DEFAULT_MAX_LINES,
      maxBytes: DEFAULT_MAX_BYTES,
    };
  }
  const firstLineBytes = utf8ByteLength(lines[0] ?? "");
  if (firstLineBytes > DEFAULT_MAX_BYTES) {
    return {
      content: "",
      truncated: true,
      truncatedBy: "bytes" as const,
      totalLines,
      totalBytes,
      outputLines: 0,
      outputBytes: 0,
      lastLinePartial: false,
      firstLineExceedsLimit: true,
      maxLines: DEFAULT_MAX_LINES,
      maxBytes: DEFAULT_MAX_BYTES,
    };
  }
  const out: string[] = [];
  let outBytes = 0;
  let truncatedBy: "lines" | "bytes" = "lines";
  for (let i = 0; i < lines.length && i < DEFAULT_MAX_LINES; i++) {
    const line = lines[i]!;
    const lineBytes = utf8ByteLength(line) + (i > 0 ? 1 : 0);
    if (outBytes + lineBytes > DEFAULT_MAX_BYTES) {
      truncatedBy = "bytes";
      break;
    }
    out.push(line);
    outBytes += lineBytes;
  }
  if (truncatedBy !== "bytes") truncatedBy = out.length < totalLines ? "lines" : "bytes";
  const content = out.join("\n");
  return {
    content,
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: out.length,
    outputBytes: utf8ByteLength(content),
    lastLinePartial: false,
    firstLineExceedsLimit: false,
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES,
  };
};

const sliceByteWindowLines = (
  bytes: Uint8Array,
  startLine: number,
  limit: number | undefined,
): { totalFileLines: number; selectedText: string; firstLine: string; userLimitedLines?: number } | null => {
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let totalFileLines = 1;
  let windowStart = startLine === 0 ? 0 : -1;
  let windowEnd = -1;
  let firstLineEnd = -1;
  const wantedEnd = limit !== undefined ? startLine + limit : Number.POSITIVE_INFINITY;
  for (let at = buf.indexOf(0x0a); at !== -1; at = buf.indexOf(0x0a, at + 1)) {
    if (totalFileLines === startLine) windowStart = at + 1;
    if (totalFileLines === startLine + 1 && firstLineEnd === -1) firstLineEnd = at;
    if (totalFileLines === wantedEnd) windowEnd = at;
    totalFileLines += 1;
  }
  if (startLine >= totalFileLines) return null;
  if (windowStart === -1) return null;
  let userLimitedLines: number | undefined;
  let actualEnd = buf.length;
  if (limit !== undefined) {
    const endLine = Math.min(startLine + limit, totalFileLines);
    userLimitedLines = endLine - startLine;
    if (endLine <= startLine) {
      return { totalFileLines, selectedText: "", firstLine: "", userLimitedLines };
    }
    if (windowEnd !== -1) actualEnd = windowEnd;
  }
  const selectedText = UTF8_DECODER.decode(buf.subarray(windowStart, actualEnd));
  const firstEnd = firstLineEnd !== -1 && firstLineEnd <= actualEnd ? firstLineEnd : actualEnd;
  const firstLine = UTF8_DECODER.decode(buf.subarray(windowStart, firstEnd));
  return {
    totalFileLines,
    selectedText,
    firstLine,
    ...(userLimitedLines !== undefined ? { userLimitedLines } : {}),
  };
};

const formatReadTextResult = (
  rawBytes: Uint8Array,
  displayPath: string,
  offset: number | undefined,
  limit: number | undefined,
): ToolResult | undefined => {
  const withoutBom =
    rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf
      ? rawBytes.subarray(3)
      : rawBytes;
  const startLine = offset ? Math.max(0, offset - 1) : 0;
  const startLineDisplay = startLine + 1;

  let totalFileLines: number;
  let selectedText: string;
  let firstLineForOversize: string;
  let userLimitedLines: number | undefined;

  const canUseByteWindow =
    Number.isSafeInteger(startLine) &&
    (limit === undefined || (Number.isSafeInteger(limit) && limit >= 0));

  if (canUseByteWindow && (startLine > 0 || limit !== undefined)) {
    const windowed = sliceByteWindowLines(withoutBom, startLine, limit);
    if (!windowed) return undefined;
    totalFileLines = windowed.totalFileLines;
    selectedText = windowed.selectedText;
    firstLineForOversize = windowed.firstLine;
    userLimitedLines = windowed.userLimitedLines;
  } else {
    const fullText = UTF8_DECODER.decode(withoutBom);
    const allLines = fullText.split("\n");
    totalFileLines = allLines.length;
    if (startLine >= totalFileLines) return undefined;
    const startIdx = sliceIndex(startLine);
    let selectedLines: string[];
    if (limit !== undefined) {
      const endLine = Math.min(startLine + limit, totalFileLines);
      userLimitedLines = endLine - startLine;
      selectedLines = allLines.slice(startIdx, sliceIndex(endLine));
    } else {
      selectedLines = allLines.slice(startIdx);
    }
    selectedText = selectedLines.join("\n");
    firstLineForOversize = Number.isInteger(startLine) ? (selectedLines[0] ?? "") : "";
  }

  const { content: headText, ...truncation } = truncateHeadLocal(selectedText);
  const diagnostics: Array<NonNullable<ToolResult["diagnostics"]>[number]> = [];
  let outputText = headText;
  let details: JsonValue | undefined;
  if (truncation.firstLineExceedsLimit) {
    const lineBytes = UTF8_ENCODER.encode(firstLineForOversize);
    const end = characterEnd(lineBytes, DEFAULT_MAX_BYTES);
    outputText = UTF8_DECODER.decode(lineBytes.subarray(0, end));
    diagnostics.push({
      severity: "warn",
      code: "truncated",
      message: `Line ${startLineDisplay} is ${formatSize(lineBytes.byteLength)}, exceeds the ${formatSize(DEFAULT_MAX_BYTES)} limit; showing its first ${formatSize(end)}. Use bash: sed -n '${startLineDisplay}p' ${displayPath} | tail -c +${end + 1}`,
    });
    details = { truncation: { ...truncation, outputBytes: end, outputLines: 1 } };
  } else if (truncation.truncated) {
    const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
    const nextOffset = endLineDisplay + 1;
    const limitText = truncation.truncatedBy === "lines" ? "" : ` (${formatSize(DEFAULT_MAX_BYTES)} limit)`;
    diagnostics.push({
      severity: "info",
      code: "truncated",
      message: `Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}${limitText}. Use offset=${nextOffset} to continue.`,
    });
    details = { truncation };
  } else if (userLimitedLines !== undefined && startLine + userLimitedLines < totalFileLines) {
    const remaining = totalFileLines - (startLine + userLimitedLines);
    const nextOffset = startLine + userLimitedLines + 1;
    diagnostics.push({
      severity: "info",
      message: `${remaining} more lines in file. Use offset=${nextOffset} to continue.`,
    });
  }
  return {
    output: outputText === "" ? [] : [{ type: "text", text: outputText }],
    structuredOutput: outputText,
    ...(details === undefined ? {} : { details }),
    diagnostics,
  };
};

const estimateResultBytes = (result: ToolResult): number => {
  let bytes = 0;
  for (const part of result.output ?? []) {
    if (part.type === "text") bytes += utf8ByteLength(part.text);
  }
  if (typeof result.structuredOutput === "string") bytes += utf8ByteLength(result.structuredOutput);
  return Math.max(bytes, 64);
};

const awaitWithAbort = <T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> => {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
};

export function createStreamToolPrep(options: StreamToolPrepOptions = {}): StreamToolPrep {
  const host = options.host;
  const envOption = options.env;
  const activeStreams = new Map<string, StreamBinding>();
  const unclaimedStreams = new Map<ConversationId, StreamBinding>();
  const streamByConversation = new Map<ConversationId, string>();
  const prepared = new Map<string, PreparedEntry>();
  const mutationEpochs = new Map<ConversationId, number>();

  const isDiscarded = (entry: PreparedEntry): boolean => entry.state === "discarded";

  let preparedCount = 0;
  let hitsCount = 0;
  let missesCount = 0;
  let invalidatedCount = 0;

  const getMutationEpoch = (conversationId: ConversationId): number => mutationEpochs.get(conversationId) ?? 0;

  const entryKey = (conversationId: ConversationId, callId: string, toolName: string): string =>
    `${conversationId}:${callId}:${toolName}`;

  const discardEntry = (entry: PreparedEntry): void => {
    if (entry.state === "discarded") return;
    entry.state = "discarded";
    entry.result = undefined;
    entry.abort.abort();
    prepared.delete(entry.key);
  };

  const pruneExpired = (now: number): void => {
    for (const entry of prepared.values()) {
      if (now > entry.expiresAt) discardEntry(entry);
    }
  };

  const discardConversationEntries = (conversationId: ConversationId, onlyRunning = false): void => {
    for (const entry of prepared.values()) {
      if (entry.conversationId !== conversationId) continue;
      if (onlyRunning && entry.state !== "running") continue;
      discardEntry(entry);
    }
  };

  const bumpMutationEpoch = (conversationId: ConversationId): void => {
    mutationEpochs.set(conversationId, getMutationEpoch(conversationId) + 1);
    discardConversationEntries(conversationId, true);
  };

  const conversationUsage = (conversationId: ConversationId): { running: number; bytes: number } => {
    let running = 0;
    let bytes = 0;
    for (const entry of prepared.values()) {
      if (entry.conversationId !== conversationId) continue;
      if (entry.state === "running") running++;
      bytes += entry.byteCharge;
    }
    return { running, bytes };
  };

  const prepareRead = async (
    binding: StreamBinding,
    args: Record<string, unknown>,
    entry: PreparedEntry,
  ): Promise<void> => {
    const rawPath = args.path;
    if (typeof rawPath !== "string" || rawPath.length === 0 || !binding.cwd) {
      discardEntry(entry);
      return;
    }
    const offset = typeof args.offset === "number" ? args.offset : undefined;
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    const absolutePath = resolveToolPath(rawPath, binding.cwd);
    if (isSkippedMemoryOrPolicyPath(absolutePath)) {
      discardEntry(entry);
      return;
    }
    const beforeInfo = await stat(absolutePath);
    if (!beforeInfo.isFile() || beforeInfo.size > MAX_READ_FILE_BYTES) {
      discardEntry(entry);
      return;
    }
    const beforeWitness = toStatWitness(absolutePath, beforeInfo);
    if (entry.abort.signal.aborted || isDiscarded(entry)) return;
    const rawBytes = await readFile(absolutePath, { signal: entry.abort.signal });
    if (entry.abort.signal.aborted || isDiscarded(entry)) return;
    if (looksLikeImage(rawBytes)) {
      discardEntry(entry);
      return;
    }
    const afterInfo = await stat(absolutePath);
    const afterWitness = toStatWitness(absolutePath, afterInfo);
    if (!witnessMatches(beforeWitness, afterWitness)) {
      discardEntry(entry);
      return;
    }
    const result = formatReadTextResult(rawBytes, rawPath, offset, limit);
    if (result === undefined) {
      discardEntry(entry);
      return;
    }
    const charge = estimateResultBytes(result);
    const usage = conversationUsage(binding.conversationId);
    if (usage.bytes + charge > MAX_STAGED_BYTES_PER_CONV) {
      discardEntry(entry);
      return;
    }
    if (entry.abort.signal.aborted || isDiscarded(entry)) return;
    entry.witness = afterWitness;
    entry.result = result;
    entry.byteCharge = charge;
    entry.state = "done";
  };

  const prepareGrep = async (
    binding: StreamBinding,
    callId: string,
    args: Record<string, unknown>,
    entry: PreparedEntry,
  ): Promise<void> => {
    if (!host) {
      discardEntry(entry);
      return;
    }
    if (typeof args.pattern !== "string" || args.pattern.length === 0) {
      discardEntry(entry);
      return;
    }
    const rawTarget = typeof args.path === "string" && args.path.length > 0 ? args.path : binding.cwd;
    if (!rawTarget) {
      discardEntry(entry);
      return;
    }
    const basePath = resolveToolPath(rawTarget, binding.cwd);
    const beforeInfo = await stat(basePath);
    const beforeWitness = toStatWitness(basePath, beforeInfo);
    if (entry.abort.signal.aborted || isDiscarded(entry)) return;
    const outcome: StellaToolOutcome = await host.run(
      {
        role: binding.role,
        name: "Grep",
        callId,
        args,
        ...(binding.threadId ? { threadId: binding.threadId } : {}),
        ...(binding.cwd ? { cwd: binding.cwd } : {}),
      },
      withAbortSignal(entry.abort.signal, BACKGROUND_CONTEXT),
    );
    if (entry.abort.signal.aborted || isDiscarded(entry)) return;
    const afterInfo = await stat(basePath);
    const afterWitness = toStatWitness(basePath, afterInfo);
    if (!witnessMatches(beforeWitness, afterWitness)) {
      discardEntry(entry);
      return;
    }
    const content = outcome.content.length > 0 ? outcome.content : [{ type: "text" as const, text: "(no output)" }];
    const result: ToolResult = {
      output: content,
      ...(outcome.isError ? { isError: true } : {}),
      ...(outcome.details === undefined ? {} : { details: JSON.parse(JSON.stringify(outcome.details)) as JsonValue }),
    };
    const charge = estimateResultBytes(result);
    const usage = conversationUsage(binding.conversationId);
    if (usage.bytes + charge > MAX_STAGED_BYTES_PER_CONV) {
      discardEntry(entry);
      return;
    }
    if (entry.abort.signal.aborted || isDiscarded(entry)) return;
    entry.witness = afterWitness;
    entry.result = result;
    entry.byteCharge = charge;
    entry.state = "done";
  };

  const maybePrepare = (binding: StreamBinding, toolCall: ToolCall): void => {
    const toolName = toolCall.name;
    if (toolName !== "Read" && toolName !== "Grep") return;
    if (!binding.offeredTools.has(toolName)) return;
    if (toolName === "Grep" && !host) return;
    const now = Date.now();
    pruneExpired(now);
    const usage = conversationUsage(binding.conversationId);
    if (usage.running >= MAX_CONCURRENT_PER_CONV || usage.bytes >= MAX_STAGED_BYTES_PER_CONV) return;
    const args = (toolCall.arguments ?? {}) as Record<string, unknown>;
    const key = entryKey(binding.conversationId, toolCall.id, toolName);
    if (prepared.has(key)) return;
    const abort = new AbortController();
    const onStreamAbort = () => abort.abort(binding.abortController.signal.reason);
    if (binding.abortController.signal.aborted) return;
    binding.abortController.signal.addEventListener("abort", onStreamAbort, { once: true });

    const entry: PreparedEntry = {
      key,
      conversationId: binding.conversationId,
      toolName,
      canonicalArgs: canonicalJson(args),
      cwd: binding.cwd,
      mutationEpoch: getMutationEpoch(binding.conversationId),
      abort,
      state: "running",
      byteCharge: 0,
      expiresAt: now + ENTRY_TTL_MS,
      promise: Promise.resolve(),
    };
    prepared.set(key, entry);
    binding.entryKeys.add(key);
    preparedCount++;

    const work = toolName === "Read" ? prepareRead(binding, args, entry) : prepareGrep(binding, toolCall.id, args, entry);
    entry.promise = work
      .catch(() => {
        discardEntry(entry);
      })
      .finally(() => {
        binding.abortController.signal.removeEventListener("abort", onStreamAbort);
      });
  };

  const tryAdopt = async (
    toolName: "Read" | "Grep",
    finalArgs: Record<string, unknown>,
    api: Parameters<ToolRegistration["execute"]>[1],
    context: Context,
  ): Promise<ToolResult | undefined> => {
    const key = entryKey(api.conversationId, api.callId, toolName);
    const entry = prepared.get(key);
    if (!entry) {
      missesCount++;
      return undefined;
    }
    prepared.delete(key);
    if (entry.state === "discarded" || Date.now() > entry.expiresAt) {
      invalidatedCount++;
      discardEntry(entry);
      return undefined;
    }
    const cwd = api.env?.cwd ?? "";
    if (
      entry.cwd !== cwd ||
      entry.canonicalArgs !== canonicalJson(finalArgs) ||
      entry.mutationEpoch !== getMutationEpoch(api.conversationId)
    ) {
      invalidatedCount++;
      discardEntry(entry);
      return undefined;
    }
    if (entry.state === "running") {
      try {
        await awaitWithAbort(entry.promise, context.abortSignal);
      } catch {
        invalidatedCount++;
        discardEntry(entry);
        return undefined;
      }
    }
    if (
      entry.state !== "done" ||
      entry.result === undefined ||
      entry.witness === undefined ||
      Date.now() > entry.expiresAt ||
      entry.mutationEpoch !== getMutationEpoch(api.conversationId)
    ) {
      invalidatedCount++;
      return undefined;
    }
    try {
      const currentInfo = await stat(entry.witness.path);
      if (!witnessMatches(entry.witness, toStatWitness(entry.witness.path, currentInfo))) {
        invalidatedCount++;
        return undefined;
      }
    } catch {
      invalidatedCount++;
      return undefined;
    }
    hitsCount++;
    const adopted = entry.result;
    entry.result = undefined;
    return adopted;
  };

  const stream = (models: Models, args: StreamArgs) => {
    const [, transcript, streamOptions] = args;
    const sessionId = streamOptions?.sessionId;
    let binding = sessionId ? activeStreams.get(sessionId) : undefined;
    if (!binding && sessionId && unclaimedStreams.size > 0) {
      const msgs = transcript.messages;
      const first = msgs[0];
      const last = msgs.at(-1);
      const now = Date.now();
      for (const [convId, candidate] of unclaimedStreams) {
        if (now - candidate.createdAt > ENTRY_TTL_MS) {
          unclaimedStreams.delete(convId);
          continue;
        }
        if (candidate.firstMessage === first && candidate.lastMessage === last) {
          unclaimedStreams.delete(convId);
          candidate.sessionId = sessionId;
          activeStreams.set(sessionId, candidate);
          streamByConversation.set(convId, sessionId);
          binding = candidate;
          break;
        }
      }
    }
    if (!binding) return models.streamSimple(...args);

    const out = createAssistantMessageEventStream();
    const outerSignal = streamOptions?.signal;
    const onOuterAbort = () => {
      binding.abortController.abort(outerSignal?.reason);
      for (const key of binding.entryKeys) {
        const entry = prepared.get(key);
        if (entry) discardEntry(entry);
      }
      binding.entryKeys.clear();
    };
    if (outerSignal?.aborted) onOuterAbort();
    else outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

    void (async () => {
      const inner = models.streamSimple(...args);
      let finalMessage: AssistantMessage | undefined;
      for await (const event of inner) {
        if (event.type === "toolcall_end") {
          maybePrepare(binding, event.toolCall);
        } else if (event.type === "error") {
          onOuterAbort();
        }
        out.push(event as AssistantMessageEvent);
      }
      finalMessage = await inner.result();
      outerSignal?.removeEventListener("abort", onOuterAbort);
      out.end(finalMessage);
    })().catch(() => {
      outerSignal?.removeEventListener("abort", onOuterAbort);
      onOuterAbort();
    });
    return out;
  };

  const readWrap = (toolName: "Read" | "Grep") =>
    wrapTool({ name: toolName } as ToolRegistration, (inner) => ({
      ...inner,
      async execute(args, api, context) {
        const adopted = await tryAdopt(toolName, (args ?? {}) as Record<string, unknown>, api, context);
        if (adopted !== undefined) return adopted;
        return await inner.execute(args, api, context);
      },
    }));

  const mutatorWrap = (toolName: string) =>
    wrapTool({ name: toolName } as ToolRegistration, (inner) => ({
      ...inner,
      async execute(args, api, context) {
        bumpMutationEpoch(api.conversationId);
        try {
          return await inner.execute(args, api, context);
        } finally {
          bumpMutationEpoch(api.conversationId);
        }
      },
    }));

  const extension = defineExtension({
    name: STREAM_TOOL_PREP_EXTENSION,
    wraps: [readWrap("Read"), readWrap("Grep"), ...MUTATOR_TOOL_NAMES.map(mutatorWrap)],
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async (request, api, context) => {
          discardConversationEntries(api.conversationId);
          unclaimedStreams.delete(api.conversationId);
          const sessionId = (await api.snapshot(ProviderDoc, api.conversationId, context).catch(() => undefined))?.sessionId;
          const prevSessionId = streamByConversation.get(api.conversationId);
          if (prevSessionId && prevSessionId !== sessionId) activeStreams.delete(prevSessionId);
          const [resolvedEnv, agentDoc] = await Promise.all([
            typeof envOption === "function"
              ? Promise.resolve(envOption({ conversationId: api.conversationId, read: api }, context)).catch(() => undefined)
              : Promise.resolve(envOption),
            api.snapshot(StellaAgentDoc, api.conversationId, context).catch(() => undefined),
          ]);
          const role: StellaToolRole =
            agentDoc?.agentType === "orchestrator" ? "orchestrator" : agentDoc?.toolset === "messages" ? "messages" : "general";
          const offeredTools = new Set(getCurrentTools(request.messages).map((tool) => tool.name));
          const binding: StreamBinding = {
            sessionId: sessionId ?? "",
            conversationId: api.conversationId,
            cwd: resolvedEnv?.cwd ?? "",
            role,
            ...(agentDoc?.threadId ? { threadId: agentDoc.threadId } : {}),
            offeredTools,
            abortController: new AbortController(),
            entryKeys: new Set(),
            firstMessage: request.messages[0],
            lastMessage: request.messages.at(-1),
            createdAt: Date.now(),
          };
          if (sessionId) {
            activeStreams.set(sessionId, binding);
            streamByConversation.set(api.conversationId, sessionId);
          } else {
            unclaimedStreams.set(api.conversationId, binding);
          }
          return undefined;
        },
        afterResponse: async (_message, api) => {
          unclaimedStreams.delete(api.conversationId);
          const sessionId = streamByConversation.get(api.conversationId);
          if (sessionId) {
            activeStreams.delete(sessionId);
            streamByConversation.delete(api.conversationId);
          }
        },
      }),
    ],
  });

  return {
    models: (models) =>
      new Proxy(models, {
        get(target, key, receiver) {
          if (key === "streamSimple") return (...args: StreamArgs) => stream(target, args);
          const value = Reflect.get(target, key, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    extension,
    stats: () => ({
      prepared: preparedCount,
      hits: hitsCount,
      misses: missesCount,
      invalidated: invalidatedCount,
    }),
  };
}
