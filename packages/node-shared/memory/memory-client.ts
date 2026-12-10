import { redactMemoryText } from "./redaction.js";
import { residentMemoryChars } from "./resident-doc-shape.js";
import {
  MAIN_MEMORY_INJECTED_MAX_CHARS,
  MAIN_MEMORY_RELATIVE_PATH,
  MEMORIES_DIR,
  mainMemoryCapNote,
  PERSONALITY_FILE,
  RULES_MEMORY_RELATIVE_PATH,
} from "./memory-layout.js";
import {
  keepMemoryLayoutMarker,
  MEMORY_SUBTOPICS_HEADING,
  memorySubtopicLines,
  parseMainMemory,
} from "./memory-layout-2.js";

export const MEMORY_FILE_MAX_CHARS = 32_000;
export const MEMORY_SYNC_MAX_BYTES = 512 * 1024;
export const MEMORY_MERGE_AGENT_PREFIX = "memory-merge-";
export const MEMORY_LIST_MAX_FILES = 500;
export const MEMORY_SYNC_MAX_FILES = 2_000;

const MAX_PATH_CHARS = 240;
const MAX_SEGMENT_CHARS = 96;
const MAX_SEGMENTS = 8;
const SHA_PREFIX_HEX = /^[0-9a-f]{12,64}$/u;
export const MEMORY_SHA_CHARS = 12;

export type MemoryFileInfo = {
  path: string;
  size: number;
  sha: string;
  updatedAt: number;
};

export type MemoryWriteResult = { sha: string; bytes: number; note?: string };

export type MemoryReadResult = { text: string; sha: string };

export type MemoryListEntry = {
  path: string;
  size: number;
  sha: string;
  updatedAt: string;
};

export type MemoryFileStore = {
  read(path: string): Promise<Uint8Array | null>;
  write(
    path: string,
    bytes: Uint8Array,
    sha: string,
    expectSha: string | null | undefined,
  ): Promise<{ ok: true } | { ok: false; actualSha: string | null }>;
  list(): Promise<MemoryFileInfo[]>;
};

export type MemoryClient = {
  read(path: unknown): Promise<MemoryReadResult | null>;
  write(
    path: unknown,
    content: unknown,
    options?: unknown,
  ): Promise<MemoryWriteResult>;
  list(): Promise<MemoryListEntry[]>;
};

const visibleSha = (sha: string): string => sha.slice(0, MEMORY_SHA_CHARS);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const codePoints = (text: string): number => {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
};

export const memorySha = async (bytes: Uint8Array): Promise<string> => {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
  );
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return hex;
};

const pathError = (op: string, input: unknown, reason: string): Error =>
  new Error(
    `memory.${op}: ${JSON.stringify(typeof input === "string" ? input : String(input))} ${reason}. Memory paths are relative to ~/.stella: a Markdown file under "memories/", such as "memories/main.md" or "memories/areas/finance.md".`,
  );

export const memoryPath = (input: unknown, op = "read"): string => {
  if (typeof input !== "string" || input.length === 0) {
    throw pathError(op, input, "is not a path");
  }
  if (input.startsWith("~/.stella/")) {
    throw new Error(
      `memory.${op}: pass ${JSON.stringify(input.slice("~/.stella/".length))}, not ${JSON.stringify(input)}; memory paths are relative to ~/.stella.`,
    );
  }
  if (input.startsWith("/") || input.startsWith("~")) {
    throw pathError(op, input, "is absolute");
  }
  if (
    input.length > MAX_PATH_CHARS ||
    input.includes("\\") ||
    /[\u0000-\u001f\u007f]/u.test(input)
  ) {
    throw pathError(op, input, "is not a valid path");
  }
  const segments = input.split("/");
  if (
    segments.length > MAX_SEGMENTS ||
    segments.some(
      (segment) =>
        segment === "" ||
        segment === "." ||
        segment === ".." ||
        segment.startsWith(".") ||
        segment.length > MAX_SEGMENT_CHARS,
    )
  ) {
    throw pathError(op, input, "is not a valid path");
  }
  if (segments[0] !== MEMORIES_DIR || segments.length < 2) {
    throw pathError(op, input, "is not a memory file");
  }
  if (!input.endsWith(".md")) {
    throw pathError(op, input, "is not a Markdown (.md) file");
  }
  return input;
};

export const isMemoryPath = (path: string): boolean => {
  try {
    memoryPath(path);
    return true;
  } catch {
    return false;
  }
};

