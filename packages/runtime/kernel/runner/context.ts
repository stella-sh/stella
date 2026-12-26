import { supportsClaudeFastMode } from "@stella/contracts/claude-usage-limit";
import { readAgentMessageDelivery, readAgentStopResult } from "@stella/contracts/backend/agent-threads";
import path from "node:path";
import { resolveRuntimeSourceAsset } from "../shared/runtime-paths.js";
import { createCloudTranscriptWriter } from "./cloud-transcript-write.js";
import { createRuntimeLogger } from "../debug.js";
import { watchNetwork } from "../shared/network-watch.js";
import { createBrainLeaseView } from "./brain-lease.js";
import { createToolHost } from "../tools/host.js";
import { HookEmitter } from "../extensions/hook-emitter.js";
import {
  getAgentRuntimeEngine,
  getModelOverride,
  getReasoningEffort,
} from "@stella/node-shared/preferences/local-preferences.js";
import type {
  RunnerContext,
  ParsedAgentLike,
  PiCloudAgentThreads,
  StellaHostRunnerOptions,
} from "./types.js";
import { computerOnlyInCloudMessage, computerOnlyProviderOf, isAccountProviderId } from "@stella/contracts/backend/providers";
import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import { parseReasoningEffortLevel } from "@stella/contracts/reasoning-effort";
import type {
  AgentModelConfigSnapshot,
  AgentModelReasoningEffort,
  AgentRuntimeEngine,
  CloudExecutionSelection,
  SpawnEngineSelection,
  SpawnReasoningEffort,
} from "@stella/contracts/agent-engine";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { supportedThinkingLevels } from "../model-thinking-levels.js";
import { getBundledCoreAgentFallback } from "../agents/agents.js";
import {
  createBackgroundExitWake,
  writeBackgroundExitLog,
} from "./background-exit-wake.js";
import { createReadinessLatch } from "../shared/readiness-latch.js";
import {
  resolveRunnerLlmRoute,
  resolveRunnerLlmRouteWithMetadata,
} from "./model-selection.js";
import {
  captureEffectiveModelConfig,
  resolveAgentEngineForRun,
  restoreSpawnEngineFromModelConfig,
  toCloudExecutionSelection,
} from "./agent-model-config.js";
import type { ResolvedLlmRoute } from "../model-routing.js";
import { createBackendSession, initialBackendUrl } from "./backend-session.js";
import { hostname } from "node:os";
import { resolveJwtOwnerScope } from "@stella/node-shared/shared/jwt-owner-scope.js";
import {
  assistantPayloadText,
  createLinkedFilePublisher,
} from "../device-files/linked-file-publisher.js";
import { raceWithTimeoutError } from "./cloud-effect-runtime.js";
import { BackendRequestError } from "@stella/contracts/backend/client";
import { readLocalOwnerEndpoint } from "../local-owner-endpoint.js";
import { accountOfToken, inWorkOf, openWorkAccounts, OtherAccountError, isOtherAccounts, signInForWork, workAccountOf } from "../shared/work-accounts.js";
import { lastOwnerGeneration, noteOwnerGeneration } from "@stella/node-shared/storage/owner-generations.js";

const AGENT_MESSAGE_TIMEOUT_MS = 15_000;
const AGENT_SPAWN_TIMEOUT_MS = 30_000;

const cloudTimeout = (message: string) => new BackendRequestError({ code: "UNAVAILABLE", message, retryable: true, reason: "timeout" });

