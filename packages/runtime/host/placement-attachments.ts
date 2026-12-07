import type { RuntimeAttachmentRef } from "@stella/contracts/protocol";
import { attachmentContentType } from "@stella/contracts/attachment-content-type";

export type DriveFileResolution = {
  path: string;
  name: string;
  sizeBytes: number;
  contentType: string;
  url: string;
};

export const placementAttachmentPaths = (
  payload: Record<string, unknown>,
): string[] => {
  if (!Array.isArray(payload.attachments)) return [];
  return payload.attachments.flatMap((entry) =>
    typeof entry === "string" && entry.trim() ? [entry.trim()] : [],
  );
};

const toAttachmentRef = (file: DriveFileResolution): RuntimeAttachmentRef => {
  const contentType = attachmentContentType({ declared: file.contentType, name: file.name || file.path });
  return {
    url: file.url,
    mimeType: contentType,
    kind: contentType.startsWith("image/") ? "image" : "file",
    name: file.name,
    size: file.sizeBytes,
    drivePath: file.path,
  };
};

const RESOLVE_CONCURRENCY = 4;

export const resolvePlacementAttachments = async (args: {
  paths: readonly string[];
  resolve: (path: string) => Promise<DriveFileResolution>;
  resolveBatch?: (paths: readonly string[]) => Promise<Record<string, DriveFileResolution | null>>;
  onSkipped?: (path: string, error: unknown) => void;
}): Promise<RuntimeAttachmentRef[]> => {
  if (args.paths.length === 0) return [];
  if (args.resolveBatch && args.paths.length > 1) {
    try {
      const batched = await args.resolveBatch(args.paths);
      const resolved: RuntimeAttachmentRef[] = [];
      for (const path of args.paths) {
        const file = batched[path];
        if (file) {
          resolved.push(toAttachmentRef(file));
        } else {
          args.onSkipped?.(path, new Error(`Attachment not found in drive: ${path}`));
        }
      }
      return resolved;
    } catch {
      // Fall back to parallel individual resolution if older server lacks drive.fileUrls.
    }
  }
  const results = new Array<RuntimeAttachmentRef | null>(args.paths.length).fill(null);
  let cursor = 0;
  const worker = async () => {
    while (cursor < args.paths.length) {
      const idx = cursor++;
      const path = args.paths[idx]!;
      try {
        results[idx] = toAttachmentRef(await args.resolve(path));
      } catch (error) {
        args.onSkipped?.(path, error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(RESOLVE_CONCURRENCY, args.paths.length) }, worker));
  return results.filter((entry): entry is RuntimeAttachmentRef => entry !== null);
};
