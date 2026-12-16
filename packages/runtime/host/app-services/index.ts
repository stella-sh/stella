import type { RuntimeAppServiceCall } from "../client-protocol.js";
import type { StellaRuntimeHostOptions } from "../index.js";
import type { LlmSignInNotice } from "./llm-sign-in.js";

export type AppServiceContext = Pick<
  StellaRuntimeHostOptions,
  "hostHandlers" | "initializeParams"
> & {
  host?: { googleWorkspaceDisconnect?: () => Promise<unknown> };
};

const dataDir = (context: AppServiceContext) => context.initializeParams.stellaDataDirPath;

type AppServiceCall = (context: AppServiceContext, ...args: any[]) => unknown;

const memo = <T>(load: () => Promise<T>): (() => Promise<T>) => {
  let pending: Promise<T> | undefined;
  return () =>
    (pending ??= load().catch((error: unknown) => {
      pending = undefined;
      throw error;
    }));
};

const loadLlmSignIn = memo(() => import("./llm-sign-in.js"));
const loadAntigravity = memo(() => import("./antigravity.js"));
const loadIntegrationCalls = memo(() => import("./integration-calls.js"));
const loadMediaOutput = memo(() => import("./media-output.js"));
const loadClaudeCli = memo(() => import("./claude-cli.js"));
const loadConnectorOAuthFlows = memo(() => import("./connector-oauth-flows.js"));
const loadCustomizations = memo(() => import("./customizations.js"));

const reportAppServiceProgress = async (
  context: AppServiceContext,
  request: { loginId?: unknown; provider?: unknown } | null | undefined,
  notice: LlmSignInNotice | { type: "install_progress"; progress: unknown },
): Promise<void> => {
  try {
    await context.hostHandlers.appServiceProgress?.({
      loginId: request?.loginId,
      provider: request?.provider,
      notice,
    });
  } catch {
  }
};

type IntegrationCallName = keyof (typeof import("./integration-calls.js"))["integrationCalls"];
const lazyIntegration =
  (name: IntegrationCallName): AppServiceCall =>
  async (context, request) =>
    await (await loadIntegrationCalls()).integrationCalls[name](context, request);

