// The call this device is in: joining and leaving through the backend, the call page's media,
// mute/deafen/camera/screen, devices, levels, reconnects and the heartbeat. One controller per
// app; the UI reads it with `useCall()` and acts through `calls`.

import { useSyncExternalStore } from "react";
import { SOCIAL_CALL_LIMITS, socialCallTrackName, type SocialCall, type SocialIncomingCall } from "@stella/contracts/backend/social-calls";
import { BackendRequestError } from "@stella/contracts/backend/client";
import { backendClient } from "@/platform/backend/backend-client";
import type { CallPage } from "../../../host/calls/call-page";
import type { CallPageConnection, CallPageDevices, CallPagePerson, CallPagePrefs, FromCallPage } from "../../../host/calls/protocol";
import { planUsageDialog } from "@/global/billing/plan-usage-dialog-store";
import { translateNow } from "@/shared/i18n/active-translator";
import { showToast } from "../../kit";
import { nameInText } from "../messages/person-name";
import type { ScreenPublisher, ScreenShareEvent, ScreenShareSupport, ScreenSources } from "../../../host/calls/screen-publisher";

function callPlanNote() {
  showToast({ title: translateNow("calls.planRequired"), action: { label: translateNow("messages.seePlans"), onClick: () => planUsageDialog.openPlans() } });
}

export type CallPhase = "idle" | "joining" | "connected" | "reconnecting";

export type CallState = {
  phase: CallPhase;
  conversationId: string | null;
  callId: string | null;
  /** The call as the backend has it (people, who is muted or sharing, who is still being rung). */
  call: SocialCall | null;
  me: string | null;
  prefs: CallPagePrefs;
  camera: boolean;
  screen: boolean;
  devices: CallPageDevices;
  connection: CallPageConnection;
  /** The large tile on the stage (`<personId>:camera` or `<personId>:screen`), or null for the grid. */
  focus: string | null;
  /** What went wrong, as a `calls.errors.*` key or the backend's own message; shown once as a toast. */
  error: string | null;
  /** The page has no microphone to send ("missing", "denied" or "failed"); others see this person muted meanwhile. */
  micProblem: "missing" | "denied" | "failed" | null;
  joinedAt: number | null;
  /**
   * The platform's screen/window picker or a camera permission prompt may be open: WebView2 draws them inside the call
   * page's own box, so the page must be large while this is true.
   */
  picking: boolean;
  /** Stella's own screen and window picker is open (Windows' native share, ScreenPicker). */
  pickingNative: boolean;
  /** This device's native share: starting until its video reaches the SFU, then live. */
  nativeShare: { phase: "starting" | "live"; audio: boolean } | null;
  /** UDP reaches the SFU's network (the native share needs it); null until a picker asked. */
  nativeUdp: boolean | null;
};

type CallPageApi = Pick<CallPage, "kind" | "elementId" | "url" | "scheme" | "isOpen" | "epoch" | "wanted" | "subscribe" | "onMessage" | "frames" | "open" | "close" | "restart" | "send" | "request" | "receive" | "lost" | "setStage" | "click" | "onQuit">;

const noCallPage: CallPageApi = {
  kind: "webview",
  elementId: "stella-call-page",
  url: "stella-call://page/index.html",
  scheme: "stella-call",
  isOpen: false,
  epoch: 0,
  wanted: () => false,
  subscribe: () => () => false,
  onMessage: () => () => false,
  frames: () => () => {},
  open: () => {},
  close: () => {},
  restart: () => {},
  send: () => {},
  request: () => Promise.resolve({ status: 404, body: "" }),
  receive: () => {},
  lost: () => {},
  setStage: () => {},
  click: () => {},
  onQuit: () => () => {},
};

const ATTACHED = Symbol.for("stella.calls.controller");

const hostCallPage = (): CallPageApi | undefined => (typeof stella === "undefined" ? undefined : stella.host?.calls);

type ScreenShareApi = Pick<ScreenPublisher, "available" | "support" | "probe" | "sources" | "start" | "stop" | "close" | "onEvent">;
const hostScreenShare = (): ScreenShareApi | undefined => (typeof stella === "undefined" ? undefined : stella.host?.screenShare);

