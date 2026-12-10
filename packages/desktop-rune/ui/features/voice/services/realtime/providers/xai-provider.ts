import { translateNow } from "@/shared/i18n";
import { ASK_STELLA_SESSION_TOOLS } from "../ask-stella-tool";
import { XaiWebSocketTransport } from "../transports/xai-websocket-transport";
import { VoiceSessionError } from "../voice-session-error";
import type { ProviderModule, VoiceSessionToken } from "./types";

export const xaiProvider: ProviderModule = {
  billsConnectedTime: true,
  async fetchToken(ctx): Promise<VoiceSessionToken> {
    const voiceApi = window.desktop?.voice;
    if (!voiceApi?.createXaiSession) {
      throw new Error(translateNow("features.voice.errors.xaiUnsupported"));
    }
    const result = await voiceApi.createXaiSession({
      instructions: ctx.instructions,
    });
    if ("failure" in result) throw new VoiceSessionError(result.failure);
    return {
      provider: "xai",
      transport: "xai-websocket",
      clientSecret: result.clientSecret,
      model: result.model,
      voice: result.voice,
      expiresAt: result.expiresAt,
    };
  },

  createTransport(token, ctx) {
    return new XaiWebSocketTransport({
      clientSecret: token.clientSecret,
      model: token.model,
      voice: token.voice,
      instructions: ctx.instructions,
      tools: ASK_STELLA_SESSION_TOOLS,
    });
  },
};
