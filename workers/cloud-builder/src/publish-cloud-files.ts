import { rewriteViewFileReferences } from "@stella/views/file-references";
import { createHash } from "node:crypto";
import { attachmentContentType } from "@stella/contracts/attachment-content-type";
import { DEVICE_FILE_COPY_LIMITS, deviceFileLinkedPath, deviceFileCopyDigestInput, deviceFileCopyDigestFolder, HIDDEN_DEVICE_FILES_DRIVE_FOLDER } from "@stella/contracts/device-files";
import { documentAssetPaths } from "@stella/contracts/document-asset-paths";
import { DOCUMENT_ASSET_LIMITS, isAssetDocumentPath } from "@stella/contracts/html-relative-assets";
import { extractLocalFileLinkPaths } from "@stella/contracts/local-file-links";
import type { DeviceFileRecordInput } from "@stella/contracts/backend/drive";
import { directUploadBody } from "./drive-direct-stream.js";
import { cloudFilePath } from "./linked-cloud-file.js";
import { unwrapRpc } from "./owner-store/errors.js";
import { ownerGateStub, releasingStub } from "./rpc-release.js";
import { isSlackConversationId } from "./slack/conversation-id.js";
import { contentTypeForName } from "./world-drive-files.js";
import { turnSaveKey, worldName, WORLD_ROOT } from "./workspace.js";

type Environment = Pick<Cloudflare.Env, "OWNER_GATES" | "WORLDS" | "DRIVE">;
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
const batchSize = DEVICE_FILE_COPY_LIMITS.maxLocatePaths;
type PublishEntry = { sourcePath: string; stored: string; assetBudget?: { remaining: number } };
type World = ReturnType<Cloudflare.Env["WORLDS"]["getByName"]>;

// Parse the same saved versions we publish. Never walk the directory: only
// declared assets under this document's root can enter the normal file queue.
async function referencedAssets(
  world: World, deviceId: string, doc: PublishEntry, sha256: string, size: number, scan: { remaining: number },
): Promise<PublishEntry[]> {
  const root = doc.sourcePath.slice(0, doc.sourcePath.lastIndexOf("/") + 1);
  const assetPath = (path: string) => path.startsWith(root) && path.trim() === path ? cloudFilePath(deviceId, path) : null;
  const read = async (stored: string, hash: string, length: number) => {
    if (!length || length > Math.min(scan.remaining, DOCUMENT_ASSET_LIMITS.maxDocumentBytes)) return null;
    scan.remaining -= length;
    const bytes = await world.readFile(stored, { length, sha256: hash });
    return bytes?.length === length ? new TextDecoder().decode(bytes) : null;
  };
  const text = await read(doc.stored, sha256, size);
  if (!text) return [];
  const paths = await documentAssetPaths(doc.sourcePath, text, async path => {
    const stored = assetPath(path);
    if (!stored || !/\.(?:css|m?js)$/iu.test(path)) return null;
    const entry = await world.stat(stored).catch(() => null);
    return entry?.kind === "file" && entry.sha256 ? read(stored, entry.sha256, entry.size).catch(() => null) : null;
  });
  const assetBudget = { remaining: 64 * 1024 * 1024 };
  return paths.flatMap(sourcePath => {
    const stored = assetPath(sourcePath);
    return stored ? [{ sourcePath, stored, assetBudget }] : [];
  });
}

// Drive's direct upload checks quota and records cleanup debt before writing.
// Pin every chunk to the original hash so workspace changes cannot splice versions.
async function copyFile(
  call: (name: string, args: unknown) => Promise<unknown>,
  bucket: R2Bucket, path: string, file: { sizeBytes: number; contentType: string },
  read: (offset: number, length: number) => Promise<Uint8Array | null>,
): Promise<string | undefined> {
  const { sizeBytes, contentType } = file;
  const target = await call("drive.prepareDirectPut", { path, sizeBytes }) as {
    path: string; r2Key: string; uploadId: string; debtId: string; writeUntil?: number;
  };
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
  await bucket.put(target.r2Key, directUploadBody(source, sizeBytes, target.writeUntil), {
    httpMetadata: { contentType },
  });
  const saved = await call("drive.commitDirectPut", { ...target, sizeBytes, contentType, source: "agent" }) as { path: string; keptExisting?: boolean };
  return saved.keptExisting ? undefined : saved.path;
}