export const createRunnerContext = ({
  deviceId,
  stellaAppDir,
  stellaDataDir,
  stellaBrowserBinPath,
  stellaOfficeBinPath,
  stellaComputerCliPath,
  stellaMediaCliPath,
  stellaXApiCliPath,
  cliBridgeSocketPath,
  requestMedia,
  requestXApi,
  askUser,
  requestSecureInput,
  useSecureValue,
  revealSecureValueForFill,
  requestBrowserExtensionConnect,
  requestConnectorConnection,
  requestRuntimeAuthRefresh,
  requestLinkedFileCopyPermission,
  requestChallengeToken,
  getDeviceSigner,
  scheduleApi,
  runtimeStore,
  appendLocalChatEvent,
}: StellaHostRunnerOptions): RunnerContext => {
  const envAuthToken = process.env.STELLA_LLM_PROXY_TOKEN ?? null;

  openWorkAccounts(stellaDataDir);
  const context = {} as RunnerContext;
  /** What a tool asks of the app itself, which uses the sign-in of now: another account's work doesn't get to it. */
  const ownWork = <F extends (...args: never[]) => Promise<unknown>>(call: F, answered = false): F =>
    (async (...args: unknown[]) => {
      const check = () => {
        if (isOtherAccounts(context.state?.authToken ?? envAuthToken)) throw new OtherAccountError();
      };
      check();
      const result = await (call as unknown as (...args: unknown[]) => Promise<unknown>)(...args);
      // What a person answered counts only from the account the work belongs to.
      const { outcome } = (result ?? {}) as { outcome?: unknown };
      if (answered && (outcome === "answered" || outcome === "declined")) check();
      return result;
    }) as unknown as F;
  const hookEmitter = new HookEmitter();
  const backend = createBackendSession(
    () => context.state,
    async () => {
      const refreshed = await context.requestRuntimeAuthRefresh?.({
        source: "subscription",
      });
      return refreshed?.authenticated ? refreshed.token : null;
    },
  );

  const getCloudOwnerGeneration = async (): Promise<string> => {
    const account = accountOfToken(context.state?.authToken ?? envAuthToken);
    const identity = await backend.ownerIdentity();
    if (!identity.ownerGeneration.trim()) {
      throw new Error("Cloud owner generation is unavailable.");
    }
    const generation = identity.ownerGeneration.trim();
    if (account && account === accountOfToken(context.state?.authToken ?? envAuthToken)) noteOwnerGeneration(stellaDataDir, account, generation);
    return generation;
  };
  /** The one of the account the chat's work belongs to, also while another one is signed in. */
  const ownerGenerationFor = async (conversationId?: string): Promise<string> => {
    const account = conversationId === undefined ? undefined : workAccountOf(conversationId);
    if (account === undefined || !isOtherAccounts(context.state?.authToken ?? envAuthToken, account)) return await getCloudOwnerGeneration();
    const last = lastOwnerGeneration(stellaDataDir, account);
    if (!last) throw new Error("The account this chat's work belongs to was never confirmed on this computer.");
    return last;
  };

  const isCloudSignedIn = () =>
    Boolean(
      context.state?.backendUrl &&
        (context.state?.authToken ?? envAuthToken ?? "").trim(),
    );
  const cloudRealtimeBaseUrl = async (): Promise<string | null> =>
    context.state?.backendUrl ?? null;

  const linkedFilePublisher = createLinkedFilePublisher({
    stellaDataDir,
    deviceId,
    deviceName: hostname().trim().slice(0, 96) || deviceId,
    getBackendUrl: () => context.state?.backendUrl ?? null,
    getAuthToken: () =>
      (context.state?.authToken ?? envAuthToken ?? "").trim() || null,
    ownerScopeOf: resolveJwtOwnerScope,
    requestLinkedFileCopyPermission,
    driveFolder: path.join(stellaDataDir, "drive"),
    onLog: (event, fields) => {
      console.warn(`[device-files] ${event}`, fields);
    },
  });

  /** Copies and records what a chat's reply links, only for the account the chat's work belongs to. */
  const publishLinkedFiles = (text: string, conversationId: string): void =>
    inWorkOf(conversationId, () => {
      if (!isOtherAccounts(context.state?.authToken ?? envAuthToken)) linkedFilePublisher.publishText(text);
    });

  const brainLeases = createBrainLeaseView(deviceId);
  const cloudTranscriptLogger = createRuntimeLogger("cloud-transcript");
  const cloudTranscript = createCloudTranscriptWriter({
    deviceId,
    store: runtimeStore,
    brainLeases,
    onAssistantRecords: (payloadJsons: string[], conversationId: string) => {
      for (const payloadJson of payloadJsons) {
        publishLinkedFiles(assistantPayloadText(payloadJson), conversationId);
      }
    },
    getAuthToken: (conversationId?: string) => {
      const token = (context.state?.authToken ?? envAuthToken ?? "").trim() || null;
      return conversationId !== undefined && inWorkOf(conversationId, () => isOtherAccounts(token)) ? null : token;
    },
    getBaseUrl: cloudRealtimeBaseUrl,
    getOwnerGeneration: ownerGenerationFor,
    isResumableTurn: (localTurnId: string) => localTurnId.startsWith("pi:"),
    onLog: (level, event, fields) => {
      cloudTranscriptLogger[level](event, fields);
    },
    ...(appendLocalChatEvent
      ? {
          onDurableDeliveryFailure: ({
            conversationId,
            localTurnId,
            userMessageId,
            message,
          }: {
            conversationId: string;
            localTurnId: string;
            userMessageId: string;
            message: string;
          }) => {
            appendLocalChatEvent({
              conversationId,
              type: "assistant_message",
              eventId: `cloud-sync-error:${deviceId}:${localTurnId}`,
              timestamp: Date.now(),
              payload: {
                text: message,
                userMessageId,
                source: "cloud-sync-error",
              },
            });
          },
        }
      : {}),
  });
  const stopNetworkWatch = watchNetwork(() => cloudTranscript.networkChanged());

  const codexRoute = (model: string, reasoningEffort: SpawnReasoningEffort | undefined) => {
    try {
      return resolveRunnerLlmRoute(context, AGENT_IDS.GENERAL, `chatgpt/${model}`, reasoningEffort);
    } catch {
      return undefined;
    }
  };

  const resolveCloudExecutionSelection = async ({
    model: modelOverride,
    spawnEngine,
    reasoningEffort,
  }: {
    model?: string;
    spawnEngine?: SpawnEngineSelection;
    reasoningEffort?: SpawnReasoningEffort;
  }): Promise<CloudExecutionSelection> => {
    const agent = resolveAgent(context, AGENT_IDS.GENERAL);
    const configuredModel = getConfiguredModel(
      context,
      AGENT_IDS.GENERAL,
      agent,
    );
    const engine = resolveAgentEngineForRun(getAgentRuntimeEngine(context.stellaDataDir), spawnEngine);
    const configuredForCloud =
      spawnEngine && !configuredModel?.startsWith("stella/") ? undefined : configuredModel;
    const model = modelOverride ?? (engine === "default" ? configuredForCloud : configuredModel);
    const codexModel =
      engine === "codex_cli"
        ? (spawnEngine?.model?.trim() ||
          (configuredModel?.startsWith("chatgpt/") ? configuredModel.slice("chatgpt/".length) : undefined) ||
          (await import("../integrations/codex-subscription.js")).getCodexSubscriptionPreferences(stellaDataDir, configuredModel).model)
        : undefined;
    const resolvedLlm =
      engine === "default"
        ? await resolveRunnerLlmRouteWithMetadata(context, AGENT_IDS.GENERAL, model, reasoningEffort)
        : ((codexModel ? codexRoute(codexModel, reasoningEffort) : undefined) ??
          resolveRunnerLlmRoute(context, AGENT_IDS.GENERAL, undefined, reasoningEffort));
    const { modelConfigSnapshot } = resolveEffectiveAgentExecutionConfig(
      context,
      {
        agentType: AGENT_IDS.GENERAL,
        model,
        resolvedLlm,
        ...(spawnEngine || codexModel
          ? { spawnEngine: codexModel ? { engine: "codex_cli" as const, model: codexModel } : spawnEngine }
          : {}),
        ...(reasoningEffort ? { spawnReasoningEffort: reasoningEffort } : {}),
      },
    );
    if (!modelConfigSnapshot) {
      throw new Error("Could not resolve the General agent's cloud model.");
    }
    return toCloudExecutionSelection(modelConfigSnapshot);
  };

  const stopAgentThread = async ({
    threadId,
    conversationId,
    requestId,
  }: {
    threadId: string;
    conversationId: string;
    requestId: string;
  }) => {
    if (!backend.client() || !isCloudSignedIn()) {
      throw new Error(
        "Sign in to Stella to stop agents running in the cloud or on your other devices.",
      );
    }
    const sanitized = `stop:${requestId}`.replace(/[^A-Za-z0-9._:-]/g, "_");
    return await raceWithTimeoutError(
      (async () => backend.forWork().call("agentThreads.stop", {
        ownerGeneration: await getCloudOwnerGeneration(),
        conversationId,
        threadId,
        controlRequestId: sanitized.slice(0, 128),
      }))(),
      AGENT_MESSAGE_TIMEOUT_MS,
      () => cloudTimeout("Stella's cloud did not answer, so the stop may not have reached the agent. Read history.threads() for it, then try again."),
    );
  };

  const cloudExecutionFor = async (model: string | undefined): Promise<CloudExecutionSelection | undefined> => {
    const computerOnly = computerOnlyProviderOf(model);
    if (computerOnly) throw new Error(computerOnlyInCloudMessage(computerOnly));
    const validModel = (modelName: string) => {
      try {
        resolveRunnerLlmRoute(context, AGENT_IDS.GENERAL, modelName);
        return true;
      } catch {
        return false;
      }
    };
    const { parseSpawnAgentModel } = await import("../tools/spawn-model.js");
    const selection = parseSpawnAgentModel(model, validModel);
    const configured = getConfiguredModel(context, AGENT_IDS.GENERAL, resolveAgent(context, AGENT_IDS.GENERAL));
    const reference =
      selection.kind === "model"
        ? selection.model
        : selection.kind === "default" && getAgentRuntimeEngine(stellaDataDir) === "default"
          ? configured
          : undefined;
    if (computerOnlyProviderOf(reference)) return undefined;
    const slash = reference?.indexOf("/") ?? -1;
    const provider = reference?.slice(0, Math.max(slash, 0));
    const accountModel = reference?.slice(slash + 1).trim();
    if (isAccountProviderId(provider) && accountModel) {
      return {
        engine: "provider",
        provider,
        model: accountModel,
        reasoningEffort: selection.reasoningEffort ?? getReasoningEffort(stellaDataDir, AGENT_IDS.GENERAL),
      };
    }
    const execution = await resolveCloudExecutionSelection({
      ...(selection.kind === "model" ? { model: selection.model, spawnEngine: { engine: "default" } as const } : {}),
      ...(selection.kind === "engine" ? { spawnEngine: selection.engine } : {}),
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
    });
    if (selection.kind !== "engine" || !selection.fastMode) return execution;
    if (execution.engine === "anthropic" && !supportsClaudeFastMode(execution.model)) {
      throw new Error("Claude Code fast mode requires Opus or Fable, e.g. claude-code/opus:high:fast.");
    }
    return { ...execution, fastMode: true };
  };

  const piCloudAgentThreads: PiCloudAgentThreads = {
    execution: cloudExecutionFor,
    start: async ({ conversationId, requestId, description, prompt, model, parentThreadId, workspace }) => {
      const execution = await cloudExecutionFor(model);
      const configured = getConfiguredModel(context, AGENT_IDS.GENERAL, resolveAgent(context, AGENT_IDS.GENERAL));
      if (!backend.client() || !isCloudSignedIn()) {
        throw new Error("Sign in to Stella to run agents in the cloud.");
      }
      const started = await raceWithTimeoutError(
        (async () => backend.forWork().call("agentThreads.spawnFromDesktop", {
          ownerGeneration: await getCloudOwnerGeneration(),
          clientMsgId: requestId,
          description,
          prompt,
          originDeviceId: deviceId,
          originConversationId: conversationId,
          ...(execution ? { execution } : {}),
          ...(parentThreadId ? { parentThreadId } : {}),
          ...(workspace ? { workspace } : {}),
        }))(),
        AGENT_SPAWN_TIMEOUT_MS,
        () => cloudTimeout("Stella's cloud did not accept the agent within 30s. Check the running agents before retrying so the same work does not start twice."),
      );
      return {
        threadId: started.threadId,
        ...(execution
          ? {}
          : {
              note: `No model was named and the selected one (${configured}) runs only on a computer signed in to it, so this agent runs on the account's cloud model. Name a model to choose another.`,
            }),
      };
    },
    startOnDevice: async ({ conversationId, requestId, description, prompt, targetDeviceId, model, parentThreadId }) => {
      if (!backend.client() || !isCloudSignedIn()) {
        throw new Error("Sign in to Stella to run agents on your other computers.");
      }
      const started = await raceWithTimeoutError(
        (async () => backend.forWork().call("agentThreads.spawnFromDesktop", {
          ownerGeneration: await getCloudOwnerGeneration(),
          clientMsgId: requestId,
          conversationId,
          description,
          prompt,
          originDeviceId: deviceId,
          originConversationId: conversationId,
          targetDeviceId,
          ...(model ? { model } : {}),
          ...(parentThreadId ? { parentThreadId } : {}),
        }))(),
        AGENT_SPAWN_TIMEOUT_MS,
        () => cloudTimeout("Stella's cloud did not accept the agent within 30s. Check the running agents before retrying so the same work does not start twice."),
      );
      return { threadId: started.threadId, waitingForDevice: started.waitingForDevice === true };
    },
    message: async ({ conversationId, threadId, requestId, message, framed, model }) => {
      if (!backend.client() || !isCloudSignedIn()) {
        throw new Error("Sign in to Stella to message agents running in the cloud.");
      }
      const delivery = await raceWithTimeoutError(
        (async () => backend.forWork().call("agentThreads.message", {
          ownerGeneration: await getCloudOwnerGeneration(),
          messageId: requestId,
          to: threadId,
          text: message,
          from: { threadId: conversationId, label: "Stella" },
          ...(framed ? { framed } : {}),
          ...(model ? { model } : {}),
        }))(),
        AGENT_MESSAGE_TIMEOUT_MS,
        () => cloudTimeout("Stella's cloud did not answer, so the message may not have been delivered."),
      );
      return readAgentMessageDelivery(delivery).outcome === "steered" ? "steered" : "resumed";
    },
    stop: async (request) => readAgentStopResult(await stopAgentThread(request)),
  };

  const toolHost = createToolHost({
    publishViewFiles: linkedFilePublisher.publishViewFiles,
    stellaAppDir,
    stellaDataDir,
    deviceId,
    stellaBrowserBinPath,
    stellaOfficeBinPath,
    stellaComputerCliPath,
    stellaMediaCliPath,
    stellaXApiCliPath,
    cliBridgeSocketPath,
    ...(requestMedia ? { requestMedia } : {}),
    ...(requestXApi ? { requestXApi } : {}),
    askUser: askUser && ownWork(askUser, true),
    requestSecureInput: requestSecureInput && ownWork(requestSecureInput, true),
    useSecureValue: useSecureValue && ownWork(useSecureValue),
    revealSecureValueForFill: revealSecureValueForFill && ownWork(revealSecureValueForFill),
    ...(requestBrowserExtensionConnect
      ? { requestBrowserExtensionConnect }
      : {}),
    ...(requestConnectorConnection ? { requestConnectorConnection: ownWork(requestConnectorConnection) } : {}),
    scheduleApi:
      scheduleApi &&
      (Object.fromEntries(Object.entries(scheduleApi).map(([name, call]) => [name, ownWork(call)])) as typeof scheduleApi),
    webSearch: async (query, searchOptions) => {
      const handler = context.state?.webSearch;
      if (!handler) {
        return {
          text: "Web search is not available yet — runtime is still starting up.",
          results: [],
        };
      }
      return await handler(query, searchOptions);
    },
    agentHistoryQuery: async (args, toolContext) => {
      const query = context.state?.agentHistoryQuery;
      const orchestrator = toolContext.agentType === AGENT_IDS.ORCHESTRATOR;
      if (!query || (!toolContext.agentId && !orchestrator)) {
        throw new Error("Your history is unavailable in this session.");
      }
      return await query({
        conversationId: toolContext.conversationId,
        ...(toolContext.agentId && !orchestrator ? { threadId: toolContext.agentId } : {}),
        args,
      });
    },
    getCloudBackendAuth: () => {
      const baseUrl = context.state?.backendUrl?.trim();
      const authToken = (context.state?.authToken ?? envAuthToken ?? "").trim();
      return signInForWork(baseUrl && authToken ? { baseUrl, authToken } : null);
    },
    getOwnerBackendAuth: () => {
      const baseUrl = context.state?.backendUrl?.trim();
      const authToken = (context.state?.authToken ?? envAuthToken ?? "").trim();
      if (baseUrl && authToken) return signInForWork({ baseUrl, authToken });
      const local = readLocalOwnerEndpoint(stellaDataDir);
      return local ? { baseUrl: local.baseUrl, authToken: local.token } : null;
    },
    getStellaSiteAuth: () => {
      const baseUrl = context.state?.backendUrl?.trim();
      const authToken = (context.state?.authToken ?? envAuthToken ?? "").trim();
      return signInForWork(baseUrl && authToken ? { baseUrl, authToken } : null);
    },
  });

  Object.assign(context, {
    backend,
    deviceId,
    stellaAppDir,
    stellaDataDir,
    stellaBrowserBinPath,
    stellaOfficeBinPath,
    stellaComputerCliPath,
    cliBridgeSocketPath,
    askUser,
    requestSecureInput,
    useSecureValue,
    revealSecureValueForFill,
    requestRuntimeAuthRefresh,
    requestChallengeToken,
    getDeviceSigner,
    scheduleApi,
    runtimeStore,
        appendLocalChatEvent,
        cloudTranscript: {
          ...cloudTranscript,
          stop: () => {
            stopNetworkWatch();
            cloudTranscript.stop();
          },
        },
    brainLeases,
    piCloudAgentThreads,
    cloudOwnerGeneration: ownerGenerationFor,
    linkedFilePublisher,
    publishLinkedFiles,
    loadExecutionContext: async () => {
      const {
        loadAlwaysOn,
        loadDeviceExecutionContext,
        loadEmailAccess,
        loadEmoteAccess,
        loadPlanAccess,
      } = await import("./execution-context.js");
      const authToken = context.state.authToken;
      const baseUrl = authToken ? await cloudRealtimeBaseUrl() : null;
      return loadDeviceExecutionContext({
        deviceId,
        baseUrl,
        authToken,
        client: authToken ? context.backend.client() : null,
        loadPlan: () =>
          loadPlanAccess({
            stellaDataDir,
            hasConnectedAccount: context.state.hasConnectedAccount === true,
            client: context.backend.client(),
          }),
        loadEmail: () => loadEmailAccess(authToken ? context.backend.client() : null),
        loadEmotes: () => loadEmoteAccess(authToken ? context.backend.client() : null, baseUrl),
        loadAlwaysOn: () => loadAlwaysOn(authToken ? context.backend.client() : null),
      });
    },
    loadAccountStanding: async () => {
      if (context.state.hasConnectedAccount !== true || !context.state.authToken?.trim()) {
        return undefined;
      }
      const { loadAccountStanding } = await import("./execution-context.js");
      return await loadAccountStanding(context.backend.client());
    },
    paths: {
      extensionsPath: resolveRuntimeSourceAsset("extensions"),
    },
    state: {
      backendUrl: initialBackendUrl(),
      authToken: envAuthToken,
      hasConnectedAccount: false,
      cloudSyncEnabled: true,
      isRunning: false,
      isInitialized: false,
      initializationPromise: null,
      initializationStarted: createReadinessLatch(),
      backgroundExitWake: null,
      loadedAgents: [],
      webSearch: null,
    },
    hookEmitter,
    toolHost,
  });

  context.state.backgroundExitWake = createBackgroundExitWake({
    watchShellExit: toolHost.watchShellExit,
    claimShellExit: toolHost.claimShellExit,
    releaseShellExit: toolHost.releaseShellExit,
    watchShellIdle: toolHost.watchShellIdle,
    readRunningShell: toolHost.readRunningShell,
    ackShellExit: toolHost.ackShellExit,
    getThreadStatus: async (agentId: string, conversationId: string) =>
      (await context.state.backgroundExitTarget?.status(agentId, conversationId)) ??
      "canceled",
    writeExitLog: async (sessionId: string, contents: string) =>
      await writeBackgroundExitLog(stellaDataDir, sessionId, contents),
    deliver: async (args) => {
      const target = context.state.backgroundExitTarget;
      if (!target || !args.isCurrent()) return false;
      const delivered = await target.deliver(args);
      if (delivered) {
        console.info(
          `[background-wake] woke ${args.agentId} (conversation ${args.conversationId}) on background command exit`,
        );
      }
      return delivered;
    },
  });

  return context;
};

