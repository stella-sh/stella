import { useSyncExternalStore } from "react";
import { backendClient, readBackendAccountOwner } from "@/platform/backend/backend-client";
import { BackendRequestError } from "@stella/contracts/backend/client";
import type { SocialConversation } from "@stella/contracts/backend/social";
import { SOCIAL_CALL_LIMITS, type SocialCall, type SocialIncomingCall } from "@stella/contracts/backend/social-calls";
import { translateNow } from "@/shared/i18n";
import { rune } from "../../../../desktop-rune/ui/chat/engine";
import { phoneRequest, PhoneRequestError, phonePost } from "../../native/app";
import { phoneSheet } from "../ask";
import { openAccountPage } from "../nav";
import { newClientId, shownName } from "../messages/state";
import { phoneVoice } from "../voice/voice-store";
import { PhonePeer, type PeerKey, type VideoRect } from "./peer";

export type Route = "speaker" | "earpiece" | "bluetooth";
export type CallEvent =
  | { kind: "connection"; peer: string; state: string }
  | { kind: "routes"; peer: string; route: Route; routes: Route[] }
  | { kind: "tap" | "stalled"; peer: string; mid: string }
  | { kind: "mute"; callId: string; muted: boolean }
  | { kind: "answer" | "decline" | "end" | "show"; callId: string; conversationId: string };

export type Active = {
  conversationId: string;
  title: string;
  phase: "joining" | "connected" | "reconnecting";
  since: number;
  call: SocialCall | null;
  me: string;
  muted: boolean;
  deafened: boolean;
  route: Route;
  routes: Route[];
  video: boolean;
  front: boolean;
  expanded: boolean;
  focus: string | null;
  page: number;
};

type Snapshot = { available: boolean; active: Active | null; incoming: SocialIncomingCall | null; error: string | null };
let snapshot: Snapshot = { available: false, active: null, incoming: null, error: null };
const listeners = new Set<() => void>();
function set(patch: Partial<Snapshot>) {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const useCalls = () => useSyncExternalStore(subscribe, () => snapshot);
export const useCanCall = () => useSyncExternalStore(subscribe, () => snapshot.available);
export const useActiveConversation = () => useSyncExternalStore(subscribe, () => snapshot.active?.conversationId);
export const useCallStage = () => useSyncExternalStore(subscribe, () => snapshot.active?.expanded === true);
export const inPhoneCall = () => !!snapshot.active;
export function callDuration(ms: number) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  const minutes = Math.floor(seconds / 60);
  const pad = (v: number) => String(v).padStart(2, "0");
  return (minutes >= 60 ? Math.floor(minutes / 60) + ":" + pad(minutes % 60) : minutes) + ":" + pad(seconds % 60);
}
export const useIncomingConversation = () => useSyncExternalStore(subscribe, () => snapshot.incoming?.conversationId);
export const callTitle = (c: SocialConversation) => c.kind === "channel" ? `#${c.title}` : c.kind === "dm" ? shownName(c.peer, c.title) : c.title;
export const caller = (r: SocialIncomingCall) => r.kind === "dm" ? shownName(r.from, r.title) : r.title;
const foreground = () => document.visibilityState !== "hidden";
const clearRing = (answering?: string) => phonePost({ cmd: "rtc.ring", answering, callId: null, title: "", conversationId: "", until: 0 });
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function showPlanNote() {
  const picked = await phoneSheet({ title: translateNow("calls.planRequired"), actions: [{ id: "plans", label: translateNow("messages.seePlans") }], cancel: translateNow("common.gotIt"), alert: true });
  if (picked === "plans") openAccountPage("subscription");
}

class Joined {
  private readonly deviceId = newClientId();
  private readonly owner = readBackendAccountOwner();
  private key: PeerKey | null = null;
  private peer: PhonePeer | null = null;
  private opened = false;
  private watching?: () => void;
  private observed = false;
  private heartbeat?: ReturnType<typeof setInterval>;
  private disconnect?: ReturnType<typeof setTimeout>;
  private watchdog?: ReturnType<typeof setTimeout>;
  private barLinger?: ReturnType<typeof setTimeout>;
  private retryUntil = 0;
  private attempt = 0;
  private tiles: VideoRect[] = [];
  private camera: boolean | null = null;
  private changingCamera = false;
  private pendingUpdate = false;
  private tracks: { mic?: string; camera?: string | null } = {};
  private updates = Promise.resolve();
  private nativePeer = "";
  private state: Active;

  constructor(conversationId: string, title: string, private readonly answering?: string, private readonly expectedCallId?: string) {
    this.state = { conversationId, title, phase: "joining", since: Date.now(), call: null, me: "", muted: false, deafened: false, route: "earpiece", routes: [], video: false, front: true, expanded: true, page: 0, focus: null };
  }

