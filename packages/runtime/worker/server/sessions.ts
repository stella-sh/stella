import {
  METHOD_NAMES,
  STELLA_RUNTIME_PROTOCOL_VERSION,
  type HostDeviceIdentity,
} from "@stella/contracts/protocol";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  BootTimeline,
  getActiveBootTimeline,
  setActiveBootTimeline,
  workerReadyTelemetry,
  type BootOutcome,
} from "../../observability/boot-timing.js";
import { getFileLogger } from "@stella/node-shared/observability/file-logger.js";
import { chatsNeedStart } from "@stella/node-shared/storage/chat-files.js";
import { forgetChatsFile } from "@stella/node-shared/storage/forget-chats.js";
import {
  configureRuntimeTelemetry,
  recordRuntimeTelemetry,
  updateRuntimeTelemetryAuth,
} from "../../observability/runtime-telemetry.js";
import { forkDelayed, sleepMs } from "../effect-runtime.js";
import { shellOwners } from "../../kernel/shared/shell-owners.js";
import { closeSignedOutPeriod, endSignedOutPeriod, readSignedOutPeriod } from "@stella/node-shared/storage/account-change.js";
import { othersTasks } from "../../kernel/shared/task-processes.js";
import { ProtocolMismatchError } from "./errors.js";
import type * as HostBus from "./host-bus.js";
import type * as ModelCatalog from "./model-catalog.js";
import type * as RunnerModule from "./runner-module.js";
import * as SessionConfig from "./session/config.js";
import * as SessionStorage from "./session/storage.js";
import * as CredentialBrokers from "./session/brokers.js";
import * as CliBridge from "./session/cli-bridge.js";
import * as RunnerCell from "./session/runner-cell.js";
import * as RunnerHandle from "./session/runner.js";
import type * as AgentRuns from "./session/agent-runs.js";
import type { WorkerInitializationState } from "./types.js";
import {
  getConnectorTokenStoreBroker,
  setConnectorTokenStoreBroker,
} from "../../kernel/connectors/token-store-broker.js";

const makeLazyAgentRuns = (args: {
  hostBus: HostBus.Interface;
  config: SessionConfig.Interface;
}): AgentRuns.Interface => {
  let pending: Promise<AgentRuns.Interface> | undefined;
  const load = () =>
    (pending ??= import("./session/agent-runs.js")
      .then((mod) => mod.make(args))
      .catch((error: unknown) => {
        pending = undefined;
        throw error;
      }));
  return {
    materializeAgentAttachments: async (payload) =>
      await (await load()).materializeAgentAttachments(payload),
    oneShotCompletion: async (request) =>
      await (await load()).oneShotCompletion(request),
    cancelOneShotCompletion: async (request) =>
      await (await load()).cancelOneShotCompletion(request),
  };
};

type PiChatsModule = typeof import("./pi-chats.js");
let piChatsLoaded: PiChatsModule | null = null;
let piChatsPromise: Promise<PiChatsModule> | null = null;
const loadPiChats = (): Promise<PiChatsModule> => {
  if (piChatsLoaded) return Promise.resolve(piChatsLoaded);
  if (!piChatsPromise) {
    piChatsPromise = import("./pi-chats.js")
      .then((mod) => {
        piChatsLoaded = mod;
        return mod;
      })
      .catch((error: unknown) => {
        piChatsPromise = null;
        throw error;
      });
  }
  return piChatsPromise;
};

export const isPiChatsBusy = (session: OpenSession, ofAccount = false): boolean =>
  piChatsLoaded ? piChatsLoaded.piChatsBusy(session, ofAccount) : false;

export const isPiChatsReplying = async (session: OpenSession): Promise<boolean> =>
  piChatsLoaded ? await piChatsLoaded.piChatsReplying(session) : false;

export const piUpdateActivity = async (session: OpenSession | null) =>
  session && piChatsLoaded ? piChatsLoaded.piUpdateActivity(session) : "ready";

export const isPiChatsAnswering = async (session: OpenSession): Promise<boolean> =>
  piChatsLoaded ? await piChatsLoaded.piChatsAnswering(session) : false;

const hasNonEmptyJsonArray = (file: string): boolean => {
  try {
    if (!existsSync(file)) return false;
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return Array.isArray(parsed) && parsed.length > 0;
  } catch {
    return false;
  }
};