// Run only after the executor has flushed the task's save. Only the server's
// turn identity chooses a save; no path from a device/Drive request can do so.
export async function publishCloudFiles(env: Environment, task: Task, answer: string, viewPaths: Iterable<string> = []) {
  const conversationId = task.conversationId ?? task.originConversationId;
  if (!conversationId || isSlackConversationId(conversationId) || isSlackConversationId(task.originConversationId ?? "")) return;
  const paths = new Set([...viewPaths, ...extractLocalFileLinkPaths(answer)]);
  const deviceId = device(task);
  const entries: PublishEntry[] = [...paths].flatMap((sourcePath) => {
    const stored = cloudFilePath(deviceId, sourcePath);
    return stored ? [{ sourcePath, stored }] : [];
  });
  if (!entries.length) return;
  const explicitCount = entries.length;
  const scan = { remaining: 8 * 1024 * 1024 };
  const world = releasingStub(env.WORLDS.getByName(await worldName(task.ownerId)));
  const gate = ownerGateStub(env.OWNER_GATES, task.ownerId);
  const call = async (name: string, args: unknown) => unwrapRpc(await gate.ownerInternal({ name, args, ownerGeneration: task.ownerGeneration }));
  // #113 cannot open live-only .linked files. Once 95% of 7-day active desktops
  // run #114+, revert this transition first, then a8ffa16141 (prepareUpload).
  const canCopy = env.DRIVE;
  // Flush each page before copying more bytes. Retry a changed file or a
  // removed copy, but do not rewrite the same upload on a View/reply replay.
  for (let start = 0; start < entries.length;) {
    const batch = entries.slice(start, start + batchSize);
    start += batch.length;
    const versions = await call("drive.cloudFileVersions", {
      deviceId, paths: batch.map(({ sourcePath }) => sourcePath),
    }) as Record<string, string>;
    const files: (DeviceFileRecordInput & { sha256: string })[] = [];
    for (const item of batch) {
      const { stored, sourcePath, assetBudget } = item;
      const entry = await world.stat(stored).catch(() => null);
      if (entry?.kind !== "file" || !entry.sha256) continue;
      // Re-scan on replay: a referenced image may change independently of
      // the document. Never expand an asset as another document.
      if (!assetBudget && isAssetDocumentPath(sourcePath) && entries.length - explicitCount < DOCUMENT_ASSET_LIMITS.maxPerPublish) {
        const assets = await referencedAssets(world, deviceId, item, entry.sha256, entry.size, scan).catch(() => []);
        for (const asset of assets) {
          if (entries.length - explicitCount >= DOCUMENT_ASSET_LIMITS.maxPerPublish) break;
          if (paths.has(asset.sourcePath)) continue;
          paths.add(asset.sourcePath);
          entries.push(asset);
        }
      }
      if (versions[sourcePath] === entry.sha256) continue;
      const name = sourcePath.split("/").at(-1)!;
      const file = { sourcePath, sha256: entry.sha256, sizeBytes: entry.size, contentType: attachmentContentType({ name, declared: contentTypeForName(name) }) };
      let drivePath: string | undefined;
      if (canCopy && env.DRIVE && entry.size <= DEVICE_FILE_COPY_LIMITS.maxFileBytes && (!assetBudget || entry.size <= assetBudget.remaining)) {
        if (assetBudget) assetBudget.remaining -= entry.size;
        const folder = deviceFileCopyDigestFolder(digestOf(deviceId, sourcePath));
        const destination = `${HIDDEN_DEVICE_FILES_DRIVE_FOLDER}/Cloud/${folder}/${name}`;
        drivePath = await copyFile(call, env.DRIVE, destination, file, (offset, length) =>
          world.readFile(stored, { offset, length, sha256: file.sha256 }),
        ).catch((error: unknown) => {
          const code = (error as { code?: unknown })?.code;
          console.warn(JSON.stringify({ event: "cloud_link_copy_unavailable", turnId: task.turnId, code: typeof code === "string" ? code : "storage" }));
          return undefined;
        });
      }
      files.push({ ...file, ...(drivePath ? { drivePath } : {}) });
    }
    if (files.length) await call("drive.recordCloudFiles", { deviceId, files });
  }
}

