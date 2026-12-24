import type {
  BuiltinNamespace,
  MediaOperation,
  NativeApiHttpResult,
  XApiOperation,
} from "@stella/contracts/native-api-tools";
import type { GpuRequest } from "@stella/contracts/backend/gpu";
import type { TaskLifecycleStatus } from "@stella/contracts/agent-runtime";
import type {
  AgentModelConfigSnapshot,
} from "@stella/contracts/agent-engine";
import type { CodeAgentToolSpec } from "@stella/contracts/worker-code-mode";
import type {
  LocalCronJobCreateInput,
  LocalCronJobRecord,
  LocalCronJobUpdatePatch,
  LocalHeartbeatConfigRecord,
  LocalHeartbeatUpsertInput,
} from "@stella/contracts/scheduling";
import type { ToolReplayPolicy } from "./defs/replay-policy.js";

export type ToolProcessIdentity = {
  uid: number;
  gid: number;
  home: string;
  user: string;
  requireNoNewPrivileges?: true;
};

export type AuthorizedToolImage = {
  data: Uint8Array;
  mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  sourcePath: string;
  alt?: string;
};

export const TOOL_RESULT_AUTHORIZED_IMAGES = Symbol(
  "stella.tool-result.authorized-images",
);

/**
 * What a `code` cell's `sh` asks of its nested Bash call, on the call's context (never in a tool
 * schema): `channels` returns stdout and stderr apart (TOOL_RESULT_SHELL_CHANNELS) instead of
 * merged; `loginSnapshot` lets a command with no explicit `login` start from a proven replay of
 * the login shell's state rather than sourcing the profile again (shell/login-snapshot.ts).
 */
export const TOOL_CONTEXT_CODE_SHELL = Symbol("stella.tool-context.code-shell");
export type CodeShellRequest = Readonly<{ channels: boolean; loginSnapshot: boolean }>;

/** A foreground command's sanitized stdout and stderr, kept apart; present only when asked for. */
export const TOOL_RESULT_SHELL_CHANNELS = Symbol("stella.tool-result.shell-channels");
export type ShellChannels = Readonly<{ stdout: string; stderr: string }>;

/** Values in a result's text that the browser itself returned; the output filter leaves them as they are. */
export const TOOL_RESULT_BROWSER_VALUES = Symbol("stella.tool-result.browser-values");

export type ToolContext = {
  [TOOL_CONTEXT_CODE_SHELL]?: CodeShellRequest;
  executionHost: "device" | "sandbox";
  conversationId: string;
  deviceId: string;
  requestId: string;
  nestedCallId?: string;
  runId?: string;
  rootRunId?: string;
  attemptGeneration?: number;
  agentType?: string;
  workingDirectory?: string;
  stellaAppDir?: string;
  stellaDataDir?: string;
  toolWorkspaceRoot?: string;
  agentWorkingDirectory?: string;
  toolProcessIdentity?: ToolProcessIdentity;
  toolIdentityWriteRoots?: readonly string[];
  toolStateRoot?: string;
  storageMode?: "cloud" | "local";
  ownerGeneration?: string;
  agentId?: string;
  parentAgentId?: string;
  agentDepth?: number;
  maxAgentDepth?: number;
  fromUser?: boolean;
  modelConfigSnapshot?: AgentModelConfigSnapshot;
  allowedToolNames?: string[];
  codeAgentTools?: readonly CodeAgentToolSpec[];
  deferImageDeliveryAck?: boolean;
  connectorDeliveryTarget?: {
    requestId: string;
    conversationId: string;
    provider?: string;
    externalMessageId?: string;
  };
};

export const TOOL_RESULT_MEMORY_READ = Symbol("stella.tool-result.memory-read");

export type ToolResult = {
  result?: unknown;
  details?: unknown;
  error?: string;
  modelOutputTokens?: number;
  [TOOL_RESULT_AUTHORIZED_IMAGES]?: readonly AuthorizedToolImage[];
  [TOOL_RESULT_MEMORY_READ]?: (deliveredText: string) => void;
  [TOOL_RESULT_SHELL_CHANNELS]?: ShellChannels;
  [TOOL_RESULT_BROWSER_VALUES]?: readonly string[];
};

export type ToolUpdateCallback = (update: ToolResult) => void;

export type ToolHeldCallback = (held: boolean) => void;

export type ToolHandlerExtras = {
  signal?: AbortSignal;
  onUpdate?: ToolUpdateCallback;
  onHeld?: ToolHeldCallback;
};

export type ToolMetadata = {
  name: string;
  label?: string;
  workingText?: string;
  description: string;
  parameters: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  resultSchema?: Record<string, unknown>;
  approval?: unknown;
  sideEffects?: unknown;
  replay?: ToolReplayPolicy;
  reversible?: boolean;
  annotations?: Record<string, unknown>;
  demoted?: {
    searchTerms?: readonly string[];
    requiredConnectorProvider?: string;
    namespace?: BuiltinNamespace;
  };
  agentTypes?: readonly string[];
  awaitsUser?: boolean;
};

export type ShellRecord = {
  id: string;
  command: string;
  cwd: string;
  output: string;
  running: boolean;
  exitCode: number | null;
  startedAt: number;
  completedAt: number | null;
  kill: () => void | Promise<void>;
};

export type AgentToolSnapshot = {
  id: string;
  status: TaskLifecycleStatus;
  description: string;
  modelConfigSnapshot?: AgentModelConfigSnapshot;
  startedAt: number;
  completedAt: number | null;
  result?: string;
  error?: string;
  recentActivity?: string[];
  messages?: Array<{
    from: "orchestrator" | "subagent";
    text: string;
    timestamp: number;
  }>;
};

