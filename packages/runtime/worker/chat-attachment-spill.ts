import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

import { ANTHROPIC_DIRECT_MAX_IMAGE_BASE64_BYTES } from "../kernel/shared/image-caps.js";
import { parseBase64DataUrl } from "../kernel/shared/image-payload.js";
import type { RuntimeAttachmentRef } from "@stella/contracts/protocol";
import { chatCopiesDir } from "@stella/node-shared/storage/attached-copies.js";

export const INLINE_IMAGE_ATTACHMENT_BUDGET_BYTES = 10 * 1024 * 1024;

export type SpilledImageAttachment = {
  filePath: string;
  mimeType: string;
  bytes: number;
  attachmentIndex?: number;
};

const SPILL_WRITE_CONCURRENCY = 4;

const normalizeMimeType = (value: string | null | undefined): string =>
  value?.split(";")[0]?.trim().toLowerCase() ?? "";

const imageExtensionFromMimeType = (mimeType: string): string => {
  switch (mimeType) {
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    default:
      return ".png";
  }
};

export const approximateDataUrlBytes = (url: string): number => {
  const parsed = parseBase64DataUrl(url);
  return Math.floor(((parsed?.base64Length ?? 0) * 3) / 4);
};

export const MAX_INLINE_IMAGE_BASE64_BYTES =
  ANTHROPIC_DIRECT_MAX_IMAGE_BASE64_BYTES;

export const dataUrlBase64Length = (url: string): number =>
  parseBase64DataUrl(url)?.base64Length ?? 0;

export const spillImageAttachmentsToDisk = async (args: {
  stellaDataDirPath: string;
  conversationId: string;
  attachments: RuntimeAttachmentRef[];
}): Promise<SpilledImageAttachment[]> => {
  const dir = chatCopiesDir(args.stellaDataDirPath, args.conversationId);
  await fs.mkdir(dir, { recursive: true });
  const stamp = `${Date.now()}-${randomUUID()}`;
  const jobs: Array<{
    index: number;
    mimeType: string;
    url: string;
    base64Start: number;
  }> = [];
  for (const [index, attachment] of args.attachments.entries()) {
    const parsed = parseBase64DataUrl(attachment.url);
    if (!parsed) continue;
    const mimeType =
      normalizeMimeType(attachment.mimeType) || normalizeMimeType(parsed.mimeType);
    jobs.push({
      index,
      mimeType,
      url: attachment.url,
      base64Start: parsed.base64Start,
    });
  }
  const results = new Array<SpilledImageAttachment>(jobs.length);
  let cursor = 0;
  const workerCount = Math.min(SPILL_WRITE_CONCURRENCY, jobs.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < jobs.length) {
        const slot = cursor++;
        const job = jobs[slot]!;
        const data = Buffer.from(job.url.slice(job.base64Start), "base64");
        const filePath = path.join(
          dir,
          `${stamp}-${job.index + 1}${imageExtensionFromMimeType(job.mimeType)}`,
        );
        await fs.writeFile(filePath, data);
        results[slot] = {
          filePath,
          mimeType: job.mimeType,
          bytes: data.length,
          attachmentIndex: job.index,
        };
      }
    }),
  );
  return results;
};

export const attachPersistedImagePaths = (
  attachments: RuntimeAttachmentRef[],
  persisted: SpilledImageAttachment[],
): RuntimeAttachmentRef[] => {
  const pathByAttachmentIndex = new Map(
    persisted.map((file, index) => [
      file.attachmentIndex ?? index,
      file.filePath,
    ]),
  );
  return attachments.map((attachment, index) => {
    const sourcePath = pathByAttachmentIndex.get(index);
    return sourcePath ? { ...attachment, sourcePath } : attachment;
  });
};

export const buildSpilledAttachmentNotice = (
  spilled: SpilledImageAttachment[],
): string => {
  const formatMegabytes = (bytes: number) =>
    `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  return [
    `The user attached ${spilled.length === 1 ? "an image" : `${spilled.length} images`} with this message. The set was too large to inline into the conversation, so the files were saved to disk instead:`,
    ...spilled.map(
      (file, index) =>
        `${index + 1}. ${file.filePath} (${file.mimeType}, ${formatMegabytes(file.bytes)})`,
    ),
    `Use the Read tool with file_path set to these absolute paths to inspect whichever images the request needs — read a few at a time rather than all at once. When delegating work that depends on them, pass the file paths along in the agent prompt.`,
  ].join("\n");
};
