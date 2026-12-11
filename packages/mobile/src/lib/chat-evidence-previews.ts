import { Directory, File, Paths } from "expo-file-system";
import { Image } from "expo-image";
import * as VideoThumbnails from "expo-video-thumbnails";
import { extractPreviewBars } from "@siteed/audio-studio";
import { driveLinkPath } from "@stella/contracts/cloud-world-paths";
import { EVIDENCE_PEAK_COUNT } from "@stella/contracts/chat-evidence";
import {
  EVIDENCE_THUMBNAIL_CONTENT_TYPE,
  EVIDENCE_THUMBNAIL_MAX_BYTES,
  evidenceThumbnailDrivePath,
  isEvidenceThumbnailSource,
} from "@stella/contracts/chat-evidence-thumbnails";
import type { EvidenceSourceKind } from "@stella/contracts/chat-evidence-naming";
import {
  isHtmlPagePath,
  PAGE_PREVIEW_MAX_BYTES,
  type PagePreviewShape,
} from "@stella/contracts/page-preview";
import { BackendRequestError } from "@stella/contracts/backend/client";
import { getBackendClient } from "./backend";
import { resolveCloudDriveFile } from "./use-cloud-drive-file-uri";
import { driveFileVersions } from "./drive-file-versions";
import { downloadFileWithinIdle } from "./cloud-request";
import { assertReadableOnPairedComputer } from "./desktop-artifact-data";
import {
  downloadLinkedFile,
  isLinkedFileMissingError,
  linkedSourceIsFolder,
  linkedSourceSize,
  locateDeviceFile,
  readLinkedThumbnail,
  resolveLinkedFile,
} from "./linked-device-files";
import type { StoredPhoneAccess } from "./phone-access";
import { evidenceBasename } from "./chat-evidence-sources";
import { computerDrive } from "./computer-drive-scope";
import { computerLink } from "./p2p/link";

const CACHE_SCHEMA = "v1";
const CACHE_DIRNAME = "chat-evidence";
const POSTER_WIDTH = 480;

const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
const MAX_AUDIO_BYTES = 48 * 1024 * 1024;
const MAX_DEVICE_READ_BYTES = 64 * 1024 * 1024;

const GENERATION_CONCURRENCY = 3;

export type EvidencePreview =
  | { kind: "image"; uri: string; width?: number; height?: number }
  | { kind: "page"; uri: string }
  | { kind: "video"; posterUri: string; durationMs?: number }
  | { kind: "audio"; peaks: number[]; durationMs: number };

export type EvidencePreviewRequest = {
  filePath: string;
  kind: EvidenceSourceKind;
  conversationId: string;
  access: StoredPhoneAccess | null;
  maxDeviceBytes?: number;
};

const stableKey = (value: string): string => {
  let hash = 5381;
  let mix = 52711;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    hash = (hash * 33) ^ code;
    mix = (mix * 31) ^ (code + index);
  }
  return `${(hash >>> 0).toString(16)}${(mix >>> 0).toString(16)}`;
};

const extensionOf = (filePath: string): string => {
  const name = evidenceBasename(filePath);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
};

const directoryFor = (name: string): Directory => {
  const directory = new Directory(Paths.cache, CACHE_DIRNAME, name);
  try {
    directory.create({ intermediates: true, idempotent: true });
  } catch {}
  return directory;
};

const manifestFile = (contentKey: string): File =>
  new File(directoryFor("manifest"), `${stableKey(contentKey)}.json`);

const readManifest = (contentKey: string): EvidencePreview | null => {
  try {
    const file = manifestFile(contentKey);
    if (!file.exists) return null;
    const parsed = JSON.parse(file.textSync()) as EvidencePreview;
    if ((parsed.kind === "image" || parsed.kind === "page") && parsed.uri) {
      return new File(parsed.uri).exists ? parsed : null;
    }
    if (parsed.kind === "video" && parsed.posterUri) {
      return new File(parsed.posterUri).exists ? parsed : null;
    }
    if (parsed.kind === "audio" && Array.isArray(parsed.peaks)) return parsed;
    return null;
  } catch {
    return null;
  }
};

const writeManifest = (contentKey: string, preview: EvidencePreview): void => {
  try {
    const file = manifestFile(contentKey);
    file.create({ overwrite: true, intermediates: true });
    file.write(JSON.stringify(preview));
  } catch {}
};

