import "@stella/node-shared/shared/http-proxy.js";
import { installLentAiFetch } from "../kernel/lent-ai.js";
import { installStandInGuard } from "../kernel/stand-in-guard.js";
import path from "node:path";
import {
  getFileLogger,
  initFileLogger,
  installWorkerCrashHandling,
} from "@stella/node-shared/observability/file-logger.js";
import {
  configureAgentProcessRegistry,
  describeAgentProcesses,
  killAgentProcessesSync,
  reapAgentProcesses,
  takeOrphanedAgentProcesses,
} from "../kernel/shared/agent-process-registry.js";
import { closeRuntimeTelemetry } from "../observability/runtime-telemetry.js";
import { applyStellaNodeCompileCache } from "@stella/node-shared/shared/compile-cache.js";
import { startCompileCacheUpkeep } from "../kernel/upkeep/compile-cache.js";
import type { JsonRpcPeer } from "@stella/contracts/protocol/rpc-peer";
import { STELLA_RUNTIME_CLIENT_PROTOCOL_VERSION } from "@stella/contracts/protocol/runtime-client";
import { forkDelayed, sleepMs } from "./effect-runtime.js";
import {
  WorkerLifecycleServer,
} from "./lifecycle-server.js";
import { WorkerPeerBroker } from "./peer-broker.js";
import { attachParentConsole } from "./windows-console.js";
import { createRuntimeWorkerServer } from "./server/index.js";
import {
  computeLoadedRuntimeBuildStamp,
  RUNTIME_BUILD_STAMP_UNAVAILABLE,
} from "./runtime-build-stamp.js";
import {
  createRuntimeServerIdentity,
  type RuntimeServerIdentity,
} from "./server-identity.js";
import { ensureRuntimeAuthKey } from "./runtime-auth.js";
import {
  parseWorkerListenUrl,
  RuntimeSocketInUseError,
  startWorkerTransport,
} from "./transport.js";
import { WORKER_EXIT } from "./exit-codes.js";
import {
  createRuntimeSleepController,
  type RuntimeSleepController,
} from "./runtime-sleep.js";
import {
  runtimeSleepAfterMs,
  runtimeSleepEnabled,
} from "../kernel/shared/runtime-sleep-env.js";
import { hasLiveChildProcesses } from "./child-processes.js";
import {
  collectSleepCarry,
  restoreSleepCarry,
  sleepHoldBlockers,
} from "../kernel/shared/sleep-holds.js";

installLentAiFetch();
installStandInGuard();

type ParsedArgs = {
  listenUrl: string;
  stellaAppDir: string | null;
  idleShutdownMs: number | null;
};

const parseEntryArgs = (argv: string[]): ParsedArgs => {
  let listenUrl = "stdio://";
  let stellaAppDir: string | null = null;
  let idleShutdownMs: number | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === "--listen" && i + 1 < argv.length) {
      listenUrl = argv[i + 1] ?? listenUrl;
      i += 1;
    } else if (arg.startsWith("--listen=")) {
      listenUrl = arg.slice("--listen=".length);
    } else if (arg === "--stella-root" && i + 1 < argv.length) {
      stellaAppDir = argv[i + 1] ?? null;
      i += 1;
    } else if (arg.startsWith("--stella-root=")) {
      stellaAppDir = arg.slice("--stella-root=".length);
    } else if (arg === "--idle-shutdown-ms" && i + 1 < argv.length) {
      const next = Number.parseInt(argv[i + 1] ?? "", 10);
      if (Number.isFinite(next) && next > 0) idleShutdownMs = next;
      i += 1;
    } else if (arg.startsWith("--idle-shutdown-ms=")) {
      const next = Number.parseInt(arg.slice("--idle-shutdown-ms=".length), 10);
      if (Number.isFinite(next) && next > 0) idleShutdownMs = next;
    }
  }
  return { listenUrl, stellaAppDir, idleShutdownMs };
};

const SHUTDOWN_DEADLINE_MS = 5_000;
const SLEEP_PROPOSE_TIMEOUT_MS = 2_000;

