export const SOUND_PRESETS = ["chime", "bell", "click", "tap", "tick", "pop", "success", "complete", "notify", "error", "warning", "alarm", "start", "stop"] as const;
export type SoundPreset = (typeof SOUND_PRESETS)[number];

export type SoundWave = "sine" | "triangle" | "square" | "sawtooth";

export type SoundVoice = {
  frequency: number;
  to?: number;
  at: number;
  duration: number;
  wave: SoundWave;
  volume: number;
  attack: number;
  release: number;
  ring: boolean;
};

export const SOUND_LIMITS = {
  maxSeconds: 6,
  maxVoices: 48,
  perSecond: 24,
  concurrent: 8,
} as const;

export const SOUND_SAMPLE_RATE = 44_100;

const ALIASES: Record<string, SoundPreset> = {
  ding: "chime", ping: "chime", chimes: "chime", notification: "notify", alert: "notify", message: "notify",
  beep: "tick", blip: "tick", tock: "tick", toggle: "tap", press: "tap", button: "click", select: "tap",
  done: "complete", finish: "complete", finished: "complete", win: "complete", levelup: "complete", fanfare: "complete", tada: "complete",
  correct: "success", ok: "success", yes: "success", right: "success", coin: "success",
  wrong: "error", fail: "error", failure: "error", no: "error", buzz: "error", buzzer: "error", incorrect: "error", lose: "error",
  caution: "warning", attention: "warning",
  ring: "alarm", timer: "alarm", wake: "alarm", siren: "alarm",
  go: "start", begin: "start", end: "stop", pause: "stop",
  bubble: "pop", drop: "pop", gong: "bell",
};

const NOTE_INDEX: Record<string, number> = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };

