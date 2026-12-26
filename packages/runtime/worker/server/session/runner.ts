import { REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import { currentWorkAccount } from "../../../kernel/shared/work-accounts.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { METHOD_NAMES } from "@stella/contracts/protocol";
import { resolveBundledRuntimeFile } from "../../../kernel/shared/runtime-paths.js";
import type { StellaHostRunnerOptions } from "../../../kernel/runner.js";
import { RunnerUnavailableError } from "../errors.js";
import {
  invalidateSecureValueFingerprints,
  setSecureValueFingerprintSource,
} from "../../../kernel/shared/secure-value-redaction.js";
import type * as HostBus from "../host-bus.js";
import type * as RunnerModule from "../runner-module.js";
import type * as SessionConfig from "./config.js";
import type * as SessionStorage from "./storage.js";
import type * as CliBridge from "./cli-bridge.js";
import type * as RunnerCell from "./runner-cell.js";
import type { RuntimeRunner } from "../types.js";
import { HOST_CHALLENGE_TOKEN_METHOD } from "../../../host/challenge-token-method.js";
import {
  createRemoteDeviceSigner,
  HOST_DEVICE_SIGNING_METHOD,
} from "../../../host/device-signing-method.js";

const resolveDesktopCliEntrypoint = (
  stellaAppDir: string,
  packageName: string,
  entrypoint: string,
): string => {
  const resourcesPath = process.env.STELLA_APP_RESOURCES_PATH?.trim();
  if (resourcesPath) {
    const packaged = path.join(resourcesPath, packageName, "bin", entrypoint);
    if (existsSync(packaged)) {
      return packaged;
    }
  }
  return path.join(stellaAppDir, "packages", packageName, "bin", entrypoint);
};

const resolveRuntimeCliPath = (fileName: string) =>
  resolveBundledRuntimeFile(`kernel/cli/${fileName}`);

export interface Interface {
  readonly tryCurrent: () => RuntimeRunner | null;
  readonly current: () => RuntimeRunner;
  readonly joined: () => Promise<RuntimeRunner>;
  readonly ensureInitialized: () => Promise<RuntimeRunner>;
  readonly awaitBuildSettled: () => Promise<RuntimeRunner | null>;
  readonly openDrive: () => void;
  readonly readyError: () => string | null;
}

export const make = (args: {
  activation?: Promise<void>;
  hostBus: HostBus.Interface;
  config: SessionConfig.Interface;
  storage: SessionStorage.Interface;
  cliBridge: CliBridge.Interface;
  runnerCell: RunnerCell.Interface;
  runnerModule: RunnerModule.Interface;
  addFinalizer: (finalizer: SessionStorage.SessionFinalizer) => void;
  /** Whether commands from before this worker may still run. They may be another account's, so the Drive waits. */
  commandsLeft: () => boolean;
}): Interface => {
  let openDrive = () => {};
  const {
    hostBus,
    config,
    storage,
    cliBridge,
    runnerCell,
    runnerModule,
    addFinalizer,
  } = args;
  const init = config.get();
  // With no app attached (a quit, or a relaunched app that attaches only once this worker has gone) there is no one to
  // ask, and waiting for one held every quit and runtime restart on the 4 s work-interrupt timeout: the last
  // fingerprints stand in, and what is told to a task later is redacted again then. In the worker's own host this
  // count is that host's link, which stays up through a quit, so the app-facing relay asks only an app attached at
  // that moment too (ATTACHED_ONLY_HANDLERS in host/client-server.ts).
  setSecureValueFingerprintSource(() =>
    hostBus.attachedClientCount() > 0
      ? hostBus.request(METHOD_NAMES.HOST_SECURE_VALUE_FINGERPRINTS, {})
      : Promise.reject(new Error("No app is attached to read saved values from.")),
  );
  let deviceSignerPromise: ReturnType<typeof createRemoteDeviceSigner> | null =
    null;
  const getDeviceSigner = () => {
    const pending =
      deviceSignerPromise ??
      createRemoteDeviceSigner((params) =>
        hostBus.request(
          HOST_DEVICE_SIGNING_METHOD,
          params,
          { retryOnDisconnect: true },
        ),
      );
    deviceSignerPromise = pending;
    void pending.catch(() => {
      if (deviceSignerPromise === pending) deviceSignerPromise = null;
    });
    return pending;
  };

  /** Asked again after a lost connection, so the app is told whose work asks and checks that itself. */
  const ofWork = <T extends object>(payload: T): T & { workAccount?: string } => {
    const workAccount = currentWorkAccount();
    return workAccount === undefined ? payload : { ...payload, workAccount };
  };

  const runnerOptions: StellaHostRunnerOptions = {
    ...(args.activation ? { activation: args.activation } : {}),
    deviceId: config.deviceId,
    stellaAppDir: init.stellaAppDir,
    stellaDataDir: init.stellaDataDirPath,
    runtimeStore: storage.runtimeStore,
    appendLocalChatEvent: (eventArgs) => {
      storage.appendChatEventAndNotify(eventArgs);
    },
    askUser: (payload, signal) =>
      hostBus.requestUserAsk(
        METHOD_NAMES.HOST_ASK_USER_REQUEST,
        ofWork(payload),
        signal,
      ),
    requestSecureInput: (payload, signal) =>
      hostBus
        .requestUserAsk(METHOD_NAMES.HOST_SECURE_INPUT_REQUEST, ofWork(payload), signal)
        .finally(invalidateSecureValueFingerprints),
    useSecureValue: async (payload) =>
      await hostBus.request(METHOD_NAMES.HOST_SECURE_VALUE_USE, ofWork(payload), {
        retryOnDisconnect: true,
      }),
    revealSecureValueForFill: async (payload) =>
      await hostBus.request(
        METHOD_NAMES.HOST_SECURE_VALUE_REVEAL_FOR_FILL,
        ofWork(payload),
        { retryOnDisconnect: true },
      ),
    requestBrowserExtensionConnect: (payload, signal) =>
      hostBus.requestConnectCard(
        METHOD_NAMES.HOST_BROWSER_EXTENSION_CONNECT_REQUEST,
        payload as Record<string, unknown>,
        signal,
      ),
    requestConnectorConnection: (payload, signal) =>
      hostBus.requestConnectCard(
        METHOD_NAMES.HOST_CONNECTOR_CONNECT_REQUEST,
        ofWork(payload as Record<string, unknown>),
        signal,
      ),
    requestLinkedFileCopyPermission: async () => {
      try {
        return (await hostBus.request(METHOD_NAMES.HOST_LINKED_FILE_COPY_PERMISSION, undefined, {
          timeoutMs: REQUEST_BUDGET_MS.call,
        })) === true;
      } catch {
        return false;
      }
    },
    requestRuntimeAuthRefresh: async (payload) =>
      await hostBus.request(METHOD_NAMES.HOST_RUNTIME_AUTH_REFRESH, payload, {
        retryOnDisconnect: true,
        timeoutMs: REQUEST_BUDGET_MS.call,
      }),
    requestChallengeToken: async () => {
      const token = await hostBus.request(
        HOST_CHALLENGE_TOKEN_METHOD,
        undefined,
        { retryOnDisconnect: true },
      );
      return typeof token === "string" && token.trim()
        ? token.trim()
        : undefined;
    },
    getDeviceSigner,
    scheduleApi: {
      listCronJobs: async (options) =>
        await hostBus.request(
          METHOD_NAMES.INTERNAL_SCHEDULE_LIST_CRON_JOBS,
          ofWork(options ?? {}),
          { retryOnDisconnect: true },
        ),
      listHeartbeats: async () =>
        await hostBus.request(
          METHOD_NAMES.INTERNAL_SCHEDULE_LIST_HEARTBEATS,
          ofWork({}),
          { retryOnDisconnect: true },
        ),
      addCronJob: async (input) =>
        await hostBus.request(
          METHOD_NAMES.INTERNAL_SCHEDULE_ADD_CRON_JOB,
          ofWork(input),
          { retryOnDisconnect: true },
        ),
      updateCronJob: async (jobId, patch) =>
        await hostBus.request(
          METHOD_NAMES.INTERNAL_SCHEDULE_UPDATE_CRON_JOB,
          ofWork({
            jobId,
            patch,
          }),
          { retryOnDisconnect: true },
        ),
      removeCronJob: async (jobId) =>
        await hostBus.request(
          METHOD_NAMES.INTERNAL_SCHEDULE_REMOVE_CRON_JOB,
          ofWork({
            jobId,
          }),
          { retryOnDisconnect: true },
        ),
      runCronJob: async (jobId) =>
        await hostBus.request(
          METHOD_NAMES.INTERNAL_SCHEDULE_RUN_CRON_JOB,
          ofWork({
            jobId,
          }),
          { retryOnDisconnect: true },
        ),
      getHeartbeatConfig: async (conversationId) =>
        await hostBus.request(
          METHOD_NAMES.INTERNAL_SCHEDULE_GET_HEARTBEAT_CONFIG,
          ofWork({
            conversationId,
          }),
          { retryOnDisconnect: true },
        ),
      upsertHeartbeat: async (input) =>
        await hostBus.request(
          METHOD_NAMES.INTERNAL_SCHEDULE_UPSERT_HEARTBEAT,
          ofWork(input),
          { retryOnDisconnect: true },
        ),
      runHeartbeat: async (conversationId) =>
        await hostBus.request(
          METHOD_NAMES.INTERNAL_SCHEDULE_RUN_HEARTBEAT,
          ofWork({
            conversationId,
          }),
          { retryOnDisconnect: true },
        ),
    },
    stellaBrowserBinPath: resolveDesktopCliEntrypoint(
      init.stellaAppDir,
      "stella-browser",
      "stella-browser.js",
    ),
    stellaOfficeBinPath: resolveDesktopCliEntrypoint(
      init.stellaAppDir,
      "stella-office",
      "stella-office.js",
    ),
    stellaComputerCliPath: resolveRuntimeCliPath("stella-computer.js"),
    stellaMediaCliPath: resolveRuntimeCliPath("stella-media.js"),
    stellaXApiCliPath: resolveRuntimeCliPath("stella-x-api.js"),
    ...(cliBridge.socketPath
      ? { cliBridgeSocketPath: cliBridge.socketPath }
      : {}),
    requestMedia: cliBridge.requestMedia,
    requestXApi: cliBridge.requestXApi,
  };

  let runnerReadyError: string | null = null;
  const buildPromise: Promise<RuntimeRunner | null> = (async () => {
    const { createStellaHostRunner } = await runnerModule.load();
    const runner = createStellaHostRunner(runnerOptions);
    const cfg = config.get();
    runner.setBackendUrl(cfg.backendUrl ?? null);
    runner.setAccount(cfg.account);
    if (args.commandsLeft()) openDrive = runner.holdDrive();
    runner.setAuthToken(cfg.authToken);
    runner.setHasConnectedAccount(cfg.hasConnectedAccount);
    runner.setCloudSyncEnabled(cfg.cloudSyncEnabled);
    runnerCell.set(runner);
    runner.start();
    return runner;
  })().catch((error: unknown) => {
    const message =
      error instanceof Error
        ? error.message
        : String(error ?? "Runtime runner failed to start.");
    runnerReadyError = message;
    console.error("[runtime-worker] Runner failed to start:", message);
    throw error;
  });
  const settled = buildPromise.catch(() => null);

  addFinalizer(async () => {
    await settled;
    const runner = runnerCell.get();
    runnerCell.set(null);
    await runner?.stop();
  });

  const tryCurrent = () => runnerCell.get();

  const notReadyError = (): RunnerUnavailableError | Error =>
    runnerReadyError ? new Error(runnerReadyError) : new RunnerUnavailableError();

  const current = (): RuntimeRunner => {
    const runner = runnerCell.get();
    if (!runner) {
      throw notReadyError();
    }
    return runner;
  };

  const joined = async (): Promise<RuntimeRunner> => {
    await settled;
    return current();
  };

  const ensureInitialized = async (): Promise<RuntimeRunner> => {
    const runner = await joined();
    await runner.waitUntilInitialized();
    return runner;
  };

  return {
    tryCurrent,
    current,
    joined,
    ensureInitialized,
    awaitBuildSettled: () => settled,
    openDrive: () => openDrive(),
    readyError: () => runnerReadyError,
  };
};
