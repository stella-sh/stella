import { randomUUID } from "node:crypto";
import path from "node:path";
import { GPU_CHUNK_BYTES, type GpuRequest, type GpuTaskResult } from "@stella/contracts/backend/gpu";
import { STELLA_DRIVE_URL_PREFIX } from "@stella/contracts/native-api-tools";
import { scopedFileAccess } from "../identity-file-io.js";
import type { WorkspaceFileChunk } from "../workspace-file-boundary.js";
import type { ToolContext } from "../types.js";

const MAX_FILE_BYTES = 4 * 1024 ** 3;

const inside = (root: string, file: string): boolean => {
  const relative = path.relative(root, file);
  return !!relative && !path.isAbsolute(relative) && !relative.split(path.sep).includes("..");
};

const localFile = (context: ToolContext, drive: string, localPath: string) => {
  const cwd = context.toolWorkspaceRoot ?? context.agentWorkingDirectory ?? context.workingDirectory;
  if (!cwd || !path.isAbsolute(cwd) || (context.executionHost === "sandbox" && !context.toolWorkspaceRoot)) {
    throw new Error("This task has no file workspace.");
  }
  const linked = localPath.startsWith(STELLA_DRIVE_URL_PREFIX);
  const input = linked ? decodeURIComponent(localPath.slice(STELLA_DRIVE_URL_PREFIX.length)) : localPath;
  if (input.split(/[\\/]/u).includes("..") || (linked && path.isAbsolute(input))) {
    throw new Error("Use a file in this task's workspace or synced Stella Drive, without traversal.");
  }
  const file = path.resolve(linked ? drive : cwd, input);
  const root = inside(drive, file) ? drive : !linked && inside(cwd, file) ? cwd : null;
  if (!root || (context.executionHost === "sandbox" && !inside(cwd, file))) {
    throw new Error("Use a file in this task's workspace or synced Stella Drive.");
  }
  return { file, access: scopedFileAccess({ ...context, toolWorkspaceRoot: root })! };
};

export const transferGpuFile = async (
  context: ToolContext,
  drive: string,
  action: "download" | "upload",
  localPath: string,
  remote: string,
  leaseId: string,
  send: (request: GpuRequest) => Promise<GpuTaskResult>,
  signal?: AbortSignal,
) => {
  if (remote.length > 1024 || remote.includes("\\") || remote.split("/").some((p) => !p || p === "." || p === "..")) {
    throw new Error("GPU path must name a file relative to /workspace, without traversal.");
  }
  const { file, access } = localFile(context, drive, localPath);
  const transferId = randomUUID();
  const range: WorkspaceFileChunk = { offset: 0 };
  const result = () => ({ localPath: file, path: remote, bytes: range.offset });
  if (action === "upload") {
    for (;;) {
      signal?.throwIfAborted();
      const { bytes, stat } = await access.readChunk(file, range, GPU_CHUNK_BYTES);
      if (stat.size > MAX_FILE_BYTES) throw new Error("GPU transfers support files up to 4 GiB.");
      const final = range.offset + bytes.length === stat.size;
      await send({
        action,
        leaseId,
        path: remote,
        transferId,
        offset: range.offset,
        data: bytes.toString("base64"),
        final,
      });
      range.offset += bytes.length;
      if (final) return result();
      range.expected = stat;
    }
  }

  const partial = path.join(path.dirname(file), `.gpu-${transferId}.part`);
  let committed = false;
  try {
    for (;;) {
      const { data, eof } = await send({ action, leaseId, path: remote, offset: range.offset, limit: GPU_CHUNK_BYTES });
      if (typeof data !== "string" || data.length > Math.ceil(GPU_CHUNK_BYTES / 3) * 4 || typeof eof !== "boolean") {
        throw new Error("Missing or oversized GPU file chunk.");
      }
      const bytes = Buffer.from(data, "base64");
      if ((!bytes.length && !eof) || bytes.length > GPU_CHUNK_BYTES || bytes.toString("base64") !== data) {
        throw new Error("Invalid GPU file chunk.");
      }
      if (range.offset + bytes.length > MAX_FILE_BYTES) throw new Error("GPU transfers support files up to 4 GiB.");
      signal?.throwIfAborted();
      range.expected = await access.stageChunk(partial, range, bytes, eof ? path.basename(file) : undefined);
      range.offset += bytes.length;
      if (eof) {
        committed = true;
        return result();
      }
    }
  } finally {
    if (!committed) await access.unlink(partial).catch(() => undefined);
  }
};
