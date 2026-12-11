import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, promises as fs, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { PagePreviewShape } from "@stella/contracts/page-preview";
import { PAGE_PREVIEW_SHAPES } from "@stella/contracts/page-preview";
import type { LocalDriveBlobs } from "@stella/owner-store/domains/local-drive";

export type PageDrawer = (page: { html: string; path: string }, shape: PagePreviewShape) => Promise<Uint8Array | null>;

const ID = /^[\w-]{8,64}$/;
const UPLOAD_PATH = "/drive/upload/";
const READ_PATH = "/drive/file/";

// The signed URL is the only credential (no cookies), so any page of this app may read it.
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, PUT",
  "access-control-allow-headers": "range, content-type",
  "access-control-expose-headers": "content-range, content-length, accept-ranges",
};

const safeHeaderName = (name: string) => name.replace(/[^\w .()-]/g, "_").slice(0, 200) || "file";

export type LocalDriveServer = LocalDriveBlobs & {
  fileOf(url: string): { path: string; contentType: string } | null;
  handle(request: Request, url: URL): Promise<Response> | null;
};

export function localDriveBlobs(dir: string, baseUrl: () => string, drawPage?: PageDrawer): LocalDriveServer {
  const uploads = join(dir, "uploads");
  const files = join(dir, "files");
  mkdirSync(uploads, { recursive: true, mode: 0o700 });
  mkdirSync(files, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  const sign = (...parts: string[]) => createHmac("sha256", key).update(parts.join("\n")).digest("base64url");
  const signed = (given: string | null, ...parts: string[]) => {
    if (!given) return false;
    const expected = Buffer.from(sign(...parts));
    const actual = Buffer.from(given);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  };
  const live = (expires: string | null) => Number(expires) > Date.now();
  const drawing = new Map<string, Promise<string | null>>();

  const drawPreview = async (blob: string, path: string, shape: PagePreviewShape, preview: string): Promise<string | null> => {
    const html = await fs.readFile(join(files, blob), "utf8").catch(() => null);
    if (html === null || !drawPage) return null;
    const jpeg = await drawPage({ html, path }, shape).catch(() => null);
    if (!jpeg?.byteLength) return null;
    const staged = join(files, `${preview}.drawing`);
    await fs.writeFile(staged, jpeg, { mode: 0o600 });
    await fs.rename(staged, join(files, preview));
    if (!existsSync(join(files, blob))) {
      rmSync(join(files, preview), { force: true });
      return null;
    }
    return preview;
  };

  const receive = async (request: Request, uploadId: string): Promise<Response> => {
    const target = join(uploads, uploadId);
    const writer = Bun.file(target).writer();
    try {
      if (request.body) for await (const chunk of request.body) writer.write(chunk);
    } finally {
      await writer.end();
    }
    return new Response(null, { status: 200, headers: CORS });
  };

  const serve = (request: Request, blob: string, name: string, contentType: string): Response => {
    const path = join(files, blob);
    if (!existsSync(path)) return new Response("Not found", { status: 404, headers: CORS });
    const file = Bun.file(path);
    const size = file.size;
    const headers = {
      ...CORS,
      "content-type": contentType,
      "content-disposition": `inline; filename="${safeHeaderName(name)}"`,
      "accept-ranges": "bytes",
      "cache-control": "private, max-age=3600",
    };
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start >= size || start > end) {
        return new Response(null, { status: 416, headers: { ...CORS, "content-range": `bytes */${size}` } });
      }
      return new Response(file.slice(start, end + 1), {
        status: 206,
        headers: { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(end - start + 1) },
      });
    }
    return new Response(file, { headers: { ...headers, "content-length": String(size) } });
  };

  return {
    uploadUrl(uploadId, expiresAt) {
      const exp = String(expiresAt);
      return `${baseUrl()}${UPLOAD_PATH}${uploadId}?e=${exp}&s=${sign("put", uploadId, exp)}`;
    },
    staged(uploadId) {
      if (!ID.test(uploadId)) return null;
      try {
        return statSync(join(uploads, uploadId)).size;
      } catch {
        return null;
      }
    },
    name: () => randomBytes(16).toString("hex"),
    commit(uploadId, blob) {
      if (!ID.test(uploadId) || !ID.test(blob)) throw new Error("Not an upload or a version name.");
      renameSync(join(uploads, uploadId), join(files, blob));
      chmodSync(join(files, blob), 0o600);
    },
    discard(uploadId) {
      if (ID.test(uploadId)) rmSync(join(uploads, uploadId), { force: true });
    },
    remove(blob) {
      if (!ID.test(blob)) return;
      rmSync(join(files, blob), { force: true });
      for (const shape of PAGE_PREVIEW_SHAPES) rmSync(join(files, `${blob}-${shape}`), { force: true });
    },
    pagePreview(blob, page, shape) {
      if (!ID.test(blob)) return Promise.resolve(null);
      const preview = `${blob}-${shape}`;
      if (existsSync(join(files, preview))) return Promise.resolve(preview);
      const pending = drawing.get(preview);
      if (pending) return pending;
      const work = drawPreview(blob, page.path, shape, preview).finally(() => drawing.delete(preview));
      drawing.set(preview, work);
      return work;
    },
    readUrl(blob, file, expiresAt) {
      const exp = String(expiresAt);
      const query = new URLSearchParams({ n: file.name, t: file.contentType, e: exp, s: sign("get", blob, file.name, file.contentType, exp) });
      return `${baseUrl()}${READ_PATH}${blob}?${query}`;
    },
    fileOf(raw) {
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        return null;
      }
      const blob = url.pathname.startsWith(READ_PATH) ? url.pathname.slice(READ_PATH.length) : "";
      const params = url.searchParams;
      const name = params.get("n") ?? "";
      const type = params.get("t") ?? "";
      if (!ID.test(blob) || !live(params.get("e")) || !signed(params.get("s"), "get", blob, name, type, params.get("e") ?? "")) return null;
      const path = join(files, blob);
      return existsSync(path) ? { path, contentType: type } : null;
    },
    handle(request, url) {
      const params = url.searchParams;
      if (request.method === "OPTIONS" && (url.pathname.startsWith(UPLOAD_PATH) || url.pathname.startsWith(READ_PATH))) {
        return Promise.resolve(new Response(null, { status: 204, headers: CORS }));
      }
      if (url.pathname.startsWith(UPLOAD_PATH) && request.method === "PUT") {
        const uploadId = url.pathname.slice(UPLOAD_PATH.length);
        if (!ID.test(uploadId) || !live(params.get("e")) || !signed(params.get("s"), "put", uploadId, params.get("e") ?? "")) {
          return Promise.resolve(new Response("Forbidden", { status: 403 }));
        }
        return receive(request, uploadId);
      }
      if (url.pathname.startsWith(READ_PATH) && (request.method === "GET" || request.method === "HEAD")) {
        const blob = url.pathname.slice(READ_PATH.length);
        const name = params.get("n") ?? "";
        const type = params.get("t") ?? "";
        if (!ID.test(blob) || !live(params.get("e")) || !signed(params.get("s"), "get", blob, name, type, params.get("e") ?? "")) {
          return Promise.resolve(new Response("Forbidden", { status: 403 }));
        }
        return Promise.resolve(serve(request, blob, name, type));
      }
      return null;
    },
  };
}
