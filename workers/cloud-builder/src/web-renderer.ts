import { WEB_RENDERER_UPLOAD_PREFIX } from "@stella/contracts/backend/app-source";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import { readBodyBytes } from "./http/body.js";
import { requireCaller } from "./http/caller.js";
import { fail, failRpcError } from "./http/response.js";
import { TREE_SHA_PATTERN, webRendererPrefix } from "./owner-store/domains/app-source.js";
import { ownerGateStub } from "./rpc-release.js";

export const WEB_RENDERER_PUBLIC_PREFIX = "/web-renderer/";

const MAX_TAR_BYTES = 64 * 1024 * 1024;
/** R2 operations count as subrequests; stay well under the per-request limit. */
const MAX_FILES = 800;
const PUT_CONCURRENCY = 16;
const FORK_NAME_PATTERN = /^u-[0-9a-f]{24}$/;
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

type WebRendererEnv = Pick<Cloudflare.Env, "OWNER_GATES" | "CLOUD_BUILDER_PUBLIC_URL" | "APP_BUILDS">;

type ForkRendererState = {
  forkName: string | null;
  treeSha?: string | null;
  previousTreeSha?: string | null;
  uploadingTreeShas?: string[];
};

type RecordWebRendererResult = {
  retired: string | null;
  retiredAt?: number;
  reuploadRequired?: boolean;
};

type CompletionMarker = {
  files: number;
  sha256: string;
};

const CONTENT_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
  txt: "text/plain; charset=utf-8",
};

