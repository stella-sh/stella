/** The detached worker's shell owner, started lazily once, with the worker's normal authenticated IPC. */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { attachJsonRpcPeerToStreams } from "@stella/contracts/protocol/jsonl";
import type { JsonRpcPeer } from "@stella/contracts/protocol/rpc-peer";
import { connectReadySocket } from "../host/lifecycle/socket.js";
import { shellOwners } from "../kernel/shared/shell-owners.js";
import { isCompiledExecutable } from "../kernel/shared/runtime-aot.js";
import { resolveRuntimePaths, type RuntimePaths } from "@stella/node-shared/worker/runtime-paths.js";
import { createRuntimeServerIdentity } from "./server-identity.js";
import { startWorkerTransport } from "./transport.js";
import { forkDelayed, type WorkerTimerHandle } from "./effect-runtime.js";
import type { KeeperEvent, KeeperInput, KeeperLaunch, KeeperRead } from "../kernel/tools/shell/keeper.js";
import type { ManagedShellRecord, ShellOutputDelta } from "../kernel/tools/shell/sessions.js";

const PROTOCOL = "shell-owner-1";
const socketOf = (paths: RuntimePaths, name: string) => {
  if (!/^[a-f0-9]{16}$/.test(name)) throw new Error("Invalid shell owner");
  return process.platform === "win32" ? `${paths.socketPath}-shell-${name}` : path.join(paths.ipcDir, name);
};

export const openShellKeeper = async (root: string, authKey: Buffer, existing?: string) => {
  const name = existing ?? randomBytes(8).toString("hex");
  const paths = resolveRuntimePaths(root);
  if (!existing) {
    const args = isCompiledExecutable() ? [] : ["run", process.argv[1]!];
    const child = spawn(process.execPath, [...args, "--shell-keeper", name, root], {
      detached: true, windowsHide: true, stdio: ["ignore", "pipe", "inherit"],
    });
    if (child.pid) child.once("exit", shellOwners.child(child.pid));
    child.unref();
    await new Promise<void>((resolve, reject) => {
      const timeout = forkDelayed(10_000, () => reject(new Error("Shell owner did not start")));
      child.once("error", reject);
      child.once("exit", () => reject(new Error("Shell owner exited before startup")));
      child.stdout!.on("error", reject);
      child.stdout!.once("data", () => { timeout.cancel(); resolve(); });
    });
    child.stdout!.destroy();
  }
  const ready = await Effect.runPromise(Effect.scoped(connectReadySocket(
    socketOf(paths, name), 3_000, authKey, PROTOCOL, { rootHash: paths.rootHash },
  )));
  if (ready.status !== "ready") throw new Error(`Shell owner unavailable: ${ready.status}`);
  const { socket } = ready;
  const { peer } = attachJsonRpcPeerToStreams({ input: socket, output: socket, requestTimeoutMs: 10_000 });
  socket.resume();
  return { name, peer, close: () => socket.end() };
};

