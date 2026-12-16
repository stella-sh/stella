import { GESTURE_MS } from "@stella/views/call-policy";
import { HTML_VIEW_PICTURE_SCHEME } from "@stella/views/html-view";
import { viewDriveMediaPath, viewDriveTargetPath } from "@stella/views/links";
import type { DriveFileUrl } from "@stella/contracts/backend/drive";
import { backendClient, readBackendAccountEpoch } from "@/platform/backend/backend-client";
import type { ViewDriveGrant } from "./view-drive-access";

/** Largest Drive picture a page is served. */
const MAX_PICTURE_BYTES = 32 << 20;

const MEDIA_TYPES: Record<string, string> = {
  mkv: "video/x-matroska", avi: "video/x-msvideo",
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", ogv: "video/ogg",
  mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", flac: "audio/flac", aac: "audio/aac",
  ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", aif: "audio/aiff", aiff: "audio/aiff",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  heic: "image/heic",
  heif: "image/heif",
};

const mediaType = (path: string) => MEDIA_TYPES[path.slice(path.lastIndexOf(".") + 1).toLowerCase()];
const mediaHeaders = (type: string): Record<string, string> => ({
  "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
});

export type PictureResponse = { status: number; headers: Record<string, string>; body: string | Uint8Array };

const refused: PictureResponse = { status: 404, headers: {}, body: "" };

const randomToken = (): string => {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
};

const loopbackMedia = typeof process !== "undefined" && (process.platform === "linux" || process.platform === "darwin");

/** The link the page's `<img>` loads for a picture token: WebView2 serves a custom scheme as `https://<scheme>.localhost` (engine webview.rs scheme_url). */
const pictureLink = (token: string, native: boolean): string =>
  !native && process.platform === "win32" ? `https://${HTML_VIEW_PICTURE_SCHEME}.localhost/${token}` : `${HTML_VIEW_PICTURE_SCHEME}://localhost/${token}`;

/**
 * Drive files for one HTML view's page (`stella://drive/<path>`), with TSX views' rules: they open and load only where the
 * frame was given a grant (the owner's own surfaces, and never a View taken from a shared link), only from this account's
 * Drive, and only paths `viewDriveHrefPath` accepts.
 *
 * The web app loads signed media in its trusted parent. Desktop issues only opaque, document-scoped
 * links (custom protocol, or loopback for GStreamer) with no CORS grant, so the page can show it
 * but neither fetch it nor read its pixels back from a canvas.
 */