const hasPendingTaskShellLedgers = (dataDir: string): boolean => {
  if (existsSync(path.join(dataDir, "agent", "task-shells.json"))) return true;
  try {
    for (const name of readdirSync(path.join(dataDir, "agent", "task-shells"))) {
      if (name.endsWith(".json")) return true;
    }
  } catch {}
  return false;
};

const OTHERS_COMMANDS_END_MS = 10_000;
const OTHERS_AGAIN_MS = 2_000;
const SIGNED_OUT_LOOK_MS = 10_000;

/** Returns whether some of it still runs. */
const endOthers = async (session: OpenSession): Promise<boolean> => {
  const { account, stellaDataDirPath } = session.config.get();
  const runner = session.runnerCell.get();
  if (!account) return false;
  // Without any of these there is nothing to end or to keep for its account, and no reason to load the chats this early.
  const left =
    runner?.runningTaskShells().some((shell) => typeof shell.account === "string" && shell.account !== account) ||
    existsSync(path.join(stellaDataDirPath, "agent", "left-scripts.json")) ||
    othersTasks(stellaDataDirPath, account).length > 0 ||
    (await runner?.untoldTaskExits())?.some((exit) => typeof exit.account === "string" && exit.account !== account);
  if (left) {
    runner?.noteOthersRan();
    if ((await (await loadPiChats()).endOthersCommands(session)).left) return true;
  }
  // Sign-in starts the stop; only its completion ends the interval in which
  // commands of the previous account could still write into the local Drive.
  if (session.runnerCell.get() === runner && session.config.get().account === account) {
    endSignedOutPeriod(stellaDataDirPath, account);
  }
  return false;
};

/** The Drive stays closed until what another account left running has really ended; it is tried until then. */
const openDriveAfter = async (open: () => void, ending: () => Promise<boolean>, closed: () => boolean): Promise<void> => {
  const late = forkDelayed(OTHERS_COMMANDS_END_MS, () =>
    console.warn("[runtime-worker] another account's commands haven't ended yet; the Drive stays closed until they have"),
  );
  while (!closed()) {
    const left = await ending().catch((error: unknown) => {
      console.warn("[runtime-worker] ending another account's commands failed:", (error as Error).message);
      return true;
    });
    if (!left) break;
    await sleepMs(OTHERS_AGAIN_MS);
  }
  late.cancel();
  open();
};

/** Signed out: until when what appears in the Drive can still be the account's (see account-change.ts). */
const followSignedOutPeriod = async (session: OpenSession, closed: () => boolean): Promise<void> => {
  const { stellaDataDirPath } = session.config.get();
  const open = () => {
    const period = readSignedOutPeriod(stellaDataDirPath);
    return period !== null && period.until === undefined && !closed() && !session.config.get().account;
  };
  while (open()) {
    if (!(await (await loadPiChats()).accountsStillRun(session).catch(() => true))) {
      // What the last one wrote reaches the store first, so it is in there with a time before the end.
      await session.runnerCell.get()?.driveSettled();
      if (open()) closeSignedOutPeriod(stellaDataDirPath);
      return;
    }
    await sleepMs(SIGNED_OUT_LOOK_MS);
  }
};

const needsPiChatsAtBoot = (dataDir: string, hasAuthToken: boolean): boolean =>
  hasAuthToken ||
  existsSync(forgetChatsFile(dataDir)) ||
  existsSync(path.join(dataDir, "agent", "stopped-shells.json")) ||
  existsSync(path.join(dataDir, "agent", "claude-code-background.json")) ||
  existsSync(path.join(dataDir, "state", "stella-updates.json")) ||
  chatsNeedStart(dataDir) ||
  hasNonEmptyJsonArray(path.join(dataDir, "agent", "teammate-waits.json"));

const BOOT_PROBE_INTERVAL_MS = 25;
const BOOT_PROBE_MAX_MS = 15 * 60_000;

const startBootStallProbe = (timeline: BootTimeline): void => {
  let last = performance.now();
  const tick = () => {
    const now = performance.now();
    timeline.noteEventLoopStall(now - last - BOOT_PROBE_INTERVAL_MS);
    last = now;
    if (timeline.isFinished || timeline.elapsed() > BOOT_PROBE_MAX_MS) {
      return;
    }
    forkDelayed(BOOT_PROBE_INTERVAL_MS, tick);
  };
  forkDelayed(BOOT_PROBE_INTERVAL_MS, tick);
};

