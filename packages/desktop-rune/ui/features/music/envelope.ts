/** A song's energy over time (engine `media.analyze`): `hz` frames a second, each band 0–1. */
export type MusicEnvelope = { hz: number; level: Float32Array; low: Float32Array; high: Float32Array };

export type MusicEnergy = { level: number; low: number; high: number };

const SILENT: MusicEnergy = { level: 0, low: 0, high: 0 };

const toBand = (values: readonly number[]): Float32Array => {
  const band = new Float32Array(values.length);
  for (let i = 0; i < values.length; i += 1) band[i] = (values[i] ?? 0) / 255;
  return band;
};

/** Reads a local song's energy, or null where the engine can't (an older engine, the web build). */
export const analyzeSong = async (path: string): Promise<MusicEnvelope | null> => {
  const analyze = (globalThis as { stella?: { engine?: { media?: { analyze?: (path: string, hz?: number) => Promise<{ hz: number; level: number[]; low: number[]; high: number[] }> } } } }).stella?.engine?.media?.analyze;
  if (!analyze) return null;
  try {
    const raw = await analyze(path, 30);
    if (!raw || !Array.isArray(raw.level) || raw.level.length === 0) return null;
    return { hz: raw.hz, level: toBand(raw.level), low: toBand(raw.low), high: toBand(raw.high) };
  } catch {
    return null;
  }
};

const sample = (band: Float32Array, at: number): number => {
  if (band.length === 0) return 0;
  const i = Math.max(0, Math.min(band.length - 1, at));
  const lo = Math.floor(i);
  const hi = Math.min(band.length - 1, lo + 1);
  return band[lo]! + (band[hi]! - band[lo]!) * (i - lo);
};

/** The song's energy at `time` seconds, smoothed over a few frames so it reads as motion, not flicker. */
export const energyAt = (envelope: MusicEnvelope | null, time: number): MusicEnergy => {
  if (!envelope) return SILENT;
  const at = time * envelope.hz;
  const smooth = (band: Float32Array) => (sample(band, at - 1) + 2 * sample(band, at) + sample(band, at + 1)) / 4;
  return { level: smooth(envelope.level), low: smooth(envelope.low), high: smooth(envelope.high) };
};

/**
 * Stand-in energy when a song couldn't be analysed: a slow, even swell at a plausible tempo, so the
 * field still breathes with playback without pretending to follow beats it can't hear.
 */
export const breathingAt = (time: number): MusicEnergy => {
  const swell = 0.5 + 0.5 * Math.sin(time * 0.9);
  const pulse = 0.5 + 0.5 * Math.sin(time * Math.PI * 2 * (100 / 60));
  return { level: 0.35 + 0.2 * swell, low: 0.25 + 0.15 * pulse * swell, high: 0.2 + 0.1 * swell };
};
