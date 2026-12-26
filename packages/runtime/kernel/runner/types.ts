import type { Api, Model } from "@earendil-works/pi-ai";
import type { ImageCapTarget } from "../shared/image-caps.js";
import type { BackgroundExitWake } from "./background-exit-wake.js";
import type { AgentThreadCalls } from "@stella/contracts/backend/agent-threads";
import type { DeviceCalls } from "@stella/contracts/backend/devices";
import type { HookEmitter } from "../extensions/hook-emitter.js";
import type {
  ScheduleToolApi,
  ToolContext,
  ToolUpdateCallback,
  ToolMetadata,
  ToolResult,
} from "../tools/types.js";
import type { ToolDefinition } from "../extensions/types.js";
import type { RuntimeStore } from "../storage/runtime-store.js";
import type {} from "@stella/contracts";
import type {
  HostRuntimeAuthRefreshResult,
  RuntimeAuthRefreshSource,
} from "@stella/contracts/protocol";
import type { LocalChatAppendEventArgs } from "@stella/node-shared/storage/shared.js";
import type { DeviceSigner } from "@stella/node-shared/home/device.js";

export type StellaHostRunnerOptions = {
  activation?: Promise<void>;
  deviceId: string;
  stellaAppDir: string;
  stellaDataDir: string;
  stellaBrowserBinPath?: string;
  stellaOfficeBinPath?: string;
  stellaComputerCliPath?: string;
  stellaMediaCliPath?: string;
  stellaXApiCliPath?: string;
  cliBridgeSocketPath?: string;
  requestMedia?: import("../tools/types.js").ToolHostOptions["requestMedia"];
  requestXApi?: import("../tools/types.js").ToolHostOptions["requestXApi"];
  askUser?: import("../tools/user.js").UserToolsConfig["askUser"];
  requestSecureInput?: import("../tools/user.js").UserToolsConfig["requestSecureInput"];
  useSecureValue?: import("../tools/user.js").UserToolsConfig["useSecureValue"];
  revealSecureValueForFill?: import("../tools/user.js").UserToolsConfig["revealSecureValueForFill"];
  requestBrowserExtensionConnect?: (
    payload: {
      conversationId?: string;
      agentId?: string;
      command?: string;
    },
    signal?: AbortSignal,
  ) => Promise<
    | { ok: true; status: "connected" | "already_connected" }
    | {
        ok: false;
        reason: "declined" | "cancelled" | "timeout" | "unsupported" | string;
      }
  >;
  requestConnectorConnection?: (
    payload: {
      id: string;
      name: string;
      description?: string;
      iconUrl?: string;
      category?: string;
      reason?: string;
      conversationId?: string;
    },
    signal?: AbortSignal,
  ) => Promise<
    | { ok: true; status: "connected" | "already_connected" }
    | {
        ok: false;
        reason: "declined" | "cancelled" | "timeout" | "unsupported" | string;
      }
  >;
  requestLinkedFileCopyPermission?: () => Promise<boolean>;
  requestRuntimeAuthRefresh?: (payload: {
    source: RuntimeAuthRefreshSource;
  }) => Promise<HostRuntimeAuthRefreshResult>;
  requestChallengeToken?: () => Promise<string | undefined>;
  getDeviceSigner?: () => Promise<DeviceSigner> | DeviceSigner;
  scheduleApi?: ScheduleToolApi;
  runtimeStore: RuntimeStore;
  appendLocalChatEvent?: (args: LocalChatAppendEventArgs) => void;
};

export type AgentHealth = {
  ready: boolean;
  reason?: string;
  engine?: string;
};

export type ParsedAgentLike = {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  agentTypes: string[];
  toolsAllowlist?: string[];
  model?: string;
  maxAgentDepth?: number;
};

export type RunnerPaths = {
  extensionsPath: string;
};

export type RunnerState = {
  backendUrl: string | null;
  authToken: string | null;
  hasConnectedAccount: boolean;
  cloudSyncEnabled: boolean;
  isRunning: boolean;
  isInitialized: boolean;
  initializationPromise: Promise<void> | null;
  initializationStarted: import("../shared/readiness-latch.js").ReadinessLatch;
  backgroundExitWake: BackgroundExitWake | null;
  backgroundExitTarget?: BackgroundExitTarget;
  piReportDelivery?: PiReportDelivery;
  agentHistoryQuery?: AgentHistoryQuery;
  loadedAgents: ParsedAgentLike[];
  webSearch:
    | ((
        query: string,
        options?: { category?: string },
      ) => Promise<{
        text: string;
        results: Array<{ title: string; url: string; snippet: string }>;
      }>)
    | null;
};

