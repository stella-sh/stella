// The call this device is in: joining and leaving through the backend, the call page's media,
// mute/deafen/camera/screen, devices, levels, reconnects and the heartbeat. One controller per
// app; the UI reads it with `useCall()` and acts through `calls`.

import { useSyncExternalStore } from "react";
import { SOCIAL_CALL_LIMITS, socialCallTrackName, type SocialCall, type SocialIncomingCall } from "@stella/contracts/backend/social-calls";
import { backendClient } from "@/platform/backend/backend-client";
import type { CallPage } from "../../../host/calls/call-page";
import type { CallPageConnection, CallPageDevices, CallPagePerson, CallPagePrefs, FromCallPage } from "../../../host/calls/protocol";
import { nameInText } from "../messages/person-name";
import type { ScreenPublisher, ScreenShareEvent, ScreenSources } from "../../../host/calls/screen-publisher";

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
  /** My input level 0..1 (only while the call bar or stage shows it). */
  level: number;
  speaking: string[];
  devices: CallPageDevices;
  connection: CallPageConnection;
  /** The large tile on the stage (`<personId>:camera` or `<personId>:screen`), or null for the grid. */
  focus: string | null;
  error: string | null;
  joinedAt: number | null;
  /** The platform's screen/window picker is open: WebView2 draws it inside the call page's own box, so the page must be large while this is true. */
  picking: boolean;
  /** Stella's own screen and window picker is open (Windows' native share, ScreenPicker). */
  pickingNative: boolean;
  /** This device's native share: starting until its video reaches the SFU, then live. */
  nativeShare: { phase: "starting" | "live"; audio: boolean } | null;
  /** UDP reaches the SFU's network (the native share needs it); null until a picker asked. */
  nativeUdp: boolean | null;
};

type CallPageApi = Pick<CallPage, "kind" | "elementId" | "url" | "scheme" | "isOpen" | "wanted" | "subscribe" | "onMessage" | "frames" | "open" | "close" | "send" | "request" | "receive" | "lost" | "setStage" | "click" | "onQuit">;

