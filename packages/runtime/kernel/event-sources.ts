import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, promises as fsp, statSync, watch, type FSWatcher } from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  COMPUTER_EVENT_SOURCES,
  type CommandEventSource,
  type ComputerEventSource,
  type FileEventSource,
  type McpEventSource,
  type StreamEventSource,
  type WatchEvent,
} from "@stella/contracts/schedule-triggers";

import { stopConnectorBridgeProcess } from "./connectors/process-registry.js";

/** Synchronous Effect timeout helper using the already-loaded Effect runtime (no lazy-import microtask hop). */
const startTimeout = (ms: number, fn: () => void): (() => void) => {
  let canceled = false;
  const fiber = Effect.runFork(
    Effect.sleep(Math.max(0, ms)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (!canceled) fn();
        }),
      ),
    ),
  );
  return () => {
    if (canceled) return;
    canceled = true;
    Effect.runFork(Fiber.interrupt(fiber));
  };
};

export type EventSourceHandlers = {
  /** One event. Never throws back into the source. */
  onEvent: (event: WatchEvent) => void;
  /** The source is failing and keeps retrying on its own: one short reason a person can read, once per failure streak (not once per retry). */
  onError: (message: string) => void;
  /** The source is healthy again after an onError (or connected for the first time). */
  onReady?: () => void;
  /** Where the source is now (an MCP event cursor, an SSE Last-Event-ID), to hand back as `cursor` after a restart so nothing is replayed or missed. */
  onCursor?: (cursor: string) => void;
};

export type EventSourceOptions = {
  /** From an earlier onCursor. */
  cursor?: string;
  /** Root the connector layer uses to find configured MCP servers and their credentials. */
  stellaAppDir: string;
};

export type RunningEventSource = { stop: () => Promise<void> };

const COMMAND_LINE_MAX_CHARS = 64 * 1024;
const STREAM_LINE_MAX_CHARS = 1024 * 1024;
const STDERR_TAIL_CHARS = 2_000;
const COMMAND_READY_AFTER_MS = 3_000;
const COMMAND_STABLE_AFTER_MS = 60_000;
const FILE_COALESCE_MS = 300;
const FILE_COALESCE_MAX_MS = 2_000;
const FILE_MAX_CHANGES = 1_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 60_000;
const SLOW_RETRY_MIN_MS = 60_000;
const SLOW_RETRY_MAX_MS = 15 * 60_000;
const POSIX = process.platform !== "win32";

const callSafely = (run: () => void) => {
  try {
    run();
  } catch {
  }
};

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export type SourceHealth = {
  ok: () => void;
  fail: (message: string) => void;
  event: (event: WatchEvent) => void;
  cursor: (cursor: string) => void;
};

/** Collapses retries into one onError per failure streak and one onReady per recovery. */
export const createSourceHealth = (handlers: EventSourceHandlers): SourceHealth => {
  let state: "starting" | "ready" | "failing" = "starting";
  return {
    ok: () => {
      if (state === "ready") return;
      state = "ready";
      callSafely(() => handlers.onReady?.());
    },
    fail: (message) => {
      if (state === "failing") return;
      state = "failing";
      callSafely(() => handlers.onError(message));
    },
    event: (event) => callSafely(() => handlers.onEvent(event)),
    cursor: (cursor) => callSafely(() => handlers.onCursor?.(cursor)),
  };
};

export const createBackoff = (minMs = RETRY_MIN_MS, maxMs = RETRY_MAX_MS) => {
  let nextMs = minMs;
  return {
    next: () => {
      const delay = nextMs;
      nextMs = Math.min(maxMs, nextMs * 2);
      return delay;
    },
    reset: () => {
      nextMs = minMs;
    },
  };
};

export const createSlowBackoff = () => createBackoff(SLOW_RETRY_MIN_MS, SLOW_RETRY_MAX_MS);

