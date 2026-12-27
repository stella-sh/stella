import type {
  AgentHealth,
} from "@stella/contracts";
import type {
  AgentRunFinishOutcome,
} from "@stella/contracts/agent-runtime";
import type { AgentLineage } from "@stella/contracts/agent-depth";
import type { ReplyRef } from "@stella/contracts/reply-refs";
import type { ReasoningEffortLevel } from "@stella/contracts/reasoning-effort";

export type {
  AgentHealth,
};

export const STELLA_RUNTIME_PROTOCOL_VERSION = "v1";
export const STELLA_RUNTIME_READY_METHOD = "internal.worker.readyz";

export type JsonRpcId = number | string;

export type JsonRpcRequest = {
  id: JsonRpcId;
  method: string;
  params?: unknown;
};

export type JsonRpcNotification = {
  method: string;
  params?: unknown;
};

export type JsonRpcSuccess = {
  id: JsonRpcId;
  result: unknown;
};

export type JsonRpcFailure = {
  id: JsonRpcId;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
};

export type JsonRpcMessage =
  JsonRpcRequest | JsonRpcNotification | JsonRpcSuccess | JsonRpcFailure;

export const RPC_ERROR_CODES = {
  PARSE_ERROR: -32_700,
  INVALID_REQUEST: -32_600,
  METHOD_NOT_FOUND: -32_601,
  INVALID_PARAMS: -32_602,
  INTERNAL_ERROR: -32_603,
  OVERLOADED: -32_700 - 100,
  RUNTIME_UNAVAILABLE: -32_700 - 101,
} as const;

