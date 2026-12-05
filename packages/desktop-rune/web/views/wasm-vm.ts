import type { ViewExit, ViewRun, ViewVm } from "@stella/views/session";
import type { ViewInput, ViewMessage, ViewPost } from "@stella/views/protocol";
import wasmPath from "./vendor/psychoscript-web/psychoscript_web_bg.wasm";
import type { FromViewWorker, ToViewWorker } from "./worker-protocol";

declare const __STELLA_VIEW_WORKER__: string;

const SPARE_IDLE_MS = 60_000;

const SPARE_DEFER_MS = 1200;

let compiled: Promise<WebAssembly.Module> | null = null;

function wasmModule(): Promise<WebAssembly.Module> {
  if (compiled) return compiled;
  const url = new URL(wasmPath, import.meta.url);
  compiled = fetch(url)
    .then(async (response) => {
      if (!response.ok) throw new Error(`Couldn't load the views runtime (${response.status})`);
      const ct = response.headers.get("content-type") ?? "";
      if (typeof WebAssembly.compileStreaming === "function" && /\bapplication\/wasm\b/i.test(ct)) {
        try {
          return await WebAssembly.compileStreaming(response.clone());
        } catch {
          // Fall back to compiling the already-fetched response without a second network request.
        }
      }
      return await WebAssembly.compile(await response.arrayBuffer());
    })
    .catch((error: unknown) => {
      compiled = null;
      throw error;
    });
  return compiled;
}

type Spawned = { worker: Worker; ready: Promise<void> };

function spawn(): Spawned {
  const worker = new Worker(new URL(`./${__STELLA_VIEW_WORKER__}`, import.meta.url), { type: "module", name: "stella-view" });
  const ready = wasmModule().then(
    (module) =>
      new Promise<void>((resolve, reject) => {
        worker.onmessage = (event: MessageEvent<FromViewWorker>) => {
          if (event.data.t === "ready") resolve();
          else if (event.data.t === "initFailed") reject(new Error(event.data.message));
        };
        worker.onerror = (event) => reject(new Error(event.message || "The views worker didn't start"));
        worker.postMessage({ t: "init", module } satisfies ToViewWorker);
      }),
  );
  ready.catch(() => worker.terminate());
  return { worker, ready };
}

let spare: Spawned | null = null;
let spareTimer: ReturnType<typeof setTimeout> | null = null;
let spareDeferTimer: ReturnType<typeof setTimeout> | null = null;

function keepSpare() {
  if (spareDeferTimer) {
    clearTimeout(spareDeferTimer);
    spareDeferTimer = null;
  }
  if (spareTimer) clearTimeout(spareTimer);
  spareTimer = null;
  if (!spare) {
    const next = spawn();
    spare = next;
    next.ready.catch(() => {
      if (spare === next) spare = null;
    });
  }
  spareTimer = setTimeout(() => {
    spareTimer = null;
    spare?.worker.terminate();
    spare = null;
  }, SPARE_IDLE_MS);
}

function scheduleSpare() {
  if (spare || spareDeferTimer) return;
  spareDeferTimer = setTimeout(() => {
    spareDeferTimer = null;
    keepSpare();
  }, SPARE_DEFER_MS);
}

async function takeWorker(): Promise<Worker> {
  if (spareDeferTimer) {
    clearTimeout(spareDeferTimer);
    spareDeferTimer = null;
  }
  const taken = spare ?? spawn();
  spare = null;
  if (spareTimer) {
    clearTimeout(spareTimer);
    spareTimer = null;
  }
  await taken.ready;
  return taken.worker;
}

export function preloadViews() {
  if (!spare) keepSpare();
}

type Events = Parameters<ViewVm["start"]>[2];

