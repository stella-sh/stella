import { putSignedUpload } from "@stella/contracts/request-deadline";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { BackendClient } from "@stella/contracts/backend/client";
import type { DeviceFileRecordInput } from "@stella/contracts/backend/drive";
import { uploadDriveFile } from "@stella/contracts/backend/drive-upload";
import { isCloudWorkspacePath } from "@stella/contracts/cloud-world-paths";
import {
  DEVICE_FILE_COPY_LIMITS,
  deviceFileCopyDigestInput,
  deviceFileCopyDrivePath,
} from "@stella/contracts/device-files";
import {
  isAssetDocumentPath,
  isDocumentAssetPath,
  relativeHtmlAssetPaths,
  relativeMarkdownImagePaths,
} from "@stella/contracts/html-relative-assets";
import {
  DEVICE_FILE_READ_LIMITS,
  DEVICE_FOLDER_CONTENT_TYPE,
  type DeviceFolderEntry,
  type DeviceFolderListing,
} from "@stella/contracts/device-file-reads";
import { extractLocalFileLinkPaths } from "@stella/contracts/local-file-links";
import {
  EVIDENCE_THUMBNAIL_CONTENT_TYPE,
  evidenceThumbnailDrivePath,
} from "@stella/contracts/chat-evidence-thumbnails";
import { renderEvidenceThumbnail } from "../shared/evidence-thumbnail.js";

const CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".html": "text/html",
  ".htm": "text/html",
  ".md": "text/markdown",
  ".mdx": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".py": "text/x-python",
  ".sh": "text/x-shellscript",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".zip": "application/zip",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export const contentTypeFor = (filePath: string): string =>
  CONTENT_TYPES[path.extname(filePath).toLowerCase()] ??
  "application/octet-stream";

const PUBLISHED_MEMORY = 2_000;
const RECORD_BATCH = 50;

export type LinkedFilePublisher = {
  publishText: (markdown: string) => void;
  idle: () => Promise<void>;
};

type CopyResult =
  | { kind: "copied"; drivePath: string; sizeBytes: number; signature: string }
  | { kind: "oversized"; sizeBytes: number; signature?: string };

type BoundedReadResult = {
  bytes: Buffer;
  signature: string;
  sizeBytes: number;
};

const MAX_PRELOAD_FILE_BYTES = 1024 * 1024;
const MAX_PRELOAD_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_INFLIGHT_COPY_BYTES = 25 * 1024 * 1024;

const readBounded = async (
  sourcePath: string,
  maxBytes: number,
): Promise<BoundedReadResult | null> => {
  const handle = await fs.open(sourcePath, "r");
  try {
    const openedStat = await handle.stat();
    if (!openedStat.isFile() || openedStat.size > maxBytes) {
      return null;
    }
    const capacity = Math.min(openedStat.size + 1, maxBytes + 1);
    const buffer = Buffer.allocUnsafe(capacity);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.byteLength - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    let bytes: Buffer;
    if (offset <= maxBytes && offset < capacity) {
      bytes = buffer.subarray(0, offset);
    } else if (offset > maxBytes) {
      return null;
    } else {
      const chunks: Buffer[] = [buffer.subarray(0, offset)];
      let total = offset;
      while (total <= maxBytes) {
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total));
        const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, total);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > maxBytes) return null;
        chunks.push(chunk.subarray(0, bytesRead));
      }
      bytes = Buffer.concat(chunks, total);
    }
    const finalStat = await handle.stat();
    const signature = `${bytes.byteLength}:${finalStat.mtimeMs}`;
    return { bytes, signature, sizeBytes: bytes.byteLength };
  } finally {
    await handle.close();
  }
};