export const evidenceDrivePath = (filePath: string): string | null => {
  const trimmed = filePath.trim();
  const linked = driveLinkPath(trimmed);
  if (linked) return linked;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null;
  if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) return null;
  return trimmed.replace(/^\.\//, "");
};

type RemoteSource = {
  drivePath: string;
  url: string;
  sizeBytes: number;
  identity: string;
};

const remoteSourceFor = async (filePath: string): Promise<RemoteSource | null> => {
  const drivePath = evidenceDrivePath(filePath);
  if (!drivePath) return null;
  const entry = await resolveCloudDriveFile(drivePath);
  return {
    drivePath,
    url: entry.url,
    sizeBytes: entry.sizeBytes,
    identity: `${CACHE_SCHEMA}:drive:${drivePath}:${entry.version}`,
  };
};

type LocalSource = { uri: string; sizeBytes: number; identity: string };

const localSourceFor = async (
  request: EvidencePreviewRequest,
  remote: RemoteSource | null,
): Promise<LocalSource> => {
  const target = new File(
    directoryFor("source"),
    `${stableKey(remote?.identity ?? request.filePath)}${extensionOf(request.filePath)}`,
  );
  if (remote) {
    if (!target.exists || target.size !== remote.sizeBytes) {
      await downloadFileWithinIdle(remote.url, target, {
        label: "Downloading a preview from your Drive",
      });
    }
  } else {
    assertReadableOnPairedComputer(request.filePath);
    const source = await resolveLinkedFile(
      request.access,
      request.conversationId,
      request.filePath,
    ).catch((error: unknown) => {
      throw isLinkedFileMissingError(error)
        ? new Error("File is no longer available.")
        : error;
    });
    if (linkedSourceIsFolder(source)) throw new Error("A folder has no preview.");
    const expected = linkedSourceSize(source);
    const maxBytes = request.maxDeviceBytes ?? MAX_DEVICE_READ_BYTES;
    if (expected !== null && expected > maxBytes) {
      throw new Error("File is too large to preview.");
    }
    const reusable =
      expected !== null && expected > 0 && target.exists && target.size === expected;
    if (!reusable) {
      await downloadLinkedFile(
        source,
        request.conversationId,
        request.filePath,
        target,
        { maxBytes },
      );
    }
  }
  const info = target.info({ md5: true });
  const sizeBytes = info.size ?? remote?.sizeBytes ?? 0;
  return {
    uri: target.uri,
    sizeBytes,
    identity: info.md5
      ? `${CACHE_SCHEMA}:md5:${info.md5}:${sizeBytes}`
      : (remote?.identity ?? `${CACHE_SCHEMA}:size:${request.filePath}:${sizeBytes}`),
  };
};

const driveThumbnailFor = async (
  drivePath: string,
): Promise<EvidencePreview | null> => {
  const thumbnailPath = evidenceThumbnailDrivePath(drivePath);
  if (!thumbnailPath) return null;
  const entry = await resolveCloudDriveFile(thumbnailPath).catch(() => null);
  if (!entry || entry.sizeBytes <= 0 || entry.sizeBytes > EVIDENCE_THUMBNAIL_MAX_BYTES) {
    return null;
  }
  const identity = `${CACHE_SCHEMA}:thumbnail:${thumbnailPath}:${entry.version}`;
  const cached = readManifest(identity);
  if (cached?.kind === "image") return cached;
  const target = new File(directoryFor("thumbnail"), `${stableKey(identity)}.jpg`);
  await downloadFileWithinIdle(entry.url, target, {
    label: "Downloading a thumbnail from your Drive",
  });
  const preview: EvidencePreview = { kind: "image", uri: target.uri };
  writeManifest(identity, preview);
  return preview;
};

const deviceThumbnailFor = async (
  request: EvidencePreviewRequest,
): Promise<EvidencePreview | null> => {
  const location = await locateDeviceFile(request.filePath);
  if (location?.drivePath) {
    const copy = await driveThumbnailFor(location.drivePath).catch(() => null);
    if (copy) return copy;
  }
  const source = await resolveLinkedFile(
    request.access,
    request.conversationId,
    request.filePath,
  ).catch(() => null);
  if (!source || source.kind !== "device" || linkedSourceIsFolder(source)) {
    return null;
  }
  const result = await readLinkedThumbnail(
    source,
    request.conversationId,
    request.filePath,
  ).catch(() => null);
  if (
    !result ||
    result.bytes.byteLength === 0 ||
    result.bytes.byteLength > MAX_DEVICE_READ_BYTES
  ) {
    return null;
  }
  const extension = result.mimeType.startsWith(EVIDENCE_THUMBNAIL_CONTENT_TYPE)
    ? ".jpg"
    : extensionOf(request.filePath);
  const target = new File(
    directoryFor("thumbnail"),
    `${stableKey(`device:${request.filePath}`)}-${result.bytes.byteLength}${extension}`,
  );
  target.create({ overwrite: true, intermediates: true });
  target.write(result.bytes);
  return { kind: "image", uri: target.uri };
};

