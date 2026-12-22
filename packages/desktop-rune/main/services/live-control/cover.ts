import { crc32, deflateSync, inflateSync } from 'node:zlib';
import type { LiveRect } from '@stella/contracts/desktop/live-control';

/** Covers a little past the edges: a frame can sit a point or two inside what is drawn. */
const PAD = 3;

/**
 * A window's picture (PNG) with these places painted over, or null when that can't be done for certain: no picture is
 * better than one with a password in it. Places and window are in screen points; the picture shows exactly the window.
 */
export async function coverPlaces(png: Uint8Array, places: LiveRect[], window: LiveRect): Promise<Uint8Array | null> {
  if (window.width <= 0 || window.height <= 0) return null;
  // Uncompressed 8-bit PNG is as close to plain pixels as the decoder hands out.
  const flat = Buffer.from(await new Bun.Image(png).png({ compressionLevel: 0 }).bytes());
  const width = flat.readUInt32BE(16);
  const height = flat.readUInt32BE(20);
  const size = flat[25] === 6 ? 4 : flat[25] === 2 ? 3 : 0;
  if (flat[24] !== 8 || !size || flat[28] !== 0) return null;
  const parts: Buffer[] = [];
  for (let at = 8; at + 12 <= flat.length; at += 12 + flat.readUInt32BE(at)) {
    if (flat.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(flat.subarray(at + 8, at + 8 + flat.readUInt32BE(at)));
  }
  const rows = inflateSync(Buffer.concat(parts));
  const stride = width * size + 1;
  if (rows.length !== stride * height) return null;
  for (let y = 0; y < height; y++) if (rows[y * stride] !== 0) return null;

  const across = width / window.width;
  const down = height / window.height;
  const grey = Buffer.from([0x80, 0x80, 0x80, 0xff]).subarray(0, size);
  for (const place of places) {
    const left = Math.max(0, Math.floor((place.x - window.x - PAD) * across));
    const right = Math.min(width, Math.ceil((place.x + place.width - window.x + PAD) * across));
    const top = Math.max(0, Math.floor((place.y - window.y - PAD) * down));
    const bottom = Math.min(height, Math.ceil((place.y + place.height - window.y + PAD) * down));
    for (let y = top; y < bottom && right > left; y++) rows.fill(grey, y * stride + 1 + left * size, y * stride + 1 + right * size);
  }

  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    out.set(data, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  return Buffer.concat([flat.subarray(0, 33), chunk('IDAT', deflateSync(rows, { level: 0 })), chunk('IEND', new Uint8Array())]);
}