export type RunnerContext = {
  loadExecutionContext?: () => Promise<import("@stella/contracts/execution-context").ExecutionContextSnapshot>;
  loadAccountStanding?: () => Promise<import("@stella/contracts/account-standing").AccountStanding | undefined>;
  backend: import("./backend-session.js").BackendSession;
  deviceId: string;
  stellaAppDir: string;
  stellaDataDir: string;
  stellaBrowserBinPath?: string;
  stellaOfficeBinPath?: string;
  stellaComputerCliPath?: string;
  stellaMediaCliPath?: string;
  stellaXApiCliPath?: string;
  cliBridgeSocketPath?: string;
  requestMedia?: import("../tools/types.js").ToolHostOptions["requestMedia"];
  requestXApi?: import("../tools/types.js").ToolHostOptions["requestXApi"];
  askUser?: StellaHostRunnerOptions["askUser"];
  requestSecureInput?: StellaHostRunnerOptions["requestSecureInput"];
  useSecureValue?: StellaHostRunnerOptions["useSecureValue"];
  revealSecureValueForFill?: StellaHostRunnerOptions["revealSecureValueForFill"];
  requestRuntimeAuthRefresh?: StellaHostRunnerOptions["requestRuntimeAuthRefresh"];
  requestChallengeToken?: StellaHostRunnerOptions["requestChallengeToken"];
  getDeviceSigner?: StellaHostRunnerOptions["getDeviceSigner"];
  scheduleApi?: ScheduleToolApi;
  runtimeStore: RuntimeStore;
  appendLocalChatEvent?: StellaHostRunnerOptions["appendLocalChatEvent"];
  cloudTranscript: import("./cloud-transcript-write.js").CloudTranscriptWriter;
  brainLeases: import("./brain-lease.js").BrainLeaseView;
  piCloudAgentThreads: PiCloudAgentThreads;
  cloudOwnerGeneration: (conversationId?: string) => Promise<string>;
  linkedFilePublisher: import("../device-files/linked-file-publisher.js").LinkedFilePublisher;
  publishLinkedFiles: (text: string, conversationId: string) => void;
  paths: RunnerPaths;
  state: RunnerState;
  hookEmitter: HookEmitter;
  toolHost: {
    getToolCatalog: (
      agentType?: string,
      options?: {
        model?: Pick<Model<Api>, "api" | "provider" | "id" | "name">;
        agentEngine?: import("../tools/file-edit-policy.js").FileEditAgentEngine;
        parentOwned?: boolean;
      },
    ) => ToolMetadata[];
    executeTool: (
      toolName: string,
      toolArgs: Record<string, unknown>,
      context: ToolContext,
      signal?: AbortSignal,
      onUpdate?: ToolUpdateCallback,
      onHeld?: (held: boolean) => void,
    ) => Promise<ToolResult>;
    executeToolCall: (
      toolName: string,
      toolArgs: Record<string, unknown>,
      context: ToolContext,
      signal?: AbortSignal,
      onUpdate?: ToolUpdateCallback,
      onHeld?: (held: boolean) => void,
    ) => Promise<ToolResult>;
    buildAgentShellEnvironment: (
      context: ToolContext,
      cwd: string,
    ) => Record<string, string>;
    setToolCallHooks: (hooks: Pick<HookEmitter, "emit"> | undefined) => void;
    releaseAgentComputerSessions: (agentId: string) => Promise<number>;
    endAgentCodeRuntime: (agentId: string) => Promise<number>;
    traceTask: (args: { conversationId: string; agentId: string } & import("@stella/contracts/backend/activity").TraceUpdate) => void;
    browserTaskStarted: (agentId: string) => void;
    browserTaskEnded: (agentId: string, keepTabs: boolean, report?: string) => void;
    registerExtensionTools: (tools: ToolDefinition[]) => void;
    unregisterExtensionTools: () => void;
    listUntoldTaskShells: (agentId: string) => import("../tools/shell.js").UntoldTaskShell[];
    claimShellExit: (
      sessionId: string,
    ) => import("../tools/shell.js").ShellExitSnapshot | null;
    releaseShellExit: (sessionId: string) => void;
    watchShellIdle: (
      sessionId: string,
      onIdle: (notice: import("../shared/command-idle-watch.js").CommandIdleNotice) => void,
    ) => () => void;
    readRunningShell: (sessionId: string) => import("../tools/shell.js").RunningShellSnapshot | null;
    ackShellExit: (sessionId: string) => void;
    listRunningTaskShells: () => import("../tools/shell.js").RunningTaskShell[];
    listUntoldTaskExits: () => import("../tools/shell.js").ShellExitSnapshot[];
    onTaskShellsChanged: (listener: (() => void) | undefined) => void;
    shellKeepers: import("../tools/shell/keeper.js").ShellKeepers;
    killAllShells: () => Promise<void>;
    stopTaskShell: (sessionId: string) => Promise<void> | void;
    shutdown: () => Promise<void>;
  };
};