const callPagePreview = async (drivePath: string, shape: PagePreviewShape) => {
  const client = getBackendClient();
  if (shape === "card") {
    return { shape, preview: await client.call("drive.pagePreview", { path: drivePath }) };
  }
  try {
    return {
      shape,
      preview: await client.call("drive.pagePreview", { path: drivePath, shape }),
    };
  } catch (error) {
    if (!(error instanceof BackendRequestError) || error.code !== "BAD_REQUEST") {
      throw error;
    }
    return {
      shape: "card" as const,
      preview: await client.call("drive.pagePreview", { path: drivePath }),
    };
  }
};

/** A preview may be a PNG where its computer couldn't make a JPEG: four times a JPEG's room. */
const COMPUTER_PREVIEW_MAX_BYTES = PAGE_PREVIEW_MAX_BYTES * 4;

const bytesOf = (data: string): Uint8Array => {
  const binary = globalThis.atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
  return bytes;
};

/**
 * A page of a paired computer's own Drive, while its chat is open: the computer draws the preview
 * (`drive.pagePreview`, as the account's cloud does) and it comes over the device link once per version.
 */
const computerPagePreviewFor = async (
  conversationId: string,
  drivePath: string,
  shape: PagePreviewShape,
): Promise<EvidencePreview> => {
  const owner = computerLink.ownerFor(conversationId);
  if (!owner) throw new Error("That computer isn't paired.");
  const preview = await owner.client.call("drive.pagePreview", { path: drivePath, shape });
  if (!preview.version) throw new Error("That computer can't read one version of a page at a time. Update Stella on it.");
  // `computer-page-pinned`: previews kept before every chunk had to name its version are never read again.
  const identity = `${CACHE_SCHEMA}:computer-page-pinned:${owner.computerId}:${shape}:${preview.path}:${preview.version}`;
  const cached = readManifest(identity);
  if (cached?.kind === "page") return cached;
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const chunk = await computerLink.readDrive(owner.computerId, preview.path, size, undefined, shape, preview.version);
    const bytes = bytesOf(chunk.data);
    parts.push(bytes);
    size += bytes.length;
    if (chunk.done) break;
    if (bytes.length === 0 || size > COMPUTER_PREVIEW_MAX_BYTES) throw new Error("This page has no preview.");
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  const target = new File(directoryFor("page"), `${stableKey(identity)}.jpg`);
  target.create({ overwrite: true, intermediates: true });
  target.write(all);
  const page: EvidencePreview = { kind: "page", uri: target.uri };
  writeManifest(identity, page);
  return page;
};

const drivePagePreviewFor = async (
  drivePath: string,
  wanted: PagePreviewShape = "card",
): Promise<EvidencePreview> => {
  const computer = computerDrive();
  if (computer) return await computerPagePreviewFor(computer.conversationId, drivePath, wanted);
  const { shape, preview } = await callPagePreview(drivePath, wanted);
  const identity = `${CACHE_SCHEMA}:page:${shape === "card" ? "" : `${shape}:`}${preview.path}:${preview.version}`;
  const cached = readManifest(identity);
  if (cached?.kind === "page") return cached;
  const target = new File(directoryFor("page"), `${stableKey(identity)}.jpg`);
  await downloadFileWithinIdle(preview.url, target, {
    label: "Downloading a page preview from your Drive",
  });
  const page: EvidencePreview = { kind: "page", uri: target.uri };
  writeManifest(identity, page);
  return page;
};

