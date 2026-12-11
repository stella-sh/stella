import type { SocialCallMedia, SocialCallSignal, SocialCallSignalResult, SocialIceServer } from "@stella/contracts/backend/social-calls";
import { CAMERA_LAYERS } from "./layout";

export type LocalTrack = { track: MediaStreamTrack; name: string };
export type WantedPull = { key: string; person: string; media: SocialCallMedia; sessionId: string; trackName: string; rid?: string };
export type Pull = WantedPull & { mid: string; track: MediaStreamTrack | null; unwantedSince: number | null };
export type Published = Partial<Record<SocialCallMedia, string | null>>;

export type SessionHooks = {
  signal(signal: SocialCallSignal): Promise<SocialCallSignalResult>;
  wantedLocal(): Map<SocialCallMedia, LocalTrack>;
  wantedPulls(): Map<string, WantedPull>;
  pullsChanged(): void;
  published(tracks: Published): void;
  state(state: RTCPeerConnectionState): void;
  failed(reason: string): void;
  warn(text: string): void;
};

type LocalPublication = { transceiver: RTCRtpTransceiver; name: string; track: MediaStreamTrack | null };
type CloseOffer = { type: "offer"; sdp: string };
type Backoff = { attempts: number; until: number };

const VIDEO_LINGER_MS = 2_000;
const RETRY_MAX_MS = 5_000;
const CLOSE_ATTEMPTS_MAX = 5;
const MEDIA: SocialCallMedia[] = ["mic", "camera", "screen", "screenAudio"];

const preferVp8 = (transceiver: RTCRtpTransceiver) => {
  const codecs = RTCRtpReceiver.getCapabilities?.("video")?.codecs;
  if (!codecs || typeof transceiver.setCodecPreferences !== "function") return;
  const vp8 = codecs.filter((codec) => codec.mimeType.toLowerCase() === "video/vp8");
  if (vp8.length === 0) return;
  try {
    transceiver.setCodecPreferences([...vp8, ...codecs.filter((codec) => codec.mimeType.toLowerCase() !== "video/vp8")]);
  } catch {}
};

const transceiverInit = (media: SocialCallMedia): RTCRtpTransceiverInit => {
  if (media === "camera") {
    return {
      direction: "sendonly",
      sendEncodings: CAMERA_LAYERS.map((layer) => ({ rid: layer.rid, scaleResolutionDownBy: layer.scale, maxBitrate: layer.maxBitrate, maxFramerate: 30 })),
    };
  }
  if (media === "screen") return { direction: "sendonly", sendEncodings: [{ maxBitrate: 3_000_000, maxFramerate: 30 }] };
  return { direction: "sendonly" };
};

/** An offer or answer that didn't apply: the session can't be trusted any more. */
class SdpFailure extends Error {}

const describe = (description: RTCSessionDescription | null) => {
  if (!description) throw new Error("No local description");
  return { type: description.type as "offer" | "answer", sdp: description.sdp };
};

/**
 * One RTCPeerConnection and its SFU session. Every change goes through `reconcile`, which runs
 * on a single queue: the SFU takes one offer/answer exchange at a time per session.
 */
export class CallSession {
  readonly pc: RTCPeerConnection;
  readonly pulls = new Map<string, Pull>();
  private readonly local = new Map<SocialCallMedia, LocalPublication>();
  private readonly backoff = new Map<string, Backoff>();
  /** Mids stopped here whose close the SFU hasn't confirmed yet (a refused or lost `close` is retried). */
  private readonly closing = new Set<string>();
  private lastPublished = "";
  private running = false;
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerAt = Infinity;
  closed = false;

  constructor(readonly sessionId: string, iceServers: SocialIceServer[], private readonly hooks: SessionHooks) {
    this.pc = new RTCPeerConnection({ iceServers, bundlePolicy: "max-bundle", rtcpMuxPolicy: "require" });
    this.pc.addEventListener("connectionstatechange", () => {
      if (!this.closed) this.hooks.state(this.pc.connectionState);
    });
  }