/** Resolves after `ms`, or at once when `signal` aborts. */
export const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      cancel();
      signal.removeEventListener("abort", done);
      resolve();
    };
    const cancel = startTimeout(ms, done);
    signal.addEventListener("abort", done, { once: true });
  });

/** Resolves once `signal` aborts. */
const untilAborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });

/** Runs `fn` every `ms` until the returned function is called. */
export const every = (ms: number, fn: () => void): (() => void) => {
  let stopped = false;
  const fiber = Effect.runFork(
    Effect.sleep(ms).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (!stopped) fn();
        }),
      ),
      Effect.forever,
    ),
  );
  return () => {
    if (stopped) return;
    stopped = true;
    Effect.runFork(Fiber.interrupt(fiber));
  };
};

/**
 * Holds a source open in a fiber of its own. Stopping interrupts the fiber, which aborts the signal the body
 * holds, and resolves once the body has returned: its processes, sockets, watchers and timers are gone by then.
 */
export const holdOpen = (body: (signal: AbortSignal) => Promise<void>): RunningEventSource => {
  let finished: Promise<void> = Promise.resolve();
  const fiber = Effect.runFork(
    Effect.tryPromise((signal) => {
      finished = body(signal);
      return finished;
    }).pipe(Effect.ignore),
  );
  return {
    stop: async () => {
      await Effect.runPromise(Fiber.interrupt(fiber));
      await finished;
    },
  };
};

/**
 * Runs `body` under a signal of its own, which aborts when `end` is called or when `outer` aborts.
 * Settles as the body does.
 */
export const abortScope = async <A>(
  outer: AbortSignal,
  body: (signal: AbortSignal, end: () => void) => Promise<A>,
): Promise<A> => {
  let result: Promise<A> | undefined;
  let ended = false;
  let fiber: Fiber.Fiber<void, never> | undefined;
  const end = () => {
    ended = true;
    if (fiber) Effect.runFork(Fiber.interrupt(fiber));
  };
  fiber = Effect.runFork(
    Effect.tryPromise((signal) => {
      result = body(signal, end);
      return result;
    }).pipe(Effect.ignore),
  );
  if (ended || outer.aborted) end();
  outer.addEventListener("abort", end, { once: true });
  try {
    await Effect.runPromise(Fiber.await(fiber));
    if (!result) throw new Error("Stopped before it started.");
    return await result;
  } finally {
    outer.removeEventListener("abort", end);
  }
};

export const parseEventData = (text: string): unknown => {
  const trimmed = text.trim();
  if (!trimmed) return text;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return text;
  }
};

export const makeWatchEvent = (
  source: WatchEvent["source"],
  data: unknown,
  extra: { id?: string; name?: string } = {},
): WatchEvent => ({
  source,
  id: extra.id || randomUUID(),
  receivedAt: Date.now(),
  data,
  ...(extra.name ? { name: extra.name } : {}),
});

/** Splits text into lines (LF or CRLF); a line longer than `maxChars` is truncated and its rest dropped. */
export const createLineSplitter = (onLine: (line: string) => void, maxChars: number) => {
  let buffer = "";
  let skipping = false;
  const emit = (line: string) => {
    const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
    onLine(trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed);
  };
  return {
    write: (text: string) => {
      buffer += text;
      let start = 0;
      for (let index = buffer.indexOf("\n"); index !== -1; index = buffer.indexOf("\n", start)) {
        const line = buffer.slice(start, index);
        start = index + 1;
        if (skipping) {
          skipping = false;
          continue;
        }
        emit(line);
      }
      buffer = buffer.slice(start);
      if (buffer.length > maxChars) {
        if (!skipping) emit(buffer);
        skipping = true;
        buffer = "";
      }
    },
    end: () => {
      if (buffer && !skipping) emit(buffer);
      buffer = "";
      skipping = false;
    },
  };
};

export type SseMessage = { event?: string; data: string; id?: string };

