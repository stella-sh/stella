import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { DriveFileUrl, DrivePagePreview } from "@stella/contracts/backend/drive";
import { P2P_FILE_CHUNK, type P2pFileChunk } from "@stella/contracts/p2p";
import { PAGE_PREVIEW_CONTENT_TYPE, PAGE_PREVIEW_MAX_BYTES, PAGE_PREVIEW_SHAPES, type PagePreviewShape } from "@stella/contracts/page-preview";

const PATH = "/link/drive";
const DRIVE_PIPELINE_DEPTH = 4;

type ReadDrive = (
  computerId: string,
  path: string,
  offset: number,
  length: number,
  preview: PagePreviewShape | undefined,
  version: string,
) => Promise<P2pFileChunk>;

type OpenBulk = (
  computerId: string,
  path: string,
  version: string,
  size: number,
  start: number,
  end: number,
  warmOnly: boolean,
) => Promise<{ chunks: AsyncIterable<Uint8Array>; close: () => void } | null>;

const PREVIEW_MAX_BYTES = PAGE_PREVIEW_MAX_BYTES * 4;

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "range",
  "access-control-expose-headers": "content-range, content-length, accept-ranges",
};

const safeHeaderName = (name: string) => name.replace(/[^\w .()-]/g, "_").slice(0, 200) || "file";

