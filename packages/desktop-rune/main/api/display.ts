import fs from "node:fs/promises";
import { watch, type Dirent, type FSWatcher } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { BrowserWindow } from "../../host/platform/index.ts";
import {
  readConfiguredCanvasShareBaseUrl,
  resolveSharedCanvasPayload,
} from "../services/canvas-share-service.js";
import type { SharedViewTake } from "../services/shared-view-take.js";
import {
  listDeferredDeletes,
  purgeAllDeferredDeletes,
  purgeDeferredDelete,
} from "@stella/node-shared/tools/deferred-delete";
import type { LocalChatHistoryService } from "../services/local-chat-history-service.js";
import { extractLocalFileLinkPaths } from "@stella/contracts/local-file-links";
import { isCloudWorkspacePath } from "@stella/contracts/cloud-world-paths";
import { isAssetDocumentPath } from "@stella/contracts/html-relative-assets";
import type { LocalChatEventRecord } from "@stella/node-shared/storage/shared";
import {
  MAX_DISPLAY_FILE_BYTES,
  planDisplayFileRead,
} from "./display-read-limit.js";
import {
  EVIDENCE_THUMBNAIL_CONTENT_TYPE,
  isEvidenceThumbnailSource,
} from "@stella/contracts/chat-evidence-thumbnails";
import { renderDesktopEvidenceThumbnail } from "../services/evidence-thumbnail.js";
import { snapshotPage } from "../services/page-snapshot.js";
import {
  isHtmlPagePath,
  PAGE_PREVIEW_CONTENT_TYPE,
  PAGE_PREVIEW_SOURCE_MAX_BYTES,
} from "@stella/contracts/page-preview";
import {
  readCanvasActionManifest,
  type CanvasAction,
} from "@stella/contracts/canvas-actions";
import {
  canvasActionsOfLocalFile,
  canvasUrlForLocalFile,
  isRegisteredCanvasUrl,
  MAX_CANVAS_HTML_BYTES,
  registerCanvasHtml,
  setCanvasDocumentAssetReader,
} from "../source/canvas-protocol.js";
import {
  linkedPathsGrant,
  localChatLinkedPaths,
  pathAndAncestors,
} from "../services/remote-file-grants.js";
import type { PeerDeviceFiles } from "../services/peer-device-files.js";
import {
  DEVICE_FILE_READ_LIMITS,
  DEVICE_FOLDER_CONTENT_TYPE,
  deviceFileReadRanges,
  parseDeviceFolderListing,
  type DeviceFileStat,
  type DeviceFolderEntry,
  type DeviceFolderListing,
} from "@stella/contracts/device-file-reads";
import type { CloudConversationFileGrants } from "../services/cloud-conversation-file-grants.js";
import type { DeviceFileLocator } from "../services/device-file-locator.js";
import {
  deviceFileMissingText,
  deviceFileUnavailableText,
  type DeviceFileSource,
} from "@stella/contracts/device-files";
import { describeMediaSource } from "../source/media-protocol.js";
import {
  publicDeviceFileSource,
  resolveDeviceFileSource,
  type DeviceFileSourceDeps,
  type ResolvedDeviceFileSource,
} from "../services/device-file-source.js";
import type {
  CanvasHtmlEntry,
  DisplayFolderListing,
  DisplayPathStat,
  DisplayReadFileResult,
  DisplayTrashItem,
  DisplayTrashPurgeResult,
} from "@stella/contracts/desktop/desktop-types";
import { notify, subscribe } from "./define.js";
import { driveLocalCopy, readyDriveFile } from "../services/drive-files.js";
import {
  displayCanvasHtmlChanged,
  displayOpenShareLink,
  displayUpdate,
} from "./events.js";
import { t } from "../services/i18n-service.js";

type DisplayApiOptions = {
  getStellaAppDir: () => string | null;
  getStellaDataDir: () => string | null;
  localChatHistoryService?: LocalChatHistoryService;
  getAuthToken?: () => Promise<string | null>;
  cloudFileGrants?: CloudConversationFileGrants;
  deviceFileLocator?: DeviceFileLocator;
  getDeviceId?: () => string | null;
  piLinkedFiles?: (conversationId: string) => Promise<readonly string[]>;
  peerDeviceFiles?: PeerDeviceFiles;
  getActiveConversationId?: () => string | null;
  sharedViewTake?: SharedViewTake | null;
};

const MIME_BY_EXTENSION: Record<string, string> = {
  ".pdf": "application/pdf",
  ".md": "text/markdown",
  ".mdx": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".c": "text/plain",
  ".cc": "text/plain",
  ".cpp": "text/plain",
  ".cs": "text/plain",
  ".css": "text/css",
  ".go": "text/plain",
  ".h": "text/plain",
  ".hpp": "text/plain",
  ".html": "text/html",
  ".java": "text/plain",
  ".js": "text/javascript",
  ".jsx": "text/javascript",
  ".json": "application/json",
  ".kt": "text/plain",
  ".mjs": "text/javascript",
  ".php": "text/plain",
  ".py": "text/x-python",
  ".rb": "text/plain",
  ".rs": "text/plain",
  ".scss": "text/x-scss",
  ".sh": "text/x-shellscript",
  ".sql": "application/sql",
  ".svelte": "text/plain",
  ".swift": "text/plain",
  ".toml": "text/plain",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".vue": "text/plain",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/mp4",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".obj": "text/plain",
  ".stl": "application/sla",
  ".bin": "application/octet-stream",
};