export const isSyncedMemoryPath = (path: string): boolean =>
  path === PERSONALITY_FILE || isMemoryPath(path);

export const memoryFileMaxChars = (path: string): number =>
  path === MAIN_MEMORY_RELATIVE_PATH ? MAIN_MEMORY_INJECTED_MAX_CHARS : MEMORY_FILE_MAX_CHARS;

export type MemoryClientRole = "orchestrator" | "worker";

const AREAS_PREFIX = `${MEMORIES_DIR}/areas/`;

const areaStem = (path: string): string | undefined => {
  if (!path.startsWith(AREAS_PREFIX) || !path.endsWith(".md")) return undefined;
  const stem = path.slice(AREAS_PREFIX.length, -3);
  return stem.includes("/") ? undefined : stem;
};

/** The area a flat area file belongs to: the head whose `## Sub-topics` lists it, else the shortest existing head
 *  its name extends (`<head>-<topic>`), else itself. */
export const memoryAreaOf = (
  stem: string,
  stems: ReadonlySet<string>,
  headText: (head: string) => string | null | undefined,
): string => {
  const segments = stem.replace(/-\d+[a-z]?$/u, "").split("-");
  const heads = segments
    .map((_, i) => segments.slice(0, i + 1).join("-"))
    .filter((prefix) => prefix !== stem && stems.has(prefix));
  for (const head of [...heads].reverse()) {
    if (memorySubtopicLines(headText(head) ?? "").has(`${stem}.md`)) return head;
  }
  return heads[0] ?? stem;
};

const areaSplitInstruction = (area: string): string =>
  `Split it by topic: move whole parts into new files memories/areas/${area}-<topic>.md, named for what they hold (never a number, "part" or a log), list each under "${MEMORY_SUBTOPICS_HEADING}" in memories/areas/${area}.md as "- ${area}-<topic>.md: what it holds", then write this file again without what moved, dropping nothing that still holds.`;

export const RULES_RETIRED_MESSAGE =
  "there is no rules.md: the user's standing rules live in main.md with how they want things done.";
export const MAIN_IS_STELLAS_MESSAGE = "main.md is Stella's: send_message her anything that belongs everywhere.";

const expectShaOption = (options: unknown): string | null | undefined => {
  if (options === undefined || options === null) return undefined;
  if (typeof options !== "object" || Array.isArray(options)) {
    throw new Error(
      "memory.write: options must be an object such as { expectSha }.",
    );
  }
  const expectSha = (options as { expectSha?: unknown }).expectSha;
  if (expectSha === undefined || expectSha === null) return expectSha;
  if (typeof expectSha !== "string" || !SHA_PREFIX_HEX.test(expectSha)) {
    throw new Error(
      "memory.write: expectSha must be a file's sha from memory.read(), memory.list() or an earlier memory.write(), or null for a file that must not exist yet.",
    );
  }
  return expectSha;
};

const shortSha = (sha: string | null): string =>
  sha ? visibleSha(sha) : "no file";

/** Why a write that grows a memory file past its limit is refused, or undefined when it may go ahead. A write that
 *  doesn't grow a file already over its limit is allowed, so the file can be split down. */
export const memoryFileLimitError = (
  path: string,
  before: string | null,
  after: string,
  area?: string,
): string | undefined => {
  if (!isMemoryPath(path)) return undefined;
  const maxChars = memoryFileMaxChars(path);
  const size = (text: string) =>
    path === MAIN_MEMORY_RELATIVE_PATH ? residentMemoryChars(text) : codePoints(redactMemoryText(text));
  const chars = size(after);
  if (chars <= maxChars) return undefined;
  if (before !== null && chars <= size(before)) return undefined;
  const fmt = (n: number) => n.toLocaleString("en-US");
  if (path === MAIN_MEMORY_RELATIVE_PATH) {
    return `${path} would be ${fmt(chars)}/${fmt(maxChars)} characters, and past that it is cut from your context. Nothing was written. Move area detail into its area file, close finished ## Open lines, or tighten lines, then write again.`;
  }
  const stem = areaStem(path);
  const instruction = stem
    ? areaSplitInstruction(area ?? stem)
    : "Split it by topic into new area files under memories/areas/, each named for what it holds, then write this file again without what moved, dropping nothing that still holds.";
  return `${path} would be ${fmt(chars)} characters; its limit is ${fmt(maxChars)}. Nothing was written. ${instruction}`;
};

