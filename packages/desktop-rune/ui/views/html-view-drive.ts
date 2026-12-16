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
export function htmlViewMedia(id: string, platform: "ios" | "android" | null, grant: Pick<ReturnType<typeof useOwnMediaGrant>, "allowed" | "wait" | "onRevoke">) {
  type Entry = { key: string; mime: string; expires: number; pending?: Promise<string | null> };
  // The iPhone app serves them itself (ViewMedia.swift), so WebKit keeps the page from reading them back.
  const origin = platform === "ios"
    ? (globalThis as { __native?: { viewMediaOrigin?(): string | null } }).__native?.viewMediaOrigin?.() ?? null
    : "https://stella-view-media.invalid";
  const files = new Map<string, Entry>();
  const queued = new Map<string, (url: string | null) => void>();
  const register = (key: string, url: string, mime: string) => stella.engine.webview.driveMedia(id, key, url, mime);
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let visible = false;
  const reset = () => {
    generation++;
    clearTimeout(flushTimer);
    clearTimeout(refreshTimer);
    for (const finish of queued.values()) finish(null);
    queued.clear();
    if (platform && files.size) void register("", "", "").catch(() => undefined);
    files.clear();
  };
  // A gallery is one owner request per 64 sources, not a separate round-trip per thumbnail.
  async function flush() {
    const batch = new Map(queued);
    queued.clear();
    if (!grant.allowed()) { for (const finish of batch.values()) finish(null); return; }
    try {
      const result = await backendClient.call("drive.fileUrls", { paths: [...batch.keys()] });
      for (const [path, finish] of batch) {
        const file = result.files[path];
        const entry = files.get(path);
        if (!entry || !grant.allowed() || file?.path !== path || !/^https:\/\//iu.test(file.url)) { finish(null); continue; }
        entry.expires = file.expiresAt;
        finish(file.url);
      }
    } catch { for (const finish of batch.values()) finish(null); }
  }
  function load(path: string, entry: Entry) {
    if (entry.pending) return entry.pending;
    entry.pending = new Promise<string | null>((finish) => {
      queued.set(path, finish);
      if (queued.size === 1) flushTimer = setTimeout(() => void flush(), 16);
      if (queued.size === 64) { clearTimeout(flushTimer); void flush(); }
    }).then(async (url) => {
      if (!url || files.get(path) !== entry || !grant.allowed()) return null;
      await register(entry.key, url, entry.mime);
      if (files.get(path) !== entry || !grant.allowed()) return null;
      return `${origin}/${entry.key}`;
    }).finally(() => { entry.pending = undefined; schedule(); });
    return entry.pending;
  }
  // Keep range requests (including a late seek) working beyond the signed link's lifetime.
  // A hidden tab does no work; returning to it refreshes expired sources immediately.
  function schedule() {
    clearTimeout(refreshTimer);
    if (!visible || !grant.allowed()) return;
    let next = Infinity;
    for (const entry of files.values()) if (entry.expires && !entry.pending) next = Math.min(next, entry.expires);
    if (Number.isFinite(next)) refreshTimer = setTimeout(refresh, Math.max(30_000, next - Date.now() - 90_000));
  }
  function refresh() {
    if (!visible || !grant.allowed()) return;
    for (const [path, entry] of files) {
      if (entry.expires && entry.expires <= Date.now() + 90_000) void load(path, entry).catch(() => undefined);
    }
    schedule();
  }
  return {
    follow() {
      const stop = grant.onRevoke(reset);
      return () => { stop(); reset(); };
    },
    setVisible(active: boolean) {
      visible = active;
      if (active) refresh(); else clearTimeout(refreshTimer);
    },
    reset,
    async resolve(src: unknown) {
      const current = generation;
      const path = viewDriveMediaPath(src);
      if (!platform || !origin || !path || !(await grant.wait()) || current !== generation) return null;
      const mime = mediaTypes[path.slice(path.lastIndexOf(".") + 1).toLowerCase()];
      if (!mime) return null;
      let entry = files.get(path);
      if (!entry) {
        const key = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");
        entry = { key, mime, expires: 0 };
        files.set(path, entry);
      }
      return load(path, entry);
    },
  };
}