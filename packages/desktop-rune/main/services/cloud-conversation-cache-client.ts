import { EventEmitter } from "node:events";
import { Worker } from "node:worker_threads";
import { hostRunsInEngine } from "@stella/node-shared/shared/engine-native";
import {
  MAX_CLOUD_CONVERSATION_CACHE_RECORDS,
  type CloudConversationCacheLifecycleAuthority,
} from "@stella/contracts/cloud-conversation-cache";
import { openCloudConversationCache, type CloudCacheReply, type CloudCacheRequest } from "./cloud-conversation-cache-handler.js";

type CacheChannel = Pick<Worker, "on" | "postMessage" | "ref" | "unref" | "terminate">;

/** The cache on the host's own thread: the engine's VM has no worker_threads, and its host thread is not the render thread. */
class InThreadCache extends EventEmitter {
  private answer: ((request: CloudCacheRequest) => CloudCacheReply) | null = null;
  private queue = Promise.resolve();

  constructor(private readonly databasePath: string) {
    super();
  }

  postMessage(request: CloudCacheRequest): void {
    this.queue = this.queue.then(() => {
      try {
        this.answer ??= openCloudConversationCache(this.databasePath);
        this.emit("message", this.answer(request));
      } catch (error) {
        this.emit("error", error);
      }
    });
  }

  ref(): void {}
  unref(): void {}
  async terminate(): Promise<number> {
    await this.queue;
    return 0;
  }
}
type Operation =
  | "retain"
  | "activate"
  | "read"
  | "read-serialized"
  | "peek"
  | "replace"
  | "purge"
  | "erase-agent-threads"
  | "close";

export class CloudConversationCacheClient {
  private readonly worker: CacheChannel;
  private nextId = 0;
  private lifecycleId = 0;
  private authority: CloudConversationCacheLifecycleAuthority | null = null;
  private failure: Error | null = null;
  private closing: Promise<void> | null = null;
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  constructor(
    databasePath: string,
    workerUrl = new URL(
      "./cloud-conversation-cache-worker.js",
      import.meta.url,
    ),
  ) {
    this.worker = hostRunsInEngine()
      ? (new InThreadCache(databasePath) as unknown as CacheChannel)
      : new Worker(workerUrl, { workerData: { databasePath } });
    this.worker.on("message", ({ id, result, error, authority }) => {
      const request = this.pending.get(id);
      if (!request) return;
      this.pending.delete(id);
      if (!error && id >= this.lifecycleId) this.authority = authority;
      if (error) request.reject(new Error(error));
      else request.resolve(result);
      if (this.pending.size === 0) this.worker.unref();
    });
    this.worker.on("error", (error) =>
      this.fail(
        error instanceof Error
          ? error
          : new Error("Cloud cache worker failed."),
      ),
    );
    this.worker.on("exit", () =>
      this.fail(new Error("Cloud cache worker exited.")),
    );
    this.worker.unref();
  }

  private fail(error: Error): void {
    this.failure = error;
    this.authority = null;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }

  get hasFailed(): boolean {
    return this.failure !== null;
  }

  getActiveAuthority(): CloudConversationCacheLifecycleAuthority | null {
    return this.authority;
  }

  request<T>(operation: Operation, payload: unknown): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closing)
      return Promise.reject(new Error("Cloud cache is closing."));
    if (
      operation !== "close" &&
      (!payload || typeof payload !== "object" || Array.isArray(payload))
    ) {
      return Promise.reject(
        new Error("Cloud cache payload must be an object."),
      );
    }
    if (operation === "replace") {
      const records = (payload as { records?: unknown }).records;
      if (
        !Array.isArray(records) ||
        records.length > MAX_CLOUD_CONVERSATION_CACHE_RECORDS
      ) {
        return Promise.reject(
          new Error("Cloud cache record count exceeds its limit."),
        );
      }
    }
    if (this.pending.size >= 64 && operation !== "close")
      return Promise.reject(new Error("Cloud cache queue is full."));
    const id = ++this.nextId;
    if (
      operation === "retain" ||
      operation === "activate" ||
      operation === "close"
    ) {
      this.lifecycleId = id;
      this.authority = null;
    }
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      this.worker.ref();
      try {
        this.worker.postMessage({ id, operation, payload });
      } catch (error) {
        this.pending.delete(id);
        if (this.pending.size === 0) this.worker.unref();
        reject(error);
      }
    });
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.authority = null;
      this.closing = this.request("close", null)
        .catch((error: unknown) => {
          if (!this.failure) throw error;
        })
        .then(() => undefined)
        .finally(async () => {
          await this.worker.terminate();
        });
    }
    return this.closing;
  }
}
