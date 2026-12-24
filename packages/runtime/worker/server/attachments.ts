import { fetchWithInactivity, REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import { promises as fsPromises } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resizeImage } from "../../kernel/shared/image-resize.js";
import {
  resolveImageCaps,
  type ImageCapTarget,
  type ImageCaps,
} from "../../kernel/shared/image-caps.js";
import { resolveImageMimeType } from "../../kernel/shared/image-mime.js";
import {
  detectConvertibleImageType,
  parseBase64DataUrl,
  unreadablePictureReason,
} from "../../kernel/shared/image-payload.js";
import type { RuntimeAttachmentRef } from "@stella/contracts/protocol";
import type { DroppedAttachment } from "./dropped-attachments.js";
import { createRuntimeLogger } from "../../kernel/debug.js";

const logger = createRuntimeLogger("worker.server");

export const asTrimmedString = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

const HTTP_URL_RE = /^https?:\/\//i;
const FILE_URL_RE = /^file:\/\//i;
const IMAGE_MATERIALIZE_CONCURRENCY = 4;
const MAX_IMAGE_MATERIALIZE_BYTES = 50 * 1024 * 1024;
const MAX_INFLIGHT_IMAGE_BYTES = 32 * 1024 * 1024;

type ByteBudget = {
  acquire: (bytes: number) => Promise<void>;
  accountExtra: (bytes: number) => void;
  release: (bytes: number) => void;
};

const createImageByteBudget = (limitBytes: number): ByteBudget => {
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
    accountExtra: (bytes: number): void => {
      inFlight += Math.max(0, bytes);
    },
    release: (bytes: number): void => {
      inFlight = Math.max(0, inFlight - Math.max(0, bytes));
      wake();
    },
  };
};

const readLocalImageBounded = async (
  filePath: string,
  maxBytes: number,
  budget: ByteBudget,
): Promise<{ data: Buffer; reserved: number }> => {
  const handle = await fsPromises.open(filePath, "r");
  let reserved = 0;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error("Image attachment is not a regular file");
    }
    if (stat.size <= 0 || stat.size > maxBytes) {
      throw new Error(`Image attachment exceeds ${maxBytes} bytes`);
    }
    reserved = stat.size;
    await budget.acquire(reserved);
    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        stat.size - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return { data: offset === stat.size ? buffer : buffer.subarray(0, offset), reserved };
  } catch (error) {
    if (reserved > 0) budget.release(reserved);
    throw error;
  } finally {
    await handle.close();
  }
};

const readHttpImageBounded = async (
  response: Response,
  maxBytes: number,
  budget: ByteBudget,
): Promise<{ data: Buffer; reserved: number }> => {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Image attachment exceeds ${maxBytes} bytes`);
  }
  const initialReserve =
    Number.isFinite(declared) && declared > 0 ? declared : 1024 * 1024;
  let reserved = initialReserve;
  await budget.acquire(reserved);
  if (!response.body) {
    return { data: Buffer.alloc(0), reserved };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Image attachment exceeds ${maxBytes} bytes`);
      }
      if (total > reserved) {
        const extra = total - reserved;
        budget.accountExtra(extra);
        reserved += extra;
      }
      chunks.push(value);
    }
    const data =
      chunks.length === 0
        ? Buffer.alloc(0)
        : chunks.length === 1
          ? Buffer.isBuffer(chunks[0])
            ? chunks[0]
            : Buffer.from(chunks[0]!.buffer, chunks[0]!.byteOffset, chunks[0]!.byteLength)
          : Buffer.concat(chunks, total);
    return { data, reserved };
  } catch (error) {
    await reader.cancel().catch(() => {});
    budget.release(reserved);
    throw error;
  } finally {
    reader.releaseLock();
  }
};

export type MaterializedImageAttachment = {
  index: number;
  attachment: RuntimeAttachmentRef;
};

const OS_ERROR_REASONS: Record<string, string> = {
  ENOENT: "it no longer exists where it was attached from",
  ENOTDIR: "it no longer exists where it was attached from",
  EACCES: "this computer denied access to it",
  EPERM: "this computer denied access to it",
  EBUSY: "another app has it locked",
  EISDIR: "it is a folder, not a file",
  ENAMETOOLONG: "its path is too long to open",
  EIO: "the disk it is on couldn't be read",
};

const osErrorCode = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z0-9_]+$/.test(code) ? code : undefined;
};

const droppedAttachment = (name: string, error: unknown): DroppedAttachment => {
  const code = osErrorCode(error);
  const reason =
    (code && OS_ERROR_REASONS[code]) ||
    (error instanceof Error && error.message ? error.message : "it couldn't be read");
  return { name, ...(code ? { code } : {}), reason };
};