const ALLOWED_EXTENSIONS = new Set(Object.keys(MIME_BY_EXTENSION));

const MAX_RANGE_READ_BYTES = 2 * DEVICE_FILE_READ_LIMITS.rangeBytes;
const MAX_FOLDER_MANIFEST_BYTES = 1024 * 1024;

const listLocalFolder = async (
  folderPath: string,
): Promise<DeviceFolderListing> => {
  const dirents = await fs.readdir(folderPath, { withFileTypes: true });
  const visible = dirents.filter((entry) => !entry.name.startsWith("."));
  const entries: DeviceFolderEntry[] = [];
  for (const entry of visible) {
    if (entries.length >= DEVICE_FILE_READ_LIMITS.folderEntries) break;
    const entryPath = path.join(folderPath, entry.name);
    const stats = await fs.stat(entryPath).catch(() => null);
    if (!stats || (!stats.isFile() && !stats.isDirectory())) continue;
    entries.push({
      name: entry.name,
      path: entryPath,
      kind: stats.isDirectory() ? "directory" : "file",
      sizeBytes: stats.isDirectory() ? 0 : stats.size,
      modifiedAt: stats.mtimeMs,
    });
  }
  entries.sort((a, b) =>
    a.kind === b.kind
      ? a.name.localeCompare(b.name, undefined, { numeric: true })
      : a.kind === "directory"
        ? -1
        : 1,
  );
  return {
    path: folderPath,
    entries,
    truncated: visible.length > entries.length,
  };
};

const CANVAS_TITLE_SCAN_BYTES = 8192;
const CANVAS_TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/i;

const canvasDocumentTitle = async (
  filePath: string,
): Promise<string | null> => {
  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(filePath, "r");
    const buffer = Buffer.alloc(CANVAS_TITLE_SCAN_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const title = CANVAS_TITLE_RE.exec(
      buffer.subarray(0, bytesRead).toString("utf8"),
    )?.[1];
    if (!title) return null;
    const decoded = title
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, " ")
      .trim();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
};

export const isDisplayReadPathInLocalChatFiles = (
  events: ReadonlyArray<LocalChatEventRecord>,
  requestedPath: string,
): boolean => {
  const resolvedRequestedPath = path.resolve(requestedPath);
  for (const event of events) {
    const payload = event.payload;
    if (!payload || typeof payload !== "object") continue;

    const responseText =
      event.type === "assistant_message" && typeof payload.text === "string"
        ? payload.text
        : event.type === "agent-completed" && typeof payload.result === "string"
          ? payload.result
          : "";
    for (const filePath of extractLocalFileLinkPaths(responseText)) {
      if (path.resolve(filePath) === resolvedRequestedPath) {
        return true;
      }
    }
  }
  return false;
};

const MOBILE_READABLE_DATA_SUBDIRS = ["outputs", "media"] as const;

export const REMOTE_VIEW_DENIAL_PREFIX = "Not available in phone view: ";

const isPathInside = (candidate: string, base: string): boolean =>
  candidate === base || candidate.startsWith(base + path.sep);

/**
 * Resolves the deepest existing ancestor of `target` and re-appends the part
 * that does not exist yet.
 *
 * A plain `realpath` is not enough on its own: it throws for a file that has
 * not been written yet, and the caller still needs those to reach the handler's
 * soft "missing" result rather than being refused. Resolving the ancestor also
 * normalizes symlinked parents (on macOS the temp and home trees sit behind
 * `/var` -> `/private/var`), which a lexical comparison would get wrong.
 */
