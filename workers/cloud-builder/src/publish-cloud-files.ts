import { createHash } from "node:crypto";
import { attachmentContentType } from "@stella/contracts/attachment-content-type";
import { DEVICE_FILE_COPY_LIMITS, deviceFileLinkedPath, deviceFileCopyDigestInput, deviceFileCopyDigestFolder, HIDDEN_DEVICE_FILES_DRIVE_FOLDER } from "@stella/contracts/device-files";
import { extractLocalFileLinkPaths } from "@stella/contracts/local-file-links";
import type { DeviceFileRecordInput } from "@stella/contracts/backend/drive";
import { cloudFilePath } from "./linked-cloud-file.js";
import { unwrapRpc } from "./owner-store/errors.js";
import { ownerGateStub, releasingStub } from "./rpc-release.js";
import { isSlackConversationId } from "./slack/conversation-id.js";
import { contentTypeForName } from "./world-drive-files.js";
import { turnSaveKey, worldName, WORLD_ROOT } from "./workspace.js";

type Environment = Pick<Cloudflare.Env, "OWNER_GATES" | "WORLDS">;
type Task = {
  ownerId: string;
  ownerGeneration: string;
  conversationId?: string;
  originConversationId?: string;
  turnId: string;
  threadId?: string;
  agentRole?: string;
};

const device = (task: Pick<Task, "threadId" | "agentRole">) => `cloud:${turnSaveKey(task)}`;
const digestOf = (id: string, path: string) => createHash("sha256").update(deviceFileCopyDigestInput(id, path)).digest("hex");
const limit = DEVICE_FILE_COPY_LIMITS.maxLocatePaths;

// Stage in bounded chunks. The source sha is checked on every read, so a
// workspace change cannot splice two versions into the same Drive object.
async function copyFile(
  call: (name: string, args: unknown) => Promise<unknown>,
  turnId: string, path: string, file: { sizeBytes: number; contentType: string; sha256: string },
  read: (offset: number, length: number) => Promise<Uint8Array | null>,
): Promise<string | undefined> {
  const { sizeBytes, contentType, sha256 } = file;
  const staged = await call("drive.turnStage", { turnId, files: [{ path, sizeBytes }] }) as { uploads: { url: string; uploadId: string }[] };
  const ticket = staged.uploads[0];
  if (!ticket) return;
  const stream = new FixedLengthStream(sizeBytes);
  let offset = 0;
  const source = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset === sizeBytes) return controller.close();
      const length = Math.min(2 * 1024 * 1024, sizeBytes - offset);
      const bytes = await read(offset, length);
      if (!bytes || bytes.byteLength !== length) throw new Error("The linked file changed.");
      controller.enqueue(bytes);
      offset += length;
    },
  });
  const [uploaded] = await Promise.all([
    fetch(ticket.url, { method: "PUT", body: stream.readable, headers: { "Content-Type": contentType }, signal: AbortSignal.timeout(30_000) }),
    source.pipeTo(stream.writable),
  ]);
  await uploaded.body?.cancel();
  if (!uploaded.ok) return;
  const saved = await call("drive.turnFiles", {
    turnId, hydratesDrive: false, source: "device-copy",
    files: [{ path, name: path.split("/").at(-1), sizeBytes, contentType, sha256, uploadId: ticket.uploadId }],
  }) as { files: { path: string; stored: boolean }[] };
  return saved.files.find((f) => f.stored && f.path === path)?.path;
}

// Run only after the executor has flushed the task's save. Only the server's
// turn identity chooses a save; no path from a device/Drive request can do so.
export async function publishCloudFiles(env: Environment, task: Task, answer: string, viewPaths: Iterable<string> = []) {
  const conversationId = task.conversationId ?? task.originConversationId;
  if (!conversationId || isSlackConversationId(conversationId) || isSlackConversationId(task.originConversationId ?? "")) return;
  const paths = new Set([...viewPaths, ...extractLocalFileLinkPaths(answer)]);
  const deviceId = device(task);
  const entries = [...paths].flatMap((sourcePath) => {
    const stored = cloudFilePath(deviceId, sourcePath);
    return stored ? [{ sourcePath, stored }] : [];
  }).slice(0, limit);
  if (!entries.length) return;
  const world = releasingStub(env.WORLDS.getByName(await worldName(task.ownerId)));
  const gate = ownerGateStub(env.OWNER_GATES, task.ownerId);
  const call = async (name: string, args: unknown) => unwrapRpc(await gate.ownerInternal({ name, args, ownerGeneration: task.ownerGeneration }));
  const files: (DeviceFileRecordInput & { sha256: string })[] = [];
  for (const { stored, sourcePath } of entries) {
    const entry = await world.stat(stored).catch(() => null);
    if (entry?.kind !== "file" || !entry.sha256) continue;
    const name = sourcePath.split("/").at(-1)!;
    const file = { sourcePath, sha256: entry.sha256, sizeBytes: entry.size, contentType: attachmentContentType({ name, declared: contentTypeForName(name) }) };
    let drivePath: string | undefined;
    if (entry.size <= DEVICE_FILE_COPY_LIMITS.maxFileBytes) {
      const folder = deviceFileCopyDigestFolder(digestOf(deviceId, sourcePath));
      const destination = `${HIDDEN_DEVICE_FILES_DRIVE_FOLDER}/Cloud/${folder}/${name}`;
      drivePath = await copyFile(call, task.turnId, destination, file, (offset, length) =>
        world.readFile(stored, { offset, length, sha256: file.sha256 }),
      ).catch(() => undefined);
    }
    files.push({ ...file, ...(drivePath ? { drivePath } : {}) });
  }
  if (files.length) await call("drive.recordCloudFiles", { deviceId, files });
}

// The View is posted before the save is flushed. Give it the stable address
// immediately and remember only the original literal paths until that flush.
export function cloudViewLinks(task: Pick<Task, "conversationId" | "threadId">, source: string, data: unknown) {
  const paths = new Set<string>();
  const deviceId = device(task);
  const convert = (value: string): string => {
    if (!value.startsWith(`${WORLD_ROOT}/`) || value.includes("${") || value.includes("\\")) return value;
    const encoded = (path: string) => encodeURIComponent(path).replace(/'/gu, "%27");
    if (value.startsWith(`${WORLD_ROOT}/drive/`)) {
      const parts = value.slice(`${WORLD_ROOT}/drive/`.length).split("/");
      if (parts.every(part => part && !part.startsWith("."))) return `stella://drive/${parts.map(encoded).join("/")}`;
      return value;
    }
    if (!cloudFilePath(deviceId, value) || (paths.size >= limit && !paths.has(value))) return value;
    paths.add(value);
    return `stella://drive/${deviceFileLinkedPath(digestOf(deviceId, value), value).split("/").map(encoded).join("/")}`;
  };
  if (!task.conversationId || isSlackConversationId(task.conversationId)) return { source, data, paths };
  source = source.replace(/(["'`])(\/workspace\/world\/[^"'`\r\n]+)\1/gu, (_match, quote, value) => `${quote}${convert(value)}${quote}`);
  if (data !== undefined) {
    let changed = false;
    const json = JSON.stringify(data, (_key, value) => {
      if (typeof value !== "string") return value;
      const next = convert(value);
      if (next !== value) changed = true;
      return next;
    });
    if (changed) data = JSON.parse(json);
  }
  return { source, data, paths };
}

export const cloudViewPathsKey = (turn: { turnId: string; attemptGeneration?: number }) =>
  `linkedViewFiles:${turn.turnId}:${turn.attemptGeneration ?? 0}`;