/** A line-fed Server-Sent Events parser (WHATWG event-stream rules). */
export const createSseParser = (handlers: {
  onMessage: (message: SseMessage) => void;
  onId?: (id: string) => void;
  onRetry?: (ms: number) => void;
}) => {
  let data: string[] = [];
  let event: string | undefined;
  let id: string | undefined;
  return (line: string) => {
    if (line === "") {
      if (id !== undefined) handlers.onId?.(id);
      if (data.length > 0) {
        handlers.onMessage({
          data: data.join("\n"),
          ...(event ? { event } : {}),
          ...(id !== undefined ? { id } : {}),
        });
      }
      data = [];
      event = undefined;
      id = undefined;
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
    else if (field === "event") event = value;
    else if (field === "id" && !value.includes("\0")) id = value;
    else if (field === "retry" && /^\d+$/u.test(value)) handlers.onRetry?.(Number(value));
  };
};

const expandHome = (value: string): string =>
  value === "~" ? os.homedir() : value.startsWith("~/") || value.startsWith("~\\") ? path.join(os.homedir(), value.slice(2)) : value;

const tailText = (text: string, max = 300): string => {
  const trimmed = text.trim();
  return trimmed.length > max ? `…${trimmed.slice(-max)}` : trimmed;
};

const startCommandSource = (source: CommandEventSource, health: SourceHealth): RunningEventSource =>
  holdOpen((signal) => runCommandSource(source, health, signal));

const runCommandSource = async (source: CommandEventSource, health: SourceHealth, signal: AbortSignal): Promise<void> => {
  const backoff = createBackoff();
  const cwd = source.cwd ? expandHome(source.cwd) : undefined;
  let current: { pid: number | undefined; exited: boolean } | null = null;

  const killGroupRemnants = (pid: number | undefined) => {
    if (!POSIX || !pid) return;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
    }
  };

  const runOnce = () =>
    new Promise<{ code: number | null; exitSignal: string | null; spawnError?: Error; ranMs: number; stderr: string }>(
      (resolve) => {
        const startedAt = Date.now();
        let stderr = "";
        let settled = false;
        let exitCode: number | null = null;
        let exitSignal: string | null = null;
        const child = spawn(source.command, {
          shell: true,
          cwd,
          env: process.env,
          stdio: ["ignore", "pipe", "pipe"],
          detached: POSIX,
          windowsHide: true,
        });
        const run = { pid: child.pid, exited: false };
        current = run;
        const decoder = new StringDecoder("utf8");
        const cancelReady = startTimeout(COMMAND_READY_AFTER_MS, () => {
          if (!run.exited) health.ok();
        });
        const lines = createLineSplitter((line) => {
          if (!line.trim()) return;
          cancelReady();
          health.ok();
          health.event(makeWatchEvent("command", parseEventData(line)));
        }, COMMAND_LINE_MAX_CHARS);
        let cancelCloseFallback: (() => void) | undefined;
        const finish = (spawnError?: Error) => {
          if (settled) return;
          settled = true;
          cancelReady();
          cancelCloseFallback?.();
          run.exited = true;
          lines.write(decoder.end());
          lines.end();
          if (current === run) current = null;
          resolve({ code: exitCode, exitSignal, ranMs: Date.now() - startedAt, stderr, ...(spawnError ? { spawnError } : {}) });
        };
        child.stdout.on("data", (chunk: Buffer) => lines.write(decoder.write(chunk)));
        child.stderr.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
        });
        child.on("error", (error) => {
          if (!child.pid) finish(error);
        });
        child.on("exit", (code, exitedBy) => {
          exitCode = code;
          exitSignal = exitedBy;
          run.exited = true;
          killGroupRemnants(child.pid);
          cancelCloseFallback = startTimeout(2_000, () => {
            child.stdout.destroy();
            child.stderr.destroy();
            finish();
          });
        });
        child.on("close", () => finish());
      },
    );

  let stopping: Promise<unknown> | undefined;
  const stopRunning = () => {
    const run = current;
    if (run?.pid && !run.exited) {
      stopping = stopConnectorBridgeProcess(
        { pid: run.pid, ownChild: true },
        { processGroup: POSIX, reason: "stopping a watch's event command" },
      );
    }
  };
  signal.addEventListener("abort", stopRunning, { once: true });

  while (!signal.aborted) {
    const result = await runOnce();
    if (signal.aborted) break;
    if (result.ranMs >= COMMAND_STABLE_AFTER_MS) backoff.reset();
    const stderr = tailText(result.stderr);
    if (result.spawnError) {
      health.fail(`The command couldn't start: ${result.spawnError.message}`);
    } else if (result.code !== 0) {
      const how = result.code !== null ? `status ${result.code}` : `signal ${result.exitSignal ?? "unknown"}`;
      health.fail(`The command exited with ${how}${stderr ? `: ${stderr}` : "."}`);
    }
    await sleep(backoff.next(), signal);
  }
  await stopping;
};

