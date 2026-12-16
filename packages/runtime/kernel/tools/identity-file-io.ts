import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { forkDelayed } from "@stella/node-shared/shared/effect-timers.js";
import { detectImageMimeTypeFromBytes } from "../shared/image-mime.js";
import {
  type FileSearchAnswer,
  type FileSearchRequest,
  searchFilesInProcess,
} from "./file-search-fallback.js";
import { isolateToolProcessLaunch } from "./process-isolation.js";
import type { ToolContext, ToolProcessIdentity } from "./types.js";
import {
  readWorkspaceFileNoFollow,
  readWorkspaceChunkNoFollow,
  stageWorkspaceChunkNoFollow,
  type WorkspaceFileChunk,
  unlinkWorkspaceFileNoFollow,
  writeWorkspaceBytesNoFollow,
  type ReadBudget,
  type WorkspaceFileIdentity,
} from "./workspace-file-boundary.js";

const ioScript = (): string => fileURLToPath(new URL("./identity-file-io-cli.ts", import.meta.url));

export type FileReadLimit = { maxBytes: number; imageMaxBytes?: number };

export type FileKind = "file" | "directory" | "other";

type IoRequest =
  | { op: "readChunk"; filePath: string; workspaceRoot: string; range: WorkspaceFileChunk; limit: number; ownerCheck: boolean }
  | { op: "stageChunk"; filePath: string; workspaceRoot: string; range: WorkspaceFileChunk; commitAs: string | undefined; ownerCheck: boolean }
  | { op: "read"; filePath: string; workspaceRoot: string; limit: FileReadLimit; ownerCheck: boolean }
  | { op: "write"; filePath: string; workspaceRoot: string; exclusive: boolean; ownerCheck: boolean }
  | { op: "unlink"; filePath: string; workspaceRoot: string; ownerCheck: boolean }
  | { op: "exists"; filePath: string }
  | { op: "stat"; filePath: string }
  | { op: "readdir"; dirPath: string }
  | { op: "search"; search: FileSearchRequest };

type IoAnswer = {
  ok: boolean;
  error?: string;
  code?: string;
  path?: string;
  stat?: WorkspaceFileIdentity;
  exists?: boolean;
  kind?: FileKind;
  entries?: string[];
  search?: FileSearchAnswer;
};

type Frame<T> = T & { id: number; bytes: number };

const HELPER_IDLE_MS = 30_000;
const HELPER_CALL_DEADLINE_MS = 120_000;
const FRAME_HEADER_MAX_BYTES = 4 * 1024 * 1024;
const MAX_LISTED_ENTRIES = 2_000;
const SEARCH_ANSWER_MAX_BYTES = 2 * 1024 * 1024;

const budgetOf = (limit: FileReadLimit): ReadBudget =>
  limit.imageMaxBytes === undefined
    ? limit.maxBytes
    : (head) => (detectImageMimeTypeFromBytes(head) ? limit.imageMaxBytes! : limit.maxBytes);

const identityOf = (stat: WorkspaceFileIdentity): WorkspaceFileIdentity => ({
  dev: stat.dev,
  ino: stat.ino,
  size: stat.size,
  mtimeMs: stat.mtimeMs,
  ctimeMs: stat.ctimeMs,
});

const kindOf = (stat: { isFile(): boolean; isDirectory(): boolean }): FileKind =>
  stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other";