const noCallPage: CallPageApi = {
  kind: "webview",
  elementId: "stella-call-page",
  url: "stella-call://page/index.html",
  scheme: "stella-call",
  isOpen: false,
  wanted: () => false,
  subscribe: () => () => false,
  onMessage: () => () => false,
  frames: () => () => {},
  open: () => {},
  close: () => {},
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

type ScreenShareApi = Pick<ScreenPublisher, "available" | "probe" | "sources" | "start" | "stop" | "close" | "onEvent">;
const hostScreenShare = (): ScreenShareApi | undefined => (typeof stella === "undefined" ? undefined : stella.host?.screenShare);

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
  level: 0,
  speaking: [],
  devices: { inputs: [], outputs: [], cameras: [] },
  connection: "closed",
  focus: null,
  error: null,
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
    const offQuit = page.onQuit(() => {
      if (this.inCall()) void this.leave();
    });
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
    for (const key of ["state", "everIn", "reconnectSince", "reconnecting", "generation"]) {
      self[key] = old[key];
      Object.defineProperty(old, key, { configurable: true, get: () => self[key], set: (value) => (self[key] = value) });
    }
    Object.defineProperty(old, "heartbeat", { configurable: true, get: () => this.heartbeat, set: () => undefined });
    old.set = (patch: Partial<CallState>) => this.set(patch);
    this.attach();
    if (this.state.phase !== "idle") {
      this.heartbeat = setInterval(() => void this.beat(), SOCIAL_CALL_LIMITS.heartbeatMs);
      this.heartbeat.unref?.();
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
  async join(conversationId: string, options: { ring?: boolean } = {}) {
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
      await this.connect(conversationId, options.ring !== false, generation);
      if (generation !== this.generation) return;
      this.heartbeat = setInterval(() => void this.beat(), SOCIAL_CALL_LIMITS.heartbeatMs);
      this.heartbeat.unref?.();
    } catch (error) {
      if (generation !== this.generation) return;
      this.stopLocal();
      this.set({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async connect(conversationId: string, ring: boolean, generation: number) {
    const result = await backendClient.call("social.callJoin", { conversationId, deviceId: DEVICE_ID, muted: this.state.prefs.muted, ring });
    if (generation !== this.generation) {
      void backendClient.call("social.callLeave", { conversationId, callId: result.call.callId, deviceId: DEVICE_ID }).catch(() => undefined);
      return;
    }
    const me = result.call.participants.find((p) => p.deviceId === DEVICE_ID)?.personId ?? null;
    this.set({ callId: result.call.callId, call: result.call, me, joinedAt: this.state.joinedAt ?? Date.now(), error: null });
    callPage.send({ t: "prefs", prefs: this.state.prefs });
    callPage.send({ t: "connect", sessionId: result.sessionId, iceServers: result.iceServers, me: me ?? "", deviceId: DEVICE_ID });
    this.pushPeople();
    if (this.state.camera) callPage.send({ t: "camera", on: true });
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
    if (this.state.nativeShare || this.state.pickingNative) hostScreenShare()?.close();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.reconnectSince = null;
    callPage.send({ t: "close" });
    callPage.close();
    this.set({ ...IDLE(this.state.prefs), devices: this.state.devices });
  }

  async decline(ring: SocialIncomingCall) {
    await backendClient.call("social.callDecline", { conversationId: ring.conversationId, callId: ring.callId }).catch(() => undefined);
  }

  async answer(ring: SocialIncomingCall) {
    await this.join(ring.conversationId, { ring: false });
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
      if (mine) this.set({ error: "You joined this call from another device." });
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
    this.set({ camera: on });
    if (callPage.isOpen) callPage.send({ t: "camera", on });
  }

  setScreen(on: boolean) {
    const native = hostScreenShare();
    if (on && native?.available() && this.state.nativeUdp !== false && !this.state.nativeShare) {
      this.set({ pickingNative: true });
      return;
    }
    if (!on && (this.state.nativeShare || this.state.pickingNative)) {
      if (this.state.nativeShare) native?.stop();
      else native?.close();
      this.set({ pickingNative: false });
      return;
    }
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
  async shareNative(source: string, audio: boolean) {
    const native = hostScreenShare();
    const { conversationId, callId, me } = this.state;
    if (!native || !conversationId || !callId || !me) return;
    this.set({ pickingNative: false, screen: true, nativeShare: { phase: "starting", audio } });
    try {
      const { sessionId, iceServers } = await backendClient.call("social.callScreen", { conversationId, callId, deviceId: DEVICE_ID, open: true });
      if (!this.state.nativeShare || this.state.callId !== callId) return;
      native.start(
        { source, audio, iceServers, tracks: { screen: socialCallTrackName(me, DEVICE_ID, "screen"), screenAudio: socialCallTrackName(me, DEVICE_ID, "screenAudio") } },
        (signal) => backendClient.call("social.callSignal", { conversationId, callId, deviceId: DEVICE_ID, signal, leg: "screen", ...(sessionId ? { sessionId } : {}) }),
      );
    } catch (error) {
      this.onScreenShare({ t: "state", state: "ended", reason: error instanceof Error ? error.message : String(error) });
    }
  }

  private onScreenShare(event: ScreenShareEvent) {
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
    const failedToStart = share.phase === "starting" && event.reason !== "stopped";
    this.endNative(share.phase === "live");
    if (failedToStart) {
      console.error(`[calls] native screen share failed (${event.reason}); using the call page's share`);
      if (/UDP/i.test(event.reason)) this.set({ nativeUdp: false });
      this.fallbackToPageShare();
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
    this.set({ pickingNative: false, nativeShare: null, screen: true, picking: true });
    if (callPage.isOpen) callPage.send({ t: "screen", on: true });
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
        backendClient
          .call("social.callSignal", { conversationId, callId, deviceId: DEVICE_ID, signal: message.signal })
          .then(
            (value) => callPage.send({ t: "signalRet", id: message.id, ok: true, value }),
            (error: Error) => callPage.send({ t: "signalRet", id: message.id, ok: false, error: error.message }),
          );
        return;
      }
      case "published":
        if ("screen" in message.tracks) this.set({ picking: false, screen: Boolean(message.tracks.screen) });
        this.update({ tracks: message.tracks });
        return;
      case "connection":
        this.set({ connection: message.state });
        if (message.state === "connected") {
          this.reconnectSince = null;
          this.set({ phase: "connected" });
        } else if ((message.state === "failed" || message.state === "reconnecting") && this.state.phase !== "idle") void this.reconnect();
        return;
      case "devices":
        this.set({ devices: message.devices });
        return;
      case "levels":
        if (Math.abs(message.me - this.state.level) > 0.02 || message.speaking.join() !== this.state.speaking.join()) {
          this.set({ level: message.me, speaking: message.speaking });
        }
        return;
      case "ended":
        if (message.media === "camera") this.set({ camera: false });
        else this.set({ screen: false, picking: false });
        return;
      case "log":
        return;
      default:
        if ((message as { t: string }).t === "stats") console.error(`[calls] stats ${JSON.stringify(message)}`);
        return;
      case "tile":
        this.set({ focus: message.action === "focus" ? message.key : null });
        return;
    }
  }

  /** The connection to the SFU failed: join again from this device (a fresh session) until it holds or a minute passes. */
  private async reconnect() {
    if (this.reconnecting) return;
    const { conversationId } = this.state;
    if (!conversationId) return;
    if (this.reconnectSince !== null && Date.now() - this.reconnectSince > RECONNECT_GIVE_UP_MS) {
      this.stopLocal();
      this.set({ error: "The call's connection was lost." });
      return;
    }
    this.reconnecting = true;
    const repeat = this.reconnectSince !== null;
    this.reconnectSince ??= Date.now();
    this.set({ phase: "reconnecting" });
    // A session that keeps failing right after it was made: wait a little before the next one.
    if (repeat) await new Promise((resolve) => setTimeout(resolve, 1_500));
    const generation = this.generation;
    try {
      while (this.generation === generation && this.state.phase === "reconnecting") {
        try {
          await this.connect(conversationId, false, generation);
          return;
        } catch {
          if (Date.now() - (this.reconnectSince ?? Date.now()) > RECONNECT_GIVE_UP_MS) {
            this.stopLocal();
            this.set({ error: "The call's connection was lost." });
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 2_000));
        }
      }
    } finally {
      this.reconnecting = false;
    }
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

// Quitting ends this device's part at once (the hub would otherwise drop it after SOCIAL_CALL_LIMITS.staleMs).

export const useCall = (): CallState => useSyncExternalStore(calls.subscribe, calls.get);

export const callDeviceId = DEVICE_ID;