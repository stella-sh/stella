import { inlineViewsAsText } from "@stella/contracts/inline-views";
import { serverNow, steadyNow } from "@stella/contracts/server-clock";
import type {
  VoiceHistoryMessage,
  VoiceHistoryRole,
  VoiceLease,
  VoiceLeaseEvent,
} from "@stella/contracts/backend/voice";
import {
  VOICE_HISTORY_MAX_CHARS,
  VOICE_HISTORY_MAX_MESSAGES,
  VOICE_INSTRUCTIONS_MAX_CHARS,
} from "@stella/contracts/backend/voice";
import { backendClient } from "@/platform/backend/backend-client";
import { getVoiceSessionPromptConfig } from "@/prompts";
import type { RuntimeVoiceHistoryItem } from "@stella/contracts/protocol";
import { computeAnalyserEnergy } from "@/features/voice/services/audio-energy";
import {
  createConversationUpdateFeed,
  type ConversationUpdate,
  type ConversationUpdateFeed,
} from "@/features/voice/services/conversation-updates";
import { DelegationController } from "./delegation-controller";
import {
  createAppendDelegationChannel,
  createFunctionCallDelegationChannel,
} from "./delegation-channels";
import { SessionAppendChannel } from "./session-append-channel";
import {
  TranscriptAccumulator,
  type CompletedTranscriptTurn,
} from "./transcript-accumulator";
import {
  createRealtimeTransport,
  resolveActiveProvider,
} from "./providers/provider-registry";
import { requireVoiceSessionAuthority } from "./providers/types";
import type {
  RealtimeProviderKey,
  VoiceSessionAuthority,
} from "./providers/types";
import type { RealtimeTransport } from "./transports/types";

const isEventRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type VoiceSessionState =
  | "idle"
  | "connecting"
  | "connected"
  | "error"
  | "disconnecting";

export type VoiceSessionEvent =
  | { type: "state-change"; state: VoiceSessionState; error?: string }
  | { type: "user-transcript"; text: string; isFinal: boolean }
  | { type: "assistant-transcript"; text: string; isFinal: boolean }
  | { type: "tool-start"; name: string; callId: string }
  | { type: "tool-end"; name: string; callId: string; result: string }
  | { type: "speaking-start" }
  | { type: "speaking-end" }
  | { type: "user-speaking-start" }
  | { type: "user-speaking-end" };

type VoiceSessionListener = (event: VoiceSessionEvent) => void;

type VoiceRuntimeState = {
  activeSession: { disconnect: () => Promise<void> } | null;
};

const VOICE_RUNTIME_STATE_KEY = "__stellaRealtimeVoiceRuntimeState";

const getVoiceRuntimeState = (): VoiceRuntimeState => {
  const root = globalThis as typeof globalThis & {
    [VOICE_RUNTIME_STATE_KEY]?: VoiceRuntimeState;
  };
  if (!root[VOICE_RUNTIME_STATE_KEY]) {
    root[VOICE_RUNTIME_STATE_KEY] = {
      activeSession: null,
    };
  }
  return root[VOICE_RUNTIME_STATE_KEY];
};

const ECHO_GUARD_SAMPLE_MS = 40;
const ECHO_GUARD_OUTPUT_LEVEL_THRESHOLD = 0.02;
const ECHO_GUARD_BARGE_IN_MIN_MIC_LEVEL = 0.05;
const ECHO_GUARD_BARGE_IN_MARGIN = 0.02;
const ECHO_GUARD_BARGE_IN_RATIO = 0.85;
const ECHO_GUARD_RELEASE_MS = 180;
const STELLA_VOICE_LEASE_HEARTBEAT_MS = 2_000;
const STELLA_VOICE_LEASE_REQUEST_TIMEOUT_MS = 1_500;
const STELLA_VOICE_AUTHORITY_MAX_LOCAL_LIFETIME_MS = 10_000;
const STELLA_VOICE_AUTHORITY_EXPIRY_SKEW_MS = 1_000;
const SPOKEN_MEMORY_SIZE = 24;

type VoiceEchoMetrics = {
  assistantSpeaking: boolean;
  micLevel: number;
  outputLevel: number;
  recentOutputActiveUntil?: number;
  now?: number;
};

type VoiceLeaseRequest = {
  leaseId: string;
  event: VoiceLeaseEvent;
  attempt?: string;
};

/** How many heartbeat ticks the app keeps retrying its connection report (older backends refuse it). */
const STELLA_VOICE_CONFIRM_TRIES = 12;