// The View is posted before the save is flushed. Give it the stable address
// immediately and remember only the original literal paths until that flush.
export async function cloudViewLinks(
  task: Pick<Task, "conversationId" | "threadId">, source: string, data: unknown, authored?: (start: number, end: number) => boolean,
) {
  const paths = new Set<string>();
  const prefix = `${WORLD_ROOT}/`;
  const unchanged = { source, data, paths, changed: false };
  if (!task.conversationId || isSlackConversationId(task.conversationId) ||
      (!source.includes(prefix) && !JSON.stringify(data)?.includes(prefix))) return unchanged;
  const deviceId = device(task);
  const drivePrefix = `${prefix}drive/`;
  const resolve = (value: string): string | null => {
    if (!value.startsWith(prefix) || value.includes("${") || /[\x00-\x1f\x7f\\]/u.test(value)) return null;
    if (value.startsWith(drivePrefix)) {
      const parts = value.slice(drivePrefix.length).split("/");
      return parts.every(part => part && !part.startsWith(".")) ? value : null;
    }
    if (!cloudFilePath(deviceId, value)) return null;
    paths.add(value);
    return value;
  };
  const rewritten = await rewriteViewFileReferences(source, data, resolve, async (found) =>
    Object.fromEntries(found.map((value) => {
      const path = value.startsWith(drivePrefix) ? value.slice(drivePrefix.length) : deviceFileLinkedPath(digestOf(deviceId, value), value);
      return [value, `stella://drive/${path.split("/").map(encodeURIComponent).join("/")}`];
    })), authored,
  );
  return { ...rewritten, paths };
}

// This transient queue belongs to one container turn and is removed by its
// normal terminal cleanup. A full page stays below 128 KiB even at the world
// path byte limit. The unpaged key can exist on an in-flight pre-upgrade turn.
const viewKey = (turn: { turnId: string; attemptGeneration?: number }) =>
  `linkedViewFiles:${turn.turnId}:${turn.attemptGeneration ?? 0}`;

export async function pendingViewPaths(
  storage: Pick<DurableObjectStorage, "list" | "get">, turn: Parameters<typeof viewKey>[0],
) {
  const key = viewKey(turn);
  const pages = await storage.list<string[]>({ prefix: `${key}:` });
  return new Set([...(await storage.get<string[]>(key) ?? []), ...[...pages.values()].flat()]);
}

export async function rememberViewPaths(
  storage: DurableObjectStorage, turn: Parameters<typeof viewKey>[0], paths: Set<string>,
) {
  await storage.transaction(async (txn) => {
    const previous = await pendingViewPaths(txn, turn);
    const added = [...paths].filter(path => !previous.has(path));
    if (!added.length) return;
    // Bound turn cleanup keys and memory. Reject before publishing this View;
    // never silently discard paths from another View or return broken aliases.
    if (previous.size + added.length > 2048) throw new Error("A cloud task can link up to 2048 workspace files per turn.");
    const all = [...previous, ...added];
    const key = viewKey(turn);
    const pages: Record<string, string[]> = {};
    // Preserve full pages; migrate the old unpaged key on the first append.
    const tail = previous.size - previous.size % batchSize;
    const first = tail && await txn.get(key) ? 0 : tail;
    for (let start = first; start < all.length; start += batchSize) {
      pages[`${key}:${String(start).padStart(4, "0")}`] = all.slice(start, start + batchSize);
    }
    await txn.put(pages);
    await txn.delete(key);
  });
}