const localPathOf = (url: string): string =>
  FILE_URL_RE.test(url) ? fileURLToPath(url) : url;

const localCandidates = (attachment: RuntimeAttachmentRef, url: string): string[] => {
  const first = localPathOf(url);
  const original = asTrimmedString(attachment.originalPath);
  return original && original !== first && path.isAbsolute(original) ? [first, original] : [first];
};

const openReadableFile = async (
  candidates: readonly string[],
): Promise<{ filePath: string; size: number }> => {
  let firstError: unknown;
  for (const filePath of candidates) {
    let handle: fsPromises.FileHandle | undefined;
    try {
      handle = await fsPromises.open(filePath, "r");
      const stat = await handle.stat();
      if (stat.isDirectory()) {
        throw Object.assign(new Error("Attachment is a folder"), { code: "EISDIR" });
      }
      if (!stat.isFile()) throw new Error("it isn't a regular file");
      return { filePath, size: stat.size };
    } catch (error) {
      const isFolder = await fsPromises.stat(filePath).then((info) => info.isDirectory(), () => false);
      firstError ??= isFolder
        ? Object.assign(new Error("Attachment is a folder"), { code: "EISDIR" })
        : error;
    } finally {
      await handle?.close().catch(() => {});
    }
  }
  throw firstError;
};

const normalizeAttachmentMimeType = (
  value: string | null | undefined,
): string => value?.split(";")[0]?.trim().toLowerCase() ?? "";

const isImageMimeType = (mimeType: string): boolean =>
  mimeType.startsWith("image/");

const materializeImageBytes = async (
  bytes: Buffer,
  mimeType: string,
  caps?: ImageCaps,
): Promise<{ url: string; mimeType: string }> => {
  try {
    const resized = await resizeImage(bytes, mimeType, caps);
    if (resized) {
      return {
        url: `data:${resized.mimeType};base64,${resized.data}`,
        mimeType: resized.mimeType,
      };
    }
  } catch {
  }
  return {
    url: `data:${mimeType};base64,${bytes.toString("base64")}`,
    mimeType,
  };
};

const resizeImageDataUrl = async (
  dataUrl: string,
  base64Start: number,
  mimeType: string,
  caps?: ImageCaps,
): Promise<{ url: string; mimeType: string }> => {
  try {
    const resized = await resizeImage(
      Buffer.from(dataUrl.slice(base64Start), "base64"),
      mimeType,
      caps,
    );
    if (!resized?.wasResized) return { url: dataUrl, mimeType };
    return {
      url: `data:${resized.mimeType};base64,${resized.data}`,
      mimeType: resized.mimeType,
    };
  } catch {
    return { url: dataUrl, mimeType };
  }
};

const isLocalFileAttachmentUrl = (url: string): boolean =>
  FILE_URL_RE.test(url) || path.isAbsolute(url);

const materializeLocalFileImage = async (
  candidates: readonly string[],
  caps: ImageCaps | undefined,
  budget: ByteBudget,
): Promise<RuntimeAttachmentRef | null> => {
  const { filePath } = await openReadableFile(candidates);
  const { data, reserved } = await readLocalImageBounded(
    filePath,
    MAX_IMAGE_MATERIALIZE_BYTES,
    budget,
  );
  try {
    const mimeType = resolveImageMimeType(filePath, data);
    if (!mimeType) {
      return null;
    }
    const resized = await resizeImage(data, mimeType, caps);
    if (resized) {
      return {
        url: `data:${resized.mimeType};base64,${resized.data}`,
        mimeType: resized.mimeType,
      };
    }
    const convertible = detectConvertibleImageType(data);
    if (convertible) throw new Error(unreadablePictureReason(convertible));
    return {
      url: `data:${mimeType};base64,${data.toString("base64")}`,
      mimeType,
    };
  } finally {
    budget.release(reserved);
  }
};