  schedule(delayMs = 0) {
    if (this.closed) return;
    if (delayMs > 0) {
      const at = performance.now() + delayMs;
      if (at >= this.timerAt) return;
      if (this.timer) clearTimeout(this.timer);
      this.timerAt = at;
      this.timer = setTimeout(() => {
        this.timer = null;
        this.timerAt = Infinity;
        this.schedule();
      }, delayMs);
      return;
    }
    this.dirty = true;
    if (!this.running) void this.drain();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.pulls.clear();
    this.pc.close();
  }

  private async drain() {
    this.running = true;
    try {
      while (this.dirty && !this.closed) {
        this.dirty = false;
        await this.reconcile();
      }
    } catch (error) {
      if (!this.closed) this.hooks.failed((error as Error)?.message ?? String(error));
    } finally {
      this.running = false;
    }
  }

  private alive() {
    if (this.closed) throw new Error("closed");
  }

  private async signal(signal: SocialCallSignal) {
    const result = await this.hooks.signal(signal);
    this.alive();
    return result;
  }

  /**
   * A failure here ends the session (the page re-joins with a new one) only when it is the transport's or the SDP's: a
   * publish, or an offer/answer that didn't apply. A signal the hub or SFU refuses for a subscribe, layer change or close
   * (a track whose owner just left or re-joined, a stale session, a timeout) backs off on those tracks alone.
   */
  private async reconcile() {
    await this.syncLocal();
    await this.syncPulls();
    this.reportPublished();
  }

  private async syncLocal() {
    const wanted = this.hooks.wantedLocal();
    for (const [media, publication] of this.local) {
      const want = wanted.get(media);
      if (want && want.name === publication.name && want.track !== publication.track) {
        await publication.transceiver.sender.replaceTrack(want.track);
        publication.track = want.track;
        this.alive();
      }
    }

    const mic = this.local.get("mic");
    if (mic && !wanted.has("mic") && mic.track) {
      await mic.transceiver.sender.replaceTrack(null);
      mic.track = null;
      this.alive();
    }
    const gone = [...this.local].filter(([media, publication]) => {
      const name = wanted.get(media)?.name;
      return media === "mic" ? name !== undefined && name !== publication.name : name !== publication.name;
    });
    if (gone.length > 0) {
      const tag = this.bundleTag();
      for (const [media, publication] of gone) {
        this.local.delete(media);
        this.release(publication.transceiver, tag);
      }
      this.reportPublished();
      await this.negotiateClose(gone.map(([, publication]) => publication.transceiver.mid).filter((mid): mid is string => !!mid), tag);
    }

    const now = performance.now();
    const fresh = [...wanted].filter(([media, want]) => !this.local.has(media) && !this.waiting(`local:${want.name}`, now));
    if (fresh.length === 0) return;
    const added = fresh.map(([media, want]) => {
      const transceiver = this.pc.addTransceiver(want.track, transceiverInit(media));
      if (media === "camera" || media === "screen") preferVp8(transceiver);
      return { media, want, transceiver };
    });
    await this.pc.setLocalDescription(await this.pc.createOffer());
    this.alive();
    const result = await this.signal({
      op: "publish",
      offer: describe(this.pc.localDescription) as { type: "offer"; sdp: string },
      tracks: added.map(({ want, transceiver }) => ({ mid: transceiver.mid!, trackName: want.name })),
    });
    if (result.sdp?.type !== "answer") throw new Error("Publish: the SFU sent no answer");
    await this.pc.setRemoteDescription(result.sdp);
    this.alive();
    for (const { media, want, transceiver } of added) {
      const outcome = result.tracks?.find((track) => track.mid === transceiver.mid || track.trackName === want.name);
      if (outcome?.error) {
        this.hooks.warn(`publish ${want.name}: ${outcome.error}`);
        transceiver.stop();
        this.fail(`local:${want.name}`, now);
        continue;
      }
      this.backoff.delete(`local:${want.name}`);
      this.local.set(media, { transceiver, name: want.name, track: want.track });
      if (media === "screen") void this.preferResolution(transceiver.sender);
    }
  }

  private async preferResolution(sender: RTCRtpSender) {
    try {
      const parameters = sender.getParameters() as RTCRtpSendParameters & { degradationPreference?: string };
      parameters.degradationPreference = "maintain-resolution";
      await sender.setParameters(parameters);
    } catch {}
  }

