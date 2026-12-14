import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { answerViewShot, viewDataPath, viewShotDir, viewSourceHash, viewStatusPath, type ViewShotAnswer, type ViewShotRequest, type ViewStatusFile } from "@stella/views/files";
import { VIEW_SHOT_HEIGHT, VIEW_SHOT_JPEG_QUALITY, VIEW_SHOT_PAD, VIEW_SHOT_SCALE, VIEW_SHOT_WIDTH, viewShotAlt, type ViewShotElement, type ViewShotProblem } from "@stella/views/shot";
import { shrinkImage } from "./view-files";
import { watchDir } from "./dir-watch";

export type ViewShotJob = { kind?: "app" | "view"; id: string; filePath: string; source: string; png: string };

export type DrawnViewShot =
  | {
      ok: true;
      png: string;
      scale: number;
      contentBottom: number | null;
      dark: boolean;
      problem: ViewShotProblem | null;
      elements: ViewShotElement[];
    }
  | { ok: false; error: string };

const NO_WINDOW_MS = 2_500;
const STALE_MS = 30_000;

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

export function createViewShots(dataDir: string, onFolderGone?: () => void) {
  const dir = viewShotDir(dataDir);
  const listeners: ((job: ViewShotJob) => void)[] = [];
  const waiting = new Map<string, { request: ViewShotRequest; timer: ReturnType<typeof setTimeout> }>();
  const seen = new Set<string>();
  const requests = new Map<string, ViewShotRequest>();
  const versions = new Map<string, string>();

  const answer = (a: ViewShotAnswer) => {
    requests.delete(a.id);
    versions.delete(a.id);
    return answerViewShot(dataDir, a).catch((error: unknown) => console.error(`[views] couldn't answer a picture request:`, error));
  };

  const hand = (request: ViewShotRequest) => {
    const listener = listeners.at(-1);
    if (!listener) return false;
    const version = versionAt(request.filePath);
    if (!version || version.source !== request.source || version.running !== request.source) {
      void answer({ id: request.id, ok: false, error: "the view changed before it was drawn (a newer save or a restore)" });
      return true;
    }
    versions.set(request.id, version.key);
    requests.set(request.id, request);
    listener({ id: request.id, kind: request.kind, filePath: request.filePath, source: request.source, png: join(tmpdir(), `stella-view-shot-${process.pid}-${request.id}.png`) });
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
      return;
    }
    seen.add(name);
    if (seen.size > 512) seen.delete(seen.values().next().value!);
    if (!request?.id || typeof request.filePath !== "string" || typeof request.out !== "string" || !isAbsolute(request.out) || !/\.jpe?g$/iu.test(request.out)) return;
    if (Date.now() - (request.at ?? 0) > STALE_MS) return;
    offer(request);
  };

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
    unwatch = watchDir(dir, (_event, name) => {
      if (name !== null) return read(name);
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