  private get live() {
    return current === this && this.owner === readBackendAccountOwner();
  }

  private patch(patch: Partial<Active>) {
    this.state = { ...this.state, ...patch };
    if (this.live) set({ active: this.state });
  }

  private media() {
    if (!this.opened || !this.state.call) return;
    const visible = foreground();
    this.peer?.update(this.state.call, visible && this.camera !== null, this.state.expanded && visible ? this.tiles : [], visible && !!this.barLinger);
  }

  private observe = (call: SocialCall | null) => {
    if (!this.live) return;
    const mine = call?.participants.find((p) => p.personId === this.state.me);
    if (!call || call.callId !== this.key?.callId || mine?.deviceId !== this.deviceId) {
      if (this.observed) this.finish(mine ? translateNow("calls.errors.elsewhere") : null, false);
      return;
    }
    this.observed = true;
    this.patch({ call });
    this.media();
  };

  async connect(ring: boolean, resume = false) {
    const generation = ++this.attempt;
    const now = () => this.live && generation === this.attempt;
    const { conversationId } = this.state;
    const expected = this.key?.callId ?? this.expectedCallId;
    try {
      const result = await backendClient.call("social.callJoin", {
        conversationId, deviceId: this.deviceId, ring, muted: this.state.muted || this.state.deafened,
        ...(expected ? { expectedCallId: expected } : {}),
        ...(resume || this.answering ? { resume: true } : {}),
      }, { timeoutMs: 12_000 });
      const { call, sessionId: peer, iceServers } = result;
      const key = { conversationId, callId: call.callId, deviceId: this.deviceId };
      if (!now() || (expected && expected !== call.callId)) {
        if (this.owner === readBackendAccountOwner()) void backendClient.call("social.callLeave", key).catch(() => {});
        if (now()) this.finish(null, false);
        return;
      }
      this.key = key;
      const me = call.participants.find((p) => p.deviceId === this.deviceId)?.personId;
      if (!me) throw new Error(translateNow("calls.ended"));
      this.patch({ call, me });
      this.watching ??= backendClient.watch("social.call", { conversationId }, this.observe);
      this.heartbeat ??= setInterval(() => this.update(), SOCIAL_CALL_LIMITS.heartbeatMs);
      this.nativePeer = peer;
      this.peer = new PhonePeer(peer, {
        me, key,
        failed: (e) => { if (now()) this.reconnect(e); },
        publish: (media, name) => {
          if (!now()) return;
          this.tracks = { ...this.tracks, [media]: name };
          this.update();
        },
      });
      await phoneRequest("rtc.open", { peer, callId: call.callId, conversationId, title: this.state.title, iceServers, muted: this.state.muted || this.state.deafened, deafened: this.state.deafened, answering: !!this.answering });
      if (!now()) return;
      this.opened = true;
      this.audio();
      this.media();
      void this.capture();
      if (this.state.phase !== "connected") this.watchdog = setTimeout(() => this.reconnect(), 20_000);
    } catch (e) {
      if (!now()) return;
      if (e instanceof BackendRequestError && e.reason === "calls_subscription_required") {
        this.finish();
        void showPlanNote();
      } else if (e instanceof BackendRequestError && e.reason === "calls_peer_unavailable") this.finish(translateNow("calls.peerUnavailable", { name: this.state.title }));
      else if (e instanceof PhoneRequestError && e.code === "denied") this.finish(translateNow("calls.micBlocked"));
      else if (e instanceof BackendRequestError && e.code === "NOT_FOUND") this.finish(expected && !resume ? translateNow("calls.ended") : null, false);
      else if (e instanceof BackendRequestError && e.code === "CONFLICT" && resume) this.finish(translateNow("calls.errors.elsewhere"), false);
      else if (resume && (!(e instanceof BackendRequestError) || e.retryable)) this.reconnect(e);
      else this.finish(e instanceof Error ? e.message : translateNow("calls.errors.lost"));
    }
  }

  private reconnect(e?: unknown) {
    if (!this.live) return;
    if (e) console.warn("[rtc] rejoining", e instanceof BackendRequestError ? e.code : e instanceof PhoneRequestError ? e.code : "signaling");
    clearTimeout(this.disconnect);
    this.disconnect = undefined;
    clearTimeout(this.watchdog);
    this.peer?.stop();
    this.peer = null;
    this.opened = false;
    this.camera = null;
    this.tracks = {};
    const generation = ++this.attempt;
    const delay = this.retryUntil ? 2300 : 250;
    this.retryUntil ||= Date.now() + 60_000;
    if (Date.now() >= this.retryUntil) return this.finish(translateNow("calls.errors.lost"));
    this.patch({ phase: "reconnecting" });
    void sleep(delay).then(() => {
      if (this.live && this.attempt === generation) void this.connect(false, true);
    });
  }

