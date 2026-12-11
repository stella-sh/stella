import { join } from "node:path";
import type { UploadFailure, UploadJob, UploadReply } from "./file-upload-worker";

export type { UploadFailure };

export type FileUploadRequest = {
  /** The file to send, read from disk as it goes. */
  path: string;
  /** A signed URL that takes one PUT of the whole file. */
  url: string;
  headers: Record<string, string>;
  /** The size the URL was signed for; a file that changed size since fails as "changed". */
  bytes: number;
};

export type FileUpload = {
  done: Promise<{ bytes: number }>;
  cancel(): void;
};

/** Thrown by an upload or spool that didn't finish; `failure` says why. */
export class FileUploadError extends Error {
  constructor(
    readonly failure: UploadFailure,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "FileUploadError";
  }
}

type Waiter = { resolve(bytes: number): void; reject(error: FileUploadError): void; progress?: (sent: number) => void };

const IDLE_MS = 30_000;
let worker: Worker | null = null;
let idle: ReturnType<typeof setTimeout> | null = null;
let nextId = 1;
const waiting = new Map<number, Waiter>();

function stopWorker(reason: string) {
  const current = worker;
  worker = null;
  if (idle) clearTimeout(idle);
  idle = null;
  for (const waiter of waiting.values()) waiter.reject(new FileUploadError("network", reason));
  waiting.clear();
  try {
    current?.terminate();
  } catch {}
}

function settleIdle() {
  if (idle) clearTimeout(idle);
  idle = null;
  if (waiting.size > 0) return;
  idle = setTimeout(() => {
    if (waiting.size === 0) stopWorker("idle");
  }, IDLE_MS);
  idle.unref?.();
}

function uploadWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(join(import.meta.dir, "file-upload-worker.ts"));
  w.onmessage = (event: MessageEvent<UploadReply>) => {
    const message = event.data;
    const waiter = waiting.get(message.id);
    if (!waiter) return;
    if (message.kind === "progress") {
      waiter.progress?.(message.sent);
      return;
    }
    waiting.delete(message.id);
    if (message.kind === "done") waiter.resolve(message.bytes);
    else waiter.reject(new FileUploadError(message.failure, message.message, message.status));
    settleIdle();
  };
  w.onerror = () => stopWorker("The upload worker stopped unexpectedly.");
  worker = w;
  return w;
}

function run(job: UploadJob & { kind: "upload" | "spool" }, progress?: (sent: number) => void): Promise<number> {
  if (idle) clearTimeout(idle);
  idle = null;
  return new Promise<number>((resolve, reject) => {
    waiting.set(job.id, { resolve, reject, progress });
    uploadWorker().postMessage(job);
  });
}

/** Sends a file from disk to a signed URL on a worker thread, reporting bytes sent as it goes. */
export function uploadFile(request: FileUploadRequest, onProgress?: (sent: number) => void): FileUpload {
  const id = nextId++;
  let canceled = false;
  const done = run({ kind: "upload", id, path: request.path, url: request.url, headers: request.headers, bytes: request.bytes }, onProgress).then((bytes) => ({ bytes }));
  return {
    done,
    cancel() {
      if (canceled) return;
      canceled = true;
      if (waiting.has(id)) worker?.postMessage({ kind: "cancel", id } satisfies UploadJob);
    },
  };
}

/** Writes a data URL's bytes to `path` on the worker thread (clipboard pictures become files that can be sent and retried). */
export async function spoolFile(dataUrl: string, path: string): Promise<{ bytes: number }> {
  return { bytes: await run({ kind: "spool", id: nextId++, dataUrl, path }) };
}

export function disposeFileUploads(): void {
  stopWorker("Host services restarted.");
}