const reportBoot = (
  timeline: BootTimeline,
  outcome: BootOutcome,
  fields?: Record<string, string | number | boolean>,
): void => {
  if (timeline.isFinished) return;
  for (const [name, value] of Object.entries(fields ?? {})) {
    timeline.set(name, value);
  }
  if (getActiveBootTimeline() === timeline) setActiveBootTimeline(null);
  const timing = timeline.finish(outcome);
  if (!timing) return;
  const logger = getFileLogger();
  if (logger) {
    logger.process("worker.ready.timing", timing);
  } else {
    console.error(
      `[stella:boot] worker.ready.timing ${JSON.stringify(timing)}`,
    );
  }
  recordRuntimeTelemetry(workerReadyTelemetry(timing));
};

const makeAsyncMutex = () => {
  let tail: Promise<void> = Promise.resolve();
  return async <A>(fn: () => Promise<A>): Promise<A> => {
    const prev = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };
};

type SessionKey = {
  stellaAppDir: string;
  stellaDataDirPath: string;
  stellaWorkspacePath: string;
};

export type OpenSession = {
  readonly key: SessionKey;
  readonly close: (succeeded?: boolean) => Promise<void>;
  readonly config: SessionConfig.Interface;
  readonly storage: SessionStorage.Interface;
  readonly brokers: CredentialBrokers.Interface;
  readonly runnerCell: RunnerCell.Interface;
  readonly runner: RunnerHandle.Interface;
  readonly agentRuns: AgentRuns.Interface;
};

export type InitializeResult = {
  protocolVersion: string;
  pid: number;
  deviceId: string | null;
};

export interface Interface {
  readonly initialize: (
    init: WorkerInitializationState,
    options?: { readonly timeline?: BootTimeline },
  ) => Promise<InitializeResult>;
  readonly configure: (
    patch: Partial<WorkerInitializationState>,
  ) => Promise<{ ok: true; queued?: true }>;
  readonly shutdown: () => Promise<void>;
  readonly current: () => OpenSession | null;
  readonly interruptWork: () => Promise<void>;
  readonly resumeWork: () => void;
  readonly holdsWorkerAlive: () => boolean;
  readonly hasWork: () => boolean;
}

export const requireSession = <E extends Error>(
  sessions: Interface,
  onMissing: () => E,
): OpenSession => {
  const session = sessions.current();
  if (!session) {
    throw onMissing();
  }
  return session;
};

type RunnerGate = {
  readonly published: Promise<void>;
  readonly open: () => void;
  readonly fail: (error: Error) => void;
};

const makeRunnerGate = (): RunnerGate => {
  let open: () => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const published = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  published.catch(() => undefined);
  return { published, open, fail };
};

const sessionRunnerModule = (
  runnerModule: RunnerModule.Interface,
  timeline: BootTimeline,
  gate: RunnerGate,
): RunnerModule.Interface => ({
  prefetch: runnerModule.prefetch,
  load: async () => {
    await gate.published;
    const waitStartedAt = performance.now();
    const loaded = await runnerModule.load();
    timeline.step("runnerModuleWait", performance.now() - waitStartedAt);
    return {
      ...loaded,
      createStellaHostRunner: (
        ...args: Parameters<typeof loaded.createStellaHostRunner>
      ) =>
        timeline.time("runnerConstruct", () =>
          loaded.createStellaHostRunner(...args),
        ),
    };
  },
});