  private update() {
    if (this.pendingUpdate) return;
    this.pendingUpdate = true;
    this.updates = this.updates.then(async () => {
      this.pendingUpdate = false;
      if (!this.live || !this.key) return;
      const generation = this.attempt;
      const { muted, deafened } = this.state;
      const result = await backendClient.call("social.callUpdate", { ...this.key, muted: muted || deafened, deafened, tracks: this.tracks }, { timeoutMs: 10_000 }).catch(() => null);
      if (this.live && generation === this.attempt && result && !result.inCall) this.finish(null, false);
    });
  }

  private audio() {
    const { muted, deafened } = this.state;
    if (this.nativePeer) phonePost({ cmd: "rtc.audio", peer: this.nativePeer, muted: muted || deafened, deafened });
    this.update();
  }

  private async capture() {
    if (this.changingCamera) return;
    this.changingCamera = true;
    try {
      while (this.live && this.opened) {
        const want = this.state.video && foreground() ? this.state.front : null;
        if (want === this.camera) break;
        const generation = this.attempt;
        try {
          if (want !== null && this.camera === null) {
            await this.peer?.readyForCamera();
            if (!this.live || generation !== this.attempt || !foreground() || !this.state.video) continue;
          }
          await phoneRequest("rtc.camera", { peer: this.nativePeer, on: want !== null, front: want ?? this.state.front });
          if (!this.live || generation !== this.attempt) continue;
          this.camera = want;
          this.media();
        } catch {
          if (!this.live || generation !== this.attempt) continue;
          this.patch({ video: false });
          set({ error: translateNow("calls.errors.camera") });
          if (want === null) return this.reconnect();
        }
      }
    } finally {
      this.changingCamera = false;
    }
  }

  event(e: CallEvent) {
    if ("callId" in e && e.callId !== (this.key?.callId ?? this.answering)) return;
    if ("peer" in e && e.peer !== this.peer?.peer) return;
    switch (e.kind) {
      case "mute": return this.mute(e.muted);
      case "show": return this.expand(true);
      case "end": return this.finish();
      case "routes": return this.patch({ route: e.route, routes: e.routes });
      case "stalled": return this.peer?.refreshVideo(e.mid);
      case "tap": {
        const id = this.peer?.tileId(e.mid);
        if (id) this.focus(id);
        return;
      }
      case "connection":
        console.info("[rtc]", e.state);
        if (e.state === "connected") {
          clearTimeout(this.disconnect);
          this.disconnect = undefined;
          clearTimeout(this.watchdog);
          this.retryUntil = 0;
          this.patch({ phase: "connected" });
        } else if (e.state === "failed" || e.state === "closed") this.reconnect();
        else if (e.state === "disconnected") {
          this.patch({ phase: "reconnecting" });
          this.disconnect ??= setTimeout(() => this.reconnect(), 3000);
        }
    }
  }

  mute(muted: boolean) {
    this.patch({ muted, ...(muted ? {} : { deafened: false }) });
    this.audio();
  }

  deafen() {
    this.patch({ deafened: !this.state.deafened });
    this.audio();
  }

  cameraAction(flip: boolean) {
    this.patch(flip ? { front: !this.state.front } : { video: !this.state.video });
    void this.capture();
  }

  route(route: Route) {
    phonePost({ cmd: "rtc.route", peer: this.nativePeer, route });
  }

  expand(expanded: boolean) {
    if (expanded) void rune().blur();
    clearTimeout(this.barLinger);
    this.barLinger = undefined;
    // Match desktop's short video linger. A quick trip to the call bar must not
    // recycle SFU mids mid-rotation: some then ignore their requested low layer.
    if (!expanded && foreground()) this.barLinger = setTimeout(() => {
      this.barLinger = undefined;
      if (this.live) this.media();
    }, 2000);
    this.patch({ expanded });
    if (!expanded) this.layout([]);
  }

  focus(id: string) {
    this.patch({ focus: this.state.focus === id ? null : id, page: 0 });
  }

  page(page: number) {
    this.patch({ page });
  }

  layout(tiles: VideoRect[]) {
    this.tiles = tiles;
    this.media();
  }

  visibility() {
    // Stop receiving video on lock. On wake restart the camera before
    // resubscribing, so there's no inbound offer during capture setup.
    if (foreground()) {
      this.update();
      void this.capture().then(() => this.media());
    } else {
      clearTimeout(this.barLinger);
      this.barLinger = undefined;
      this.media();
      void this.capture();
    }
  }

