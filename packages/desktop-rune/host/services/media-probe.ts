// The offscreen media probe. main/services/offscreen-media-probe.ts plays the clip
// in a hidden page from `stella-media:`; WebKitGTK's media player takes no custom scheme,
// so the engine reads the clip with Rune's own decoder (the one its `<video>` plays with) and
// that page stays the fallback for what that decoder doesn't open. Audio the player can't read (Ogg and WebM
// on macOS; whatever codecs Media Foundation or GStreamer lack) is measured by Rune's audio decoders
// (`media.audio`, rune-audio) before the page is asked.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { engine } from "../bridge";
import { pageMediaDurationMs, pageVideoPoster } from "../../main/services/offscreen-media-probe.ts";


let posters = 0;

export const offscreenVideoPoster = async (
  filePath: string,
  boxWidth: number,
  boxHeight: number,
): Promise<string | null> => {
  const out = path.join(os.tmpdir(), `stella-rune-poster-${process.pid}-${(posters += 1)}.jpg`);
  try {
    const probed = await engine.media.probe(filePath, { width: Math.round(boxWidth), height: Math.round(boxHeight), out });
    if (probed.poster) return `data:image/jpeg;base64,${(await fs.readFile(probed.poster)).toString("base64")}`;
  } catch {
    // Rune's decoder can't open it: the page may.
  } finally {
    await fs.rm(out, { force: true });
  }
  return await pageVideoPoster(filePath, boxWidth, boxHeight);
};

export const offscreenMediaDurationMs = async (filePath: string): Promise<number | null> => {
  const probed = await engine.media.probe(filePath).catch(() => null);
  let ms = probed && Number.isFinite(probed.duration) ? Math.round(probed.duration * 1000) : 0;
  if (ms <= 0 && !probed?.size) {
    const decoded = await engine.media.audio(filePath).catch(() => null);
    ms = decoded && Number.isFinite(decoded.duration) ? Math.round(decoded.duration * 1000) : 0;
  }
  return ms > 0 ? ms : await pageMediaDurationMs(filePath);
};

/** A clip's loudness in `count` slices and its length, read by Rune's audio decoders; null for what they can't decode. */
export const engineAudioPeaks = async (
  filePath: string,
  count: number,
): Promise<{ peaks: number[]; durationMs: number | null } | null> => {
  const decoded = await engine.media.audio(filePath, { peaks: count }).catch(() => null);
  if (!decoded?.peaks?.length) return null;
  const ms = Math.round(decoded.duration * 1000);
  return { peaks: decoded.peaks, durationMs: ms > 0 ? ms : null };
};
