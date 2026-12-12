import type { SocialConversationKind, SocialPerson } from "./social.js";

/**
 * Calls in Messages: voice with screen share and webcam in any conversation, carried by
 * Cloudflare Realtime (one SFU session per joined device). The conversation's hub holds the
 * call state and proxies the SFU's session API, so a client never holds the Realtime app secret
 * and can only publish its own tracks and subscribe to tracks of people in the same call.
 */
export const SOCIAL_CALL_LIMITS = {
  /** People in one call at once. Audio for all of them is pulled by every device. */
  participantsMax: 25,
  /** Video tiles drawn at once on the stage (cameras and shares); the rest are listed. */
  videoTilesMax: 9,
  /** How long a direct or group call rings the others. */
  ringMs: 45_000,
  /** A joined device repeats `social.callUpdate` this often. */
  heartbeatMs: 15_000,
  /** A device not heard from for this long is out of the call. */
  staleMs: 45_000,
  /** TURN credentials minted on join last this long. */
  iceTtlSeconds: 6 * 60 * 60,
} as const;

export type SocialCallMedia = "mic" | "camera" | "screen" | "screenAudio";

/** One person in a call, from one device. */
export type SocialCallParticipant = {
  personId: string;
  /** Opaque id of the device the person is in the call from (a person is in a call from one device at a time). */
  deviceId: string;
  joinedAt: number;
  muted: boolean;
  deafened: boolean;
  /** The SFU session publishing this person's tracks; null until the device has connected. */
  sessionId: string | null;
  /**
   * The second SFU session a native screen publisher (Stella's own capture helper) sends the
   * `screen`/`screenAudio` tracks on; null when they come on `sessionId` (the page's own share).
   */
  screenSessionId: string | null;
  /** The SFU track names this device publishes, by kind. Present only while that media is on. */
  tracks: Partial<Record<SocialCallMedia, string>>;
  /** This person is saving their own screen share to a file (only what they send; shown on their share). */
  recording?: boolean;
};

export type SocialCall = {
  conversationId: string;
  callId: string;
  kind: SocialConversationKind;
  startedAt: number;
  startedBy: string;
  participants: SocialCallParticipant[];
  /** People a direct or group call is still ringing. Empty in channels. */
  ringing: string[];
  people: Record<string, SocialPerson>;
};

export type SocialIncomingCall = {
  conversationId: string;
  callId: string;
  kind: "dm" | "group";
  title: string;
  from: SocialPerson;
  participants: number;
  at: number;
  until: number;
};

export type SocialCallsState = {
  /** The call this account is in, and from which device. */
  mine: { conversationId: string; callId: string; deviceId: string; joinedAt: number } | null;
  incoming: SocialIncomingCall[];
};

export type SocialIceServer = { urls: string[]; username?: string; credential?: string };

/** A Realtime session description, as the SFU takes and returns it. */
export type SocialCallSdp = { type: "offer" | "answer"; sdp: string };

export type SocialCallSignal =
  /** Publish this device's local tracks (`mid` from the offer, `trackName` from `socialCallTrackName`). */
  | { op: "publish"; offer: SocialCallSdp; tracks: Array<{ mid: string; trackName: string }> }
  /** Pull tracks other people in the call publish. */
  | { op: "subscribe"; tracks: Array<{ sessionId: string; trackName: string; simulcast?: { preferredRid: string } }> }
  /** Answer an offer the SFU made (after a subscribe that needs renegotiation). */
  | { op: "renegotiate"; answer: SocialCallSdp }
  /** Stop local or pulled tracks by transceiver mid. */
  | { op: "close"; mids: string[]; offer?: SocialCallSdp }
  /** Change which simulcast layer a pulled track receives. */
  | { op: "update"; tracks: Array<{ mid: string; sessionId: string; trackName: string; simulcast: { preferredRid: string } }> };

export type SocialCallSignalResult = {
  /** The SFU's answer (publish) or offer that needs an answer (subscribe). */
  sdp?: SocialCallSdp;
  requiresImmediateRenegotiation?: boolean;
  /**
   * Per track. A subscribe track the hub refuses (its owner left, or it isn't theirs) comes back with
   * `error` and no `mid`, while the rest of the batch goes ahead: back off on that track only.
   */
  tracks?: Array<{ mid?: string; trackName?: string; sessionId?: string; error?: string }>;
};

export const socialCallTrackName = (personId: string, deviceId: string, media: SocialCallMedia): string =>
  `${personId}.${deviceId}.${media}`;

type Ok = { ok: true };

export type SocialCallCalls = {
  /**
   * Start or join the conversation's call from this device. `ring` (direct and group
   * conversations) rings eligible subscribers when this starts the call.
   * FORBIDDEN reasons: calls_subscription_required (viewer), calls_peer_unavailable (DM). Joining from a second device moves
   * the person's place to it.
   */
  "social.callJoin": {
    /**
     * `expectedCallId` pins a Join action (including Answer) to the call the person saw. If it
     * ended or was replaced the result is NOT_FOUND. Omit only for Start, including starting a
     * quiet channel call. A non-ringing DM join always requires a live call.
     * `resume` is a re-join after a dropped connection: it never starts a call (NOT_FOUND when the
     * call ended) and never takes the call from another device (CONFLICT).
     */
    args: { conversationId: string; deviceId: string; muted?: boolean; ring?: boolean; expectedCallId?: string; resume?: boolean };
    result: { call: SocialCall; sessionId: string; iceServers: SocialIceServer[] };
  };
  "social.callSignal": {
    /**
     * `leg` "screen" talks to the native screen publisher's session (see `social.callScreen`).
     * `sessionId` is the session this signal belongs to: a signal from a connection that a re-join
     * replaced is refused (CONFLICT) instead of landing on the new one.
     */
    args: { conversationId: string; callId: string; deviceId: string; signal: SocialCallSignal; leg?: "main" | "screen"; sessionId?: string };
    result: SocialCallSignalResult;
  };
  /** Mute/deafen/published tracks changed; also the heartbeat (empty change). */
  "social.callUpdate": {
    args: {
      conversationId: string;
      callId: string;
      deviceId: string;
      muted?: boolean;
      deafened?: boolean;
      tracks?: Partial<Record<SocialCallMedia, string | null>>;
      /** Saving this device's own screen share to a file; ends by itself when the share stops. */
      recording?: boolean;
    };
    result: { inCall: boolean };
  };
  /** Open (or close) this device's second SFU session, for a native screen publisher. */
  "social.callScreen": {
    args: { conversationId: string; callId: string; deviceId: string; open: boolean };
    result: { sessionId: string | null; iceServers: SocialIceServer[] };
  };
  "social.callLeave": { args: { conversationId: string; callId: string; deviceId: string }; result: Ok };
  "social.callDecline": { args: { conversationId: string; callId: string }; result: Ok };
};

export type SocialCallViews = {
  /** The call going on in one conversation, live; null when there is none. */
  "social.call": { args: { conversationId: string }; result: SocialCall | null };
  /** The call this account is in and the calls ringing it, live. */
  "social.calls": { args: Record<string, never>; result: SocialCallsState };
};
