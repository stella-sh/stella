import {
  fetchWithInactivity,
  putSignedUpload,
  REQUEST_BUDGET_MS,
} from "@stella/contracts/request-deadline";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, openAsBlob, promises as fs } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import { BackendClient } from "@stella/contracts/backend/client";
import { driveLinkTarget } from "@stella/contracts/cloud-world-paths";
import {
  DRIVE_TRANSFER_RETENTION_DAYS,
  DRIVE_TRANSFER_RETENTION_MS,
  driveTransferPath,
  isHiddenDrivePath,
} from "@stella/contracts/drive-hidden-paths";
import { contentTypeFor } from "../../device-files/linked-file-publisher.js";
import type { ToolContext, ToolDefinition, ToolResult } from "../types.js";

/**
 * A stopped code cell aborts its nested tools' signal. A transfer checks it at
 * every step and right before it commits (asking the drive to finalize, or
 * moving the verified file into place), so a stopped transfer never publishes.
 * Once the commit itself is under way it is left to finish: aborting it then
 * could leave the change made with nobody told.
 */
const stopIfCancelled = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("The transfer was stopped.");
  }
};

export type DriveTransferToolOptions = {
  getCloudBackendAuth?: () => { baseUrl: string; authToken: string } | null;
};

const MAX_TRANSFER_BYTES = 500 * 1024 * 1024;

const DRIVE_TRANSFER_AGENT_TYPES = [
  AGENT_IDS.ORCHESTRATOR,
  AGENT_IDS.GENERAL,
] as const;

const DRIVE_TRANSFER_SEARCH_TERMS = [
  "drive",
  "stella drive",
  "upload",
  "download",
  "transfer",
  "send file",
  "move file",
  "copy file",
  "share file",
  "other device",
  "another computer",
  "mac",
  "laptop",
  "cross-device",
  "sha256",
] as const;

const failure = (message: string): ToolResult => ({ error: message });

const SHA256_PATTERN = /^[a-f0-9]{64}$/;

const expandHome = (value: string): string =>
  value === "~" || value.startsWith("~/")
    ? path.join(homedir(), value.slice(1))
    : value;

const resolveLocalPath = (
  value: string,
  context: ToolContext,
): string => {
  const expanded = expandHome(value.trim());
  return path.isAbsolute(expanded)
    ? path.normalize(expanded)
    : path.resolve(context.workingDirectory ?? homedir(), expanded);
};

const userFileName = (fileName: string): string =>
  fileName.replace(/[\u0000-\u001f\u007f/\\]/g, "-").replace(/^\.+/, "").trim() || "file";

const isNotFound = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === "NOT_FOUND";

/** `name`, else `name (2).ext`, `name (3).ext` … : the first name at the top of the user's Drive that holds no file yet. */
const freeUserDrivePath = async (
  client: BackendClient,
  fileName: string,
  signal: AbortSignal | undefined,
): Promise<string> => {
  const name = userFileName(fileName);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  for (let attempt = 1; attempt <= 50; attempt += 1) {
    const candidate = attempt === 1 ? name : `${stem} (${attempt})${extension}`;
    try {
      await client.call("drive.fileUrl", { path: candidate }, signal ? { signal } : {});
    } catch (error) {
      if (isNotFound(error)) return candidate;
      throw error;
    }
  }
  return `${stem} (${randomUUID().slice(0, 8)})${extension}`;
};

const exists = async (target: string): Promise<boolean> =>
  fs.stat(target).then(
    () => true,
    () => false,
  );

const LINK_UNSUPPORTED = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"]);

type Publication = "published" | "exists" | "unsupported";

/**
 * Moves a finished, verified temporary file to destination only if nothing is
 * there, decided by the filesystem itself in one step: a hard link to the new
 * name fails when the name exists. A filesystem without hard links has no such
 * primitive Node can reach (an exclusive create would show a partial file at
 * the destination while it copies, and cleaning one up after a failed copy
 * would have to delete by name, which can remove a file that replaced it), so
 * there the destination is left untouched and "unsupported" comes back. The
 * temporary file stays for the caller unless it was published.
 */