export const prepareMemoryWrite = async (
  path: string,
  content: string,
): Promise<{ bytes: Uint8Array; sha: string }> => {
  const bytes = encoder.encode(redactMemoryText(content));
  return { bytes, sha: await memorySha(bytes) };
};

export const prepareMemorySync = async (
  path: string,
  content: string,
): Promise<{ bytes: Uint8Array; sha: string }> => {
  const bytes = encoder.encode(redactMemoryText(content));
  if (bytes.byteLength > MEMORY_SYNC_MAX_BYTES) {
    throw new Error(memorySyncTooLargeMessage(path, bytes.byteLength));
  }
  return { bytes, sha: await memorySha(bytes) };
};

const kib = (bytes: number): string =>
  `${Math.ceil(bytes / 1024).toLocaleString("en-US")} KB`;

export const memorySyncTooLargeMessage = (path: string, bytes: number): string =>
  `${path} is ${kib(bytes)}; memory files over ${kib(MEMORY_SYNC_MAX_BYTES)} don't sync to the cloud or the user's other computers, so it stays on this one.`;

export const memorySyncTooManyMessage = (path: string): string =>
  `${path} wasn't added to the account's memory: it already holds ${MEMORY_SYNC_MAX_FILES.toLocaleString("en-US")} memory files, the most that sync across the user's devices.`;

const residentRank = (path: string): number => (path === MAIN_MEMORY_RELATIVE_PATH ? 0 : 1);

const areasIndexStems = (main: string): Set<string> => {
  const out = new Set<string>();
  for (const section of parseMainMemory(main).sections) {
    if (section.kind !== "areas") continue;
    for (const line of section.lines) {
      const match = line.match(/^\s*[-*]\s+`?(?:areas\/)?([\w.-]+?)\.md`?/u);
      if (match) out.add(match[1]!);
    }
  }
  return out;
};

const memoryNotes = async (
  store: MemoryFileStore,
  path: string,
  text: string,
  role: MemoryClientRole,
): Promise<string[]> => {
  const notes: string[] = [];
  if (path === MAIN_MEMORY_RELATIVE_PATH) {
    const note = mainMemoryCapNote(residentMemoryChars(text));
    if (note) notes.push(note);
    return notes;
  }
  const chars = codePoints(text);
  const max = memoryFileMaxChars(path);
  const fmt = (n: number) => n.toLocaleString("en-US");
  if (chars > max) {
    notes.push(`${path} is ${fmt(chars)}/${fmt(max)} characters, over its limit: a write that grows it will be refused until it is split into sub-topics.`);
  } else if (chars >= max * 0.9) {
    notes.push(`${path} is ${fmt(chars)}/${fmt(max)} characters, near its limit; past it, it gets split into sub-topics.`);
  }
  const stem = areaStem(path);
  if (!stem) return notes;
  const { stems, headText } = await areaView(store);
  const area = memoryAreaOf(stem, stems, headText);
  if (area !== stem) {
    if (!memorySubtopicLines((await headText(area)) ?? "").has(`${stem}.md`)) {
      notes.push(`List it under "${MEMORY_SUBTOPICS_HEADING}" in memories/areas/${area}.md ("- ${stem}.md: what it holds"), or it won't be found.`);
    }
    return notes;
  }
  const listed = memorySubtopicLines(text);
  const children: string[] = [];
  for (const other of [...stems].sort()) {
    if (other === stem || !other.startsWith(`${stem}-`) || listed.has(`${other}.md`)) continue;
    if (memoryAreaOf(other, stems, headText) === stem) children.push(`${other}.md`);
  }
  if (children.length) {
    notes.push(`Not listed under "${MEMORY_SUBTOPICS_HEADING}" here yet: ${children.join(", ")}. Add a line for each ("- <name>.md: what it holds"), or it won't be found.`);
  }
  const main = await store.read(MAIN_MEMORY_RELATIVE_PATH);
  if (!areasIndexStems(main ? decoder.decode(main) : "").has(stem)) {
    notes.push(
      role === "worker"
        ? `areas/${stem}.md is a new area: tell Stella in your report so she lists it in main.md.`
        : `areas/${stem}.md isn't in main.md's "## Areas" yet; add "- ${stem}.md: what it holds" there, or it won't be found.`,
    );
  }
  return notes;
};

