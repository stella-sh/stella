export type ToViewWorker =
  | { t: "init"; module: WebAssembly.Module }
  | { t: "start"; program: string; input: string; sliceMs: number; heapBytes: number; preludeBytes: number; maxProgramBytes: number }
  | { t: "deliver"; messages: unknown[] }
  | { t: "pause" }
  | { t: "resume" }
  | { t: "stop" };

export type FromViewWorker =
  | { t: "ready" }
  | { t: "initFailed"; message: string }
  | { t: "started" }
  | { t: "startFailed"; message: string }
  | { t: "posts"; posts: unknown[] }
  | { t: "warning"; message: string }
  | { t: "paused"; paused: boolean }
  | { t: "exit"; kind: "finished" | "failed" | "stopped"; message?: string };