export const METHOD_NAMES = {
  INITIALIZE: "initialize",
  RUNTIME_HEALTH: "runtime.health",
  HOST_DEVICE_IDENTITY_GET: "host.deviceIdentity.get",
  HOST_ASK_USER_REQUEST: "host.askUser.request",
  HOST_ASK_USER_CANCEL: "host.askUser.cancel",
  HOST_SECURE_INPUT_REQUEST: "host.secureInput.request",
  HOST_SECURE_VALUE_USE: "host.secureValue.use",
  HOST_SECURE_VALUE_REVEAL_FOR_FILL: "host.secureValue.revealForFill",
  HOST_LLM_CREDENTIALS_REQUEST: "host.llmCredentials.request",
  HOST_CONNECTOR_CREDENTIAL_REQUEST: "host.connectorCredential.request",
  HOST_CONNECTOR_TOKEN_STORE_REQUEST: "host.connectorTokenStore.request",
  HOST_CONNECTOR_CONNECT_REQUEST: "host.connectorConnect.request",
  HOST_CONNECTOR_CONNECT_CANCEL: "host.connectorConnect.cancel",
  HOST_EXECUTION_DESTINATION_SWITCH: "host.executionDestination.switch",
  HOST_PI_BRAIN_NOTE: "host.piBrain.note",
  HOST_BROWSER_EXTENSION_CONNECT_REQUEST:
    "host.browserExtensionConnect.request",
  HOST_DISPLAY_UPDATE: "host.display.update",
  HOST_SYSTEM_REQUEST_PERMISSION: "host.system.requestPermission",
  /**
   * macOS attributes TCC permission checks (Accessibility) to the responsible
   * process, inherited at spawn time. Daemons spawned from the detached worker
   * lose Stella.app attribution after an app restart and fail
   * AXIsProcessTrusted(), so the live Electron main process spawns them.
   */
  HOST_COMPUTER_USE_SPAWN_AUTOMATION_DAEMON:
    "host.computerUse.spawnAutomationDaemon",
  HOST_SYSTEM_OPEN_EXTERNAL: "host.system.openExternal",
  HOST_WINDOW_SHOW: "host.window.show",
  HOST_WINDOW_FOCUS: "host.window.focus",
  HOST_LINKED_FILE_COPY_PERMISSION: "host.linkedFile.copyPermission",
  HOST_RUNTIME_AUTH_REFRESH: "host.runtimeAuth.refresh",
  INTERNAL_WORKER_INITIALIZE: "internal.worker.initialize",
  INTERNAL_WORKER_CONFIGURE: "internal.worker.configure",
  INTERNAL_WORKER_HEALTH: "internal.worker.health",
  INTERNAL_WORKER_LIST_MODELS: "internal.worker.listModels",
  INTERNAL_WORKER_RELOAD_EXTENSIONS: "internal.worker.reloadExtensions",
  INTERNAL_WORKER_RUN_AUTOMATION: "internal.worker.runAutomation",
  INTERNAL_WORKER_CANCEL_PLACEMENT_AUTOMATION:
    "internal.worker.cancelPlacementAutomation",
  INTERNAL_WORKER_RUN_BLOCKING_AGENT: "internal.worker.runBlockingAgent",
  INTERNAL_WORKER_CANCEL_BLOCKING_AGENT: "internal.worker.cancelBlockingAgent",
  INTERNAL_WORKER_PLACEMENT_RECONCILED: "internal.worker.placementReconciled",
  INTERNAL_WORKER_STEER_BLOCKING_AGENT: "internal.worker.steerBlockingAgent",
  INTERNAL_WORKER_DELIVER_AGENT_MESSAGE: "internal.worker.deliverAgentMessage",
  INTERNAL_WORKER_STOP_LOCAL_AGENT: "internal.worker.stopLocalAgent",
  INTERNAL_WORKER_ERASE_AGENT_THREADS: "internal.worker.eraseAgentThreads",
  INTERNAL_WORKER_TAKE_OVER_CLAUDE_SESSIONS: "internal.worker.takeOverClaudeSessions",
  INTERNAL_WORKER_FORGOTTEN_CHATS: "internal.worker.forgottenChats",
  INTERNAL_WORKER_LEAVE_DRIVE: "internal.worker.leaveDrive",
  INTERNAL_WORKER_CREATE_BACKGROUND_AGENT:
    "internal.worker.createBackgroundAgent",
  INTERNAL_WORKER_SEND_AGENT_INPUT: "internal.worker.sendAgentInput",
  INTERNAL_WORKER_PI_CHAT: "internal.worker.piChat",
  INTERNAL_WORKER_WEB_SEARCH: "internal.worker.webSearch",
  INTERNAL_WORKER_VOICE_PERSIST_TRANSCRIPT:
    "internal.worker.voice.persistTranscript",
  INTERNAL_WORKER_VOICE_ORCHESTRATOR_CHAT:
    "internal.worker.voice.orchestratorChat",
  INTERNAL_WORKER_VOICE_ORCHESTRATOR_CONFIG:
    "internal.worker.voice.orchestratorConfig",
  INTERNAL_WORKER_VOICE_EXECUTE_TOOL: "internal.worker.voice.executeTool",
  INTERNAL_WORKER_KILL_ALL_SHELLS: "internal.worker.killAllShells",
  INTERNAL_WORKER_UPKEEP_RESUME: "internal.worker.upkeep.resume",
  INTERNAL_WORKER_MCP_DEVICE_REQUEST: "internal.worker.mcp.deviceRequest",
  INTERNAL_WORKER_LOCAL_CHAT_GET_OR_CREATE_DEFAULT:
    "internal.worker.localChat.getOrCreateDefaultConversationId",
  INTERNAL_WORKER_LOCAL_CHAT_APPEND_EVENT:
    "internal.worker.localChat.appendEvent",
  INTERNAL_WORKER_LOCAL_CHAT_LIST_EVENTS:
    "internal.worker.localChat.listEvents",
  INTERNAL_WORKER_LOCAL_CHAT_GET_EVENT_COUNT:
    "internal.worker.localChat.getEventCount",
  INTERNAL_WORKER_ONE_SHOT_COMPLETION: "internal.worker.oneShotCompletion",
  INTERNAL_WORKER_ONE_SHOT_CANCEL: "internal.worker.oneShotCancel",
  INTERNAL_SCHEDULE_LIST_CRON_JOBS: "internal.schedule.listCronJobs",
  INTERNAL_SCHEDULE_LIST_WAKE_JOBS: "internal.schedule.listWakeJobs",
  INTERNAL_SCHEDULE_LIST_HEARTBEATS: "internal.schedule.listHeartbeats",
  INTERNAL_SCHEDULE_ADD_CRON_JOB: "internal.schedule.addCronJob",
  INTERNAL_SCHEDULE_UPDATE_CRON_JOB: "internal.schedule.updateCronJob",
  INTERNAL_SCHEDULE_REMOVE_CRON_JOB: "internal.schedule.removeCronJob",
  INTERNAL_SCHEDULE_RUN_CRON_JOB: "internal.schedule.runCronJob",
  INTERNAL_SCHEDULE_GET_HEARTBEAT_CONFIG:
    "internal.schedule.getHeartbeatConfig",
  INTERNAL_SCHEDULE_UPSERT_HEARTBEAT: "internal.schedule.upsertHeartbeat",
  INTERNAL_SCHEDULE_RUN_HEARTBEAT: "internal.schedule.runHeartbeat",
  INTERNAL_WORKER_GOOGLE_WORKSPACE_AUTH_STATUS:
    "internal.worker.googleWorkspace.authStatus",
  INTERNAL_WORKER_GOOGLE_WORKSPACE_CONNECT:
    "internal.worker.googleWorkspace.connect",
  INTERNAL_WORKER_GOOGLE_WORKSPACE_DISCONNECT:
    "internal.worker.googleWorkspace.disconnect",
  INTERNAL_WORKER_DRIVE_KEEP_STATE: "internal.worker.driveKeep.state",
  INTERNAL_WORKER_DRIVE_SET_KEPT: "internal.worker.driveKeep.setKept",
  INTERNAL_WORKER_DRIVE_NOTICES: "internal.worker.driveNotices",
  INTERNAL_WORKER_DRIVE_ENSURE_LOCAL: "internal.worker.drive.ensureLocal",
} as const;

