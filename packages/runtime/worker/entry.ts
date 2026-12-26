import "@stella/node-shared/shared/http-proxy.js";
import path from "node:path";
import {
  getFileLogger,
  initFileLogger,
  installWorkerCrashHandling,
} from "@stella/node-shared/observability/file-logger.js";
import { applyStellaNodeCompileCache } from "@stella/node-shared/shared/compile-cache.js";
import type { JsonRpcPeer } from "@stella/contracts/protocol/rpc-peer";
import type { WorkerLifecycleServer } from "./lifecycle-server.js";
import { WorkerPeerBroker, type WorkerPeerLike } from "./peer-broker.js";
import { attachParentConsole } from "./windows-console.js";
import type { createRuntimeWorkerServer } from "./server/index.js";
import type { RuntimeServerIdentity } from "./server-identity.js";
import {
  parseWorkerListenUrl,
  RuntimeSocketInUseError,
  startWorkerTransport,
} from "./transport.js";
import { createUpdateBoundary } from "./update-boundary.js";

/** How long a worker being replaced waits, when tool calls were held, for their "not run" answers to be recorded. */
const NOT_RUN_SETTLE_MS = 500;
import { WORKER_EXIT } from "./exit-codes.js";
import type { RuntimeSleepController } from "./runtime-sleep.js";

