import { createHash } from "node:crypto";
import { Effect, Fiber } from "effect";
import { EncryptJWT, jwtDecrypt } from "jose";
import { isLinkedFilePath } from "@stella/contracts/device-files";
import type { DriveFileUrl } from "@stella/contracts/backend/drive";
import {
  DEVICE_REQUEST_CLOUD_ASKER,
  LINKED_FILE_CHUNK_BYTES,
  type LinkedFileReadParams,
} from "@stella/contracts/turn-plane/device-requests";
import { builderServiceSecret, builderServiceSecrets } from "./secret-rotation.js";
import type { DeviceRequestRelay } from "./device-request-relay.js";
import type { OwnerContext, OwnerDbReader } from "./owner-store/registry.js";
import { catalogRoute } from "./owner-store/drive-format.js";
import { checkDriveAccess, readCatalog } from "./owner-store/drive-transport.js";
import { RpcError } from "./owner-store/errors.js";
import { readCloudFileRange } from "./linked-cloud-file.js";

export const LINKED_FILE_ROUTE = "/api/drive/linked";
const TTL_MS = 10 * 60_000;

export type LinkedFile = {
  device_id: string;
  source_path: string;
  linked_path: string;
  drive_path: string | null;
  cloud_sha256: string | null;
  name: string;
  size_bytes: number;
  content_type: string;
  updated_at: number;
};

export const linkedFile = (db: OwnerDbReader, path: string): LinkedFile | null =>
  isLinkedFilePath(path) ? db.one<LinkedFile>("SELECT * FROM drive_device_files WHERE linked_path = ?", path) : null;

// Bind the short-lived URL to this deployment, owner and exact registration. Keep
// account identifiers and paths out of the public address, including its query.
const linkKey = (secret: string, origin: string) =>
  createHash("sha256").update(`stella-linked-file-v1\0${origin}\0${secret}`).digest();

export const liveFileUrl = async (ctx: OwnerContext, file: LinkedFile): Promise<DriveFileUrl> => {
  if (file.cloud_sha256 === null && !ctx.host.isDeviceOnline(file.device_id)) {
    throw new RpcError("NOT_FOUND", "The computer with this file is offline.", { reason: "linked_file_offline" });
  }
  const secret = builderServiceSecret(ctx.env);
  const origin = ctx.env.CLOUD_BUILDER_PUBLIC_URL;
  if (!secret || !origin) throw new RpcError("UNAVAILABLE", "The file relay is unavailable.");
  const url = new URL(LINKED_FILE_ROUTE, origin);
  const expiresAt = Math.floor((Date.now() + TTL_MS) / 1000) * 1000;
  const token = await new EncryptJWT({ path: file.linked_path, revision: file.updated_at })
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setSubject(ctx.ownerId)
    .setExpirationTime(expiresAt / 1000)
    .encrypt(linkKey(secret, url.origin));
  url.searchParams.set("t", token);
  return {
    path: file.linked_path, name: file.name, sizeBytes: file.size_bytes, contentType: file.content_type,
    url: url.toString(), expiresAt, updatedAt: file.updated_at,
    version: `live:${file.cloud_sha256 ?? file.updated_at}`,
  };
};

export const verifyLiveFileUrl = async (env: unknown, url: URL) => {
  const token = url.searchParams.get("t");
  if (!token || token.length > 4096) return null;
  for (const secret of builderServiceSecrets(env)) {
    const result = await jwtDecrypt(token, linkKey(secret, url.origin), {
      keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"],
      requiredClaims: ["exp", "sub"],
    }).catch(() => null);
    if (!result) continue;
    const { sub, path, revision } = result.payload;
    if (sub && typeof path === "string" && isLinkedFilePath(path) && typeof revision === "number") {
      return { ownerId: sub, path, revision };
    }
  }
  return null;
};

// Single byte ranges, including suffixes and open-ended media seeks.
const byteRange = (range: string | null, size: number) => {
  if (range === null) return { start: 0, end: size };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!match || size === 0) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size, Number(match[2]) + 1) : size;
  return start < end ? { start, end } : null;
};

const offline = () => Response.json({ reason: "linked_file_offline" }, { status: 503, headers: { "cache-control": "no-store" } });

