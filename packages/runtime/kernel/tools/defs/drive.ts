import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, createWriteStream, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

import { BackendClient, backendTokenSubject } from "@stella/contracts/backend/client";
import type { ToolDefinition, ToolContext, ToolResult } from "../types.js";
import { writeWorkspaceBytesNoFollow } from "../workspace-file-boundary.js";
import {
  DRIVE_TOOL_DESCRIPTION,
  DRIVE_TOOL_NAME,
  DRIVE_TOOL_PARAMETERS,
  DRIVE_TOOL_REPLAY,
} from "./drive-def.js";
import { runDriveList, type DriveListArgs, type DriveListPage } from "./drive-list-action.js";
import { DRIVE_TRASH_ACTIONS, runDriveTrashAction, type DriveTrashActions } from "./drive-trash-actions.js";

/** The Drive calls this tool makes, answered by the account (`drive.*` owner calls). */
type DriveCalls = {
  list: (args: DriveListArgs) => Promise<DriveListPage>;
  fileUrl: (args: { path: string }) => Promise<{ path: string; name: string; url: string; version?: string; sizeBytes: number; contentType: string }>;
  moveToTrash: (paths: string[]) => ReturnType<DriveTrashActions["moveToTrash"]>;
  trash: (limit: number) => ReturnType<DriveTrashActions["trash"]>;
  restore: (ids: string[]) => ReturnType<DriveTrashActions["restore"]>;
};

/**
 * Where a session with no sign-in of its own (a cloud task's sandbox) reaches the account's Drive:
 * `call` runs one `drive.*` owner call through the task's turn broker; `scope` names the account
 * for the fetch cache.
 */
export type DriveBackend = {
  scope: string;
  call: (name: "drive.list" | "drive.fileUrl" | "drive.moveToTrash" | "drive.trash" | "drive.restore", args: Record<string, unknown>) => Promise<unknown>;
};

export type DriveToolOptions = {
  getCloudBackendAuth?: () => { baseUrl: string; authToken: string } | null;
  backend?: DriveBackend;
};

const driveCalls = (
  options: DriveToolOptions,
): { calls: DriveCalls; scope: string; dispose: () => void } | null => {
  if (options.backend) {
    const { call, scope } = options.backend;
    return {
      scope,
      dispose: () => {},
      calls: {
        list: async (args) => (await call("drive.list", args)) as DriveListPage,
        fileUrl: async (args) => (await call("drive.fileUrl", args)) as Awaited<ReturnType<DriveCalls["fileUrl"]>>,
        moveToTrash: async (paths) => (await call("drive.moveToTrash", { paths })) as Awaited<ReturnType<DriveCalls["moveToTrash"]>>,
        trash: async (limit) => (await call("drive.trash", { limit })) as Awaited<ReturnType<DriveCalls["trash"]>>,
        restore: async (ids) => (await call("drive.restore", { ids })) as Awaited<ReturnType<DriveCalls["restore"]>>,
      },
    };
  }
  const auth = options.getCloudBackendAuth?.();
  if (!auth) return null;
  const client = new BackendClient({
    baseUrl: auth.baseUrl,
    getToken: async () => auth.authToken,
  });
  return {
    scope: `${auth.baseUrl}\0${backendTokenSubject(auth.authToken) ?? auth.authToken}`,
    dispose: () => client.dispose(),
    calls: {
      list: (args) => client.call("drive.list", args),
      fileUrl: (args) => client.call("drive.fileUrl", args),
      moveToTrash: (paths) => client.call("drive.moveToTrash", { paths }),
      trash: (limit) =>
        client.read("drive.trash", { limit }, { timeoutMs: 20_000, timeoutMessage: "Recently deleted did not load." }),
      restore: (ids) => client.call("drive.restore", { ids }),
    },
  };
};

const MAX_FETCH_BYTES = 50 * 1024 * 1024;

const failure = (message: string): ToolResult => ({ error: message });

// A sandboxed task's data folder is its own to change, so nothing there may be trusted (or written as the host): it
// keeps no canonical cache, and a fetched file is published into it as the task's own (`publishToSandbox`).
const canonicalCacheDir = (context: ToolContext): string | null =>
  context.stellaDataDir && !context.toolProcessIdentity
    ? path.join(context.stellaDataDir, "cache", "drive-canonical")
    : null;