  finish(error: string | null = null, leave = true) {
    if (current !== this) return;
    current = null;
    this.peer?.stop();
    this.watching?.();
    clearInterval(this.heartbeat);
    clearTimeout(this.barLinger);
    clearTimeout(this.disconnect);
    clearTimeout(this.watchdog);
    phonePost({ cmd: "rtc.close", peer: this.nativePeer, callId: this.key?.callId ?? this.answering ?? "" });
    set({ active: null, error });
    if (this.key && leave && this.owner === readBackendAccountOwner()) void backendClient.call("social.callLeave", this.key).catch(() => {});
  }
}

let current: Joined | null = null;
let subscriber = false;
let ringTimer: ReturnType<typeof setTimeout> | undefined;
const dismissed = new Set<string>();
function stopRing(answering?: string) {
  clearTimeout(ringTimer);
  if (snapshot.incoming) {
    dismissed.add(snapshot.incoming.callId);
    clearRing(answering);
    set({ incoming: null });
  }
}

function join(conversationId: string, title: string, ring: boolean, options: { answering?: string; expectedCallId?: string | null } = {}) {
  if (!snapshot.available) return;
  if (current && snapshot.active?.conversationId === conversationId) return current.expand(true);
  if (!subscriber) return void showPlanNote();
  // An old inbox summary or tap must never answer a newer ring, or silently start a call.
  const expected = options.answering ?? options.expectedCallId;
  const incoming = snapshot.incoming?.conversationId === conversationId ? snapshot.incoming.callId : undefined;
  if (expected === null || (expected && incoming && incoming !== expected)) return set({ error: translateNow("calls.ended") });
  const accepted = options.answering ?? incoming;
  stopRing(accepted);
  current?.finish();
  phoneVoice.close();
  void rune().blur();
  current = new Joined(conversationId, title, accepted, expected ?? accepted);
  current.expand(true);
  void current.connect(ring && !accepted);
}

function decline(conversationId: string, callId: string) {
  if (snapshot.incoming?.callId === callId) stopRing();
  dismissed.add(callId);
  void backendClient.call("social.callDecline", { conversationId, callId }).catch(() => {});
}

export const phoneCalls = {
  available(value: boolean, entitled = false) {
    subscriber = entitled;
    if (!value) {
      stopRing();
      current?.finish();
      dismissed.clear();
    }
    if (snapshot.available !== value) set({ available: value });
  },
  incoming(rings: SocialIncomingCall[]) {
    for (const id of dismissed) if (!rings.some((r) => r.callId === id)) dismissed.delete(id);
    const ring = rings.find((r) => r.until > Date.now() && !dismissed.has(r.callId) && r.conversationId !== snapshot.active?.conversationId);
    if (ring?.callId === snapshot.incoming?.callId) return;
    stopRing();
    if (!ring || !snapshot.available) return;
    set({ incoming: ring });
    phonePost({ cmd: "rtc.ring", callId: ring.callId, conversationId: ring.conversationId, title: caller(ring), until: ring.until });
    ringTimer = setTimeout(stopRing, Math.max(1, ring.until - Date.now()));
  },
  event(e: CallEvent) {
    if (!snapshot.available) return;
    if (e.kind === "answer") {
      dismissed.add(e.callId);
      const ring = snapshot.incoming;
      const title = backendClient.peek("social.inbox", {})?.value?.conversations.find((c) => c.id === e.conversationId);
      join(e.conversationId, title ? callTitle(title) : ring ? caller(ring) : translateNow("calls.call"), false, { answering: e.callId });
    } else if (e.kind === "decline") decline(e.conversationId, e.callId);
    else current?.event(e);
  },
  start: (c: SocialConversation) => join(c.id, callTitle(c), !c.call && c.kind !== "channel", { expectedCallId: c.call ? c.call.callId ?? null : undefined }),
  answer: (r: SocialIncomingCall) => join(r.conversationId, caller(r), false, { answering: r.callId }),
  decline: (r: SocialIncomingCall) => decline(r.conversationId, r.callId),
  leave: () => current?.finish(),
  mute: () => current?.mute(!(snapshot.active?.muted || snapshot.active?.deafened)),
  deafen: () => current?.deafen(),
  camera: () => current?.cameraAction(false),
  flip: () => current?.cameraAction(true),
  route: (route: Route) => current?.route(route),
  expand: () => current?.expand(true),
  minimize: () => current?.expand(false),
  focus: (id: string) => current?.focus(id),
  page: (page: number) => current?.page(page),
  layout: (tiles: VideoRect[]) => current?.layout(tiles),
  visibility: () => current?.visibility(),
  clearError: () => set({ error: null }),
  subscribe,
};