export function noteFrequency(name: string): number | null {
  const m = /^([a-g])([#♯b♭]?)(-?\d)?$/iu.exec(name.trim());
  if (!m) return null;
  const base = NOTE_INDEX[m[1]!.toLowerCase()]!;
  const shift = m[2] === "#" || m[2] === "♯" ? 1 : m[2] === "b" || m[2] === "♭" ? -1 : 0;
  const octave = m[3] === undefined ? 4 : Number(m[3]);
  const midi = (octave + 1) * 12 + base + shift;
  return 440 * Math.pow(2, (midi - 69) / 12);
}

const voice = (frequency: number, at: number, duration: number, extra: Partial<SoundVoice> = {}): SoundVoice => ({
  frequency,
  at,
  duration,
  wave: "sine",
  volume: 1,
  attack: 0.004,
  release: 0.04,
  ring: false,
  ...extra,
});

const n = (name: string) => noteFrequency(name)!;

const struck = (frequency: number, at: number, duration: number, volume = 1): SoundVoice[] => [
  voice(frequency, at, duration, { ring: true, volume, attack: 0.002 }),
  voice(frequency * 2, at, duration * 0.6, { ring: true, volume: volume * 0.28, attack: 0.002 }),
  voice(frequency * 2.76, at, duration * 0.35, { ring: true, volume: volume * 0.12, attack: 0.002 }),
];

const PRESETS: Record<SoundPreset, () => SoundVoice[]> = {
  chime: () => [...struck(n("E6"), 0, 1.1, 0.7), ...struck(n("B6"), 0.09, 1.3, 0.55)],
  bell: () => [
    ...struck(n("A5"), 0, 2.2, 0.8),
    voice(n("A5") * 5.4, 0, 0.5, { ring: true, volume: 0.06, attack: 0.001 }),
    voice(n("A5") * 0.5, 0, 2.4, { ring: true, volume: 0.25, attack: 0.003 }),
  ],
  click: () => [voice(1900, 0, 0.018, { wave: "triangle", ring: true, volume: 0.55, attack: 0.0008, release: 0.006 })],
  tap: () => [voice(1150, 0, 0.03, { ring: true, volume: 0.6, attack: 0.001, release: 0.01, to: 900 })],
  tick: () => [voice(2600, 0, 0.012, { wave: "triangle", ring: true, volume: 0.45, attack: 0.0005, release: 0.004 })],
  pop: () => [voice(380, 0, 0.09, { to: 980, ring: true, volume: 0.8, attack: 0.002, release: 0.02 })],
  success: () => [...struck(n("C6"), 0, 0.45, 0.6), ...struck(n("E6"), 0.08, 0.5, 0.6), ...struck(n("G6"), 0.16, 0.9, 0.65)],
  complete: () => [
    voice(n("C5"), 0, 0.12, { wave: "triangle", volume: 0.55 }),
    voice(n("E5"), 0.11, 0.12, { wave: "triangle", volume: 0.55 }),
    voice(n("G5"), 0.22, 0.12, { wave: "triangle", volume: 0.55 }),
    ...struck(n("C6"), 0.33, 1.2, 0.75),
    ...struck(n("E6"), 0.33, 1.0, 0.35),
  ],
  notify: () => [...struck(n("G5"), 0, 0.5, 0.65), ...struck(n("D6"), 0.13, 0.9, 0.65)],
  error: () => [
    voice(n("E4"), 0, 0.14, { wave: "triangle", volume: 0.7, release: 0.03 }),
    voice(n("C4"), 0.16, 0.26, { wave: "triangle", volume: 0.7, release: 0.08 }),
    voice(n("C3"), 0.16, 0.26, { wave: "sine", volume: 0.35, release: 0.08 }),
  ],
  warning: () => [voice(n("A5"), 0, 0.11, { wave: "triangle", volume: 0.6 }), voice(n("A5"), 0.18, 0.11, { wave: "triangle", volume: 0.6 })],
  alarm: () => {
    const out: SoundVoice[] = [];
    for (let i = 0; i < 4; i++) {
      const at = i * 0.42;
      out.push(voice(n("A5"), at, 0.09, { wave: "square", volume: 0.22 }), voice(n("A5"), at + 0.12, 0.09, { wave: "square", volume: 0.22 }));
      out.push(voice(n("A5"), at, 0.09, { volume: 0.4 }), voice(n("A5"), at + 0.12, 0.09, { volume: 0.4 }));
    }
    return out;
  },
  start: () => [voice(n("C5"), 0, 0.22, { to: n("C6"), volume: 0.55, release: 0.06 }), ...struck(n("C6"), 0.2, 0.5, 0.45)],
  stop: () => [voice(n("C6"), 0, 0.22, { to: n("C5"), volume: 0.55, release: 0.06 }), ...struck(n("C5"), 0.2, 0.5, 0.4)],
};

const num = (v: unknown, fallback: number, min: number, max: number) => {
  const x = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(x) ? Math.min(max, Math.max(min, x)) : fallback;
};

const WAVES = new Set<SoundWave>(["sine", "triangle", "square", "sawtooth"]);

export function soundPreset(name: string): SoundPreset | null {
  const key = name.trim().toLowerCase().replace(/[\s_-]+/gu, "");
  if ((SOUND_PRESETS as readonly string[]).includes(key)) return key as SoundPreset;
  return ALIASES[key] ?? null;
}

function noteVoice(raw: unknown, at: number): SoundVoice | null {
  const o = (typeof raw === "object" && raw !== null ? raw : { note: raw }) as Record<string, unknown>;
  const pitch = o.frequency ?? o.freq ?? o.hz ?? o.note ?? o.pitch;
  const frequency = typeof pitch === "number" ? pitch : typeof pitch === "string" ? (noteFrequency(pitch) ?? Number(pitch)) : NaN;
  if (!Number.isFinite(frequency) || frequency < 20 || frequency > 20_000) return null;
  const toRaw = o.to ?? o.glide;
  const to = typeof toRaw === "number" ? toRaw : typeof toRaw === "string" ? (noteFrequency(toRaw) ?? Number(toRaw)) : NaN;
  const waveRaw = String(o.wave ?? o.type ?? o.shape ?? "sine").toLowerCase();
  const wave = (WAVES.has(waveRaw as SoundWave) ? waveRaw : waveRaw === "saw" ? "sawtooth" : waveRaw === "triangle" || waveRaw === "tri" ? "triangle" : "sine") as SoundWave;
  const duration = num(o.duration ?? o.length, 0.25, 0.005, SOUND_LIMITS.maxSeconds);
  return {
    frequency,
    ...(Number.isFinite(to) && to >= 20 && to <= 20_000 ? { to } : {}),
    at: num(o.at ?? o.delay ?? o.start, at, 0, SOUND_LIMITS.maxSeconds),
    duration,
    wave,
    volume: num(o.volume ?? o.gain, 1, 0, 1),
    attack: num(o.attack, 0.005, 0, duration),
    release: num(o.release ?? o.decay, Math.min(0.08, duration / 3), 0, duration),
    ring: o.ring === true || o.bell === true,
  };
}

export function soundVoices(sound: unknown, options?: unknown): { voices: SoundVoice[]; volume: number; preset: SoundPreset | null } {
  const volume = num((options as { volume?: unknown } | undefined)?.volume, 1, 0, 1);
  let voices: SoundVoice[] = [];
  let preset: SoundPreset | null = null;
  if (typeof sound === "string" && noteFrequency(sound) === null) {
    preset = soundPreset(sound) ?? "chime";
    voices = PRESETS[preset]();
  } else if (Array.isArray(sound)) {
    let at = 0;
    for (const entry of sound.slice(0, SOUND_LIMITS.maxVoices)) {
      if (typeof entry === "string" && noteFrequency(entry) === null) {
        const named = PRESETS[soundPreset(entry) ?? "chime"]().map((v) => ({ ...v, at: v.at + at }));
        voices.push(...named);
        at = Math.max(at, ...named.map((v) => v.at + v.duration));
        continue;
      }
      const v = noteVoice(entry, at);
      if (!v) continue;
      voices.push(v);
      at = Math.max(at, v.at + v.duration);
    }
  } else {
    const v = noteVoice(sound, 0);
    if (v) voices = [v];
  }
  voices = voices.filter((v) => v.at < SOUND_LIMITS.maxSeconds).slice(0, SOUND_LIMITS.maxVoices);
  return { voices, volume, preset };
}

export const soundLength = (voices: readonly SoundVoice[]): number =>
  Math.min(SOUND_LIMITS.maxSeconds, voices.reduce((end, v) => Math.max(end, v.at + v.duration), 0));

const TAU = Math.PI * 2;

export function soundSamples(voices: readonly SoundVoice[], volume = 1, sampleRate = SOUND_SAMPLE_RATE): Float32Array {
  const length = Math.max(1, Math.ceil((soundLength(voices) + 0.01) * sampleRate));
  const out = new Float32Array(length);
  for (const v of voices) {
    const start = Math.floor(v.at * sampleRate);
    const count = Math.min(length - start, Math.ceil(v.duration * sampleRate));
    if (count <= 0) continue;
    const attack = Math.max(1, v.attack * sampleRate);
    const release = Math.max(1, v.release * sampleRate);
    const ringRate = 6.9 / count;
    const glide = v.to !== undefined ? (v.to - v.frequency) / count : 0;
    const level = v.volume * 0.5;
    let phase = 0;
    for (let i = 0; i < count; i++) {
      const freq = v.frequency + glide * i;
      phase += freq / sampleRate;
      phase -= Math.floor(phase);
      let s: number;
      switch (v.wave) {
        case "triangle":
          s = 1 - 4 * Math.abs(phase - 0.5);
          break;
        case "square":
          s = phase < 0.5 ? 0.7 : -0.7;
          break;
        case "sawtooth":
          s = (2 * phase - 1) * 0.7;
          break;
        default:
          s = Math.sin(TAU * phase);
      }
      let env = i < attack ? i / attack : 1;
      if (v.ring) env *= Math.exp(-ringRate * i);
      const left = count - i;
      if (left < release) env *= left / release;
      out[start + i]! += s * env * level;
    }
  }
  let peak = 0;
  for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(out[i]!));
  const gain = (peak > 0.9 ? 0.9 / peak : 1) * volume;
  if (gain !== 1) for (let i = 0; i < length; i++) out[i]! *= gain;
  return out;
}

export function soundWav(samples: Float32Array, sampleRate = SOUND_SAMPLE_RATE): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) bytes[at + i] = s.charCodeAt(i);
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, samples[i]!)) * 32767), true);
  return bytes;
}

export function soundKey(voices: readonly SoundVoice[], volume: number): string {
  const text = JSON.stringify([voices, volume]);
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}

export function soundGate(now: () => number = () => Date.now()) {
  const recent = new Map<string, number[]>();
  const playing: number[] = [];
  return {
    take(viewId: string, seconds: number): boolean {
      const at = now();
      while (playing.length && playing[0]! <= at) playing.shift();
      if (playing.length >= SOUND_LIMITS.concurrent) return false;
      const times = (recent.get(viewId) ?? []).filter((t) => at - t < 1000);
      if (times.length >= SOUND_LIMITS.perSecond) return false;
      times.push(at);
      recent.set(viewId, times);
      playing.push(at + seconds * 1000);
      playing.sort((x, y) => x - y);
      return true;
    },
  };
}