export function createWasmVm(options: { keepSpare?: boolean } = {}): ViewVm & { pause(run: ViewRun): Promise<boolean>; resume(run: ViewRun): Promise<boolean> } {
  const warmSpareAfterStart = options.keepSpare ?? true;
  const workers = new WeakMap<ViewRun, Worker>();
  const toggle = (run: ViewRun, t: "pause" | "resume") => {
    const worker = workers.get(run);
    if (!worker) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const onMessage = (event: MessageEvent<FromViewWorker>) => {
        if (event.data.t !== "paused") return;
        worker.removeEventListener("message", onMessage);
        resolve(event.data.paused);
      };
      worker.addEventListener("message", onMessage);
      worker.postMessage({ t } satisfies ToViewWorker);
    });
  };
  return {
    async start(program: string, input: ViewInput, events: Events, limits: Parameters<ViewVm["start"]>[3]): Promise<ViewRun> {
      const worker = await takeWorker();
      let done = false;
      const finish = (exit: ViewExit) => {
        if (done) return;
        done = true;
        worker.terminate();
        events.exit(exit);
      };
      const run: ViewRun = {
        deliver: (messages: ViewMessage[]) => {
          if (!done) worker.postMessage({ t: "deliver", messages } satisfies ToViewWorker);
        },
        stop: () => {
          if (done) return;
          done = true;
          worker.terminate();
        },
      };
      workers.set(run, worker);
      return new Promise<ViewRun>((resolve, reject) => {
        let started = false;
        worker.onmessage = (event: MessageEvent<FromViewWorker>) => {
          const message = event.data;
          switch (message.t) {
            case "started":
              started = true;
              if (warmSpareAfterStart) scheduleSpare();
              resolve(run);
              return;
            case "startFailed":
              done = true;
              worker.terminate();
              reject(new Error(message.message));
              return;
            case "posts":
              if (!done) events.posts(message.posts as ViewPost[]);
              return;
            case "warning":
              events.warning?.(message.message);
              return;
            case "exit":
              finish({ kind: message.kind, ...(message.message ? { message: message.message } : {}) });
              return;
          }
        };
        worker.onerror = (event) => {
          const message = `The view's worker stopped: ${event.message || "unknown error"}`;
          if (!started) {
            done = true;
            worker.terminate();
            reject(new Error(message));
          } else finish({ kind: "failed", message });
        };
        worker.postMessage({
          t: "start",
          program,
          input: JSON.stringify(input),
          sliceMs: limits.sliceMs,
          heapBytes: limits.heapBytes,
          preludeBytes: limits.preludeBytes,
          maxProgramBytes: limits.maxProgramBytes,
        } satisfies ToViewWorker);
      });
    },
    pause: (run) => toggle(run, "pause"),
    resume: (run) => toggle(run, "resume"),
  };
}

type EngineViewsEvent =
  | { t: "views"; id: string; gen: number; kind: "posts" | "warning" | "exit"; posts?: unknown[]; message?: string; exit?: ViewExit["kind"] }
  | { t: "views"; id: ""; kind: "frame"; at: number };

export function createEngineViews(emit: (event: EngineViewsEvent) => void) {
  const vm = createWasmVm();
  const runs = new Map<string, { run: ViewRun; gen: number }>();
  let generation = 0;
  return {
    async start(o: { id: string; program: string; input: unknown; sliceMs?: number; heapBytes?: number; preludeBytes?: number; maxProgramBytes?: number }): Promise<{ gen: number }> {
      const gen = ++generation;
      const run = await vm.start(
        o.program,
        o.input as ViewInput,
        {
          posts: (posts) => emit({ t: "views", id: o.id, gen, kind: "posts", posts }),
          warning: (message) => emit({ t: "views", id: o.id, gen, kind: "warning", message }),
          exit: (exit) => {
            if (runs.get(o.id)?.gen === gen) runs.delete(o.id);
            emit({ t: "views", id: o.id, gen, kind: "exit", exit: exit.kind, ...(exit.message ? { message: exit.message } : {}) });
          },
        },
        { sliceMs: o.sliceMs ?? 100, heapBytes: o.heapBytes ?? 64 * 1024 * 1024, preludeBytes: o.preludeBytes ?? 0, maxProgramBytes: o.maxProgramBytes ?? 0 },
      );
      runs.get(o.id)?.run.stop();
      runs.set(o.id, { run, gen });
      return { gen };
    },
    deliver(id: string, messages: unknown[]) {
      runs.get(id)?.run.deliver(messages as ViewMessage[]);
    },
    stop(id: string) {
      const entry = runs.get(id);
      runs.delete(id);
      entry?.run.stop();
    },
    pause: async (id: string) => {
      const entry = runs.get(id);
      return entry ? vm.pause(entry.run) : false;
    },
    resume: async (id: string) => {
      const entry = runs.get(id);
      return entry ? vm.resume(entry.run) : false;
    },
    frame() {
      requestAnimationFrame((time) => emit({ t: "views", id: "", kind: "frame", at: performance.timeOrigin + time }));
    },
  };
}