const GOODBYE_PHRASES = [
  /^(?:hey\s+|ok(?:ay)?\s+|alright\s+)?(?:bye|goodbye|good\s*bye)(?:\s+stella)?[\s.!?,]*$/i,
  /^(?:bye|goodbye)\s+(?:now|then|for\s+now)[\s.!?,]*$/i,
  /^(?:thanks?|thank\s+you)[,\s]+(?:bye|goodbye)[\s.!?,]*$/i,
];

function matchesGoodbye(transcript: string): boolean {
  const trimmed = transcript.trim();
  if (!trimmed) return false;
  return GOODBYE_PHRASES.some((re) => re.test(trimmed));
}

function shouldGateVoiceInputForEcho({
  assistantSpeaking,
  micLevel,
  outputLevel,
  recentOutputActiveUntil = 0,
  now = steadyNow(),
}: VoiceEchoMetrics): boolean {
  const assistantAudioActive =
    assistantSpeaking || recentOutputActiveUntil > now;
  if (!assistantAudioActive || outputLevel < ECHO_GUARD_OUTPUT_LEVEL_THRESHOLD) {
    return false;
  }

  const userLikelyBargingIn =
    micLevel >= ECHO_GUARD_BARGE_IN_MIN_MIC_LEVEL &&
    micLevel >=
      outputLevel * ECHO_GUARD_BARGE_IN_RATIO + ECHO_GUARD_BARGE_IN_MARGIN;

  return !userLikelyBargingIn;
}

const HISTORY_ROLE_BY_RUNTIME_ROLE: Record<string, VoiceHistoryRole> = {
  user: "user",
  assistant: "assistant",
  toolResult: "developer",
  runtimeInternal: "developer",
};

export const buildVoiceStartupHistory = (
  history: RuntimeVoiceHistoryItem[] | undefined,
  limits: { maxMessages: number; maxChars: number } = {
    maxMessages: VOICE_HISTORY_MAX_MESSAGES,
    maxChars: VOICE_HISTORY_MAX_CHARS,
  },
): VoiceHistoryMessage[] => {
  const selected: VoiceHistoryMessage[] = [];
  let chars = 0;
  for (let index = (history?.length ?? 0) - 1; index >= 0; index -= 1) {
    const item = history?.[index];
    if (!item) continue;
    const role = HISTORY_ROLE_BY_RUNTIME_ROLE[item.role];
    // A reply's inline views go in as their names, never their source.
    const text = (role === "assistant" ? inlineViewsAsText(item.content) : item.content).trim();
    if (!role || !text) continue;
    if (selected.length >= limits.maxMessages) break;
    if (chars + text.length > limits.maxChars) {
      if (selected.length > 0) break;
      selected.push({ role, text: text.slice(0, limits.maxChars) });
      break;
    }
    chars += text.length;
    selected.push({ role, text });
  }
  return selected.reverse();
};

const buildVoiceSessionInstructions = (
  providerKey: RealtimeProviderKey,
): string => {
  const prompt = getVoiceSessionPromptConfig();
  const sections = [prompt.basePrompt.trim()];
  if (providerKey !== "stella") {
    const handoff = prompt.functionCallHandoffPrompt.trim();
    if (handoff) sections.push(handoff);
  }
  const instructions = sections.join("\n\n");
  if (instructions.length <= VOICE_INSTRUCTIONS_MAX_CHARS) {
    return instructions;
  }
  throw new Error(
    `The voice prompt is ${instructions.length} characters, over the ${VOICE_INSTRUCTIONS_MAX_CHARS} limit. Shorten it in Prompts.`,
  );
};

const normalizeSpoken = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);

export class RealtimeVoiceSession {
  private transport: RealtimeTransport | null = null;
  private managedAuthority: VoiceSessionAuthority | null = null;
  private sessionProvider: RealtimeProviderKey = "stella";

  private destroyed = false;
  private inputActive = false;
  private assistantOutputActive = false;
  private userSpeakingEmitted = false;
  private recentOutputActiveUntil = 0;
  private softInputMuted = false;
  private echoGuardTimer: ReturnType<typeof setInterval> | null = null;
  private inputEnergyBuffer: Uint8Array | null = null;
  private outputEnergyBuffer: Uint8Array | null = null;

  private readonly appends: SessionAppendChannel;
  private readonly transcript: TranscriptAccumulator;
  private delegation: DelegationController | null = null;
  private updateFeed: ConversationUpdateFeed | null = null;
  private readonly spokenMemory: string[] = [];
  private readonly deliveredUpdateIds = new Set<string>();

