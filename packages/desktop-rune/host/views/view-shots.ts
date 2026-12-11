// Pictures of views for the `view` tool (and scripts/check.ts): an asker on this computer drops a
// request into this data dir's shot folder (@stella/views/files requestViewShot), the app's window
// draws the view in a hidden window and captures it (ui/views/ViewShots.tsx), and this crops the
// capture to the view's content, scales it to the size a model reads well and writes the answer.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { answerViewShot, viewDataPath, viewShotDir, viewSourceHash, viewStatusPath, type ViewShotAnswer, type ViewShotRequest, type ViewStatusFile } from "@stella/views/files";
import { VIEW_SHOT_HEIGHT, VIEW_SHOT_JPEG_QUALITY, VIEW_SHOT_PAD, VIEW_SHOT_SCALE, VIEW_SHOT_WIDTH, viewShotAlt, type ViewShotElement, type ViewShotProblem } from "@stella/views/shot";
import { shrinkImage } from "./view-files";
import { watchDir } from "./dir-watch";

/** A view the window should draw for a picture, and where it writes the window's frame. */
export type ViewShotJob = { id: string; filePath: string; source: string; png: string };

/** What the window that drew it hands back. */
export type DrawnViewShot =
  | {
      ok: true;
      /** The window's frame (PNG, physical pixels). */
      png: string;
      scale: number;
      /** Where the view's content ends in the window, in points (its top padding included); null when unknown. */
      contentBottom: number | null;
      dark: boolean;
      problem: ViewShotProblem | null;
      elements: ViewShotElement[];
    }
  | { ok: false; error: string };

/** How long a request waits for a window to take it (the app starting, a UI swap) before it says there is none. */
const NO_WINDOW_MS = 2_500;
/** A request older than this is an asker that gave up. */
const STALE_MS = 30_000;

/**
 * Which version of a view is at its path right now: the source file (its text, and the inode and time
 * a save or restore changes even when the text comes back the same), its data file, and the source the
 * host's session runs. A picture is of the version asked for only when this is the same before the
 * window draws it and after it captured it, with that version running.
 */
const versionAt = (filePath: string): { source: string; running: string; key: string } | null => {
  try {
    const file = statSync(filePath);
    const source = viewSourceHash(readFileSync(filePath, "utf8"));
    const data = statSync(viewDataPath(filePath), { throwIfNoEntry: false });
    const running = (JSON.parse(readFileSync(viewStatusPath(filePath), "utf8")) as ViewStatusFile).source;
    return { source, running, key: JSON.stringify([source, file.ino, file.mtimeMs, data ? [data.ino, data.mtimeMs] : null, running]) };
  } catch {
    return null;
  }
};