const htmlDocumentAssets = async (
  documentPath: string,
  preloaded: Map<string, BoundedReadResult>,
  preloadBudget: { remaining: number },
): Promise<string[]> => {
  const read = await readBounded(
    documentPath,
    DEVICE_FILE_COPY_LIMITS.maxFileBytes,
  ).catch(() => null);
  if (!read) return [];
  if (
    read.sizeBytes <= MAX_PRELOAD_FILE_BYTES &&
    read.sizeBytes <= preloadBudget.remaining
  ) {
    preloaded.set(documentPath, read);
    preloadBudget.remaining -= read.sizeBytes;
  }
  const root = await fs.realpath(path.dirname(documentPath)).catch(() => null);
  if (!root) return [];
  const assets: string[] = [];
  const text = read.bytes.toString("utf8");
  const candidates = /\.html?$/iu.test(documentPath)
    ? relativeHtmlAssetPaths(text, documentPath)
    : relativeMarkdownImagePaths(text, documentPath);
  for (const candidate of candidates) {
    if (!isDocumentAssetPath(candidate)) continue;
    const real = await fs.realpath(candidate).catch(() => null);
    if (
      real &&
      real.startsWith(root + path.sep) &&
      !path
        .relative(root, real)
        .split(path.sep)
        .some((part) => part.startsWith("."))
    ) {
      assets.push(candidate);
    }
  }
  return assets;
};

const FOLDER_COPY_FILES = 50;

const folderContents = async (
  folderPath: string,
): Promise<{ listing: DeviceFolderListing; files: string[] }> => {
  const root = await fs.realpath(folderPath);
  const dirents = await fs.readdir(folderPath, { withFileTypes: true });
  const entries: DeviceFolderEntry[] = [];
  const files: string[] = [];
  let truncated = false;
  for (const dirent of dirents) {
    if (dirent.name.startsWith(".")) continue;
    if (entries.length >= DEVICE_FILE_READ_LIMITS.folderEntries) {
      truncated = true;
      break;
    }
    const entryPath = path.join(folderPath, dirent.name);
    const real = await fs.realpath(entryPath).catch(() => null);
    if (!real || !real.startsWith(root + path.sep)) continue;
    const stat = await fs.stat(real).catch(() => null);
    if (!stat || (!stat.isFile() && !stat.isDirectory())) continue;
    entries.push({
      name: dirent.name,
      path: entryPath,
      kind: stat.isDirectory() ? "directory" : "file",
      sizeBytes: stat.isDirectory() ? 0 : stat.size,
      modifiedAt: stat.mtimeMs,
    });
    if (
      stat.isFile() &&
      stat.size > 0 &&
      stat.size <= DEVICE_FILE_COPY_LIMITS.maxFileBytes &&
      files.length < FOLDER_COPY_FILES
    ) {
      files.push(entryPath);
    }
  }
  entries.sort((a, b) =>
    a.kind === b.kind
      ? a.name.localeCompare(b.name, undefined, { numeric: true })
      : a.kind === "directory"
        ? -1
        : 1,
  );
  return { listing: { path: folderPath, entries, truncated }, files };
};

const COPY_CONCURRENCY = 4;

const createByteBudget = (limitBytes: number) => {
  let inFlight = 0;
  const waiters: Array<() => void> = [];
  const wake = () => {
    while (waiters.length > 0) {
      const next = waiters.shift();
      next?.();
    }
  };
  return {
    acquire: async (bytes: number): Promise<void> => {
      const cost = Math.max(0, bytes);
      while (inFlight > 0 && inFlight + cost > limitBytes) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      inFlight += cost;
    },
    release: (bytes: number): void => {
      inFlight = Math.max(0, inFlight - Math.max(0, bytes));
      wake();
    },
  };
};

const withHtmlDocumentAssets = async (
  paths: string[],
): Promise<{ paths: string[]; preloaded: Map<string, BoundedReadResult> }> => {
  const expanded = new Set(paths);
  const preloaded = new Map<string, BoundedReadResult>();
  const preloadBudget = { remaining: MAX_PRELOAD_TOTAL_BYTES };
  for (const sourcePath of paths) {
    if (!isAssetDocumentPath(sourcePath)) continue;
    for (const asset of await htmlDocumentAssets(sourcePath, preloaded, preloadBudget)) {
      expanded.add(asset);
    }
  }
  return { paths: [...expanded], preloaded };
};

