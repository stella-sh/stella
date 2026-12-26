import { tokenSubject } from "./runner/backend-session.js";
import { sendNewerFields } from "@stella/contracts/scheduled-runs";
import { computerOnlyProviderOf } from "@stella/contracts/backend/providers";
import { BackendRequestError } from "@stella/contracts/backend/client";
import { readAgentMessageDelivery, readAgentStopResult } from "@stella/contracts/backend/agent-threads";
import { takeEndedCommands, writeBackgroundExitLog } from "./runner/background-exit-wake.js";
import { redactSecureValues } from "./shared/secure-value-redaction.js";
import { driveStarting, setDriveAccess } from "./drive-sync/drive-access.js";
import { driveOpenFolder, serveDriveOpens } from "./drive-sync/drive-open.js";
import {
  createRunnerContext,
  getConfiguredModel,
  resolveAgent,
  resolveAgentModelRoute,
} from "./runner/context.js";
import type { WebSearchResult } from "@stella/contracts/backend/search";
import { accountOfToken, claimWaitingWork, isOtherAccounts, OtherAccountError } from "./shared/work-accounts.js";
import { forkDelayedCall, raceWithTimeoutError } from "./runner/cloud-effect-runtime.js";
import { scheduleRemotePromptRevalidation } from "./prompts/remote-prompts.js";
import { createRunnerPiTools } from "./runner/pi-tools.js";
import { pushedDevices } from "./runner/execution-context.js";
import { createRuntimeInitialization } from "./runner/runtime-initialization.js";
import { createAgentReportInbox } from "./runner/agent-report-inbox.js";
import {
  completeComputerThread,
  createComputerAgentCloudRecords,
} from "./runner/computer-agent-cloud-records.js";
import { createClaudeSessionSync } from "./runner/claude-session-sync.js";
import { resolveJwtOwnerScope } from "@stella/node-shared/shared/jwt-owner-scope.js";
import {
  claudeSessionSyncSink,
  setClaudeSessionSyncSink,
} from "./integrations/claude-code-session-sync-sink.js";
import { getClaudeCodeConfig } from "./storage/local-llm-credential-access.js";
import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import {
  canResolveRunnerLlmRoute,
  resolveRunnerLlmRouteWithMetadata,
} from "./runner/model-selection.js";
import { sanitizeStellaBase } from "./runner/shared.js";
import { readLocalOwnerEndpoint } from "./local-owner-endpoint.js";
import { hostname } from "node:os";
import path from "node:path";
import { lstat } from "node:fs/promises";
import { withDeadline } from "@stella/contracts/request-deadline";
import type {
  AgentHealth,
  PiReportDelivery,
  RunnerPublicApi,
  StellaHostRunnerOptions,
} from "./runner/types.js";

const AGENT_CONTROL_TIMEOUT_MS = 20_000;
const DRIVE_PASS_WAIT_MS = 15_000;
const DRIVE_KEEP_START_WAIT_MS = 5_000;

const withinAgentControlTimeout = <A>(call: Promise<A>, message: string): Promise<A> =>
  raceWithTimeoutError(
    call,
    AGENT_CONTROL_TIMEOUT_MS,
    () => new BackendRequestError({ code: "UNAVAILABLE", message, retryable: true, reason: "timeout" }),
  );

export type { StellaHostRunnerOptions } from "./runner/types.js";

import type { ToolResult } from "./tools/types.js";

type GoogleWorkspaceAuthResult = {
  connected: boolean;
  unavailable?: boolean;
  email?: string;
  name?: string;
};

const getGoogleWorkspaceRecord = (
  value: unknown,
): Record<string, unknown> | null =>
  value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;

const getGoogleWorkspaceString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const getGoogleWorkspacePrimaryArrayField = (
  value: unknown,
  fieldName: string,
): string | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }

  for (const entry of value) {
    const record = getGoogleWorkspaceRecord(entry);
    const fieldValue = getGoogleWorkspaceString(record?.[fieldName]);
    if (fieldValue) {
      return fieldValue;
    }
  }

  return undefined;
};

export const parseGoogleWorkspaceProfile = (
  value: unknown,
): { email?: string; name?: string } => {
  const record = getGoogleWorkspaceRecord(value);
  if (!record) {
    return {};
  }

  return {
    email:
      getGoogleWorkspacePrimaryArrayField(record.emailAddresses, "value") ??
      getGoogleWorkspaceString(record.emailAddress) ??
      getGoogleWorkspaceString(record.email),
    name:
      getGoogleWorkspacePrimaryArrayField(record.names, "displayName") ??
      getGoogleWorkspacePrimaryArrayField(record.names, "unstructuredName") ??
      getGoogleWorkspaceString(record.displayName),
  };
};

