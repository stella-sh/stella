import { backendClient } from "@/platform/backend/backend-client";
import { socialCallTrackName, type SocialCall, type SocialCallMedia, type SocialCallSignal } from "@stella/contracts/backend/social-calls";
import { phonePost, phoneRequest, PhoneRequestError } from "../../native/app";

export type PeerKey = { conversationId: string; callId: string; deviceId: string };
export type VideoRect = { id: string; x: number; y: number; width: number; height: number; share: boolean };
type Pull = { id: string; sessionId: string; trackName: string; rid?: string };
type Subscribed = Pull & { mid: string };
type Local = "mic" | "camera";
type Hooks = {
  me: string;
  key: PeerKey;
  publish: (media: Local, trackName: string | null) => void;
  failed: (error: unknown) => void;
};

const mediaKinds: SocialCallMedia[] = ["mic", "screenAudio", "camera", "screen"];
const cameraLayer = (tile: VideoRect) => tile.width > 500 ? "f" : tile.width > 200 ? "h" : "q";

function wanted(call: SocialCall, me: string, tiles: VideoRect[]) {
  const pulls = new Map<string, Pull>();
  for (const p of call.participants) {
    if (p.personId === me) continue;
    for (const media of mediaKinds) {
      const sessionId = media === "screen" || media === "screenAudio" ? p.screenSessionId ?? p.sessionId : p.sessionId;
      const trackName = p.tracks[media];
      if (!sessionId || !trackName) continue;
      const id = `${p.personId}:${media}`;
      const tile = tiles.find((t) => t.id === id);
      if ((media === "screen" || media === "camera") && !tile) continue;
      pulls.set(id, { id, sessionId, trackName, ...(media === "camera" && tile ? { rid: cameraLayer(tile) } : {}) });
    }
  }
  return pulls;
}

// The SFU accepts one offer/answer exchange at a time on a session. The camera and stage can
// change during that exchange: keep only the latest demand, never queue a series of layouts.
export class PhonePeer {
  private readonly subscriptions = new Map<string, Subscribed>();
  private readonly stalled = new Set<string>();
  private microphone = false;
  private cameraTrack: string | null = null;
  private cameraListed = false;
  private demand: { call: SocialCall; camera: boolean; tiles: VideoRect[]; keepCameras: boolean } | null = null;
  private lastTiles = "";
  private retry?: ReturnType<typeof setTimeout>;
  private recheck = false;
  private running = false;
  private idle = new Set<() => void>();
  private stopped = false;

  constructor(readonly peer: string, private readonly hooks: Hooks) {}

  update(call: SocialCall, camera: boolean, tiles: VideoRect[], keepCameras: boolean) {
    if (this.stopped) return;
    this.demand = { call, camera, tiles, keepCameras };
    this.render();
    this.recheck = true;
    if (!this.running) void this.drain();
  }

  // Let the current offer/answer finish before starting capture. Turning off
  // never waits for this — it immediately releases the camera hardware.
  readyForCamera() {
    if (!this.running || this.stopped) return Promise.resolve();
    return new Promise<void>((resolve) => this.idle.add(resolve));
  }

