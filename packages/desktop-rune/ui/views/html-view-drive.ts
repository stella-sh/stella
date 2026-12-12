import { GESTURE_MS } from "@stella/views/call-policy";
import { HTML_VIEW_PICTURE_SCHEME } from "@stella/views/html-view";
import { viewDrivePicturePath, viewDriveTargetPath } from "@stella/views/links";
import { stellaHostKind } from "@/platform/capabilities";
import { viewDriveUrls } from "./view-drive";
import type { ViewDriveGrant } from "./view-drive-access";

/** Largest Drive picture a page is served. */
const MAX_PICTURE_BYTES = 32 << 20;

const PICTURE_TYPES: Record<string, string> = {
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

export type PictureResponse = { status: number; headers: Record<string, string>; body: string | Uint8Array };

const refused: PictureResponse = { status: 404, headers: {}, body: "" };

const randomToken = (): string => {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
};

/** The link the page's `<img>` loads for a picture token: WebView2 serves a custom scheme as `https://<scheme>.localhost` (engine webview.rs scheme_url). */
const pictureLink = (token: string, native: boolean): string =>
  !native && process.platform === "win32" ? `https://${HTML_VIEW_PICTURE_SCHEME}.localhost/${token}` : `${HTML_VIEW_PICTURE_SCHEME}://localhost/${token}`;

/**
 * Drive files for one HTML view's page (`stella://drive/<path>`), with TSX views' rules: they open and load only where the
 * frame was given a grant (the owner's own surfaces, and never a View taken from a shared link), only from this account's
 * Drive, and only paths `viewDriveHrefPath` accepts.
 *
 * A picture never reaches the page as a Drive link it could read back and send elsewhere: the page gets an opaque link on
 * {@link HTML_VIEW_PICTURE_SCHEME}, made for this frame alone. Only this frame's element answers it (the WebView and the
 * engine hand each element its own requests), with the picture's bytes and no CORS header, so the page can show it but
 * neither `fetch` it nor read its pixels back from a canvas, and the link is nothing anywhere else.
 */
export function htmlViewDrive(grant: () => ViewDriveGrant | undefined) {
  let pressAt: number | null = null;
  const paths = new Map<string, string>();
  const tokens = new Map<string, string>();
  return {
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
    /** The opaque link the page's `<img src="stella://drive/<picture>">` loads, or null where it gets none. */
    async pictureUrl(src: unknown, native: boolean): Promise<string | null> {
      const g = grant();
      // Only the desktop's WebView and engine serve a frame its own picture links; elsewhere (the web chat's iframe, the
      // phone) a page gets no Drive pictures rather than a Drive link it could read back.
      if (!g || stellaHostKind() !== "desktop") return null;
      const path = viewDrivePicturePath(src);
      if (!path || !(await g.allowed())) return null;
      let token = tokens.get(path);
      if (!token) {
        token = randomToken();
        tokens.set(path, token);
        paths.set(token, path);
      }
      return pictureLink(token, native);
    },
    /** This frame's page loading one of its picture links: the picture, or nothing for anything else. */
    async serve(url: string, headers: Record<string, string>): Promise<PictureResponse> {
      // An <img> load only: a script's fetch/XHR says where it comes from (Origin) or what it's for.
      const lower = Object.fromEntries(Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
      if (lower.origin !== undefined) return refused;
      if (lower["sec-fetch-dest"] !== undefined && lower["sec-fetch-dest"] !== "image") return refused;
      let token: string;
      try {
        token = new URL(url).pathname.replace(/^\/+/u, "");
      } catch {
        return refused;
      }
      const path = paths.get(token);
      const g = grant();
      if (!path || !g || !(await g.allowed())) return refused;
      const signed = await viewDriveUrls.resolve(path);
      if (!signed) return refused;
      try {
        const res = await fetch(signed, { redirect: "follow" });
        if (!res.ok) return refused;
        const length = Number(res.headers.get("content-length") ?? 0);
        if (length > MAX_PICTURE_BYTES) return refused;
        const body = new Uint8Array(await res.arrayBuffer());
        if (body.byteLength > MAX_PICTURE_BYTES) return refused;
        const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
        return { status: 200, headers: { "content-type": PICTURE_TYPES[ext] ?? "application/octet-stream", "cache-control": "no-store" }, body };
      } catch {
        return refused;
      }
    },
  };
}