export type CloudBrowserBridge = {
  methods: readonly string[];
  call(method: string, args: readonly unknown[], signal: AbortSignal): Promise<unknown>;
  awaitsUser(method: string): boolean;
};

export type ToolHostOptions = {
  stellaAppDir: string;
  recoverStaleSecrets?: boolean;
  enableShellShims?: boolean;
  shellsEndWithTurn?: boolean;
  allowCloudCode?: boolean;
  cloudBrowser?: CloudBrowserBridge;
  browserSessionFactory?: import("../browser-use/client.js").BrowserSessionFactory;
  stellaBrowserBinPath?: string;
  stellaOfficeBinPath?: string;
  stellaComputerCliPath?: string;
  stellaMediaCliPath?: string;
  stellaXApiCliPath?: string;
  cliBridgeSocketPath?: string;
  deviceId?: string;
  scheduleApi?: ScheduleToolApi;
  extensionTools?: import("../extensions/types.js").ToolDefinition[];
  webSearch?: (
    query: string,
    options?: { category?: string },
  ) => Promise<{
    text: string;
    results?: Array<{ title: string; url: string; snippet: string }>;
  }>;
  getStellaSiteAuth?: () => { baseUrl: string; authToken: string } | null;
  getCloudBackendAuth?: () => { baseUrl: string; authToken: string } | null;
  requestGpu?: (operation: GpuRequest, signal?: AbortSignal) => Promise<NativeApiHttpResult>;
  requestMedia?: (operation: MediaOperation, signal?: AbortSignal) => Promise<NativeApiHttpResult>;
  requestXApi?: (operation: XApiOperation, signal?: AbortSignal) => Promise<NativeApiHttpResult>;
  mediaOutputDir?: string;
  mediaFileRoots?: { drive?: string };
  getOwnerBackendAuth?: () => { baseUrl: string; authToken: string } | null;
  publishViewFiles?: import("../device-files/linked-file-publisher.js").LinkedFilePublisher["publishViewFiles"];
  publishView?: import("./defs/view.js").ViewPublisher;
  setViewData?: import("./defs/view.js").ViewDataSetter;
  lookupView?: import("./defs/view.js").ViewLookup;
  removeView?: import("./defs/view.js").ViewRemover;
  savedView?: import("./defs/view-def.js").ViewSavedCall;
  shootView?: import("./defs/view.js").ViewShooter;
  viewConversationId?: string;
  activityWriter?: import("./defs/activity.js").ActivityWriter;
  codeConnectClient?: import("../connectors/connect-service.js").ReplConnectClient;
  codeMemoryRequest?: (args: Record<string, unknown>) => Promise<unknown>;
  codeHistoryQuery?: (
    args: Record<string, unknown>,
    context: ToolContext,
  ) => Promise<unknown>;
  agentHistoryQuery?: (
    args: Record<string, unknown>,
    context: ToolContext,
  ) => Promise<unknown>;
  stellaDataDir?: string;
  askUser?: import("./user.js").UserToolsConfig["askUser"];
  requestSecureInput?: import("./user.js").UserToolsConfig["requestSecureInput"];
  useSecureValue?: import("./user.js").UserToolsConfig["useSecureValue"];
  revealSecureValueForFill?: import("./user.js").UserToolsConfig["revealSecureValueForFill"];
  requestBrowserExtensionConnect?: import("./browser-extension-offer.js").BrowserExtensionConnectRequester;
  requestConnectorConnection?: import("./defs/connector-status.js").ConnectorConnectionRequester;
};

export type ScheduleToolApi = {
  listCronJobs: (options?: { jobId?: string }) => Promise<LocalCronJobRecord[]>;
  listHeartbeats: () => Promise<LocalHeartbeatConfigRecord[]>;
  addCronJob: (input: LocalCronJobCreateInput) => Promise<LocalCronJobRecord>;
  updateCronJob: (
    jobId: string,
    patch: LocalCronJobUpdatePatch,
  ) => Promise<LocalCronJobRecord | null>;
  removeCronJob: (jobId: string) => Promise<boolean>;
  runCronJob: (jobId: string) => Promise<LocalCronJobRecord | null>;
  getHeartbeatConfig: (
    conversationId: string,
  ) => Promise<LocalHeartbeatConfigRecord | null>;
  upsertHeartbeat: (
    input: LocalHeartbeatUpsertInput,
  ) => Promise<LocalHeartbeatConfigRecord>;
  runHeartbeat: (
    conversationId: string,
  ) => Promise<LocalHeartbeatConfigRecord | null>;
};

export type ToolHandler = (
  args: Record<string, unknown>,
  context: ToolContext,
  extras?: ToolHandlerExtras,
) => Promise<ToolResult>;

export type { ToolReplayPolicy };

export type ToolDefinition = {
  name: string;
  label?: string;
  workingText?: string;
  description: string;
  parameters: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  resultSchema?: Record<string, unknown>;
  approval?: unknown;
  sideEffects?: unknown;
  replay?: ToolReplayPolicy;
  reversible?: boolean;
  annotations?: Record<string, unknown>;
  agentTypes?: readonly string[];
  awaitsUser?: boolean;
  demoted?: {
    searchTerms?: readonly string[];
    requiredConnectorProvider?: string;
    namespace?: BuiltinNamespace;
  };
  execute: ToolHandler;
};

export const nestedToolCallId = (outerCallId: string, toolName: string, sequence: number): string =>
  `${outerCallId}\0${toolName}\0${sequence}`;

export const toolCallIdentity = (context: Pick<ToolContext, "requestId" | "nestedCallId">): string =>
  context.nestedCallId ?? context.requestId;
