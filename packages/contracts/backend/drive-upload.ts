import type { BackendClient } from "./client";
import type { DriveCalls, DriveFinalizeResult } from "./drive";

type DrivePrepared = DriveCalls["drive.prepareUpload"]["result"];

/**
 * What an upload does when another file reaches its path between prepare and finalize. An upload
 * prepared while its path is empty only creates (the server keeps a file that appears there
 * meanwhile and answers `keptExisting`), so a caller that never looked at that answer would report
 * bytes it never saved.
 *
 * - `"replace"`: the path is where this caller publishes its latest copy of something (a mirror of
 *   a device's file, an attachment named by its message). It uploads again: the path now holds a
 *   file, so that upload replaces it, as this caller's uploads always have.
 * - a function: the path only names a new file. Every attempt is create-only (`ifAbsent` at prepare
 *   and finalize), so a name already in use is never replaced; it uploads again under
 *   `nextPath(attempt)`, leaving the other file as it is.
 */
export type DrivePathTaken = "replace" | { nextPath(attempt: number): string };

const DRIVE_UPLOAD_ATTEMPTS = 3;
/** A new file walks past numbered names other files already hold, so it gets more tries. */
const DRIVE_CREATE_ATTEMPTS = 8;

/** `stem-<n>.ext`: the name chat attachments already take when theirs is in use. */
export const numberedDrivePath = (path: string, n: number): string => {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  return dot > slash + 1 ? `${path.slice(0, dot)}-${n}${path.slice(dot)}` : `${path}-${n}`;
};

/**
 * Prepares, sends (`put`) and finalizes one Drive upload, and never answers with a file it didn't
 * save: when the path was taken meanwhile it goes again as `taken` says, and fails if every attempt
 * finds it taken.
 */
export async function uploadDriveFile(
  client: Pick<BackendClient, "call">,
  args: {
    path: string;
    sizeBytes: number;
    contentType: string;
    source: string;
    sendWithoutSavingIfFull?: boolean;
    /** The type finalize records (defaults to what prepare answered). */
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