export const appServiceCalls: Record<RuntimeAppServiceCall, AppServiceCall> = {
  listLlmOAuthProviders: async () => (await loadLlmSignIn()).listLlmOAuthProviders(),
  signInLlmOAuth: async (context, request) =>
    await (await loadLlmSignIn()).signInLlmOAuth(request, (notice) => {
      void reportAppServiceProgress(context, request, notice);
    }),
  signInChatGpt: async (context, request) =>
    await (await loadLlmSignIn()).signInChatGpt(request, (notice) =>
      reportAppServiceProgress(context, request, notice),
    ),
  openChatGptCallbackListener: async (_context, request) =>
    await (await loadLlmSignIn()).openChatGptCallbackListener(request),
  waitForChatGptCallback: async (_context, request) =>
    await (await loadLlmSignIn()).waitForChatGptCallback(request),
  closeChatGptCallbackListener: async (_context, request) =>
    await (await loadLlmSignIn()).closeChatGptCallbackListener(request),
  cancelLlmOAuthSignIn: async (_context, request) =>
    (await loadLlmSignIn()).cancelLlmOAuthSignIn(request),
  checkAntigravityCliUpdate: async (context) =>
    await (await loadAntigravity()).checkAntigravityCliUpdate(dataDir(context)),
  openCodeStatus: async (_context, request) =>
    (await import("../../kernel/integrations/opencode-cli-status.js")).openCodeStatus(request?.refresh === true),
  antigravityStatus: async (context) =>
    await (await loadAntigravity()).antigravityStatusForApp(dataDir(context)),
  signInAntigravity: async (context, request) =>
    await (await loadAntigravity()).signInAntigravityForApp(dataDir(context), request, (url) => {
      void reportAppServiceProgress(context, request, { type: "auth_url", url });
    }),
  answerAntigravitySignIn: async (_context, request) =>
    (await loadAntigravity()).answerAntigravitySignInForApp(request),
  cancelAntigravitySignIn: async (_context, request) =>
    (await loadAntigravity()).cancelAntigravitySignInForApp(request),
  signOutAntigravity: async (context) =>
    await (await loadAntigravity()).signOutAntigravityForApp(dataDir(context)),
  resolveLlmOAuthApiKey: async (_context, request) =>
    await (await loadLlmSignIn()).resolveLlmOAuthApiKeyForApp(request),
  listChatGptCatalogModels: async () => await (await loadLlmSignIn()).listChatGptCatalogModels(),
  listClaudeCodeModels: async (context, request) =>
    await (await loadLlmSignIn()).listClaudeCodeModelsForApp({
      apiKey: request?.apiKey,
      stellaAppDir: context.initializeParams.stellaDataDirPath,
    }),
  listPromptPresets: async (context, request) =>
    await (await loadCustomizations()).listPromptPresetsForApp(dataDir(context), request),
  readPromptPreset: async (context, request) =>
    await (await loadCustomizations()).readPromptPresetForApp(dataDir(context), request),
  savePromptPreset: async (context, request) =>
    await (await loadCustomizations()).savePromptPresetForApp(dataDir(context), request),
  deletePromptPreset: async (context, request) =>
    await (await loadCustomizations()).deletePromptPresetForApp(dataDir(context), request),
  selectPromptPreset: async (context, request) =>
    await (await loadCustomizations()).selectPromptPresetForApp(dataDir(context), request),
  readRuntimePrompt: async (_context, request) =>
    await (await loadCustomizations()).readRuntimePromptForApp(request),
  resetCustomizations: async (context) =>
    await (await loadCustomizations()).resetCustomizationsForApp(
      context.initializeParams.stellaAppDir,
      dataDir(context),
    ),
  readSkillFrontmatter: async (_context, request) =>
    await (await loadCustomizations()).readSkillFrontmatter(request),
  listNativeIntegrations: lazyIntegration("listNativeIntegrations"),
  enableNativeIntegration: lazyIntegration("enableNativeIntegration"),
  disableNativeIntegration: lazyIntegration("disableNativeIntegration"),
  addNativeIntegrationAccount: lazyIntegration("addNativeIntegrationAccount"),
  setPrimaryNativeIntegrationAccount: lazyIntegration("setPrimaryNativeIntegrationAccount"),
  removeNativeIntegrationAccount: lazyIntegration("removeNativeIntegrationAccount"),
  describeConnectorOffer: lazyIntegration("describeConnectorOffer"),
  connectConnectorOffer: lazyIntegration("connectConnectorOffer"),
  cancelIntegrationFlow: lazyIntegration("cancelIntegrationFlow"),
  beginConnectorDeviceOAuth: async (_context, request) =>
    await (await loadConnectorOAuthFlows()).beginConnectorDeviceOAuthForApp(request),
  runConnectorOAuthFlow: async (context, request) =>
    await (await loadConnectorOAuthFlows()).runConnectorOAuthFlowForApp(context, request),
  cancelConnectorOAuthFlow: async (_context, request) =>
    (await loadConnectorOAuthFlows()).cancelConnectorOAuthFlowForApp(request),
  selectClaudeCli: async (_context, request) =>
    await (await loadClaudeCli()).selectClaudeCliForApp(request),
  installClaudeCli: async (context, request) =>
    await (await loadClaudeCli()).installClaudeCliForApp(request, (progress) => {
      void reportAppServiceProgress(
        context,
        { loginId: request?.installId },
        { type: "install_progress", progress },
      );
    }),
  cancelClaudeCliInstall: async (_context, request) =>
    (await loadClaudeCli()).cancelClaudeCliInstall(request),
  checkClaudeCliUpdate: async (context, request) =>
    await (await loadClaudeCli()).checkClaudeCliUpdate(dataDir(context), request),
  saveMediaOutput: async (context, request) =>
    await (await loadMediaOutput()).saveMediaOutput(dataDir(context), request ?? {}),
};
