import type { BackendClient } from "./client";
import type { DriveCalls, DriveFinalizeResult } from "./drive";

type DrivePrepared = DriveCalls["drive.prepareUpload"]["result"];

export type DrivePathTaken = "replace" | { nextPath(attempt: number): string };

const DRIVE_UPLOAD_ATTEMPTS = 3;
const DRIVE_CREATE_ATTEMPTS = 8;

export const numberedDrivePath = (path: string, n: number): string => {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  return dot > slash + 1 ? `${path.slice(0, dot)}-${n}${path.slice(dot)}` : `${path}-${n}`;
};

export async function uploadDriveFile(
  client: Pick<BackendClient, "call">,
  args: {
    path: string;
    sizeBytes: number;
    contentType: string;
    source: string;
    sendWithoutSavingIfFull?: boolean;
    automaticLinkedFile?: true;
    finalizeContentType?: string;
  },
  put: (prepared: DrivePrepared) => Promise<void>,
  taken: DrivePathTaken,
): Promise<DriveFinalizeResult> {
  const createOnly = taken !== "replace";
  const attempts = createOnly ? DRIVE_CREATE_ATTEMPTS : DRIVE_UPLOAD_ATTEMPTS;
  let path = args.path;
  for (let attempt = 1; ; attempt += 1) {
    const prepared = await client.call("drive.prepareUpload", {
      path,
      sizeBytes: args.sizeBytes,
      contentType: args.contentType,
      ...(args.sendWithoutSavingIfFull ? { sendWithoutSavingIfFull: true } : {}),
      ...(args.automaticLinkedFile ? { automaticLinkedFile: true } : {}),
      ...(createOnly ? { ifAbsent: true } : {}),
    });
    await put(prepared);
    const record = await client.call("drive.finalizeUpload", {
      path: prepared.path,
      uploadId: prepared.uploadId,
      contentType: args.finalizeContentType ?? prepared.contentType,
      source: args.source,
      ...(createOnly ? { ifAbsent: true } : {}),
    });
    if (!record.keptExisting) return record;
    if (attempt >= attempts) {
      throw new Error(
        `${record.path} kept being saved by something else while this upload was on its way, so this file wasn't saved. Try again.`,
      );
    }
    if (taken !== "replace") path = taken.nextPath(attempt);
  }
}