const parseGoogleProfileResult = (
  result: ToolResult,
): GoogleWorkspaceAuthResult => {
  if ("error" in result) return { connected: false };
  const response = result.result;
  if (typeof response === "string") {
    try {
      const data = JSON.parse(response);
      return {
        connected: true,
        ...parseGoogleWorkspaceProfile(data),
      };
    } catch {
      return { connected: false };
    }
  }
  if (!response || typeof response !== "object") {
    return { connected: false };
  }
  return {
    connected: true,
    ...parseGoogleWorkspaceProfile(response),
  };
};

export const createStellaHostRunner = (
  options: StellaHostRunnerOptions,
): RunnerPublicApi => {
  const context = createRunnerContext(options);
  context.toolHost.setToolCallHooks(context.hookEmitter);
  process.env.STELLA_DRIVE = path.join(context.stellaDataDir, "drive");
  // Where the code tool and agent shells ask for Drive files kept online only (drive-sync/drive-open.ts).
  process.env.STELLA_DRIVE_OPEN_DIR = driveOpenFolder(context.stellaDataDir);
  let staged = Boolean(options.activation);
  let driveSyncStopped = false;
  let driveSyncHandle: import("./drive-sync/drive-sync.js").DriveSync | null = null;
  let driveSyncStartPromise: Promise<void> | null = null;
  let driveOpens: { stop: () => Promise<void> } | null = null;
  // This process works for one account. Another one's sign-in is for the process that replaces it (see `accountLeft` in
  // the app's runtime-host-adapter.js), so what still runs here never goes out with it, nor with the free trial.
  let account: string | null = null;
  let driveHolds = 0;
  let othersRan = false;
  const resolveDriveAuth = () => {
    if (driveHolds > 0) return null;
    const baseUrl = context.state?.backendUrl?.trim();
    const authToken = context.state?.authToken?.trim();
    if (baseUrl && authToken) {
      const scope = resolveJwtOwnerScope(authToken);
      return scope ? { baseUrl, authToken, owner: `${baseUrl}\0${scope}` } : null;
    }
    // Signed in, but the sign-in isn't confirmed (offline, or still starting): the folder stays the account's, with
    // nothing synced until it is. Only a real sign-out hands it to the signed-out local Drive,
    // which parks the account's folder; an account switch shows up as a token for another owner.
    if (account || context.state.hasConnectedAccount === true) return null;
    const local = readLocalOwnerEndpoint(context.stellaDataDir);
    return local ? { baseUrl: local.baseUrl, authToken: local.token, owner: "local" } : null;
  };
  const ensureDriveSyncStarted = () => {
    if (staged || driveSyncStopped || driveSyncHandle || driveSyncStartPromise) return;
    // A signed-in account's sync starts even before its sign-in is confirmed, so its folder works offline: files kept
    // here open, and one kept online only is reported as needing a connection.
    if (!resolveDriveAuth() && !account && context.state.hasConnectedAccount !== true) return;
    driveStarting(true);
    driveSyncStartPromise = import("./drive-sync/drive-sync.js")
      .then(async ({ startDriveSync }) => {
        if (driveSyncStopped) return;
        const sync = startDriveSync({
          stellaDataDir: context.stellaDataDir,
          deviceName: hostname().trim() || context.deviceId,
          deviceId: context.deviceId,
          ownerScopeOf: resolveJwtOwnerScope,
          accountOf: tokenSubject,
          account: () => account ?? undefined,
          held: () => driveHolds > 0,
          othersRan: () => othersRan,
          getAuth: resolveDriveAuth,
          // STELLA_DRIVE_KEEP_ALL=1 keeps every Drive file downloaded on this computer.
          onDemand: process.env.STELLA_DRIVE_KEEP_ALL !== "1",
          onLog: (event, fields) => console.warn(`[drive-sync] ${event}`, fields),
        });
        driveSyncHandle = sync;
        const access = { folder: sync.folder, drive: sync, isOpen: sync.isOpen, isBlocked: sync.isBlocked };
        setDriveAccess(access);
        driveOpens = await serveDriveOpens(access, driveOpenFolder(context.stellaDataDir)).catch((error: unknown) => {
          console.warn("[drive-open] not serving:", error instanceof Error ? error.message : String(error));
          return null;
        });
      })
      .catch((error: unknown) => {
        driveSyncStartPromise = null;
        driveStarting(false);
        console.warn("[drive-sync] lazy start failed:", error instanceof Error ? error.message : String(error));
      });
  };
  const driveSync = {
    nudge: () => {
      if (driveSyncHandle) {
        driveSyncHandle.nudge();
        return;
      }
      ensureDriveSyncStarted();
    },
    stop: async () => {
      driveSyncStopped = true;
      await driveSyncStartPromise?.catch(() => undefined);
      if (driveSyncHandle) setDriveAccess(null);
      await driveOpens?.stop();
      await driveSyncHandle?.stop();
    },
  };
  ensureDriveSyncStarted();
  let restartReportInbox = () => {};
  let resumeComputerAgentCloudRecords = () => {};
  let resumeClaudeSessionSync = () => {};
  const setAccount = (value: string | null | undefined) => {
    account ??= value ?? null;
  };
  const setAuthToken = (value: string | null) => {
    const subject = tokenSubject(value?.trim() || null);
    if (account && subject && subject !== account) return;
    account ??= subject;
    if (process.env.STELLA_LLM_PROXY_TOKEN) return;
    const prev = context.state.authToken?.trim() || null;
    const next = value?.trim() || null;
    if (next === prev) return;
    claimWaitingWork(accountOfToken(next));
    context.state.authToken = value;
    context.backend.noteAuthToken();
    driveSync.nudge();
    if (next) {
      restartReportInbox();
      resumeComputerAgentCloudRecords();
      resumeClaudeSessionSync();
      context.cloudTranscript.resume();
    }
  };
  const setHasConnectedAccount = (value: boolean) => {
    const changed = context.state.hasConnectedAccount !== Boolean(value);
    context.state.hasConnectedAccount = Boolean(value);
    restartReportInbox();
    // Which Drive the folder holds follows sign-out and sign-in (see resolveDriveAuth).
    if (changed) driveSync.nudge();
  };
  const webSearch = async (
    query: string,
    searchOptions?: { category?: string },
  ): Promise<WebSearchResult> => {
    try {
      const trialBackendUrl = account || context.state.authToken?.trim() ? null : context.state.backendUrl?.trim();
      if (trialBackendUrl && context.getDeviceSigner) {
        const { trialWebSearch } = await import("./trial-web-search.js");
        return await trialWebSearch({
          backendUrl: trialBackendUrl,
          signer: await context.getDeviceSigner(),
          query,
          ...(searchOptions?.category ? { category: searchOptions.category } : {}),
        });
      }
      const result = await context.backend.forWork().call("search.web", {
        query,
        ...(searchOptions?.category ? { category: searchOptions.category } : {}),
      });
      return {
        text: result.text || "WebSearch returned no response.",
        results: result.results,
      };
    } catch (error) {
      return {
        text: `WebSearch failed: ${(error as Error).message}`,
        results: [],
      };
    }
  };
  if (options.requestRuntimeAuthRefresh) {
    context.requestRuntimeAuthRefresh = async (payload) => {
      const result = await options.requestRuntimeAuthRefresh?.(payload);
      if (result?.token) {
        setAuthToken(result.token);
      }
      if (result) {
        setHasConnectedAccount(result.hasConnectedAccount);
      }
      return (
        result ?? {
          authenticated: false,
          token: null,
          hasConnectedAccount: false,
          reason: "signed_out",
        }
      );
    };
  }
  context.state.webSearch = webSearch;

  const backendOf = (ownerScope: string) => context.backend.fencedClient(ownerScope, resolveJwtOwnerScope) ?? context.backend.require();
  const computerAgentCloudRecords = createComputerAgentCloudRecords({
    deviceId: context.deviceId,
    store: context.runtimeStore,
    getAuthToken: () => context.state.authToken?.trim() || null,
    backend: {
      start: async (args, ownerScope) =>
        await sendNewerFields(args as { scheduled?: true }, async (sent) => await backendOf(ownerScope).call("computerThreads.start", sent as never)),
      complete: async (args, ownerScope) =>
        await backendOf(ownerScope).call("computerThreads.complete", args as never),
      cancel: async (args, ownerScope) =>
        await backendOf(ownerScope).call("computerThreads.cancel", args as never),
      get: async (args, ownerScope) =>
        await backendOf(ownerScope).call("computerThreads.get", args as never),
    },
    onTerminalUnrecorded: (unrecorded) => {
      const note = {
        conversationId: unrecorded.conversationId,
        requestId: `agent-report-local:${unrecorded.threadId}:${unrecorded.attemptGeneration}`,
        text: unrecorded.report,
      };
      const attempt = (left: number): void => {
        const deliver = context.state.piReportDelivery;
        void (deliver ? deliver(note) : Promise.reject(new Error("Stella's chat is not ready.")))
          .then(() => console.info("[computer-agents] delivered a report the cloud could not record", unrecorded.threadId))
          .catch((error: unknown) => {
            if (left <= 0) {
              console.warn("[computer-agents] a report the cloud could not record was not delivered", unrecorded.threadId, error);
              return;
            }
            forkDelayedCall(5_000, () => attempt(left - 1));
          });
      };
      attempt(60);
    },
  });
  resumeComputerAgentCloudRecords = computerAgentCloudRecords.resume;
  const claudeSessionSync = createClaudeSessionSync({
    deviceId: context.deviceId,
    db: context.runtimeStore.db,
    leaseSuperseded: (conversationId, epoch) =>
      context.brainLeases.superseded(conversationId, epoch),
    getAuthToken: () => context.state.authToken?.trim() || null,
    getBackend: (ownerScope) => {
      const client = context.backend.fencedClient(ownerScope, resolveJwtOwnerScope);
      if (!client) return null;
      return {
        append: async (args) => await client.call("claudeSessions.append", args),
        tag: async (args) => await client.call("claudeSessions.tag", args),
        supersede: async (args) => await client.call("claudeSessions.supersede", args),
        latest: async (args) => await client.call("claudeSessions.latest", args),
        readChunk: async (args) =>
          await client.call("claudeSessions.readChunk", args),
      };
    },
  });
  setClaudeSessionSyncSink(claudeSessionSync);
  resumeClaudeSessionSync = claudeSessionSync.resume;
  claudeSessionSync.resume();
  context.brainLeases.onChange(() => claudeSessionSync.wake());
  const deliverOrchestratorNote: PiReportDelivery = async (note) => {
    const deliver = context.state.piReportDelivery;
    if (!deliver) {
      throw new Error("Stella's chat is not ready to take this yet.");
    }
    await deliver(note);
  };
  const agentReportInbox = createAgentReportInbox({
    deviceId: context.deviceId,
    getOwnerGeneration: async () =>
      (await context.backend.ownerIdentity()).ownerGeneration,
    watchReports: (args, onUpdate, onError) => {
      const client = context.backend.client();
      if (!client) return null;
      return client.watch("agentReports.forDevice", args, onUpdate, onError);
    },
    acknowledge: async (args) =>
      await context.backend.require().call("agentReports.acknowledge", args),
    canStart: () =>
      context.state.hasConnectedAccount === true &&
      Boolean(context.state.authToken?.trim()) &&
      Boolean(context.backend.client()),
    deliver: deliverOrchestratorNote,
  });
  restartReportInbox = () => {
    if (staged) return;
    if (
      context.state.hasConnectedAccount !== true ||
      !context.state.authToken?.trim()
    ) {
      agentReportInbox.stop();
      return;
    }
    queueMicrotask(() => agentReportInbox.start());
  };
  restartReportInbox();
  void options.activation?.then(() => {
    staged = false;
    if (!context.state.isRunning) return;
    restartReportInbox();
    ensureDriveSyncStarted();
  });
  const agentHealthCheck = (): AgentHealth => {
    if (!context.state.isRunning) {
      return { ready: false, reason: "Stella runtime is not started", engine: "stella" };
    }
    if (!context.state.isInitialized) {
      return { ready: false, reason: "Stella runtime is still initializing", engine: "stella" };
    }
    const orchestratorModel = getConfiguredModel(
      context,
      AGENT_IDS.ORCHESTRATOR,
      resolveAgent(context, AGENT_IDS.ORCHESTRATOR),
    );
    if (canResolveRunnerLlmRoute(context, orchestratorModel)) {
      return { ready: true, engine: "pi" };
    }
    if (!sanitizeStellaBase(context.state.backendUrl)) {
      return { ready: false, reason: "Missing backend URL", engine: "pi" };
    }
    if (!context.state.authToken?.trim()) {
      return { ready: false, reason: "Missing auth token", engine: "pi" };
    }
    return { ready: false, reason: "No usable model route", engine: "pi" };
  };
  const warmModelCatalog = async (): Promise<void> => {
    await resolveRunnerLlmRouteWithMetadata(
      context,
      AGENT_IDS.ORCHESTRATOR,
      getConfiguredModel(
        context,
        AGENT_IDS.ORCHESTRATOR,
        resolveAgent(context, AGENT_IDS.ORCHESTRATOR),
      ),
      undefined,
      { fetchUnknownModel: false },
    );
  };

  const runtimeInitialization = createRuntimeInitialization(context, {
    disposeBackendClient: () => context.backend.dispose(),
    flushBeforeStop: () => claudeSessionSync.flushForShutdown(),
    shutdownTasks: async () => {
      await driveSync.stop();
      computerAgentCloudRecords.stop();
      claudeSessionSync.stop();
      if (claudeSessionSyncSink() === claudeSessionSync) {
        setClaudeSessionSyncSink(null);
      }
    },
  });

  return {
    deviceId: context.deviceId,
    hookEmitter: context.hookEmitter,
    setBackendUrl: (value) => {
      context.backend.setBackendUrl(value);
      driveSync.nudge();
      scheduleRemotePromptRevalidation();
      queueMicrotask(() => agentReportInbox.start());
      computerAgentCloudRecords.resume();
      claudeSessionSync.resume();
    },
    setAccount,
    /** Another account's commands still ran when this one came (see drive-sync's sortOut). */
    noteOthersRan: () => {
      othersRan = true;
    },
    /** Another account just signed in: this one's Drive folder goes to its place before anything else happens. */
    leaveDrive: async (busy: boolean): Promise<boolean> => {
      driveSyncStopped = true;
      await driveSyncStartPromise?.catch(() => undefined);
      return (await driveSyncHandle?.leave(busy)) ?? false;
    },
    holdDrive: () => {
      driveHolds += 1;
      let held = true;
      // Whoever's folder stands there is put aside right away.
      driveSync.nudge();
      return () => {
        if (!held) return;
        held = false;
        driveHolds -= 1;
        driveSync.nudge();
      };
    },
    setAuthToken,
    setHasConnectedAccount,
    setCloudSyncEnabled: (enabled) => {
      context.state.cloudSyncEnabled = Boolean(enabled);
    },
    setPiReportDelivery: (delivery) => {
      if (delivery) context.state.piReportDelivery = delivery;
      else delete context.state.piReportDelivery;
    },
    setAgentHistoryQuery: (query) => {
      if (query) context.state.agentHistoryQuery = query;
      else delete context.state.agentHistoryQuery;
    },
    setBackgroundExitTarget: (target) => {
      if (target) context.state.backgroundExitTarget = target;
      else delete context.state.backgroundExitTarget;
    },
    backgroundExits: {
      arm: (args) => context.state.backgroundExitWake?.arm(args) ?? [],
      disarm: (owner) => context.state.backgroundExitWake?.disarm(owner),
      stop: async (sessionIds) => {
        await Promise.all(sessionIds.map((sessionId) => context.toolHost.stopTaskShell(sessionId)));
      },
      settle: (sessionIds) => {
        // One a wake claimed and never acknowledged is listed too. One still running isn't: its exit is still to be told.
        const ended = new Set(context.toolHost.listUntoldTaskExits().map((exit) => exit.sessionId));
        for (const sessionId of sessionIds) {
          if (!ended.has(sessionId)) continue;
          context.toolHost.claimShellExit(sessionId);
          context.toolHost.ackShellExit(sessionId);
        }
      },
      untold: (agentId) => context.toolHost.listUntoldTaskShells(agentId),
      takeEnded: async (agentId) =>
        await takeEndedCommands(context.toolHost, agentId, (sessionId, contents) =>
          writeBackgroundExitLog(context.stellaDataDir, sessionId, contents),
        ),
      endAgentSessions: async (agentId) => {
        context.state.backgroundExitWake?.disarm(agentId);
        const owned = context.toolHost.listRunningTaskShells().filter((shell) => shell.agentId === agentId);
        await Promise.all(owned.map((shell) => context.toolHost.stopTaskShell(shell.sessionId)));
        return owned.length;
      },
    },
    piCloudAgentThreads: context.piCloudAgentThreads,
    deliverOrchestratorNote,
    start: runtimeInitialization.start,
    stop: async () => {
      agentReportInbox.stop();
      await runtimeInitialization.stop();
    },
    waitUntilInitialized: async (options?: { verifyStartup?: boolean }) => {
      if (context.state.initializationPromise) {
        await context.state.initializationPromise;
      }
      if (options?.verifyStartup) runtimeInitialization.verifyStartup();
    },
    getStellaSiteAuth: () => {
      const baseUrl = context.state.backendUrl?.trim();
      const authToken = context.state.authToken?.trim();
      return baseUrl && authToken ? { baseUrl, authToken } : null;
    },
    getStellaTrialSite: () => {
      const baseUrl = context.state.backendUrl?.trim();
      return baseUrl && !account && !context.state.authToken?.trim() ? { baseUrl } : null;
    },
    pushedDevices: () =>
      context.state.authToken?.trim() ? pushedDevices(context.backend.client()) : undefined,
    loadExecutionContext: async () => await context.loadExecutionContext?.(),
    loadAccountStanding: async () => await context.loadAccountStanding?.(),
    killAllShells: () => context.toolHost.killAllShells(),
    shellKeepers: context.toolHost.shellKeepers,
    runningTaskShells: () => context.toolHost.listRunningTaskShells(),
    untoldTaskExits: async () => await redactSecureValues(context.toolHost.listUntoldTaskExits()),
    onTaskShellsChanged: (listener) => context.toolHost.onTaskShellsChanged(listener),
    piTools: createRunnerPiTools(context),
    agentHealthCheck,
    reloadExtensions: async () => {
      const startedAt = performance.now();
      const result = await runtimeInitialization.reloadUserExtensions();
      if (result.status !== "reloaded") {
        return { reloaded: false, reason: result.reason ?? result.status, loadFailed: result.status === "load-failed" };
      }
      return {
        reloaded: true,
        extensionsPath: context.paths.extensionsPath,
        tools: context.toolHost.getToolCatalog().length,
        ms: Math.round((performance.now() - startedAt) * 10) / 10,
      };
    },
    warmModelCatalog,
    resolveImageTarget: async (agentType = AGENT_IDS.ORCHESTRATOR) => {
      try {
        const { resolvedLlm } = await resolveAgentModelRoute(
          context,
          agentType,
        );
        return {
          provider: resolvedLlm.model.provider,
          api: resolvedLlm.model.api,
          modelId: resolvedLlm.model.id,
        };
      } catch {
        return null;
      }
    },
    webSearch,
    publishLinkedFiles: (text: string, conversationId: string) => context.publishLinkedFiles(text, conversationId),
    restoreClaudeCodeSession: async ({ threadId, cwd, atJournalSeq }) => {
      const [claudeConfig, { resolveAgentWorkingDirectory }] = await Promise.all([
        getClaudeCodeConfig(),
        import("./agent-runtime/shared.js"),
      ]);
      const workingFolder =
        cwd?.trim() ||
        resolveAgentWorkingDirectory({
          agentType: AGENT_IDS.ORCHESTRATOR,
          stellaAppDir: context.stellaAppDir,
          stellaDataDir: context.stellaDataDir,
        });
      if (!workingFolder) {
        throw new Error("No working folder to restore the session into.");
      }
      return await claudeSessionSync.restore({
        threadId,
        configDir: claudeConfig.configDir ?? null,
        cwd: workingFolder,
        ...(atJournalSeq !== undefined ? { atJournalSeq } : {}),
      });
    },
    flushClaudeSessionSync: (timeoutMs) => claudeSessionSync.flush(timeoutMs),
    brainLeases: {
      note: (conversationId, record) => context.brainLeases.note(conversationId, record),
      holds: (conversationId) => context.brainLeases.holds(conversationId),
      claim: (conversationId) => context.brainLeases.claim(conversationId),
      beganUnder: (conversationId, epoch) => context.brainLeases.beganUnder(conversationId, epoch),
    },
    cloudJournal: {
      begin: (request) => context.cloudTranscript.begin(request),
      promptSeq: (conversationId, ack) =>
        context.cloudTranscript.promptSeq(conversationId, ack),
      finish: (request) => context.cloudTranscript.finish(request),
      finishOutcome: (conversationId, localTurnId) =>
        context.cloudTranscript.finishOutcome(conversationId, localTurnId),
      append: (request) => context.cloudTranscript.append(request),
      history: (conversationId) => context.cloudTranscript.history(conversationId),
      priorTurnPromptSeq: (conversationId, throughSeq) =>
        context.cloudTranscript.priorTurnPromptSeq(conversationId, throughSeq),
      ownerGeneration: (conversationId) => context.cloudOwnerGeneration(conversationId),
    },
    computerAgents: {
      start: (args) => computerAgentCloudRecords.create(args),
      complete: (args) => computerAgentCloudRecords.complete(args),
      dropQueuedStarts: (threadId) => computerAgentCloudRecords.dropQueuedStarts(threadId),
      reconcile: async (elsewhere) => {
        const backend = context.backend.client();
        if (!backend || !context.state.authToken?.trim()) return { settled: [] };
        const ownerGeneration = await context.cloudOwnerGeneration();
        const fence = { originDeviceId: context.deviceId, ownerGeneration };
        const { reconcileComputerAgents } = await import("./runner/computer-agent-reconcile.js");
        return await reconcileComputerAgents({
          running: async () =>
            await backend.call("computerThreads.running", fence),
          complete: async (input) =>
            await completeComputerThread(
              async (args) =>
                await backend.call("computerThreads.complete", args as never),
              { ...fence, ...input },
            ),
          cancel: async (input) =>
            await backend.call("computerThreads.cancel", { ...fence, ...input }),
          standing: elsewhere,
          pending: (threadId) => computerAgentCloudRecords.hasPending(threadId),
        });
      },
    },
    usageLimits: {
      note: async (args) =>
        await context.backend.forWork().call("usageLimits.note", {
          ...args,
          ownerGeneration: await context.cloudOwnerGeneration(),
          originDeviceId: context.deviceId,
        }),
      resume: async (args) => await context.backend.require().call("usageLimits.resume", args),
    },
    signInAlert: async (args) =>
      await context.backend.forWork().call("phone.notifySignIn", { ...args, deviceId: context.deviceId }),
    notifyActivity: async ({ title, ...args }) => {
      const phone = context.backend.forWork();
      try {
        return await phone.call("phone.notifyActivity", { ...args, ...(title ? { title } : {}) });
      } catch (error) {
        // An older cloud takes the kind alone.
        if ((error as { code?: unknown } | null)?.code !== "BAD_REQUEST") throw error;
        return await phone.call("phone.notifyActivity", { kind: args.kind });
      }
    },
    safeguards: {
      resolve: async (args) => await context.backend.forWork().call("safeguards.resolve", args),
    },
    agentThreads: {
      directory: async (conversationId, threadIds) =>
        await withinAgentControlTimeout(
          context.backend
            .forWork()
            .call("agentThreads.directory", { conversationId, ...(threadIds?.length ? { threadIds } : {}) }),
          "Stella's cloud did not list your agents and sessions within 20s.",
        ),
      history: async (args) =>
        await withinAgentControlTimeout(
          context.backend.forWork().call("agentLogs.history", args),
          "Stella's cloud did not answer within 20s with that thread's history.",
        ),
      sessionHistory: async (conversationId, query) => {
        const baseUrl = context.state.backendUrl?.trim();
        const authToken = (context.state.authToken ?? "").trim();
        if (!baseUrl || !authToken) throw new Error("Sign in to Stella to read another chat's history.");
        if (isOtherAccounts(authToken)) throw new OtherAccountError();
        const response = await fetch(
          `${baseUrl.replace(/\/+$/, "")}/conversations/${encodeURIComponent(conversationId)}/history/query`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${authToken}`, "content-type": "application/json" },
            body: JSON.stringify({ ...query, forModel: true }),
            signal: AbortSignal.timeout(30_000),
          },
        );
        const body = (await response.json().catch(() => null)) as unknown;
        if (!response.ok) {
          throw new Error(
            body && typeof body === "object" && "error" in body
              ? String((body as { error: unknown }).error)
              : `history request failed (${response.status}).`,
          );
        }
        return body;
      },
      message: async (args) =>
        readAgentMessageDelivery(
          await withinAgentControlTimeout(
            (async () =>
              await context.backend.forWork().call("agentThreads.message", {
                ...args,
                ownerGeneration: await context.cloudOwnerGeneration(),
              }))(),
            "Stella's cloud did not answer within 20s, so the message may not have been delivered. Read its thread (history) before sending it again.",
          ),
        ),
      stop: async (args) =>
        readAgentStopResult(
          await withinAgentControlTimeout(
            (async () =>
              await context.backend.forWork().call("agentThreads.stop", {
                ...args,
                ownerGeneration: await context.cloudOwnerGeneration(),
              }))(),
            "Stella's cloud did not answer within 20s, so the stop may not have reached the agent. Read history.threads() for it, then try again.",
          ),
        ),
      note: async (args) => {
        await withinAgentControlTimeout(
          (async () =>
            await context.backend.forWork().call("agentReports.note", {
              ...args,
              ownerGeneration: await context.cloudOwnerGeneration(),
            }))(),
          "Stella's cloud did not answer within 20s, so the note may not have reached Stella. Put what it needs in your final report.",
        );
      },
      move: async (args) =>
        await withinAgentControlTimeout(
          (async () => {
            const execution =
              args.targetDeviceId.trim().toLowerCase() === "cloud"
                ? await context.piCloudAgentThreads.execution(undefined)
                : undefined;
            return await context.backend.forWork().call("agentThreads.move", {
              ...args,
              ...(execution ? { execution } : {}),
              ownerGeneration: await context.cloudOwnerGeneration(),
            });
          })(),
          "Stella's cloud did not answer within 20s, so the move may not have happened. Read history.threads() for it before trying again.",
        ),
      handoff: async (args) => {
        const execution =
          args.targetDeviceId === "cloud"
            ? await context.piCloudAgentThreads.execution(computerOnlyProviderOf(args.model) ? undefined : args.model)
            : undefined;
        const ownerGeneration = await context.cloudOwnerGeneration();
        return await sendNewerFields(args, async (sent) =>
          await context.backend.forWork().call(
            "agentThreads.handoff",
            {
              ...sent,
              ...(execution ? { execution } : {}),
              fromDeviceId: context.deviceId,
              ownerGeneration,
            },
            { idempotent: false },
          ),
        );
      },
      settleMove: async (args) =>
        await context.backend.forWork().call("agentThreads.settleMove", {
          ...args,
          ownerGeneration: await context.cloudOwnerGeneration(),
        }),
      noteModel: async (args) =>
        await context.backend.forWork().call("agentThreads.noteModel", {
          ...args,
          deviceId: context.deviceId,
          ownerGeneration: await context.cloudOwnerGeneration(),
        }),
    },
    agentLogs: {
      append: async (args) => await context.backend.forWork().call("agentLogs.append", args),
      read: async (args) => await context.backend.forWork().call("agentLogs.read", args),
    },
    driveKeepState: async (paths) => {
      ensureDriveSyncStarted();
      if (driveSyncStartPromise) {
        await withDeadline({ label: "Drive sync start", timeoutMs: DRIVE_KEEP_START_WAIT_MS }, () => driveSyncStartPromise ?? Promise.resolve()).catch(() => undefined);
      }
      if (driveSyncHandle) return driveSyncHandle.keepState(paths);
      // Still starting: not an answer yet.
      if (!driveSyncStopped && driveSyncStartPromise) return { onDemand: false, states: [], pending: true };
      return { onDemand: false, states: [] };
    },
    driveEnsureLocal: async (paths) => {
      ensureDriveSyncStarted();
      await driveSyncStartPromise?.catch(() => undefined);
      const sync = driveSyncHandle;
      if (!sync) return paths.map((given) => ({ path: given, state: "failed" as const, offline: false, error: "Stella Drive isn't syncing on this computer" }));
      // A file another computer made while this runtime slept isn't in the folder until a sync pass brings it.
      const missing = await Promise.all(paths.map((given) => lstat(path.resolve(sync.folder, given)).then(() => false, () => true)));
      if (missing.some(Boolean)) {
        sync.nudge();
        await withDeadline({ label: "Drive sync pass", timeoutMs: DRIVE_PASS_WAIT_MS }, () => sync.idle()).catch(() => undefined);
      }
      return await sync.ensureLocal(paths);
    },
    /** Once a sync pass that begins now is through, or after a while. */
    driveSettled: async () => {
      driveSync.nudge();
      await driveSyncStartPromise?.catch(() => undefined);
      await withDeadline({ label: "Drive sync pass", timeoutMs: DRIVE_PASS_WAIT_MS }, async () => await driveSyncHandle?.idle()).catch(() => undefined);
    },
    driveNotices: (close) => driveSyncHandle?.notices(close) ?? { waiting: false, setAside: [] },
    driveSetKept: async (paths, kept) => {
      const sync = driveSyncHandle;
      if (!sync) throw new Error("Stella Drive isn't syncing on this computer yet.");
      // Recorded at once; downloads (or giving space back) carry on in the sync, and the Files page follows along.
      void sync.setPinned(paths, kept).catch((error: unknown) => {
        console.warn("[drive-sync] keep failed:", error instanceof Error ? error.message : String(error));
      });
      return { ok: true };
    },
    googleWorkspaceGetAuthStatus: async () => {
      const [{ listConnectorAccounts }, { GOOGLE_WORKSPACE_ACCOUNTS }] =
        await Promise.all([
          import("./connectors/accounts.js"),
          import("./google-workspace/accounts.js"),
        ]);
      const accounts = await listConnectorAccounts(
        context.stellaDataDir,
        GOOGLE_WORKSPACE_ACCOUNTS,
      );
      const primary = accounts.find((account) => account.primary);
      return {
        connected: accounts.length > 0,
        ...(primary?.email ? { email: primary.email } : {}),
      };
    },

    googleWorkspaceConnect: async () => {
      const { loadGoogleWorkspaceTools } = await import(
        "./google-workspace/load-google-workspace-tools.js"
      );
      const { callTool, disconnect } = await loadGoogleWorkspaceTools({
        stellaAppDir: context.stellaDataDir,
      });
      try {
        if (!callTool) return { connected: false, unavailable: true };
        return parseGoogleProfileResult(await callTool("people.getMe", {}));
      } finally {
        await disconnect().catch(() => undefined);
      }
    },

    googleWorkspaceDisconnect: async () => {
      const [{ removeAllConnectorAccounts }, { GOOGLE_WORKSPACE_ACCOUNTS }] =
        await Promise.all([
          import("./connectors/accounts.js"),
          import("./google-workspace/accounts.js"),
        ]);
      await removeAllConnectorAccounts(
        context.stellaDataDir,
        GOOGLE_WORKSPACE_ACCOUNTS,
      );
      return { ok: true };
    },
  };
};
