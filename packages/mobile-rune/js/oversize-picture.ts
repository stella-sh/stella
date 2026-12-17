// Pictures too long for the engine to draw. The engine refuses any picture over 8,192 px on a side
// (rune-image MAX_SIDE) and leaves its place empty: a full-page screenshot (1290 × 9384) is one.
// Their size is read from the file's first bytes. The file viewer shows them in a page that fits
// their short side and scrolls the long one (desktop-rune ui/shell/display/media-tab/
// PhoneLargePicture.tsx), and a chat card or a Files tile draws a copy the phone makes small enough
// (`media.thumbnail`: ImageIO on iOS, BitmapFactory on Android).
import { naturalImageSize } from "../../desktop-rune/host/platform/encoded-image-size";
import { phoneRequest } from "../ui/native/app";

type Size = { width: number; height: number };

/** rune-image's MAX_SIDE. */
export const ENGINE_MAX_SIDE = 8192;
/** Where a picture's size is: a JPEG's can sit past a large EXIF block. */
const HEADER_BYTES = [16 * 1024, 256 * 1024];
/** The longest side of a small copy, in points: under the engine's limit at any screen scale. */
const MAX_COPY_PT = 2000;
const MAX_SIZES = 256;

/** By file: the files these name never change (each is named by its Drive version, or made once). */
const sizes = new Map<string, Size | null>();

/** `path`'s size when it is a picture too long for the engine to draw; null for every other (or an unreadable) file. */
export function oversizePicture(path: string): Size | null {
  const known = sizes.get(path);
  if (known !== undefined) return known;
  let size: Size | null = null;
  for (const bytes of HEADER_BYTES) {
    const head = __native.readFileRange(path, 0, bytes);
    if (!head || head.byteLength === 0) return null;
    size = naturalImageSize(head);
    if (size || head.byteLength < bytes) break;
  }
  const over = size && Math.max(size.width, size.height) > ENGINE_MAX_SIDE ? size : null;
  sizes.set(path, over);
  if (sizes.size > MAX_SIZES) sizes.delete(sizes.keys().next().value!);
  return over;
}

/**
 * A JPEG of the picture at `path` (of `size`) the engine can draw, written to `out`, whose short side
 * fills `shortPt` points (a tile's or card's width): its long side stays under the engine's limit.
 * `token`: whose files these are (DeviceFilesGate). Null when the phone couldn't make one.
 */
export async function smallPictureCopy(path: string, size: Size, out: string, shortPt: number, token: string): Promise<string | null> {
  const tall = size.height >= size.width;
  const ratio = Math.max(size.width, size.height) / Math.max(1, Math.min(size.width, size.height));
  const longPt = Math.min(MAX_COPY_PT, Math.max(shortPt, shortPt * ratio));
  const box = tall ? { width: Math.min(shortPt, longPt), height: longPt } : { width: longPt, height: Math.min(shortPt, longPt) };
  try {
    const made = await phoneRequest<{ path: string }>("media.thumbnail", { path, out, token, ...box });
    return made.path || null;
  } catch {
    return null;
  }
}

const PAGE_NAME = ".large-picture.html";
/** Pages written this run, by file: each is written again when it isn't (an account's files going takes it, and the caches' clearing). */
const written = new Map<string, string>();

/**
 * The file viewer's page for a picture too long to draw (desktop-rune ui/shell/display/media-tab/
 * PhoneLargePicture.tsx), written beside `path` (a page loaded from a file reads only its own folder),
 * as a `file://` address; null when it can't be written. Hidden by its dot: the caches' sweeps leave it.
 */
export function largePicturePage(path: string, html: string): string | null {
  const page = `${path.slice(0, path.lastIndexOf("/"))}/${PAGE_NAME}`;
  if (written.get(page) !== html || __native.fileSize(page) <= 0) {
    if (!__native.writeFile(page, html)) return null;
    written.set(page, html);
  }
  return `file://${encodeURI(page)}`;
}