const isDirectorySync = (target: string): boolean => {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
};

type FileChange = { type: "change" | "rename"; file: string; exists: boolean };

type DirChangeListener = (type: "change" | "rename", relative: string) => void;
type SharedDirWatcher = {
  key: string;
  watcher: FSWatcher;
  dirListeners: Set<DirChangeListener>;
  fileListeners: Map<string, Set<DirChangeListener>>;
  errorListeners: Set<(error: unknown) => void>;
  closed: boolean;
};

const sharedDirWatchers = new Map<string, SharedDirWatcher>();

const closeSharedDirWatcher = (entry: SharedDirWatcher) => {
  if (entry.closed) return;
  entry.closed = true;
  if (sharedDirWatchers.get(entry.key) === entry) {
    sharedDirWatchers.delete(entry.key);
  }
  try {
    entry.watcher.close();
  } catch {
  }
};

const acquireSharedDirWatcher = (
  root: string,
  recursive: boolean,
  fileName: string | null,
  onChange: DirChangeListener,
  onError: (error: unknown) => void,
): (() => void) => {
  const key = `${recursive ? "R:" : "F:"}${root}`;
  let entry = sharedDirWatchers.get(key);
  if (!entry || entry.closed) {
    let watcher: FSWatcher;
    try {
      watcher = watch(root, { recursive, persistent: true });
    } catch (error) {
      if (!recursive || (error as NodeJS.ErrnoException).code !== "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM") throw error;
      watcher = watch(root, { persistent: true });
    }
    entry = {
      key,
      watcher,
      dirListeners: new Set(),
      fileListeners: new Map(),
      errorListeners: new Set(),
      closed: false,
    };
    const owned = entry;
    watcher.on("error", (error) => {
      const listeners = [...owned.errorListeners];
      owned.dirListeners.clear();
      owned.fileListeners.clear();
      owned.errorListeners.clear();
      closeSharedDirWatcher(owned);
      for (const listener of listeners) listener(error);
    });
    watcher.on("change", (type, filename) => {
      const relative = filename === null || filename === undefined ? "" : String(filename);
      const changeType = type as "change" | "rename";
      if (owned.dirListeners.size > 0) {
        for (const listener of owned.dirListeners) listener(changeType, relative);
      }
      if (relative && owned.fileListeners.size > 0) {
        const matched = owned.fileListeners.get(relative);
        if (matched) {
          for (const listener of matched) listener(changeType, relative);
        }
      }
    });
    sharedDirWatchers.set(key, entry);
  }
  const bound = entry;
  bound.errorListeners.add(onError);
  if (fileName === null) {
    bound.dirListeners.add(onChange);
  } else {
    let bucket = bound.fileListeners.get(fileName);
    if (!bucket) {
      bucket = new Set();
      bound.fileListeners.set(fileName, bucket);
    }
    bucket.add(onChange);
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    bound.errorListeners.delete(onError);
    if (fileName === null) {
      bound.dirListeners.delete(onChange);
    } else {
      const bucket = bound.fileListeners.get(fileName);
      if (bucket) {
        bucket.delete(onChange);
        if (bucket.size === 0) bound.fileListeners.delete(fileName);
      }
    }
    if (bound.dirListeners.size === 0 && bound.fileListeners.size === 0) {
      closeSharedDirWatcher(bound);
    }
  };
};