export const NOTIFICATION_NAMES = {
  RUNTIME_READY: "runtime.ready",
  RUNTIME_RELOADING: "runtime.reloading",
  RUNTIME_LAGGED: "runtime.lagged",
  VOICE_AGENT_EVENT: "voice.agentEvent",
  LOCAL_CHAT_UPDATED: "localChat.updated",
  PI_CHAT_EVENTS: "piChat.events",
  THREAD_TRANSCRIPT_UPDATED: "localChat.threadTranscriptUpdated",
  SCHEDULE_UPDATED: "schedule.updated",
  MODEL_CATALOG_UPDATED: "modelCatalog.updated",
  ONE_SHOT_DELTA: "oneShot.delta",
  UPKEEP_CHOICE_CHANGED: "upkeep.choiceChanged",
  PLAN_READINGS_CHANGED: "planReadings.changed",
} as const;

/** The values of Node's `process.platform`, spelled out so browser builds need no Node types. */
export type RuntimePlatform =
  | "aix"
  | "android"
  | "darwin"
  | "freebsd"
  | "haiku"
  | "linux"
  | "openbsd"
  | "sunos"
  | "win32"
  | "cygwin"
  | "netbsd";

export type RuntimeInitializeParams = {
  clientName: string;
  clientVersion: string;
  platform: RuntimePlatform;
  protocolVersion: string;
  isDev: boolean;
  stellaAppDir: string;
  stellaDataDirPath: string;
  stellaWorkspacePath: string;
};

export type RuntimeInitializeResult = {
  protocolVersion: string;
  hostPid: number;
};

export type RuntimeConfigureParams = {
  backendUrl?: string | null;
  authToken?: string | null;
  /** Whose sign-in it is, also while there is no token. Null for nobody, undefined while that isn't known. */
  account?: string | null;
  hasConnectedAccount?: boolean;
  cloudSyncEnabled?: boolean;
  localLlmCredentialsUpdatedAt?: number | null;
  /** When the person last signed out or switched accounts: values entered before it are forgotten. */
  enteredValuesForgottenAt?: number;
};