export function htmlViewDrive(grant: () => ViewDriveGrant | undefined) {
  let pressAt: number | null = null;
  const paths = new Map<string, string>();
  const tokens = new Map<string, string>();
  const epoch = readBackendAccountEpoch();
  const permitted = () => !closed && epoch === readBackendAccountEpoch() && grant()?.indexedOwner() === true;
  // A per-document cache, never shared between sign-ins or Views.
  const files = new Map<string, Promise<DriveFileUrl>>();
  let closed = false;
  async function lookup(path: string): Promise<DriveFileUrl | null> {
    if (!permitted()) return null;
    let pending = files.get(path);
    const cached = !!pending;
    try {
      if (!pending) {
        pending = backendClient.call("drive.fileUrl", { path });
        files.set(path, pending);
      }
      const file = await pending;
      if (file.expiresAt < Date.now() + 30_000) {
        if (files.get(path) === pending) files.delete(path);
        if (cached) return lookup(path);
      }
      return permitted() && file.path === path && /^https:\/\//iu.test(file.url) ? file : null;
    } catch {
      if (files.get(path) === pending) files.delete(path);
      return null;
    }
  }
  let loopback: ReturnType<typeof Bun.serve> | undefined;
  const drive = {
    dispose() {
      closed = true;
      paths.clear();
      void loopback?.stop(true);
    },
    /** The person pressed something in the page (a press the renderer saw, never the page's word). */
    pressed(): void {
      pressAt = performance.now();
    },
    /** A pressed link or `stella.openDrive`: one file per press, within {@link GESTURE_MS} of it. */
    open(target: unknown): void {
      const g = grant();
      if (!g || !g.allowedNow()) throw new Error("Drive files open only in your own Stella, in Views made for you");
      const path = viewDriveTargetPath(target);
      if (!path) throw new Error("openDrive takes a Drive file: stella://drive/<path>, or its path inside Drive (no \"..\", \".\" or empty parts)");
      if (pressAt === null || performance.now() - pressAt > GESTURE_MS) throw new Error("openDrive works only right after the user presses something in the view");
      pressAt = null;
      g.open(path);
    },
    /** For the browser's trusted DOM renderer, never posted into the sandbox. */
    async browserSource(src: unknown) {
      const path = viewDriveMediaPath(src);
      if (!path || !(await grant()?.allowed())) return null;
      const file = await lookup(path);
      // A player error may be an expired live link; a newly mounted slot
      // (in particular, Try again) should always get a fresh one.
      files.delete(path);
      return file?.url ?? null;
    },
    permitted,
    document: randomToken(),
    /** An opaque link that only this desktop document's media elements can load. */
    async pictureUrl(src: unknown, native: boolean): Promise<string | null> {
      const path = viewDriveMediaPath(src);
      if (!path || !(await grant()?.allowed()) || !(await lookup(path))) return null;
      let key = tokens.get(path);
      if (!key) {
        key = randomToken();
        tokens.set(path, key);
        paths.set(key, path);
      }
      // WebKitGTK needs HTTP for GStreamer. On macOS a custom scheme isn't
      // a reliable cross-origin boundary for canvas and Web Audio readback.
      if (!native && loopbackMedia && !mediaType(path)?.startsWith("image/")) {
        loopback ??= Bun.serve({
          hostname: "127.0.0.1", port: 0,
          async fetch(req) {
            const deny = () => new Response(null, { status: 404 });
            const dest = req.headers.get("sec-fetch-dest");
            if (req.method !== "GET" || req.headers.get("host") !== `127.0.0.1:${loopback?.port}` || req.headers.has("origin") ||
              (dest !== "audio" && dest !== "video") || req.headers.get("sec-fetch-mode") !== "no-cors") return deny();
            const path = paths.get(new URL(req.url).pathname.slice(1));
            if (!path) return deny();
            const type = mediaType(path);
            if (!type || type.startsWith("image/")) return deny();
            const range = req.headers.get("range");
            if (range && !/^bytes=(?:\d+-\d*|-\d+)$/iu.test(range)) return deny();
            try {
              const file = await lookup(path);
              if (!file) return deny();
              const res = await fetch(file.url, { headers: range ? { Range: range } : {}, signal: req.signal });
              if (!permitted() || (res.status !== 200 && res.status !== 206)) {
                await res.body?.cancel();
                files.delete(path);
                return deny();
              }
              // Stream rather than buffering a whole recording in the UI process.
              const headers = new Headers(mediaHeaders(type));
              for (const name of ["accept-ranges", "content-length", "content-range"]) {
                const value = res.headers.get(name);
                if (value) headers.set(name, value);
              }
              return new Response(res.body, { status: res.status, headers });
            } catch {
              return deny();
            }
          },
        });
        return `http://127.0.0.1:${loopback.port}/${key}`;
      }
      return pictureLink(key, native);
    },
    async serve(url: string, headers: Record<string, string>): Promise<PictureResponse> {
      const lower = Object.fromEntries(Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
      const dest = lower["sec-fetch-dest"];
      if (lower.origin !== undefined || (dest !== undefined && !["image", "audio", "video"].includes(dest))) return refused;
      const path = paths.get(new URL(url).pathname.slice(1));
      if (!path) return refused;
      const type = mediaType(path);
      if (!type) return refused;
      const image = type.startsWith("image/");
      // A document must not be able to replay a loopback key under the
      // custom scheme to regain same-origin access.
      if (!image && loopbackMedia) return refused;
      const file = await lookup(path);
      if (!file) return refused;
      const size = file.sizeBytes;
      if (!Number.isSafeInteger(size) || size <= 0 || (image && size > MAX_PICTURE_BYTES)) return refused;
      const responseHeaders = mediaHeaders(type);
      let range: string | undefined;
      if (!image) {
        responseHeaders["accept-ranges"] = "bytes";
        const requested = lower.range;
        if (requested || size > MAX_PICTURE_BYTES) {
          const match = /^bytes=(\d*)-(\d*)$/iu.exec(requested ?? "bytes=0-");
          const start = match?.[1] ? Number(match[1]) : Math.max(0, size - Number(match?.[2]));
          const end = Math.min(Number(match?.[2] && match[1] ? match[2] : size - 1), size - 1, start + (2 << 20) - 1);
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
            return { status: 416, headers: { "content-range": `bytes */${size}` }, body: "" };
          }
          range = `bytes=${start}-${end}`;
          responseHeaders["content-range"] = `bytes ${start}-${end}/${size}`;
        }
      }
      const res = await fetch(file.url, { headers: range ? { Range: range } : {} });
      if (res.status !== (range ? 206 : 200) || (range && res.headers.get("content-range") !== responseHeaders["content-range"]) || Number(res.headers.get("content-length")) > MAX_PICTURE_BYTES) {
        await res.body?.cancel();
        files.delete(path);
        return refused;
      }
      const body = new Uint8Array(await res.arrayBuffer());
      if (!permitted() || body.byteLength > MAX_PICTURE_BYTES) return refused;
      responseHeaders["content-length"] = String(body.byteLength);
      return { status: res.status, headers: responseHeaders, body };
    },
  };
  return drive;
}