const contentTypeOf = (path: string) =>
  CONTENT_TYPES[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream";

const cleanPath = (raw: string): string | null => {
  const path = raw.replace(/^\.\//, "");
  if (!path || path.startsWith("/") || path.includes("\\")) return null;
  const parts = path.split("/");
  return parts.some((part) => part === "" || part === "." || part === "..") ? null : path;
};

const etagMatches = (ifNoneMatch: string | null, etag: string | null): boolean => {
  if (!ifNoneMatch || !etag) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const target = etag.replace(/^W\//u, "");
  return trimmed.split(",").some((part) => part.trim().replace(/^W\//u, "") === target);
};

// Stored outside `<treeSha>/` (and `_complete` never matches TREE_SHA_PATTERN), so it is never
// publicly served, is purged with `webRendererPrefix(forkName)`, and is written only after every
// asset object in the tree has succeeded.
const completionMarkerKey = (forkName: string, treeSha: string) =>
  `${webRendererPrefix(forkName)}_complete/${treeSha}.json`;

const encoder = new TextEncoder();

const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let hex = "";
  for (let i = 0; i < digest.length; i += 1) {
    hex += digest[i]!.toString(16).padStart(2, "0");
  }
  return hex;
};

const manifestDigest = async (files: Array<{ path: string; bytes: Uint8Array }>): Promise<string> => {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const lines: string[] = [];
  for (const file of sorted) {
    lines.push(`${file.path}\0${file.bytes.byteLength}\0${await sha256Hex(file.bytes)}`);
  }
  return sha256Hex(encoder.encode(lines.join("\n")));
};

const readCompletionMarker = async (bucket: R2Bucket, key: string): Promise<CompletionMarker | null> => {
  const obj = await bucket.get(key);
  if (!obj) return null;
  const parsed = (await obj.json().catch(() => null)) as Partial<CompletionMarker> | null;
  return parsed && typeof parsed.files === "number" && typeof parsed.sha256 === "string"
    ? { files: parsed.files, sha256: parsed.sha256 }
    : null;
};

const decoder = new TextDecoder();
const field = (block: Uint8Array, start: number, length: number) => {
  const bytes = block.subarray(start, start + length);
  const end = bytes.indexOf(0);
  return decoder.decode(end < 0 ? bytes : bytes.subarray(0, end));
};

export const readTar = (archive: Uint8Array): Array<{ path: string; bytes: Uint8Array }> => {
  const files: Array<{ path: string; bytes: Uint8Array }> = [];
  let offset = 0;
  let paxPath: string | null = null;
  while (offset + 512 <= archive.byteLength) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = Number.parseInt(field(header, 124, 12).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Bad tar entry size.");
    const type = String.fromCharCode(header[156] ?? 0);
    const body = archive.subarray(offset + 512, offset + 512 + size);
    if (body.byteLength !== size) throw new Error("Truncated tar archive.");
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(decoder.decode(body))?.[1] ?? null;
      continue;
    }
    if (type === "g" || type === "5") continue;
    if (type !== "0" && type !== "\0") throw new Error("The archive may only hold files.");
    const prefix = field(header, 345, 155);
    const name = paxPath ?? (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100));
    paxPath = null;
    const path = cleanPath(name);
    if (!path) throw new Error(`Bad path in archive: ${name}`);
    files.push({ path, bytes: body });
  }
  return files;
};

const ownerInternal = async (
  env: WebRendererEnv,
  ownerId: string,
  ownerGeneration: string,
  name: string,
  args: unknown,
): Promise<unknown> => {
  const response = (await ownerGateStub(env.OWNER_GATES, ownerId).ownerInternal({
    name,
    args,
    ownerGeneration,
  })) as RpcResponse;
  if (!response.ok) throw Object.assign(new Error(response.error.message), { code: response.error.code });
  return response.value;
};

const putFiles = async (
  bucket: R2Bucket,
  prefix: string,
  files: Array<{ path: string; bytes: Uint8Array }>,
): Promise<void> => {
  const workers = Math.min(PUT_CONCURRENCY, files.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed) {
      const index = next;
      if (index >= files.length) return;
      next = index + 1;
      const file = files[index]!;
      try {
        await bucket.put(`${prefix}${file.path}`, file.bytes, {
          httpMetadata: { contentType: contentTypeOf(file.path) },
        });
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: workers }, () => worker()));
};

const writeCompleteTree = async (
  bucket: R2Bucket,
  forkName: string,
  treeSha: string,
  files: Array<{ path: string; bytes: Uint8Array }>,
  sha256: string,
): Promise<void> => {
  const prefix = `${webRendererPrefix(forkName)}${treeSha}/`;
  await putFiles(bucket, prefix, files);
  const marker: CompletionMarker = { files: files.length, sha256 };
  await bucket.put(completionMarkerKey(forkName, treeSha), JSON.stringify(marker), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
};

const upload = async (
  request: Request,
  env: WebRendererEnv,
  treeSha: string,
  waitUntil: (promise: Promise<unknown>) => void,
): Promise<Response> => {
  const verified = await requireCaller(request, env);
  if (!verified.ok) return failRpcError(verified.error);
  const { caller } = verified;
  const archive = await readBodyBytes(request, MAX_TAR_BYTES);
  if (!archive.ok) {
    return fail(archive.status, archive.status === 413 ? "The renderer is too large." : archive.error);
  }
  let files: Array<{ path: string; bytes: Uint8Array }>;
  try {
    files = readTar(archive.value);
  } catch (error) {
    return fail(400, error instanceof Error ? error.message : String(error));
  }
  if (!files.some((file) => file.path === "index.html")) return fail(400, "The renderer has no index.html.");
  if (files.length > MAX_FILES) return fail(413, "The renderer has too many files.");

  try {
    const ownerGeneration = (await ownerGateStub(env.OWNER_GATES, caller.ownerId).snapshot()).ownerGeneration;
    const {
      forkName,
      treeSha: currentTreeSha,
      previousTreeSha,
    } = (await ownerInternal(env, caller.ownerId, ownerGeneration, "appSource.webRendererFork", {
      uploadingTreeSha: treeSha,
    })) as ForkRendererState;
    if (!forkName) return fail(409, "You have no copy of Stella's source yet.");

    const sha256 = await manifestDigest(files);
    const alreadyKnown = currentTreeSha === treeSha || previousTreeSha === treeSha;
    const marker = alreadyKnown
      ? await readCompletionMarker(env.APP_BUILDS, completionMarkerKey(forkName, treeSha))
      : null;
    const alreadyStored = marker !== null && marker.files === files.length && marker.sha256 === sha256;

    let recorded: RecordWebRendererResult;
    if (alreadyStored) {
      // Never skip atomic DO activation: if another upload rotated `treeSha` out before we reached
      // the DO, `requireReferenced` refuses activation so we perform a full upload before activating.
      recorded = (await ownerInternal(env, caller.ownerId, ownerGeneration, "appSource.recordWebRenderer", {
        treeSha,
        requireReferenced: true,
      })) as RecordWebRendererResult;
      if (recorded.reuploadRequired) {
        await writeCompleteTree(env.APP_BUILDS, forkName, treeSha, files, sha256);
        recorded = (await ownerInternal(env, caller.ownerId, ownerGeneration, "appSource.recordWebRenderer", {
          treeSha,
        })) as RecordWebRendererResult;
      }
    } else {
      await writeCompleteTree(env.APP_BUILDS, forkName, treeSha, files, sha256);
      recorded = (await ownerInternal(env, caller.ownerId, ownerGeneration, "appSource.recordWebRenderer", {
        treeSha,
      })) as RecordWebRendererResult;
    }

    if (recorded.retired) {
      const retiredAt = recorded.retiredAt ?? Date.now();
      waitUntil(
        sweepRetired(env, caller.ownerId, ownerGeneration, forkName, recorded.retired, retiredAt).catch(() => {}),
      );
    }
    return Response.json({ path: `u/${forkName}/${treeSha}/`, files: files.length });
  } catch (error) {
    const code = (error as { code?: string }).code;
    console.error(JSON.stringify({
      event: "web_renderer_upload_failed",
      code,
      message: error instanceof Error ? error.message : String(error),
    }));
    return fail(code === "CONFLICT" ? 409 : 503, "The renderer couldn't be stored. Try again.");
  }
};

const isRetiredStillSafeToSweep = async (
  env: WebRendererEnv,
  ownerId: string,
  ownerGeneration: string,
  forkName: string,
  retired: string,
): Promise<boolean> => {
  const live = (await ownerInternal(env, ownerId, ownerGeneration, "appSource.webRendererFork", {})) as ForkRendererState;
  return (
    live.forkName === forkName &&
    live.treeSha !== retired &&
    live.previousTreeSha !== retired &&
    !live.uploadingTreeShas?.includes(retired)
  );
};

const sweepRetired = async (
  env: WebRendererEnv,
  ownerId: string,
  ownerGeneration: string,
  forkName: string,
  retired: string,
  retiredAt: number,
) => {
  // Re-verify live DO state right before deleting so a concurrently reactivated or re-uploading
  // renderer tree is never wiped by a delayed retirement sweep.
  if (!(await isRetiredStillSafeToSweep(env, ownerId, ownerGeneration, forkName, retired))) return;

  const markerKey = completionMarkerKey(forkName, retired);
  const markerHead = await env.APP_BUILDS.head(markerKey);
  if (markerHead && (!markerHead.uploaded || markerHead.uploaded.getTime() <= retiredAt)) {
    if (!(await isRetiredStillSafeToSweep(env, ownerId, ownerGeneration, forkName, retired))) return;
    // Delete completion marker first so an interrupted sweep never leaves a partial tree dedupable.
    await env.APP_BUILDS.delete(markerKey);
  }

  const prefix = `${webRendererPrefix(forkName)}${retired}/`;
  let cursor: string | undefined;
  do {
    const listing = await env.APP_BUILDS.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    const staleKeys = listing.objects
      .filter((entry) => !entry.uploaded || entry.uploaded.getTime() <= retiredAt)
      .map((entry) => entry.key);
    if (staleKeys.length > 0) {
      if (!(await isRetiredStillSafeToSweep(env, ownerId, ownerGeneration, forkName, retired))) return;
      await env.APP_BUILDS.delete(staleKeys);
    }
    cursor = listing.truncated ? listing.cursor : undefined;
  } while (cursor);
};

const assetHeaders = (contentType: string, etag: string, size?: number): Record<string, string> => ({
  "content-type": contentType,
  "cache-control": IMMUTABLE_CACHE_CONTROL,
  "x-content-type-options": "nosniff",
  etag,
  ...(typeof size === "number" ? { "content-length": String(size) } : {}),
});

const serve = async (
  request: Request,
  env: WebRendererEnv,
  rest: string,
): Promise<Response> => {
  if (request.method !== "GET" && request.method !== "HEAD") return fail(405, "Method not allowed.");
  const [forkName = "", treeSha = "", ...parts] = rest.split("/");
  const file = parts.length === 0 || parts.at(-1) === "" ? [...parts.filter(Boolean), "index.html"].join("/") : parts.join("/");
  let path: string | null;
  try {
    path = cleanPath(decodeURIComponent(file));
  } catch {
    path = null;
  }
  if (!FORK_NAME_PATTERN.test(forkName) || !TREE_SHA_PATTERN.test(treeSha) || !path) {
    return fail(404, "Not found.");
  }

  // Always check authoritative R2 (never an unpurgeable edge-local cache) so owner account purge
  // immediately stops serving deleted renderer assets, while preserving HEAD and conditional 304.
  const ifNoneMatch = request.headers.get("if-none-match");
  const key = `${webRendererPrefix(forkName)}${treeSha}/${path}`;
  if (request.method === "HEAD") {
    const head = await env.APP_BUILDS.head(key);
    if (!head) return fail(404, "Not found.");
    const headers = assetHeaders(head.httpMetadata?.contentType ?? contentTypeOf(path), head.httpEtag, head.size);
    if (etagMatches(ifNoneMatch, head.httpEtag)) {
      return new Response(null, {
        status: 304,
        headers: {
          "cache-control": IMMUTABLE_CACHE_CONTROL,
          "x-content-type-options": "nosniff",
          etag: head.httpEtag,
        },
      });
    }
    return new Response(null, { status: 200, headers });
  }

  const object = ifNoneMatch
    ? await env.APP_BUILDS.get(key, { onlyIf: new Headers({ "if-none-match": ifNoneMatch }) })
    : await env.APP_BUILDS.get(key);
  if (!object) return fail(404, "Not found.");
  const headers = assetHeaders(object.httpMetadata?.contentType ?? contentTypeOf(path), object.httpEtag, object.size);
  const body = "body" in object ? (object as R2ObjectBody).body : null;
  if (!body || etagMatches(ifNoneMatch, object.httpEtag)) {
    if (body) await body.cancel().catch(() => {});
    return new Response(null, {
      status: 304,
      headers: {
        "cache-control": IMMUTABLE_CACHE_CONTROL,
        "x-content-type-options": "nosniff",
        etag: object.httpEtag,
      },
    });
  }

  return new Response(body, { status: 200, headers });
};

export const handleWebRendererRoute = async (
  request: Request,
  env: WebRendererEnv,
  waitUntil: (promise: Promise<unknown>) => void,
): Promise<Response | null> => {
  const path = new URL(request.url).pathname;
  if (path.startsWith(WEB_RENDERER_PUBLIC_PREFIX)) {
    return await serve(request, env, path.slice(WEB_RENDERER_PUBLIC_PREFIX.length));
  }
  if (!path.startsWith(WEB_RENDERER_UPLOAD_PREFIX)) return null;
  const treeSha = path.slice(WEB_RENDERER_UPLOAD_PREFIX.length);
  if (!TREE_SHA_PATTERN.test(treeSha)) return fail(404, "Not found.");
  if (request.method !== "PUT") return fail(405, "Method not allowed.");
  return await upload(request, env, treeSha, waitUntil);
};
