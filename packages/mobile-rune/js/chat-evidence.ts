// The phone's `chatEvidence.driveCards`: the preview cards a reply's Drive pictures, videos, recordings and
// pages get under the message (desktop-ui's use-drive-evidence-cards asks for them), which a
// computer makes in Electron (desktop/electron/services/chat-evidence-service.ts) and the RN app
// with its own previews (lib/chat-evidence-previews). Without them the phone showed only pages as
// cards and every picture and video as a pill inside the bubble.
//
// A picture is the file itself, kept on disk (the engine decodes it at the size the card draws);
// a page is the backend's preview image; a video is a frame the app takes natively from the
// file's link (`media.videoPoster`); a recording is its waveform (`media.audioPeaks`). Each card is kept per Drive version, in memory and on disk,
// so a chat scrolled back to or opened again shows its cards at once.
//
// Each card is kept under whose Drive the file is in (`scope`: the account's, or a paired computer's)
// as well as its path and version, so two Drives with a file at the same path never share a card. A
// paired computer's file is read only from that computer over the device link, at exactly the version
// its `drive.fileUrl` named (its URL is that computer's own loopback): never from the account's Drive.
// A card that can't be made so (a paired computer's video, which would need the whole file first) is
// left out, and the file stays a link in the bubble.

import type { DriveEvidenceSource, EvidenceCard } from "@stella/contracts/chat-evidence";
import { evidenceSourceKind, formatByteSize, formatDuration, humanTitleFor } from "@stella/contracts/chat-evidence-naming";
import { driveLinkTarget } from "@stella/contracts/cloud-world-paths";
import { isHtmlPagePath } from "@stella/contracts/page-preview";
import { remoteConversations } from "@stella/contracts/remote-conversations";
import type { PagePreviewShape } from "@stella/contracts/page-preview";
import { backendClient } from "@/platform/backend/backend-client";
import { phoneRequest } from "../ui/native/app";
import { EVIDENCE_PEAK_COUNT, EVIDENCE_TILE_HEIGHT, EVIDENCE_TILE_WIDTH } from "@stella/contracts/chat-evidence";
import { deviceFilesCurrent, deviceFilesGeneration, deviceFilesToken } from "@/features/workspace-display/device-files-generation";
import { oversizePicture, smallPictureCopy } from "./oversize-picture";

const IMAGE_MAX_BYTES = 16 * 1024 * 1024;
/** packages/mobile's chat-evidence-previews: a recording up to this size gets its waveform. */
const AUDIO_MAX_BYTES = 48 * 1024 * 1024;
const CONCURRENCY = 3;
const MAX_KEPT = 400;
const SAVE_AFTER_MS = 1_500;
/** 2: keys name whose Drive the file is in; cards kept under 1 (path and version alone) are dropped. */
const INDEX_VERSION = 2;

const folder = () => `${__native.env.caches}/chat-evidence`;
const indexPath = () => `${folder()}/index.json`;

/**
 * `file`: the card's picture in the cache folder (an audio card keeps its waveform in the index, with none).
 * `full`: the picture itself, when it is too long for the engine to draw and the card draws a small copy of it (`file`).
 */
type Kept = Omit<EvidenceCard, "thumbnail"> & { file?: string; full?: string };
/** A card as made: `picture` is the file itself when the card draws a small copy of it. */
type Made = EvidenceCard & { picture?: string };
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

let kept: Map<string, Kept> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const inFlight = new Map<string, Promise<EvidenceCard | null>>();
/**
 * Cards being made: the stop for their downloads, and the files each may write (or have the phone
 * write). Stopped when the account's files go (forgetChatEvidence); what they named is kept by the sweep.
 */
const downloads = new Map<AbortController, Set<string>>();

const keptCards = (): Map<string, Kept> => {
  if (kept) return kept;
  kept = new Map();
  try {
    const parsed = JSON.parse(__native.readText(indexPath()) ?? "{}") as { version?: number; entries?: [string, Kept][] };
    if (parsed.version === INDEX_VERSION && Array.isArray(parsed.entries)) for (const [key, card] of parsed.entries) kept.set(key, card);
    else if (Array.isArray(parsed.entries)) {
      // An older index's cards aren't scoped to a Drive: their pictures go, and the index with them.
      for (const [, card] of parsed.entries) if (card?.file) __native.removeFile(`${folder()}/${card.file.slice(card.file.lastIndexOf("/") + 1)}`);
      __native.removeFile(indexPath());
    }
  } catch {}
  return kept;
};

