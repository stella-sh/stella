import type { CallPagePrefs } from "../protocol";

type Remote = { person: string; speech: boolean; element: HTMLAudioElement; source: MediaStreamAudioSourceNode; gain: GainNode; analyser: AnalyserNode };
type Voice = { speaking: boolean; aboveSince: number | null; belowSince: number | null };
type SinkContext = AudioContext & { setSinkId?(id: string): Promise<void> };
type SinkElement = HTMLAudioElement & { setSinkId?(id: string): Promise<void> };

const SPEAKING_DBFS = -45;
const SPEAKING_ON_MS = 100;
const SPEAKING_OFF_MS = 400;
const FLOOR_DBFS = -60;

export const canSetSink = () =>
  typeof (AudioContext.prototype as SinkContext).setSinkId === "function" ||
  typeof (HTMLMediaElement.prototype as SinkElement).setSinkId === "function";

/**
 * Everyone else's audio through one AudioContext (gain per person, up to 2x) to one output
 * device, plus the level meters. Chromium plays a remote WebRTC track into WebAudio only while a
 * media element also holds it, so each track keeps a muted <audio> element.
 */
export class AudioEngine {
  private readonly context = new AudioContext({ latencyHint: "interactive" }) as SinkContext;
  private readonly master = this.context.createGain();
  private readonly outputElement: SinkElement | null = null;
  private readonly remotes = new Map<string, Remote>();
  private readonly voices = new Map<string, Voice>();
  private readonly scratch = new Float32Array(1024);
  private mic: { original: MediaStreamTrack; clone: MediaStreamTrack; source: MediaStreamAudioSourceNode; analyser: AnalyserNode } | null = null;
  private prefs: CallPagePrefs | null = null;
  private sink = "";

  constructor() {
    if (typeof this.context.setSinkId === "function") {
      this.master.connect(this.context.destination);
    } else if (typeof (HTMLMediaElement.prototype as SinkElement).setSinkId === "function") {
      const destination = this.context.createMediaStreamDestination();
      this.master.connect(destination);
      const element = new Audio() as SinkElement;
      element.srcObject = destination.stream;
      element.autoplay = true;
      void element.play().catch(() => {});
      this.outputElement = element;
    } else {
      this.master.connect(this.context.destination);
    }
    void this.resume();
  }

  async resume() {
    if (this.context.state === "suspended") await this.context.resume().catch(() => {});
    if (this.outputElement?.paused) await this.outputElement.play().catch(() => {});
  }

  private analyser() {
    const analyser = this.context.createAnalyser();
    analyser.fftSize = this.scratch.length;
    analyser.smoothingTimeConstant = 0;
    return analyser;
  }

  /** The level of my microphone (a clone that stays enabled while muted, so a meter can still show talking). */
  setMic(track: MediaStreamTrack | null) {
    if (this.mic?.original === track) return;
    if (this.mic) {
      this.mic.source.disconnect();
      this.mic.clone.stop();
      this.mic = null;
    }
    if (!track) return;
    const clone = track.clone();
    clone.enabled = true;
    const source = this.context.createMediaStreamSource(new MediaStream([clone]));
    const analyser = this.analyser();
    source.connect(analyser);
    this.mic = { original: track, clone, source, analyser };
  }

  add(key: string, person: string, speech: boolean, track: MediaStreamTrack) {
    this.remove(key);
    const stream = new MediaStream([track]);
    const element = new Audio();
    element.muted = true;
    element.srcObject = stream;
    void element.play().catch(() => {});
    const source = this.context.createMediaStreamSource(stream);
    const gain = this.context.createGain();
    const analyser = this.analyser();
    source.connect(analyser);
    source.connect(gain);
    gain.connect(this.master);
    this.remotes.set(key, { person, speech, element, source, gain, analyser });
    this.applyGain(this.remotes.get(key)!);
    void this.resume();
  }

  remove(key: string) {
    const remote = this.remotes.get(key);
    if (!remote) return;
    this.remotes.delete(key);
    remote.source.disconnect();
    remote.gain.disconnect();
    remote.element.srcObject = null;
  }

  keys() {
    return [...this.remotes.keys()];
  }

  setPrefs(prefs: CallPagePrefs) {
    this.prefs = prefs;
    for (const remote of this.remotes.values()) this.applyGain(remote);
    void this.setSink(prefs.output ?? "");
  }

  private applyGain(remote: Remote) {
    const prefs = this.prefs;
    const volume = !prefs ? 1 : prefs.deafened ? 0 : prefs.outputVolume * (prefs.volumes[remote.person] ?? 1);
    remote.gain.gain.setTargetAtTime(Math.max(0, Math.min(volume, 4)), this.context.currentTime, 0.015);
  }

  private async setSink(id: string) {
    if (id === this.sink) return;
    this.sink = id;
    try {
      if (typeof this.context.setSinkId === "function") await this.context.setSinkId(id);
      else if (this.outputElement?.setSinkId) await this.outputElement.setSinkId(id);
    } catch (error) {
      console.warn(`output device ${id}: ${(error as Error).message}`);
      if (id !== "") {
        this.sink = "";
        if (typeof this.context.setSinkId === "function") await this.context.setSinkId("").catch(() => {});
        else await this.outputElement?.setSinkId?.("").catch(() => {});
      }
    }
  }

  private dbfs(analyser: AnalyserNode) {
    analyser.getFloatTimeDomainData(this.scratch);
    let sum = 0;
    for (let i = 0; i < this.scratch.length; i++) sum += this.scratch[i]! * this.scratch[i]!;
    const rms = Math.sqrt(sum / this.scratch.length);
    return rms > 0 ? 20 * Math.log10(rms) : -Infinity;
  }

  private voice(key: string, db: number, now: number) {
    let voice = this.voices.get(key);
    if (!voice) this.voices.set(key, (voice = { speaking: false, aboveSince: null, belowSince: null }));
    if (db > SPEAKING_DBFS) {
      voice.belowSince = null;
      voice.aboveSince ??= now;
      if (!voice.speaking && now - voice.aboveSince >= SPEAKING_ON_MS) voice.speaking = true;
    } else {
      voice.aboveSince = null;
      voice.belowSince ??= now;
      if (voice.speaking && now - voice.belowSince >= SPEAKING_OFF_MS) voice.speaking = false;
    }
    return voice.speaking;
  }

  /** My input level (0..1) and who is speaking now (by person key; `me` while my mic is live). */
  sample(me: string, micLive: boolean) {
    const now = performance.now();
    const speaking = new Set<string>();
    let level = 0;
    if (this.mic) {
      const db = this.dbfs(this.mic.analyser);
      level = Math.max(0, Math.min(1, (db - FLOOR_DBFS) / -FLOOR_DBFS));
      if (this.voice(me, micLive ? db : -Infinity, now)) speaking.add(me);
    }
    const loudest = new Map<string, number>();
    for (const remote of this.remotes.values()) {
      if (!remote.speech) continue;
      loudest.set(remote.person, Math.max(loudest.get(remote.person) ?? -Infinity, this.dbfs(remote.analyser)));
    }
    for (const [person, db] of loudest) if (this.voice(person, db, now)) speaking.add(person);
    for (const key of this.voices.keys()) if (key !== me && !loudest.has(key)) this.voices.delete(key);
    return { level, speaking };
  }

  close() {
    for (const key of [...this.remotes.keys()]) this.remove(key);
    this.setMic(null);
    if (this.outputElement) this.outputElement.srcObject = null;
    void this.context.close().catch(() => {});
  }
}