export type BackgroundExitTarget = {
  /** "held": nothing wakes it until the account its chat's work belongs to is signed in. */
  status: (agentId: string, conversationId: string) => Promise<string>;
  deliver: (wake: {
    conversationId: string;
    agentId: string;
    eventId: string;
    isCurrent: () => boolean;
    text: string;
  }) => Promise<boolean>;
};

export type AgentHistoryQuery = (request: {
  conversationId: string;
  threadId?: string;
  args: Record<string, unknown>;
}) => Promise<unknown>;

export type PiReportDelivery = (report: {
  conversationId: string;
  requestId: string;
  text: string;
  agentReport?: import("@stella/contracts/agent-wake-prompt").AgentReportEnvelope;
  untilPlaced?: true;
}) => Promise<void>;

export type PiCloudAgentThreads = {
  execution: (model: string | undefined) => Promise<import("@stella/contracts/agent-engine").CloudExecutionSelection | undefined>;
  start: (request: {
    conversationId: string;
    requestId: string;
    description: string;
    prompt: string;
    model: string;
    parentThreadId?: string;
    workspace?: import("@stella/contracts/turn-plane/turn-start").AgentWorkspaceSize;
  }) => Promise<{ threadId: string; note?: string }>;
  startOnDevice: (request: {
    conversationId: string;
    requestId: string;
    description: string;
    prompt: string;
    targetDeviceId: string;
    model?: string;
    parentThreadId?: string;
  }) => Promise<{ threadId: string; waitingForDevice: boolean }>;
  message: (request: {
    conversationId: string;
    threadId: string;
    requestId: string;
    description: string;
    message: string;
    model?: string;
    framed?: boolean;
  }) => Promise<"steered" | "resumed">;
  stop: (request: {
    conversationId: string;
    threadId: string;
    requestId: string;
  }) => Promise<AgentThreadCalls["agentThreads.stop"]["result"]>;
};