const areaView = async (
  store: MemoryFileStore,
): Promise<{ stems: Set<string>; headText: (head: string) => string | undefined }> => {
  const stems = new Set<string>();
  for (const file of await store.list()) {
    const stem = areaStem(file.path);
    if (stem) stems.add(stem);
  }
  const texts = new Map<string, string | undefined>();
  await Promise.all(
    [...stems]
      .filter((stem) => [...stems].some((other) => other !== stem && other.startsWith(`${stem}-`)))
      .map(async (head) => {
        const bytes = await store.read(`${AREAS_PREFIX}${head}.md`);
        texts.set(head, bytes ? decoder.decode(bytes) : undefined);
      }),
  );
  return { stems, headText: (head) => texts.get(head) };
};

export const createMemoryClient = (
  store: MemoryFileStore,
  options: { role?: MemoryClientRole } = {},
): MemoryClient => {
  const role = options.role ?? "orchestrator";
  return {
  read: async (input) => {
    const path = memoryPath(input, "read");
    const bytes = await store.read(path);
    if (bytes === null) return null;
    return {
      text: decoder.decode(bytes),
      sha: visibleSha(await memorySha(bytes)),
    };
  },
  write: async (input, content, options) => {
    const path = memoryPath(input, "write");
    if (typeof content !== "string") {
      throw new Error(`memory.write: content for ${path} must be a string.`);
    }
    if (path === RULES_MEMORY_RELATIVE_PATH) {
      throw new Error(`memory.write: ${RULES_RETIRED_MESSAGE}${role === "worker" ? ` ${MAIN_IS_STELLAS_MESSAGE}` : ""} Nothing was written.`);
    }
    if (role === "worker" && path === MAIN_MEMORY_RELATIVE_PATH) {
      throw new Error(`memory.write: ${MAIN_IS_STELLAS_MESSAGE} Nothing was written.`);
    }
    const expected = expectShaOption(options);
    const changed = (actualSha: string | null) =>
      new Error(
        `memory.write: ${path} changed since that sha was taken (expected ${shortSha(expected ?? null)}, found ${shortSha(actualSha)}). Nothing was written; read it again, reapply the edit, and write with the new sha.`,
      );
    let expectSha = expected;
    const current = await store.read(path);
    const currentSha = current === null ? null : await memorySha(current);
    if (typeof expected === "string" && expected.length < 64) {
      if (currentSha === null || !currentSha.startsWith(expected)) {
        throw changed(currentSha);
      }
      expectSha = currentSha;
    }
    const before = current === null ? null : decoder.decode(current);
    const text = path === MAIN_MEMORY_RELATIVE_PATH ? keepMemoryLayoutMarker(before, content) : content;
    const stem = areaStem(path);
    if (memoryFileLimitError(path, before, text) !== undefined) {
      const area = stem
        ? await areaView(store).then(({ stems, headText }) => memoryAreaOf(stem, stems, headText))
        : undefined;
      throw new Error(`memory.write: ${memoryFileLimitError(path, before, text, area)}`);
    }
    const { bytes, sha } = await prepareMemoryWrite(path, text);
    const outcome = await store.write(path, bytes, sha, expectSha);
    if (!outcome.ok) throw changed(outcome.actualSha);
    const notes = await memoryNotes(store, path, decoder.decode(bytes), role).catch(() => []);
    return {
      sha: visibleSha(sha),
      bytes: bytes.byteLength,
      ...(notes.length ? { note: notes.join(" ") } : {}),
    };
  },
  list: async () =>
    (await store.list())
      .filter((file) => isMemoryPath(file.path))
      .sort((left, right) => residentRank(left.path) - residentRank(right.path) || left.path.localeCompare(right.path))
      .slice(0, MEMORY_LIST_MAX_FILES)
      .map((file) => ({
        path: file.path,
        size: file.size,
        sha: visibleSha(file.sha),
        updatedAt: new Date(file.updatedAt).toISOString(),
      })),
  };
};

export const runMemoryRequest = async (
  client: MemoryClient,
  input: unknown,
): Promise<unknown> => {
  const request =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  switch (request.op) {
    case "read":
      return await client.read(request.path);
    case "write":
      return await client.write(request.path, request.content, request.options);
    case "list":
      return await client.list();
    default:
      throw new Error(
        `memory.${String(request.op ?? "?")} is not a memory method; use memory.read, memory.write or memory.list.`,
      );
  }
};
