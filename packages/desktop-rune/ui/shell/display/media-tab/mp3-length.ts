// An MP3 tells its length through a Xing/Info (or VBRI) frame at its start; without one GStreamer learns it only after
// it has played a while, and the engine's player (Rune on Linux) takes the clip for 0 s long: 0:00 / -0:00, and play
// ends the moment it starts. `withMp3Length` counts the frames and puts in the Info frame LAME writes, so the copy's
// length is known as soon as it opens. Only MPEG Layer III; anything it can't walk from end to end is left as it is.

const BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

type Frame = { length: number; mpeg1: boolean; mono: boolean; rate: number; bitrate: number; header: number };

function frameAt(b: Uint8Array, i: number): Frame | null {
  if (i + 4 > b.length || b[i] !== 0xff || (b[i + 1]! & 0xe0) !== 0xe0) return null;
  const version = (b[i + 1]! >> 3) & 3;
  const layer = (b[i + 1]! >> 1) & 3;
  const bitrateIndex = b[i + 2]! >> 4;
  const rateIndex = (b[i + 2]! >> 2) & 3;
  if (version === 1 || layer !== 1 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
  const mpeg1 = version === 3;
  const bitrate = (mpeg1 ? BITRATES_V1_L3 : BITRATES_V2_L3)[bitrateIndex]!;
  const rate = RATES[version]![rateIndex]!;
  const padding = (b[i + 2]! >> 1) & 1;
  const length = Math.floor(((mpeg1 ? 144 : 72) * bitrate * 1000) / rate) + padding;
  const header = ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0;
  return { length, mpeg1, mono: b[i + 3]! >> 6 === 3, rate, bitrate, header };
}

/** Where the Xing/Info tag sits in a frame: after the header and the side information (GStreamer and LAME count no CRC). */
const tagOffset = (f: Frame) => 4 + (f.mpeg1 ? (f.mono ? 17 : 32) : f.mono ? 9 : 17);

const ascii = (b: Uint8Array, i: number, s: string) => [...s].every((c, k) => b[i + k] === c.charCodeAt(0));

/** Past an ID3v2 tag at the start, if there is one. */
function audioStart(b: Uint8Array): number {
  if (b.length < 10 || !ascii(b, 0, "ID3")) return 0;
  const size = ((b[6]! & 0x7f) << 21) | ((b[7]! & 0x7f) << 14) | ((b[8]! & 0x7f) << 7) | (b[9]! & 0x7f);
  return 10 + size + (b[5]! & 0x10 ? 10 : 0);
}

/** Whether these bytes start like an MP3 (an ID3v2 tag or two MPEG Layer III frames in a row). */
export function looksLikeMp3(b: Uint8Array): boolean {
  if (b.length >= 3 && ascii(b, 0, "ID3")) return true;
  const f = frameAt(b, 0);
  return f !== null && frameAt(b, f.length) !== null;
}

/** The MP3 with an Info frame giving its length, or null when it has one already or can't be read through. */
export function withMp3Length(b: Uint8Array): Uint8Array | null {
  let start = audioStart(b);
  // A little junk between the tag and the first frame happens; two frames in a row is where the audio starts.
  const searchEnd = Math.min(b.length, start + 64 * 1024);
  while (start < searchEnd) {
    const f = frameAt(b, start);
    if (f && frameAt(b, start + f.length)) break;
    start += 1;
  }
  const first = frameAt(b, start);
  if (!first) return null;
  const at = start + tagOffset(first);
  if ([at, at + 2].some((k) => ascii(b, k, "Xing") || ascii(b, k, "Info")) || ascii(b, start + 36, "VBRI")) return null;
  let frames = 0;
  let i = start;
  let varies = false;
  for (;;) {
    const f = frameAt(b, i);
    if (!f || i + f.length > b.length || f.rate !== first.rate || f.mpeg1 !== first.mpeg1) break;
    if (f.bitrate !== first.bitrate) varies = true;
    frames += 1;
    i += f.length;
  }
  // What follows the last frame is an ID3v1 or APE tag, or a cut-off frame; more than that and the walk lost its way.
  if (frames < 2 || b.length - i > Math.max(4096, (b.length - start) / 50)) return null;
  // The Info frame: the first frame's header (no padding; CRC as the stream has it, since a parser takes a frame whose
  // header differs from the next ones for noise) at a bitrate whose frame holds the tag, and silence.
  const need = tagOffset(first) + 16;
  const table = first.mpeg1 ? BITRATES_V1_L3 : BITRATES_V2_L3;
  let index = (first.header >> 12) & 0xf;
  const lengthAt = (k: number) => Math.floor(((first.mpeg1 ? 144 : 72) * table[k]! * 1000) / first.rate);
  while (index < 14 && lengthAt(index) < need) index += 1;
  const length = lengthAt(index);
  if (length < need) return null;
  const tag = new Uint8Array(length);
  const header = ((first.header & 0xffff0fff & ~0x00000200) | (index << 12)) >>> 0;
  const view = new DataView(tag.buffer);
  view.setUint32(0, header);
  const t = tagOffset(first);
  tag.set([...(varies ? "Xing" : "Info")].map((c) => c.charCodeAt(0)), t);
  view.setUint32(t + 4, 0x3); // frames and bytes
  view.setUint32(t + 8, frames);
  view.setUint32(t + 12, i - start + length);
  const out = new Uint8Array(b.length + length);
  out.set(b.subarray(0, start), 0);
  out.set(tag, start);
  out.set(b.subarray(start), start + length);
  return out;
}