export const resolveAgent = (
  context: RunnerContext,
  agentType: string,
): ParsedAgentLike | undefined =>
  context.state.loadedAgents.find((entry) =>
    entry.agentTypes.includes(agentType),
  ) ??
  context.state.loadedAgents.find((entry) => entry.id === agentType) ??
  getBundledCoreAgentFallback(agentType);

export const getConfiguredModel = (
  context: RunnerContext,
  agentType: string,
  agent?: ParsedAgentLike,
): string | undefined => {
  const modelFromPrefs = getModelOverride(context.stellaDataDir, agentType);
  return modelFromPrefs ?? agent?.model;
};

export type ResolvedAgentModelRoute = {
  agent?: ParsedAgentLike;
  model?: string;
  resolvedLlm: ResolvedLlmRoute;
};

export const resolveAgentModelRoute = async (
  context: RunnerContext,
  agentType: string,
  modelOverride?: string,
  routeAgentType = agentType,
): Promise<ResolvedAgentModelRoute> => {
  const agent = resolveAgent(context, agentType);
  const configuredModel = getConfiguredModel(context, agentType, agent);
  const model = modelOverride ?? configuredModel;
  const resolvedLlm = await resolveRunnerLlmRouteWithMetadata(
    context,
    routeAgentType,
    model,
  );
  return {
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
    resolvedLlm,
  };
};