const devicePagePreviewFor = async (
  request: EvidencePreviewRequest,
  shape: PagePreviewShape,
): Promise<EvidencePreview> => {
  const location = await locateDeviceFile(request.filePath);
  if (location?.drivePath) {
    const copy = await drivePagePreviewFor(location.drivePath, shape).catch(() => null);
    if (copy) return copy;
  }
  const source = await resolveLinkedFile(
    request.access,
    request.conversationId,
    request.filePath,
  );
  if (source.kind !== "device" || linkedSourceIsFolder(source)) {
    throw new Error("This page has no preview.");
  }
  const result = await readLinkedThumbnail(source, request.conversationId, request.filePath);
  if (
    !result.mimeType.startsWith("image/") ||
    result.bytes.byteLength === 0 ||
    result.bytes.byteLength > PAGE_PREVIEW_MAX_BYTES
  ) {
    throw new Error("This page has no preview.");
  }
  const target = new File(
    directoryFor("page"),
    `${stableKey(`device:${request.filePath}`)}-${result.bytes.byteLength}.jpg`,
  );
  target.create({ overwrite: true, intermediates: true });
  target.write(result.bytes);
  return { kind: "page", uri: target.uri };
};

const pagePreviewFor = async (
  request: EvidencePreviewRequest,
  shape: PagePreviewShape = "card",
): Promise<EvidencePreview> => {
  const drivePath = evidenceDrivePath(request.filePath);
  return drivePath
    ? await drivePagePreviewFor(drivePath, shape)
    : await devicePagePreviewFor(request, shape);
};

const imagePreviewFor = async (
  request: EvidencePreviewRequest,
  remote: RemoteSource | null,
): Promise<EvidencePreview> => {
  if (isEvidenceThumbnailSource(request.filePath)) {
    const thumbnail = await (
      remote ? driveThumbnailFor(remote.drivePath) : deviceThumbnailFor(request)
    ).catch(() => null);
    if (thumbnail) return thumbnail;
  }
  if (remote && remote.sizeBytes > MAX_IMAGE_BYTES) {
    throw new Error("Image is too large to preview.");
  }
  const local = await localSourceFor(request, remote);
  if (local.sizeBytes > MAX_IMAGE_BYTES) {
    throw new Error("Image is too large to preview.");
  }
  const cached = readManifest(local.identity);
  if (cached?.kind === "image") return cached;
  const reference = await Image.loadAsync({ uri: local.uri });
  const preview: EvidencePreview = {
    kind: "image",
    uri: local.uri,
    width: Math.round(reference.width * (reference.scale ?? 1)),
    height: Math.round(reference.height * (reference.scale ?? 1)),
  };
  reference.release();
  writeManifest(local.identity, preview);
  return preview;
};

const videoPreviewFor = async (
  request: EvidencePreviewRequest,
  remote: RemoteSource | null,
): Promise<EvidencePreview> => {
  const identity =
    remote?.identity ?? (await localSourceFor(request, null)).identity;
  const cached = readManifest(identity);
  if (cached?.kind === "video") return cached;
  const source = remote
    ? remote.url
    : new File(
        directoryFor("source"),
        `${stableKey(request.filePath)}${extensionOf(request.filePath)}`,
      ).uri;
  const frame = await VideoThumbnails.getThumbnailAsync(source, {
    time: 0,
    quality: 0.7,
  });
  const poster = new File(
    directoryFor("poster"),
    `${stableKey(identity)}-${POSTER_WIDTH}.jpg`,
  );
  try {
    if (poster.exists) poster.delete();
    new File(frame.uri).moveSync(poster);
  } catch {}
  const preview: EvidencePreview = {
    kind: "video",
    posterUri: poster.exists ? poster.uri : frame.uri,
  };
  writeManifest(identity, preview);
  return preview;
};

const audioPreviewFor = async (
  request: EvidencePreviewRequest,
  remote: RemoteSource | null,
): Promise<EvidencePreview> => {
  if (remote && remote.sizeBytes > MAX_AUDIO_BYTES) {
    throw new Error("Audio is too large to preview.");
  }
  const local = await localSourceFor(request, remote);
  const cached = readManifest(local.identity);
  if (cached?.kind === "audio") return cached;
  const bars = await extractPreviewBars({
    fileUri: local.uri,
    numberOfBars: EVIDENCE_PEAK_COUNT,
  });
  const peaks = bars.bars.map((bar) =>
    Math.max(0, Math.min(1, Number.isFinite(bar.amplitude) ? bar.amplitude : 0)),
  );
  if (peaks.length === 0) throw new Error("No waveform in this file.");
  const preview: EvidencePreview = {
    kind: "audio",
    peaks,
    durationMs: Math.round(bars.durationMs),
  };
  writeManifest(local.identity, preview);
  return preview;
};

let running = 0;
const queue: (() => void)[] = [];

const withSlot = async <T>(work: () => Promise<T>): Promise<T> => {
  if (running >= GENERATION_CONCURRENCY) {
    await new Promise<void>((resolve) => queue.push(resolve));
  }
  running += 1;
  try {
    return await work();
  } finally {
    running -= 1;
    queue.shift()?.();
  }
};