  /** The m-line that tags the BUNDLE group: stopping its transceiver takes the whole transport down, so it is only ever closed at the SFU. */
  private bundleTag() {
    return this.pc.localDescription?.sdp.match(/^a=group:BUNDLE ([^\r\n]+)/m)?.[1]?.trim().split(/\s+/)[0] ?? null;
  }

  private release(transceiver: RTCRtpTransceiver | undefined, tag: string | null) {
    if (!transceiver) return;
    if (transceiver.mid !== null && transceiver.mid === tag) void transceiver.sender.replaceTrack(null).catch(() => {});
    else transceiver.stop();
  }

  /** Closes stopped mids at the SFU (with those already waiting); a refused close is rolled back and retried with a backoff. */
  private async negotiateClose(mids: string[], tag: string | null) {
    for (const mid of mids) this.closing.add(mid);
    if (this.closing.size === 0 || this.waiting("close", performance.now())) return;
    let pending = [...this.closing];
    try {
      if (tag !== null && pending.includes(tag)) {
        const result = await this.signal({ op: "close", mids: [tag] });
        for (const track of result.tracks ?? []) if (track.error) this.hooks.warn(`close ${track.mid}: ${track.error}`);
        this.closing.delete(tag);
        pending = pending.filter((mid) => mid !== tag);
      }
      if (pending.length > 0) {
        await this.pc.setLocalDescription(await this.pc.createOffer());
        this.alive();
        let result: SocialCallSignalResult;
        try {
          result = await this.signal({ op: "close", mids: pending, offer: describe(this.pc.localDescription) as CloseOffer });
        } catch (error) {
          // Back to stable: the stopped transceivers stay stopped and the next offer closes them again.
          if (!this.closed && this.pc.signalingState === "have-local-offer") await this.pc.setLocalDescription({ type: "rollback" });
          throw error;
        }
        for (const track of result.tracks ?? []) if (track.error) this.hooks.warn(`close ${track.mid}: ${track.error}`);
        if (result.sdp?.type !== "answer") throw new SdpFailure("Close: the SFU sent no answer");
        await this.pc.setRemoteDescription(result.sdp).catch((error: Error) => {
          throw new SdpFailure(`Close: ${error.message}`);
        });
        this.alive();
        for (const mid of pending) this.closing.delete(mid);
      }
      this.backoff.delete("close");
    } catch (error) {
      if (this.closed || error instanceof SdpFailure) throw error;
      // A close the SFU keeps refusing leaves m-lines nobody agrees on: start over with a new session.
      if ((this.backoff.get("close")?.attempts ?? 0) >= CLOSE_ATTEMPTS_MAX) throw new SdpFailure(`Close kept failing: ${(error as Error)?.message ?? String(error)}`);
      this.hooks.warn(`close ${pending.join(",")}: ${(error as Error)?.message ?? String(error)}; retrying`);
      this.fail("close", performance.now());
    }
  }

  private waiting(key: string, now: number) {
    const entry = this.backoff.get(key);
    if (!entry || entry.until <= now) return false;
    this.schedule(entry.until - now);
    return true;
  }

  private fail(key: string, now: number) {
    const attempts = (this.backoff.get(key)?.attempts ?? 0) + 1;
    const delay = Math.min(250 * 2 ** (attempts - 1), RETRY_MAX_MS);
    this.backoff.set(key, { attempts, until: now + delay });
    this.schedule(delay);
  }