export const createLinkedFilePublisher = (deps: {
  deviceId: string;
  deviceName: string;
  getBackendUrl: () => string | null;
  getAuthToken: () => string | null;
  ownerScopeOf: (token: string) => string | null;
  /** This computer's synced Stella Drive folder: a file in it is already in the Drive and is never copied again. */
  driveFolder?: string;
  fetchImpl?: typeof fetch;
  onLog?: (event: string, fields: Record<string, unknown>) => void;
}): LinkedFilePublisher => {
  const published = new Map<string, string>();
  let queue: Promise<void> = Promise.resolve();

  const remember = (key: string, signature: string) => {
    published.delete(key);
    published.set(key, signature);
    while (published.size > PUBLISHED_MEMORY) {
      const oldest = published.keys().next().value;
      if (oldest === undefined) break;
      published.delete(oldest);
    }
  };

  const uploadToDrive = async (
    client: BackendClient,
    drivePath: string,
    bytes: Uint8Array,
    contentType: string,
  ) => {
    return await uploadDriveFile(
      client,
      { path: drivePath, sizeBytes: bytes.byteLength, contentType, source: "agent" },
      async (prepared) => {
        const response = await putSignedUpload({
          url: prepared.uploadUrl,
          contentType: prepared.contentType,
          body: bytes,
          label: `Publishing ${drivePath}`,
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        });
        if (!response.ok) {
          throw new Error(`Drive upload failed (${response.status}).`);
        }
      },
      "replace",
    );
  };

  const publishThumbnail = async (
    client: BackendClient,
    copyPath: string,
    thumbnailPromise: Promise<Uint8Array | null>,
  ): Promise<void> => {
    const thumbnailPath = evidenceThumbnailDrivePath(copyPath);
    if (!thumbnailPath) return;
    try {
      const thumbnail = await thumbnailPromise;
      if (!thumbnail) return;
      await uploadToDrive(
        client,
        thumbnailPath,
        thumbnail,
        EVIDENCE_THUMBNAIL_CONTENT_TYPE,
      );
    } catch (error) {
      deps.onLog?.("device_file_thumbnail_failed", {
        file: path.basename(copyPath),
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const copyToDrive = async (
    client: BackendClient,
    sourcePath: string,
    contentType: string,
    preloaded?: BoundedReadResult,
  ): Promise<CopyResult> => {
    const snapshot =
      preloaded ??
      (await readBounded(
        sourcePath,
        DEVICE_FILE_COPY_LIMITS.maxFileBytes,
      ));
    if (!snapshot) {
      return {
        kind: "oversized",
        sizeBytes: DEVICE_FILE_COPY_LIMITS.maxFileBytes + 1,
      };
    }
    const { bytes, signature } = snapshot;
    const targetDrivePath = deviceFileCopyDrivePath({
      deviceName: deps.deviceName,
      sourceDigest: createHash("sha256")
        .update(deviceFileCopyDigestInput(deps.deviceId, sourcePath))
        .digest("hex"),
      fileName: path.basename(sourcePath),
      contentType,
    });
    const needsThumbnail = Boolean(evidenceThumbnailDrivePath(targetDrivePath));
    const thumbnailPromise = needsThumbnail
      ? renderEvidenceThumbnail(bytes).catch(() => null)
      : Promise.resolve(null);
    const record = await uploadToDrive(
      client,
      targetDrivePath,
      bytes,
      contentType,
    );
    if (needsThumbnail) {
      await publishThumbnail(client, record.path, thumbnailPromise);
    }
    return {
      kind: "copied",
      drivePath: record.path,
      sizeBytes: record.sizeBytes,
      signature,
    };
  };

  const copyWithRetry = async (
    client: BackendClient,
    sourcePath: string,
    contentType: string,
    preloaded?: BoundedReadResult,
  ): Promise<CopyResult | null> => {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        return await copyToDrive(
          client,
          sourcePath,
          contentType,
          attempt === 1 ? preloaded : undefined,
        );
      } catch (error) {
        deps.onLog?.("device_file_copy_failed", {
          file: path.basename(sourcePath),
          attempt,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return null;
  };

  // The Drive path a file in this computer's synced Drive folder is, or null for any other file.
  const drivePathInFolder = (sourcePath: string): string | null => {
    const folder = deps.driveFolder ? path.resolve(deps.driveFolder) : null;
    const resolved = path.resolve(sourcePath);
    if (!folder || !resolved.startsWith(folder + path.sep)) return null;
    const rel = resolved.slice(folder.length + 1).split(path.sep).join("/");
    return rel.split("/").some((part) => part.startsWith(".")) ? null : rel;
  };

  const publishPaths = async (
    paths: string[],
    job: { baseUrl: string; token: string; ownerScope: string },
  ): Promise<void> => {
    const stillSameOwner = () => {
      const token = deps.getAuthToken();
      return Boolean(token && deps.ownerScopeOf(token) === job.ownerScope);
    };
    if (!stillSameOwner()) return;
    const client = new BackendClient({
      baseUrl: job.baseUrl,
      getToken: async () => {
        const token = deps.getAuthToken()?.trim();
        if (!token || deps.ownerScopeOf(token) !== job.ownerScope) {
          throw new Error("The signed-in account changed before these files were copied.");
        }
        return token;
      },
    });
    try {
      const records: DeviceFileRecordInput[] = [];
      const settled = new Map<string, string>();
      const { paths: sourcePaths, preloaded } = await withHtmlDocumentAssets(paths);
      const filePaths = new Set<string>();
      for (const sourcePath of sourcePaths) {
        const stat = await fs.stat(sourcePath).catch(() => null);
        if (!stat?.isDirectory()) {
          filePaths.add(sourcePath);
          continue;
        }
        const folder = await folderContents(sourcePath).catch(() => null);
        if (!folder) continue;
        for (const inner of folder.files) filePaths.add(inner);
        const manifest = new TextEncoder().encode(JSON.stringify(folder.listing));
        const key = `${job.ownerScope}\0${sourcePath}`;
        const signature = `folder:${createHash("sha256").update(manifest).digest("hex")}`;
        if (published.get(key) === signature) continue;
        if (!stillSameOwner()) return;
        const record = await uploadToDrive(
          client,
          deviceFileCopyDrivePath({
            deviceName: deps.deviceName,
            sourceDigest: createHash("sha256")
              .update(deviceFileCopyDigestInput(deps.deviceId, sourcePath))
              .digest("hex"),
            fileName: `${path.basename(sourcePath) || "folder"}.folder.json`,
            contentType: DEVICE_FOLDER_CONTENT_TYPE,
          }),
          manifest,
          DEVICE_FOLDER_CONTENT_TYPE,
        ).catch((error: unknown) => {
          deps.onLog?.("device_folder_manifest_failed", {
            folder: path.basename(sourcePath),
            message: error instanceof Error ? error.message : String(error),
          });
          return null;
        });
        records.push({
          sourcePath,
          ...(record ? { drivePath: record.path } : {}),
          sizeBytes: manifest.byteLength,
          contentType: DEVICE_FOLDER_CONTENT_TYPE,
        });
        if (record) settled.set(key, signature);
      }
      const pendingFiles = [...filePaths];
      const fileSlots = new Array<{
        record: DeviceFileRecordInput;
        settledEntry?: [string, string];
      } | null>(pendingFiles.length).fill(null);
      const copyBudget = createByteBudget(MAX_INFLIGHT_COPY_BYTES);
      let fileCursor = 0;
      const workerCount = Math.min(COPY_CONCURRENCY, pendingFiles.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (fileCursor < pendingFiles.length) {
            const slot = fileCursor++;
            if (!stillSameOwner()) return;
            const sourcePath = pendingFiles[slot]!;
            const preloadedEntry = preloaded.get(sourcePath);
            preloaded.delete(sourcePath);
            let stat: Awaited<ReturnType<typeof fs.stat>>;
            try {
              stat = await fs.stat(sourcePath);
            } catch {
              continue;
            }
            if (!stat.isFile()) continue;
            const key = `${job.ownerScope}\0${sourcePath}`;
            const signature = `${stat.size}:${stat.mtimeMs}`;
            if (published.get(key) === signature) continue;
            if (!stillSameOwner()) return;
            const contentType = contentTypeFor(sourcePath);
            // Already a Drive file (synced, or kept online only here): recorded as itself rather than copied into
            // Devices/ (a second Drive file, listed twice). Not in the Drive yet (still uploading): left for a later link.
            const inDrive = drivePathInFolder(sourcePath);
            if (inDrive) {
              const listed = await client
                .call("drive.list", { prefix: inDrive, order: "path", limit: 1 })
                .then((page) => page.files[0] ?? null, () => null);
              if (listed?.path === inDrive && listed.sizeBytes === stat.size) {
                fileSlots[slot] = {
                  record: { sourcePath, drivePath: inDrive, sizeBytes: stat.size, contentType },
                  settledEntry: [key, signature],
                };
              }
              continue;
            }
            const usablePreloaded =
              preloadedEntry && preloadedEntry.signature === signature
                ? preloadedEntry
                : undefined;
            const reserveBytes =
              stat.size > 0 && stat.size <= DEVICE_FILE_COPY_LIMITS.maxFileBytes
                ? stat.size
                : 0;
            await copyBudget.acquire(reserveBytes);
            let copy: CopyResult | null;
            try {
              copy =
                stat.size > 0 && stat.size <= DEVICE_FILE_COPY_LIMITS.maxFileBytes
                  ? await copyWithRetry(client, sourcePath, contentType, usablePreloaded)
                  : ({ kind: "oversized", sizeBytes: stat.size, signature } as const);
            } finally {
              copyBudget.release(reserveBytes);
            }
            const settledSignature = copy?.signature ?? signature;
            fileSlots[slot] = {
              record: {
                sourcePath,
                ...(copy?.kind === "copied" ? { drivePath: copy.drivePath } : {}),
                sizeBytes: copy?.sizeBytes ?? stat.size,
                contentType,
              },
              ...(copy ? { settledEntry: [key, settledSignature] } : {}),
            };
          }
        }),
      );
      if (!stillSameOwner()) return;
      for (const slot of fileSlots) {
        if (!slot) continue;
        records.push(slot.record);
        if (slot.settledEntry) {
          settled.set(slot.settledEntry[0], slot.settledEntry[1]);
        }
      }
      if (records.length === 0 || !stillSameOwner()) return;
      for (let start = 0; start < records.length; start += RECORD_BATCH) {
        await client.call("drive.recordDeviceFiles", {
          deviceId: deps.deviceId,
          deviceName: deps.deviceName,
          files: records.slice(start, start + RECORD_BATCH),
        });
      }
      for (const [key, signature] of settled) {
        remember(key, signature);
      }
      deps.onLog?.("device_files_recorded", {
        files: records.length,
        copied: records.filter((record) => record.drivePath).length,
      });
    } finally {
      client.dispose();
    }
  };

  return {
    publishText: (markdown) => {
      let paths: string[];
      try {
        paths = extractLocalFileLinkPaths(markdown)
          .filter((filePath) => !isCloudWorkspacePath(filePath))
          .slice(0, DEVICE_FILE_COPY_LIMITS.maxFilesPerMessage);
      } catch {
        return;
      }
      if (paths.length === 0) return;
      const baseUrl = deps.getBackendUrl()?.trim();
      const token = deps.getAuthToken()?.trim();
      const ownerScope = token ? deps.ownerScopeOf(token) : null;
      if (!baseUrl || !token || !ownerScope) {
        deps.onLog?.("device_files_skipped", {
          files: paths.length,
          reason: !baseUrl ? "no_backend" : !token ? "signed_out" : "no_owner",
        });
        return;
      }
      const job = { baseUrl, token, ownerScope };
      queue = queue
        .then(() => publishPaths(paths, job))
        .catch((error: unknown) => {
          deps.onLog?.("device_files_record_failed", {
            message: error instanceof Error ? error.message : String(error),
          });
        });
    },
    idle: () => queue,
  };
};

export const assistantPayloadText = (payloadJson: string): string => {
  try {
    const message = JSON.parse(payloadJson) as { content?: unknown };
    if (typeof message.content === "string") return message.content;
    if (!Array.isArray(message.content)) return "";
    return message.content
      .flatMap((block) =>
        block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
          ? [(block as { text: string }).text]
          : [],
      )
      .join("\n\n");
  } catch {
    return "";
  }
};
