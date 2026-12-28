/** A causal endpoint clock for an open Windows microphone (16 kHz mono).
 * A noise gate can switch between digital zero and a very loud breath. Neither the
 * level above that floor nor a percentile of the entire recording identifies voice.
 * Look for repeated glottal pulses instead. Only the clock uses this signal; the
 * recognizer always gets the original samples, including unvoiced consonants. */
export function liveSpeechClock() {
  const frame = 160; // 20 ms at 8 kHz
  const samples = new Float32Array(frame * 2);
  let count = 0;
  let previous = 0;
  let total = 0;
  let end = -1;
  let spoken = 0;
  let recent = 0;

  const voiced = () => {
    let power = 0;
    for (let i = frame; i < samples.length; i++) power += samples[i]! ** 2;
    if (power < frame * 32 ** 2) return false;
    // Normalized autocorrelation across pitches from 70 to 400 Hz. Unlike an
    // energy threshold this still works when the next utterance is much softer.
    for (let lag = 20; lag <= 114; lag++) {
      let cross = 0;
      let delayed = 0;
      for (let i = frame; i < samples.length; i++) {
        const sample = samples[i - lag]!;
        cross += samples[i]! * sample;
        delayed += sample * sample;
      }
      if (cross > 0 && cross * cross > 0.36 * power * delayed) return true;
    }
    return false;
  };

  return {
    push(pcm: Int16Array) {
      for (const sample of pcm) {
        // Average adjacent samples, then pre-emphasize to suppress air rumble.
        if (total++ % 2 === 0) {
          samples[frame + count] = sample;
          continue;
        }
        const next = (samples[frame + count]! + sample) / 2;
        samples[frame + count++] = next - 0.9 * previous;
        previous = next;
        if (count < frame) continue;
        count = 0;
        const pulse = voiced();
        samples.copyWithin(0, frame);
        recent = ((recent << 1) | Number(pulse)) & 31;
        if (!pulse) continue;
        const now = total / 16;
        const continuing = end >= 0 && now - end <= 240;
        // Require three voiced frames in 100 ms at onset. Bridge short gaps
        // inside a word, never revisit or subtract already counted speech.
        const rest = recent & (recent - 1);
        if (!continuing && !(rest & (rest - 1))) continue;
        spoken += continuing ? now - end : 120;
        end = now;
      }
    },
    get audioMs() { return total / 16; },
    speechMs: () => spoken,
    lastSpeechEndMs: () => end,
  };
}