type RuntimeWorkerServer = ReturnType<typeof createRuntimeWorkerServer>;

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
const PREBOOT_RPC_METHODS = [
  "internal.worker.initialize",
  "internal.worker.configure",
  "internal.worker.health",
  "internal.worker.readyz",
  "internal.worker.shutdown",
  "runtime.health",
] as const;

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
  if (process.platform === "linux") {
    void import("../kernel/shared/task-containment.js").then(({ prepareTaskContainment }) => prepareTaskContainment());
    finalizers.push(async () => {
      const { closeIdleLinuxSlots } = await import("../kernel/shared/linux-launch-slot.js");
      await closeIdleLinuxSlots();
    });
  }
  let rootScopeClosed = false;
  let telemetryTouched = false;
  const closeRootScope = async () => {
    if (rootScopeClosed) return;
    rootScopeClosed = true;
    for (let i = finalizers.length - 1; i >= 0; i -= 1) {
      try {
        await finalizers[i]?.();
      } catch {
      }
    }
    if (telemetryTouched) {
      const { closeRuntimeTelemetry } = await import(
        "../observability/runtime-telemetry.js"
      );
      await closeRuntimeTelemetry();
    }
  };

  const broker = new WorkerPeerBroker();
  finalizers.push(() => {
    try {
      broker.dispose();
    } catch {
    }
  });
  let sleepController: RuntimeSleepController | null = null;
  let activation: Promise<void> | undefined;
  let runtimeServerInstance: RuntimeWorkerServer | null = null;
  let runtimeServerPromise: Promise<RuntimeWorkerServer> | null = null;
  const registeredHandlers = new Map<
    string,
    (params: unknown) => Promise<unknown> | unknown
  >();
  const serverPeer: WorkerPeerLike = {
    notify: (method, params) => broker.notify(method, params),
    request: (method, params, options) => broker.request(method, params, options),
    registerRequestHandler: (method, handler) => {
      registeredHandlers.set(method, handler);
      broker.registerRequestHandler(method, handler);
    },
    registerNotificationHandler: (method, handler) =>
      broker.registerNotificationHandler(method, handler),
    activeRequestHandlerCount: () => broker.activeRequestHandlerCount(),
    attachedCount: () => broker.attachedCount(),
  };

  const ensureRuntimeServer = (): Promise<RuntimeWorkerServer> => {
    if (runtimeServerInstance) return Promise.resolve(runtimeServerInstance);
    if (!runtimeServerPromise) {
      runtimeServerPromise = Promise.all([
        import("./server/index.js"),
        import("../kernel/lent-ai.js"),
        import("../kernel/stand-in-guard.js"),
      ])
        .then(([serverMod, lentAiMod, standInMod]) => {
          lentAiMod.installLentAiFetch();
          standInMod.installStandInGuard();
          telemetryTouched = true;
          const server = serverMod.createRuntimeWorkerServer(serverPeer, {
            activation: () => activation,
            onActivity: () => sleepController?.noteActivity(),
          });
          runtimeServerInstance = server;
          return server;
        })
        .catch((error: unknown) => {
          runtimeServerPromise = null;
          throw error;
        });
    }
    return runtimeServerPromise;
  };
  finalizers.push(async () => {
    await runtimeServerInstance?.shutdown().catch(() => undefined);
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
  let detachedHelpers:
    | {
        forkDelayed: typeof import("./effect-runtime.js").forkDelayed;
        startCompileCacheUpkeep: typeof import("../kernel/upkeep/compile-cache.js").startCompileCacheUpkeep;
      }
    | null = null;
  let attachPeer = (peer: JsonRpcPeer) => broker.attach(peer);
  let protocolVersion: string | undefined;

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
    const [
      runtimeServer,
      runtimeClientProto,
      effectRuntime,
      lifecycleMod,
      buildStampMod,
      serverIdentityMod,
      runtimeAuthMod,
      runtimeSleepMod,
      runtimeSleepEnvMod,
      childProcessesMod,
      sleepHoldsMod,
      agentRegistryMod,
      compileCacheUpkeepMod,
      updateDrainMod,
    ] = await Promise.all([
      ensureRuntimeServer(),
      import("@stella/contracts/protocol/runtime-client"),
      import("./effect-runtime.js"),
      import("./lifecycle-server.js"),
      import("./runtime-build-stamp.js"),
      import("./server-identity.js"),
      import("./runtime-auth.js"),
      import("./runtime-sleep.js"),
      import("../kernel/shared/runtime-sleep-env.js"),
      import("./child-processes.js"),
      import("../kernel/shared/sleep-holds.js"),
      import("../kernel/shared/agent-process-registry.js"),
      import("../kernel/upkeep/compile-cache.js"),
      import("../kernel/shared/update-drain.js"),
    ]);
    detachedHelpers = {
      forkDelayed: effectRuntime.forkDelayed,
      startCompileCacheUpkeep: compileCacheUpkeepMod.startCompileCacheUpkeep,
    };

    const logger = initFileLogger(cliArgs.stellaAppDir, "worker");
    detachedLogger = logger;
    installWorkerCrashHandling(logger, {
      context: () => ({ agentProcesses: agentRegistryMod.describeAgentProcesses() }),
      beforeFatalExit: () => {
        agentRegistryMod.killAgentProcessesSync();
      },
    });
    process.on("exit", () => {
      agentRegistryMod.killAgentProcessesSync();
    });
    logger.process("worker.starting", { pid: process.pid });
    const runtimeBuildStamp = buildStampMod.computeLoadedRuntimeBuildStamp(
      process.argv[1] ?? "",
    );
    const liveWorkBlockers = () => [
      ...(runtimeServer.hasWork() ? ["work"] : []),
      ...(agentRegistryMod.describeAgentProcesses().length > 0 ? ["agent-processes"] : []),
      ...(childProcessesMod.hasLiveChildProcesses() ? ["child-processes"] : []),
      ...sleepHoldsMod.sleepHoldBlockers(),
    ];
    // Sleep must account for every child. Replacement is different: the new worker restores watches and helpers, and
    // runs carry on from the journal; only a tool call in flight is a step worth waiting for (update-boundary.ts).
    let updateWanted = () => false;
    const updateBlockers = createUpdateBoundary({
      activity: runtimeServer.updateActivity,
      holds: () => sleepHoldsMod.sleepHoldBlockers("update"),
      drain: updateDrainMod.drainToolCalls,
      wanted: () => updateWanted(),
      reopen: updateDrainMod.reopenToolCalls,
      running: updateDrainMod.toolCallsRunning,
      runsSince: updateDrainMod.toolCallRunsSince,
      log: (event, data) => logger.process(event, data),
    });
    /**
     * The worker goes: tool calls held for the update come back "not run", so their tasks run them on the next one. The
     * worker stops a moment later when some were held, so that answer is recorded (else they read as interrupted).
     */
    const retireToolCalls = (stop: () => void) => {
      const held = updateDrainMod.retireToolCalls();
      if (held === 0) return stop();
      logger.process("worker.update-calls-not-run", { held });
      effectRuntime.forkDelayed(NOT_RUN_SETTLE_MS, stop);
    };
    const { shellOwners } = await import("../kernel/shared/shell-owners.js");
    lifecycle = new lifecycleMod.WorkerLifecycleServer({
      stellaAppDir: cliArgs.stellaAppDir,
      deferIdleTimer: true,
      ...(runtimeBuildStamp !== buildStampMod.RUNTIME_BUILD_STAMP_UNAVAILABLE
        ? { runtimeBuildStamp }
        : {}),
      ...(cliArgs.idleShutdownMs
        ? { idleShutdownMs: cliArgs.idleShutdownMs }
        : {}),
      interruptWork: () => runtimeServer.interruptWork(),
      resumeWork: () => runtimeServer.resumeWork(),
      shouldKeepAlive: () => runtimeServer.holdsWorkerAlive(),
      liveWorkBlockers: () => liveWorkBlockers().filter((blocker) => blocker !== "code-recent"),
      onShutdownStarting: (reason) => {
        beginDrain();
        if (reason === "restart") {
          shellOwners.restarting = true;
          noteRestarting();
        }
      },
      onShutdown: async (reason) => {
        shutdownReason = reason;
        const startedAt = Date.now();
        const closed = await Promise.race([
          closeRootScope().then(() => true),
          effectRuntime.sleepMs(SHUTDOWN_DEADLINE_MS).then(() => false),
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
    const orphanedAgents = agentRegistryMod.takeOrphanedAgentProcesses(agentRegistryFile);
    if (orphanedAgents.length > 0) {
      logger.warn("worker.orphaned-agents-found", {
        agents: orphanedAgents.map(({ pid, label, command, startedAt }) => ({
          pid,
          label,
          command,
          startedAt,
        })),
      });
      void agentRegistryMod.reapAgentProcesses(orphanedAgents).then(() => {
        logger.process("worker.orphaned-agents-reaped", {
          pids: orphanedAgents.map(({ pid }) => pid),
        });
      });
    }
    agentRegistryMod.configureAgentProcessRegistry(agentRegistryFile);
    authKey = await runtimeAuthMod.ensureRuntimeAuthKey(lifecycle.paths.authKeyFile);
    const root = cliArgs.stellaAppDir;
    shellOwners.connect = async (name) => (await import("./shell-keeper.js")).openShellKeeper(root, authKey!, name);
    serverIdentity = serverIdentityMod.createRuntimeServerIdentity({
      rootHash: lifecycle.paths.rootHash,
      buildStamp:
        runtimeBuildStamp !== buildStampMod.RUNTIME_BUILD_STAMP_UNAVAILABLE
          ? runtimeBuildStamp
          : null,
      protocolVersion: runtimeClientProto.STELLA_RUNTIME_CLIENT_PROTOCOL_VERSION,
    });
    logger.process("worker.identity", {
      serverId: serverIdentity.serverId,
      rootHash: serverIdentity.rootHash,
      buildStamp: serverIdentity.buildStamp,
      launchEnv: serverIdentity.launchEnv,
    });

    const runtimeLifecycle = lifecycle;
    const { RuntimeClientServer } = await (clientServerModulePromise ??
      import("../host/client-server.js"));
    const hostModPromise = hostModulePromise ?? import("../host/index.js");
    const sleepTicket = (): import("@stella/contracts/protocol/runtime-client").RuntimeSleepTicket => {
      const hostTicket = clientServer.sleepTicket();
      const holdWake = sleepHoldsMod.sleepHoldWakeAt();
      const ticket = holdWake !== null && (hostTicket.wakeAt === null || holdWake < hostTicket.wakeAt)
        ? { ...hostTicket, wakeAt: holdWake }
        : hostTicket;
      const carry = sleepHoldsMod.collectSleepCarry();
      return carry ? { ...ticket, resume: { ...ticket.resume, carry } } : ticket;
    };
    const clientServer = new RuntimeClientServer({
      update: {
        blockers: updateBlockers,
        release: updateDrainMod.reopenToolCalls,
        retire: () => {
          const ticket = sleepTicket();
          retireToolCalls(() => void runtimeLifecycle.shutdown("restart"));
          return ticket;
        },
        verifyStartup: runtimeServer.verifyStartup,
      },
      ...(serverIdentity ? { identity: serverIdentity } : {}),
      createHost: async (params, hostHandlers, staged) => {
        activation = staged;
        void staged?.then(() => { activation = undefined; });
        const { StellaRuntimeHost } = await hostModPromise;
        if (params.sleep?.resume?.carry) sleepHoldsMod.restoreSleepCarry(params.sleep.resume.carry);
        return new StellaRuntimeHost({
          initializeParams: params.initializeParams,
          ...(staged ? { activation: staged } : {}),
          hostHandlers,
          workerMode: "inproc",
          workerEntryPath: process.argv[1],
          ...(params.initialConfig ? { initialConfig: params.initialConfig } : {}),
          ...(params.sleep?.config ? { initialConfig: params.sleep.config } : {}),
          ...(params.sleep?.resume ? { sleepResume: params.sleep.resume } : {}),
          hostHeldPresence: params.sleep?.capable === true,
          ...(params.disableLocalScheduler
            ? { disableLocalScheduler: true }
            : {}),
          inprocWorker: {
            controlRoot: cliArgs.stellaAppDir!,
            updateBlockers,
            releaseUpdate: updateDrainMod.reopenToolCalls,
            attach: (peer: JsonRpcPeer) => {
              broker.attach(peer);
              return () => broker.detach(peer);
            },
            restartProcess: () => {
              retireToolCalls(() => setImmediate(() => void runtimeLifecycle.shutdown("restart")));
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
    updateWanted = () => clientServer.callsHoldUpdate;
    if (runtimeSleepEnvMod.runtimeSleepEnabled(process.env)) {
      const sleepLog = detachedLogger;
      sleepController = runtimeSleepMod.createRuntimeSleepController({
        sleepAfterMs: runtimeSleepEnvMod.runtimeSleepAfterMs(process.env),
        blockers: () => {
          const blockers = clientServer.sleepBlockers();
          if (shuttingDown) blockers.push("shutting-down");
          if (runtimeServer.holdsWorkerAlive()) blockers.push("maintenance");
          blockers.push(...liveWorkBlockers());
          return blockers;
        },
        ticket: sleepTicket,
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
    protocolVersion = runtimeClientProto.STELLA_RUNTIME_CLIENT_PROTOCOL_VERSION;
  } else {
    for (const method of PREBOOT_RPC_METHODS) {
      broker.registerRequestHandler(method, async (params) => {
        await ensureRuntimeServer();
        const handler = registeredHandlers.get(method);
        if (!handler) {
          throw new Error(`Missing runtime worker handler for ${method}.`);
        }
        return await handler(params);
      });
    }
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

  if (lifecycle && detachedHelpers) {
    const runtimeLifecycle = lifecycle;
    const log = detachedLogger;
    const { forkDelayed, startCompileCacheUpkeep } = detachedHelpers;
    const deferredArm = forkDelayed(0, () => {
      if (shuttingDown) return;
      runtimeLifecycle.armIdleShutdown();
      if (log) {
        finalizers.push(startCompileCacheUpkeep((event, data) => log.process(event, data)));
      }
    });
    finalizers.push(() => deferredArm.cancel());
  } else {
    setImmediate(() => {
      if (shuttingDown) return;
      void ensureRuntimeServer()
        .then((runtimeServer) => {
          if (!shuttingDown) runtimeServer.prefetchRunner();
        })
        .catch((error: unknown) => {
          console.error("[runtime-worker] server load failed:", error);
        });
    });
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

// The same program, so a clean-up runs from whatever build this worker does (erase-rows.ts).
const run = process.argv.includes("--erase-rows")
  ? async () => {
      await (await import("./erase-rows.js")).runEraseRows();
      process.exit(0);
    }
  : process.argv.includes("--compact-copy")
  ? async () => {
      await (await import("./compact-copy.js")).runCompactCopy();
      process.exit(0);
    }
  : process.argv[2] === "--shell-keeper"
    ? async () => (await import("./shell-keeper.js")).runShellKeeper()
    : main;

void run().catch((error) => {
  console.error("[runtime-worker] fatal:", error);
  getFileLogger()?.crash("worker.fatal", error);
  process.exit(WORKER_EXIT.fatal);
});

export {
  WorkerPeerBroker,
  parseWorkerListenUrl,
  startWorkerTransport,
};