const startFileSource = (source: FileEventSource, health: SourceHealth): RunningEventSource =>
  holdOpen((signal) => runFileSource(source, health, signal));

const runFileSource = async (source: FileEventSource, health: SourceHealth, signal: AbortSignal): Promise<void> => {
  const backoff = createBackoff();
  const target = path.resolve(expandHome(source.path));

  const watchOnce = (isDirectory: boolean) =>
    new Promise<{ failure?: string; rewatch?: boolean }>((resolve) => {
      const root = isDirectory ? target : path.dirname(target);
      const name = path.basename(target);
      const pending = new Map<string, "change" | "rename">();
      let cancelFlush: (() => void) | undefined;
      let firstPendingAt = 0;
      let releaseWatcher: (() => void) | undefined;
      let finished = false;

      const finish = (outcome: { failure?: string; rewatch?: boolean }) => {
        if (finished) return;
        finished = true;
        cancelFlush?.();
        cancelFlush = undefined;
        signal.removeEventListener("abort", onAbort);
        releaseWatcher?.();
        releaseWatcher = undefined;
        resolve(outcome);
      };
      const onAbort = () => finish({});

      const flush = () => {
        cancelFlush = undefined;
        const changes: FileChange[] = [...pending].slice(0, FILE_MAX_CHANGES).map(([file, type]) => ({
          type,
          file,
          exists: existsSync(file),
        }));
        pending.clear();
        if (changes.length > 0) {
          health.event(makeWatchEvent("file", { path: target, changes }));
        }
        if (!existsSync(root)) finish({ failure: `${root} was removed.` });
        else if (!isDirectory && isDirectorySync(target)) finish({ rewatch: true });
      };

      const onChange: DirChangeListener = (type, relative) => {
        if (finished) return;
        const file = isDirectory ? path.join(root, relative) : target;
        pending.set(file, pending.get(file) === "rename" ? "rename" : type);
        const now = Date.now();
        if (cancelFlush === undefined) firstPendingAt = now;
        cancelFlush?.();
        if (now - firstPendingAt >= FILE_COALESCE_MAX_MS) {
          flush();
          return;
        }
        cancelFlush = startTimeout(FILE_COALESCE_MS, flush);
      };

      const onError = (error: unknown) => {
        finish({ failure: `Watching ${target} failed: ${errorMessage(error)}` });
      };

      if (signal.aborted) {
        resolve({});
        return;
      }
      try {
        releaseWatcher = acquireSharedDirWatcher(root, isDirectory, isDirectory ? null : name, onChange, onError);
      } catch (error) {
        resolve({ failure: `Can't watch ${target}: ${errorMessage(error)}` });
        return;
      }
      if (signal.aborted) {
        finish({});
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      health.ok();
      backoff.reset();
    });

  while (!signal.aborted) {
    let isDirectory = false;
    try {
      isDirectory = (await fsp.stat(target)).isDirectory();
    } catch (error) {
      if (signal.aborted) break;
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" || !isDirectorySync(path.dirname(target))) {
        health.fail(code === "ENOENT" ? `${target} doesn't exist yet.` : `Can't read ${target}: ${errorMessage(error)}`);
        await sleep(backoff.next(), signal);
        continue;
      }
    }
    if (signal.aborted) break;
    const outcome = await watchOnce(isDirectory);
    if (signal.aborted) break;
    if (outcome.rewatch) continue;
    if (outcome.failure) health.fail(outcome.failure);
    await sleep(backoff.next(), signal);
  }
};

const startHttpStreamSource = (
  source: StreamEventSource,
  health: SourceHealth,
  options: EventSourceOptions,
): RunningEventSource => holdOpen((signal) => runHttpStreamSource(source, health, options, signal));