const inFlight = new Map<string, Promise<EvidencePreview>>();

/** Whose Drive a path resolves in right now: the open computer chat's, or the account's (""). */
const driveScope = (): string => computerDrive()?.conversationId ?? "";

export const requestEvidencePreview = (
  request: EvidencePreviewRequest,
): Promise<EvidencePreview> => {
  const drivePath = evidenceDrivePath(request.filePath);
  const version = drivePath ? (driveFileVersions.version(drivePath) ?? "") : "";
  // A computer's Drive and the account's can both hold the same path: keep their previews apart.
  const key = `${request.kind}:${driveScope()}:${request.filePath}:${version}`;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const work = withSlot(async () => {
    if (request.kind === "page" && isHtmlPagePath(request.filePath)) {
      return await pagePreviewFor(request);
    }
    const remote = await remoteSourceFor(request.filePath);
    if (request.kind === "image") return await imagePreviewFor(request, remote);
    if (request.kind === "video") return await videoPreviewFor(request, remote);
    if (request.kind === "audio") return await audioPreviewFor(request, remote);
    throw new Error(`No preview for ${request.kind}.`);
  }).catch((error: unknown) => {
    if (inFlight.get(key) === work) inFlight.delete(key);
    throw error;
  });
  inFlight.set(key, work);
  return work;
};

const versionedKey = (prefix: string, filePath: string): string => {
  const drivePath = evidenceDrivePath(filePath);
  const version = drivePath ? (driveFileVersions.version(drivePath) ?? "") : "";
  return `${prefix}:${driveScope()}:${filePath}:${version}`;
};

const once = (
  key: string,
  work: () => Promise<EvidencePreview>,
): Promise<EvidencePreview> => {
  const pending = inFlight.get(key);
  if (pending) return pending;
  const started = withSlot(work).catch((error: unknown) => {
    if (inFlight.get(key) === started) inFlight.delete(key);
    throw error;
  });
  inFlight.set(key, started);
  return started;
};

export const requestPagePreview = (
  request: EvidencePreviewRequest,
  shape: PagePreviewShape,
): Promise<EvidencePreview> =>
  once(versionedKey(`page-${shape}`, request.filePath), async () => {
    if (!isHtmlPagePath(request.filePath)) throw new Error("This file is not a page.");
    return await pagePreviewFor(request, shape);
  });

/** An image file for a thumbnail: the Drive thumbnail when there is one, else the original, never decoded here. */
export const evidenceImageFile = (request: EvidencePreviewRequest): Promise<string> =>
  once(versionedKey("image-file", request.filePath), async () => {
    const drivePath = evidenceDrivePath(request.filePath);
    if (isEvidenceThumbnailSource(request.filePath)) {
      const thumbnail = await (
        drivePath ? driveThumbnailFor(drivePath) : deviceThumbnailFor(request)
      ).catch(() => null);
      if (thumbnail?.kind === "image") return thumbnail;
    }
    const remote = await remoteSourceFor(request.filePath);
    if (remote && remote.sizeBytes > MAX_IMAGE_BYTES) {
      throw new Error("Image is too large to preview.");
    }
    const local = await localSourceFor(request, remote);
    return { kind: "image", uri: local.uri };
  }).then((preview) => {
    if (preview.kind !== "image") throw new Error("No image for this file.");
    return preview.uri;
  });

export const clearEvidencePreviews = (): void => {
  inFlight.clear();
};

export const evidenceSourceFile = async (
  request: EvidencePreviewRequest,
  maxBytes: number,
): Promise<{ uri: string; sizeBytes: number; identity: string }> =>
  await withSlot(async () => {
    const remote = await remoteSourceFor(request.filePath);
    if (remote && remote.sizeBytes > maxBytes) {
      throw new Error("File is too large to preview.");
    }
    return await localSourceFor({ ...request, maxDeviceBytes: maxBytes }, remote);
  });

export const evidenceAudioFileUri = async (
  request: EvidencePreviewRequest,
): Promise<string> => {
  const remote = await remoteSourceFor(request.filePath);
  return (await localSourceFor(request, remote)).uri;
};

export const cachedEvidenceSourceUri = (filePath: string): string | null => {
  const file = new File(
    directoryFor("source"),
    `${stableKey(filePath)}${extensionOf(filePath)}`,
  );
  return file.exists && (file.size ?? 0) > 0 ? file.uri : null;
};