const isInside = (candidate: string, root: string): boolean => {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

/** The no-follow walk opens through /proc/self/fd; an error names the path the tool was given instead. */
const withRequestedPath = <T>(filePath: string, run: () => Promise<T>): Promise<T> =>
  run().catch((error: unknown) => {
    if (error instanceof Error) error.message = error.message.replace(/\/proc\/self\/fd\/\d+\/[^'"\s]*/gu, filePath);
    throw error;
  });

export const taskIoIdentity = (context: ToolContext | undefined): ToolProcessIdentity | null => {
  const identity = context?.toolProcessIdentity;
  if (!identity) return null;
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const gid = typeof process.getgid === "function" ? process.getgid() : undefined;
  if (uid === identity.uid && gid === identity.gid) return null;
  return identity;
};

export const taskChildEnv = (identity: ToolProcessIdentity): Record<string, string> => ({
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: identity.home,
});

class ChunkQueue {
  private chunks: Buffer[] = [];
  private head = 0;
  length = 0;
  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.length += chunk.length;
  }
  indexOfNewline(): number {
    let offset = 0;
    for (let index = 0; index < this.chunks.length; index += 1) {
      const chunk = this.chunks[index]!;
      const start = index === 0 ? this.head : 0;
      const found = chunk.indexOf(10, start);
      if (found >= 0) return offset + found - start;
      offset += chunk.length - start;
    }
    return -1;
  }
  take(count: number): Buffer {
    const out = Buffer.allocUnsafe(count);
    let filled = 0;
    while (filled < count) {
      const chunk = this.chunks[0]!;
      const available = chunk.length - this.head;
      const used = Math.min(available, count - filled);
      chunk.copy(out, filled, this.head, this.head + used);
      filled += used;
      this.head += used;
      if (this.head === chunk.length) {
        chunk.fill(0);
        this.chunks.shift();
        this.head = 0;
      }
    }
    this.length -= count;
    return out;
  }
  clear(): void {
    for (const chunk of this.chunks) chunk.fill(0);
    this.chunks = [];
    this.head = 0;
    this.length = 0;
  }
}

type Pending = {
  resolve: (value: { answer: IoAnswer; body: Buffer }) => void;
  reject: (error: Error) => void;
  maxBodyBytes: number;
  /** Cancels the call's deadline. */
  deadline: () => void;
};

type Helper = {
  call: (request: IoRequest, options: { input?: Uint8Array; maxBodyBytes?: number }) => Promise<{ answer: IoAnswer; body: Buffer }>;
};

const helpers = new Map<string, Helper>();

const refHandles = (child: ChildProcessWithoutNullStreams, held: boolean): void => {
  for (const handle of [child, child.stdin, child.stdout, child.stderr] as Array<{ ref?: () => void; unref?: () => void }>) {
    if (held) handle.ref?.();
    else handle.unref?.();
  }
};

const startHelper = (key: string, identity: ToolProcessIdentity): Helper => {
  const launch = isolateToolProcessLaunch({
    command: process.execPath,
    commandArgs: [ioScript()],
    identity,
  });
  const child = spawn(launch.command, launch.args, {
    cwd: "/",
    env: { ...taskChildEnv(identity), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    stdio: ["pipe", "pipe", "pipe"],
    ...(launch.nativeIdentity ? { uid: launch.nativeIdentity.uid, gid: launch.nativeIdentity.gid } : {}),
  });
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let ended = false;
  let stderr = "";
  const buffered = new ChunkQueue();
  let frame: { header: Frame<IoAnswer> } | null = null;
  let idle: (() => void) | null = null;

  const finish = (reason: string): void => {
    if (ended) return;
    ended = true;
    if (helpers.get(key) === helper) helpers.delete(key);
    idle?.();
    buffered.clear();
    const error = new Error(reason);
    for (const waiting of pending.values()) {
      waiting.deadline();
      waiting.reject(error);
    }
    pending.clear();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  const settleIdle = (): void => {
    if (ended) return;
    idle?.();
    idle = null;
    if (pending.size > 0) {
      refHandles(child, true);
      return;
    }
    refHandles(child, false);
    idle = forkDelayed(HELPER_IDLE_MS, () => {
      if (pending.size === 0) {
        if (helpers.get(key) === helper) helpers.delete(key);
        child.stdin.end();
      }
    });
  };

  child.stdout.on("data", (chunk: Buffer) => {
    if (ended) return;
    buffered.push(chunk);
    for (;;) {
      if (!frame) {
        const newline = buffered.indexOfNewline();
        if (newline < 0 ? buffered.length > FRAME_HEADER_MAX_BYTES : newline + 1 > FRAME_HEADER_MAX_BYTES) {
          finish("The file helper sent an answer that is too large.");
          return;
        }
        if (newline < 0) return;
        // The helper runs as the task, so its answers are checked before anything here relies on them.
        let header: Frame<IoAnswer> | null = null;
        try {
          const parsed: unknown = JSON.parse(buffered.take(newline + 1).subarray(0, newline).toString("utf8"));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) header = parsed as Frame<IoAnswer>;
        } catch {
          header = null;
        }
        if (!header || typeof header.ok !== "boolean" || !Number.isSafeInteger(header.id)) {
          finish("The file helper sent an unreadable answer.");
          return;
        }
        const waiting = pending.get(header.id);
        if (!waiting || !Number.isSafeInteger(header.bytes) || header.bytes < 0 || header.bytes > waiting.maxBodyBytes) {
          // A helper answering past what was asked is not trusted with the rest.
          finish("The file helper sent more than the request allows.");
          return;
        }
        frame = { header };
      }
      if (buffered.length < frame.header.bytes) return;
      const { header } = frame;
      const body = buffered.take(header.bytes);
      frame = null;
      const waiting = pending.get(header.id)!;
      pending.delete(header.id);
      waiting.deadline();
      if (header.ok === true) {
        waiting.resolve({ answer: header, body });
      } else {
        body.fill(0);
        const error = new Error(typeof header.error === "string" ? header.error : "The file helper failed.");
        if (typeof header.code === "string") (error as NodeJS.ErrnoException).code = header.code;
        waiting.reject(error);
      }
      settleIdle();
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString()}`.slice(-4_000);
  });
  child.stdin.on("error", () => undefined);
  child.once("error", (error) => finish(`The file helper didn't start: ${error.message}`));
  child.once("close", (code, signal) =>
    finish(stderr.trim() || `The file helper exited ${code ?? signal ?? "unexpectedly"}.`),
  );

  const helper: Helper = {
    call: (request, options) =>
      new Promise((resolve, reject) => {
        if (ended) {
          reject(new Error("The file helper has exited."));
          return;
        }
        const id = nextId++;
        const deadline = forkDelayed(HELPER_CALL_DEADLINE_MS, () =>
          finish(`The file helper didn't answer within ${HELPER_CALL_DEADLINE_MS / 1000} s, so it was stopped.`),
        );
        pending.set(id, { resolve, reject, maxBodyBytes: options.maxBodyBytes ?? 0, deadline });
        settleIdle();
        const input = options.input ? Buffer.from(options.input) : Buffer.alloc(0);
        child.stdin.write(Buffer.concat([Buffer.from(`${JSON.stringify({ id, bytes: input.length, ...request })}\n`), input]));
        input.fill(0);
      }),
  };
  settleIdle();
  return helper;
};

const runAsIdentity = async (
  identity: ToolProcessIdentity,
  request: IoRequest,
  options: { input?: Uint8Array; maxBodyBytes?: number } = {},
): Promise<{ answer: IoAnswer; body: Buffer }> => {
  const key = `${identity.uid}:${identity.gid}:${identity.home}`;
  let helper = helpers.get(key);
  if (!helper) {
    helper = startHelper(key, identity);
    helpers.set(key, helper);
  }
  return await helper.call(request, options);
};

export type ScopedFileRead = { path: string; bytes: Buffer; stat: WorkspaceFileIdentity };

export type ScopedFileAccess = Readonly<{
  root: string;
  readChunk: (filePath: string, range: WorkspaceFileChunk, limit: number) => Promise<{ bytes: Buffer; stat: WorkspaceFileIdentity }>;
  stageChunk: (filePath: string, range: WorkspaceFileChunk, bytes: Uint8Array, commitAs?: string) => Promise<WorkspaceFileIdentity>;
  read: (filePath: string, limit: FileReadLimit) => Promise<ScopedFileRead>;
  write: (filePath: string, content: string | Uint8Array, options?: { exclusive?: boolean }) => Promise<string>;
  unlink: (filePath: string) => Promise<string>;
  exists: (filePath: string) => Promise<boolean>;
}>;

export const scopedFileAccess = (context: ToolContext | undefined): ScopedFileAccess | null => {
  const root = context?.toolWorkspaceRoot?.trim();
  if (!root) return null;
  const identity = context?.toolProcessIdentity;
  const childIdentity = taskIoIdentity(context);
  const ownerCheck = (filePath: string): boolean =>
    Boolean(identity) && !(context?.toolIdentityWriteRoots ?? []).some((folder) => isInside(filePath, folder));
  const ownerFor = (filePath: string) =>
    identity && ownerCheck(filePath) ? { owner: { uid: identity.uid, gid: identity.gid } } : {};

  const chunks: Pick<ScopedFileAccess, "readChunk" | "stageChunk"> = {
    readChunk: (filePath, range, limit) => withRequestedPath(filePath, async () => {
      if (!childIdentity) {
        const { bytes, stat } = await readWorkspaceChunkNoFollow(filePath, root, range, limit, ownerFor(filePath));
        return { bytes, stat: identityOf(stat) };
      }
      const { answer, body } = await runAsIdentity(
        childIdentity,
        { op: "readChunk", filePath, workspaceRoot: root, range, limit, ownerCheck: ownerCheck(filePath) },
        { maxBodyBytes: limit },
      );
      return { bytes: body, stat: answer.stat! };
    }),
    stageChunk: (filePath, range, bytes, commitAs) => withRequestedPath(filePath, async () => {
      if (!childIdentity) {
        return identityOf(await stageWorkspaceChunkNoFollow(filePath, root, range, bytes, commitAs, ownerFor(filePath)));
      }
      const { answer } = await runAsIdentity(
        childIdentity,
        { op: "stageChunk", filePath, workspaceRoot: root, range, commitAs, ownerCheck: ownerCheck(filePath) },
        { input: bytes },
      );
      return answer.stat!;
    }),
  };
  if (childIdentity) {
    return {
      root,
      ...chunks,
      read: (filePath, limit) =>
        withRequestedPath(filePath, async () => {
          const { answer, body } = await runAsIdentity(
            childIdentity,
            { op: "read", filePath, workspaceRoot: root, limit, ownerCheck: ownerCheck(filePath) },
            { maxBodyBytes: Math.max(limit.maxBytes, limit.imageMaxBytes ?? 0) },
          );
          return { path: answer.path ?? filePath, bytes: body, stat: answer.stat! };
        }),
      write: (filePath, content, options = {}) =>
        withRequestedPath(filePath, async () => {
          const { answer } = await runAsIdentity(
            childIdentity,
            {
              op: "write",
              filePath,
              workspaceRoot: root,
              exclusive: Boolean(options.exclusive),
              ownerCheck: ownerCheck(filePath),
            },
            { input: typeof content === "string" ? Buffer.from(content, "utf8") : content },
          );
          return answer.path ?? filePath;
        }),
      unlink: (filePath) =>
        withRequestedPath(filePath, async () => {
          const { answer } = await runAsIdentity(childIdentity, {
            op: "unlink",
            filePath,
            workspaceRoot: root,
            ownerCheck: ownerCheck(filePath),
          });
          return answer.path ?? filePath;
        }),
      exists: async (filePath) => (await runAsIdentity(childIdentity, { op: "exists", filePath })).answer.exists === true,
    };
  }

  return {
    root,
    ...chunks,
    read: (filePath, limit) =>
      withRequestedPath(filePath, async () => {
        const opened = await readWorkspaceFileNoFollow(filePath, root, budgetOf(limit), ownerFor(filePath));
        return { path: opened.path, bytes: opened.bytes, stat: identityOf(opened.stat) };
      }),
    write: (filePath, content, options = {}) =>
      withRequestedPath(filePath, () =>
        writeWorkspaceBytesNoFollow(filePath, root, typeof content === "string" ? Buffer.from(content, "utf8") : content, {
          ...(options.exclusive ? { exclusive: true } : {}),
          ...ownerFor(filePath),
        }),
      ),
    unlink: (filePath) => withRequestedPath(filePath, () => unlinkWorkspaceFileNoFollow(filePath, root, ownerFor(filePath))),
    exists: async (filePath) => await fs.lstat(filePath).then(() => true, () => false),
  };
};

export const SCOPED_FILE_MAX_BYTES = 16 * 1024 * 1024;

export const scopedFileReader = (
  context: ToolContext | undefined,
): ((filePath: string) => Promise<Buffer>) | undefined => {
  const access = scopedFileAccess(context);
  return access
    ? async (filePath) => (await access.read(filePath, { maxBytes: SCOPED_FILE_MAX_BYTES })).bytes
    : undefined;
};

export const statAsTask = async (context: ToolContext | undefined, filePath: string): Promise<FileKind | null> => {
  const identity = taskIoIdentity(context);
  if (!identity) return await fs.stat(filePath).then(kindOf, () => null);
  return await runAsIdentity(identity, { op: "stat", filePath }).then(
    ({ answer }) => answer.kind ?? null,
    () => null,
  );
};

export const listDirectoryAsTask = async (context: ToolContext | undefined, dirPath: string): Promise<string[]> => {
  const identity = taskIoIdentity(context);
  if (!identity) return await fs.readdir(dirPath).catch(() => []);
  return await runAsIdentity(identity, { op: "readdir", dirPath }).then(
    ({ answer }) => answer.entries ?? [],
    () => [],
  );
};

export const searchFilesAsTask = async (
  context: ToolContext | undefined,
  search: FileSearchRequest,
): Promise<FileSearchAnswer> => {
  const identity = taskIoIdentity(context);
  if (!identity) return await searchFilesInProcess(search);
  const { answer } = await runAsIdentity(identity, { op: "search", search });
  return answer.search ?? { error: "The search didn't answer." };
};

const answerFor = async (request: IoRequest, input: Buffer): Promise<{ answer: IoAnswer; body?: Buffer }> => {
  const self = { uid: process.getuid!(), gid: process.getgid!() };
  switch (request.op) {
    case "readChunk": {
      const { bytes, stat } = await readWorkspaceChunkNoFollow(
        request.filePath, request.workspaceRoot, request.range, request.limit, request.ownerCheck ? { owner: self } : {},
      );
      return { answer: { ok: true, stat: identityOf(stat) }, body: bytes };
    }
    case "stageChunk": {
      const stat = await stageWorkspaceChunkNoFollow(
        request.filePath, request.workspaceRoot, request.range, input, request.commitAs, request.ownerCheck ? { owner: self } : {},
      );
      return { answer: { ok: true, stat: identityOf(stat) } };
    }
    case "read": {
      const opened = await readWorkspaceFileNoFollow(
        request.filePath,
        request.workspaceRoot,
        budgetOf(request.limit),
        request.ownerCheck ? { owner: self } : {},
      );
      return { answer: { ok: true, path: opened.path, stat: identityOf(opened.stat) }, body: opened.bytes };
    }
    case "write": {
      const written = await writeWorkspaceBytesNoFollow(request.filePath, request.workspaceRoot, input, {
        ...(request.exclusive ? { exclusive: true } : {}),
        ...(request.ownerCheck ? { owner: self } : {}),
      });
      return { answer: { ok: true, path: written } };
    }
    case "unlink": {
      const removed = await unlinkWorkspaceFileNoFollow(
        request.filePath,
        request.workspaceRoot,
        request.ownerCheck ? { owner: self } : {},
      );
      return { answer: { ok: true, path: removed } };
    }
    case "exists":
      return { answer: { ok: true, exists: await fs.lstat(request.filePath).then(() => true, () => false) } };
    case "stat":
      return { answer: { ok: true, kind: kindOf(await fs.stat(request.filePath)) } };
    case "readdir":
      return { answer: { ok: true, entries: (await fs.readdir(request.dirPath)).slice(0, MAX_LISTED_ENTRIES) } };
    case "search": {
      const searched = await searchFilesInProcess(request.search);
      if ("results" in searched) {
        let size = 0;
        const kept: string[] = [];
        for (const line of searched.results) {
          size += Buffer.byteLength(JSON.stringify(line)) + 1;
          if (size > SEARCH_ANSWER_MAX_BYTES) break;
          kept.push(line);
        }
        return { answer: { ok: true, search: { results: kept } } };
      }
      return { answer: { ok: true, search: searched } };
    }
  }
};

export const runIdentityFileIoCli = async (): Promise<void> => {
  const buffered = new ChunkQueue();
  let header: Frame<IoRequest> | null = null;
  let running = 0;
  let inputEnded = false;
  const send = (answer: Frame<IoAnswer>, body?: Buffer): void => {
    const out = Buffer.concat([Buffer.from(`${JSON.stringify(answer)}\n`), body ?? Buffer.alloc(0)]);
    process.stdout.write(out);
    body?.fill(0);
  };
  const exitWhenDone = (): void => {
    if (inputEnded && running === 0) process.stdout.end(() => process.exit(0));
  };
  const serve = async (request: Frame<IoRequest>, input: Buffer): Promise<void> => {
    running += 1;
    try {
      const { answer, body } = await answerFor(request, input);
      send({ ...answer, id: request.id, bytes: body?.length ?? 0 }, body);
    } catch (error) {
      const failure = error as NodeJS.ErrnoException;
      send({
        ok: false,
        id: request.id,
        bytes: 0,
        error: failure?.message ?? String(error),
        ...(failure?.code ? { code: failure.code } : {}),
      });
    } finally {
      input.fill(0);
      running -= 1;
      exitWhenDone();
    }
  };
  process.stdin.on("data", (chunk: Buffer) => {
    buffered.push(chunk);
    for (;;) {
      if (!header) {
        const newline = buffered.indexOfNewline();
        if (newline < 0) return;
        header = JSON.parse(buffered.take(newline + 1).subarray(0, newline).toString("utf8")) as Frame<IoRequest>;
      }
      if (buffered.length < header.bytes) return;
      const input = buffered.take(header.bytes);
      const request = header;
      header = null;
      void serve(request, input);
    }
  });
  process.stdin.on("end", () => {
    inputEnded = true;
    exitWhenDone();
  });
};