export const runShellKeeper = async () => {
  const [name, root] = process.argv.slice(-2) as [string, string];
  const paths = resolveRuntimePaths(root);
  const socketPath = socketOf(paths, name);
  const identity = createRuntimeServerIdentity({ rootHash: paths.rootHash, protocolVersion: PROTOCOL, buildStamp: null });
  const authKey = Buffer.from(readFileSync(paths.authKeyFile, "utf8").trim(), "base64url");
  const shells = await import("../kernel/tools/shell/sessions.js");
  const state = shells.createShellState(paths.rootDir, { enableShellShims: false });
  if (process.platform === "linux") {
    const { prepareLinuxTasks } = await import("../kernel/shared/linux-task-groups.js");
    await prepareLinuxTasks(() => {});
  }
  let client: JsonRpcPeer | undefined;
  let deadline: WorkerTimerHandle | undefined;
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await shells.shutdownManagedShells(state);
    if (process.platform === "linux") await (await import("../kernel/shared/linux-launch-slot.js")).closeIdleLinuxSlots();
    await transport.close();
    process.exit(0);
  };
  const exits = new Map<string, KeeperRead>();
  const read = (record: ManagedShellRecord): KeeperRead => {
    const cached = exits.get(record.id);
    if (cached) return cached;
    const channels = record.channels;
    record.channels = undefined;
    const output = {
      drained: shells.drainUnreadOutput(record),
      ...(channels ? { channels: { stdout: channels.text("stdout"), stderr: channels.text("stderr") } } : {}),
    };
    if (!record.running) exits.set(record.id, output);
    return output;
  };
  const progress = new Map<string, number>();
  const report = (record: ManagedShellRecord, delta?: ShellOutputDelta) => {
    if (!client || client.isClosed()) return;
    const { id, running, stdinOpen, outputCursorBytes: cursor } = record;
    // Forward bounded live previews only. Even if a compiler floods the pipes while nobody is
    // attached, the full transcript and unread slice stay in the ordinary head/tail buffers.
    if (delta && cursor > 1024 * 1024 && Date.now() - (progress.get(id) ?? 0) < 500) return;
    if (delta) progress.set(id, Date.now());
    client.notify("shell", {
      id, stdinOpen, cursor, pid: shells.shellPid(record),
      ...(delta ? { delta } : { output: record.output }),
      ...(!running ? { exit: { code: record.exitCode, at: record.completedAt!, read: read(record) } } : {}),
    } satisfies KeeperEvent);
  };
  const forget = (id: string) => {
    state.shells.delete(id);
    progress.delete(id);
    exits.delete(id);
  };
  const attach = (peer: JsonRpcPeer) => {
    if (client || shuttingDown) return;
    deadline?.cancel();
    client = peer;
    peer.on("closed", () => {
      if (client !== peer) return;
      client = undefined;
      void shutdown();
    });
    peer.registerNotificationHandler("leave", (value) => {
      const { keep } = value as { keep?: string[] };
      client = undefined;
      if (!keep?.length) return void shutdown();
      for (const [id, record] of state.shells) {
        if (keep.includes(id)) continue;
        if (record.running) void record.kill();
        forget(id);
      }
      // Includes the rollback path. If neither build can take over, don't orphan the command.
      deadline = forkDelayed(90_000, () => void shutdown());
    });
    peer.registerRequestHandler("adopt", (value) => {
      const found: string[] = [];
      for (const id of value as string[]) {
        const record = state.shells.get(id);
        if (!record) continue;
        report(record);
        found.push(id);
      }
      return found;
    });
    peer.registerNotificationHandler("launch", (value) => {
      const { id, command, cwd, launch, launchOptions, env, channels } = value as KeeperLaunch;
      env.STELLA_RUNTIME_WORKER_PID = String(process.pid);
      const record = shells.startShell(state, command, cwd, undefined, undefined, report, launchOptions, undefined, {
        id, launch, env, channels,
      });
      record.untold = true;
      report(record);
    });
    const get = (value: unknown) => {
      const record = state.shells.get((value as { id: string }).id);
      if (!record) throw new Error("Shell session no longer available");
      return record;
    };
    peer.registerRequestHandler("input", (value) => {
      const record = get(value);
      const input = value as KeeperInput;
      if ("close" in input) return shells.closeShellStdin(record);
      if ("chars" in input) return shells.writeToShellStdin(record, input.chars);
      return shells.resizeShellPty(record, input.cols, input.rows);
    });
    peer.registerRequestHandler("output", (value) => get(value).output);
    peer.registerRequestHandler("read", (value) => read(get(value)));
    peer.registerRequestHandler("kill", (value) => get(value).kill());
    peer.registerNotificationHandler("release", (value) => {
      const record = get(value);
      if (!record.running) forget(record.id);
    });
  };
  const transport = await startWorkerTransport({
    transport: { kind: process.platform === "win32" ? "pipe" : "unix", socketPath },
    authKey, identity, protocolVersion: PROTOCOL, attach,
  });
  deadline = forkDelayed(15_000, () => void shutdown());
  process.stdout.write("ready\n");
};
