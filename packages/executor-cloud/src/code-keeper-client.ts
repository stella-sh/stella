import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, statSync, truncateSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import net from "node:net";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import type { ToolContext, ToolResult, ToolUpdateCallback } from "@stella/runtime/kernel/tools/types.js";
import {
  CODE_KEEPER_DIRECTORY,
  codeKeeperPaths,
  deserializeKeeperResult,
  frameReader,
  type CodeKeeperEvent,
  type CodeKeeperRequest,
  type CodeKeeperRpc,
  type CodeWakeAccess,
  type KeeperBackground,
  type RemoteToolSpec,
} from "./code-keeper-protocol.js";

const KEEPER_ENTRY = fileURLToPath(new URL("./code-keeper.ts", import.meta.url));
const KEEPER_LOG_MAX_BYTES = 512 * 1024;
const START_WAIT_MS = 20_000;
const REPLY_WAIT_MS = 30_000;

const sleep = (ms: number) => Effect.runPromise(Effect.sleep(ms));

export type CodeKeeperClient = {
  /** The keeper started for this turn: its kernel holds nothing from earlier turns. */
  readonly fresh: boolean;
  call(
    callId: string,
    name: string,
    params: Record<string, unknown>,
    context: ToolContext,
    signal?: AbortSignal,
    onUpdate?: ToolUpdateCallback,
  ): Promise<ToolResult>;
  status(): Promise<KeeperBackground>;
  /** The turn ends: the keeper finishes its per-turn work and says what background work carries on. */
  detach(): Promise<KeeperBackground>;
  close(): void;
};

const connect = (socketPath: string): Promise<net.Socket> =>
  new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    socket.once("error", (error) => {
      socket.destroy();
      reject(error);
    });
    socket.once("connect", () => {
      socket.removeAllListeners("error");
      resolve(socket);
    });
  });

const startKeeper = (socketPath: string): void => {
  const logPath = `${socketPath}.log`;
  try {
    if (statSync(logPath).size > KEEPER_LOG_MAX_BYTES) truncateSync(logPath, 0);
  } catch {}
  closeSync(openSync(logPath, "a", 0o600));
  const launcher = spawn(
    "/bin/sh",
    ["-c", 'setsid "$@" </dev/null >/dev/null 2>>"$0" &', logPath, process.execPath, KEEPER_ENTRY, socketPath],
    { cwd: CODE_KEEPER_DIRECTORY, env: process.env, stdio: "ignore" },
  );
  launcher.on("error", () => undefined);
  launcher.unref();
};