export type HostLlmCredentialsRequest =
  | { operation: "list" }
  | {
      operation: "get";
      kind: "api-key" | "oauth-api-key";
      provider: string;
      forceRefresh?: boolean;
      /** Without forceRefresh, report rejection of the already-renewed token; do not retry. */
      refusedFingerprint?: string;
    }
  | {
      operation: "claude-config";
      recheck?: boolean;
      cached?: boolean;
      rejectedConfigDir?: string | null;
      retryRefused?: boolean;
    };

export type HostLlmCredentialsResult =
  | {
      ok: true;
      apiKeyProviders: string[];
      oauthProviders: string[];
    }
  | { ok: true; value: string | null }
  | {
      ok: true;
      configDir: string | null;
      email?: string;
      signedIn: boolean;
      unreachable?: "keychain";
      plan?: string;
      seatTier?: string;
    }
  | { ok: false; reason: string };

export type RuntimeAuthRefreshSource =
  "heartbeat" | "subscription" | "register" | "stella_provider" | "connector";

export type HostRuntimeAuthRefreshResult =
  | { authenticated: true; token: string; hasConnectedAccount: boolean }
  | {
      authenticated: false;
      token: null;
      hasConnectedAccount: boolean;
      reason: "signed_out" | "unavailable";
    };

import type { ChatContext } from "@stella/contracts";

export type RuntimeAttachmentRef = {
  url: string;
  mimeType?: string;
  sourcePath?: string;
  kind?: string;
  name?: string;
  size?: number;
  path?: string;
  originalPath?: string;
  drivePath?: string;
  transcript?: string;
  extractedText?: string;
  previewUrl?: string;
};

export type RuntimePromptMessage = {
  text: string;
  uiVisibility?: "visible" | "hidden";
  messageType?: "message" | "user";
  customType?: string;
  eventId?: string;
  display?: boolean;
  timestamp?: number;
};

export type RuntimeChatPayload = {
  conversationId: string;
  userPrompt: string;
  requestId?: string;
  promptMessages?: RuntimePromptMessage[];
  selectedText?: string | null;
  chatContext?: ChatContext | null;
  deviceId?: string;
  platform?: string;
  timezone?: string;
  locale?: string;
  mode?: string;
  messageMetadata?: Record<string, unknown>;
  attachments?: RuntimeAttachmentRef[];
  userMessageEventId?: string;
  userMessageTimestamp?: number;
  agentType?: string;
  storageMode?: "cloud" | "local";
  ownerGeneration?: string;
  executionTarget?:
    | { mode: "automatic" }
    | { mode: "cloud" }
    | { mode: "device"; deviceId: string };
};

export type RuntimeVoiceChatPayload = {
  requestId: string;
  conversationId: string;
  message: string;
};