const runHttpStreamSource = async (
  source: StreamEventSource,
  health: SourceHealth,
  options: EventSourceOptions,
  signal: AbortSignal,
): Promise<void> => {
  const backoff = createBackoff();
  let lastEventId = options.cursor;
  let retryMs = RETRY_MIN_MS;

  const connectOnce = async (): Promise<{ connected: boolean; connectedMs: number; error?: string }> => {
    let connected = false;
    let connectedAt = 0;
    try {
      const response = await fetch(source.url, {
        headers: {
          accept: "text/event-stream",
          "cache-control": "no-cache",
          ...(source.headers ?? {}),
          ...(lastEventId ? { "last-event-id": lastEventId } : {}),
        },
        signal,
      });
      if (!response.ok || !response.body) {
        const body = await response.text().catch(() => "");
        return {
          connected,
          connectedMs: 0,
          error: `${source.url} answered ${response.status}${response.statusText ? ` ${response.statusText}` : ""}${body.trim() ? `: ${tailText(body, 200)}` : ""}`,
        };
      }
      connected = true;
      connectedAt = Date.now();
      health.ok();
      const isSse = (response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream");
      const onLine = isSse
        ? createSseParser({
            onMessage: (message) => {
              backoff.reset();
              health.event(
                makeWatchEvent("stream", parseEventData(message.data), {
                  ...(message.id ? { id: message.id } : {}),
                  name: message.event ?? "message",
                }),
              );
            },
            onId: (id) => {
              if (id === lastEventId) return;
              lastEventId = id;
              if (id) health.cursor(id);
            },
            onRetry: (ms) => {
              retryMs = Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS, ms));
            },
          })
        : (line: string) => {
            if (!line.trim()) return;
            backoff.reset();
            health.event(makeWatchEvent("stream", parseEventData(line)));
          };
      const lines = createLineSplitter(onLine, STREAM_LINE_MAX_CHARS);
      const decoder = new TextDecoder();
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          lines.write(decoder.decode(value, { stream: true }));
        }
        lines.write(decoder.decode());
        if (!isSse) lines.end();
      } finally {
        reader.releaseLock();
      }
      return { connected, connectedMs: connectedAt > 0 ? Date.now() - connectedAt : 0 };
    } catch (error) {
      return {
        connected,
        connectedMs: connectedAt > 0 ? Date.now() - connectedAt : 0,
        ...(signal.aborted ? {} : { error: `${source.url}: ${errorMessage(error)}` }),
      };
    }
  };

  while (!signal.aborted) {
    const result = await connectOnce();
    if (signal.aborted) break;
    if (result.connected && result.connectedMs >= COMMAND_STABLE_AFTER_MS) backoff.reset();
    if (!result.connected && result.error) health.fail(result.error);
    await sleep(result.connected ? Math.max(retryMs, backoff.next()) : backoff.next(), signal);
  }
};

type WebSocketWithInit = new (url: string, init?: { headers?: Record<string, string> }) => WebSocket;

const startWebSocketSource = (source: StreamEventSource, health: SourceHealth): RunningEventSource =>
  holdOpen((signal) => runWebSocketSource(source, health, signal));

