import type { Context, Message } from "@earendil-works/pi-ai";
import {
  resolveLlmRoute,
  resolvedLlmSupportsCredentiallessCalls,
  type ResolvedLlmRoute,
} from "../model-routing.js";
import {
  getModelOverride,
} from "@stella/node-shared/preferences/local-preferences.js";
import { resolveAgentWorkingDirectory } from "./shared.js";
import { antigravityOneShotModel, runAntigravityOneShot } from "./antigravity-one-shot.js";
import {
  runClaudeCodeAgentTextCompletion,
  shouldUseClaudeCodeAgentRuntime,
} from "../integrations/claude-code-agent-runtime.js";
import {
  closeClaudeCodeSessionWhenIdle,
  scheduleClaudeCodeSessionCloseWhenIdle,
} from "../integrations/claude-code-session-runtime.js";
import { createRuntimeLogger } from "../debug.js";
import { withStellaModelCatalogMetadata } from "../stella-model-catalog.js";
import { isStandInActive } from "@stella/contracts/stand-in";
import { STELLA_OWN_AI_NEEDED_MESSAGE, stellaOwnAiNeeded } from "@stella/contracts/stella-usage-limit";
import type {
  RuntimeOneShotCompletionRequest,
  RuntimeOneShotCompletionResult,
} from "@stella/contracts/protocol";
import type { DeviceSigner } from "@stella/node-shared/home/device.js";
import { fetchWithDeadline, REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import { STELLA_MODELS_PATH, normalizeStellaSiteUrl } from "@stella/contracts/stella-api";
import {
  getRememberedStellaGatewayOrigin,
  rememberStellaGatewayOrigin,
} from "../gateway-session.js";

const logger = createRuntimeLogger("agent-runtime.one-shot-completion");

/**
 * An account with no Stella models (Stella runs on the user's own AI) is refused every Stella-model call. Background
 * callers (memory merges, view asks, notes) would otherwise call the gateway again each time; after one refusal they
 * fail at once, without a request, until the account changes or a while has passed.
 */
const OWN_AI_REFUSAL_QUIET_MS = 30 * 60_000;
let ownAiRefusal: { at: number; token: string } | null = null;

const ownAiRefusedRecently = (token: string): boolean =>
  ownAiRefusal !== null && ownAiRefusal.token === token && Date.now() - ownAiRefusal.at < OWN_AI_REFUSAL_QUIET_MS;

const noteOwnAiRefusal = (message: string | undefined, token: string): void => {
  if (stellaOwnAiNeeded(message)) ownAiRefusal = { at: Date.now(), token };
};

export type OneShotCompletionRuntimeContext = {
  stellaAppDir: string;
  stellaDataDir: string;
  siteBaseUrl: string | null;
  getAuthToken: () => string | null;
  hasConnectedAccount: () => boolean;
  requestRuntimeAuthRefresh?: () => Promise<{
    authenticated: boolean;
    token: string | null;
    hasConnectedAccount: boolean;
  } | null>;
  requestChallengeToken?: () => Promise<string | undefined>;
  getDeviceSigner?: () => Promise<DeviceSigner> | DeviceSigner;
};

const resolveModelName = (
  stellaDataDir: string,
  agentType: string,
  fallbackAgentTypes: readonly string[] | undefined,
): string | undefined => {
  const direct = getModelOverride(stellaDataDir, agentType);
  if (direct) return direct;
  if (!fallbackAgentTypes) return undefined;
  for (const fallback of fallbackAgentTypes) {
    const override = getModelOverride(stellaDataDir, fallback);
    if (override) return override;
  }
  return undefined;
};

const learnTrialGatewayOrigin = async (siteBaseUrl: string): Promise<void> => {
  if (getRememberedStellaGatewayOrigin(siteBaseUrl)) return;
  try {
    const response = await fetchWithDeadline(
      fetch,
      `${normalizeStellaSiteUrl(siteBaseUrl)}${STELLA_MODELS_PATH}`,
      { headers: { accept: "application/json" } },
      { label: "Loading Stella's model catalog", timeoutMs: REQUEST_BUDGET_MS.lookup },
    );
    if (!response.ok) return;
    const origin = ((await response.json()) as { gateway?: { origin?: unknown } }).gateway?.origin;
    if (typeof origin === "string") rememberStellaGatewayOrigin(siteBaseUrl, origin);
  } catch (error) {
    logger.debug("one-shot.trial-gateway.failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

export const runOneShotCompletion = async (args: {
  request: RuntimeOneShotCompletionRequest;
  runtime: OneShotCompletionRuntimeContext;
  onDelta?: (delta: string) => void;
  signal?: AbortSignal;
}): Promise<RuntimeOneShotCompletionResult> => {
  const { request, runtime, onDelta, signal } = args;
  const sessionKey = request.sessionKey?.trim() || undefined;
  if (request.closeSession) {
    if (sessionKey) closeClaudeCodeSessionWhenIdle(sessionKey);
    return { text: "" };
  }
  const userText = request.userText.trim();
  if (!userText) {
    return { text: "" };
  }
  signal?.throwIfAborted();
  if (isStandInActive(process.env)) {
    const { standInCompletion } = await import("@stella/agent/provider/stand-in");
    const { readAssistantText } = await import("../llm-completion.js");
    const reply = await standInCompletion({
      label: `one-shot:${request.agentType}`,
      ...(request.systemPrompt ? { systemPrompt: request.systemPrompt } : {}),
      userText,
      ...(onDelta ? { onDelta } : {}),
      ...(signal ? { signal } : {}),
    });
    return { text: readAssistantText(reply) };
  }

  const explicitModel = request.model?.trim() || undefined;
  const fallbackModelName = resolveModelName(
    runtime.stellaDataDir,
    request.agentType,
    request.fallbackAgentTypes,
  );
  // Gemini (Antigravity) is reached only through its CLI, never by a model route.
  const geminiModel = antigravityOneShotModel(explicitModel ?? fallbackModelName);
  if (geminiModel) {
    const images = (request.images ?? []).filter(
      (image) => typeof image?.data === "string" && image.data && typeof image.mimeType === "string",
    );
    const text = await runAntigravityOneShot({
      stellaDataDir: runtime.stellaDataDir,
      model: geminiModel,
      ...(request.systemPrompt ? { systemPrompt: request.systemPrompt } : {}),
      userText,
      ...(images.length ? { images: images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })) } : {}),
      ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
      ...(signal ? { signal } : {}),
    });
    if (text) onDelta?.(text);
    return { text };
  }
  const trialSiteBaseUrl =
    request.allowTrial && runtime.getDeviceSigner ? runtime.siteBaseUrl?.trim() || null : null;
  const site = {
    baseUrl: runtime.siteBaseUrl,
    getAuthToken: () => runtime.getAuthToken()?.trim() ?? null,
    hasConnectedAccount: () => runtime.hasConnectedAccount(),
    refreshAuthToken: async () => {
      const result = await runtime.requestRuntimeAuthRefresh?.();
      return result?.authenticated ? result.token : null;
    },
    getChallengeToken: runtime.requestChallengeToken,
    getDeviceSigner:
      runtime.getDeviceSigner ??
      (() => {
        throw new Error("Stella device signing is not configured.");
      }),
    ...(trialSiteBaseUrl ? { trialBackendUrl: () => trialSiteBaseUrl } : {}),
  };
  if (trialSiteBaseUrl && !runtime.getAuthToken()?.trim()) {
    await learnTrialGatewayOrigin(trialSiteBaseUrl);
  }
  const buildRoute = (modelName: string | undefined) =>
    resolveLlmRoute({
      stellaAppDir: runtime.stellaDataDir,
      modelName,
      agentType: request.agentType,
      site,
    });

  const candidateModelNames: (string | undefined)[] = [];
  for (const candidate of [
    explicitModel ?? fallbackModelName,
    fallbackModelName,
    undefined,
  ]) {
    if (!candidateModelNames.includes(candidate)) {
      candidateModelNames.push(candidate);
    }
  }

  let route: ResolvedLlmRoute | undefined;
  let modelName: string | undefined;
  let useClaudeCode = false;
  let apiKey: string | undefined;
  let lastRouteError: unknown;

  for (const candidate of candidateModelNames) {
    let candidateRoute: ResolvedLlmRoute | undefined;
    try {
      candidateRoute = buildRoute(candidate);
    } catch (error) {
      lastRouteError = error;
      if (
        !shouldUseClaudeCodeAgentRuntime({
          stellaAppDir: runtime.stellaDataDir,
          modelId: candidate,
        })
      ) {
        continue;
      }
    }
    // A worker that has just woken hasn't loaded the model catalog yet, and Stella's model gateway address comes
    // from it: without it the route has no credential, and a one-shot right after a wake fails as "gateway not
    // configured".
    if (
      candidateRoute?.route === "stella" &&
      runtime.siteBaseUrl?.trim() &&
      !getRememberedStellaGatewayOrigin(runtime.siteBaseUrl.trim())
    ) {
      try {
        candidateRoute = await withStellaModelCatalogMetadata({
          route: candidateRoute,
          agentType: request.agentType,
          site,
          backendUrl: runtime.siteBaseUrl,
          stellaDataDir: runtime.stellaDataDir,
          ...(request.reasoningEffort && request.reasoningEffort !== "none"
            ? { reasoningEffort: request.reasoningEffort }
            : {}),
        });
      } catch (error) {
        lastRouteError = error;
      }
    }
    const candidateUsesClaudeCode = shouldUseClaudeCodeAgentRuntime({
      stellaAppDir: runtime.stellaDataDir,
      modelId: candidateRoute?.model.id ?? candidate,
    });
    let candidateApiKey: string | undefined;
    if (!candidateUsesClaudeCode) {
      try {
        candidateApiKey = (await candidateRoute?.getApiKey())?.trim();
      } catch (error) {
        lastRouteError = error;
        candidateApiKey = undefined;
      }
    }
    const usable =
      candidateUsesClaudeCode ||
      Boolean(candidateApiKey) ||
      (candidateRoute != null &&
        resolvedLlmSupportsCredentiallessCalls(candidateRoute));
    if (!usable) {
      continue;
    }
    route = candidateRoute;
    modelName = candidate;
    useClaudeCode = candidateUsesClaudeCode;
    apiKey = candidateApiKey;
    break;
  }

  if (!route && !useClaudeCode) {
    if (lastRouteError instanceof Error) {
      throw lastRouteError;
    }
    throw new Error(
      "No API credential is available for this completion. Add a matching key in Models (at the top of Stella's window), or sign in to use Stella.",
    );
  }

  const images = (request.images ?? []).filter(
    (image) => typeof image?.data === "string" && image.data && typeof image.mimeType === "string",
  );
  const messages: Message[] = [
    {
      role: "user",
      content: [
        { type: "text", text: userText },
        ...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
      ],
      timestamp: Date.now(),
    },
  ];
  const context: Context = {
    ...(request.systemPrompt ? { systemPrompt: request.systemPrompt } : {}),
    messages,
  };

  try {
    if (useClaudeCode) {
      const text = await runClaudeCodeAgentTextCompletion({
        stellaAppDir: runtime.stellaDataDir,
        cwd: resolveAgentWorkingDirectory({
          agentType: request.agentType,
          stellaAppDir: runtime.stellaAppDir,
        }),
        agentType: request.agentType,
        ...(request.reasoningEffort
          ? { effortLevel: request.reasoningEffort }
          : {}),
        ...(sessionKey ? { sessionKey } : {}),
        ...((modelName ?? route?.model.id)
          ? { stellaModel: (modelName ?? route?.model.id) as string }
          : {}),
        context,
        ...(images.length ? { images } : {}),
        ...(onDelta ? { onStream: onDelta } : {}),
        ...(signal ? { abortSignal: signal } : {}),
      });
      if (sessionKey) {
        scheduleClaudeCodeSessionCloseWhenIdle(
          sessionKey,
          Math.max(1_000, request.sessionIdleTtlMs ?? 60_000),
        );
      }
      return { text: text.trim() };
    }
    if (!route) {
      throw new Error("No usable model route was selected.");
    }
    const accountToken = runtime.getAuthToken()?.trim() ?? "";
    if (route.route === "stella" && ownAiRefusedRecently(accountToken)) {
      throw new Error(STELLA_OWN_AI_NEEDED_MESSAGE);
    }
    const { completeOnRoute, readAssistantText } = await import(
      "../llm-completion.js"
    );
    const response = await completeOnRoute(route, context, {
      ...(apiKey ? { apiKey } : {}),
      ...(request.reasoningEffort && request.reasoningEffort !== "none"
        ? { reasoning: request.reasoningEffort }
        : {}),
      ...(request.maxOutputTokens != null
        ? { maxTokens: request.maxOutputTokens }
        : {}),
      ...(request.temperature != null
        ? { temperature: request.temperature }
        : {}),
      ...(onDelta ? { onDelta } : {}),
      ...(signal ? { signal } : {}),
    });
    if (route.route === "stella") noteOwnAiRefusal(response.errorMessage, accountToken);
    return { text: readAssistantText(response) };
  } catch (error) {
    if (route?.route === "stella") {
      noteOwnAiRefusal(error instanceof Error ? error.message : String(error), runtime.getAuthToken()?.trim() ?? "");
    }
    logger.debug("one-shot.completion.failed", {
      agentType: request.agentType,
      provider: useClaudeCode ? "claude-code" : route?.model.provider,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
};
