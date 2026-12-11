import type { VoiceHistoryMessage } from "@stella/contracts/backend/voice";
import type { RealtimeVoiceProvider } from "@stella/contracts/local-preferences";
import type { RealtimeTransport } from "../transports/types";

export type RealtimeProviderKey = RealtimeVoiceProvider;

export type RealtimeTransportKind =
  | "gptlive-webrtc"
  | "openai-webrtc"
  | "xai-websocket";

export type VoiceSessionAuthority = {
  leaseId: string;
  leaseExpiresAt: number;
  /** The call attempt this app reports connected; the call bills from that report. */
  callAttempt?: string;
};

export const requireVoiceSessionAuthority = (value: {
  leaseId?: unknown;
  leaseExpiresAt?: unknown;
  callAttempt?: unknown;
}): VoiceSessionAuthority => {
  const leaseId = typeof value.leaseId === "string" ? value.leaseId.trim() : "";
  const leaseExpiresAt = value.leaseExpiresAt;
  if (
    !leaseId ||
    typeof leaseExpiresAt !== "number" ||
    !Number.isFinite(leaseExpiresAt) ||
    leaseExpiresAt <= 0
  ) {
    throw new Error(
      "Stella voice session response did not include a valid lease.",
    );
  }
  const callAttempt =
    typeof value.callAttempt === "string" && value.callAttempt
      ? value.callAttempt
      : undefined;
  return { leaseId, leaseExpiresAt, ...(callAttempt ? { callAttempt } : {}) };
};

export interface VoiceSessionToken {
  provider: RealtimeProviderKey;
  transport: RealtimeTransportKind;
  clientSecret: string;
  model: string;
  voice: string;
  expiresAt?: number;
  sessionId?: string;
  leaseId?: string;
  leaseExpiresAt?: number;
  callAttempt?: string;
}

export interface ProviderTokenContext {
  conversationId?: string;
  instructions: string;
  history?: VoiceHistoryMessage[];
}

export interface ProviderModule {
  billsConnectedTime: boolean;
  fetchToken(ctx: ProviderTokenContext): Promise<VoiceSessionToken>;
  createTransport(
    token: VoiceSessionToken,
    ctx: ProviderTokenContext,
  ): RealtimeTransport;
}