  private leaseHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private leaseExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private leaseTerminalReported = false;
  private leaseReportingGeneration = 0;
  private leaseHeartbeatInFlight = false;
  private connectionConfirmTriesLeft = 0;
  private connectionConfirmInFlight = false;
  private authorityTerminationPromise: Promise<void> | null = null;
  private authorityTerminationError: string | null = null;
  /** Why the transport closed while connect() was still setting it up. */
  private connectionLostReason: string | null = null;
  private authorityLocalExpiresAt: number | null = null;

  private _state: VoiceSessionState = "idle";
  private listeners = new Set<VoiceSessionListener>();
  private conversationId: string | null = null;

  constructor() {
    this.appends = new SessionAppendChannel((event) => this.sendEvent(event));
    this.transcript = new TranscriptAccumulator({
      onPartial: (role, text) => {
        this.emit({
          type: role === "user" ? "user-transcript" : "assistant-transcript",
          text,
          isFinal: false,
        });
      },
      onTurn: (turn) => this.handleCompletedTurn(turn),
    });
  }

  get state(): VoiceSessionState {
    return this._state;
  }

  get isDelegating(): boolean {
    return this.delegation?.isBusy ?? false;
  }

  setConversationId(conversationId: string) {
    this.conversationId = conversationId;
  }

  setInputActive(active: boolean) {
    this.inputActive = active;
    void this.transport?.setMicEnabled(active).catch((err) => {
      console.debug(
        "[realtime-voice] Failed to sync microphone state:",
        (err as Error).message,
      );
    });
  }