/** `onFolderGone`: the shot folder was removed (a temp cleaner); it is made again, and the host puts back what else it keeps beside it. */
export function createViewShots(dataDir: string, onFolderGone?: () => void) {
  const dir = viewShotDir(dataDir);
  const listeners: ((job: ViewShotJob) => void)[] = [];
  const waiting = new Map<string, { request: ViewShotRequest; timer: ReturnType<typeof setTimeout> }>();
  const seen = new Set<string>();
  const requests = new Map<string, ViewShotRequest>();
  /** Each request's view version when its window started drawing it (versionAt). */
  const versions = new Map<string, string>();

  const answer = (a: ViewShotAnswer) => {
    requests.delete(a.id);
    versions.delete(a.id);
    return answerViewShot(dataDir, a).catch((error: unknown) => console.error(`[views] couldn't answer a picture request:`, error));
  };

  const hand = (request: ViewShotRequest) => {
    const listener = listeners.at(-1);
    if (!listener) return false;
    // Only the version asked for is drawn: one saved or restored over it since gets no picture.
    const version = versionAt(request.filePath);
    if (!version || version.source !== request.source || version.running !== request.source) {
      void answer({ id: request.id, ok: false, error: "the view changed before it was drawn (a newer save or a restore)" });
      return true;
    }
    versions.set(request.id, version.key);
    requests.set(request.id, request);
    listener({ id: request.id, filePath: request.filePath, source: request.source, png: join(tmpdir(), `stella-view-shot-${process.pid}-${request.id}.png`) });
    return true;
  };

  const offer = (request: ViewShotRequest) => {
    if (hand(request)) return;
    const timer = setTimeout(() => {
      waiting.delete(request.id);
      void answer({ id: request.id, ok: false, error: "Stella's window isn't open here, so nothing drew it" });
    }, NO_WINDOW_MS);
    timer.unref?.();
    waiting.set(request.id, { request, timer });
  };

  const read = (name: string) => {
    if (!name.endsWith(".req.json") || seen.has(name)) return;
    const file = join(dir, name);
    let request: ViewShotRequest;
    try {
      request = JSON.parse(readFileSync(file, "utf8")) as ViewShotRequest;
    } catch {
      return; // Gone, or still being renamed into place.
    }
    seen.add(name);
    if (seen.size > 512) seen.delete(seen.values().next().value!);
    if (!request?.id || typeof request.filePath !== "string" || typeof request.out !== "string" || !isAbsolute(request.out) || !/\.jpe?g$/iu.test(request.out)) return;
    if (Date.now() - (request.at ?? 0) > STALE_MS) return;
    offer(request);
  };

  /** Requests waiting in the folder (from before this host started, or written while its folder was made again), and stale leftovers. */
  const scan = () => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const file = join(dir, name);
      try {
        if (Date.now() - statSync(file).mtimeMs > STALE_MS) rmSync(file, { force: true });
        else read(name);
      } catch {}
    }
  };
  let unwatch: (() => void) | null = null;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // The folder is in the temp folder, which a cleaner may empty: it is watched again once it's back.
    unwatch = watchDir(dir, (_event, name) => {
      if (name !== null) return read(name);
      // Gone: made again (its watch comes back with it), so askers keep finding this host.
      if (!existsSync(dir)) {
        try {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
        } catch {}
        onFolderGone?.();
      }
      scan();
    });
    scan();
  } catch (error) {
    console.error(`[views] can't watch ${dir} for picture requests:`, error);
  }

  return {
    /** The window that draws pictures; the newest one registered takes each request. Returns the release. */
    onRequest(listener: (job: ViewShotJob) => void): () => void {
      listeners.push(listener);
      for (const [id, { request, timer }] of waiting) {
        clearTimeout(timer);
        waiting.delete(id);
        hand(request);
      }
      return () => {
        const at = listeners.lastIndexOf(listener);
        if (at >= 0) listeners.splice(at, 1);
      };
    },
    /** The window's capture of a request: cropped to the content, scaled and written where the asker wants it. */
    async finish(id: string, drawn: DrawnViewShot): Promise<void> {
      const request = requests.get(id);
      if (!request) return;
      if (!drawn.ok) return void (await answer({ id, ok: false, error: drawn.error }));
      if (versionAt(request.filePath)?.key !== versions.get(id)) {
        if (existsSync(drawn.png)) rmSync(drawn.png, { force: true });
        return void (await answer({ id, ok: false, error: "the view changed while it was drawn (a newer save or a restore)" }));
      }
      try {
        const scale = drawn.scale || 1;
        // A short view gives a short picture, cut below the last thing drawn (measured in its pixels: a chart
        // or canvas has no element texts to go by); one with an error bar under it keeps the whole window.
        const fitWidth = Math.round(VIEW_SHOT_WIDTH * VIEW_SHOT_SCALE);
        const shrunk = await shrinkImage({
          path: drawn.png,
          longEdge: Math.round(VIEW_SHOT_HEIGHT * VIEW_SHOT_SCALE),
          fitWidth,
          quality: VIEW_SHOT_JPEG_QUALITY / 100,
          type: "image/jpeg",
          cropHeight: Math.round(VIEW_SHOT_HEIGHT * scale),
          ...(drawn.problem ? {} : { trim: { pad: Math.round(VIEW_SHOT_PAD * scale), minHeight: Math.round(120 * scale) } }),
          outPath: request.out,
        });
        if (!shrunk) return void (await answer({ id, ok: false, error: "its picture couldn't be read" }));
        const bottom = Math.round(shrunk.height / VIEW_SHOT_SCALE);
        const drawnBottom = shrunk.drawnBottom !== undefined ? shrunk.drawnBottom / scale : null;
        const lowest = Math.max(drawn.contentBottom ?? 0, drawnBottom ?? 0) || null;
        await answer({
          id,
          ok: true,
          out: request.out,
          mimeType: "image/jpeg",
          pixelWidth: shrunk.width,
          pixelHeight: shrunk.height,
          contentHeight: lowest === null ? null : Math.max(0, Math.round(lowest - VIEW_SHOT_PAD)),
          dark: drawn.dark,
          problem: drawn.problem,
          alt: viewShotAlt(drawn.elements, bottom),
        });
      } catch (error) {
        await answer({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
      } finally {
        if (existsSync(drawn.png)) rmSync(drawn.png, { force: true });
      }
    },
    dispose() {
      try { unwatch?.(); } catch {}
      unwatch = null;
      for (const { timer } of waiting.values()) clearTimeout(timer);
      waiting.clear();
      listeners.length = 0;
    },
  };
}

export type ViewShots = ReturnType<typeof createViewShots>;