const runWebSocketSource = async (source: StreamEventSource, health: SourceHealth, signal: AbortSignal): Promise<void> => {
  const backoff = createBackoff();

  const connectOnce = () =>
    new Promise<{ opened: boolean; openedMs: number; error?: string }>((resolve) => {
      if (typeof WebSocket === "undefined") {
        resolve({ opened: false, openedMs: 0, error: "This runtime has no WebSocket client (needs Node 22+ or Bun)." });
        return;
      }
      let opened = false;
      let openedAt = 0;
      let socket: WebSocket;
      try {
        // Bun and Node (undici) both accept a non-standard `{ headers }` init for the upgrade request; a runtime
        // that ignores it connects without them.
        const headers = source.headers && Object.keys(source.headers).length > 0 ? source.headers : undefined;
        socket = new (WebSocket as unknown as WebSocketWithInit)(source.url, headers ? { headers } : undefined);
      } catch (error) {
        resolve({ opened, openedMs: 0, error: `${source.url}: ${errorMessage(error)}` });
        return;
      }
      socket.binaryType = "arraybuffer";
      const decoder = new TextDecoder();
      const onAbort = () => socket.close(1000);
      signal.addEventListener("abort", onAbort, { once: true });
      socket.onopen = () => {
        opened = true;
        openedAt = Date.now();
        health.ok();
      };
      socket.onmessage = (message: MessageEvent) => {
        const raw = message.data;
        const text =
          typeof raw === "string"
            ? raw
            : raw instanceof ArrayBuffer
              ? decoder.decode(raw)
              : ArrayBuffer.isView(raw)
                ? decoder.decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
                : "";
        if (!text.trim()) return;
        backoff.reset();
        health.event(makeWatchEvent("stream", parseEventData(text.slice(0, STREAM_LINE_MAX_CHARS))));
      };
      socket.onclose = (event: CloseEvent) => {
        signal.removeEventListener("abort", onAbort);
        resolve({
          opened,
          openedMs: openedAt > 0 ? Date.now() - openedAt : 0,
          ...(opened || signal.aborted
            ? {}
            : { error: `${source.url} refused the connection${event.code && event.code !== 1006 ? ` (${event.code}${event.reason ? ` ${event.reason}` : ""})` : ""}.` }),
        });
      };
    });

  while (!signal.aborted) {
    const result = await connectOnce();
    if (signal.aborted) break;
    if (result.opened && result.openedMs >= COMMAND_STABLE_AFTER_MS) backoff.reset();
    if (result.error) health.fail(result.error);
    await sleep(backoff.next(), signal);
  }
};

const MCP_CONNECTOR_LIST_CACHE_MS = 1_000;
const mcpConnectorListCache = new Map<
  string,
  { expiresAt: number; promise: Promise<Awaited<ReturnType<(typeof import("./connectors/state.js"))["listConfiguredConnectorCommands"]>>> }
>();

const loadConfiguredConnectorsShared = async (stellaAppDir: string) => {
  const now = Date.now();
  const cached = mcpConnectorListCache.get(stellaAppDir);
  if (cached && cached.expiresAt > now) {
    return await cached.promise;
  }
  const { listConfiguredConnectorCommands } = await import("./connectors/state.js");
  const promise = listConfiguredConnectorCommands(stellaAppDir).catch((error) => {
    if (mcpConnectorListCache.get(stellaAppDir)?.promise === promise) {
      mcpConnectorListCache.delete(stellaAppDir);
    }
    throw error;
  });
  mcpConnectorListCache.set(stellaAppDir, { expiresAt: now + MCP_CONNECTOR_LIST_CACHE_MS, promise });
  return await promise;
};

const startMcpSource = (
  source: McpEventSource,
  health: SourceHealth,
  options: EventSourceOptions,
): RunningEventSource => holdOpen((signal) => runMcpSource(source, health, options, signal));

const runMcpSource = async (
  source: McpEventSource,
  health: SourceHealth,
  options: EventSourceOptions,
  signal: AbortSignal,
): Promise<void> => {
  const slow = createSlowBackoff();
  const handlers: EventSourceHandlers = {
    onEvent: health.event,
    onError: health.fail,
    onReady: health.ok,
    onCursor: health.cursor,
  };

  while (!signal.aborted) {
    let running: RunningEventSource | undefined;
    try {
      const [servers, { startMcpEventSource }] = await Promise.all([
        loadConfiguredConnectorsShared(options.stellaAppDir),
        import("./connectors/mcp-events.js"),
      ]);
      const server = servers.find((entry) => entry.id === source.server);
      if (signal.aborted) break;
      if (server) running = startMcpEventSource(server, source, handlers, options);
      else health.fail(`No connected MCP server with the id "${source.server}".`);
    } catch (error) {
      health.fail(`Couldn't read the connected MCP servers: ${errorMessage(error)}`);
    }
    if (running) {
      await untilAborted(signal);
      await running.stop();
      return;
    }
    await sleep(slow.next(), signal);
  }
};

