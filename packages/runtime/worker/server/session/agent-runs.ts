import { REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import { steadyNow } from "@stella/contracts/server-clock";
import {
  METHOD_NAMES,
  NOTIFICATION_NAMES,
  type RuntimeAttachmentRef,
  type RuntimeOneShotCancelRequest,
  type RuntimeOneShotCancelResult,
  type RuntimeOneShotCompletionRequest,
  type RuntimeOneShotCompletionResult,
} from "@stella/contracts/protocol";
import { materializeFileAttachments } from "../attachments.js";
import type { DroppedAttachment } from "../dropped-attachments.js";
import type * as HostBus from "../host-bus.js";
import type * as SessionConfig from "./config.js";
import { HOST_CHALLENGE_TOKEN_METHOD } from "../../../host/challenge-token-method.js";
import {
  createRemoteDeviceSigner,
  HOST_DEVICE_SIGNING_METHOD,
} from "../../../host/device-signing-method.js";

export interface Interface {
  readonly materializeAgentAttachments: (payload: {
    conversationId: string;
    attachments?: RuntimeAttachmentRef[];
  }) => Promise<{ files: RuntimeAttachmentRef[]; dropped: DroppedAttachment[] }>;
  readonly oneShotCompletion: (
    request: RuntimeOneShotCompletionRequest,
  ) => Promise<RuntimeOneShotCompletionResult>;
  readonly cancelOneShotCompletion: (
    request: RuntimeOneShotCancelRequest,
  ) => Promise<RuntimeOneShotCancelResult>;
}

const CANCEL_MEMORY_MS = 60_000;

let effectModule: Promise<typeof import("../../effect-lazy.js")> | null = null;
const loadEffect = () => (effectModule ??= import("../../effect-lazy.js"));
const cancelledError = () => new Error("The completion was cancelled.");

export const make = (args: {
  hostBus: HostBus.Interface;
  config: SessionConfig.Interface;
}): Interface => {
  const { hostBus, config } = args;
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

  let oneShotCompletionModule: Promise<
    typeof import("../../../kernel/agent-runtime/one-shot-completion.js")
  > | null = null;
  const loadOneShotCompletion = () =>
    (oneShotCompletionModule ??=
      import("../../../kernel/agent-runtime/one-shot-completion.js"));

  const materializeAgentAttachments: Interface["materializeAgentAttachments"] =
    async (payload) =>
      payload.attachments?.length
        ? await materializeFileAttachments({
            attachments: payload.attachments,
            stellaDataDirPath: config.get().stellaDataDirPath,
            conversationId: payload.conversationId,
            includeImages: true,
          })
        : { files: [], dropped: [] };

  const runningOneShots = new Map<string, () => void>();
  const cancelledBeforeStart = new Map<string, number>();

  const cancelOneShotCompletion: Interface["cancelOneShotCompletion"] = async (request) => {
    const requestId = typeof request?.requestId === "string" ? request.requestId.trim() : "";
    if (!requestId) return { cancelled: false };
    const cancelRunning = runningOneShots.get(requestId);
    if (cancelRunning) {
      cancelRunning();
      return { cancelled: true };
    }
    const now = steadyNow();
    for (const [id, at] of cancelledBeforeStart) if (now - at > CANCEL_MEMORY_MS) cancelledBeforeStart.delete(id);
    cancelledBeforeStart.set(requestId, now);
    return { cancelled: false };
  };

  const oneShotCompletion: Interface["oneShotCompletion"] = async (request) => {
    const requestId = request.requestId?.trim() || undefined;
    if (!requestId) return await runCompletion(request);
    if (cancelledBeforeStart.delete(requestId)) throw cancelledError();
    const { Effect, Fiber } = await loadEffect();
    let outcome: { ok: true; value: RuntimeOneShotCompletionResult } | { ok: false; error: unknown } | undefined;
    let cancelled = false;
    const fiber = Effect.runFork(
      Effect.tryPromise({
        try: (signal) =>
          runCompletion(request, signal).then(
            (value) => void (outcome = { ok: true, value }),
            (error: unknown) => void (outcome = { ok: false, error }),
          ),
        catch: (error) => error,
      }),
    );
    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      Effect.runFork(Fiber.interrupt(fiber));
    };
    if (cancelledBeforeStart.delete(requestId)) cancel();
    runningOneShots.set(requestId, cancel);
    try {
      await Effect.runPromise(Fiber.await(fiber));
    } finally {
      if (runningOneShots.get(requestId) === cancel) runningOneShots.delete(requestId);
    }
    const settled = outcome as typeof outcome;
    if (cancelled || !settled) throw cancelledError();
    if (!settled.ok) throw settled.error;
    return settled.value;
  };

  const runCompletion = async (request: RuntimeOneShotCompletionRequest, signal?: AbortSignal) => {
    const init = config.get();
    return await (
      await loadOneShotCompletion()
    ).runOneShotCompletion({
      request,
      ...(signal ? { signal } : {}),
      ...(request.streamId
        ? {
            onDelta: (delta: string) =>
              hostBus.notify(NOTIFICATION_NAMES.ONE_SHOT_DELTA, { streamId: request.streamId!, delta }),
          }
        : {}),
      runtime: {
        stellaAppDir: init.stellaAppDir,
        stellaDataDir: init.stellaDataDirPath,
        siteBaseUrl: init.backendUrl,
        getAuthToken: () => init.authToken,
        hasConnectedAccount: () => config.get().hasConnectedAccount ?? false,
        requestRuntimeAuthRefresh: async () => {
          try {
            return (await hostBus.request(
              METHOD_NAMES.HOST_RUNTIME_AUTH_REFRESH,
              { source: "stella_provider" },
              { retryOnDisconnect: true, timeoutMs: REQUEST_BUDGET_MS.call },
            )) as {
              authenticated: boolean;
              token: string | null;
              hasConnectedAccount: boolean;
            };
          } catch {
            return null;
          }
        },
        requestChallengeToken: async () => {
          const token = await hostBus
            .request(HOST_CHALLENGE_TOKEN_METHOD, undefined, {
              retryOnDisconnect: true,
            })
            .catch(() => null);
          return typeof token === "string" && token.trim()
            ? token.trim()
            : undefined;
        },
        getDeviceSigner,
      },
    });
  };

  return { materializeAgentAttachments, oneShotCompletion, cancelOneShotCompletion };
};