export type RuntimeVoiceToolMetadata = {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type RuntimeVoiceHistoryItem = {
  role: string;
  content: string;
  timestamp?: number;
  toolCallId?: string;
};

export type RuntimeVoiceOrchestratorConfig = {
  instructions: string;
  tools: RuntimeVoiceToolMetadata[];
  history?: RuntimeVoiceHistoryItem[];
};

export type RuntimeVoiceToolCallResult = {
  output: string;
  details?: unknown;
  error?: string;
};

export type RuntimeActiveRun = {
  runId: string;
  conversationId: string;
  uiVisibility?: "visible" | "hidden";
};

export type RuntimeOneShotCompletionRequest = {
  agentType: string;
  systemPrompt?: string;
  userText: string;
  maxOutputTokens?: number;
  temperature?: number;
  fallbackAgentTypes?: string[];
  model?: string;
  reasoningEffort?: "none" | ReasoningEffortLevel;
  utility?: boolean;
  sessionKey?: string;
  closeSession?: boolean;
  sessionIdleTtlMs?: number;
  images?: Array<{ data: string; mimeType: string }>;
  streamId?: string;
  allowTrial?: boolean;
  requestId?: string;
};

export type RuntimeOneShotCancelRequest = { requestId: string };

export type RuntimeOneShotCancelResult = { cancelled: boolean };

export type RuntimeOneShotDelta = { streamId: string; delta: string };

export type RuntimeOneShotCompletionResult = {
  text: string;
};

export type RuntimeAutomationTurnRequest = {
  conversationId: string;
  userPrompt: string;
  rejectIfBusy?: boolean;
  executionPlacementRunId?: string;
  storageMode?: "cloud" | "local";
  ownerGeneration?: string;
  userMessageId?: string;
  agentType?: string;
  modelOverride?: string;
  toolWorkspaceRoot?: string;
  attachments?: RuntimeAttachmentRef[];
  connectorDeliveryTarget?: {
    requestId: string;
    conversationId: string;
    provider?: string;
    externalMessageId?: string;
  };
  userMessageEventId?: string;
  userAuthoredPrompt?: boolean;
  scheduled?: boolean;
  /** Whose schedule it is; it doesn't run as another account's. */
  workAccount?: string;
};

export type RuntimeAutomationTurnResult =
  | { status: "ok"; finalText: string }
  | { status: "busy"; finalText: ""; error: string }
  | {
      status: "error";
      finalText: "";
      error: string;
      code?: "brain_elsewhere";
    };

export type RuntimeLocalAgentRequest = {
  conversationId: string;
  description: string;
  prompt: string;
  scheduled?: true;
  owesStarter?: true;
  agentType?: string;
  threadId?: string;
  executionId?: string;
  remoteThreadId?: string;
  lineage?: AgentLineage;
  requestedModel?: string;
  /** The model the run before this one asked for ("" for none), when this computer still knows. */
  earlierModel?: string;
  attachments?: RuntimeAttachmentRef[];
  inputId?: string;
  ownPlan?: true;
  topTier?: true;
  workAccount?: string;
};

export type RuntimeLocalAgentSteerRequest = {
  agentId: string;
  text: string;
  messageId: string;
};

export type RuntimeLocalAgentMessageRequest = {
  threadId: string;
  text: string;
  messageId: string;
  ownerGeneration: string;
  sender?: "user" | "starter" | "other";
  model?: string;
  workAccount?: string;
};

export type RuntimeLocalAgentStopRequest = {
  threadId: string;
  ownerGeneration: string;
  commandId?: string;
};

export type RuntimeLocalAgentCancellationRequest = {
  agentId: string;
  reason?: string;
  executionId?: string;
};

export type RuntimePlacementAutomationCancellationRequest = {
  runId: string;
  reason?: string;
};

export type RuntimeAgentEventPayload = {
  type: string;
  runId: string;
  seq: number;
  sourceSeq?: number;
  conversationId?: string;
  requestId?: string;
  userMessageId?: string;
  uiVisibility?: "visible" | "hidden";
  rootRunId?: string;
  chunk?: string;
  statusState?:
    | "running"
    | "compacting"
    | "engine-compacting"
    | "provider-retry"
    | "model-fallback";
  toolCallId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  resultPreview?: string;
  isError?: boolean;
  details?: unknown;
  error?: string;
  fatal?: boolean;
  finalText?: string;
  persisted?: boolean;
  agentId?: string;
  agentType?: string;
  description?: string;
  parentAgentId?: string;
  result?: string;
  statusText?: string;
  outcome?: AgentRunFinishOutcome;
  reason?: string;
  replacedByRunId?: string;
  responseTarget?:
    | { type: "user_turn" }
    | { type: "agent_turn"; agentId: string }
    | {
        type: "agent_terminal_notice";
        agentId: string;
        terminalState: "completed" | "failed" | "canceled";
      };
  assistantMessageEventId?: string;
  assistantMessageText?: string;
  replyRefs?: ReplyRef[];
};

export type HostDeviceIdentity = {
  deviceId: string;
  publicKey: string;
};

