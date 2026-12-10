// The call page: a Stella-owned page (its own WebView in the main window on Windows and macOS,
// headless Chromium on Linux where WebKitGTK has no WebRTC) that holds the call's media: one
// RTCPeerConnection to Cloudflare Realtime, the microphone, camera and screen, the people's
// audio, and the stage's video tiles. The host (host/calls/call-page.ts) owns everything else:
// signalling goes through the host to the backend (`social.callSignal`), which proxies the SFU.

import type { SocialCallMedia, SocialCallSdp, SocialCallSignal, SocialCallSignalResult, SocialIceServer } from "@stella/contracts/backend/social-calls";

/** A person on the stage, as the page draws them. */
export type CallPagePerson = {
  /** `personId` (one device per person in a call). */
  key: string;
  name: string;
  avatarUrl: string | null;
  me: boolean;
  muted: boolean;
  deafened: boolean;
  /** Their SFU session and published track names; absent tracks are off. */
  sessionId: string | null;
  /** The session carrying their `screen`/`screenAudio` when a native publisher shares (null: on `sessionId`). */
  screenSessionId: string | null;
  tracks: Partial<Record<SocialCallMedia, string>>;
};

export type CallPageLayout = {
  /** The stage is on screen (otherwise the page only plays audio and draws nothing). */
  visible: boolean;
  /** A tile pinned large (`<key>:camera` or `<key>:screen`), or null for the grid. */
  focus: string | null;
  dark: boolean;
};

export type CallPagePrefs = {
  muted: boolean;
  deafened: boolean;
  /** Device ids from `devices`; null = the system default. */
  input: string | null;
  output: string | null;
  camera: string | null;
  /** Echo cancellation, noise suppression and auto gain (on by default). */
  voiceProcessing: boolean;
  /** 0..2, applied to everyone else's audio. */
  outputVolume: number;
  /** Per-person volume (0..2) by key. */
  volumes: Record<string, number>;
};

export type CallPageDevices = {
  inputs: Array<{ id: string; label: string }>;
  outputs: Array<{ id: string; label: string }>;
  cameras: Array<{ id: string; label: string }>;
};

/** Connection quality over the last few seconds, from the peer connection's stats. */
export type CallPageStats = {
  at: number;
  /** Round trip to the SFU on the selected candidate pair. */
  rttMs: number | null;
  /** The worst jitter of the audio received. */
  jitterMs: number | null;
  lossPct: number | null;
  sendKbps: number;
  recvKbps: number;
  /** Received audio the decoder had to make up (loss concealment). */
  audioConcealedPct: number | null;
  /** Each video tile received, by tile key (`<key>:camera` or `<key>:screen`). */
  video: Array<{ key: string; w: number; h: number; fps: number; decodeMsPerFrame: number | null }>;
  /** The largest video this device sends, and what limits it (`none`, `cpu`, `bandwidth`, `other`). */
  encoder: { w: number; h: number; fps: number; limitedBy: string } | null;
};

export type CallPageConnection = "connecting" | "connected" | "reconnecting" | "failed" | "closed";

export type ToCallPage =
  /** Connect: the device's SFU session (made by `social.callJoin`) and TURN servers. */
  | { t: "connect"; sessionId: string; iceServers: SocialIceServer[]; me: string; deviceId: string }
  /** Everyone in the call now (the page pulls tracks it doesn't have and drops the ones gone). */
  | { t: "people"; people: CallPagePerson[] }
  | { t: "prefs"; prefs: CallPagePrefs }
  | { t: "layout"; layout: CallPageLayout }
  | { t: "camera"; on: boolean }
  /** Start a share: the page calls getDisplayMedia (the platform's own picker for a screen or a window, with its audio where offered). */
  | { t: "screen"; on: boolean }
  | { t: "signalRet"; id: number; ok: boolean; value?: SocialCallSignalResult; error?: string }
  /** Leave: stop every track and close the connection. */
  | { t: "close" };

export type FromCallPage =
  | { t: "hello"; caps: { rtc: boolean; displayMedia: boolean; setSinkId: boolean; userAgent: string } }
  /** A signalling request to forward to `social.callSignal`; answer with `signalRet`. */
  | { t: "signal"; id: number; signal: SocialCallSignal; sessionId: string }
  /** What this device publishes now (forward to `social.callUpdate`). */
  | { t: "published"; tracks: Partial<Record<SocialCallMedia, string | null>> }
  /** Whether the page has a microphone to send: "missing" (none found), "denied" (not allowed), "failed" (anything else). */
  | { t: "mic"; ok: boolean; reason?: "missing" | "denied" | "failed" }
  /** `failed` comes only from the host: the page itself is gone (its Chromium exited or crashed, its WebView was lost). */
  | { t: "connection"; state: CallPageConnection; detail?: string }
  /** A camera or screen permission prompt or picker may be showing (WebView2 draws it inside the page's own box): keep the page large while `on`. */
  | { t: "prompt"; media: "camera" | "screen"; on: boolean }
  | { t: "devices"; devices: CallPageDevices }
  /** About 10 times a second: my input level (0..1) and who is speaking now (keys). */
  | { t: "levels"; me: number; speaking: string[] }
  /** The camera or share stopped on its own (device unplugged, the share's own Stop button, a refusal). */
  | { t: "ended"; media: "camera" | "screen"; reason: string; starting?: boolean }
  /** A tile was clicked (focus it) or double-clicked. */
  | { t: "tile"; key: string; action: "focus" | "unfocus" }
  /** Every 5 seconds while connected. */
  | ({ t: "stats" } & CallPageStats)
  | { t: "log"; level: "debug" | "warn" | "error"; text: string };

export type { SocialCallSdp };
