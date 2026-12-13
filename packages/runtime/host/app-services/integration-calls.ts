import type { AppServiceContext } from "./index.js";
import {
  addNativeIntegrationAccount,
  changeNativeIntegrationAccountAndList,
  connectConnectorOffer,
  describeConnectorOffer,
  disableNativeIntegration,
  enableNativeIntegration,
  listNativeIntegrationsWithAccounts,
  type NativeCredentialFlowOptions,
} from "./native-integrations.js";
import { createCancelableRegistry } from "./cancelable.js";
import { randomUUID } from "node:crypto";

type IntegrationRequest = {
  flowId?: unknown;
  auth?: { backendUrl?: unknown; authToken?: unknown } | null;
  [key: string]: unknown;
} | null | undefined;

const flows = createCancelableRegistry();

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const flowOptions = (
  context: AppServiceContext,
  request: IntegrationRequest,
  signal: AbortSignal,
): NativeCredentialFlowOptions => {
  const flowId = text(request?.flowId);
  const backendUrl = text(request?.auth?.backendUrl).replace(/\/+$/u, "");
  const authToken = text(request?.auth?.authToken);
  return {
    getBackendUrl: () => backendUrl || null,
    getAuthToken: async () => authToken || null,
    requestPreregisteredOAuth: async (payload) => {
      const handler = context.hostHandlers.requestConnectorSignIn;
      if (!handler) return { ok: false as const, reason: "unsupported" };
      return await handler({ flowId, kind: "preregistered", payload });
    },
    abortSignal: signal,
  };
};

const runFlow = async <T>(
  context: AppServiceContext,
  request: IntegrationRequest,
  run: (options: NativeCredentialFlowOptions, stellaDataDir: string) => Promise<T>,
): Promise<T> => {
  const flowId = text(request?.flowId) || `flow-${randomUUID()}`;
  return await flows.run(flowId, (signal) =>
    run(flowOptions(context, request, signal), context.initializeParams.stellaDataDirPath),
  );
};

export const integrationCalls = {
  listNativeIntegrations: (context: AppServiceContext, request: IntegrationRequest) =>
    runFlow(context, request, (_, dir) => listNativeIntegrationsWithAccounts(dir)),
  enableNativeIntegration: (context: AppServiceContext, request: IntegrationRequest) =>
    runFlow(context, request, (options, dir) => enableNativeIntegration(options, dir, request)),
  disableNativeIntegration: (context: AppServiceContext, request: IntegrationRequest) =>
    runFlow(context, request, (options, dir) =>
      disableNativeIntegration(
        {
          ...options,
          disconnectGoogleWorkspace: async () =>
            await context.host?.googleWorkspaceDisconnect?.(),
        },
        dir,
        request,
      ),
    ),
  addNativeIntegrationAccount: (context: AppServiceContext, request: IntegrationRequest) =>
    runFlow(context, request, (options, dir) => addNativeIntegrationAccount(options, dir, request)),
  setPrimaryNativeIntegrationAccount: (
    context: AppServiceContext,
    request: IntegrationRequest,
  ) =>
    runFlow(context, request, (_, dir) =>
      changeNativeIntegrationAccountAndList(dir, request, "primary"),
    ),
  removeNativeIntegrationAccount: (context: AppServiceContext, request: IntegrationRequest) =>
    runFlow(context, request, (_, dir) =>
      changeNativeIntegrationAccountAndList(dir, request, "remove"),
    ),
  describeConnectorOffer: (context: AppServiceContext, request: IntegrationRequest) =>
    runFlow(context, request, (_, dir) =>
      describeConnectorOffer(dir, text(request?.id).toLowerCase(), request?.addAccount === true),
    ),
  connectConnectorOffer: (context: AppServiceContext, request: IntegrationRequest) =>
    runFlow(context, request, (options, dir) =>
      connectConnectorOffer(options, dir, {
        id: text(request?.id),
        name: text(request?.name),
        ...(typeof request?.fingerprint === "string" ? { fingerprint: request.fingerprint } : {}),
        addAccount: request?.addAccount === true,
      }),
    ),
  cancelIntegrationFlow: (_context: AppServiceContext, request: IntegrationRequest) => {
    const flowId = text(request?.flowId);
    return { canceled: flows.cancel(flowId, new Error("Connection cancelled.")) };
  },
};
