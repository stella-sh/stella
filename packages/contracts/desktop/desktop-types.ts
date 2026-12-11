import type { ReasoningEffortLevel } from "../reasoning-effort.js";
import type { DeviceFileMissingReason } from "../device-files.js";
import type { RealtimeVoicePreferences } from "../local-preferences.js";

export type DesktopTelemetryState = {
  enabled: boolean;
  accountOffPending: boolean;
  /** Waiting for the opt-in answer (EU/EEA, UK, Korea, China, Québec): the account's choice isn't mirrored meanwhile. */
  held?: boolean;
};

export type DesktopAnonymousCountsState = {
  available: boolean;
  enabled: boolean;
};

export type IpcPoint = { x: number; y: number };

export type IpcRect = { x: number; y: number; width: number; height: number };

export type CapturedScreenshot = {
  dataUrl: string;
  width: number;
  height: number;
};

export type RegionCaptureResult = {
  screenshot: CapturedScreenshot | null;
  window: {
    app: string;
    title: string;
    bounds: IpcRect;
  } | null;
};

export type WindowHighlightTone = "default" | "subtle";

export type DisplayReadFileResult =
  | {
      bytes: Uint8Array;
      sizeBytes: number;
      mimeType: string;
      truncated: boolean;
      missing: false;
    }
  | {
      missing: true;
      mimeType: string;
      path: string;
      reason?: DeviceFileMissingReason;
    };

export type DisplayPathStat = {
  kind: "file" | "directory";
  sizeBytes: number;
  mimeType: string;
  modifiedAt: number;
  deviceId?: string;
  deviceName?: string;
};

export type DisplayFolderListing = {
  path: string;
  entries: Array<{
    name: string;
    path: string;
    kind: "file" | "directory";
    sizeBytes: number;
    modifiedAt: number;
  }>;
  truncated: boolean;
  deviceName?: string;
};

export type CanvasHtmlEntry = {
  filePath: string;
  slug: string;
  title: string;
  createdAt: number;
};

export type DisplayTrashItem = {
  id: string;
  source: string;
  originalPath: string;
  trashPath: string;
  trashedAt: number;
  purgeAfter: number;
  requestId?: string;
  agentType?: string;
  conversationId?: string;
};

export type DisplayTrashPurgeResult = {
  checked: number;
  purged: number;
  skipped: number;
  errors: string[];
};

export type ShortcutRegistrationResult = {
  ok: boolean;
  requestedShortcut: string;
  activeShortcut: string;
  error?: string;
};

export type VoiceOrchestratorActivity = {
  requestId: string;
  kind: "status" | "tool-start" | "tool-end";
  statusText?: string;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
};

export type VoiceTranscriptPayload = {
  conversationId: string;
  role: "user" | "assistant";
  text: string;
  uiVisibility?: "visible" | "hidden";
  voiceSession?: { durationMs: number };
};

export type RealtimeVoiceSession =
  | {
      provider: "openai";
      clientSecret: string;
      model: string;
      voice: string;
      expiresAt?: number;
      sessionId?: string;
    }
  | {
      provider: "xai";
      clientSecret: string;
      model: string;
      voice: string;
      expiresAt?: number;
    };

export type OnDeviceDictationUnavailableReason =
  | "platform"
  | "missing-helper"
  | "unsupported"
  | "dictation-off"
  | "speech-denied"
  | "speech-restricted"
  | "no-usage-description"
  | "failed";

export type OnDeviceDictationSetup = {
  receivedBytes: number;
  totalBytes: number;
  error?: string;
};

export type OnDeviceDictationStatus =
  | {
      available: true;
      /** `phonon`: Stella's own Phonon-2.5 model on Linux and Windows (engine/phonon); the others are Apple's. */
      engine: "analyzer" | "sfspeech" | "phonon";
      locale: string;
      locales: string[];
      /** Phonon's model isn't on this computer yet: it's downloading (or waiting to retry, with `error`).
       * A dictation can start anyway; it's transcribed once the model is here. */
      setup?: OnDeviceDictationSetup;
    }
  | {
      available: false;
      reason: OnDeviceDictationUnavailableReason;
      locales: string[];
    };

export type TranscriptWord = { w: string; s: number; e: number };

export type OnDeviceTranscript = { text: string; words: TranscriptWord[] };

export type DictationCaptureEvent = {
  captureId: string;
  /** `signal`: the device delivered sound (a sample that isn't exactly zero), so the microphone works. */
  event: "live" | "signal" | "ended" | "failed";
  message?: string;
};

export type DictationToggle = {
  startId?: string;
  action?: "toggle" | "start" | "stop" | "cancel";
  source?: "companion";
};