/** The thread's running keeper, started first if there is none. */
const reachKeeper = async (threadId: string): Promise<net.Socket> => {
  const { socket: socketPath } = codeKeeperPaths(threadId);
  await mkdir(CODE_KEEPER_DIRECTORY, { recursive: true, mode: 0o700 });
  await chmod(CODE_KEEPER_DIRECTORY, 0o700);
  try {
    return await connect(socketPath);
  } catch {}
  startKeeper(socketPath);
  const deadline = Date.now() + START_WAIT_MS;
  let lastError: unknown;
  while (Date.now() < deadline) {
    await sleep(100);
    try {
      return await connect(socketPath);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `Your code runtime didn't start (${lastError instanceof Error ? lastError.message : String(lastError)}).`,
  );
};

/**
 * Attaches this turn to its thread's code keeper. `answer` serves the keeper's requests that need this turn: its
 * broker (`post`) and the agent tools a cell calls (`send_message`, `switch_to`).
 */
export const attachCodeKeeper = async (args: {
  threadId: string;
  conversationId: string;
  turnId: string;
  wake?: CodeWakeAccess;
  /** Tools this turn's conversation runs itself, offered to cells as `tools.<name>` (served through `answer`). */
  remoteTools?: RemoteToolSpec[];
  answer: (request: CodeKeeperRpc) => Promise<unknown>;
}): Promise<CodeKeeperClient> => {
  const socket = await reachKeeper(args.threadId);
  const calls = new Map<string, { resolve: (result: ToolResult) => void; onUpdate?: ToolUpdateCallback }>();
  const waiters: Array<{ accept: (event: CodeKeeperEvent) => boolean }> = [];
  let closed = false;
  let closedReason = "Your code runtime went away.";
  const send = (request: CodeKeeperRequest) => {
    if (!socket.destroyed) socket.write(`${JSON.stringify(request)}\n`);
  };
  const failCalls = (reason: string) => {
    for (const pending of calls.values()) pending.resolve({ error: reason });
    calls.clear();
  };
  const onEvent = (event: CodeKeeperEvent) => {
    switch (event.t) {
      case "update":
        calls.get(event.id)?.onUpdate?.(deserializeKeeperResult(event.update));
        return;
      case "result": {
        const pending = calls.get(event.id);
        calls.delete(event.id);
        pending?.resolve(deserializeKeeperResult(event.result));
        return;
      }
      case "rpc": {
        const { id, t: _t, ...request } = event;
        void args.answer(request as CodeKeeperRpc).then(
          (value) => send({ t: "reply", id, ok: true, value }),
          (error: unknown) => send({ t: "reply", id, ok: false, error: error instanceof Error ? error.message : String(error) }),
        );
        return;
      }
      default: {
        const index = waiters.findIndex((waiter) => waiter.accept(event));
        if (index >= 0) waiters.splice(index, 1);
      }
    }
  };
  socket.on(
    "data",
    frameReader((frame) => onEvent(frame as CodeKeeperEvent)),
  );
  socket.on("error", () => undefined);
  socket.on("close", () => {
    closed = true;
    failCalls(closedReason);
    for (const waiter of waiters.splice(0)) waiter.accept({ t: "error", message: closedReason });
  });

  const expect = <T extends CodeKeeperEvent["t"]>(
    type: T,
    ms = REPLY_WAIT_MS,
  ): Promise<Extract<CodeKeeperEvent, { t: T }>> =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error(closedReason));
        return;
      }
      const waiter = {
        accept: (event: CodeKeeperEvent) => {
          if (event.t === "error") {
            reject(new Error(event.message));
            return true;
          }
          if (event.t !== type) return false;
          resolve(event as Extract<CodeKeeperEvent, { t: T }>);
          return true;
        },
      };
      waiters.push(waiter);
      void sleep(ms).then(() => {
        const index = waiters.indexOf(waiter);
        if (index < 0) return;
        waiters.splice(index, 1);
        reject(new Error("Your code runtime didn't answer in time."));
      });
    });

  const attached = expect("attached");
  send({
    t: "attach",
    threadId: args.threadId,
    conversationId: args.conversationId,
    turnId: args.turnId,
    ...(args.wake ? { wake: args.wake } : {}),
    ...(args.remoteTools ? { remoteTools: args.remoteTools } : {}),
  });
  const { fresh } = await attached.catch((error: unknown) => {
    socket.destroy();
    throw error;
  });

  return {
    fresh,
    call: (callId, name, params, context, signal, onUpdate) =>
      new Promise((resolve) => {
        if (closed) {
          resolve({ error: closedReason });
          return;
        }
        const id = `${callId}:${randomUUID()}`;
        const onAbort = () => send({ t: "abort", id });
        signal?.addEventListener("abort", onAbort, { once: true });
        calls.set(id, {
          resolve: (result) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(result);
          },
          ...(onUpdate ? { onUpdate } : {}),
        });
        send({ t: "call", id, name, params, context });
      }),
    status: async () => {
      const reply = expect("status");
      send({ t: "status" });
      return (await reply).background;
    },
    detach: async () => {
      const reply = expect("detached", 60_000);
      send({ t: "detach" });
      const { background } = await reply;
      closedReason = "This turn has ended.";
      socket.end();
      return background;
    },
    close: () => {
      closedReason = "This turn has ended.";
      socket.destroy();
    },
  };
};

/** For the container's control command: stop a thread's background work, if its keeper runs. */
export const stopCodeKeeperWork = async (threadId: string): Promise<{ stopped: boolean }> => {
  const { socket: socketPath } = codeKeeperPaths(threadId);
  const socket = await connect(socketPath).catch(() => undefined);
  if (!socket) return { stopped: false };
  return await new Promise((resolve) => {
    const done = (stopped: boolean) => {
      socket.destroy();
      resolve({ stopped });
    };
    socket.on(
      "data",
      frameReader((frame) => {
        if ((frame as CodeKeeperEvent).t === "stopped") done(true);
      }),
    );
    socket.on("error", () => done(false));
    socket.on("close", () => done(false));
    socket.write(`${JSON.stringify({ t: "stop" } satisfies CodeKeeperRequest)}\n`);
    void sleep(REPLY_WAIT_MS).then(() => done(false));
  });
};

/** For the container's control command: what background work a thread's keeper still has. */
export const codeKeeperBackground = async (threadId: string): Promise<KeeperBackground | null> => {
  const { socket: socketPath } = codeKeeperPaths(threadId);
  const socket = await connect(socketPath).catch(() => undefined);
  if (!socket) return null;
  return await new Promise((resolve) => {
    let settled = false;
    const done = (value: KeeperBackground | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.on(
      "data",
      frameReader((frame) => {
        const event = frame as CodeKeeperEvent;
        if (event.t === "status") done(event.background);
      }),
    );
    socket.on("error", () => done(null));
    socket.on("close", () => done(null));
    socket.write(`${JSON.stringify({ t: "status" } satisfies CodeKeeperRequest)}\n`);
    void sleep(REPLY_WAIT_MS).then(() => done(null));
  });
};
