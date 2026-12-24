import type { Dispatch, SetStateAction } from "react";
import type { ChatContext, ChatContextFile } from "@/shared/types/desktop";
import { platformCapabilities } from "@/platform/capabilities";
import { browserAttachmentUploads } from "@/features/cloud/browser-chat-attachments";
import { attachmentContentType } from "@stella/contracts/attachment-content-type";
import { showToast } from "@/kit";
import { translateNow } from "@/shared/i18n";

type AttachedScreenshot = {
  dataUrl: string;
  width: number;
  height: number;
  previewUrl?: string;
  filePath?: string;
  originalPath?: string;
  size?: number;
};

type AttachedFile = ChatContextFile;

type ProcessedAttachments = {
  screenshots: AttachedScreenshot[];
  files: AttachedFile[];
};

const ATTACHMENT_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
]);

const IN_MEMORY_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;

type SetChatContext = Dispatch<SetStateAction<ChatContext | null>>;

const pathForFile = (file: File): string | undefined =>
  window.desktop?.files?.getPathForFile?.(file) || undefined;

const originalPathForFile = (file: File): string | undefined =>
  (file as { originalPath?: string }).originalPath || undefined;

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () =>
      reject(new Error(translateNow("app.chat.attach.readFailed", { name: file.name })));
    reader.readAsDataURL(file);
  });
}

const PREVIEW_MAX_EDGE_PX = 1024;

function loadImageElement(dataUrl: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

function encodePreview(
  source: CanvasImageSource,
  width: number,
  height: number,
): string | undefined {
  const scale = Math.min(1, PREVIEW_MAX_EDGE_PX / Math.max(width, height, 1));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return undefined;
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/webp", 0.8);
}

async function decodeImageAttachment(
  file: File,
  dataUrl: string,
): Promise<{ width: number; height: number; previewUrl?: string }> {
  try {
    const bitmap = await createImageBitmap(file);
    const { width, height } = bitmap;
    const previewUrl = encodePreview(bitmap, width, height);
    bitmap.close();
    return { width, height, ...(previewUrl ? { previewUrl } : {}) };
  } catch {
    const img = await loadImageElement(dataUrl);
    if (!img) return { width: 0, height: 0 };
    const width = img.naturalWidth;
    const height = img.naturalHeight;
    const previewUrl = encodePreview(img, width, height);
    return { width, height, ...(previewUrl ? { previewUrl } : {}) };
  }
}

async function processPathBackedImage(
  file: File,
): Promise<AttachedScreenshot | null> {
  const filePath = pathForFile(file);
  if (!filePath) return null;
  try {
    const bitmap = await createImageBitmap(file);
    const { width, height } = bitmap;
    const previewUrl = encodePreview(bitmap, width, height);
    bitmap.close();
    if (!previewUrl) return null;
    const originalPath = originalPathForFile(file);
    return { dataUrl: previewUrl, previewUrl, filePath, ...(originalPath ? { originalPath } : {}), size: file.size, width, height };
  } catch {
    return null;
  }
}

function effectiveFileType(file: File): string {
  return attachmentContentType({ declared: file.type, name: file.name });
}

function withEffectiveType(file: File): File {
  const type = effectiveFileType(file);
  return type === file.type
    ? file
    : new File([file], file.name, { type, lastModified: file.lastModified });
}

function isAttachableImage(mimeType: string): boolean {
  return ATTACHMENT_IMAGE_MIME_TYPES.has(mimeType);
}

async function processInputFiles(
  files: readonly File[],
): Promise<ProcessedAttachments> {
  const rejected: File[] = [];
  const accepted = files.filter((file) => {
    if (pathForFile(file) || file.size <= IN_MEMORY_ATTACHMENT_MAX_BYTES) return true;
    rejected.push(file);
    return false;
  });

  const imageFiles = accepted.filter((f) =>
    isAttachableImage(effectiveFileType(f)),
  );
  const otherFiles = accepted.filter(
    (f) => !isAttachableImage(effectiveFileType(f)),
  );

  const asFile = async (file: File): Promise<AttachedFile> => {
    const path = pathForFile(file);
    const originalPath = path ? originalPathForFile(file) : undefined;
    return {
      name: file.name,
      size: file.size,
      mimeType: effectiveFileType(file),
      dataUrl: path ? "" : await readFileAsDataUrl(file),
      ...(path ? { path } : {}),
      ...(originalPath ? { originalPath } : {}),
    };
  };

  const imageResults = await Promise.allSettled(
    imageFiles.map(async (file): Promise<AttachedScreenshot | AttachedFile> => {
      const pathBacked = await processPathBackedImage(file);
      if (pathBacked) return pathBacked;
      if (pathForFile(file)) return await asFile(file);
      const typed = withEffectiveType(file);
      const dataUrl = await readFileAsDataUrl(typed);
      return { dataUrl, size: file.size, ...(await decodeImageAttachment(typed, dataUrl)) };
    }),
  );

  const fileResults = await Promise.allSettled(otherFiles.map(asFile));

  const failed = [
    ...rejected.map((file) => file.name),
    ...[...imageResults, ...fileResults].flatMap((result, index) =>
      result.status === "rejected"
        ? [[...imageFiles, ...otherFiles][index]?.name ?? ""]
        : [],
    ),
  ].filter(Boolean);
  if (failed.length > 0) {
    showToast({
      title: translateNow("app.chat.attach.failedTitle"),
      description: translateNow("app.chat.attach.failedDescription", {
        names: failed.join(", "),
      }),
      variant: "error",
    });
  }

  const images = imageResults.flatMap((r) =>
    r.status === "fulfilled" ? [r.value] : [],
  );
  return {
    screenshots: images.filter(
      (value): value is AttachedScreenshot => "width" in value,
    ),
    files: [
      ...images.filter((value): value is AttachedFile => !("width" in value)),
      ...fileResults.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])),
    ],
  };
}

export function applyProcessedAttachments(
  attachments: ProcessedAttachments,
  setChatContext: SetChatContext,
): boolean {
  const { screenshots, files } = attachments;
  if (screenshots.length === 0 && files.length === 0) return false;

  setChatContext((prev) => {
    const base = prev ?? { window: null };
    return {
      ...base,
      ...(screenshots.length > 0 && {
        regionScreenshots: [...(base.regionScreenshots ?? []), ...screenshots],
      }),
      ...(files.length > 0 && {
        files: [...(base.files ?? []), ...files],
      }),
    };
  });
  return true;
}

export async function attachFilesToContext(
  files: readonly File[],
  setChatContext: SetChatContext,
  /** The chat they were picked for, captured when the picker opened (defaults to the current one). */
  owner?: string,
): Promise<ProcessedAttachments> {
  if (platformCapabilities.browserUploads) {
    browserAttachmentUploads.add(files, owner);
    return { screenshots: [], files: [] };
  }
  const processed = await processInputFiles(files);
  applyProcessedAttachments(processed, setChatContext);
  return processed;
}
