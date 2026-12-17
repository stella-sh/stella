import { translateNow } from "@/shared/i18n";
import type { CallArgs } from "@stella/contracts/backend/api";
import { backendClient } from "@/platform/backend/backend-client";
import { GptLiveWebRTCTransport } from "../transports/gpt-live-webrtc-transport";
import { MuseRelayTransport } from "../transports/muse-relay-transport";
import { stellaProxiedSdpFetcher } from "../transports/sdp-fetchers";
import type {
  ProviderModule,
  ProviderTokenContext,
  VoiceSessionToken,
} from "./types";

const readVoices = async (): Promise<{ muse?: string; gptlive?: string }> => {
  try {
    const prefs =
      await window.desktop?.system?.getLocalModelPreferences?.();
    return prefs?.realtimeVoice?.voices ?? {};
  } catch {
    return {};
  }
};

export const buildStellaVoiceSessionRequest = (
  ctx: Pick<ProviderTokenContext, "instructions" | "history">,
  voices: { muse?: string; gptlive?: string } = {},
): CallArgs<"voice.session"> => ({
  instructions: ctx.instructions,
  ...(ctx.history?.length ? { history: ctx.history } : {}),
  ...(voices.gptlive ? { voice: voices.gptlive } : {}),
  relay: voices.muse ? { voice: voices.muse } : {},
});

export const stellaProvider: ProviderModule = {
  billsConnectedTime: true,
  async fetchToken(ctx): Promise<VoiceSessionToken> {
    const session = await backendClient.call(
      "voice.session",
      buildStellaVoiceSessionRequest(ctx, await readVoices()),
    );
    const relayOrigin = session.relayOrigin;
    return {
      provider: "stella",
      transport: relayOrigin ? "muse-relay" : "gptlive-webrtc",
      clientSecret: "",
      model: session.model,
      voice: session.voice,
      leaseId: session.leaseId,
      leaseExpiresAt: session.leaseExpiresAt,
      ...(relayOrigin ? { relayOrigin } : { callAttempt: crypto.randomUUID() }),
    };
  },

  createTransport(token) {
    if (!token.leaseId) {
      throw new Error(translateNow("features.voice.errors.missingLease"));
    }
    if (token.relayOrigin) {
      return new MuseRelayTransport({ model: token.model, leaseId: token.leaseId, relayOrigin: token.relayOrigin });
    }
    return new GptLiveWebRTCTransport({
      model: token.model,
      sdpFetch: stellaProxiedSdpFetcher(token.leaseId, token.callAttempt),
    });
  },
};