export const resolveSpawnReasoningEffortForModel = (
  model: Model<Api>,
  requested: SpawnReasoningEffort,
): Exclude<ModelThinkingLevel, "off"> | undefined => {
  const effortOrder: readonly ModelThinkingLevel[] = [
    "off",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ];
  const requestedIndex = effortOrder.indexOf(requested);
  const supported = supportedThinkingLevels(model);
  let nearest: ModelThinkingLevel | undefined;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of supported) {
    const candidateIndex = effortOrder.indexOf(candidate);
    if (candidateIndex === -1) continue;
    const distance = Math.abs(candidateIndex - requestedIndex);
    const nearestIndex = nearest ? effortOrder.indexOf(nearest) : -1;
    if (
      distance < nearestDistance ||
      (distance === nearestDistance && candidateIndex > nearestIndex)
    ) {
      nearest = candidate;
      nearestDistance = distance;
    }
  }
  return nearest === "off" ? undefined : nearest;
};

export const resolveEffectiveAgentExecutionConfig = (
  context: RunnerContext,
  args: {
    agentType: string;
    model?: string;
    resolvedLlm: ResolvedLlmRoute;
    spawnEngine?: SpawnEngineSelection;
    spawnReasoningEffort?: SpawnReasoningEffort;
    modelConfigSnapshot?: AgentModelConfigSnapshot;
    configuredAgentEngine?: AgentRuntimeEngine;
    configuredReasoningEffort?: string;
    sampledEngineConfig?: { engineModel?: string; reasoningEffort?: AgentModelReasoningEffort };
  },
) => {
  const restoredSpawnEngine =
    args.spawnEngine ??
    restoreSpawnEngineFromModelConfig(args.modelConfigSnapshot);
  const configuredAgentEngine =
    args.configuredAgentEngine ?? getAgentRuntimeEngine(context.stellaDataDir);
  const agentEngine =
    args.modelConfigSnapshot?.engine ??
    resolveAgentEngineForRun(configuredAgentEngine, restoredSpawnEngine);
  const usesInProcessSubscriptionHarness =
    args.agentType !== AGENT_IDS.ORCHESTRATOR &&
    agentEngine === "codex_cli";
  const savedReasoningEffort =
    parseReasoningEffortLevel(args.configuredReasoningEffort) ??
    parseReasoningEffortLevel(args.sampledEngineConfig?.reasoningEffort) ??
    getReasoningEffort(context.stellaDataDir, args.agentType);
  const spawnReasoningEffort = args.spawnReasoningEffort;
  const inheritedReasoningEffort = args.modelConfigSnapshot?.reasoningEffort;
  const effectiveReasoningEffort = inheritedReasoningEffort
    ? inheritedReasoningEffort === "none"
      ? undefined
      : inheritedReasoningEffort
    : spawnReasoningEffort &&
        (agentEngine === "default" || usesInProcessSubscriptionHarness)
      ? resolveSpawnReasoningEffortForModel(
          args.resolvedLlm.model,
          spawnReasoningEffort,
        )
      : (spawnReasoningEffort ?? savedReasoningEffort);
  if (
    spawnReasoningEffort &&
    (agentEngine === "default" || usesInProcessSubscriptionHarness)
  ) {
    if (!effectiveReasoningEffort) {
      console.debug("[stella:spawn-reasoning] effort dropped", {
        requested: spawnReasoningEffort,
        model: args.resolvedLlm.model.id,
        reason: "resolved model has no reasoning dial",
      });
    } else if (effectiveReasoningEffort !== spawnReasoningEffort) {
      console.debug("[stella:spawn-reasoning] effort clamped", {
        requested: spawnReasoningEffort,
        effective: effectiveReasoningEffort,
        model: args.resolvedLlm.model.id,
      });
    }
  }

  const modelConfigSnapshot = args.modelConfigSnapshot
    ? agentEngine === "codex_cli"
      ? {
          ...args.modelConfigSnapshot,
          routeModel: `chatgpt/${args.modelConfigSnapshot.engineModel}`,
        }
      : args.modelConfigSnapshot
    : captureEffectiveModelConfig({
        stellaDataDir: context.stellaDataDir,
        agentType: args.agentType,
        engine: agentEngine,
        configuredModel: args.model,
        engineModelOverride:
          args.sampledEngineConfig?.engineModel ?? restoredSpawnEngine?.model,
        engineConfigSampled: Boolean(args.sampledEngineConfig),
        ...(restoredSpawnEngine ? { spawnEngine: restoredSpawnEngine } : {}),
        resolvedLlm: args.resolvedLlm,
        reasoningEffort: effectiveReasoningEffort,
      });

  return {
    agentEngine,
    effectiveReasoningEffort,
    modelConfigSnapshot,
    restoredSpawnEngine,
  };
};

