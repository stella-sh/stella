import { putSignedUpload } from "@stella/contracts/request-deadline";
import { createHash } from "node:crypto";
import { promises as fs, type Stats } from "node:fs";
import path from "node:path";
import { BackendClient } from "@stella/contracts/backend/client";
import type { DeviceFileRecordInput } from "@stella/contracts/backend/drive";
import { uploadDriveFile } from "@stella/contracts/backend/drive-upload";
import { driveLinkTarget, isCloudWorkspacePath } from "@stella/contracts/cloud-world-paths";
import {
  DEVICE_FILE_COPY_LIMITS,
  deviceFileCopyDigestInput,
  deviceFileCopyDrivePath,
  deviceFileLinkedPath,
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
import { openLinkedSource, registerLinkedFile, safeLinkedSource } from "./linked-file-grants.js";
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
  publishViewFiles: (paths: string[]) => Promise<Record<string, string>>;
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

const fileSignature = (stat: Stats) =>
  `${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeMs}:${stat.mtimeMs}`;

const readBounded = async (
  sourcePath: string,
  maxBytes: number,
  stellaDataDir: string,
): Promise<BoundedReadResult | null> => {
  const handle = await openLinkedSource(sourcePath, stellaDataDir);
  if (!handle) return null;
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
    const signature = fileSignature(finalStat);
    if (bytes.byteLength !== finalStat.size || signature !== fileSignature(openedStat)) {
      throw new Error("File changed while being copied.");
    }
    return { bytes, signature, sizeBytes: bytes.byteLength };
  } finally {
    await handle.close();
  }
};