export type RuntimeAvailabilitySnapshot = {
  connected: boolean;
  ready: boolean;
  reason?: string;
  pendingRuntimeRestart?: boolean;
};

export type PermissionStatus = {
  accessibility: boolean;
  screen: boolean;
  microphone: boolean;
  microphoneStatus:
    | "not-determined"
    | "granted"
    | "denied"
    | "restricted"
    | "unknown";
};

export type ResettablePermissionKind =
  | "accessibility"
  | "screen"
  | "microphone";

export type LockedComputerUseStatus = {
  ok: boolean;
  enabled: boolean;
  installed: boolean;
  active: boolean;
  locked: boolean;
  suppressedUntilManualUnlock: boolean;
  message: string;
  warnings: string[];
};

export type OkResult = { ok: boolean };

export type OkErrorResult = { ok: boolean; error?: string };

export type FileResult = { ok: boolean; path?: string; error?: string };

export type PromptPresetSummary = { id: string; name: string; agentId: string };

export type ReasoningEffortPreference = ReasoningEffortLevel;

export type LocalModelPreferences = {
  defaultModels: Record<string, string>;
  modelOverrides: Record<string, string>;
  assistantPropagatedAgents: string[];
  reasoningEfforts: Record<string, ReasoningEffortPreference>;
  stellaConversationModelOverrides: Record<string, string>;
  stellaConversationReasoningEfforts: Record<string, ReasoningEffortPreference>;
  agentRuntimeEngine: "default" | "claude_code_local" | "codex_cli";
  codexModel: string;
  codexModelExplicit: boolean;
  codexReasoningEffort: ReasoningEffortPreference;
  codexServiceTier: "standard" | "fast";
  claudeCodeModel: string;
  claudeCodeReasoningEffort: ReasoningEffortPreference;
  useNativeClaudeCodeRuntime: boolean;
  maxAgentConcurrency: number;
  imageGeneration: {
    provider: "stella" | "openai" | "openrouter" | "fal";
    model?: string;
  };
  realtimeVoice: RealtimeVoicePreferences;
  memoryEnabled: boolean;
  memoryChoice: boolean | null;
  /** Goes up with every write that changes these preferences, whoever makes it. */
  modelRevision: number;
  /** When the model choice last changed (voice, memory, image and concurrency settings aside). */
  modelChangedAt: number;
};

export type LocalLlmOAuthProviderSummary = {
  provider: string;
  label: string;
};

export type ConnectorConnectRequest = {
  requestId: string;
  id: string;
  name: string;
  description?: string;
  iconUrl?: string;
  category?: string;
  reason?: string;
  kind?: "integration" | "browser-extension";
  conversationId?: string;
};

export type ConnectorConnectUpdate = {
  requestId: string;
  phase:
    | "connecting"
    | "connected"
    | "declined"
    | "cancelled"
    | "timeout"
    | "error";
  message?: string;
};

export type MeetingStatus = {
  available: boolean;
  running?: boolean;
  recording?: boolean;
  paused?: boolean;
  sessionId?: string | null;
  startedAtMs?: number | null;
  segmentSeconds?: number;
  screenPermission?: boolean;
  micPermission?: boolean;
};

export type MeetingStartResult = {
  ok: boolean;
  sessionId?: string;
  dir?: string;
  segmentSeconds?: number;
  system?: boolean;
  mic?: boolean;
  startedAtMs?: number;
  reason?: string;
};

export type MeetingStopResult = {
  ok: boolean;
  sessionId?: string;
  dir?: string;
  durationMs?: number;
  systemSegments?: number;
  micSegments?: number;
  reason?: string;
};

export type NativeIntegrationAccount = {
  id: string;
  email?: string;
  label: string;
  primary: boolean;
  connected: boolean;
};

export type NativeIntegration = {
  id: string;
  name: string;
  category: string;
  auth: readonly string[];
  catalogToolCount: number;
  availability: "ready";
  provider: "google-workspace" | "oauth-catalog" | "backend-composio";
  localExecution?: "production-ready" | "incomplete";
  toolPrefix?: string;
  sourceUrl?: string;
  iconUrl?: string;
  description: string;
  connectable: boolean;
  oauthSetupStatus:
    | "ready"
    | "local_implementation_incomplete"
    | "missing_oauth_app"
    | "missing_backend_exchange"
    | "missing_callback_bridge";
  oauthSetupMessage: string;
  oauthSetupGroup?: {
    id: string;
    name: string;
  };
  oauthProviderTemplate?: boolean;
  enabled: boolean;
  enabledAt?: number;
  toolCount: number;
  actionCount?: number;
  multiAccount?: boolean;
  accounts?: NativeIntegrationAccount[];
};