/** How this computer shares a screen (asked of the host once); null until known, and where there is no host. */
let shareSupport: ScreenShareSupport | null = null;
let shareSupportAsked = false;
const shareSupportListeners = new Set<() => void>();
const askShareSupport = () => {
  if (shareSupportAsked) return;
  const host = hostScreenShare();
  if (!host?.support) return;
  shareSupportAsked = true;
  void host.support().then(
    (support) => {
      shareSupport = support;
      if (support.mode === "none" && support.reason) console.info(`[calls] no screen sharing here: ${support.reason}`);
      if (support.mode === "page" && support.reason) console.info(`[calls] screen sharing through the call page's picker: ${support.reason}`);
      for (const listener of shareSupportListeners) listener();
    },
    () => {
      shareSupportAsked = false;
    },
  );
};
/** Linux: the portal remembered the last choice, so Share reshares it without asking; the button then offers another choice. */
let shareRemembered = false;
export const useShareRemembered = (): boolean =>
  useSyncExternalStore(
    (listener) => {
      shareSupportListeners.add(listener);
      return () => void shareSupportListeners.delete(listener);
    },
    () => shareRemembered,
  );
/** How this computer shares a screen; the Share button shows only where it can work. */
export const useScreenShareSupport = (): ScreenShareSupport | null =>
  useSyncExternalStore(
    (listener) => {
      shareSupportListeners.add(listener);
      askShareSupport();
      return () => void shareSupportListeners.delete(listener);
    },
    () => shareSupport,
  );

/**
 * Whether this device can be in a call: only where the host carries the call page (Stella on a
 * computer). Everything that would join, start or ring asks this first; without it (the phone, the
 * web) calls show as going on, to join from a computer.
 */
export const canHostCalls = (): boolean => hostCallPage() !== undefined;

/** The host's call page (`stella.host.calls`, read when used: the host is handed to the UI after its modules load); a window with no host (the web) has none. */
export const callPage = new Proxy(noCallPage, {
  get(fallback, key: keyof CallPageApi) {
    const page = hostCallPage() ?? fallback;
    const value = page[key];
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(page) : value;
  },
});