  on(listener: VoiceSessionListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: VoiceSessionEvent) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        console.debug(
          "[realtime-voice] Listener error:",
          (err as Error).message,
        );
      }
    }
  }

  private setState(state: VoiceSessionState, error?: string) {
    this._state = state;
    this.emit({ type: "state-change", state, error });
  }

  async connect(conversationId: string): Promise<void> {
    if (this._state !== "idle") {
      throw new Error(`Cannot connect in state: ${this._state}`);
    }
    this.conversationId = conversationId;
    this.setState("connecting");

    try {
      const orchestratorConfig = await window.desktop?.voice
        .getOrchestratorConfig?.({ conversationId })
        .catch((err) => {
          console.debug(
            "[realtime-voice] Failed to load orchestrator history:",
            (err as Error).message,
          );
          return null;
        });
      const activeProvider = await resolveActiveProvider();
      const instructions = buildVoiceSessionInstructions(activeProvider);
      const history = buildVoiceStartupHistory(orchestratorConfig?.history);
      if (this.destroyed) return;

      const { transport, token, providerKey } = await createRealtimeTransport(
        {
          conversationId,
          instructions,
          history,
        },
        activeProvider,
      );
      if (this.destroyed) {
        await transport.disconnect().catch(() => undefined);
        return;
      }

      this.transport = transport;
      this.sessionProvider = providerKey;
      if (providerKey === "stella") {
        this.managedAuthority = requireVoiceSessionAuthority(token);
        this.startLeaseReporting(this.managedAuthority);
        if (this.destroyed) {
          throw new Error(
            this.authorityTerminationError ??
              "Realtime voice lease ended while connecting",
          );
        }
      }

      this.startDelegation();
      await this.startConversationUpdates(conversationId);
      if (this.destroyed) {
        await transport.disconnect().catch(() => undefined);
        throw new Error(
          this.authorityTerminationError ??
            "Realtime voice lease ended while connecting",
        );
      }

      await transport.connect({
        onEvent: (event) => this.handleServerEvent(event),
        onClose: (reason) => {
          if (this._state === "connected" || this._state === "connecting") {
            if (this._state === "connecting") {
              this.connectionLostReason = reason || "Connection lost";
            }
            const terminalRequest = this.claimTerminalLeaseRequest("lost");
            const transportClose = this.disconnectTransportImmediately();
            const finishClosure = this.finishVoiceClosure(
              terminalRequest,
              transportClose,
            );
            this.cleanupAfterConnectionLoss();
            this.setState("error", reason || "Connection lost");
            void finishClosure;
          }
        },
      });
      if (this.destroyed) {
        await transport.disconnect().catch(() => undefined);
        throw new Error(
          this.authorityTerminationError ??
            "Realtime voice lease ended while connecting",
        );
      }

      this.assertStillConnecting(transport);

      await transport.setMicEnabled(this.inputActive);
      if (this.destroyed) {
        await transport.disconnect().catch(() => undefined);
        throw new Error(
          this.authorityTerminationError ??
            "Realtime voice lease ended while connecting",
        );
      }
      // The channel can close during any await above; its handler has already
      // released the transport and the lease, so never publish "connected".
      this.assertStillConnecting(transport);

      getVoiceRuntimeState().activeSession = this;
      if (this.managedAuthority?.callAttempt) {
        this.connectionConfirmTriesLeft = STELLA_VOICE_CONFIRM_TRIES;
        void this.confirmConnection(this.leaseReportingGeneration);
      }
      this.setState("connected");
      this.updateFeed?.start();
    } catch (err) {
      if (this.destroyed) {
        if (this.authorityTerminationError) {
          throw new Error(this.authorityTerminationError);
        }
        return;
      }
      const terminalRequest = this.claimTerminalLeaseRequest("lost");
      const transportClose = this.disconnectTransportImmediately();
      await this.finishVoiceClosure(terminalRequest, transportClose);
      this.managedAuthority = null;
      this.stopDelegation();
      this.stopConversationUpdates();
      const runtime = getVoiceRuntimeState();
      if (runtime.activeSession === this) {
        runtime.activeSession = null;
      }
      this.setState("error", (err as Error).message);
      throw err;
    }
  }

  private goodbyeCanEndVoice(): boolean {
    return (
      !this.destroyed &&
      this.inputActive &&
      this._state === "connected" &&
      getVoiceRuntimeState().activeSession === this
    );
  }

  private assertStillConnecting(transport: RealtimeTransport): void {
    if (this._state === "connecting" && this.transport === transport) return;
    throw new Error(
      this.connectionLostReason ?? "Realtime voice connection lost while connecting",
    );
  }

  async disconnect(): Promise<void> {
    if (this._state === "idle" || this._state === "disconnecting") return;
    this.destroyed = true;
    const runtime = getVoiceRuntimeState();
    if (runtime.activeSession === this) {
      runtime.activeSession = null;
    }
    this.setState("disconnecting");
    await this.tearDown();
    this.setState("idle");
  }

  getAnalyser(): AnalyserNode | null {
    return this.transport?.getMicAnalyser() ?? null;
  }

  getOutputAnalyser(): AnalyserNode | null {
    return this.transport?.getOutputAnalyser() ?? null;
  }

  private getAnalyserEnergy(
    analyser: AnalyserNode | null,
    kind: "input" | "output",
  ): number {
    const buffer =
      kind === "input" ? this.inputEnergyBuffer : this.outputEnergyBuffer;
    const result = computeAnalyserEnergy(analyser, buffer);
    if (kind === "input") {
      this.inputEnergyBuffer = result.buffer;
    } else {
      this.outputEnergyBuffer = result.buffer;
    }
    return result.energy;
  }

  private startEchoGuardMonitor() {
    if (this.echoGuardTimer) return;
    this.echoGuardTimer = setInterval(() => {
      this.syncEchoGuard();
      if (
        !this.assistantOutputActive &&
        this.recentOutputActiveUntil <= steadyNow()
      ) {
        if (this.softInputMuted) this.applySoftInputMute(false);
        this.stopEchoGuardMonitor();
      }
    }, ECHO_GUARD_SAMPLE_MS);
  }

  private stopEchoGuardMonitor() {
    if (this.echoGuardTimer) {
      clearInterval(this.echoGuardTimer);
      this.echoGuardTimer = null;
    }
  }

  private applySoftInputMute(shouldMute: boolean) {
    this.softInputMuted = shouldMute;
    this.transport?.applySoftInputMute(shouldMute);
  }

  private syncEchoGuard() {
    const shouldMute =
      this.inputActive &&
      shouldGateVoiceInputForEcho({
        assistantSpeaking: this.assistantOutputActive,
        micLevel: this.getAnalyserEnergy(
          this.transport?.getMicAnalyser() ?? null,
          "input",
        ),
        outputLevel: this.getAnalyserEnergy(
          this.transport?.getOutputAnalyser() ?? null,
          "output",
        ),
        recentOutputActiveUntil: this.recentOutputActiveUntil,
      });

    if (this.softInputMuted !== shouldMute) {
      this.applySoftInputMute(shouldMute);
    }
  }

  private sendEvent(event: Record<string, unknown>) {
    this.transport?.send(event);
  }

  private startDelegation() {
    const channel =
      this.sessionProvider === "stella"
        ? createAppendDelegationChannel(this.appends)
        : createFunctionCallDelegationChannel((event) => this.sendEvent(event));
    this.delegation = new DelegationController({
      channel,
      transcript: this.transcript,
      getConversationId: () => this.conversationId,
      isInputActive: () => this.inputActive,
      runOrchestrator: async ({ requestId, conversationId, message }) => {
        const api = window.desktop?.voice;
        if (!api?.orchestratorChat) {
          throw new Error("Stella's backend is not available on this device.");
        }
        return await api.orchestratorChat({
          requestId,
          conversationId,
          message,
        });
      },
      subscribeActivity: (handler) =>
        window.desktop?.voice.onOrchestratorActivity?.(handler) ??
        (() => undefined),
      events: {
        onToolStart: (name, callId) =>
          this.emit({ type: "tool-start", name, callId }),
        onToolEnd: (name, callId, result) =>
          this.emit({ type: "tool-end", name, callId, result }),
      },
    });
  }

  private stopDelegation() {
    this.delegation?.dispose();
    this.delegation = null;
    this.appends.dispose();
  }

  private async startConversationUpdates(conversationId: string) {
    if (this.sessionProvider !== "stella") return;
    const feed = createConversationUpdateFeed({
      conversationId,
      onUpdate: (update) => this.handleConversationUpdate(update),
    });
    this.updateFeed = feed;
    await feed.prime().catch((err) => {
      console.debug(
        "[realtime-voice] Failed to prime conversation updates:",
        (err as Error).message,
      );
    });
  }

  private stopConversationUpdates() {
    this.updateFeed?.stop();
    this.updateFeed = null;
    this.deliveredUpdateIds.clear();
  }

  private handleConversationUpdate(update: ConversationUpdate) {
    if (this.destroyed || this._state !== "connected") return;
    if (this.deliveredUpdateIds.has(update.id)) return;
    this.deliveredUpdateIds.add(update.id);

    if (this.wasAlreadyHeard(update.text)) return;

    if (update.kind === "say" && this.inputActive) {
      this.appends.append(
        "commentary",
        update.text,
        this.delegation?.activeDelegationId ?? null,
      );
      return;
    }
    this.appends.append("thinking", update.text, null);
  }

  private rememberSpoken(text: string) {
    const normalized = normalizeSpoken(text);
    if (!normalized) return;
    this.spokenMemory.push(normalized);
    if (this.spokenMemory.length > SPOKEN_MEMORY_SIZE) {
      this.spokenMemory.splice(0, this.spokenMemory.length - SPOKEN_MEMORY_SIZE);
    }
  }

  private wasAlreadyHeard(text: string): boolean {
    const normalized = normalizeSpoken(text);
    if (!normalized) return false;
    return this.spokenMemory.some(
      (remembered) =>
        remembered.length > 24 &&
        (normalized.includes(remembered) || remembered.includes(normalized)),
    );
  }

  private buildLeaseRequest(event: VoiceLeaseEvent): VoiceLeaseRequest | null {
    const authority = this.managedAuthority;
    return authority ? { leaseId: authority.leaseId, event } : null;
  }

  private async postLeaseRequest(
    request: VoiceLeaseRequest,
  ): Promise<VoiceLease> {
    return await backendClient.call("voice.lease", request, {
      timeoutMs: STELLA_VOICE_LEASE_REQUEST_TIMEOUT_MS,
    });
  }

  private updateLocalAuthorityExpiry(leaseExpiresAt: number) {
    const remainingMs = Math.min(
      STELLA_VOICE_AUTHORITY_MAX_LOCAL_LIFETIME_MS,
      leaseExpiresAt - serverNow(),
    );
    this.authorityLocalExpiresAt =
      steadyNow() + Math.max(0, remainingMs - STELLA_VOICE_AUTHORITY_EXPIRY_SKEW_MS);
  }

  private claimTerminalLeaseRequest(
    event: Exclude<VoiceLeaseEvent, "heartbeat" | "connected">,
  ): VoiceLeaseRequest | null {
    if (this.leaseTerminalReported) return null;
    const request = this.buildLeaseRequest(event);
    if (!request) return null;
    this.leaseTerminalReported = true;
    return request;
  }

  private async reportClosedLeaseRequest(request: VoiceLeaseRequest) {
    try {
      await this.postLeaseRequest(request);
    } catch (err) {
      console.debug(
        "[realtime-voice] Failed to report voice lease event:",
        (err as Error).message,
      );
    }
  }

  private disconnectTransportImmediately(): Promise<void> {
    const transport = this.transport;
    this.transport = null;
    if (!transport) return Promise.resolve();
    try {
      return Promise.resolve(transport.disconnect()).catch((err) => {
        console.debug(
          "[realtime-voice] Transport disconnect failed:",
          (err as Error).message,
        );
      });
    } catch (err) {
      console.debug(
        "[realtime-voice] Transport disconnect failed:",
        (err as Error).message,
      );
      return Promise.resolve();
    }
  }

  private async finishVoiceClosure(
    request: VoiceLeaseRequest | null,
    transportClose: Promise<void>,
  ) {
    await transportClose;
    if (request) await this.reportClosedLeaseRequest(request);
  }

  private startLeaseReporting(authority: VoiceSessionAuthority) {
    this.stopLeaseReporting();
    this.leaseTerminalReported = false;
    this.leaseHeartbeatInFlight = false;
    this.connectionConfirmTriesLeft = 0;
    this.authorityTerminationPromise = null;
    this.authorityTerminationError = null;
    this.updateLocalAuthorityExpiry(authority.leaseExpiresAt);
    const generation = this.leaseReportingGeneration;
    if (!this.scheduleLeaseExpiry(generation)) return;

    void this.pollLeaseAuthority(generation);
    this.leaseHeartbeatTimer = setInterval(() => {
      void this.pollLeaseAuthority(generation);
      void this.confirmConnection(generation);
    }, STELLA_VOICE_LEASE_HEARTBEAT_MS);
  }

  /**
   * Reports the call connected, with the attempt that created it; the call
   * bills from this report. Retried each heartbeat until acknowledged.
   */
  private async confirmConnection(generation: number) {
    const authority = this.managedAuthority;
    if (
      generation !== this.leaseReportingGeneration ||
      this.leaseTerminalReported ||
      this.connectionConfirmInFlight ||
      this.connectionConfirmTriesLeft <= 0 ||
      !authority?.callAttempt
    ) {
      return;
    }
    this.connectionConfirmTriesLeft -= 1;
    this.connectionConfirmInFlight = true;
    try {
      const response = await this.postLeaseRequest({
        leaseId: authority.leaseId,
        event: "connected",
        attempt: authority.callAttempt,
      });
      if (generation !== this.leaseReportingGeneration) return;
      this.connectionConfirmTriesLeft = 0;
      if (response.directive === "closed" && !this.leaseTerminalReported) {
        this.leaseTerminalReported = true;
        void this.terminateForAuthority(
          null,
          response.reason?.trim() || "Realtime voice session was closed",
        );
      }
    } catch (err) {
      console.debug(
        "[realtime-voice] Failed to report the voice connection:",
        (err as Error).message,
      );
    } finally {
      this.connectionConfirmInFlight = false;
    }
  }

  private stopLeaseReporting() {
    this.leaseReportingGeneration += 1;
    if (this.leaseHeartbeatTimer) {
      clearInterval(this.leaseHeartbeatTimer);
      this.leaseHeartbeatTimer = null;
    }
    if (this.leaseExpiryTimer) {
      clearTimeout(this.leaseExpiryTimer);
      this.leaseExpiryTimer = null;
    }
  }

  private scheduleLeaseExpiry(generation: number): boolean {
    if (this.leaseExpiryTimer) {
      clearTimeout(this.leaseExpiryTimer);
      this.leaseExpiryTimer = null;
    }
    if (
      generation !== this.leaseReportingGeneration ||
      this.leaseTerminalReported ||
      !this.managedAuthority
    ) {
      return false;
    }

    const expiresAt = this.authorityLocalExpiresAt;
    if (typeof expiresAt !== "number") {
      void this.terminateForAuthority(null, "Realtime voice lease was invalid");
      return false;
    }
    const delayMs = expiresAt - steadyNow();
    if (delayMs <= 0) {
      void this.terminateForAuthority("expired", "Realtime voice lease expired");
      return false;
    }

    this.leaseExpiryTimer = setTimeout(() => {
      if (
        generation !== this.leaseReportingGeneration ||
        this.leaseTerminalReported
      ) {
        return;
      }
      void this.terminateForAuthority(
        "expired",
        "Realtime voice lease expired",
      );
    }, delayMs);
    return true;
  }

  private async pollLeaseAuthority(generation: number) {
    if (
      generation !== this.leaseReportingGeneration ||
      this.leaseTerminalReported ||
      this.leaseHeartbeatInFlight
    ) {
      return;
    }
    const request = this.buildLeaseRequest("heartbeat");
    if (!request) {
      void this.terminateForAuthority(null, "Realtime voice lease was invalid");
      return;
    }

    this.leaseHeartbeatInFlight = true;
    try {
      const response = await this.postLeaseRequest(request);
      if (
        generation !== this.leaseReportingGeneration ||
        this.leaseTerminalReported
      ) {
        return;
      }

      if (response.directive === "closed" || response.leaseExpiresAt === null) {
        this.leaseTerminalReported = true;
        const reason = response.reason?.trim();
        void this.terminateForAuthority(
          null,
          reason === "allowance_reached"
            ? "This voice session used the rest of your Stella allowance."
            : reason || "Realtime voice session was closed",
        );
        return;
      }

      const previousExpiry = this.authorityLocalExpiresAt;
      if (typeof previousExpiry !== "number" || steadyNow() >= previousExpiry) {
        void this.terminateForAuthority(
          "expired",
          "Realtime voice lease expired",
        );
        return;
      }
      if (this.managedAuthority) {
        this.managedAuthority = {
          ...this.managedAuthority,
          leaseExpiresAt: response.leaseExpiresAt,
        };
      }
      this.updateLocalAuthorityExpiry(response.leaseExpiresAt);
      this.scheduleLeaseExpiry(generation);
    } catch (err) {
      console.debug(
        "[realtime-voice] Failed to renew voice lease:",
        (err as Error).message,
      );
    } finally {
      this.leaseHeartbeatInFlight = false;
    }
  }

  private terminateForAuthority(
    terminalEvent: "expired" | null,
    error: string,
  ): Promise<void> {
    if (this.authorityTerminationPromise) {
      return this.authorityTerminationPromise;
    }

    const terminalRequest = terminalEvent
      ? this.claimTerminalLeaseRequest(terminalEvent)
      : null;
    this.authorityTerminationError = error;
    this.leaseTerminalReported = true;
    this.destroyed = true;
    this.stopLeaseReporting();
    const runtime = getVoiceRuntimeState();
    if (runtime.activeSession === this) runtime.activeSession = null;
    if (this._state !== "disconnecting") this.setState("disconnecting");

    this.authorityTerminationPromise = (async () => {
      const transportClose = this.disconnectTransportImmediately();
      const finishClosure = this.finishVoiceClosure(
        terminalRequest,
        transportClose,
      );

      this.stopEchoGuardMonitor();
      this.assistantOutputActive = false;
      this.recentOutputActiveUntil = 0;
      this.softInputMuted = false;
      this.inputActive = false;
      this.stopDelegation();
      this.stopConversationUpdates();
      this.transcript.reset();

      this.managedAuthority = null;
      this.sessionProvider = "stella";
      this.authorityLocalExpiresAt = null;
      this.inputEnergyBuffer = null;
      this.outputEnergyBuffer = null;
      if (this._state === "disconnecting") this.setState("error", error);

      await finishClosure;
    })();
    return this.authorityTerminationPromise;
  }

  private handleServerEvent(event: Record<string, unknown>) {
    const type = typeof event.type === "string" ? event.type : "";

    if (this.appends.handleEvent(event)) return;
    if (this.delegation?.handleDelegationEvent(event)) return;
    if (this.delegation?.handleFunctionCallEvent(event)) return;

    switch (type) {
      case "session.started":
      case "session.closed":
      case "session.updated":
        break;

      case "session.input_transcript.delta":
        this.markUserSpeaking();
        this.transcript.push({
          role: "user",
          delta: stringField(event, "delta"),
          startMs: numberField(event, "start_ms"),
          endMs: numberField(event, "end_ms"),
        });
        break;

      case "session.output_transcript.delta":
        this.markAssistantSpeaking();
        this.transcript.push({
          role: "assistant",
          delta: stringField(event, "delta"),
          startMs: numberField(event, "start_ms"),
          endMs: numberField(event, "end_ms"),
        });
        break;

      case "response.audio_transcript.delta":
      case "response.output_audio_transcript.delta":
        this.markAssistantSpeaking();
        this.transcript.push({
          role: "assistant",
          delta: stringField(event, "delta"),
        });
        break;

      case "conversation.item.input_audio_transcription.delta":
        this.markUserSpeaking();
        this.transcript.push({
          role: "user",
          delta: stringField(event, "delta"),
        });
        break;

      case "response.audio_transcript.done":
      case "response.output_audio_transcript.done":
      case "conversation.item.input_audio_transcription.completed":
        this.transcript.flush();
        break;

      case "session.output_audio.started":
      case "output_audio.started":
        this.markAssistantSpeaking();
        break;

      case "session.output_audio.done":
      case "output_audio.done":
        this.markAssistantIdle();
        break;

      case "input_audio_buffer.speech_started":
        // Barge-in: stop audio already queued locally for the interrupted
        // response (xAI's WebSocket player; WebRTC transports have no local
        // queue and treat this as a no-op).
        if (this.transport?.interruptPlayback()) this.markAssistantIdle();
        this.markUserSpeaking();
        break;

      case "input_audio_buffer.speech_stopped":
        this.transcript.flush();
        this.emit({ type: "user-speaking-end" });
        break;

      case "session.error":
      case "error": {
        const error = isEventRecord(event.error) ? event.error : null;
        const message =
          typeof error?.message === "string" && error.message.trim()
            ? error.message.trim()
            : "Unknown realtime voice provider error";
        console.error("[realtime-voice] Provider error:", message);
        break;
      }

      default:
        break;
    }
  }

  private markUserSpeaking() {
    if (!this.userSpeakingEmitted) {
      this.userSpeakingEmitted = true;
      this.emit({ type: "user-speaking-start" });
    }
  }

  private markAssistantSpeaking() {
    this.recentOutputActiveUntil = steadyNow() + ECHO_GUARD_RELEASE_MS;
    if (!this.assistantOutputActive) {
      this.assistantOutputActive = true;
      this.emit({ type: "speaking-start" });
    }
    this.startEchoGuardMonitor();
    this.syncEchoGuard();
  }

  private markAssistantIdle() {
    this.recentOutputActiveUntil = steadyNow() + ECHO_GUARD_RELEASE_MS;
    if (this.assistantOutputActive) {
      this.assistantOutputActive = false;
      this.emit({ type: "speaking-end" });
    }
    this.startEchoGuardMonitor();
    this.syncEchoGuard();
  }

  private handleCompletedTurn(turn: CompletedTranscriptTurn) {
    this.emit({
      type:
        turn.role === "user" ? "user-transcript" : "assistant-transcript",
      text: turn.text,
      isFinal: true,
    });

    if (turn.role === "assistant") {
      this.rememberSpoken(turn.text);
      this.markAssistantIdle();
      return;
    }

    if (this.userSpeakingEmitted) {
      this.userSpeakingEmitted = false;
      this.emit({ type: "user-speaking-end" });
    }

    // "Goodbye" ends voice; it is never a toggle, which would switch voice
    // back on after a manual stop or an earlier goodbye. Only the session the
    // user is speaking to, while their input is live, may end it.
    if (matchesGoodbye(turn.text) && this.goodbyeCanEndVoice()) {
      queueMicrotask(() => {
        if (!this.goodbyeCanEndVoice()) return;
        void window.desktop?.ui
          ?.setState({ isVoiceRtcActive: false })
          .catch((err: unknown) => {
            console.debug(
              "[realtime-voice] goodbye end failed:",
              (err as Error).message,
            );
          });
      });
    }
  }

  private async tearDown() {
    this.stopLeaseReporting();
    const terminalRequest = this.claimTerminalLeaseRequest("ended");
    const transportClose = this.disconnectTransportImmediately();
    const finishClosure = this.finishVoiceClosure(
      terminalRequest,
      transportClose,
    );
    this.stopEchoGuardMonitor();
    this.assistantOutputActive = false;
    this.recentOutputActiveUntil = 0;
    this.softInputMuted = false;
    this.userSpeakingEmitted = false;

    this.stopDelegation();
    this.stopConversationUpdates();
    this.transcript.reset();

    await finishClosure;
    this.managedAuthority = null;
    this.sessionProvider = "stella";
    this.inputEnergyBuffer = null;
    this.outputEnergyBuffer = null;
  }

  private cleanupAfterConnectionLoss() {
    this.stopLeaseReporting();
    this.stopEchoGuardMonitor();
    this.assistantOutputActive = false;
    this.recentOutputActiveUntil = 0;
    this.softInputMuted = false;
    this.userSpeakingEmitted = false;
    this.stopDelegation();
    this.stopConversationUpdates();
    this.transcript.reset();
  }
}

const stringField = (event: Record<string, unknown>, key: string): string => {
  const value = event[key];
  return typeof value === "string" ? value : "";
};

const numberField = (
  event: Record<string, unknown>,
  key: string,
): number | undefined => {
  const value = event[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
};