export const materializeImageAttachments = async (
  attachments: RuntimeAttachmentRef[] | undefined,
  target?: ImageCapTarget,
): Promise<{ images: MaterializedImageAttachment[]; dropped: DroppedAttachment[] }> => {
  const list = attachments ?? [];
  const dropped: DroppedAttachment[] = [];
  if (list.length === 0) return { images: [], dropped };
  const caps = resolveImageCaps({
    ...(target ?? {}),
    imageCount: list.length,
  });
  const imageBudget = createImageByteBudget(MAX_INFLIGHT_IMAGE_BYTES);

  const processOne = async (
    index: number,
    attachment: RuntimeAttachmentRef,
  ): Promise<MaterializedImageAttachment | null> => {
    const url = asTrimmedString(attachment.url);
    if (!url) return null;

    const declaredMimeType = normalizeAttachmentMimeType(attachment.mimeType);
    if (attachment.kind === "file" || (declaredMimeType && !isImageMimeType(declaredMimeType))) {
      return null;
    }

    const identity = {
      kind: "image" as const,
      ...(attachment.name ? { name: attachment.name } : {}),
      ...(attachment.drivePath ? { drivePath: attachment.drivePath } : {}),
      ...(attachment.originalPath ? { originalPath: attachment.originalPath } : {}),
    };

    if (isLocalFileAttachmentUrl(url)) {
      try {
        const localImage = await materializeLocalFileImage(
          localCandidates(attachment, url),
          caps,
          imageBudget,
        );
        if (localImage) {
          return { index, attachment: { ...identity, ...localImage } };
        }
      } catch (error) {
        const lost = droppedAttachment(attachment.name || path.basename(localPathOf(url)) || "image", error);
        dropped.push(lost);
        logger.warn("startChat.attachment-dropped", { url, ...lost });
      }
      return null;
    }

    const hintedMimeType = normalizeAttachmentMimeType(attachment.mimeType);
    const parsedDataUrl = parseBase64DataUrl(url);
    if (parsedDataUrl) {
      const mimeType =
        hintedMimeType || normalizeAttachmentMimeType(parsedDataUrl.mimeType);
      if (!isImageMimeType(mimeType)) {
        return null;
      }
      const approxBytes = Math.floor((parsedDataUrl.base64Length * 3) / 4);
      if (approxBytes > MAX_IMAGE_MATERIALIZE_BYTES) {
        logger.warn("startChat.attachment-materialize-failed", {
          url: `data:${mimeType};base64,...`,
          error: `Image attachment exceeds ${MAX_IMAGE_MATERIALIZE_BYTES} bytes`,
        });
        return null;
      }
      await imageBudget.acquire(approxBytes);
      try {
        const resized = await resizeImageDataUrl(
          url,
          parsedDataUrl.base64Start,
          mimeType,
          caps,
        );
        return {
          index,
          attachment: {
            ...identity,
            url: resized.url,
            mimeType: resized.mimeType,
          },
        };
      } finally {
        imageBudget.release(approxBytes);
      }
    }

    if (!HTTP_URL_RE.test(url)) {
      return null;
    }
    if (hintedMimeType && !isImageMimeType(hintedMimeType)) {
      return null;
    }

    try {
      const response = await fetchWithInactivity(fetch, url, {}, {
        label: "Downloading an attachment",
        idleMs: REQUEST_BUDGET_MS.transferIdle,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        logger.warn("startChat.attachment-materialize-failed", {
          url,
          status: response.status,
          statusText: response.statusText,
        });
        return null;
      }

      const responseMimeType = normalizeAttachmentMimeType(
        response.headers.get("content-type"),
      );
      const mimeType = responseMimeType || hintedMimeType;
      if (!isImageMimeType(mimeType)) {
        await response.body?.cancel().catch(() => {});
        return null;
      }

      const { data: rawBytes, reserved } = await readHttpImageBounded(
        response,
        MAX_IMAGE_MATERIALIZE_BYTES,
        imageBudget,
      );
      try {
        const resized = await materializeImageBytes(rawBytes, mimeType, caps);
        return {
          index,
          attachment: {
            ...identity,
            url: resized.url,
            mimeType: resized.mimeType,
          },
        };
      } finally {
        imageBudget.release(reserved);
      }
    } catch (error) {
      logger.warn("startChat.attachment-materialize-failed", {
        url,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };

  const slots = new Array<MaterializedImageAttachment | null>(list.length).fill(null);
  let cursor = 0;
  const workerCount = Math.min(IMAGE_MATERIALIZE_CONCURRENCY, list.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < list.length) {
        const index = cursor++;
        slots[index] = await processOne(index, list[index]!);
      }
    }),
  );

  const materialized: MaterializedImageAttachment[] = [];
  for (const item of slots) {
    if (item) materialized.push(item);
  }
  return { images: materialized, dropped };
};

const writeAllToHandle = async (
  handle: fsPromises.FileHandle,
  chunk: Uint8Array,
): Promise<void> => {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(
      chunk,
      offset,
      chunk.byteLength - offset,
    );
    if (bytesWritten <= 0) {
      throw new Error("Short write while saving attachment");
    }
    offset += bytesWritten;
  }
};

