// Audio plumbing for meeting notes: everything the recorder hands on is 16 kHz mono signed 16-bit
// PCM, the format every transcriber Stella has takes (Phonon, Apple's speech, Stella's own).

export const RATE = 16_000;
export const BYTES_PER_SECOND = RATE * 2;

/** A WAV file of 16 kHz mono 16-bit PCM. */
export const encodeWav = (pcm: Int16Array): Uint8Array => {
  const dataBytes = pcm.byteLength;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[offset + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, BYTES_PER_SECOND, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  out.set(new Uint8Array(pcm.buffer, pcm.byteOffset, dataBytes), 44);
  return out;
};

export type WavPcm = { rate: number; channels: number; samples: Int16Array };

/**
 * The PCM of a 16-bit WAV file (what the macOS and Windows meeting recorders write). A file still
 * being written has a zero or short data size: everything after the header counts.
 */
export const decodeWav = (file: Uint8Array): WavPcm | null => {
  if (file.byteLength < 12) return null;
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const tag = (offset: number) => String.fromCharCode(file[offset]!, file[offset + 1]!, file[offset + 2]!, file[offset + 3]!);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let offset = 12;
  let format: { channels: number; rate: number; bits: number } | null = null;
  while (offset + 8 <= file.byteLength) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      format = { channels: view.getUint16(body + 2, true), rate: view.getUint32(body + 4, true), bits: view.getUint16(body + 14, true) };
    } else if (id === "data") {
      if (!format || format.bits !== 16 || format.channels < 1 || format.rate < 1) return null;
      const end = size > 0 && body + size <= file.byteLength ? body + size : file.byteLength;
      const frames = Math.floor((end - body) / 2);
      const copy = new Int16Array(frames);
      for (let i = 0; i < frames; i++) copy[i] = view.getInt16(body + i * 2, true);
      return { rate: format.rate, channels: format.channels, samples: copy };
    }
    offset = body + size + (size % 2);
  }
  return null;
};

/** Mixes interleaved PCM down to mono and resamples it to 16 kHz (linear, after a box low-pass when shrinking). */
export const toMono16k = ({ rate, channels, samples }: WavPcm): Int16Array => {
  const frames = Math.floor(samples.length / channels);
  const mono = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += samples[f * channels + c]!;
    mono[f] = sum / channels;
  }
  if (rate === RATE) return Int16Array.from(mono, (v) => clamp16(v));
  const ratio = rate / RATE;
  // Averaging over each output step's span keeps what is above 8 kHz from folding back in.
  const span = Math.max(1, Math.floor(ratio));
  const outFrames = Math.floor(frames / ratio);
  const out = new Int16Array(outFrames);
  for (let i = 0; i < outFrames; i++) {
    const pos = i * ratio;
    const base = Math.floor(pos);
    let value: number;
    if (span > 1) {
      let sum = 0;
      let n = 0;
      for (let k = 0; k < span && base + k < frames; k++, n++) sum += mono[base + k]!;
      value = n > 0 ? sum / n : 0;
    } else {
      const frac = pos - base;
      const a = mono[base] ?? 0;
      const b = mono[base + 1] ?? a;
      value = a + (b - a) * frac;
    }
    out[i] = clamp16(value);
  }
  return out;
};

const clamp16 = (value: number): number => Math.max(-32768, Math.min(32767, Math.round(value)));

/** Root mean square of a stretch of samples, in 16-bit units. */
export const rms = (pcm: Int16Array, start = 0, end = pcm.length): number => {
  if (end <= start) return 0;
  let sum = 0;
  for (let i = start; i < end; i++) {
    const v = pcm[i]!;
    sum += v * v;
  }
  return Math.sqrt(sum / (end - start));
};