const publishWithoutReplacing = async (temporary: string, destination: string): Promise<Publication> => {
  try {
    await fs.link(temporary, destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return "exists";
    if (code && LINK_UNSUPPORTED.has(code)) return "unsupported";
    throw error;
  }
  await fs.rm(temporary, { force: true });
  return "published";
};

const stageAndHashLocalFile = async (
  filePath: string,
  stageDir: string,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<{ stagingPath: string; sha256: string; sizeBytes: number }> => {
  await fs.mkdir(stageDir, { recursive: true, mode: 0o700 });
  const stagingPath = path.join(stageDir, `.${randomUUID()}.stage`);
  const hash = createHash("sha256");
  let sizeBytes = 0;
  try {
    await pipeline(
      createReadStream(filePath, { highWaterMark: 256 * 1024 }),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          sizeBytes += chunk.byteLength;
          if (sizeBytes > maxBytes) {
            callback(
              new Error(
                `${filePath} exceeded the ${maxBytes}-byte limit while reading.`,
              ),
            );
            return;
          }
          hash.update(chunk);
          callback(null, chunk);
        },
      }),
      createWriteStream(stagingPath, { flags: "wx", mode: 0o600 }),
      ...(signal ? [{ signal }] : []),
    );
    const stagedStat = await fs.stat(stagingPath);
    if (!stagedStat.isFile() || stagedStat.size !== sizeBytes) {
      throw new Error(
        `Failed to stage ${filePath} cleanly (expected ${sizeBytes} bytes, staged ${stagedStat.size}).`,
      );
    }
    await fs.chmod(stagingPath, 0o400).catch(() => undefined);
    return { stagingPath, sha256: hash.digest("hex"), sizeBytes };
  } catch (error) {
    await fs.chmod(stagingPath, 0o600).catch(() => undefined);
    await fs.rm(stagingPath, { force: true }).catch(() => undefined);
    throw error;
  }
};

const cleanupStagingFile = async (stagingPath: string | null): Promise<void> => {
  if (!stagingPath) return;
  await fs.chmod(stagingPath, 0o600).catch(() => undefined);
  await fs.rm(stagingPath, { force: true }).catch(() => undefined);
};

const fileUploadBody = async (
  filePath: string,
  sizeBytes: number,
  contentType: string,
): Promise<Uint8Array | Blob> => {
  if (sizeBytes === 0) return Buffer.alloc(0);
  const bunRuntime = (
    globalThis as { Bun?: { file: (p: string, opts?: { type?: string }) => Blob } }
  ).Bun;
  if (bunRuntime && typeof bunRuntime.file === "function") {
    return bunRuntime.file(filePath, { type: contentType });
  }
  return await openAsBlob(filePath, { type: contentType });
};