export const startEventSource = (
  source: ComputerEventSource,
  handlers: EventSourceHandlers,
  options: EventSourceOptions,
): RunningEventSource => {
  const health = createSourceHealth(handlers);
  switch (source.source) {
    case "command":
      return startCommandSource(source, health);
    case "file":
      return startFileSource(source, health);
    case "stream":
      return /^wss?:/iu.test(source.url)
        ? startWebSocketSource(source, health)
        : startHttpStreamSource(source, health, options);
    case "mcp":
      return startMcpSource(source, health, options);
  }
};

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const requiredText = (value: unknown, label: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required.`);
  if (value.includes("\0")) throw new Error(`${label} can't contain a NUL character.`);
  return value.trim();
};

const optionalText = (value: unknown, label: string): string | undefined =>
  value === undefined || value === null || value === "" ? undefined : requiredText(value, label);

const absolutePath = (value: string, label: string): string => {
  if (!path.isAbsolute(expandHome(value))) {
    throw new Error(`${label} must be an absolute path (or start with ~/), not "${value}".`);
  }
  return value;
};

/** Throws an Error with a clear message when a source's settings can't work. */
export const assertValidEventSource = (source: unknown): ComputerEventSource => {
  if (!isPlainObject(source)) throw new Error("An event source must be an object.");
  const kind = source.source;
  if (typeof kind !== "string" || !(COMPUTER_EVENT_SOURCES as readonly string[]).includes(kind)) {
    throw new Error(
      `Unknown event source "${String(kind)}" for a computer; use one of ${COMPUTER_EVENT_SOURCES.join(", ")}.`,
    );
  }
  switch (kind) {
    case "command": {
      const command = requiredText(source.command, "The command");
      const cwd = optionalText(source.cwd, "The command's folder");
      return { source: "command", command, ...(cwd ? { cwd: absolutePath(cwd, "The command's folder") } : {}) };
    }
    case "file":
      return { source: "file", path: absolutePath(requiredText(source.path, "The path"), "The path") };
    case "stream": {
      const url = requiredText(source.url, "The stream URL");
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error(`"${url}" is not a URL.`);
      }
      if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) {
        throw new Error(`A stream URL must start with http://, https://, ws:// or wss://, not ${parsed.protocol}//.`);
      }
      if (source.headers !== undefined && !isPlainObject(source.headers)) {
        throw new Error("The stream's headers must be an object of header names to values.");
      }
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(source.headers ?? {})) {
        if (!HEADER_NAME.test(name)) throw new Error(`"${name}" is not a valid header name.`);
        if (typeof value !== "string" || /[\r\n\0]/u.test(value)) {
          throw new Error(`The header "${name}" must be text on one line.`);
        }
        headers[name] = value;
      }
      return { source: "stream", url, ...(Object.keys(headers).length > 0 ? { headers } : {}) };
    }
    case "mcp": {
      const server = requiredText(source.server, "The MCP server id");
      const event = optionalText(source.event, "The MCP event name");
      const resource = optionalText(source.resource, "The MCP resource");
      if (source.arguments !== undefined && !isPlainObject(source.arguments)) {
        throw new Error("The MCP event's arguments must be an object.");
      }
      if (source.arguments !== undefined && !event) {
        throw new Error("MCP arguments only apply to an event; name the event too.");
      }
      return {
        source: "mcp",
        server,
        ...(event ? { event } : {}),
        ...(source.arguments ? { arguments: source.arguments } : {}),
        ...(resource ? { resource } : {}),
      };
    }
  }
  throw new Error(`Unknown event source "${kind}".`);
};