export type RunnerPublicApi = {
  deviceId: string;
  hookEmitter: HookEmitter;
  piCloudAgentThreads: PiCloudAgentThreads;
  setPiReportDelivery: (delivery: PiReportDelivery | null) => void;
  setAgentHistoryQuery: (query: AgentHistoryQuery | null) => void;
  setBackgroundExitTarget: (target: BackgroundExitTarget | null) => void;
  backgroundExits: {
    arm: (args: {
      conversationId: string;
      agentId: string;
      sessionIds: string[];
      interrupted?: boolean;
    }) => string[];
    disarm: (owner: { conversationId: string; agentId: string } | string) => void;
    /** Ends background work still running, code cells too. */
    stop: (sessionIds: string[]) => Promise<void>;
    /** Exits told another way (the quit's record): no wake and no later quit reports them any more. */
    settle: (sessionIds: string[]) => void;
    untold: (agentId: string) => import("../tools/shell.js").UntoldTaskShell[];
    takeEnded: (agentId: string) => Promise<string | undefined>;
    endAgentSessions: (agentId: string) => Promise<number>;
  };
  deliverOrchestratorNote: PiReportDelivery;
  setBackendUrl: (value: string | null) => void;
  /** Whose work this process does, known before there is a token. The first one said stays. */
  setAccount: (value: string | null | undefined) => void;
  /** No account's Drive opens until this is called: what another account left running may still write into the folder. */
  holdDrive: () => () => void;
  noteOthersRan: () => void;
  leaveDrive: (busy: boolean) => Promise<boolean>;
  setAuthToken: (value: string | null) => void;
  setHasConnectedAccount: (value: boolean) => void;
  setCloudSyncEnabled: (enabled: boolean) => void;
  start: () => void;
  stop: () => Promise<void>;
  waitUntilInitialized: (options?: { verifyStartup?: boolean }) => Promise<void>;
  getStellaSiteAuth: () => { baseUrl: string; authToken: string } | null;
  getStellaTrialSite: () => { baseUrl: string } | null;
  pushedDevices: () => import("@stella/contracts/turn-plane/placement").DeviceDestination[] | undefined;
  loadExecutionContext: () => Promise<
    import("@stella/contracts/execution-context").ExecutionContextSnapshot | undefined
  >;
  loadAccountStanding: () => Promise<import("@stella/contracts/account-standing").AccountStanding | undefined>;
  shellKeepers: import("../tools/shell/keeper.js").ShellKeepers;
  killAllShells: () => Promise<void>;
  runningTaskShells: () => import("../tools/shell.js").RunningTaskShell[];
  untoldTaskExits: () => Promise<import("../tools/shell.js").ShellExitSnapshot[]>;
  onTaskShellsChanged: (listener: (() => void) | undefined) => void;
  piTools: import("./pi-tools.js").RunnerPiTools;
  agentHealthCheck: () => AgentHealth;
  /** Loads the runtime's extensions again from disk and puts them in place of the running ones, or keeps the running ones if any part fails to load. */
  reloadExtensions: () => Promise<
    | { reloaded: true; extensionsPath: string; tools: number; ms: number }
    | { reloaded: false; reason: string; loadFailed: boolean }
  >;
  warmModelCatalog: () => Promise<void>;
  resolveImageTarget: (
    agentType?: string,
  ) => Promise<Pick<ImageCapTarget, "provider" | "api" | "modelId"> | null>;
  webSearch: (
    query: string,
    options?: { category?: string },
  ) => Promise<{
    text: string;
    results: Array<{ title: string; url: string; snippet: string }>;
  }>;
  publishLinkedFiles: (text: string, conversationId: string) => void;
  restoreClaudeCodeSession: (args: {
    threadId: string;
    cwd?: string;
    atJournalSeq?: number;
  }) => Promise<
    import("./claude-session-sync.js").ClaudeSessionRestoreResult | null
  >;
  flushClaudeSessionSync: (timeoutMs?: number) => Promise<boolean>;
  brainLeases: Pick<import("./brain-lease.js").BrainLeaseView, "note" | "holds" | "claim" | "beganUnder">;
  cloudJournal: {
    begin: import("./cloud-transcript-write.js").CloudTranscriptWriter["begin"];
    promptSeq: import("./cloud-transcript-write.js").CloudTranscriptWriter["promptSeq"];
    finish: import("./cloud-transcript-write.js").CloudTranscriptWriter["finish"];
    finishOutcome: import("./cloud-transcript-write.js").CloudTranscriptWriter["finishOutcome"];
    append: import("./cloud-transcript-write.js").CloudTranscriptWriter["append"];
    history: import("./cloud-transcript-write.js").CloudTranscriptWriter["history"];
    priorTurnPromptSeq: import("./cloud-transcript-write.js").CloudTranscriptWriter["priorTurnPromptSeq"];
    ownerGeneration: (conversationId?: string) => Promise<string>;
  };
  computerAgents: {
    start: import("./computer-agent-cloud-records.js").ComputerAgentCloudRecords["create"];
    complete: import("./computer-agent-cloud-records.js").ComputerAgentCloudRecords["complete"];
    dropQueuedStarts: import("./computer-agent-cloud-records.js").ComputerAgentCloudRecords["dropQueuedStarts"];
    reconcile: (
      elsewhere: (
        threadId: string,
      ) => Promise<import("./computer-agent-reconcile.js").ComputerAgentStanding | "missing" | undefined>,
    ) => Promise<{ settled: string[] }>;
  };
  agentThreads: {
    directory: (
      conversationId: string,
      threadIds?: string[],
    ) => Promise<AgentThreadCalls["agentThreads.directory"]["result"]>;
    history: (
      args: import("@stella/contracts/backend/agent-logs").AgentLogCalls["agentLogs.history"]["args"],
    ) => Promise<import("@stella/contracts/backend/agent-logs").AgentLogCalls["agentLogs.history"]["result"]>;
    sessionHistory: (conversationId: string, query: Record<string, unknown>) => Promise<unknown>;
    message: (
      args: Omit<AgentThreadCalls["agentThreads.message"]["args"], "ownerGeneration">,
    ) => Promise<AgentThreadCalls["agentThreads.message"]["result"]>;
    stop: (
      args: Omit<AgentThreadCalls["agentThreads.stop"]["args"], "ownerGeneration">,
    ) => Promise<AgentThreadCalls["agentThreads.stop"]["result"]>;
    note: (args: {
      noteId: string;
      conversationId: string;
      fromThreadId: string;
      text: string;
      toThreadId?: string;
    }) => Promise<void>;
    handoff: (
      args: Omit<AgentThreadCalls["agentThreads.handoff"]["args"], "ownerGeneration" | "fromDeviceId">,
    ) => Promise<AgentThreadCalls["agentThreads.handoff"]["result"]>;
    settleMove: (
      args: Omit<AgentThreadCalls["agentThreads.settleMove"]["args"], "ownerGeneration">,
    ) => Promise<AgentThreadCalls["agentThreads.settleMove"]["result"]>;
    noteModel: (
      args: Omit<AgentThreadCalls["agentThreads.noteModel"]["args"], "ownerGeneration" | "deviceId">,
    ) => Promise<AgentThreadCalls["agentThreads.noteModel"]["result"]>;
    move: (
      args: Omit<AgentThreadCalls["agentThreads.move"]["args"], "ownerGeneration" | "execution">,
    ) => Promise<AgentThreadCalls["agentThreads.move"]["result"]>;
  };
  usageLimits: {
    note: (
      args: Omit<AgentThreadCalls["usageLimits.note"]["args"], "ownerGeneration" | "originDeviceId">,
    ) => Promise<AgentThreadCalls["usageLimits.note"]["result"]>;
    resume: (
      args: AgentThreadCalls["usageLimits.resume"]["args"],
    ) => Promise<AgentThreadCalls["usageLimits.resume"]["result"]>;
  };
  signInAlert: (
    args: Omit<DeviceCalls["phone.notifySignIn"]["args"], "deviceId">,
  ) => Promise<DeviceCalls["phone.notifySignIn"]["result"]>;
  notifyActivity: (
    args: DeviceCalls["phone.notifyActivity"]["args"],
  ) => Promise<DeviceCalls["phone.notifyActivity"]["result"]>;
  safeguards: {
    resolve: (
      args: AgentThreadCalls["safeguards.resolve"]["args"],
    ) => Promise<AgentThreadCalls["safeguards.resolve"]["result"]>;
  };
    agentLogs: {
    append: (
      args: import("@stella/contracts/backend/agent-logs").AgentLogCalls["agentLogs.append"]["args"],
    ) => Promise<import("@stella/contracts/backend/agent-logs").AgentLogCalls["agentLogs.append"]["result"]>;
    read: (
      args: import("@stella/contracts/backend/agent-logs").AgentLogCalls["agentLogs.read"]["args"],
    ) => Promise<import("@stella/contracts/backend/agent-logs").AgentLogCalls["agentLogs.read"]["result"]>;
  };
  googleWorkspaceGetAuthStatus: () => Promise<{
    connected: boolean;
    unavailable?: boolean;
    email?: string;
    name?: string;
  }>;
  googleWorkspaceConnect: () => Promise<{
    connected: boolean;
    unavailable?: boolean;
    email?: string;
    name?: string;
  }>;
  googleWorkspaceDisconnect: () => Promise<{ ok: boolean }>;
  /** What this computer keeps of these Stella Drive paths (a folder's path ends in "/"). */
  driveKeepState: (paths: string[]) => Promise<import("@stella/contracts/drive-keep").DriveKeepSnapshot>;
  driveSettled: () => Promise<void>;
  driveNotices: (close?: number) => import("@stella/contracts/drive-keep").DriveNotices;
  /** Keeps Drive files or folders on this computer, or lets them go back to the cloud when not needed. */
  driveSetKept: (paths: string[], kept: boolean) => Promise<{ ok: boolean }>;
  /** Downloads Drive files kept online only (absolute paths in the Drive folder, or relative to it). */
  driveEnsureLocal: (paths: string[]) => Promise<import("../drive-sync/drive-sync.js").DriveLocalResult[]>;
};