const htmlDocumentAssets = async (
  documentPath: string,
  stellaDataDir: string,
  preloaded: Map<string, BoundedReadResult>,
  preloadBudget: { remaining: number },
): Promise<string[]> => {
  const read = await readBounded(
    documentPath,
    DEVICE_FILE_COPY_LIMITS.maxFileBytes,
    stellaDataDir,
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

// Match drive.recordDeviceFiles: one invalid path would reject the whole batch.
const recordablePath = (sourcePath: string) =>
  sourcePath.length <= 4_000 && sourcePath.trim() === sourcePath && !/[\u0000-\u001f\u007f]/u.test(sourcePath);

const FOLDER_COPY_FILES = 50;

const folderContents = async (
  folderPath: string,
  stellaDataDir: string,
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
    if (!recordablePath(entryPath) || !(await safeLinkedSource(entryPath, stellaDataDir))) continue;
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
  stellaDataDir: string,
): Promise<{ paths: string[]; preloaded: Map<string, BoundedReadResult> }> => {
  const expanded = new Set(paths);
  const preloaded = new Map<string, BoundedReadResult>();
  const preloadBudget = { remaining: MAX_PRELOAD_TOTAL_BYTES };
  for (const sourcePath of paths) {
    if (!isAssetDocumentPath(sourcePath)) continue;
    for (const asset of await htmlDocumentAssets(sourcePath, stellaDataDir, preloaded, preloadBudget)) {
      expanded.add(asset);
    }
  }
  return { paths: [...expanded], preloaded };
};

type PublishJob = { baseUrl: string; ownerScope: string };

const encodedDriveLink = (value: string) => driveLinkTarget(
  value.split("/").map((part) => encodeURIComponent(part).replace(/'/g, "%27")).join("/"),
);

export const createLinkedFilePublisher = (deps: {
  stellaDataDir: string;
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
  const sourceDigest = (sourcePath: string) => createHash("sha256")
    .update(deviceFileCopyDigestInput(deps.deviceId, sourcePath))
    .digest("hex");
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
        deps.stellaDataDir,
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
      sourceDigest: sourceDigest(sourcePath),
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
    job: PublishJob,
    viewLinks?: Record<string, string>,
  ): Promise<void> => {
    const stillSameOwner = (token = deps.getAuthToken()) => {
      return Boolean(token && deps.ownerScopeOf(token) === job.ownerScope && deps.getBackendUrl()?.trim() === job.baseUrl);
    };
    if (!stillSameOwner()) return;
    const client = new BackendClient({
      baseUrl: job.baseUrl,
      getToken: async () => {
        const token = deps.getAuthToken()?.trim();
        if (!token || !stillSameOwner(token)) {
          throw new Error("The signed-in account changed before these files were copied.");
        }
        return token;
      },
    });
    try {
      const records: DeviceFileRecordInput[] = [];
      const settled = new Map<string, string>();
      // A View grants access only to the explicit references in its authored source.
      const { paths: sourcePaths, preloaded } = viewLinks
        ? { paths, preloaded: new Map<string, BoundedReadResult>() }
        : await withHtmlDocumentAssets(paths, deps.stellaDataDir);
      const filePaths = new Set<string>();
      for (const sourcePath of sourcePaths) {
        if (!recordablePath(sourcePath) || !(await safeLinkedSource(sourcePath, deps.stellaDataDir))) continue;
        const stat = await fs.stat(sourcePath).catch(() => null);
        if (!stat?.isDirectory()) {
          filePaths.add(sourcePath);
          continue;
        }
        if (viewLinks) continue;
        const folder = await folderContents(sourcePath, deps.stellaDataDir).catch(() => null);
        if (!folder) continue;
        for (const inner of folder.files) filePaths.add(inner);
        const manifest = new TextEncoder().encode(JSON.stringify(folder.listing));
        const key = `${job.baseUrl}\0${job.ownerScope}\0${sourcePath}`;
        const signature = `folder:${createHash("sha256").update(manifest).digest("hex")}`;
        if (published.get(key) === signature) continue;
        if (!stillSameOwner()) return;
        const record = await uploadToDrive(
          client,
          deviceFileCopyDrivePath({
            deviceName: deps.deviceName,
            sourceDigest: sourceDigest(sourcePath),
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
            if (!stat.isFile() || !stillSameOwner()) continue;
            const inDrive = drivePathInFolder(sourcePath);
            if (inDrive && viewLinks) {
              viewLinks[sourcePath] = encodedDriveLink(inDrive);
              continue;
            }
            if (!inDrive && paths.includes(sourcePath)) {
              const registered = await registerLinkedFile({
                ...job, sourcePath, stat, deviceId: deps.deviceId, stellaDataDir: deps.stellaDataDir,
              });
              if (!registered) continue;
              if (viewLinks) {
                viewLinks[sourcePath] = encodedDriveLink(deviceFileLinkedPath(sourceDigest(sourcePath), sourcePath));
              }
            }
            const key = `${job.baseUrl}\0${job.ownerScope}\0${sourcePath}`;
            const signature = fileSignature(stat);
            if (published.get(key) === signature) continue;
            if (!stillSameOwner()) return;
            const contentType = contentTypeFor(sourcePath);
            // Already a Drive file (synced, or kept online only here): recorded as itself rather than copied into
            // .devices/. Not in the Drive yet (still uploading): left for a later link.
            if (inDrive) {
              const listed = await client
                .call("drive.list", { prefix: inDrive, order: "path", limit: 1 })
                .then((page) => page.files[0] ?? null, () => null);
              // An online-only file may be represented by a zero-byte local placeholder.
              if (listed?.path === inDrive && (listed.sizeBytes === stat.size || stat.size === 0)) {
                fileSlots[slot] = {
                  record: { sourcePath, drivePath: inDrive, sizeBytes: listed.sizeBytes, contentType },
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
              stat.size <= DEVICE_FILE_COPY_LIMITS.maxFileBytes
                ? stat.size
                : 0;
            await copyBudget.acquire(reserveBytes);
            let copy: CopyResult | null;
            try {
              copy =
                stat.size <= DEVICE_FILE_COPY_LIMITS.maxFileBytes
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

  const currentJob = (): PublishJob | null => {
    const baseUrl = deps.getBackendUrl()?.trim();
    const token = deps.getAuthToken();
    const ownerScope = token ? deps.ownerScopeOf(token) : null;
    return baseUrl && ownerScope ? { baseUrl, ownerScope } : null;
  };

  // Serialize across messages and saves, but bound each batch's preloads and uploads.
  const enqueue = (paths: string[], job: PublishJob, links?: Record<string, string>) => {
    const batchSize = DEVICE_FILE_COPY_LIMITS.publishBatchSize;
    const run = queue.then(async () => {
      for (let start = 0; start < paths.length; start += batchSize) {
        try {
          await publishPaths(paths.slice(start, start + batchSize), job, links);
        } catch (error) {
          deps.onLog?.("device_files_record_failed", {
            message: error instanceof Error ? error.message : String(error),
          });
          // A View must not save dangling references; a reply can still publish later links.
          if (links) throw error;
        }
      }
    });
    queue = run.catch(() => undefined);
    return run;
  };

  return {
    publishText: (markdown) => {
      let paths: string[];
      try {
        paths = extractLocalFileLinkPaths(markdown).filter((p) => !isCloudWorkspacePath(p));
      } catch {
        return;
      }
      if (!paths.length) return;
      const job = currentJob();
      if (job) void enqueue(paths, job);
      else deps.onLog?.("device_files_skipped", { files: paths.length, reason: "no_owner_session" });
    },
    publishViewFiles: async (paths) => {
      const job = currentJob();
      if (!job) throw new Error("Sign in to Stella to link local files in a View.");
      const links: Record<string, string> = {};
      await enqueue([...new Set(paths)], job, links);
      const current = currentJob();
      if (current?.ownerScope !== job.ownerScope || current.baseUrl !== job.baseUrl) {
        throw new Error("The signed-in account changed before these files were linked.");
      }
      return links;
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