const withClient = async (
  options: DriveTransferToolOptions,
  run: (client: BackendClient) => Promise<ToolResult>,
): Promise<ToolResult> => {
  const auth = options.getCloudBackendAuth?.();
  if (!auth) {
    return failure(
      "The user's Stella Drive is unavailable: this device is not signed in to Stella Cloud.",
    );
  }
  const client = new BackendClient({
    baseUrl: auth.baseUrl,
    getToken: async () =>
      options.getCloudBackendAuth?.()?.authToken ?? auth.authToken,
  });
  try {
    return await run(client);
  } catch (error) {
    return failure(
      `The user's drive refused that request: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  } finally {
    client.dispose();
  }
};

export const createDriveTransferTools = (
  options: DriveTransferToolOptions,
): ToolDefinition[] => [
  {
    name: "drive_upload",
    replay: "safe",
    agentTypes: DRIVE_TRANSFER_AGENT_TYPES,
    demoted: { searchTerms: DRIVE_TRANSFER_SEARCH_TERMS },
    description:
      `Upload a file from this computer to the user's Stella Drive. By default it is a transfer for another of the user's devices: it goes to a hidden area (.transfers/…) that is not in the user's Files, search or phone and is deleted after ${DRIVE_TRANSFER_RETENTION_DAYS} days; on the other device call drive_download with the returned drivePath and sha256. Use that for everything moving between machines: builds, logs, patches, data, test output, proof bundles. Code itself moves by git (push here, pull there), not through the Drive. Pass forUser: true only for a file the user should open themselves (a picture, video, audio, document or page they asked for): it then lands in their visible Drive and the result has a link to give them. Returns drivePath, sizeBytes and sha256.`,
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Local file to upload. Absolute, or relative to the working directory; `~` expands.",
        },
        forUser: {
          type: "boolean",
          description:
            "true only when the user should open this file themselves; it then shows in their Files on every device. Default false: a hidden transfer that expires.",
        },
        drivePath: {
          type: "string",
          description:
            "With forUser, where it goes in the user's Drive (`Trips/route.pdf`), replacing a file already there; defaults to the file's name at the top of the Drive, beside any file of that name. Without forUser, a path inside the hidden transfers area (`.transfers/` is put in front); defaults to `.transfers/<date>/<id>/<file name>`.",
        },
      },
      required: ["path"],
    },
    execute: async (args, context, extras) => {
      const signal = extras?.signal;
      const input = (args ?? {}) as { path?: unknown; drivePath?: unknown; forUser?: unknown };
      const forUser = input.forUser === true;
      if (typeof input.path !== "string" || !input.path.trim()) {
        return failure("drive_upload requires the local file's path.");
      }
      const localPath = resolveLocalPath(input.path, context);
      const stat = await fs.stat(localPath).catch(() => null);
      if (!stat?.isFile()) {
        return failure(`${localPath} is not a file on this computer.`);
      }
      if (stat.size > MAX_TRANSFER_BYTES) {
        return failure(
          `${localPath} is ${stat.size} bytes, over the ${MAX_TRANSFER_BYTES}-byte limit for one drive transfer.`,
        );
      }
      const requestedDrivePath =
        typeof input.drivePath === "string" && input.drivePath.trim()
          ? input.drivePath.trim().replace(/^\/+/, "")
          : null;
      if (forUser && requestedDrivePath && isHiddenDrivePath(requestedDrivePath)) {
        return failure(
          `${requestedDrivePath} is inside a hidden folder, which the user never sees. Choose a path without a folder or name starting with "." for a file that is for the user.`,
        );
      }
      const transferPath = forUser
        ? null
        : driveTransferPath({
            fileName: path.basename(localPath),
            ...(requestedDrivePath ? { drivePath: requestedDrivePath } : {}),
            now: Date.now(),
            id: randomUUID().slice(0, 8),
          });
      const contentType = contentTypeFor(localPath);
      // A sandboxed task's data folder is its own to change: stage in a fresh private folder instead.
      const privateStage = Boolean(context.toolProcessIdentity);
      const stageDir = privateStage
        ? await fs.mkdtemp(path.join(tmpdir(), "stella-drive-upload-"))
        : context.stellaDataDir
          ? path.join(context.stellaDataDir, "cache", "drive-upload-stage")
          : path.join(tmpdir(), "stella-drive-upload-stage");
      return withClient(options, async (client) => {
        let stagingPath: string | null = null;
        // A name Stella picks for the user's file is create-only: if another device saves a file
        // there first, that file stays and this one takes the next free name.
        const autoNamed = forUser && !requestedDrivePath;
        try {
          // Stream and hash the source file once into a private read-only staging
          // snapshot, so every PUT transmits the exact bytes that were hashed even
          // if the source path changes concurrently.
          const staged = await stageAndHashLocalFile(localPath, stageDir, MAX_TRANSFER_BYTES, signal);
          stagingPath = staged.stagingPath;
          if (staged.sizeBytes !== stat.size) {
            return failure(
              `${localPath} changed size while preparing the upload (expected ${stat.size} bytes, read ${staged.sizeBytes}). Retry once it stops changing.`,
            );
          }
          const sha256 = staged.sha256;
          let record: { path: string; name: string; sizeBytes: number; contentType: string; updatedAt: number } | null = null;
          for (let attempt = 1; attempt <= 5 && !record; attempt += 1) {
            stopIfCancelled(signal);
            const drivePath =
              transferPath ??
              requestedDrivePath ??
              (await freeUserDrivePath(client, path.basename(localPath), signal));
            const prepared = await client.call(
              "drive.prepareUpload",
              {
                path: drivePath,
                sizeBytes: stat.size,
                contentType,
                ...(autoNamed ? { ifAbsent: true } : {}),
              },
              signal ? { signal } : {},
            );
            const body = await fileUploadBody(
              staged.stagingPath,
              staged.sizeBytes,
              prepared.contentType,
            );
            const response = await putSignedUpload({
              url: prepared.uploadUrl,
              contentType: prepared.contentType,
              body,
              label: `Uploading ${drivePath}`,
              signal,
            });
            if (!response.ok) {
              return failure(`Uploading ${drivePath} failed (${response.status}).`);
            }
            // The commit point: a stop that came before it saves nothing; once asked,
            // the drive finishes the save whatever happens to this cell.
            stopIfCancelled(signal);
            const finalized = await client.call("drive.finalizeUpload", {
              path: prepared.path,
              uploadId: prepared.uploadId,
              contentType: prepared.contentType,
              source: "agent",
              ...(autoNamed ? { ifAbsent: true } : {}),
            });
            if (finalized.keptExisting) {
              if (autoNamed) continue;
              return failure(
                `${finalized.path} was added to the drive by something else while this upload was on its way, so that file was kept and this one wasn't saved. Upload again to replace it, or choose another drivePath.`,
              );
            }
            record = finalized;
          }
          if (!record) {
            return failure(
              `Other files kept taking the free names for ${path.basename(localPath)} in the user's Drive while it uploaded. Upload it again, or choose a drivePath.`,
            );
          }
          if (record.sizeBytes !== staged.sizeBytes) {
            return failure(
              `The drive recorded ${record.sizeBytes} bytes for ${record.path}, but ${staged.sizeBytes} were sent.`,
            );
          }
          const expiresAt = forUser ? null : record.updatedAt + DRIVE_TRANSFER_RETENTION_MS;
          const details = {
            drivePath: record.path,
            name: record.name,
            sourcePath: localPath,
            sizeBytes: record.sizeBytes,
            sha256,
            contentType: record.contentType,
            forUser,
            ...(expiresAt !== null ? { expiresAt: new Date(expiresAt).toISOString() } : {}),
          };
          return {
            result: forUser
              ? `Uploaded ${localPath} to the user's Drive at drivePath ${record.path} (${record.sizeBytes} bytes, sha256 ${sha256}); link [${record.name}](<${driveLinkTarget(record.path)}>).`
              : `Uploaded ${localPath} as a hidden transfer at drivePath ${record.path} (${record.sizeBytes} bytes, sha256 ${sha256}). It is not in the user's Files and is deleted after ${DRIVE_TRANSFER_RETENTION_DAYS} days (${new Date(expiresAt!).toISOString().slice(0, 10)}). On the other device, call drive_download with this drivePath and sha256. Don't link it for the user.`,
            details,
          };
        } finally {
          await cleanupStagingFile(stagingPath);
          if (privateStage) await fs.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
        }
      });
    },
  },
  {
    name: "drive_download",
    replay: "safe",
    agentTypes: DRIVE_TRANSFER_AGENT_TYPES,
    demoted: { searchTerms: DRIVE_TRANSFER_SEARCH_TERMS },
    description:
      "Download a file from the user's own Stella Drive to a path on this computer, for example one uploaded with drive_upload on another of their devices. Checks the size against the drive's record and, when sha256 is given, the hash; a mismatch leaves nothing behind. Returns the local path, sizeBytes and sha256.",
    parameters: {
      type: "object",
      properties: {
        drivePath: {
          type: "string",
          description: "The file's drive path, as drive_upload returned it.",
        },
        path: {
          type: "string",
          description:
            "Local destination: a file path, or an existing directory to put it in. Defaults to ~/Downloads/<file name>.",
        },
        sha256: {
          type: "string",
          description: "Expected sha256 (hex) from drive_upload. Strongly recommended.",
        },
        overwrite: {
          type: "boolean",
          description: "Replace an existing local file. Default false.",
        },
      },
      required: ["drivePath"],
    },
    execute: async (args, context, extras) => {
      const signal = extras?.signal;
      const input = (args ?? {}) as {
        drivePath?: unknown;
        path?: unknown;
        sha256?: unknown;
        overwrite?: unknown;
      };
      const drivePath =
        typeof input.drivePath === "string"
          ? input.drivePath.trim().replace(/^\/+/, "")
          : "";
      if (!drivePath) {
        return failure("drive_download requires the file's drivePath.");
      }
      const expected =
        typeof input.sha256 === "string" && input.sha256.trim()
          ? input.sha256.trim().toLowerCase()
          : null;
      if (expected && !SHA256_PATTERN.test(expected)) {
        return failure("sha256 must be 64 hex characters.");
      }
      const overwrite = input.overwrite === true;
      return withClient(options, async (client) => {
        const file = await client.call("drive.fileUrl", { path: drivePath }, signal ? { signal } : {});
        if (file.sizeBytes > MAX_TRANSFER_BYTES) {
          return failure(
            `${file.path} is ${file.sizeBytes} bytes, over the ${MAX_TRANSFER_BYTES}-byte limit for one drive transfer.`,
          );
        }
        const fileName = path.basename(file.name) || "download";
        // Without a path the file goes into ~/Downloads, made as a folder when it isn't
        // there yet; only a path the caller gave may name the file itself.
        const requested =
          typeof input.path === "string" && input.path.trim()
            ? resolveLocalPath(input.path, context)
            : null;
        const requestedStat = requested ? await fs.stat(requested).catch(() => null) : null;
        const destination = !requested
          ? path.join(homedir(), "Downloads", fileName)
          : requestedStat?.isDirectory()
            ? path.join(requested, fileName)
            : requested;
        if (!overwrite && (await exists(destination))) {
          return failure(
            `${destination} already exists. Pass overwrite: true to replace it, or choose another path.`,
          );
        }
        await fs.mkdir(path.dirname(destination), { recursive: true });
        const response = await fetchWithInactivity(
          fetch,
          file.url,
          {},
          { label: `Downloading ${file.path}`, idleMs: REQUEST_BUDGET_MS.transferIdle, signal },
        );
        if (!response.ok || !response.body) {
          return failure(
            `Downloading ${file.path} from the drive failed (${response.status}).`,
          );
        }
        const hash = createHash("sha256");
        let sizeBytes = 0;
        const temporary = path.join(
          path.dirname(destination),
          `.${path.basename(destination)}.${randomUUID()}.part`,
        );
        try {
          await pipeline(
            Readable.fromWeb(response.body as unknown as WebReadableStream),
            new Transform({
              transform(chunk: Buffer, _encoding, callback) {
                sizeBytes += chunk.byteLength;
                if (sizeBytes > MAX_TRANSFER_BYTES) {
                  callback(new Error("download exceeded the transfer limit"));
                  return;
                }
                hash.update(chunk);
                callback(null, chunk);
              },
            }),
            createWriteStream(temporary, { flags: "wx" }),
            ...(signal ? [{ signal }] : []),
          );
          const sha256 = hash.digest("hex");
          if (sizeBytes !== file.sizeBytes) {
            throw new Error(
              `received ${sizeBytes} bytes but the drive records ${file.sizeBytes}`,
            );
          }
          if (expected && sha256 !== expected) {
            throw new Error(
              `sha256 mismatch: expected ${expected}, received ${sha256}`,
            );
          }
          // The commit point: a stop that came before it leaves the destination untouched.
          stopIfCancelled(signal);
          if (overwrite) {
            await fs.rename(temporary, destination);
          } else {
            const published = await publishWithoutReplacing(temporary, destination);
            if (published !== "published") {
              await fs.rm(temporary, { force: true });
              return failure(
                published === "exists"
                  ? `${destination} appeared while ${file.path} was downloading, so it was left as it is. Pass overwrite: true to replace it, or choose another path.`
                  : `The disk holding ${path.dirname(destination)} can't add a file without risking replacing one that appears at the same moment, so nothing was written. Pass overwrite: true to replace any file there, or choose a folder on another disk.`,
              );
            }
          }
          return {
            result: `Downloaded ${file.path} to ${destination} (${sizeBytes} bytes, ${expected ? "sha256 verified" : `sha256 ${sha256}`}).`,
            details: {
              drivePath: file.path,
              filePath: destination,
              sizeBytes,
              sha256,
              contentType: file.contentType,
              verified: Boolean(expected),
            },
          };
        } catch (error) {
          await fs.rm(temporary, { force: true });
          return failure(
            `Downloading ${file.path} failed: ${
              error instanceof Error ? error.message : String(error)
            }. Nothing was written to ${destination}.`,
          );
        }
      });
    },
  },
];