const save = () => {
  saveTimer = null;
  __native.writeFile(indexPath(), JSON.stringify({ version: INDEX_VERSION, entries: [...keptCards()] }));
};

const keep = (key: string, card: Made) => {
  const cards = keptCards();
  const { thumbnail, picture, ...rest } = card;
  if (!thumbnail && !card.peaks) return;
  cards.delete(key);
  cards.set(key, thumbnail ? { ...rest, file: nameOf(thumbnail), ...(picture ? { full: nameOf(picture) } : {}) } : rest);
  while (cards.size > MAX_KEPT) {
    const [oldest, card] = cards.entries().next().value as [string, Kept];
    cards.delete(oldest);
    if (card.file) __native.removeFile(`${folder()}/${card.file}`);
    if (card.full) __native.removeFile(`${folder()}/${card.full}`);
  }
  saveTimer ??= setTimeout(save, SAVE_AFTER_MS);
};

const restored = (card: Kept): EvidenceCard | null => {
  if (!card.file) return card.peaks ? card : null;
  const path = `${folder()}/${card.file}`;
  const { file: _file, full: _full, ...rest } = card;
  if (__native.fileSize(path) <= 0) return null;
  // Kept before cards drew a small copy of a picture too long for the engine to draw: made again.
  if (card.kind === "image" && !card.full && oversizePicture(path)) return null;
  return { ...rest, thumbnail: path };
};

const digestOf = (key: string) => {
  const digest = __native.digest("SHA-256", new TextEncoder().encode(key));
  let hex = "";
  for (let i = 0; i < 12; i++) hex += digest[i]!.toString(16).padStart(2, "0");
  return hex;
};

const namedFile = (key: string, extension: string) => `${folder()}/${digestOf(key)}.${extension}`;

/** A recording's waveform and length from the engine (`media.audio`, rune-audio), or null for what it can't decode. */
const enginePeaks = async (path: string): Promise<{ peaks: number[]; durationMs: number } | null> => {
  const decoded = await stella.engine.media.audio(path, { peaks: EVIDENCE_PEAK_COUNT }).catch(() => null);
  if (!decoded?.peaks?.length) return null;
  return { peaks: decoded.peaks, durationMs: Math.round(decoded.duration * 1000) };
};

const download = async (url: string, out: string, maxBytes: number, signal: AbortSignal, started: number): Promise<boolean> => {
  const response = await fetch(url, { signal });
  if (!response.ok) return false;
  const bytes = new Uint8Array(await response.arrayBuffer());
  // Never once the account the card was asked for has gone.
  return bytes.byteLength > 0 && bytes.byteLength <= maxBytes && deviceFilesCurrent(started) && __native.writeFile(out, bytes);
};

/**
 * A paired computer's file (or that page's preview), read over the device link at exactly `version`
 * (every chunk must name it) into `out`; nothing over `maxBytes` is kept.
 */
const readFromComputer = async (
  owner: string,
  drivePath: string,
  version: string,
  out: string,
  maxBytes: number,
  started: number,
  preview?: PagePreviewShape,
): Promise<boolean> => {
  const read = remoteConversations()?.readDrive;
  if (!read || !version) return false;
  const parts: Uint8Array[] = [];
  let size = 0;
  await read(owner, drivePath, (bytes) => {
    size += bytes.length;
    if (size > maxBytes) throw new Error("That file is too large for a card.");
    parts.push(bytes);
  }, { version, ...(preview ? { preview } : {}) });
  if (size === 0 || !deviceFilesCurrent(started)) return false;
  const all = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return __native.writeFile(out, all);
};

const extensionOf = (path: string) => {
  const dot = path.lastIndexOf(".");
  return dot > path.lastIndexOf("/") ? path.slice(dot + 1).toLowerCase() : "img";
};

