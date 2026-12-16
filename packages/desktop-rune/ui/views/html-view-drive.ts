import { GESTURE_MS } from "@stella/views/call-policy";
import { backendClient } from "@/platform/backend/backend-client";
import type { useOwnMediaGrant } from "./view-media-grant";
import { viewDriveMediaPath, viewDriveTargetPath } from "@stella/views/links";

/**
 * Drive files for one HTML view's page (`stella://drive/<path>`): pressed links open only where the frame was given
 * `openDrive` (the owner's own surfaces, and not for a View taken from a shared link), only from this account's Drive,
 * and only paths `viewDriveTargetPath` accepts.
 */
export function htmlViewDrive(openDrive: () => ((drivePath: string) => void) | undefined) {
  let pressAt: number | null = null;
  return {
    /** The person pressed something in the page (a press the renderer saw, never the page's word). */
    pressed(): void {
      pressAt = performance.now();
    },
    /** A pressed link or `stella.openDrive`: one file per press, within {@link GESTURE_MS} of it. */
    open(target: unknown): void {
      const open = openDrive();
      if (!open) throw new Error("Drive files open only in your own Stella");
      const path = viewDriveTargetPath(target);
      if (!path) throw new Error("openDrive takes a Drive file: stella://drive/<path>, or its path inside Drive (no \"..\", \".\" or empty parts)");
      if (pressAt === null || performance.now() - pressAt > GESTURE_MS) throw new Error("openDrive works only right after the user presses something in the view");
      pressAt = null;
      open(path);
    },
  };
}

const mediaTypes: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", avif: "image/avif",
  bmp: "image/bmp", ico: "image/x-icon", heic: "image/heic", heif: "image/heif", svg: "image/svg+xml",
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", ogv: "video/ogg",
  mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg",
  opus: "audio/ogg", flac: "audio/flac", aif: "audio/aiff", aiff: "audio/aiff",
};

/** The native WebView alone receives the signed URL. Its document gets a random
 * key valid only in this WebView, never the source bytes or a reusable Drive URL. */
export function htmlViewMedia(id: string, platform: "ios" | "android" | null, grant: ReturnType<typeof useOwnMediaGrant>) {
  let generation = 0;
  const register = (key: string, url: string, mime: string) => stella.engine.webview.driveMedia(id, key, url, mime);
  const reset = () => {
    generation++;
    if (platform) void register("", "", "").catch(() => undefined);
  };
  return {
    follow() {
      const stop = grant.onRevoke(reset);
      return () => { stop(); reset(); };
    },
    async resolve(src: unknown) {
      const current = generation;
      const path = viewDriveMediaPath(src);
      if (!platform || !path || !(await grant.wait()) || generation !== current) return null;
      const mime = mediaTypes[path.slice(path.lastIndexOf(".") + 1).toLowerCase()];
      if (!mime) return null;
      const file = await backendClient.call("drive.fileUrl", { path });
      if (generation !== current || !grant.allowed() || file.path !== path || !/^https:\/\//iu.test(file.url)) return null;
      const key = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");
      await register(key, file.url, mime);
      if (generation !== current || !grant.allowed()) return null;
      return platform === "ios" ? `stella-view-media://localhost/${key}` : `https://stella-view-media.invalid/${key}`;
    },
  };
}