  private settled() {
    for (const resolve of this.idle) resolve();
    this.idle.clear();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retry);
    this.demand = null;
    this.settled();
  }

  tileId(mid: string) {
    if (mid === "self") return `${this.hooks.me}:camera`;
    return [...this.subscriptions.values()].find((track) => track.mid === mid)?.id;
  }

  // Android can keep decoding a remote video without delivering frames to
  // its sink after renegotiation. Replace only that visible subscription.
  refreshVideo(mid: string) {
    if (this.stopped || !this.demand || this.stalled.has(mid)) return;
    const id = this.tileId(mid);
    if (!id || mid === "self" || !this.demand.tiles.some((tile) => tile.id === id)) return;
    this.stalled.add(mid);
    this.recheck = true;
    if (!this.running) void this.drain();
  }

  private render() {
    const demand = this.demand;
    if (!demand) return;
    const tiles = demand.tiles.flatMap(({ id, ...rect }) => {
      const mid = id === `${this.hooks.me}:camera` ? (demand.camera ? "self" : null) : this.subscriptions.get(id)?.mid;
      return mid ? [{ mid, ...rect }] : [];
    });
    const key = JSON.stringify(tiles);
    if (this.lastTiles === key) return;
    this.lastTiles = key;
    phonePost({ cmd: "rtc.tiles", peer: this.peer, tiles });
  }

  private async native<T>(verb: string, args: Record<string, unknown>) {
    if (this.stopped) throw new Error("Retired peer");
    try {
      return await phoneRequest<T>(`rtc.${verb}`, { peer: this.peer, ...args });
    } catch (error) {
      // Never log WebRTC error text (it can include SDP). The phase alone
      // tells us which side of a renegotiation failed on a device.
      if (error instanceof PhoneRequestError && !error.code) throw new PhoneRequestError(error.message, verb);
      throw error;
    }
  }

  private async signal(signal: SocialCallSignal) {
    if (this.stopped) throw new Error("Retired peer");
    return backendClient.call("social.callSignal", { ...this.hooks.key, sessionId: this.peer, signal }, { timeoutMs: 12_000 });
  }

  private async publish(media: Local) {
    const trackName = socialCallTrackName(this.hooks.me, this.hooks.key.deviceId, media);
    const { mid, sdp } = await this.native<{ mid: string; sdp: string }>("offer", { media });
    const result = await this.signal({ op: "publish", offer: { type: "offer", sdp }, tracks: [{ mid, trackName }] });
    if (result.sdp?.type !== "answer" || result.tracks?.some((t) => t.error)) throw new Error(`SFU refused ${media}`);
    await this.native("answer", { sdp: result.sdp.sdp });
    if (media === "mic" && !this.stopped) this.hooks.publish(media, trackName);
    return trackName;
  }

  private async retire(mids: string[]) {
    // The mic is published first and stays for the life of the peer: its m-line tags BUNDLE.
    const { sdp } = await this.native<{ sdp: string }>("retire", { mids });
    const result = await this.signal({ op: "close", mids, offer: { type: "offer", sdp } });
    if (result.sdp?.type !== "answer") throw new Error("Missing close answer");
    await this.native("answer", { sdp: result.sdp.sdp });
  }

  private async subscribe(pulls: Pull[]) {
    const result = await this.signal({ op: "subscribe", tracks: pulls.map(({ sessionId, trackName, rid }) => ({ sessionId, trackName, ...(rid ? { simulcast: { preferredRid: rid } } : {}) })) });
    if (result.sdp?.type === "offer") {
      const { sdp } = await this.native<{ sdp: string }>("respond", { sdp: result.sdp.sdp });
      await this.signal({ op: "renegotiate", answer: { type: "answer", sdp } });
    }
    if (this.stopped) return;
    for (const [index, pull] of pulls.entries()) {
      const track = result.tracks?.find((t) => t.sessionId === pull.sessionId && t.trackName === pull.trackName) ?? result.tracks?.[index];
      if (track?.error || !track?.mid) {
        // A participant can publish or leave between the live view and a subscribe.
        this.retryLater();
        continue;
      }
      if (!result.sdp) throw new Error("Missing subscription offer");
      this.subscriptions.set(pull.id, { ...pull, mid: track.mid });
    }
    this.render();
  }

  private retryLater() {
    if (this.retry || this.stopped) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (!this.demand) return;
      this.recheck = true;
      if (!this.running) void this.drain();
    }, 1500);
  }

  private async reconcile() {
    if (!this.microphone) {
      await this.publish("mic");
      this.microphone = true;
    }
    if (!this.demand) return;
    if (this.demand.camera && !this.cameraTrack) this.cameraTrack = await this.publish("camera");
    const closing: string[] = [];
    if (!this.demand) return;
    // On lock or camera-off, capture stops and peers must not see a camera.
    // Keep only the negotiated sender: retiring and re-offering it on wake can
    // recycle an SFU m-line with conflicting BUNDLE extension IDs.
    const listed = this.demand.camera && !!this.cameraTrack;
    if (listed !== this.cameraListed) {
      this.cameraListed = listed;
      this.hooks.publish("camera", listed ? this.cameraTrack : null);
    }
    const need = wanted(this.demand.call, this.hooks.me, this.demand.tiles);
    const changes: Array<{ mid: string; sessionId: string; trackName: string; simulcast: { preferredRid: string } }> = [];
    for (const [id, current] of this.subscriptions) {
      const next = need.get(id);
      // A minimized stage has already detached every sink. For a quick return keep
      // just its existing camera layers, never a share or a departed publisher.
      if (!next && current.rid && this.demand.keepCameras && this.demand.call.participants.some((p) => p.sessionId === current.sessionId && p.tracks.camera === current.trackName)) continue;
      if (this.stalled.delete(current.mid) || !next || next.sessionId !== current.sessionId || next.trackName !== current.trackName) {
        this.subscriptions.delete(id);
        closing.push(current.mid);
      } else if (next.rid && next.rid !== current.rid) {
        changes.push({ mid: current.mid, sessionId: current.sessionId, trackName: current.trackName, simulcast: { preferredRid: next.rid } });
      }
    }
    if (closing.length) {
      this.render();
      await this.retire(closing);
    }
    const adding = [...need.values()].filter((p) => !this.subscriptions.has(p.id));
    if (adding.length && !this.recheck) await this.subscribe(adding);
    if (changes.length && !this.recheck) {
      const result = await this.signal({ op: "update", tracks: changes }).catch(() => null);
      for (const change of changes) {
        const current = [...this.subscriptions.values()].find((p) => p.mid === change.mid);
        if (!result || result.tracks?.some((t) => t.mid === change.mid && t.error)) this.retryLater();
        else if (current) current.rid = change.simulcast.preferredRid;
      }
    }
  }

  private async drain() {
    this.running = true;
    try {
      while (this.recheck && !this.stopped) {
        this.recheck = false;
        await this.reconcile();
      }
    } catch (error) {
      if (!this.stopped) this.hooks.failed(error);
    } finally {
      this.running = false;
      this.settled();
    }
  }
}