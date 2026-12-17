export const VOICE_LIVE_SDP_PATH = "/api/voice/live/sdp";
/** WebSocket relay for models with no WebRTC of their own (Muse Realtime Voice). */
export const VOICE_RELAY_SOCKET_PATH = "/voice/live/socket";
export const VOICE_RELAY_LEASE_PARAM = "lease";
export const VOICE_TTS_PATH = "/api/voice/tts";
export const VOICE_TTS_STREAM_PATH = "/api/voice/tts/stream";
export const VOICE_TTS_STREAM_CANCEL_PATH = "/api/voice/tts/stream/cancel";
export const VOICE_TTS_HLS_PREFIX = "/api/voice/tts/stream/hls/";
export const VOICE_LEASE_HEADER = "x-stella-voice-lease";
export const VOICE_CALL_ATTEMPT_PARAM = "attempt";

export const GPT_LIVE_MODEL = "gpt-live-1";
export const MUSE_REALTIME_MODEL = "muse-realtime-voice-1.0";
/** Muse takes and gives 16-bit mono PCM at this rate. */
export const MUSE_REALTIME_SAMPLE_RATE = 24_000;
/** Muse refuses a text item (a note or a delegation result) over 1,024 tokens. */
export const MUSE_ITEM_MAX_TOKENS = 1_000;

/** GPT-Live accepts `instructions` up to 16,384 tokens. */
export const VOICE_INSTRUCTIONS_MAX_CHARS = 24_000;
export const VOICE_HISTORY_MAX_MESSAGES = 128;
/** GPT-Live caps startup history at 8,192 combined tokens. */
export const VOICE_HISTORY_MAX_CHARS = 24_000;
/**
 * `session.instructions.append`, `session.thinking.append` and
 * `session.commentary.append` each take at most 500 tokens of content.
 */
export const VOICE_APPEND_MAX_CHARS = 1_500;

/**
 * An upper estimate of a text's tokens: about 3.5 characters each in Latin
 * scripts, up to one per character elsewhere. Muse refuses a call whose
 * history runs over its limit, so this errs high.
 */
export const estimateVoiceTokens = (text: string): number => {
  let wide = 0;
  for (let index = 0; index < text.length; index += 1) if (text.charCodeAt(index) > 0x24f) wide += 1;
  return Math.ceil((text.length - wide) / 3.5 + wide);
};

export type VoiceHistoryRole = "developer" | "user" | "assistant";

export type VoiceHistoryMessage = {
  role: VoiceHistoryRole;
  text: string;
};

export type VoiceSession = {
  leaseId: string;
  model: string;
  voice: string;
  leaseExpiresAt: number;
  /** Set when the call runs over Stella's WebSocket relay instead of WebRTC. */
  relayOrigin?: string;
};

/** How a relayed call ended. `meta_*` is the provider's doing. */
export const MUSE_RELAY_ENDINGS = [
  "ended",
  "client_lost",
  "lease_closed",
  "session_expired",
  "meta_unreachable",
  "meta_refused",
  "meta_timeout",
  "meta_closed",
] as const;
export type MuseRelayEnding = (typeof MUSE_RELAY_ENDINGS)[number];

export type VoiceLeaseEvent = "heartbeat" | "connected" | "ended" | "expired" | "lost";

export type VoiceLease = {
  directive: "continue" | "closed";
  leaseExpiresAt: number | null;
  reason: string | null;
};

export const voiceTtsPlaylistPath = (ticket: string): string =>
  `${VOICE_TTS_HLS_PREFIX}${encodeURIComponent(ticket)}/index.m3u8`;

export type VoiceCalls = {
  "voice.session": {
    args: {
      instructions: string;
      history?: VoiceHistoryMessage[];
      voice?: string;
      model?: string;
      /** The app can run a relayed call; `voice` is its Muse voice. */
      relay?: { voice?: string };
    };
    result: VoiceSession;
  };
  "voice.lease": {
    args: { leaseId: string; event: VoiceLeaseEvent; attempt?: string };
    result: VoiceLease;
  };
  "tts.prepare": {
    args: { text: string; voice?: string };
    result: { ticket: string; playlistPath: string; expiresAt: number };
  };
  "dictation.realtimeConfig": {
    args: Record<string, never>;
    result: { relayOrigin: string; modelId: string };
  };
};
