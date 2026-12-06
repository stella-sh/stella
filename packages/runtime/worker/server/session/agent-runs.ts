import { REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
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
  }) => Promise<RuntimeAttachmentRef[]>;
  readonly oneShotCompletion: (
    request: RuntimeOneShotCompletionRequest,
  ) => Promise<RuntimeOneShotCompletionResult>;
  readonly cancelOneShotCompletion: (
    request: RuntimeOneShotCancelRequest,
  ) => Promise<RuntimeOneShotCancelResult>;
}

const CANCEL_MEMORY_MS = 60_000;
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
        : [];

  const runningOneShots = new Map<string, AbortController>();
  const cancelledBeforeStart = new Map<string, number>();

  const cancelOneShotCompletion: Interface["cancelOneShotCompletion"] = async (request) => {
    const requestId = typeof request?.requestId === "string" ? request.requestId.trim() : "";
    if (!requestId) return { cancelled: false };
    const running = runningOneShots.get(requestId);
    if (running) {
      running.abort(cancelledError());
      return { cancelled: true };
    }
    const now = Date.now();
    for (const [id, at] of cancelledBeforeStart) if (now - at > CANCEL_MEMORY_MS) cancelledBeforeStart.delete(id);
    cancelledBeforeStart.set(requestId, now);
    return { cancelled: false };
  };

  const oneShotCompletion: Interface["oneShotCompletion"] = async (request) => {
    const requestId = request.requestId?.trim() || undefined;
    const abort = new AbortController();
    if (requestId) {
      if (cancelledBeforeStart.delete(requestId)) abort.abort(cancelledError());
      runningOneShots.set(requestId, abort);
    }
    try {
      return await runCompletion(request, abort.signal);
    } finally {
      if (requestId && runningOneShots.get(requestId) === abort) runningOneShots.delete(requestId);
    }
  };

  const runCompletion = async (request: RuntimeOneShotCompletionRequest, signal: AbortSignal) => {
    const init = config.get();
    return await (
      await loadOneShotCompletion()
    ).runOneShotCompletion({
      request,
      signal,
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