const build = async (key: string, file: DriveEvidenceSource, signal: AbortSignal, started: number, outs: Set<string>): Promise<Made | null> => {
  // Named by the account generation too, so a stale card's clean-up never removes a newer card's picture.
  const fileName = (cardKey: string, extension: string) => {
    const out = namedFile(`${cardKey}\u0000${started}`, extension);
    outs.add(out);
    return out;
  };
  const kind = evidenceSourceKind(file.drivePath, false);
  const owner = file.owner ?? null;
  // The file's bytes, from its own Drive only: a paired computer's over the link, the account's from its signed link.
  const fetchFile = (out: string, maxBytes: number) =>
    owner ? readFromComputer(owner, file.drivePath, file.version, out, maxBytes, started) : download(file.url, out, maxBytes, signal, started);
  const base = {
    id: `drive:${digestOf(key)}`,
    title: humanTitleFor(file.drivePath, kind),
    sourcePaths: [driveLinkTarget(file.drivePath)],
    byteSize: file.sizeBytes,
  };
  if (kind === "image") {
    if (file.sizeBytes > IMAGE_MAX_BYTES) return null;
    const out = fileName(key, extensionOf(file.drivePath));
    if (!(await fetchFile(out, IMAGE_MAX_BYTES))) return null;
    // Too long for the engine to draw (a full-page screenshot): the card draws a copy small enough, the viewer the file.
    const over = oversizePicture(out);
    const small = over ? await smallPictureCopy(out, over, fileName(key, "card.jpg"), EVIDENCE_TILE_WIDTH.image, deviceFilesToken(started)) : null;
    // One the phone can't make smaller either has no card (it would be black): it stays a link in the bubble.
    if (over && !small) return null;
    return { ...base, kind: "image", thumbnail: small ?? out, ...(small ? { picture: out } : {}), subtitle: formatByteSize(file.sizeBytes) };
  }
  if (kind === "page" && isHtmlPagePath(file.drivePath)) {
    // The preview comes from the same Drive as the file, of the same version, or there is no card.
    const drive = owner ? (remoteConversations()?.drive?.(owner) ?? null) : backendClient;
    if (!drive) return null;
    const preview = await drive.call("drive.pagePreview", { path: file.drivePath });
    if (!preview.version || preview.version !== file.version || preview.path !== file.drivePath) return null;
    const out = fileName(key, "jpg");
    const fetched = owner
      ? await readFromComputer(owner, preview.path, preview.version, out, IMAGE_MAX_BYTES, started, "card")
      : await download(preview.url, out, IMAGE_MAX_BYTES, signal, started);
    if (!fetched) return null;
    return { ...base, kind: "page", thumbnail: out, subtitle: formatByteSize(file.sizeBytes) };
  }
  const recording = async (): Promise<Made | null> => {
    // The recording's waveform (RN's extractPreviewBars), read from a copy that is dropped after.
    if (file.sizeBytes > AUDIO_MAX_BYTES) return null;
    const source = fileName(key, `src.${extensionOf(file.drivePath)}`);
    if (!(await fetchFile(source, AUDIO_MAX_BYTES))) return null;
    try {
      // Rune's own decoders first (every format, Ogg and WebM included, which AVFoundation can't read); the app's for the rest.
      const { peaks, durationMs } = (await enginePeaks(source)) ?? (await phoneRequest<{ peaks: number[]; durationMs: number }>("media.audioPeaks", { path: source, count: EVIDENCE_PEAK_COUNT }));
      if (peaks.length === 0) return null;
      return { ...base, title: humanTitleFor(file.drivePath, "audio"), kind: "audio", peaks, ...(durationMs > 0 ? { durationMs, subtitle: formatDuration(durationMs) } : {}) };
    } finally {
      __native.removeFile(source);
    }
  };
  if (kind === "audio") return recording();
  if (kind === "video") {
    // A WebM or Matroska file with no picture the phone can show is a recording (a browser's voice note): its waveform.
    const matroska = /\.(webm|mkv)$/i.test(file.drivePath);
    // Streamed from its signed link; a paired computer's video has none this phone can reach.
    if (owner) return matroska ? recording() : null;
    const poster = await phoneRequest<{ path: string; durationMs: number }>("media.videoPoster", {
      url: file.url,
      out: fileName(key, "jpg"),
      // The phone writes the poster only while that account's files are current (DeviceFilesGate).
      token: deviceFilesToken(started),
      width: EVIDENCE_TILE_WIDTH.video,
      height: EVIDENCE_TILE_HEIGHT,
    }).catch((error: unknown) => {
      if (matroska) return null;
      throw error;
    });
    if (!poster) return recording();
    return {
      ...base,
      kind: "video",
      thumbnail: poster.path,
      ...(poster.durationMs > 0 ? { durationMs: poster.durationMs, subtitle: formatDuration(poster.durationMs) } : {}),
    };
  }
  return null;
};

let running = 0;
const waiting: (() => void)[] = [];
const limited = async <T>(work: () => Promise<T>): Promise<T> => {
  if (running >= CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve));
  running += 1;
  try {
    return await work();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
};