  private async syncPulls() {
    const wanted = this.hooks.wantedPulls();
    const now = performance.now();
    const connected = this.pc.connectionState === "connected";

    const closing: Pull[] = [];
    for (const [key, pull] of this.pulls) {
      if (wanted.has(key)) {
        pull.unwantedSince = null;
        continue;
      }
      if ((pull.media === "camera" || pull.media === "screen") && connected) {
        pull.unwantedSince ??= now;
        const left = VIDEO_LINGER_MS - (now - pull.unwantedSince);
        if (left > 0) {
          this.schedule(left);
          continue;
        }
      }
      closing.push(pull);
    }
    for (const key of this.backoff.keys()) {
      if (key.startsWith("local:") || key === "close") continue;
      if (!wanted.has(key.startsWith("layer:") ? key.slice(6) : key)) this.backoff.delete(key);
    }
    if (closing.length > 0 || this.closing.size > 0) {
      const tag = this.bundleTag();
      for (const pull of closing) {
        this.pulls.delete(pull.key);
        this.release(this.pc.getTransceivers().find((transceiver) => transceiver.mid === pull.mid), tag);
      }
      if (closing.length > 0) this.hooks.pullsChanged();
      await this.negotiateClose(closing.map((pull) => pull.mid), tag);
    }

    const updates = [...this.pulls.values()].filter((pull) => {
      const want = wanted.get(pull.key);
      return want?.rid !== undefined && want.rid !== pull.rid && !this.waiting(`layer:${pull.key}`, now);
    });
    if (updates.length > 0) {
      try {
        const result = await this.signal({
          op: "update",
          tracks: updates.map((pull) => ({ mid: pull.mid, sessionId: pull.sessionId, trackName: pull.trackName, simulcast: { preferredRid: wanted.get(pull.key)!.rid! } })),
        });
        for (const pull of updates) {
          const outcome = result.tracks?.find((track) => track.mid === pull.mid);
          if (outcome?.error) {
            this.hooks.warn(`layer ${pull.trackName}: ${outcome.error}`);
            this.fail(`layer:${pull.key}`, now);
          } else {
            this.backoff.delete(`layer:${pull.key}`);
            pull.rid = wanted.get(pull.key)!.rid;
          }
        }
      } catch (error) {
        this.alive();
        this.hooks.warn(`layers: ${(error as Error)?.message ?? String(error)}; retrying`);
        for (const pull of updates) this.fail(`layer:${pull.key}`, now);
      }
    }

    // A close still waiting at the SFU goes first: the SFU's next offer would still carry those m-lines.
    if (this.closing.size > 0) return;
    const opening = [...wanted.values()].filter((want) => !this.pulls.has(want.key) && !this.waiting(want.key, now));
    if (opening.length === 0) return;
    let result: SocialCallSignalResult;
    try {
      result = await this.signal({
        op: "subscribe",
        tracks: opening.map((want) => ({
          sessionId: want.sessionId,
          trackName: want.trackName,
          ...(want.rid ? { simulcast: { preferredRid: want.rid } } : {}),
        })),
      });
    } catch (error) {
      this.alive();
      this.hooks.warn(`subscribe ${opening.map((want) => want.trackName).join(",")}: ${(error as Error)?.message ?? String(error)}; retrying`);
      for (const want of opening) this.fail(want.key, now);
      return;
    }
    const added: Pull[] = [];
    opening.forEach((want, index) => {
      const outcome = result.tracks?.find((track) => track.sessionId === want.sessionId && track.trackName === want.trackName) ?? result.tracks?.[index];
      if (!outcome?.mid || outcome.error) {
        this.hooks.warn(`subscribe ${want.trackName}: ${outcome?.error ?? "no mid"}; retrying`);
        this.fail(want.key, now);
        return;
      }
      this.backoff.delete(want.key);
      const pull: Pull = { ...want, mid: outcome.mid, track: null, unwantedSince: null };
      this.pulls.set(want.key, pull);
      added.push(pull);
    });
    if (result.sdp?.type === "offer") {
      await this.pc.setRemoteDescription(result.sdp);
      this.alive();
      await this.pc.setLocalDescription(await this.pc.createAnswer());
      this.alive();
      await this.signal({ op: "renegotiate", answer: describe(this.pc.localDescription) as { type: "answer"; sdp: string } });
    } else if (added.length > 0) {
      throw new Error("Subscribe: the SFU sent no offer");
    }
    const transceivers = this.pc.getTransceivers();
    for (const pull of added) pull.track = transceivers.find((transceiver) => transceiver.mid === pull.mid)?.receiver.track ?? null;
    if (added.length > 0) this.hooks.pullsChanged();
  }

  private reportPublished() {
    const tracks: Published = {};
    for (const media of MEDIA) tracks[media] = this.local.get(media)?.name ?? null;
    const key = JSON.stringify(tracks);
    if (key === this.lastPublished) return;
    this.lastPublished = key;
    this.hooks.published(tracks);
  }
}