export const make = (deps: {
  hostBus: HostBus.Interface;
  modelCatalog: ModelCatalog.Interface;
  runnerModule: RunnerModule.Interface;
  activation: (() => Promise<void> | undefined) | undefined;
}): Interface => {
  const { hostBus, modelCatalog: catalog, runnerModule } = deps;
  const withSessionLock = makeAsyncMutex();

  let currentSession: OpenSession | null = null;
  shellOwners.account = () => currentSession?.config.get().account;
  let pendingConfigPatch: Partial<WorkerInitializationState> | null = null;

  const applyConfigPatch = (
    session: OpenSession,
    patch: Partial<WorkerInitializationState>,
  ) => {
    const before = session.config.get();
    const signedIn = (Boolean(patch.authToken) && !before.authToken) || (Boolean(patch.account) && before.account === undefined);
    session.config.patch(patch);
    const runner = session.runnerCell.get();
    if (patch.backendUrl !== undefined) {
      runner?.setBackendUrl(patch.backendUrl);
    }
    if (patch.account !== undefined) runner?.setAccount(patch.account);
    // Started for nobody, it may hold what the account signed in before had left running.
    if (runner && patch.account && patch.account !== before.account) {
      void openDriveAfter(runner.holdDrive(), () => endOthers(session), () => session.runnerCell.get() !== runner);
    }
    if (signedIn && !patch.authToken && runner && !deps.activation?.()) {
      void loadPiChats()
        .then(({ resumePiChats }) => resumePiChats(session, hostBus, true))
        .catch((error) => console.warn("[runtime-worker] what waited for this account didn't go on:", (error as Error).message));
    }
    if (patch.authToken !== undefined) {
      runner?.setAuthToken(patch.authToken);
      updateRuntimeTelemetryAuth(patch.authToken);
      if (patch.authToken && runner && !deps.activation?.()) {
        void loadPiChats()
          .then(({ reconcileComputerAgents, resumePiChats, watchStellaUpdates }) => {
            watchStellaUpdates(session, hostBus);
            if (signedIn) void resumePiChats(session, hostBus, true).catch((error) => console.warn("[runtime-worker] what waited for this account didn't go on:", (error as Error).message));
            return reconcileComputerAgents(session, hostBus);
          })
          .catch((error) => {
            console.warn(
              "[runtime-worker] computer agent reconcile failed:",
              (error as Error).message,
            );
          });
      }
    }
    if (patch.hasConnectedAccount !== undefined) {
      runner?.setHasConnectedAccount(patch.hasConnectedAccount);
    }
    if (patch.cloudSyncEnabled !== undefined) {
      runner?.setCloudSyncEnabled(patch.cloudSyncEnabled);
    }
    if (patch.authToken !== undefined || patch.backendUrl !== undefined) {
      catalog.scheduleWarm(() => session.runnerCell.get());
    }
  };

  const closeCurrent = async (): Promise<void> => {
    const session = currentSession;
    currentSession = null;
    if (!session) return;
    if (piChatsLoaded) {
      await piChatsLoaded.closePiChats(session).catch((error) => {
        console.warn(
          "[runtime-worker] pi chat close failed:",
          (error as Error).message,
        );
      });
    }
    await session.close(true);
  };

  const hasSessionWork = () => {
    const session = currentSession;
    const requestPinned = hostBus.activeRequestHandlerCount() > 0;
    return Boolean((session ? isPiChatsBusy(session) : false) || requestPinned);
  };

  const initialize: Interface["initialize"] = (init, options) => {
    const timeline = options?.timeline ?? new BootTimeline();
    const lockRequestedAt = performance.now();
    return withSessionLock(async () => {
      timeline.step("sessionLockWait", performance.now() - lockRequestedAt);
      if (
        init.protocolVersion &&
        init.protocolVersion !== STELLA_RUNTIME_PROTOCOL_VERSION
      ) {
        throw new ProtocolMismatchError({
          hostVersion: init.protocolVersion,
        });
      }
      const existing = currentSession;
      const sameRuntimeRoot =
        existing?.key.stellaAppDir === init.stellaAppDir &&
        existing?.key.stellaDataDirPath === init.stellaDataDirPath &&
        existing?.key.stellaWorkspacePath === init.stellaWorkspacePath;
      if (existing && sameRuntimeRoot && existing.runnerCell.get()) {
        applyConfigPatch(existing, init);
        return {
          protocolVersion: STELLA_RUNTIME_PROTOCOL_VERSION,
          pid: process.pid,
          deviceId: existing.config.deviceId,
        };
      }
      setActiveBootTimeline(timeline);
      startBootStallProbe(timeline);
      let bootStep = "closePrevious";
      const closeStartedAt = performance.now();
      try {
        await closeCurrent();
      } finally {
        timeline.step("closePrevious", performance.now() - closeStartedAt);
      }

      bootStep = "deviceIdentity";
      let deviceIdentity: HostDeviceIdentity;
      try {
        deviceIdentity = await timeline.timeAsync("deviceIdentity", () =>
          hostBus.request<HostDeviceIdentity>(
            METHOD_NAMES.HOST_DEVICE_IDENTITY_GET,
          ),
        );
      } catch (error) {
        reportBoot(timeline, "failure", { failedStep: bootStep });
        throw error;
      }

      bootStep = "sessionBuild";
      const buildStartedAt = performance.now();
      const runnerGate = makeRunnerGate();
      const activation = deps.activation?.();
      const finalizers: SessionStorage.SessionFinalizer[] = [];
      let sessionClosed = false;
      const closeSession = async (succeeded = true) => {
        if (sessionClosed) return;
        sessionClosed = true;
        for (let i = finalizers.length - 1; i >= 0; i -= 1) {
          try {
            await finalizers[i]?.(succeeded);
          } catch {
          }
        }
      };
      const addFinalizer = (finalizer: SessionStorage.SessionFinalizer) => {
        finalizers.push(finalizer);
      };

      const timedSync = <A>(name: string, build: () => A): A => {
        const startedAt = performance.now();
        const result = build();
        timeline.step(name, performance.now() - startedAt);
        return result;
      };
      const timedAsync = async <A>(
        name: string,
        build: () => Promise<A>,
      ): Promise<A> => {
        const startedAt = performance.now();
        const result = await build();
        timeline.step(name, performance.now() - startedAt);
        return result;
      };

      let session: OpenSession;
      try {
        const config = SessionConfig.make(init, deviceIdentity.deviceId);
        const runnerCell = RunnerCell.make();
        const storage = timedSync("layerStorage", () =>
          SessionStorage.make({ hostBus, config, addFinalizer }),
        );
        const brokerFinalizers: SessionStorage.SessionFinalizer[] = [];
        const cliBridgeFinalizers: SessionStorage.SessionFinalizer[] = [];
        const tokenStoreBrokerBefore = getConnectorTokenStoreBroker();
        const [brokersResult, cliBridgeResult] = await Promise.allSettled([
          timedAsync("layerBrokers", () =>
            CredentialBrokers.make({
              hostBus,
              addFinalizer: (finalizer) => brokerFinalizers.push(finalizer),
            }),
          ),
          timedAsync("layerCliBridge", () =>
            CliBridge.make({
              hostBus,
              config,
              runnerCell,
              addFinalizer: (finalizer) => cliBridgeFinalizers.push(finalizer),
            }),
          ),
        ]);
        const ownedTokenStoreBroker = getConnectorTokenStoreBroker();
        if (ownedTokenStoreBroker && ownedTokenStoreBroker !== tokenStoreBrokerBefore) {
          addFinalizer(() => {
            if (getConnectorTokenStoreBroker() === ownedTokenStoreBroker) {
              setConnectorTokenStoreBroker(null);
            }
          });
        }
        for (const finalizer of brokerFinalizers) addFinalizer(finalizer);
        for (const finalizer of cliBridgeFinalizers) addFinalizer(finalizer);
        if (brokersResult.status === "rejected") {
          throw brokersResult.reason;
        }
        if (cliBridgeResult.status === "rejected") {
          throw cliBridgeResult.reason;
        }
        const brokers = brokersResult.value;
        const cliBridge = cliBridgeResult.value;
        const runner = timedSync("layerRunnerHandle", () =>
          RunnerHandle.make({
            ...(activation ? { activation } : {}),
            hostBus,
            config,
            storage,
            cliBridge,
            runnerCell,
            runnerModule: sessionRunnerModule(
              runnerModule,
              timeline,
              runnerGate,
            ),
            addFinalizer,
            commandsLeft: () =>
              hasPendingTaskShellLedgers(init.stellaDataDirPath) ||
              existsSync(path.join(init.stellaDataDirPath, "agent", "left-scripts.json")) ||
              (Boolean(init.account) && othersTasks(init.stellaDataDirPath, init.account!).length > 0),
          }),
        );
        addFinalizer((succeeded) => {
          if (succeeded) {
            runnerGate.open();
          } else {
            runnerGate.fail(
              new Error(
                "Runtime session initialization did not complete; runner not started.",
              ),
            );
          }
        });
        const agentRuns = timedSync("layerAgentRuns", () =>
          makeLazyAgentRuns({ hostBus, config }),
        );

        timeline.step("sessionBuild", performance.now() - buildStartedAt);

        session = {
          key: {
            stellaAppDir: init.stellaAppDir,
            stellaDataDirPath: init.stellaDataDirPath,
            stellaWorkspacePath: init.stellaWorkspacePath,
          },
          close: closeSession,
          config,
          storage,
          brokers,
          runnerCell,
          runner,
          agentRuns,
        };
      } catch (error) {
        await closeSession(false);
        reportBoot(timeline, "failure", { failedStep: bootStep });
        throw error;
      }

      currentSession = session;
      forkDelayed(0, () => {
        void catalog
          .ensureSubscription()
          .catch(() => undefined)
          .finally(runnerGate.open);
      });
      forkDelayed(0, () => {
        void import("./lent-ai-server.js")
          .then(async ({ startLentAi }) => {
            if (activation) await activation;
            if (sessionClosed) return;
            startLentAi({
              dataDir: init.stellaDataDirPath,
              hostBus,
              gateway: async () => (await (await loadPiChats()).piChatsFor(session, hostBus)).lentGateway(),
              addFinalizer,
            });
          })
          .catch((error: unknown) => console.warn("[lent-ai] not lending:", error instanceof Error ? error.message : error));
      });
      session.storage.maintenance.start({
        isIdle: () => currentSession === session && !hasSessionWork(),
        attachedClientCount: () => hostBus.attachedClientCount(),
      });
      configureRuntimeTelemetry({
        stellaDataDirPath: init.stellaDataDirPath,
        authToken: init.authToken,
        ...(typeof init.isDev === "boolean" ? { isDev: init.isDev } : {}),
        ...(init.clientVersion ? { release: init.clientVersion } : {}),
      });

      const initializedAtMs = timeline.elapsed();
      forkDelayed(0, () => {
        void (async () => {
          const startupStartedAt = Date.now();
          let runnerOutcome: BootOutcome = "success";
          await Promise.allSettled([
            (async () => {
              const [builtRunner] = await Promise.all([
                session.runner.awaitBuildSettled(),
                timeline
                  .timeAsync("catalogSubscribe", () =>
                    catalog.ensureSubscription(),
                  )
                  .catch(() => undefined),
              ]);
              if (activation) await activation;
              if (sessionClosed) return;
              if (!builtRunner) runnerOutcome = "failure";
              builtRunner?.setPiReportDelivery(async (report) =>
                await (await loadPiChats()).piDeliverReport(session, hostBus, report),
              );
              builtRunner?.setAgentHistoryQuery(async (request) =>
                await (await loadPiChats()).piAgentHistory(session, hostBus, request),
              );
              builtRunner?.setBackgroundExitTarget({
                status: async (agentId, conversationId) =>
                  await (await loadPiChats())
                    .piBackgroundExitTarget(session, hostBus)
                    .status(agentId, conversationId),
                deliver: async (args) =>
                  await (await loadPiChats())
                    .piBackgroundExitTarget(session, hostBus)
                    .deliver(args),
              });
              if (builtRunner) {
                let tracked: Promise<void> = Promise.resolve();
                const replaced = () => session.runnerCell.get() !== builtRunner;
                if (!init.account) void Promise.resolve().then(() => tracked).then(() => followSignedOutPeriod(session, replaced));
                if (hasPendingTaskShellLedgers(init.stellaDataDirPath)) {
                  tracked = loadPiChats()
                    .then((piChats) => {
                      if (currentSession === session) {
                        return piChats.trackTaskShells(session, builtRunner);
                      }
                    })
                    .catch((error) => {
                      console.warn(
                        "[runtime-worker] task shell tracking init failed:",
                        (error as Error).message,
                      );
                    });
                  void openDriveAfter(session.runner.openDrive, () => tracked.then(() => endOthers(session)), replaced);
                } else {
                  void openDriveAfter(session.runner.openDrive, () => endOthers(session), replaced);
                  let armed = false;
                  builtRunner.onTaskShellsChanged(() => {
                    if (armed) return;
                    armed = true;
                    void loadPiChats()
                      .then((piChats) => {
                        if (currentSession === session) {
                          return piChats.trackTaskShells(session, builtRunner);
                        }
                      })
                      .catch((error) => {
                        console.warn(
                          "[runtime-worker] lazy task shell tracking failed:",
                          (error as Error).message,
                        );
                      });
                  });
                }
                await tracked;
              }
              if (builtRunner && currentSession === session) {
                catalog.scheduleWarm(() => session.runnerCell.get());
              }
              await builtRunner?.waitUntilInitialized().catch((error) => {
                runnerOutcome = "failure";
                console.warn(
                  "[runtime-worker] Runner initialization finished with an error:",
                  (error as Error).message,
                );
              });
              if (
                builtRunner &&
                currentSession === session &&
                needsPiChatsAtBoot(
                  init.stellaDataDirPath,
                  Boolean(session.config.get().authToken?.trim()),
                )
              ) {
                void loadPiChats()
                  .then((piChats) => {
                    if (currentSession !== session) return;
                    piChats.watchStellaUpdates(session, hostBus);
                    return piChats
                      .resumePiChats(session, hostBus)
                      .catch((error) => {
                        console.warn(
                          "[runtime-worker] pi chat resume failed:",
                          (error as Error).message,
                        );
                      })
                      .then(() => piChats.reconcileComputerAgents(session, hostBus))
                      .catch((error) => {
                        console.warn(
                          "[runtime-worker] computer agent reconcile failed:",
                          (error as Error).message,
                        );
                      });
                  })
                  .catch((error) => {
                    console.warn(
                      "[runtime-worker] pi chats boot resume failed:",
                      (error as Error).message,
                    );
                  });
              } else if (builtRunner && currentSession === session) {
                forkDelayed(25, () => {
                  if (currentSession === session) {
                    void loadPiChats().catch(() => undefined);
                  }
                });
              }
            })(),
          ]);
          getFileLogger()?.process("startup.post-ready-complete", {
            ms: Date.now() - startupStartedAt,
          });
          reportBoot(timeline, runnerOutcome, {
            readyAfterInitializeMs:
              Math.round((timeline.elapsed() - initializedAtMs) * 10) / 10,
          });
        })();
      });

      if (pendingConfigPatch) {
        applyConfigPatch(session, pendingConfigPatch);
        pendingConfigPatch = null;
      }
      catalog.scheduleWarm(() => session.runnerCell.get());

      timeline.mark("initialized");
      return {
        protocolVersion: STELLA_RUNTIME_PROTOCOL_VERSION,
        pid: process.pid,
        deviceId: deviceIdentity.deviceId,
      };
    });
  };

  const configure: Interface["configure"] = async (patch) => {
    const session = currentSession;
    if (!session) {
      pendingConfigPatch = { ...pendingConfigPatch, ...patch };
      return { ok: true as const, queued: true as const };
    }
    applyConfigPatch(session, patch);
    if (patch.localLlmCredentialsUpdatedAt !== undefined) {
      await session.brokers.refreshLocalLlmCredentialAccess();
    }
    return { ok: true as const };
  };

  const holdsWorkerAlive = () =>
    currentSession?.storage.maintenance.holdsWorkerAlive() ?? false;

  const interruptWork = async (): Promise<void> => {
    const session = currentSession;
    if (!session) return;
    if (piChatsLoaded) {
      await piChatsLoaded
        .quitPiChats(session, () =>
          session.runnerCell.get()?.killAllShells(),
        )
        .catch(() => undefined);
    } else {
      await session.runnerCell.get()?.killAllShells().catch(() => undefined);
    }
  };

  const resumeWork = (): void => {
    const session = currentSession;
    if (!session || !piChatsLoaded) return;
    piChatsLoaded.cancelPiChatsQuit(session);
    void piChatsLoaded.resumePiChats(session, hostBus).catch((error) => {
      console.warn("[runtime-worker] pi chat resume after an abandoned shutdown failed:", (error as Error).message);
    });
  };

  return {
    initialize,
    configure,
    shutdown: () => withSessionLock(closeCurrent),
    current: () => currentSession,
    interruptWork,
    resumeWork,
    holdsWorkerAlive,
    hasWork: hasSessionWork,
  };
};