export const MAX_FILE_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const materializeFileAttachments = async (args: {
  attachments?: RuntimeAttachmentRef[];
  stellaDataDirPath: string;
  conversationId: string;
  includeImages?: boolean;
}): Promise<{ files: RuntimeAttachmentRef[]; dropped: DroppedAttachment[] }> => {
  const files: RuntimeAttachmentRef[] = [];
  const dropped: DroppedAttachment[] = [];
  let dirReady: string | null = null;
  const ensureDir = async (): Promise<string> => {
    if (dirReady) return dirReady;
    const dir = path.join(
      args.stellaDataDirPath,
      "cache",
      "chat-attachments",
      args.conversationId.replace(/[^a-zA-Z0-9_-]/g, "-"),
    );
    await fsPromises.mkdir(dir, { recursive: true, mode: 0o700 });
    dirReady = dir;
    return dir;
  };

  for (const attachment of args.attachments ?? []) {
    const url = asTrimmedString(attachment.url);
    const mimeType = normalizeAttachmentMimeType(attachment.mimeType);
    const isImage =
      attachment.kind === "image" ||
      (attachment.kind !== "file" && Boolean(mimeType) && mimeType.startsWith("image/"));
    if (!url) continue;
    if (isImage && !args.includeImages) continue;
    if (!isImage && attachment.kind !== "file" && !mimeType) continue;
    const name = attachment.name || "attachment";
    try {
      let sourcePath: string;
      let size: number;
      if (isLocalFileAttachmentUrl(url)) {
        ({ filePath: sourcePath, size } = await openReadableFile(localCandidates(attachment, url)));
      } else {
        const parsedDataUrl = parseBase64DataUrl(url);
        if (parsedDataUrl) {
          if (parsedDataUrl.base64Length > Math.ceil(MAX_FILE_ATTACHMENT_BYTES / 3) * 4) {
            throw new Error("Attachment exceeds 50 MiB");
          }
          const data = Buffer.from(url.slice(parsedDataUrl.base64Start), "base64");
          size = data.byteLength;
          if (size > MAX_FILE_ATTACHMENT_BYTES) throw new Error("Attachment exceeds 50 MiB");
          const dir = await ensureDir();
          const safeName = path.basename(name).replace(/[^a-zA-Z0-9._-]/g, "-").slice(-120) || "attachment";
          sourcePath = path.join(dir, `${randomUUID()}-${safeName}`);
          await fsPromises.writeFile(sourcePath, data, { flag: "wx", mode: 0o600 });
        } else if (HTTP_URL_RE.test(url)) {
          const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
          if (!response.ok || !response.body) throw new Error(`Attachment download failed (${response.status})`);
          const declaredLength = Number(response.headers.get("content-length"));
          if (Number.isFinite(declaredLength) && declaredLength > MAX_FILE_ATTACHMENT_BYTES) {
            await response.body.cancel().catch(() => {});
            throw new Error("Attachment exceeds 50 MiB");
          }
          const dir = await ensureDir();
          const safeName = path.basename(name).replace(/[^a-zA-Z0-9._-]/g, "-").slice(-120) || "attachment";
          sourcePath = path.join(dir, `${randomUUID()}-${safeName}`);
          const tempPath = path.join(dir, `.${randomUUID()}.part`);
          const reader = response.body.getReader();
          const handle = await fsPromises.open(tempPath, "wx", 0o600);
          let bytes = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              bytes += value.byteLength;
              if (bytes > MAX_FILE_ATTACHMENT_BYTES) throw new Error("Attachment exceeds 50 MiB");
              await writeAllToHandle(handle, value);
            }
            const writtenStat = await handle.stat();
            if (!writtenStat.isFile() || writtenStat.size !== bytes) {
              throw new Error(
                `Attachment write truncated (expected ${bytes} bytes, wrote ${writtenStat.size})`,
              );
            }
            await handle.close();
            await fsPromises.rename(tempPath, sourcePath);
          } catch (error) {
            await reader.cancel().catch(() => {});
            await handle.close().catch(() => {});
            await fsPromises.rm(tempPath, { force: true }).catch(() => {});
            throw error;
          } finally {
            reader.releaseLock();
          }
          size = bytes;
        } else {
          throw new Error("Unsupported attachment location");
        }
      }
      files.push({
        ...attachment,
        url: sourcePath,
        sourcePath,
        size,
        kind: isImage ? "image" : "file",
      });
    } catch (error) {
      const lost = droppedAttachment(name, error);
      dropped.push(lost);
      logger.warn("startChat.attachment-dropped", { url: isLocalFileAttachmentUrl(url) ? url : url.slice(0, 64), ...lost });
    }
  }
  return { files, dropped };
};