/** Puts a downloaded file at outputPath, inside the sandboxed task's workspace, owned by the task and never following its links. */
const publishToSandbox = async (
  context: ToolContext,
  downloadedPath: string,
  outputPath: string,
): Promise<void> => {
  const identity = context.toolProcessIdentity!;
  const root = context.toolWorkspaceRoot ?? context.stellaDataDir!;
  const bytes = await fs.readFile(downloadedPath);
  await writeWorkspaceBytesNoFollow(outputPath, root, bytes, {
    exclusive: true,
    owner: { uid: identity.uid, gid: identity.gid },
  });
};

type CanonicalDriveCacheMeta = {
  drivePath: string;
  version: string;
  sizeBytes: number;
  sha256: string;
};

const copyToWritableOutput = async (
  sourcePath: string,
  outputPath: string,
): Promise<void> => {
  try {
    await fs.copyFile(
      sourcePath,
      outputPath,
      fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE,
    );
  } catch {
    await fs.copyFile(sourcePath, outputPath, fsConstants.COPYFILE_EXCL);
  }
  await fs.chmod(outputPath, 0o600);
};

const hashFileNoFollow = async (
  filePath: string,
  expectedSize: number,
): Promise<string | null> => {
  const flags =
    typeof fsConstants.O_NOFOLLOW === "number"
      ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
      : fsConstants.O_RDONLY;
  const handle = await fs.open(filePath, flags).catch(() => null);
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== expectedSize) {
      return null;
    }
    if (process.platform !== "win32" && (stat.mode & 0o222) !== 0) {
      return null;
    }
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(256 * 1024);
    let offset = 0;
    while (offset < expectedSize) {
      const { bytesRead } = await handle.read(
        chunk,
        0,
        Math.min(chunk.byteLength, expectedSize - offset),
        offset,
      );
      if (bytesRead === 0) return null;
      hash.update(chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
    // Ensure file did not grow past expectedSize.
    const extra = await handle.read(chunk, 0, 1, offset);
    if (extra.bytesRead !== 0) return null;
    const finalStat = await handle.stat();
    if (
      finalStat.dev !== stat.dev ||
      finalStat.ino !== stat.ino ||
      finalStat.size !== expectedSize ||
      finalStat.mtimeMs !== stat.mtimeMs
    ) {
      return null;
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
};

const readCanonicalMeta = async (
  metaPath: string,
): Promise<CanonicalDriveCacheMeta | null> => {
  const lstat = await fs.lstat(metaPath).catch(() => null);
  if (!lstat || lstat.isSymbolicLink() || !lstat.isFile() || lstat.nlink !== 1) {
    return null;
  }
  if (process.platform !== "win32" && (lstat.mode & 0o222) !== 0) {
    return null;
  }
  const flags =
    typeof fsConstants.O_NOFOLLOW === "number"
      ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
      : fsConstants.O_RDONLY;
  const handle = await fs.open(metaPath, flags).catch(() => null);
  if (!handle) return null;
  try {
    const raw = await handle.readFile("utf8");
    const parsed = JSON.parse(raw) as Partial<CanonicalDriveCacheMeta>;
    if (
      typeof parsed.drivePath !== "string" ||
      typeof parsed.version !== "string" ||
      typeof parsed.sizeBytes !== "number" ||
      typeof parsed.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(parsed.sha256)
    ) {
      return null;
    }
    return parsed as CanonicalDriveCacheMeta;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
};

const verifyCanonicalCache = async (args: {
  canonicalPath: string;
  metaPath: string;
  drivePath: string;
  version: string;
  sizeBytes: number;
}): Promise<boolean> => {
  const lstat = await fs.lstat(args.canonicalPath).catch(() => null);
  if (
    !lstat ||
    lstat.isSymbolicLink() ||
    !lstat.isFile() ||
    lstat.nlink !== 1 ||
    lstat.size !== args.sizeBytes
  ) {
    return false;
  }
  if (process.platform !== "win32" && (lstat.mode & 0o222) !== 0) {
    return false;
  }
  const meta = await readCanonicalMeta(args.metaPath);
  if (
    !meta ||
    meta.drivePath !== args.drivePath ||
    meta.version !== args.version ||
    meta.sizeBytes !== args.sizeBytes
  ) {
    return false;
  }
  const actualSha256 = await hashFileNoFollow(args.canonicalPath, args.sizeBytes);
  return actualSha256 === meta.sha256;
};

const cacheDir = (context: ToolContext): string | null =>
  context.stellaDataDir
    ? path.join(
        context.stellaDataDir,
        "cache",
        "chat-attachments",
        context.conversationId.replace(/[^a-zA-Z0-9_-]/g, "-"),
      )
    : null;

export const createDriveTool = (
  options: DriveToolOptions,
): ToolDefinition => ({
  name: DRIVE_TOOL_NAME,
  replay: DRIVE_TOOL_REPLAY,
  description: DRIVE_TOOL_DESCRIPTION,
  parameters: DRIVE_TOOL_PARAMETERS,
  execute: async (args, context) => {
    const input = (args ?? {}) as {
      action?: unknown;
      path?: unknown;
      prefix?: unknown;
      limit?: unknown;
    };
    const backend = driveCalls(options);
    if (!backend) {
      return failure(
        "The user's Stella Drive is unavailable: this device is not signed in to Stella Cloud.",
      );
    }
    const { calls } = backend;
    const action = typeof input.action === "string" ? input.action.trim() : "";
    const trashAction = DRIVE_TRASH_ACTIONS.find((name) => name === action);
    if (action !== "list" && action !== "fetch" && !trashAction) {
      return failure("drive requires action to be 'list', 'fetch', 'delete', 'deleted' or 'restore'.");
    }

    try {
      if (trashAction) {
        const outcome = await runDriveTrashAction(trashAction, input as Record<string, unknown>, {
          moveToTrash: calls.moveToTrash,
          trash: calls.trash,
          restore: calls.restore,
        });
        return outcome.ok ? { result: outcome.text, details: outcome.details } : failure(outcome.error);
      }
      if (action === "list") {
        const outcome = await runDriveList(input as Record<string, unknown>, calls.list);
        return outcome.ok ? { result: outcome.text, details: outcome.details } : failure(outcome.error);
      }

      const drivePath =
        typeof input.path === "string" ? input.path.trim() : "";
      if (!drivePath) {
        return failure("drive fetch requires the file's drive path.");
      }
      const directory = cacheDir(context);
      if (!directory) {
        return failure(
          "drive fetch cannot store the file: this session has no data directory.",
        );
      }
      const file = await calls.fileUrl({ path: drivePath });
      if (file.sizeBytes > MAX_FETCH_BYTES) {
        return failure(
          `${file.path} is ${file.sizeBytes} bytes, over this session's ${MAX_FETCH_BYTES}-byte limit for fetching a drive file.`,
        );
      }
      const sandboxed = Boolean(context.toolProcessIdentity);
      // Downloads land in a private folder first; in a sandbox they are then published into its workspace.
      const privateDir = sandboxed
        ? await fs.mkdtemp(path.join(tmpdir(), "stella-drive-fetch-"))
        : null;
      if (!sandboxed) await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const safeName =
        path.basename(file.name).replace(/[^a-zA-Z0-9._-]/g, "-").slice(-120) ||
        "attachment";
      const outputPath = path.join(directory, `${randomUUID()}-${safeName}`);
      const version =
        typeof file.version === "string" && file.version.trim()
          ? file.version.trim()
          : "";
      const hasKnownSize =
        typeof file.sizeBytes === "number" &&
        Number.isFinite(file.sizeBytes) &&
        file.sizeBytes >= 0;
      const canonicalDir = canonicalCacheDir(context);
      const cacheKey =
        version && hasKnownSize && canonicalDir
          ? createHash("sha256")
              .update(
                `${backend.scope}\0${file.path}\0${version}\0${file.sizeBytes}`,
              )
              .digest("hex")
              .slice(0, 32)
          : "";
      const canonicalPath = cacheKey
        ? path.join(canonicalDir!, `${cacheKey}.blob`)
        : null;
      const canonicalMetaPath = cacheKey
        ? path.join(canonicalDir!, `${cacheKey}.json`)
        : null;

      // Reuse verified read-only canonical cache by cloning/copying into a fresh
      // writable output path, so local edits or symlink swaps never poison the cache.
      if (canonicalPath && canonicalMetaPath && hasKnownSize) {
        const valid = await verifyCanonicalCache({
          canonicalPath,
          metaPath: canonicalMetaPath,
          drivePath: file.path,
          version,
          sizeBytes: file.sizeBytes,
        });
        if (valid) {
          await copyToWritableOutput(canonicalPath, outputPath);
          return {
            result: `Fetched ${file.path} from the user's drive to ${outputPath} (${file.contentType}, ${file.sizeBytes} bytes).`,
            details: {
              drivePath: file.path,
              path: outputPath,
              contentType: file.contentType,
              sizeBytes: file.sizeBytes,
            },
          };
        }
      }

      const response = await fetch(file.url, {
        signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok || !response.body) {
        return failure(
          `Downloading ${file.path} from the drive failed (${response.status}).`,
        );
      }
      const declaredLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength > MAX_FETCH_BYTES) {
        await response.body.cancel().catch(() => {});
        return failure(
          `${file.path} is larger than this session's ${MAX_FETCH_BYTES}-byte limit for fetching a drive file.`,
        );
      }
      if (canonicalDir && cacheKey) {
        await fs.mkdir(canonicalDir, { recursive: true, mode: 0o700 });
      }
      const tempBaseDir = privateDir ?? (canonicalDir && cacheKey ? canonicalDir : directory);
      const temporaryPath = path.join(
        tempBaseDir,
        `.${safeName}.${randomUUID()}.part`,
      );
      const hash = createHash("sha256");
      let sizeBytes = 0;
      let exceededLimit = false;
      try {
        await pipeline(
          Readable.fromWeb(response.body as unknown as WebReadableStream),
          new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              sizeBytes += chunk.byteLength;
              if (sizeBytes > MAX_FETCH_BYTES) {
                exceededLimit = true;
                callback(new Error("drive fetch exceeded the transfer limit"));
                return;
              }
              hash.update(chunk);
              callback(null, chunk);
            },
          }),
          createWriteStream(temporaryPath, { flags: "wx", mode: 0o600 }),
        );
        if (hasKnownSize && sizeBytes !== file.sizeBytes) {
          throw new Error(
            `received ${sizeBytes} bytes but the drive records ${file.sizeBytes}`,
          );
        }
        const sha256 = hash.digest("hex");
        if (canonicalPath && canonicalMetaPath && hasKnownSize) {
          // Give the caller its own writable copy first, then seal the canonical cache read-only.
          await copyToWritableOutput(temporaryPath, outputPath);
          await fs.chmod(temporaryPath, 0o400);
          await fs.chmod(canonicalPath, 0o600).catch(() => undefined);
          await fs.rename(temporaryPath, canonicalPath);
          const metaTmp = path.join(
            canonicalDir!,
            `.${cacheKey}.${randomUUID()}.meta.part`,
          );
          const meta: CanonicalDriveCacheMeta = {
            drivePath: file.path,
            version,
            sizeBytes,
            sha256,
          };
          try {
            await fs.writeFile(metaTmp, JSON.stringify(meta), {
              flag: "wx",
              mode: 0o600,
            });
            await fs.chmod(metaTmp, 0o400);
            await fs.chmod(canonicalMetaPath, 0o600).catch(() => undefined);
            await fs.rename(metaTmp, canonicalMetaPath);
          } catch {
            await fs.rm(metaTmp, { force: true }).catch(() => undefined);
          }
        } else if (privateDir) {
          await publishToSandbox(context, temporaryPath, outputPath);
        } else {
          await fs.rename(temporaryPath, outputPath);
        }
      } catch (error) {
        await fs.chmod(temporaryPath, 0o600).catch(() => undefined);
        await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
        if (privateDir) await fs.rm(privateDir, { recursive: true, force: true }).catch(() => undefined);
        else await fs.rm(outputPath, { force: true }).catch(() => undefined);
        if (exceededLimit) {
          return failure(
            `${file.path} is larger than this session's ${MAX_FETCH_BYTES}-byte limit for fetching a drive file.`,
          );
        }
        throw error;
      }
      if (privateDir) await fs.rm(privateDir, { recursive: true, force: true }).catch(() => undefined);
      return {
        result: `Fetched ${file.path} from the user's drive to ${outputPath} (${file.contentType}, ${sizeBytes} bytes).`,
        details: {
          drivePath: file.path,
          path: outputPath,
          contentType: file.contentType,
          sizeBytes,
        },
      };
    } catch (error) {
      return failure(
        `The user's drive refused that request: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      backend.dispose();
    }
  },
});