/** `started`: the generation the card was asked for under (its chat's lookup began then). */
const cardFor = (file: DriveEvidenceSource, started: number): Promise<EvidenceCard | null> => {
  if (!deviceFilesCurrent(started)) return Promise.resolve(null);
  // Only a file whose Drive and version are named gets a card, and a paired computer's only as that computer's.
  if (!file.scope || !file.version) return Promise.resolve(null);
  if (file.owner !== undefined && file.scope !== `computer:${file.owner}`) return Promise.resolve(null);
  const key = `${file.scope}\u0000${file.drivePath}\u0000${file.version}`;
  const known = keptCards().get(key);
  const card = known && restored(known);
  if (card) return Promise.resolve(card);
  const pending = inFlight.get(key);
  if (pending) return pending;
  // A card that finishes after its account has gone (a sign-out, another account signing in) is
  // neither kept nor shown, and what it wrote is removed: device-files-generation.
  const controller = new AbortController();
  const outs = new Set<string>();
  downloads.set(controller, outs);
  const work: Promise<EvidenceCard | null> = limited(() => (deviceFilesCurrent(started) ? build(key, file, controller.signal, started, outs) : Promise.resolve(null)))
    .catch(() => null)
    .then((made) => {
      if (!deviceFilesCurrent(started)) {
        for (const out of outs) __native.removeFile(out);
        return null;
      }
      if (!made) return null;
      keep(key, made);
      const { picture: _picture, ...card } = made;
      return card;
    })
    .finally(() => {
      downloads.delete(controller);
      if (inFlight.get(key) === work) inFlight.delete(key);
    });
  inFlight.set(key, work);
  return work;
};

/**
 * Leaving an account or server (ui/servers/account-files.ts, after `retireDeviceFiles`): the cards'
 * pictures of its Drive go from the phone, and cards still being made keep nothing.
 */
export const forgetChatEvidence = (): void => {
  for (const controller of downloads.keys()) controller.abort();
  downloads.clear();
  inFlight.clear();
  keptCards().clear();
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  for (const name of __native.listFiles?.(folder()) ?? []) __native.removeFile(`${folder()}/${name}`);
};

/**
 * Once the phone's native writers have retired the old account's token (account-files.ts): any
 * poster one of them committed for it before then, which no kept card or card of today names, goes.
 */
export const sweepChatEvidence = (): void => {
  const keep = new Set<string>(["index.json"]);
  for (const card of keptCards().values()) {
    if (card.file) keep.add(card.file);
    if (card.full) keep.add(card.full);
  }
  for (const outs of downloads.values()) for (const out of outs) keep.add(out.slice(out.lastIndexOf("/") + 1));
  for (const name of __native.listFiles?.(folder()) ?? []) if (!keep.has(name) && !name.startsWith(".")) __native.removeFile(`${folder()}/${name}`);
};

/**
 * The picture a chat card keeps for a Drive picture (the file itself): of `version`, or with none
 * the newest kept, from the account's Drive or (`owner`) that paired computer's. The phone viewer
 * draws it while (or instead of) fetching the file again (ui/phone/viewer-pictures.ts). `drawn`: the
 * picture the card drew instead (a small copy of one too long for the engine to draw).
 */
export const keptChatPicture = (drivePath: string, version: string | null, owner: string | null, drawn = false): string | null => {
  let found: string | null = null;
  for (const [key, card] of keptCards()) {
    if (card.kind !== "image" || !card.file) continue;
    const [scope, path, kept] = key.split("\u0000");
    if (path !== drivePath || (version !== null && kept !== version)) continue;
    if (owner ? scope !== `computer:${owner}` : scope?.startsWith("computer:")) continue;
    const file = `${folder()}/${(drawn ? null : card.full) ?? card.file}`;
    if (__native.fileSize(file) > 0) found = file;
    if (version !== null && found) return found;
  }
  return found;
};
export const phoneChatEvidence = {
  /** `generation`: when the chat's lookup of these files began; cards asked for an account that has since gone are none. */
  async driveCards(files: DriveEvidenceSource[], options?: { generation?: number }): Promise<EvidenceCard[]> {
    const started = options?.generation ?? deviceFilesGeneration();
    const unique = files.filter((file, index) => files.findIndex((other) => other.drivePath === file.drivePath) === index);
    const cards = await Promise.all(unique.map((file) => cardFor(file, started)));
    return cards.filter((card): card is EvidenceCard => card !== null);
  },
};