export const serveLiveFile = async (ctx: OwnerContext, relay: DeviceRequestRelay, request: Request): Promise<Response> => {
  const params = new URL(request.url).searchParams;
  const resolve = async (path: string): Promise<LinkedFile | null> => {
    checkDriveAccess(ctx);
    const route = catalogRoute(ctx.db);
    return route ? readCatalog(ctx, route, "catalog.link", path) : linkedFile(ctx.db, path);
  };
  const file = await resolve(params.get("path") ?? "").catch(() => undefined);
  if (file === undefined) return offline();
  if (!file || String(file.updated_at) !== params.get("revision")) return new Response(null, { status: 404 });
  const size = file.size_bytes;
  const range = request.method === "HEAD" ? null : request.headers.get("range");
  const bounds = byteRange(range, size);
  const headers = new Headers({
    "accept-ranges": "bytes",
    "access-control-expose-headers": "Content-Range, Accept-Ranges, Content-Length",
    "cache-control": "private, no-store, no-transform",
    "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  if (!bounds) {
    headers.set("content-range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  const { start, end } = bounds;
  const type = file.content_type.split(";")[0]!.trim().toLowerCase();
  const inline = /^(?:(?:image|video|audio)\/[a-z0-9.+-]+|application\/pdf|text\/plain)$/.test(type) && type !== "image/svg+xml";
  headers.set("content-type", inline ? type : "application/octet-stream");
  headers.set("content-disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name).replace(/'/g, "%27")}`);
  if (range !== null) headers.set("content-range", `bytes ${start}-${end - 1}/${size}`);
  headers.set("content-length", String(end - start));
  if (request.method === "HEAD") return new Response(null, { headers });
  // Desktop pushes a whole slice into the same socket as other reads and
  // presence traffic. Start small so parallel opens and abandoned seeks don't
  // strand the next request behind megabytes of already queued frames.
  const initialSlice = 128 * 1024;
  let desktopSlice = initialSlice;
  const read = async (offset: number, signal: AbortSignal): Promise<Uint8Array | null> => {
    if (signal.aborted || (offset !== start && (await resolve(file.linked_path))?.updated_at !== file.updated_at)) return null;
    const length = Math.min(end - offset, file.cloud_sha256 !== null ? LINKED_FILE_CHUNK_BYTES : desktopSlice);
    if (file.cloud_sha256 !== null) {
      return readCloudFileRange(ctx, file.device_id, file.source_path, offset, length, size, file.cloud_sha256);
    }
    // The desktop resolves this identifier only against its own account-local
    // list of authorized publications. Never send it a server-selected path.
    const params: LinkedFileReadParams = { linkedPath: file.linked_path, sizeBytes: size, offset, length };
    const started = Date.now();
    const result = await relay.open({
      deviceId: file.device_id, method: "linkedFile.read", mobileDeviceId: DEVICE_REQUEST_CLOUD_ASKER,
      requestId: `linked:${crypto.randomUUID()}`, paramsJson: JSON.stringify(params), signal,
    });
    if (!result.ok) {
      await result.body?.cancel();
      return null;
    }
    const bytes = await result.arrayBuffer();
    if (bytes.byteLength !== length) return null;
    // Grow only on fast links; include queue time in the congestion signal.
    const elapsed = Date.now() - started;
    if (elapsed < 500) desktopSlice = Math.min(LINKED_FILE_CHUNK_BYTES, desktopSlice * 2);
    else if (elapsed > 1500) desktopSlice = Math.max(initialSlice, desktopSlice / 2);
    return new Uint8Array(bytes);
  };
  // Verify the first slice before committing success. Pull subsequent bounded
  // slices only as the client reads, so a seek never queues the whole video.
  const first = await read(start, request.signal).catch(() => null);
  if (!first) return offline();
  const init = { status: range !== null ? 206 : 200, headers };
  if (first.byteLength === end - start) return new Response(first, init);
  let offset = start + first.byteLength;
  // Interrupt only the active pull, including any wait for a desktop slot.
  let pending: Fiber.Fiber<Uint8Array | null> | undefined;
  const cancel = () => {
    if (pending) Effect.runFork(Fiber.interrupt(pending));
  };
  const bytes = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(first); },
    cancel,
    async pull(controller) {
      pending = Effect.runFork(Effect.promise((signal) => read(offset, signal)), { signal: request.signal });
      const next = await Effect.runPromise(Fiber.join(pending)).finally(() => { pending = undefined; });
      if (!next) throw new Error("The linked file is no longer available.");
      controller.enqueue(next);
      offset += next.byteLength;
      if (offset === end) controller.close();
    },
  });
  const stream = new FixedLengthStream(end - start);
  void bytes.pipeTo(stream.writable, { signal: request.signal }).catch(cancel);
  return new Response(stream.readable, init);
};