const main = async () => {
  attachParentConsole();
  applyStellaNodeCompileCache(process.env);
  const cliArgs = parseEntryArgs(process.argv.slice(2));
  const transportResult = parseWorkerListenUrl(cliArgs.listenUrl);
  if (!transportResult.ok) {
    console.error(`[runtime-worker] ${transportResult.error}`);
    process.exit(WORKER_EXIT.usage);
  }
  const transport = transportResult.transport;

  const finalizers: Array<() => Promise<void> | void> = [];
  let rootScopeClosed = false;
  const closeRootScope = async () => {
    if (rootScopeClosed) return;
    rootScopeClosed = true;
    for (let i = finalizers.length - 1; i >= 0; i -= 1) {
      try {
        await finalizers[i]?.();
      } catch {
      }
    }
    await closeRuntimeTelemetry();
  };

  const broker = new WorkerPeerBroker();
  finalizers.push(() => {
    try {
      broker.dispose();
    } catch {
    }
  });
  let sleepController: RuntimeSleepController | null = null;
  const runtimeServer = createRuntimeWorkerServer(broker, {
    onActivity: () => sleepController?.noteActivity(),
  });
  finalizers.push(async () => {
    await runtimeServer.shutdown().catch(() => undefined);
  });
  let shuttingDown = false;
  let shutdownReason: string | null = null;
  let noteRestarting: () => void = () => {};
let beginDrain = (): void => {};

  let lifecycle: WorkerLifecycleServer | null = null;
  let serverIdentity: RuntimeServerIdentity | undefined;
  let authKey: Buffer | undefined;
  let detachedMode = false;
  let clientServerModulePromise: Promise<typeof import("../host/client-server.js")> | null = null;
  let hostModulePromise: Promise<typeof import("../host/index.js")> | null = null;
  let detachedLogger: ReturnType<typeof initFileLogger> | null = null;
  if (transport.kind !== "stdio") {
    if (!cliArgs.stellaAppDir) {
      console.error(
        "[runtime-worker] detached --listen requires --stella-root <path>",
      );
      process.exit(WORKER_EXIT.usage);
    }
    detachedMode = true;
    clientServerModulePromise = import("../host/client-server.js");
    hostModulePromise = import("../host/index.js");
    const logger = initFileLogger(cliArgs.stellaAppDir, "worker");
    detachedLogger = logger;
    installWorkerCrashHandling(logger, {
      context: () => ({ agentProcesses: describeAgentProcesses() }),
      beforeFatalExit: () => {
        killAgentProcessesSync();
      },
    });
    process.on("exit", () => {
      killAgentProcessesSync();
    });
    logger.process("worker.starting", { pid: process.pid });
    const runtimeBuildStamp = computeLoadedRuntimeBuildStamp(process.argv[1] ?? "");
    lifecycle = new WorkerLifecycleServer({
      stellaAppDir: cliArgs.stellaAppDir,
      deferIdleTimer: true,
      ...(runtimeBuildStamp !== RUNTIME_BUILD_STAMP_UNAVAILABLE
        ? { runtimeBuildStamp }
        : {}),
      ...(cliArgs.idleShutdownMs
        ? { idleShutdownMs: cliArgs.idleShutdownMs }
        : {}),
      interruptWork: () => runtimeServer.interruptWork(),
      resumeWork: () => runtimeServer.resumeWork(),
      shouldKeepAlive: () => runtimeServer.holdsWorkerAlive(),
      liveWorkBlockers: () => [
        ...(runtimeServer.hasWork() ? ["work"] : []),
        ...(describeAgentProcesses().length > 0 ? ["agent-processes"] : []),
        ...(hasLiveChildProcesses() ? ["child-processes"] : []),
        ...sleepHoldBlockers().filter((blocker) => blocker !== "code-recent"),
      ],
      onShutdownStarting: (reason) => {
        beginDrain();
        if (reason === "restart") noteRestarting();
      },
      onShutdown: async (reason) => {
        shutdownReason = reason;
        const startedAt = Date.now();
        const closed = await Promise.race([
          closeRootScope().then(() => true),
          sleepMs(SHUTDOWN_DEADLINE_MS).then(() => false),
        ]);
        logger.process(closed ? "worker.shutdown-closed" : "worker.shutdown-deadline", {
          reason,
          elapsedMs: Date.now() - startedAt,
        });
        if (reason === "idle" || reason === "quit" || reason === "restart" || reason === "sleep") {
          setImmediate(() => process.exit(0));
        }
      },
    });
    try {
      await lifecycle.start();
    } catch (error) {
      console.error(
        `[runtime-worker] Failed to acquire lifecycle lock: ${(error as Error).message}`,
      );
      process.exit(WORKER_EXIT.contended);
    }
    const agentRegistryFile = path.join(
      lifecycle.paths.rootDir,
      "agent-processes.json",
    );
    const orphanedAgents = takeOrphanedAgentProcesses(agentRegistryFile);
    if (orphanedAgents.length > 0) {
      logger.warn("worker.orphaned-agents-found", {
        agents: orphanedAgents.map(({ pid, label, command, startedAt }) => ({
          pid,
          label,
          command,
          startedAt,
        })),
      });
      void reapAgentProcesses(orphanedAgents).then(() => {
        logger.process("worker.orphaned-agents-reaped", {
          pids: orphanedAgents.map(({ pid }) => pid),
        });
      });
    }
    configureAgentProcessRegistry(agentRegistryFile);
    authKey = await ensureRuntimeAuthKey(lifecycle.paths.authKeyFile);
    serverIdentity = createRuntimeServerIdentity({
      rootHash: lifecycle.paths.rootHash,
      buildStamp:
        runtimeBuildStamp !== RUNTIME_BUILD_STAMP_UNAVAILABLE
          ? runtimeBuildStamp
          : null,
      protocolVersion: STELLA_RUNTIME_CLIENT_PROTOCOL_VERSION,
    });
    logger.process("worker.identity", {
      serverId: serverIdentity.serverId,
      rootHash: serverIdentity.rootHash,
      buildStamp: serverIdentity.buildStamp,
      launchEnv: serverIdentity.launchEnv,
    });
  }

  let attachPeer = (peer: JsonRpcPeer) => broker.attach(peer);
  let protocolVersion: string | undefined;
  if (lifecycle) {
    const runtimeLifecycle = lifecycle;
    const { RuntimeClientServer } = await (clientServerModulePromise ??
      import("../host/client-server.js"));
    const hostModPromise = hostModulePromise ?? import("../host/index.js");
    const clientServer = new RuntimeClientServer({
      ...(serverIdentity ? { identity: serverIdentity } : {}),
      createHost: async (params, hostHandlers) => {
        const { StellaRuntimeHost } = await hostModPromise;
        if (params.sleep?.resume?.carry) restoreSleepCarry(params.sleep.resume.carry);
        return new StellaRuntimeHost({
          initializeParams: params.initializeParams,
          hostHandlers,
          workerMode: "inproc",
          workerEntryPath: process.argv[1],
          ...(params.sleep?.config ? { initialConfig: params.sleep.config } : {}),
          ...(params.sleep?.resume ? { sleepResume: params.sleep.resume } : {}),
          hostHeldPresence: params.sleep?.capable === true,
          ...(params.disableLocalScheduler
            ? { disableLocalScheduler: true }
            : {}),
          inprocWorker: {
            attach: (peer: JsonRpcPeer) => {
              broker.attach(peer);
              return () => broker.detach(peer);
            },
            restartProcess: () => {
              setImmediate(() => {
                void runtimeLifecycle.shutdown("restart");
              });
            },
          },
        });
      },
      onShutdownRequested: () => {
        void runtimeLifecycle.shutdown("restart");
      },
      onQuitRequested: () => runtimeLifecycle.requestQuit(),
      onRelaunching: () => runtimeLifecycle.noteRelaunching(),
      onActivity: () => sleepController?.noteActivity(),
    });
    if (runtimeSleepEnabled(process.env)) {
      const sleepLog = detachedLogger;
      sleepController = createRuntimeSleepController({
        sleepAfterMs: runtimeSleepAfterMs(process.env),
        blockers: () => {
          const blockers = clientServer.sleepBlockers();
          if (shuttingDown) blockers.push("shutting-down");
          if (runtimeServer.hasWork()) blockers.push("work");
          if (runtimeServer.holdsWorkerAlive()) blockers.push("maintenance");
          if (describeAgentProcesses().length > 0) blockers.push("agent-processes");
          if (hasLiveChildProcesses()) blockers.push("child-processes");
          blockers.push(...sleepHoldBlockers());
          return blockers;
        },
        ticket: () => {
          const ticket = clientServer.sleepTicket();
          const carry = collectSleepCarry();
          return carry ? { ...ticket, resume: { ...ticket.resume, carry } } : ticket;
        },
        propose: (ticket) => clientServer.proposeSleep(ticket, SLEEP_PROPOSE_TIMEOUT_MS),
        cancel: () => clientServer.cancelSleep(),
        commit: (ticket) => {
          sleepLog?.process("worker.sleep", {
            wakeAt: ticket.wakeAt,
            uptimeMs: Math.round(process.uptime() * 1000),
          });
          void runtimeLifecycle.shutdown("sleep");
        },
        log: (event, data) => sleepLog?.process(event, data),
      });
      finalizers.push(() => sleepController?.stop());
    }
    noteRestarting = () => clientServer.noteRestarting();
    beginDrain = () => clientServer.beginDrain();
    finalizers.push(() =>
      clientServer.close({
        restarting: shutdownReason === "restart",
        sleeping: shutdownReason === "sleep",
      }),
    );
    attachPeer = (peer) => {
      runtimeLifecycle.noteClientConnected();
      peer.on("closed", () => runtimeLifecycle.noteClientDisconnected());
      clientServer.attach(peer);
    };
    protocolVersion = STELLA_RUNTIME_CLIENT_PROTOCOL_VERSION;
  }

  const server = await startWorkerTransport({
    transport,
    attach: attachPeer,
    ...(protocolVersion ? { protocolVersion } : {}),
    ...(serverIdentity ? { identity: serverIdentity } : {}),
    ...(authKey ? { authKey } : {}),
    onError: (error) => {
      console.error("[runtime-worker] transport error:", error);
    },
  }).catch((error: unknown) => {
    if (!(error instanceof RuntimeSocketInUseError)) throw error;
    console.error(`[runtime-worker] ${error.message}`);
    getFileLogger()?.process("worker.socket-in-use", { socketPath: error.socketPath });
    process.exit(WORKER_EXIT.contended);
  });
  finalizers.push(async () => {
    await server.close().catch(() => undefined);
  });

  if (lifecycle) {
    const runtimeLifecycle = lifecycle;
    const log = detachedLogger;
    const deferredArm = forkDelayed(0, () => {
      if (shuttingDown) return;
      runtimeLifecycle.armIdleShutdown();
      if (log) {
        finalizers.push(startCompileCacheUpkeep((event, data) => log.process(event, data)));
      }
    });
    finalizers.push(() => deferredArm.cancel());
  } else {
    runtimeServer.prefetchRunner();
  }

  if (detachedMode) {
    console.error(
      `[runtime-worker] listening on ${server.describe()} (pid=${process.pid})`,
    );
  }

  const shutdown = async (_signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (lifecycle) {
      await lifecycle.shutdown("signal");
    } else {
      await closeRootScope();
    }
    process.exit(0);
  };

  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGHUP", () => void shutdown("SIGHUP"));
};

void main().catch((error) => {
  console.error("[runtime-worker] fatal:", error);
  getFileLogger()?.crash("worker.fatal", error);
  process.exit(WORKER_EXIT.fatal);
});

export {
  WorkerPeerBroker,
  parseWorkerListenUrl,
  startWorkerTransport,
};