const resolveThroughSymlinks = async (target: string): Promise<string> => {
  let current = target;
  const trailing: string[] = [];
  for (;;) {
    try {
      return path.join(await fs.realpath(current), ...trailing.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return target;
      trailing.push(path.basename(current));
      current = parent;
    }
  }
};

export const isMobileReadableStellaPath = async (
  resolvedPath: string,
  stellaDataDir: string | null,
): Promise<boolean> => {
  if (!stellaDataDir) return false;
  const realPath = await resolveThroughSymlinks(resolvedPath);
  const realDataDir = await resolveThroughSymlinks(path.resolve(stellaDataDir));
  return MOBILE_READABLE_DATA_SUBDIRS.some((subdir) =>
    isPathInside(realPath, path.join(realDataDir, subdir)),
  );
};

const assertNotCloudWorkspacePath = (filePath: string): void => {
  if (!isCloudWorkspacePath(filePath)) return;
  throw new Error(
    "This file lives in Stella's cloud workspace, not on this computer, so it can't be opened here. Ask Stella to put it in your Drive.",
  );
};

const pageThumbnail = async (filePath: string): Promise<Buffer | null> => {
  const stats = await fs.stat(filePath).catch(() => null);
  if (!stats?.isFile() || stats.size > PAGE_PREVIEW_SOURCE_MAX_BYTES) return null;
  return await snapshotPage({ kind: "file", filePath });
};

export const createDisplayApi = (options: DisplayApiOptions) => {
  const requireStellaDataDir = () => {
    const stellaDataDir = options.getStellaDataDir();
    if (!stellaDataDir) {
      throw new Error("Stella home is unavailable.");
    }
    return stellaDataDir;
  };

  const deviceFileDeps = (): DeviceFileSourceDeps | null =>
    options.deviceFileLocator
      ? {
          locator: options.deviceFileLocator,
          getDeviceId: () => options.getDeviceId?.() ?? null,
        }
      : null;

  let canvasHtmlWatcher: { dir: string; watcher: FSWatcher } | null = null;
  const watchCanvasHtmlDir = async (htmlDir: string) => {
    if (canvasHtmlWatcher?.dir === htmlDir) return;
    canvasHtmlWatcher?.watcher.close();
    canvasHtmlWatcher = null;
    await fs.mkdir(htmlDir, { recursive: true });
    const watcher = watch(htmlDir, { persistent: false }, (_type, name) => {
      if (name && !name.endsWith(".html")) return;
      displayCanvasHtmlChanged.broadcast(BrowserWindow.getAllWindows());
    });
    watcher.on("error", () => {
      watcher.close();
      if (canvasHtmlWatcher?.watcher === watcher) canvasHtmlWatcher = null;
    });
    canvasHtmlWatcher = { dir: htmlDir, watcher };
  };

  const conversationOf = (payload: { conversationId?: unknown } | undefined) =>
    typeof payload?.conversationId === "string"
      ? payload.conversationId.trim()
      : "";

  const rangeOf = (payload: {
    offset?: unknown;
    length?: unknown;
  } | undefined): { offset: number; length: number } | null => {
    const offset = payload?.offset;
    const length = payload?.length;
    if (offset === undefined && length === undefined) return null;
    if (
      typeof offset !== "number" ||
      typeof length !== "number" ||
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 1
    ) {
      throw new Error("display:readFile offset and length must be whole numbers.");
    }
    return { offset, length: Math.min(length, MAX_RANGE_READ_BYTES) };
  };

  const readPeerBytes = async (
    deviceId: string,
    requestedPath: string,
    from: number,
    to: number,
    conversationId: string,
  ): Promise<{ bytes: Uint8Array; mimeType: string }> => {
    const peers = options.peerDeviceFiles!;
    const parts: Uint8Array[] = [];
    let mimeType = "application/octet-stream";
    let total = 0;
    for (const range of deviceFileReadRanges(to - from)) {
      const part = await peers.read(
        deviceId,
        requestedPath,
        { offset: from + range.offset, length: range.length },
        conversationId,
      );
      mimeType = part.mimeType;
      parts.push(part.bytes);
      total += part.bytes.byteLength;
      if (part.bytes.byteLength < range.length) break;
    }
    const bytes = new Uint8Array(total);
    let cursor = 0;
    for (const part of parts) {
      bytes.set(part, cursor);
      cursor += part.byteLength;
    }
    return { bytes, mimeType };
  };

  const findPeerHolder = async (
    requestedPath: string,
    conversationId: string,
    source: ResolvedDeviceFileSource | null,
    access: { remote: boolean },
  ) => {
    if (access.remote || !options.peerDeviceFiles) return null;
    const preferred =
      source && (source.kind === "drive" || source.kind === "elsewhere")
        ? (source.deviceId ?? null)
        : null;
    return await options.peerDeviceFiles
      .findHolder(requestedPath, { preferred, conversationId })
      .catch(() => null);
  };

  const readFromOwningDevice = async (
    requestedPath: string,
    resolvedPath: string,
    maxBytes: unknown,
    mimeType: string,
    range: { offset: number; length: number } | null,
    conversationId: string,
    access: { remote: boolean },
  ) => {
    const source = await resolveDeviceFileSource(
      requestedPath,
      deviceFileDeps(),
    );
    if (source.kind === "local") {
      return null;
    }
    const holder = await findPeerHolder(requestedPath, conversationId, source, access);
    if (holder) {
      if (holder.stat.kind !== "file") {
        throw new Error(`display:readFile target is not a file: ${resolvedPath}`);
      }
      const sizeBytes = holder.stat.sizeBytes;
      let from = 0;
      let to: number;
      if (range) {
        from = Math.min(range.offset, sizeBytes);
        to = Math.min(sizeBytes, from + range.length);
      } else {
        const plan = planDisplayFileRead(sizeBytes, maxBytes);
        if (!plan.ok) throw new Error(plan.error);
        to = plan.readBytes;
      }
      const read = await readPeerBytes(
        holder.computer.deviceId,
        requestedPath,
        from,
        to,
        conversationId,
      );
      return {
        bytes: read.bytes,
        sizeBytes,
        mimeType: holder.stat.mimeType || read.mimeType || mimeType,
        truncated: !range && read.bytes.byteLength < sizeBytes,
        missing: false as const,
      };
    }
    switch (source.kind) {
      case "drive": {
        const locator = options.deviceFileLocator!;
        if (range) {
          const copy = await locator.readCopy(
            source.drivePath,
            Math.min(source.sizeBytes || MAX_DISPLAY_FILE_BYTES, range.offset + range.length),
          );
          return {
            bytes: copy.bytes.subarray(Math.min(range.offset, copy.bytes.byteLength)),
            sizeBytes: copy.sizeBytes,
            mimeType,
            truncated: false,
            missing: false as const,
          };
        }
        const plan = planDisplayFileRead(source.sizeBytes, maxBytes);
        if (!plan.ok) {
          throw new Error(plan.error);
        }
        const copy = await locator.readCopy(source.drivePath, plan.readBytes);
        return {
          bytes: copy.bytes,
          sizeBytes: copy.sizeBytes,
          mimeType,
          truncated: copy.bytes.byteLength < copy.sizeBytes,
          missing: false as const,
        };
      }
      case "missing":
        return {
          missing: true as const,
          mimeType,
          path: resolvedPath,
          reason: "deleted" as const,
        };
      case "unshared":
        return {
          missing: true as const,
          mimeType,
          path: resolvedPath,
          reason: "unshared" as const,
        };
      case "elsewhere":
      case "unreachable":
        throw new Error(
          deviceFileUnavailableText(
            publicDeviceFileSource(source),
            requestedPath,
            t,
          ),
        );
    }
  };

  const linkSources = (
    conversationId: string,
  ): Array<() => Promise<readonly string[]>> => [
    async () =>
      options.localChatHistoryService
        ? localChatLinkedPaths(
            options.localChatHistoryService.listFiles({
              conversationId,
              limit: 500,
            }).files,
          )
        : [],
    async () =>
      options.cloudFileGrants
        ? await options.cloudFileGrants.listPaths(conversationId)
        : [],
    async () =>
      options.piLinkedFiles
        ? await options.piLinkedFiles(conversationId).catch(() => [])
        : [],
  ];

  const sharedByThisComputer = async (resolved: string): Promise<boolean> => {
    const deviceId = options.getDeviceId?.() ?? null;
    if (!deviceId || !options.deviceFileLocator) return false;
    const recorded = await options.deviceFileLocator
      .recordedBy(pathAndAncestors(resolved).slice(0, 48), deviceId)
      .catch(() => new Set<string>());
    return recorded.size > 0 && (await linkedPathsGrant(resolved, [...recorded]));
  };

  const remoteAccess = async (
    resolved: string,
    conversationId: string,
  ): Promise<"granted" | "elsewhere"> => {
    if (await isMobileReadableStellaPath(resolved, options.getStellaDataDir())) {
      return "granted";
    }
    const here = await fs.lstat(resolved).then(
      () => true,
      () => false,
    );
    if (!here && conversationId) return "elsewhere";
    if (here && conversationId) {
      for (const source of linkSources(conversationId)) {
        if (await linkedPathsGrant(resolved, await source().catch(() => []))) {
          return "granted";
        }
      }
    }
    if (here && (await sharedByThisComputer(resolved))) return "granted";
    if (!conversationId) {
      throw new Error(
        `${REMOTE_VIEW_DENIAL_PREFIX}this file is outside Stella's own outputs and media, and no conversation was supplied to check it against.`,
      );
    }
    throw new Error(
      `${REMOTE_VIEW_DENIAL_PREFIX}Stella didn't share this file in the conversation, so it can only be opened on the computer that has it.`,
    );
  };

  const authorizePath = async (
    payload: { filePath?: unknown; conversationId?: unknown } | undefined,
    access: { remote: boolean },
  ) => {
    const requestedPath =
      typeof payload?.filePath === "string" ? payload.filePath.trim() : "";
    if (!requestedPath) {
      throw new Error("display:readFile requires a filePath.");
    }
    assertNotCloudWorkspacePath(requestedPath);
    const resolved = path.resolve(requestedPath);
    const conversationId = conversationOf(payload);
    const elsewhere = access.remote
      ? (await remoteAccess(resolved, conversationId)) === "elsewhere"
      : false;
    return { requestedPath, resolved, conversationId, elsewhere };
  };

  const authorizeDisplayRead = async (
    payload:
      | {
          filePath?: unknown;
          conversationId?: unknown;
        }
      | undefined,
    access: { remote: boolean },
  ) => {
    const authorized = await authorizePath(payload, access);
    const extension = path.extname(authorized.resolved).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(extension)) {
      throw new Error(
        `display:readFile only supports: ${Array.from(ALLOWED_EXTENSIONS).join(", ")}`,
      );
    }
    const mimeType = MIME_BY_EXTENSION[extension] ?? "application/octet-stream";
    return { ...authorized, mimeType };
  };

  const readDisplayFile = async (
    payload:
      | {
          filePath?: unknown;
          conversationId?: unknown;
          maxBytes?: unknown;
          offset?: unknown;
          length?: unknown;
        }
      | undefined,
    access: { remote: boolean },
  ) => {
    const { requestedPath, resolved, mimeType, conversationId, elsewhere } =
      await authorizeDisplayRead(payload, access);
    const range = rangeOf(payload);
    const viewerConversation =
      conversationId || (access.remote ? "" : (options.getActiveConversationId?.() ?? ""));

    let stats: Awaited<ReturnType<typeof fs.stat>> | null = null;
    if (!elsewhere) {
      const notReady = await readyDriveFile(resolved);
      if (notReady) throw new Error(notReady);
      try {
        stats = await fs.stat(resolved);
      } catch (caught) {
        if (
          !caught ||
          typeof caught !== "object" ||
          (caught as NodeJS.ErrnoException).code !== "ENOENT"
        ) {
          throw caught;
        }
      }
    }
    if (!stats) {
      const remote = await readFromOwningDevice(
        requestedPath,
        resolved,
        payload?.maxBytes,
        mimeType,
        range,
        viewerConversation,
        access,
      );
      if (remote) return remote;
      stats = await fs.stat(resolved);
    }
    if (!stats.isFile()) {
      throw new Error(`display:readFile target is not a file: ${resolved}`);
    }

    if (range) {
      const from = Math.min(range.offset, stats.size);
      const length = Math.min(range.length, stats.size - from);
      const handle = await fs.open(resolved, "r");
      let buffer = Buffer.alloc(length);
      try {
        const { bytesRead } = await handle.read(buffer, 0, length, from);
        if (bytesRead < length) buffer = buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
      return {
        bytes: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
        sizeBytes: stats.size,
        mimeType,
        truncated: false,
        missing: false as const,
      };
    }

    const plan = planDisplayFileRead(stats.size, payload?.maxBytes);
    if (!plan.ok) {
      throw new Error(plan.error);
    }

    let buffer: Buffer;
    if (plan.readBytes === stats.size) {
      buffer = await fs.readFile(resolved);
    } else {
      const handle = await fs.open(resolved, "r");
      try {
        buffer = Buffer.alloc(plan.readBytes);
        const { bytesRead } = await handle.read(buffer, 0, plan.readBytes, 0);
        if (bytesRead < plan.readBytes) {
          buffer = buffer.subarray(0, bytesRead);
        }
      } finally {
        await handle.close();
      }
    }
    const bytes = new Uint8Array(
      buffer.buffer,
      buffer.byteOffset,
      buffer.byteLength,
    );
    return {
      bytes,
      sizeBytes: stats.size,
      mimeType,
      truncated: buffer.byteLength < stats.size,
      missing: false as const,
    };
  };

  const mimeTypeOf = (filePath: string) =>
    MIME_BY_EXTENSION[path.extname(filePath).toLowerCase()] ??
    "application/octet-stream";

  const statPath = async (
    payload: { filePath?: unknown; conversationId?: unknown } | undefined,
    access: { remote: boolean },
  ): Promise<DeviceFileStat & { deviceName?: string; deviceId?: string }> => {
    const { requestedPath, resolved, conversationId, elsewhere } =
      await authorizePath(payload, access);
    const stats = elsewhere ? null : await fs.stat(resolved).catch(() => null);
    if (stats) {
      return {
        kind: stats.isDirectory() ? "directory" : "file",
        sizeBytes: stats.isDirectory() ? 0 : stats.size,
        mimeType: stats.isDirectory() ? "inode/directory" : mimeTypeOf(resolved),
        modifiedAt: stats.mtimeMs,
      };
    }
    const viewerConversation =
      conversationId || (access.remote ? "" : (options.getActiveConversationId?.() ?? ""));
    const source = await resolveDeviceFileSource(requestedPath, deviceFileDeps());
    const holder = await findPeerHolder(requestedPath, viewerConversation, source, access);
    if (holder) {
      return {
        ...holder.stat,
        deviceId: holder.computer.deviceId,
        deviceName: holder.computer.label,
      };
    }
    if (source.kind === "drive") {
      if (source.contentType === DEVICE_FOLDER_CONTENT_TYPE) {
        return {
          kind: "directory",
          sizeBytes: 0,
          mimeType: "inode/directory",
          modifiedAt: 0,
          deviceName: source.deviceName,
        };
      }
      return {
        kind: "file",
        sizeBytes: source.sizeBytes,
        mimeType: source.contentType || mimeTypeOf(resolved),
        modifiedAt: 0,
        deviceName: source.deviceName,
      };
    }
    throw new Error(
      deviceFileUnavailableText(
        source.kind === "local" ? { kind: "missing" } : publicDeviceFileSource(source),
        requestedPath,
        t,
      ),
    );
  };

  const listFolder = async (
    payload: { filePath?: unknown; conversationId?: unknown } | undefined,
    access: { remote: boolean },
  ): Promise<DeviceFolderListing & { deviceName?: string }> => {
    const { requestedPath, resolved, conversationId, elsewhere } =
      await authorizePath(payload, access);
    const stats = elsewhere ? null : await fs.stat(resolved).catch(() => null);
    if (stats) {
      if (!stats.isDirectory()) {
        throw new Error(t("desktop.display.notAFolder", { path: resolved }));
      }
      return await listLocalFolder(resolved);
    }
    const viewerConversation =
      conversationId || (access.remote ? "" : (options.getActiveConversationId?.() ?? ""));
    const source = await resolveDeviceFileSource(requestedPath, deviceFileDeps());
    const holder = await findPeerHolder(requestedPath, viewerConversation, source, access);
    if (holder) {
      const listing = await options.peerDeviceFiles!.list(
        holder.computer.deviceId,
        requestedPath,
        viewerConversation,
      );
      return { ...listing, deviceName: holder.computer.label };
    }
    if (
      source.kind === "drive" &&
      source.contentType === DEVICE_FOLDER_CONTENT_TYPE &&
      options.deviceFileLocator
    ) {
      const copy = await options.deviceFileLocator.readCopy(
        source.drivePath,
        MAX_FOLDER_MANIFEST_BYTES,
      );
      const listing = parseDeviceFolderListing(
        JSON.parse(Buffer.from(copy.bytes).toString("utf8")),
      );
      if (listing) return { ...listing, deviceName: source.deviceName };
    }
    throw new Error(
      deviceFileUnavailableText(
        source.kind === "local" ? { kind: "missing" } : publicDeviceFileSource(source),
        requestedPath,
        t,
      ),
    );
  };

  const mediaSource = async (
    payload?: { filePath?: unknown },
  ): Promise<DeviceFileSource> => {
    const filePath =
      typeof payload?.filePath === "string" ? payload.filePath.trim() : "";
    if (!filePath) {
      throw new Error("display:mediaSource requires a filePath.");
    }
    try {
      assertNotCloudWorkspacePath(filePath);
    } catch (caught) {
      return {
        kind: "unreachable",
        message: caught instanceof Error ? caught.message : String(caught),
      };
    }
    const notReady = await readyDriveFile(filePath);
    if (notReady) return { kind: "unreachable", message: notReady };
    return await describeMediaSource(filePath);
  };

  const listCanvasHtml = async () => {
    const htmlDir = path.join(requireStellaDataDir(), "outputs", "html");
    await watchCanvasHtmlDir(htmlDir);
    let entries: Dirent<string>[];
    try {
      entries = await fs.readdir(htmlDir, { withFileTypes: true });
    } catch (caught) {
      if (
        caught &&
        typeof caught === "object" &&
        (caught as NodeJS.ErrnoException).code === "ENOENT"
      ) {
        return [];
      }
      throw caught;
    }

    const items = await Promise.all(
      entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".html"))
        .map(async (entry) => {
          const filePath = path.join(htmlDir, entry.name);
          const stats = await fs.stat(filePath);
          const slug = entry.name.slice(0, -".html".length);
          return {
            filePath,
            slug,
            title:
              (await canvasDocumentTitle(filePath)) ??
              slug
                .replace(/[-_]+/g, " ")
                .replace(/\b\w/g, (char: string) => char.toUpperCase()),
            createdAt: stats.mtimeMs,
          };
        }),
    );

    return items.sort((a, b) => a.createdAt - b.createdAt);
  };

  const openSharedCanvas = async (payload?: { url?: unknown }) => {
    const url = typeof payload?.url === "string" ? payload.url.trim() : "";
    if (!url) return null;
    return await resolveSharedCanvasPayload({
      url,
      baseUrl: readConfiguredCanvasShareBaseUrl(),
      stellaDataDir: requireStellaDataDir(),
      sharedViewTake: options.sharedViewTake ?? null,
    });
  };

  const canvasFileUrl = async (payload?: { filePath?: unknown }) => {
    const filePath =
      typeof payload?.filePath === "string" ? payload.filePath.trim() : "";
    if (!filePath) {
      throw new Error("display:canvasFileUrl requires a filePath.");
    }
    assertNotCloudWorkspacePath(filePath);
    const url = await canvasUrlForLocalFile(filePath);
    if (url) {
      const actions = await canvasActionsOfLocalFile(filePath);
      return actions.length > 0 ? { url, actions } : { url };
    }
    const read = await readDisplayFile(
      { filePath, maxBytes: MAX_CANVAS_HTML_BYTES },
      { remote: false },
    );
    if (read.missing) {
      return {
        missing: true as const,
        message: deviceFileMissingText(read.reason, filePath, t),
      };
    }
    if (read.truncated) {
      throw new Error(
        `Canvas too large to display (${read.sizeBytes} bytes, limit ${MAX_CANVAS_HTML_BYTES}).`,
      );
    }
    const bytes = Buffer.from(
      read.bytes.buffer,
      read.bytes.byteOffset,
      read.bytes.byteLength,
    );
    const html = bytes.toString("utf8");
    const actions = readCanvasActionManifest(html);
    return {
      url: registerCanvasHtml(html, filePath),
      ...(actions.length > 0 ? { actions } : {}),
    };
  };

  setCanvasDocumentAssetReader(async (filePath, range, maxBytes) => {
    const payload = range
      ? { filePath, offset: range.offset, length: range.length }
      : { filePath, maxBytes };
    const read = await readDisplayFile(payload, { remote: false }).catch(
      () => readDisplayFile(payload, { remote: false }),
    );
    if (read.missing) return null;
    return { bytes: read.bytes, sizeBytes: read.sizeBytes, mimeType: read.mimeType };
  });

  setCanvasDocumentAssetReader(async (filePath, range, maxBytes) => {
    const locator = options.deviceFileLocator;
    const drivePath = filePath.replace(/^\/+/u, "");
    if (!locator || !drivePath) return null;
    const file = await locator.copyUrl(drivePath).catch(() => null);
    if (!file) return null;
    const limit = range ? range.length : maxBytes;
    const offset = range?.offset ?? 0;
    if (offset >= file.sizeBytes) {
      return { bytes: new Uint8Array(), sizeBytes: file.sizeBytes, mimeType: file.contentType };
    }
    const end = Math.min(file.sizeBytes, offset + limit) - 1;
    const response = await fetch(file.url, {
      headers: { Range: `bytes=${offset}-${end}` },
      signal: AbortSignal.timeout(120_000),
    }).catch(() => null);
    if (!response || (response.status !== 206 && response.status !== 200)) return null;
    let bytes = new Uint8Array(await response.arrayBuffer());
    // A server that ignored the range sent the whole file.
    if (response.status === 200 && offset > 0) bytes = bytes.subarray(offset);
    if (bytes.byteLength > end - offset + 1) bytes = bytes.subarray(0, end - offset + 1);
    return { bytes, sizeBytes: file.sizeBytes, mimeType: file.contentType };
  }, "drive");

  const canvasHtmlUrl = (payload?: { html?: unknown; drivePath?: unknown }) => {
    const html = typeof payload?.html === "string" ? payload.html : "";
    if (!html) {
      throw new Error("display:canvasHtmlUrl requires html.");
    }
    const drivePath =
      typeof payload?.drivePath === "string"
        ? payload.drivePath.trim().replace(/^\/+/u, "")
        : "";
    if (drivePath && isAssetDocumentPath(drivePath)) {
      return { url: registerCanvasHtml(html, `/${drivePath}`, "drive") };
    }
    return { url: registerCanvasHtml(html) };
  };

  const MAX_DRIVE_CANVAS_CACHE = 24;
  const driveCanvasCache = new Map<
    string,
    { url: string; actions: CanvasAction[]; version: string }
  >();

  const canvasDriveUrl = async (
    payload?: { drivePath?: unknown; version?: unknown; forceRefresh?: unknown },
  ) => {
    const drivePath =
      typeof payload?.drivePath === "string"
        ? payload.drivePath.trim().replace(/^\/+/u, "")
        : "";
    if (!drivePath || !/\.html?$/iu.test(drivePath)) {
      throw new Error("display:canvasDriveUrl requires an HTML drivePath.");
    }
    const locator = options.deviceFileLocator;
    if (!locator) throw new Error(t("desktop.display.driveUnavailable"));
    const forceRefresh = payload?.forceRefresh === true;
    const expectedVersion =
      typeof payload?.version === "string" && payload.version.length > 0
        ? payload.version
        : null;
    if (forceRefresh) {
      locator.forgetCopyUrls(drivePath.slice(0, drivePath.lastIndexOf("/") + 1));
    }
    const file = await locator.copyUrl(drivePath, { fresh: forceRefresh });
    const resolvedFile =
      !forceRefresh && expectedVersion && file.version !== expectedVersion
        ? (locator.forgetCopyUrls(drivePath.slice(0, drivePath.lastIndexOf("/") + 1)),
          await locator.copyUrl(drivePath, { fresh: true }))
        : file;
    const cacheKey = `${drivePath}\0${resolvedFile.version}`;
    if (!forceRefresh) {
      const cached = driveCanvasCache.get(cacheKey);
      if (cached && isRegisteredCanvasUrl(cached.url)) {
        driveCanvasCache.delete(cacheKey);
        driveCanvasCache.set(cacheKey, cached);
        return {
          url: cached.url,
          ...(cached.actions.length > 0 ? { actions: cached.actions } : {}),
          version: cached.version,
        };
      }
    }
    if (resolvedFile.sizeBytes > MAX_CANVAS_HTML_BYTES) {
      throw new Error(
        `This page is too large to show here (${Math.round(resolvedFile.sizeBytes / (1024 * 1024))} MB, limit ${MAX_CANVAS_HTML_BYTES / (1024 * 1024)} MB).`,
      );
    }
    const copy = await locator.readCopy(drivePath, MAX_CANVAS_HTML_BYTES);
    if (copy.bytes.byteLength < copy.sizeBytes) throw new Error(t("shell.display.canvas.loadFailed"));
    const html = Buffer.from(
      copy.bytes.buffer,
      copy.bytes.byteOffset,
      copy.bytes.byteLength,
    ).toString("utf8");
    if (!html.trim()) throw new Error(t("shell.display.preview.emptyTitle"));
    const actions = readCanvasActionManifest(html);
    const url = registerCanvasHtml(html, `/${drivePath}`, "drive");
    driveCanvasCache.delete(cacheKey);
    driveCanvasCache.set(cacheKey, { url, actions, version: resolvedFile.version });
    while (driveCanvasCache.size > MAX_DRIVE_CANVAS_CACHE) {
      const oldest = driveCanvasCache.keys().next().value;
      if (oldest === undefined) break;
      driveCanvasCache.delete(oldest);
    }
    return {
      url,
      ...(actions.length > 0 ? { actions } : {}),
      version: resolvedFile.version,
    };
  };

  return {
    api: {
      display: {
        onUpdate: subscribe(displayUpdate),
        readFile: async (
          filePath: string,
          options?: { conversationId?: string | null; maxBytes?: number },
        ): Promise<DisplayReadFileResult> =>
          await readDisplayFile(
            {
              filePath,
              conversationId: options?.conversationId,
              maxBytes: options?.maxBytes,
            },
            { remote: false },
          ),
        mediaSource: async (filePath: string) => await mediaSource({ filePath }),
        statPath: async (
          filePath: string,
          options?: { conversationId?: string | null },
        ): Promise<DisplayPathStat> =>
          await statPath(
            { filePath, conversationId: options?.conversationId },
            { remote: false },
          ),
        listFolder: async (
          filePath: string,
          options?: { conversationId?: string | null },
        ): Promise<DisplayFolderListing> =>
          await listFolder(
            { filePath, conversationId: options?.conversationId },
            { remote: false },
          ),
        setSelectedDevice: notify((deviceId: string | null) => {
          options.peerDeviceFiles?.setSelectedDevice(
            typeof deviceId === "string" ? deviceId : null,
          );
        }),
        listCanvasHtml: async (): Promise<CanvasHtmlEntry[]> => await listCanvasHtml(),
        onCanvasHtmlChanged: subscribe(displayCanvasHtmlChanged),
        openSharedCanvas: async (payload: {
          url: string;
        }): Promise<({ kind: "canvas-html" } & CanvasHtmlEntry) | { kind: "shared-view" } | null> =>
          await openSharedCanvas(payload),
        onOpenShareLink: subscribe(displayOpenShareLink),
        canvasFileUrl: async (filePath: string) => await canvasFileUrl({ filePath }),
        canvasHtmlUrl: async (html: string, options?: { drivePath?: string }) =>
          canvasHtmlUrl({
            html,
            ...(options?.drivePath ? { drivePath: options.drivePath } : {}),
          }),
        canvasDriveUrl: async (
          drivePath: string,
          options?: { version?: string; forceRefresh?: boolean },
        ) =>
          await canvasDriveUrl({
            drivePath,
            ...(options?.version ? { version: options.version } : {}),
            ...(options?.forceRefresh ? { forceRefresh: true } : {}),
          }),
        /** Whether this computer's Drive folder holds all of an account Drive file, so viewers can read it from disk. */
        driveLocalCopy: async (drivePath: string, options?: { download?: boolean }) => {
          const local = await driveLocalCopy(drivePath);
          if (options?.download && local?.state === "online-only") {
            const notReady = await readyDriveFile(local.path);
            if (!notReady) return await driveLocalCopy(drivePath);
          }
          return local;
        },
        listTrash: async (): Promise<{ items: DisplayTrashItem[]; errors: string[] }> =>
          await listDeferredDeletes({ stellaDataDir: requireStellaDataDir() }),
        forceDeleteTrash: async (payload: {
          id?: string;
          all?: boolean;
        }): Promise<DisplayTrashPurgeResult> => {
          const stellaDataDir = requireStellaDataDir();
          if (payload?.all === true) {
            return await purgeAllDeferredDeletes({ stellaDataDir });
          }
          const id = typeof payload?.id === "string" ? payload.id : "";
          return await purgeDeferredDelete(id, { stellaDataDir });
        },
      },
    },
    readFileForRequest: (payload: {
      filePath?: unknown;
      conversationId?: unknown;
      offset?: unknown;
      length?: unknown;
    }) => readDisplayFile(payload, { remote: true }),
    statForRequest: (payload: { filePath?: unknown; conversationId?: unknown }) =>
      statPath(payload, { remote: true }),
    listForRequest: (payload: { filePath?: unknown; conversationId?: unknown }) =>
      listFolder(payload, { remote: true }),
    readThumbnailForRequest: async (payload: {
      filePath?: unknown;
      conversationId?: unknown;
    }) => {
      const { resolved, elsewhere } = await authorizeDisplayRead(payload, {
        remote: true,
      });
      const page = !elsewhere && isHtmlPagePath(resolved);
      const thumbnail = page
        ? await pageThumbnail(resolved)
        : !elsewhere && isEvidenceThumbnailSource(resolved)
          ? await renderDesktopEvidenceThumbnail(resolved)
          : null;
      if (thumbnail) {
        return {
          missing: false as const,
          bytes: new Uint8Array(
            thumbnail.buffer,
            thumbnail.byteOffset,
            thumbnail.byteLength,
          ),
          mimeType: page ? PAGE_PREVIEW_CONTENT_TYPE : EVIDENCE_THUMBNAIL_CONTENT_TYPE,
        };
      }
      if (page) throw new Error(t("desktop.display.noPagePreview"));
      return await readDisplayFile(payload, { remote: true });
    },
  };
};