const PREFS_KEY = "stella.calls.prefs";
// What outlives a UI swap (this module evaluated again): this window's device id, the controller (a new one takes its call over), and the page's post.
type CallSession = { deviceId: string; controller?: CallController; post?: (message: unknown) => Promise<void> };
const SESSION_KEY = Symbol.for("stella.calls.session");
const session: CallSession = ((globalThis as { [SESSION_KEY]?: CallSession })[SESSION_KEY] ??= {
  deviceId: `d${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
});
const DEVICE_ID = session.deviceId;
const RECONNECT_GIVE_UP_MS = 60_000;
/** A connect that isn't "connected" by then is a failed attempt (the page may be gone without a word). */
const CONNECT_WATCHDOG_MS = 20_000;
const STATS_LOG_MS = 60_000;

/** My input level and who is speaking, about 10 times a second while anyone talks: its own store, so `useCall` readers don't redraw with it. */
export type CallLevels = { level: number; speaking: string[] };
const QUIET: CallLevels = { level: 0, speaking: [] };
const levels = {
  value: QUIET,
  listeners: new Set<() => void>(),
  get: () => levels.value,
  set(next: CallLevels) {
    levels.value = next;
    for (const listener of levels.listeners) listener();
  },
  subscribe: (listener: () => void) => {
    levels.listeners.add(listener);
    return () => {
      levels.listeners.delete(listener);
    };
  },
};

const loadPrefs = (): CallPagePrefs => {
  const base: CallPagePrefs = { muted: false, deafened: false, input: null, output: null, camera: null, voiceProcessing: true, outputVolume: 1, volumes: {} };
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(PREFS_KEY) ?? "{}") as Partial<CallPagePrefs>;
    return { ...base, input: saved.input ?? null, output: saved.output ?? null, camera: saved.camera ?? null, voiceProcessing: saved.voiceProcessing ?? true, outputVolume: saved.outputVolume ?? 1, volumes: saved.volumes ?? {} };
  } catch {
    return base;
  }
};

const IDLE = (prefs: CallPagePrefs): CallState => ({
  phase: "idle",
  conversationId: null,
  callId: null,
  call: null,
  me: null,
  prefs,
  camera: false,
  screen: false,
  devices: { inputs: [], outputs: [], cameras: [] },
  connection: "closed",
  focus: null,
  error: null,
  micProblem: null,
  joinedAt: null,
  picking: false,
  pickingNative: false,
  nativeShare: null,
  nativeUdp: null,
});

class CallController {
  private state: CallState = IDLE(loadPrefs());
  private listeners = new Set<() => void>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private reconnectSince: number | null = null;
  private reconnecting = false;
  private everIn = false;
  private generation = 0;
  /** The SFU session of the connect now in use (signals name it; a CONFLICT for an older one is dropped). */
  private sessionId: string | null = null;
  /** The page's host died: the next connect opens a new page first. */
  private pageDead = false;
  private reconnectAgain = false;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private pickingMedia: "camera" | "screen" | null = null;
  private statsLoggedAt = 0;

  private attachedTo: CallPageApi | null = null;

  /** Listens to the host's call page once it exists (and again if a new host replaced it). */
  private attach() {
    const page = hostCallPage();
    if (!page || page === this.attachedTo) return;
    this.attachedTo = page;
    // A UI swap evaluates this module again: the controller it replaces stops hearing the page.
    const held = globalThis as { [ATTACHED]?: () => void };
    held[ATTACHED]?.();
    const offMessage = page.onMessage((message) => this.onPage(message));
    // Quitting ends this device's part at once (the hub would otherwise drop it after SOCIAL_CALL_LIMITS.staleMs); the host holds the quit for it.
    const offQuit = page.onQuit(() => (this.inCall() ? this.leave() : undefined));
    const offScreen = hostScreenShare()?.onEvent((event) => this.onScreenShare(event));
    held[ATTACHED] = () => {
      offMessage();
      offQuit();
      offScreen?.();
    };
  }

  get = () => this.state;

  /**
   * A UI swap evaluated this module again during a call, and it retires the old code's timers with it. This controller
   * takes the call over: it holds the state from now on, whatever the old one still has in flight writes here, the page
   * talks to this one, and the heartbeat restarts.
   */
  takeOver(previous: CallController) {
    const old = previous as unknown as Record<string, unknown>;
    const self = this as unknown as Record<string, unknown>;
    if (old.heartbeat) clearInterval(old.heartbeat as ReturnType<typeof setInterval>);
    if (old.watchdog) clearTimeout(old.watchdog as ReturnType<typeof setTimeout>);
    for (const key of ["state", "everIn", "reconnectSince", "reconnecting", "reconnectAgain", "generation", "sessionId", "pageDead", "pickingMedia", "statsLoggedAt"]) {
      self[key] = old[key];
      Object.defineProperty(old, key, { configurable: true, get: () => self[key], set: (value) => (self[key] = value) });
    }
    Object.defineProperty(old, "heartbeat", { configurable: true, get: () => this.heartbeat, set: () => undefined });
    Object.defineProperty(old, "watchdog", { configurable: true, get: () => this.watchdog, set: () => undefined });
    old.set = (patch: Partial<CallState>) => this.set(patch);
    this.attach();
    if (this.state.phase !== "idle") {
      this.heartbeat = setInterval(() => void this.beat(), SOCIAL_CALL_LIMITS.heartbeatMs);
      this.heartbeat.unref?.();
      if (this.state.phase !== "connected") this.armWatchdog();
    }
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private set(patch: Partial<CallState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private savePrefs() {
    const { input, output, camera, voiceProcessing, outputVolume, volumes } = this.state.prefs;
    try {
      globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify({ input, output, camera, voiceProcessing, outputVolume, volumes }));
    } catch {
      // Preferences stay for this run only.
    }
  }

  inCall(conversationId?: string) {
    return this.state.phase !== "idle" && (conversationId === undefined || this.state.conversationId === conversationId);
  }

  /** Start the conversation's call, or join the one going on. Direct and group calls ring the others when this starts them. */
  async join(conversationId: string, options: { ring?: boolean; expectedCallId?: string | null } = {}) {
    const inbox = backendClient.peek("social.inbox", {})?.value;
    if (inbox?.subscriber === false) return callPlanNote();
    // An older cached summary can lack an ID. Never treat its Join as Start.
    if (options.expectedCallId === null) return showToast(translateNow("calls.ended"));
    if (this.state.phase !== "idle") {
      if (this.state.conversationId === conversationId) return;
      await this.leave();
    }
    this.attach();
    const generation = ++this.generation;
    this.everIn = false;
    this.set({ ...IDLE(this.state.prefs), phase: "joining", conversationId, connection: "connecting", devices: this.state.devices });
    callPage.open((message) => callPagePost(message));
    try {
      await this.connect(conversationId, generation, { ring: !options.expectedCallId && options.ring !== false, expectedCallId: options.expectedCallId });
      if (generation !== this.generation) return;
      this.heartbeat = setInterval(() => void this.beat(), SOCIAL_CALL_LIMITS.heartbeatMs);
      this.heartbeat.unref?.();
    } catch (error) {
      if (generation !== this.generation) return;
      this.stopLocal();
      if (error instanceof BackendRequestError) {
        if (error.code === "NOT_FOUND" && options.expectedCallId) return showToast(translateNow("calls.ended"));
        if (error.reason === "calls_subscription_required") return callPlanNote();
        if (error.reason === "calls_peer_unavailable") {
          const conversation = inbox?.conversations.find((item) => item.id === conversationId);
          const name = nameInText(conversation?.peer, conversation?.title || translateNow("messages.someone"));
          showToast(translateNow("calls.peerUnavailable", { name }));
          return;
        }
      }
      this.set({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Joins at the hub and hands the page its session. `resume`: a reconnect, which must not take the call back from another device. */
  private async connect(conversationId: string, generation: number, { ring, expectedCallId, resume }: { ring: boolean; expectedCallId?: string; resume?: boolean }) {
    if (this.pageDead) {
      // The page's host is gone (Chromium exited, the WebView was lost): open() is a no-op while it is mounted.
      this.pageDead = false;
      console.error("[calls] the call page is gone; opening a new one");
      callPage.restart((message) => callPagePost(message));
    }
    const result = await backendClient.call("social.callJoin", { conversationId, deviceId: DEVICE_ID, muted: this.state.prefs.muted || this.state.micProblem !== null, ring, ...(expectedCallId ? { expectedCallId } : {}), ...(resume ? { resume: true } : {}) });
    if (generation !== this.generation || this.state.phase === "idle") {
      // Left (or moved to another device) while this join was on its way: don't adopt it.
      void backendClient.call("social.callLeave", { conversationId, callId: result.call.callId, deviceId: DEVICE_ID }).catch(() => undefined);
      return;
    }
    const me = result.call.participants.find((p) => p.deviceId === DEVICE_ID)?.personId ?? null;
    this.sessionId = result.sessionId;
    this.set({ callId: result.call.callId, call: result.call, me, joinedAt: this.state.joinedAt ?? Date.now(), error: null });
    callPage.send({ t: "prefs", prefs: this.state.prefs });
    callPage.send({ t: "connect", sessionId: result.sessionId, iceServers: result.iceServers, me: me ?? "", deviceId: DEVICE_ID });
    this.pushPeople();
    if (this.state.camera) callPage.send({ t: "camera", on: true });
    this.armWatchdog();
  }

  /** Not "connected" within CONNECT_WATCHDOG_MS of a connect: a failed attempt, and the page (silent all along) is opened again. */
  private armWatchdog() {
    if (this.watchdog) clearTimeout(this.watchdog);
    const generation = this.generation;
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      if (generation !== this.generation || this.state.phase === "idle" || this.state.phase === "connected") return;
      console.error(`[calls] not connected ${CONNECT_WATCHDOG_MS / 1000} s after connecting; opening the call page again`);
      this.pageDead = true;
      void this.reconnect();
    }, CONNECT_WATCHDOG_MS);
  }

  async leave() {
    const { conversationId, callId } = this.state;
    this.generation++;
    this.stopLocal();
    if (conversationId && callId) {
      await backendClient.call("social.callLeave", { conversationId, callId, deviceId: DEVICE_ID }).catch(() => undefined);
    }
  }

  private stopLocal() {
    // Retires every join, reconnect and watchdog in flight: none of them adopts the call after this.
    this.generation++;
    if (this.state.nativeShare || this.state.pickingNative) hostScreenShare()?.close();
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.watchdog) clearTimeout(this.watchdog);
    this.heartbeat = null;
    this.watchdog = null;
    this.reconnectSince = null;
    this.sessionId = null;
    this.pageDead = false;
    this.pickingMedia = null;
    levels.set(QUIET);
    callPage.send({ t: "close" });
    callPage.close();
    this.set({ ...IDLE(this.state.prefs), devices: this.state.devices });
  }

  async decline(ring: SocialIncomingCall) {
    await backendClient.call("social.callDecline", { conversationId: ring.conversationId, callId: ring.callId }).catch(() => undefined);
  }

  async answer(ring: SocialIncomingCall) {
    await this.join(ring.conversationId, { expectedCallId: ring.callId });
  }

  private async beat() {
    const { conversationId, callId, phase } = this.state;
    if (!conversationId || !callId || phase === "idle") return;
    try {
      const { inCall } = await backendClient.call("social.callUpdate", { conversationId, callId, deviceId: DEVICE_ID });
      if (!inCall && this.state.callId === callId) this.stopLocal();
    } catch {
      // A missed beat is fine; the next one or a reconnect will tell.
    }
  }

  /** The live `social.call` view of the call's conversation (fed by CallRuntime). */
  setCall(call: SocialCall | null) {
    if (this.state.phase === "idle") return;
    if (!call || call.callId !== this.state.callId) {
      // The call ended, or this is an older view; ignore until we have joined.
      if (!call && this.everIn && this.state.phase !== "joining") this.stopLocal();
      return;
    }
    const mine = call.participants.find((p) => p.personId === this.state.me);
    if (mine && mine.deviceId === DEVICE_ID) this.everIn = true;
    else if (this.everIn && (!mine || mine.deviceId !== DEVICE_ID)) {
      // Joined from another device, or dropped as stale: this device's part is over.
      this.stopLocal();
      if (mine) this.set({ error: "calls.errors.elsewhere" });
      return;
    }
    this.set({ call });
    this.pushPeople();
  }

  private pushPeople() {
    const call = this.state.call;
    if (!call) return;
    const people: CallPagePerson[] = call.participants.map((p) => ({
      key: p.personId,
      name: nameInText(call.people[p.personId], "Someone", true),
      avatarUrl: call.people[p.personId]?.avatarUrl ?? null,
      me: p.personId === this.state.me,
      muted: p.muted,
      deafened: p.deafened,
      sessionId: p.deviceId === DEVICE_ID || p.personId !== this.state.me ? p.sessionId : null,
      screenSessionId: p.screenSessionId ?? null,
      tracks: p.tracks,
    }));
    callPage.send({ t: "people", people });
  }

  private update(patch: { muted?: boolean; deafened?: boolean; tracks?: Partial<Record<string, string | null>> }) {
    const { conversationId, callId } = this.state;
    if (!conversationId || !callId) return;
    // Without a microphone others see this person muted, whatever the mute button says.
    if (patch.muted !== undefined) patch = { ...patch, muted: patch.muted || this.state.micProblem !== null };
    void backendClient.call("social.callUpdate", { conversationId, callId, deviceId: DEVICE_ID, ...patch }).catch(() => undefined);
  }

  private setPrefs(patch: Partial<CallPagePrefs>) {
    this.set({ prefs: { ...this.state.prefs, ...patch } });
    this.savePrefs();
    if (callPage.isOpen) callPage.send({ t: "prefs", prefs: this.state.prefs });
  }

  toggleMute() {
    const muted = !this.state.prefs.muted;
    // Unmuting while deafened undeafens too (as Discord does).
    const deafened = muted ? this.state.prefs.deafened : false;
    this.setPrefs({ muted, deafened });
    this.update({ muted, deafened });
  }

  toggleDeafen() {
    const deafened = !this.state.prefs.deafened;
    const muted = deafened ? true : false;
    this.setPrefs({ deafened, muted });
    this.update({ muted, deafened });
  }

  setCamera(on: boolean) {
    this.set({ camera: on, ...(!on && this.pickingMedia === "camera" ? { picking: false } : {}) });
    if (!on && this.pickingMedia === "camera") this.pickingMedia = null;
    if (callPage.isOpen) callPage.send({ t: "camera", on });
  }

  /** `fresh` asks the portal's picker again instead of reusing what it remembered (Linux). */
  setScreen(on: boolean, fresh = false) {
    const native = hostScreenShare();
    const support = shareSupport;
    if (on && (!support || support.mode === "none")) return;
    // Linux: the desktop portal's own dialog is the picker (Wayland lets no app list windows), so Share goes straight to the helper.
    if (on && support?.mode === "native" && support.picker === "system" && !this.state.nativeShare) {
      this.shareNative("system", support.audio, fresh);
      return;
    }
    if (on && support?.mode === "native" && native?.available() && this.state.nativeUdp !== false && !this.state.nativeShare) {
      this.set({ pickingNative: true });
      return;
    }
    if (!on && (this.state.nativeShare || this.state.pickingNative)) {
      if (this.state.nativeShare) native?.stop();
      else native?.close();
      this.set({ pickingNative: false });
      return;
    }
    // The call page's own getDisplayMedia only where it shows a real picker: never Linux's headless Chromium.
    if (on && support && support.mode !== "page" && !support.fallback) return;
    this.pickingMedia = on ? "screen" : null;
    this.set({ screen: on, picking: on });
    if (callPage.isOpen) callPage.send({ t: "screen", on });
  }

  /** The picker's screens and windows; on a network without UDP the share falls back to the platform's picker instead. */
  async nativeSources(): Promise<ScreenSources | null> {
    const native = hostScreenShare();
    if (!native) return null;
    try {
      const [sources, udp] = await Promise.all([native.sources(), this.state.nativeUdp ?? native.probe()]);
      if (!this.state.pickingNative) return null;
      if (!udp) {
        this.set({ nativeUdp: false });
        this.fallbackToPageShare();
        return null;
      }
      this.set({ nativeUdp: true });
      return sources;
    } catch (error) {
      console.error("[calls] native screen sources:", error instanceof Error ? error.message : String(error));
      if (this.state.pickingNative) this.fallbackToPageShare();
      return null;
    }
  }

  /** Share a screen or window from Stella's picker on the native publisher (its own SFU session). */
  shareNative(source: string, audio: boolean, fresh = false) {
    const native = hostScreenShare();
    const { conversationId, callId, me } = this.state;
    if (!native || !conversationId || !callId || !me) return;
    this.set({ pickingNative: false, screen: true, nativeShare: { phase: "starting", audio } });
    // The capture and encoder open while the backend opens the screen session; the publish waits for it.
    const session = backendClient.call("social.callScreen", { conversationId, callId, deviceId: DEVICE_ID, open: true });
    session.catch(() => undefined);
    native.start({ source, audio, ...(fresh ? { fresh } : {}), tracks: { screen: socialCallTrackName(me, DEVICE_ID, "screen"), screenAudio: socialCallTrackName(me, DEVICE_ID, "screenAudio") } }, async (signal) => {
      const { sessionId } = await session;
      return backendClient.call("social.callSignal", { conversationId, callId, deviceId: DEVICE_ID, signal, leg: "screen", ...(sessionId ? { sessionId } : {}) });
    });
  }

  private onScreenShare(event: ScreenShareEvent) {
    if (event.t === "remembered") {
      shareRemembered = event.on;
      for (const listener of shareSupportListeners) listener();
      return;
    }
    const share = this.state.nativeShare;
    const { me } = this.state;
    if (!share || !me) return;
    if (event.t === "audio") {
      this.set({ nativeShare: { ...share, audio: false } });
      if (share.phase === "live") this.update({ tracks: { screenAudio: null } });
      return;
    }
    if (event.t !== "state") return;
    if (event.state === "live") {
      this.set({ nativeShare: { ...share, phase: "live" } });
      this.update({ tracks: { screen: socialCallTrackName(me, DEVICE_ID, "screen"), screenAudio: share.audio ? socialCallTrackName(me, DEVICE_ID, "screenAudio") : null } });
      return;
    }
    const failedToStart = share.phase === "starting" && event.reason !== "stopped" && event.reason !== "cancelled";
    this.endNative(share.phase === "live");
    if (failedToStart) {
      if (/UDP/i.test(event.reason)) this.set({ nativeUdp: false });
      if (shareSupport?.fallback) {
        console.error(`[calls] native screen share failed (${event.reason}); using the call page's share`);
        this.fallbackToPageShare();
      } else {
        console.error(`[calls] native screen share failed: ${event.reason}`);
        this.set({ error: "calls.errors.share" });
      }
    }
  }

  private endNative(published: boolean) {
    const { conversationId, callId } = this.state;
    hostScreenShare()?.close();
    this.set({ nativeShare: null, screen: false });
    if (!conversationId || !callId) return;
    if (published) this.update({ tracks: { screen: null, screenAudio: null } });
    void backendClient.call("social.callScreen", { conversationId, callId, deviceId: DEVICE_ID, open: false }).catch(() => undefined);
  }

  /** The platform's own picker and getDisplayMedia in the call page. */
  private fallbackToPageShare() {
    hostScreenShare()?.close();
    // Only where the call page can show a real picker (never Linux's headless Chromium).
    if (shareSupport && shareSupport.mode !== "page" && !shareSupport.fallback) {
      this.set({ pickingNative: false, nativeShare: null, screen: false });
      return;
    }
    this.pickingMedia = "screen";
    this.set({ pickingNative: false, nativeShare: null, screen: true, picking: true });
    if (callPage.isOpen) callPage.send({ t: "screen", on: true });
  }

  /** The dimmed window behind an open picker or prompt was clicked: give up on what it was for. */
  cancelPicking() {
    if (this.pickingMedia === "camera") this.setCamera(false);
    else this.setScreen(false);
  }

  setDevice(kind: "input" | "output" | "camera", id: string | null) {
    this.setPrefs({ [kind]: id } as Partial<CallPagePrefs>);
  }

  setVoiceProcessing(on: boolean) {
    this.setPrefs({ voiceProcessing: on });
  }

  setVolume(personId: string | null, volume: number) {
    if (personId === null) this.setPrefs({ outputVolume: volume });
    else this.setPrefs({ volumes: { ...this.state.prefs.volumes, [personId]: volume } });
  }

  setFocus(key: string | null) {
    this.set({ focus: key });
  }

  private onPage(message: FromCallPage) {
    switch (message.t) {
      case "signal": {
        const { conversationId, callId } = this.state;
        if (!conversationId || !callId) {
          callPage.send({ t: "signalRet", id: message.id, ok: false, error: "Not in a call." });
          return;
        }
        const sessionId = message.sessionId ?? this.sessionId ?? undefined;
        backendClient
          .call("social.callSignal", { conversationId, callId, deviceId: DEVICE_ID, signal: message.signal, ...(sessionId ? { sessionId } : {}) })
          .then(
            (value) => callPage.send({ t: "signalRet", id: message.id, ok: true, value }),
            (error: Error) => {
              // A signal from a connection a re-join already replaced: its page session is gone, nobody waits for it.
              if (error instanceof BackendRequestError && error.code === "CONFLICT" && sessionId !== this.sessionId) return;
              callPage.send({ t: "signalRet", id: message.id, ok: false, error: error.message });
            },
          );
        return;
      }
      case "published":
        if ("screen" in message.tracks) {
          if (this.pickingMedia === "screen") this.pickingMedia = null;
          this.set({ picking: false, screen: Boolean(message.tracks.screen) });
        }
        this.update({ tracks: message.tracks });
        return;
      case "prompt":
        if (message.on) {
          this.pickingMedia = message.media;
          this.set({ picking: true });
        } else if (this.pickingMedia === message.media) {
          this.pickingMedia = null;
          this.set({ picking: false });
        }
        return;
      case "connection":
        if (this.state.phase === "idle") return;
        this.set({ connection: message.state });
        if (message.state === "connected") {
          this.reconnectSince = null;
          if (this.watchdog) clearTimeout(this.watchdog);
          this.watchdog = null;
          this.set({ phase: "connected" });
        } else if (message.state === "failed" || message.state === "reconnecting") {
          // `failed` comes only from the host: the page itself is gone.
          if (message.state === "failed") {
            console.error(`[calls] the call page's host failed: ${message.detail ?? "no detail"}`);
            this.pageDead = true;
          }
          void this.reconnect();
        }
        return;
      case "devices":
        this.set({ devices: message.devices });
        return;
      case "levels": {
        const now = levels.get();
        const same = message.speaking.join() === now.speaking.join();
        // The speaking list keeps its identity while it doesn't change: rings that read only it don't redraw with the level.
        if (Math.abs(message.me - now.level) > 0.02 || !same) levels.set({ level: message.me, speaking: same ? now.speaking : message.speaking });
        return;
      }
      case "mic": {
        const problem = message.ok ? null : (message.reason ?? "failed");
        if (problem === this.state.micProblem) return;
        this.set({ micProblem: problem, ...(problem ? { error: problem === "denied" ? "calls.errors.micDenied" : "calls.errors.noMic" } : {}) });
        this.update({ muted: this.state.prefs.muted });
        return;
      }
      case "ended":
        if (message.media === "camera") {
          if (this.pickingMedia === "camera") this.pickingMedia = null;
          // A camera that didn't start says so; one turned off by hand or unplugged just goes off.
          this.set({ camera: false, picking: this.pickingMedia !== null && this.state.picking, ...(message.starting ? { error: "calls.errors.camera" } : {}) });
        } else {
          if (this.pickingMedia === "screen") this.pickingMedia = null;
          // A share that failed to start says so (a picker that never opened, a capture error); a cancel or a stop just ends.
          this.set({ screen: false, picking: false, ...(message.starting ? { error: "calls.errors.share" } : {}) });
        }
        return;
      case "log":
        return;
      case "stats":
        // Once a minute is enough for a log: the page samples every 5 s for the whole call.
        if (Date.now() - this.statsLoggedAt >= STATS_LOG_MS) {
          this.statsLoggedAt = Date.now();
          const { t: _t, ...stats } = message;
          console.error(`[calls] stats ${JSON.stringify(stats)}`);
        }
        return;
      case "tile":
        this.set({ focus: message.action === "focus" ? message.key : null });
        return;
    }
  }

  /**
   * The connection to the SFU failed (or the page is gone, or a connect never came up): join again from this device (a
   * fresh session, and a fresh page when its host died) until it holds or a minute passes.
   */
  private async reconnect() {
    if (this.reconnecting) {
      // A failure while a re-join is on its way (the page died under it): go again once that one is done.
      this.reconnectAgain = true;
      return;
    }
    const { conversationId } = this.state;
    if (!conversationId || this.state.phase === "idle") return;
    if (this.reconnectSince !== null && Date.now() - this.reconnectSince > RECONNECT_GIVE_UP_MS) {
      this.giveUp();
      return;
    }
    this.reconnecting = true;
    this.reconnectAgain = false;
    const repeat = this.reconnectSince !== null;
    this.reconnectSince ??= Date.now();
    this.set({ phase: "reconnecting" });
    const generation = this.generation;
    try {
      // A session that keeps failing right after it was made: wait a little before the next one.
      if (repeat) await new Promise((resolve) => setTimeout(resolve, 1_500));
      while (this.generation === generation && this.state.phase === "reconnecting") {
        try {
          await this.connect(conversationId, generation, { ring: false, expectedCallId: this.state.callId ?? undefined, resume: true });
          return;
        } catch (error) {
          if (this.generation !== generation) return;
          const code = error instanceof BackendRequestError ? error.code : null;
          if (code === "CONFLICT" && /another device/i.test((error as Error).message)) {
            // The call moved to another device of mine while this one was reconnecting: it stays there.
            this.stopLocal();
            this.set({ error: "calls.errors.elsewhere" });
            return;
          }
          if (code === "NOT_FOUND") {
            // A resume never starts a call: this one ended while the connection was down.
            this.stopLocal();
            return;
          }
          if (Date.now() - (this.reconnectSince ?? Date.now()) > RECONNECT_GIVE_UP_MS) {
            this.giveUp();
            return;
          }
          const wait = code === "RATE_LIMITED" ? Math.max(5_000, (error as BackendRequestError).retryAfterMs ?? 0) : 2_000;
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
      }
    } finally {
      this.reconnecting = false;
      const phase = this.state.phase as CallPhase;
      if (this.reconnectAgain && this.generation === generation && phase !== "idle" && phase !== "connected") {
        this.reconnectAgain = false;
        void this.reconnect();
      }
      this.reconnectAgain = false;
    }
  }

  private giveUp() {
    const { conversationId, callId } = this.state;
    this.stopLocal();
    this.set({ error: "calls.errors.lost" });
    if (conversationId && callId) void backendClient.call("social.callLeave", { conversationId, callId, deviceId: DEVICE_ID }).catch(() => undefined);
  }
}

/** Set by CallWebView once its element exists (webview host). */
const callPagePost = (message: unknown): Promise<void> => (session.post ? session.post(message) : Promise.reject(new Error("The call page isn't mounted.")));
export const setCallPagePost = (post: (message: unknown) => Promise<void>) => {
  session.post = post;
};

const previous = session.controller;
export const calls = (session.controller = new CallController());
if (previous?.inCall()) calls.takeOver(previous);

export const useCall = (): CallState => useSyncExternalStore(calls.subscribe, calls.get);

/** My input level and who is speaking: only the meter and the speaking rings read it. */
export const useCallLevels = (): CallLevels => useSyncExternalStore(levels.subscribe, levels.get);
/** Who is speaking now (redraws only when that changes). */
export const useCallSpeaking = (): string[] => useSyncExternalStore(levels.subscribe, () => levels.get().speaking);
/** Whether this person is speaking now (redraws only when that flips). */
export const useIsSpeaking = (personId: string): boolean => useSyncExternalStore(levels.subscribe, () => levels.get().speaking.includes(personId));

export const callDeviceId = DEVICE_ID;