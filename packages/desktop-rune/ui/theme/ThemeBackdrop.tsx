import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GradientColor, GradientMode } from "@stella/theme";
import { getCachedGradientPath, rememberGradientPath, type GradientReply, type GradientRequest } from "./gradient-file";
import { useTokens } from "./ThemeProvider";

const RENDER_SCALE = 0.6;
const WORKER_ANSWER_MS = 4000;
const WORKER_IDLE_MS = 5000;
const BACKDROP_ABS = { left: 0, top: 0, right: 0, bottom: 0 } as const;
const BACKDROP_ENTER = { opacity: 0, dur: 0.25 } as const;

type PendingJob = {
  req: GradientRequest;
  resolve: (reply: GradientReply | null) => void;
};

let worker: Worker | null = null;
let nextId = 0;
let inFlight: (PendingJob & { timer: ReturnType<typeof setTimeout> }) | null = null;
let pending: PendingJob | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function dropWorker(): void {
  clearIdleTimer();
  const w = worker;
  worker = null;
  if (inFlight) {
    clearTimeout(inFlight.timer);
    const active = inFlight;
    inFlight = null;
    active.resolve(null);
  }
  if (pending) {
    const queued = pending;
    pending = null;
    queued.resolve(null);
  }
  w?.terminate();
}

function scheduleIdleTerminate(): void {
  clearIdleTimer();
  if (!worker || inFlight || pending) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (!inFlight && !pending) dropWorker();
  }, WORKER_IDLE_MS);
  idleTimer.unref?.();
}

function ensureWorker(): Worker | null {
  if (worker) return worker;
  try {
    const root = process.env.STELLA_RUNE_ROOT;
    const w = new Worker(root ? `${root}/ui/theme/gradient-worker.ts` : new URL("./gradient-worker.ts", import.meta.url).href);
    w.onmessage = (e: MessageEvent<GradientReply>) => {
      if (worker !== w) return;
      const reply = e.data;
      if (inFlight && inFlight.req.id === reply.id) {
        clearTimeout(inFlight.timer);
        const done = inFlight;
        inFlight = null;
        if (!reply.error && reply.path) {
          rememberGradientPath(done.req.input, done.req.width, done.req.height, done.req.scale, reply.path);
          done.resolve(reply);
        } else {
          done.resolve(null);
        }
      }
      dispatchNext();
    };
    w.onerror = () => {
      if (worker === w) dropWorker();
    };
    worker = w;
    return w;
  } catch {
    return null;
  }
}

function dispatchNext(): void {
  if (inFlight) return;
  if (!pending) {
    scheduleIdleTerminate();
    return;
  }
  clearIdleTimer();
  const job = pending;
  pending = null;
  const w = ensureWorker();
  if (!w) {
    job.resolve(null);
    return;
  }
  const timer = setTimeout(() => {
    if (inFlight?.req.id === job.req.id) {
      dropWorker();
    }
  }, WORKER_ANSWER_MS);
  timer.unref?.();
  inFlight = { ...job, timer };
  try {
    w.postMessage(job.req);
  } catch {
    dropWorker();
  }
}

/** Offloads a cold gradient render to an idle-terminating worker, coalescing superseded requests (latest-only). */
function renderInWorker(req: Omit<GradientRequest, "id">): Promise<GradientReply | null> {
  const full: GradientRequest = { ...req, id: ++nextId };
  return new Promise((resolve) => {
    if (pending) {
      const superseded = pending;
      pending = null;
      superseded.resolve(null);
    }
    pending = { req: full, resolve };
    dispatchNext();
  });
}

/**
 * The shell's shifting-gradient backdrop (desktop-ui's ShiftingGradient): the theme's blobs
 * rendered at 0.6× when the theme changes and stretched over the window, or the plain background
 * for flat themes. Warm switches resolve synchronously from an in-memory LRU + private disk cache;
 * cold misses render off the UI thread in an idle-terminating latest-only worker.
 */
export function ThemeBackdrop({ id = "theme-backdrop", mode = "soft", colorMode = "relative" }: { id?: string; mode?: GradientMode; colorMode?: GradientColor }) {
  const t = useTokens();
  const size = useRef<{ w: number; h: number } | null>(window.innerWidth > 0 && window.innerHeight > 0 ? { w: window.innerWidth, h: window.innerHeight } : null);
  const [measured, setMeasured] = useState(size.current !== null);
  const flat = t.flat;

  const input = useMemo(
    () => ({ colors: t.colors, isDark: t.dark, mode, colorMode, flat: t.flat, seedKey: t.themeId }),
    [t.colors, t.dark, mode, colorMode, t.flat, t.themeId],
  );

  // Synchronous hit when the gradient is already in the LRU or private disk cache (zero worker spawn, zero extra commit).
  const syncPath = !flat && size.current ? getCachedGradientPath(input, size.current.w, size.current.h, RENDER_SCALE) : null;
  const [asyncResult, setAsyncResult] = useState<{ input: typeof input; path: string } | null>(null);
  const lastImage = useRef<string | null>(null);
  const latest = useRef(0);

  const matchedAsync = asyncResult && asyncResult.input === input ? asyncResult.path : null;
  const image = flat ? null : (syncPath ?? matchedAsync ?? lastImage.current);
  if (syncPath) lastImage.current = syncPath;
  else if (matchedAsync) lastImage.current = matchedAsync;

  useEffect(() => {
    if (flat || !size.current || syncPath) return;
    let cancelled = false;
    const { w, h } = size.current;
    const ticket = ++latest.current;
    void renderInWorker({ input, width: w, height: h, scale: RENDER_SCALE }).then((r) => {
      if (cancelled || ticket !== latest.current || !r) return;
      lastImage.current = r.path;
      setAsyncResult({ input, path: r.path });
    });
    return () => {
      cancelled = true;
      latest.current += 1;
    };
  }, [input, flat, measured, syncPath]);

  const handleLayout = useCallback(
    (r: { w: number; h: number }) => {
      size.current = { w: r.w, h: r.h };
      if (!measured && r.w > 0 && r.h > 0) setMeasured(true);
    },
    [measured],
  );

  return (
    <box
      id={id}
      absolute={BACKDROP_ABS}
      fill={t.c.background}
      onLayout={handleLayout}
    >
      {!flat && image ? <image id={`${id}-image`} src={image} fit="stretch" w="full" h="full" enter={BACKDROP_ENTER} /> : null}
    </box>
  );
}