export function linkDrive(baseUrl: () => string, readDrive: ReadDrive, openBulk?: OpenBulk) {
  const key = randomBytes(32);
  const sign = (parts: string[]) => createHmac("sha256", key).update(parts.join("\n")).digest("base64url");
  const fields = ["c", "p", "n", "t", "z", "e", "v", "b"] as const;

  const signedUrl = (values: string[]): string => {
    const query = new URLSearchParams(fields.map((field, index) => [field, values[index]!]));
    query.set("s", sign(values));
    return `${baseUrl()}${PATH}?${query}`;
  };

  const url = (computerId: string, file: DriveFileUrl): string =>
    signedUrl([computerId, file.path, file.name, file.contentType, String(file.sizeBytes), String(file.expiresAt), "", file.version ?? ""]);

  const previewUrl = (computerId: string, preview: DrivePagePreview, shape: PagePreviewShape): string =>
    signedUrl([
      computerId,
      preview.path,
      `${preview.path.split("/").pop() || "page"}.jpg`,
      PAGE_PREVIEW_CONTENT_TYPE,
      "",
      String(preview.expiresAt),
      shape,
      preview.version ?? "",
    ]);

  const previewBytes = async (
    computerId: string,
    path: string,
    shape: PagePreviewShape,
    version: string,
  ): Promise<{ bytes: Buffer; mimeType?: string }> => {
    const parts: Buffer[] = [];
    let mimeType: string | undefined;
    for (let offset = 0; ; ) {
      const chunk = await readDrive(computerId, path, offset, PREVIEW_MAX_BYTES - offset, shape, version);
      const bytes = Buffer.from(chunk.data, "base64");
      parts.push(bytes);
      offset += bytes.length;
      mimeType ??= chunk.mimeType;
      if (chunk.done) return { bytes: Buffer.concat(parts), ...(mimeType ? { mimeType } : {}) };
      if (bytes.length === 0 || offset >= PREVIEW_MAX_BYTES) throw new Error("The page preview stopped coming.");
    }
  };

  const stream = (computerId: string, path: string, version: string, size: number, start: number, end: number) => {
    let offset = start;
    let nextDispatch = start;
    let cancelled = false;
    let eofDispatched = false;
    let activeRequests = 0;
    const inflight: Array<{ offset: number; length: number; promise: Promise<P2pFileChunk> }> = [];

    const fillWindow = () => {
      while (
        !cancelled &&
        !eofDispatched &&
        inflight.length < DRIVE_PIPELINE_DEPTH &&
        activeRequests < DRIVE_PIPELINE_DEPTH &&
        nextDispatch <= end
      ) {
        const reqOffset = nextDispatch;
        const reqLen = Math.min(P2P_FILE_CHUNK, end + 1 - reqOffset);
        nextDispatch += reqLen;
        activeRequests += 1;
        const promise = readDrive(computerId, path, reqOffset, reqLen, undefined, version).finally(() => {
          activeRequests = Math.max(0, activeRequests - 1);
          if (!cancelled && !eofDispatched) fillWindow();
        });
        promise.catch(() => undefined);
        inflight.push({ offset: reqOffset, length: reqLen, promise });
      }
    };

    return new ReadableStream<Uint8Array>({
      start() {
        fillWindow();
      },
      async pull(controller) {
        if (offset > end || cancelled) return controller.close();
        try {
          fillWindow();
          let head = inflight.shift();
          if (!head && offset <= end) {
            const reqOffset = offset;
            const reqLen = Math.min(P2P_FILE_CHUNK, end + 1 - reqOffset);
            nextDispatch = reqOffset + reqLen;
            activeRequests += 1;
            const promise = readDrive(computerId, path, reqOffset, reqLen, undefined, version).finally(() => {
              activeRequests = Math.max(0, activeRequests - 1);
              if (!cancelled && !eofDispatched) fillWindow();
            });
            promise.catch(() => undefined);
            head = { offset: reqOffset, length: reqLen, promise };
          }
          if (!head) return controller.close();
          const chunk = await head.promise;
          if (cancelled) return;
          if (chunk.size !== size) throw new Error("That file changed on the computer while it was being read.");
          const bytes = Buffer.from(chunk.data, "base64");
          if (bytes.length === 0) throw new Error("That file stopped coming before its end.");
          const wanted = bytes.subarray(0, end + 1 - offset);
          offset += wanted.length;
          if (chunk.done && offset <= end) {
            throw new Error("That file stopped coming before its end.");
          }
          if (wanted.length < head.length && !chunk.done && offset <= end) {
            inflight.length = 0;
            nextDispatch = offset;
          }
          if (offset > end) {
            eofDispatched = true;
            inflight.length = 0;
          } else {
            fillWindow();
          }
          controller.enqueue(new Uint8Array(wanted.buffer, wanted.byteOffset, wanted.byteLength));
          if (offset > end) controller.close();
        } catch (error) {
          cancelled = true;
          inflight.length = 0;
          controller.error(error);
        }
      },
      cancel() {
        cancelled = true;
        inflight.length = 0;
      },
    });
  };

  const body = (computerId: string, path: string, version: string, size: number, start: number, end: number) => {
    if (!openBulk) return stream(computerId, path, version, size, start, end);
    const warmOnly = end + 1 - start <= P2P_FILE_CHUNK;
    let offset = start;
    let opened = false;
    let cancelled = false;
    let bulk: Awaited<ReturnType<OpenBulk>> = null;
    let iterator: AsyncIterator<Uint8Array> | null = null;
    let chunked: ReadableStreamDefaultReader<Uint8Array> | null = null;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (!opened) {
            opened = true;
            bulk = await openBulk(computerId, path, version, size, start, end, warmOnly).catch(() => null);
            if (cancelled) {
              bulk?.close();
              return;
            }
            iterator = bulk ? bulk.chunks[Symbol.asyncIterator]() : null;
          }
          if (iterator) {
            try {
              const next = await iterator.next();
              if (!next.done) {
                offset += next.value.byteLength;
                controller.enqueue(next.value);
                return;
              }
            } catch {
              // Broke off part way: the chunked reads go on from here.
            }
            iterator = null;
            bulk?.close();
            if (offset > end) return controller.close();
          }
          chunked ??= stream(computerId, path, version, size, offset, end).getReader();
          const next = await chunked.read();
          if (next.done) return controller.close();
          offset += next.value.byteLength;
          controller.enqueue(next.value);
        } catch (error) {
          controller.error(error);
        }
      },
      cancel() {
        cancelled = true;
        bulk?.close();
        void chunked?.cancel().catch(() => undefined);
      },
    });
  };

  const handle = (request: Request, at: URL): Promise<Response> | null => {
    if (at.pathname !== PATH) return null;
    if (request.method === "OPTIONS") return Promise.resolve(new Response(null, { status: 204, headers: CORS }));
    if (request.method !== "GET" && request.method !== "HEAD") return null;
    const values = fields.map((field) => at.searchParams.get(field) ?? "");
    const expected = Buffer.from(sign(values));
    const given = Buffer.from(at.searchParams.get("s") ?? "");
    if (expected.length !== given.length || !timingSafeEqual(expected, given) || !(Number(values[5]) > Date.now())) {
      return Promise.resolve(new Response("Forbidden", { status: 403, headers: CORS }));
    }
    const [computerId, path, name, contentType, sizeText, , previewText, versionText] = values as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    if (!versionText) return Promise.resolve(new Response("Not found", { status: 404, headers: CORS }));
    const version = versionText;
    const shape = PAGE_PREVIEW_SHAPES.find((entry) => entry === previewText);
    if (shape) {
      return previewBytes(computerId, path, shape, version).then(
        ({ bytes, mimeType }) =>
          new Response(request.method === "HEAD" ? null : new Uint8Array(bytes), {
            headers: {
              ...CORS,
              "content-type": mimeType || contentType,
              "content-length": String(bytes.length),
              "cache-control": "private, max-age=3600",
            },
          }),
        () => new Response("Not found", { status: 404, headers: CORS }),
      );
    }
    const size = Number(sizeText);
    const headers = {
      ...CORS,
      "content-type": contentType || "application/octet-stream",
      "content-disposition": `inline; filename="${safeHeaderName(name)}"`,
      "accept-ranges": "bytes",
      "cache-control": "private, max-age=3600",
    };
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
    let start = 0;
    let end = size - 1;
    let status = 200;
    if (range && (range[1] || range[2])) {
      start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start >= size || start > end) {
        return Promise.resolve(new Response(null, { status: 416, headers: { ...CORS, "content-range": `bytes */${size}` } }));
      }
      status = 206;
    }
    const extra: Record<string, string> = { "content-length": String(Math.max(0, end - start + 1)) };
    if (status === 206) extra["content-range"] = `bytes ${start}-${end}/${size}`;
    const bytes = request.method === "HEAD" || size === 0 ? null : body(computerId, path, version, size, start, end);
    return Promise.resolve(new Response(bytes, { status, headers: { ...headers, ...extra } }));
  };

  return { url, previewUrl, handle };
}
