import {
  DEVICE_REQUEST_ERROR_STATUS,
  DEVICE_REQUEST_NOT_SENT_HEADER,
  DEVICE_REQUEST_IDLE_TIMEOUT_MS,
  DEVICE_REQUEST_LIMITS,
  HELPER_FETCH_LIMITS,
  LINKED_FILE_CHUNK_BYTES,
  deviceRequestStartTimeoutMs,
  type DeviceRequestDeviceFrame,
  type DeviceRequestErrorCode,
  type DeviceRequestMethod,
  type DeviceRequestServerFrame,
} from "@stella/contracts/turn-plane/device-requests";
import { forkAbortTimer } from "@stella/runtime/kernel/tools/effect-runtime.js";

type Pending = {
  requestId: string;
  deviceId: string;
  method: DeviceRequestMethod;
  socket: WebSocket;
  bytes: number;
  cancelTimer: (() => void) | null;
  cleanupAbort: (() => void) | null;
  resolveStart: ((response: Response) => void) | null;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
};

export type DeviceRequestRelayHost = {
  liveSocket: (deviceId: string) => WebSocket | null;
  send: (socket: WebSocket, frame: DeviceRequestServerFrame) => void;
  log: (level: "info" | "error", event: string, fields: Record<string, unknown>) => void;
};

const noStore = { "cache-control": "no-store" } as const;

export const deviceRequestErrorResponse = (
  code: DeviceRequestErrorCode,
  message: string,
): Response =>
  Response.json(
    { error: { code, message } },
    { status: DEVICE_REQUEST_ERROR_STATUS[code], headers: noStore },
  );

const notSentResponse = (code: DeviceRequestErrorCode, message: string): Response =>
  Response.json(
    { error: { code, message } },
    { status: DEVICE_REQUEST_ERROR_STATUS[code], headers: { ...noStore, [DEVICE_REQUEST_NOT_SENT_HEADER]: "1" } },
  );

const decodeBase64 = (data: string): Uint8Array | null => {
  try {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
};

const OFFLINE_MESSAGE =
  "Your computer is offline. Open Stella on it and try again.";

export class DeviceRequestRelay {
  private readonly pending = new Map<string, Pending>();
  private readonly linkedWaiters = new Map<string, Set<() => void>>();

  constructor(private readonly host: DeviceRequestRelayHost) {}

  async open(input: {
    deviceId: string;
    mobileDeviceId: string;
    requestId: string;
    method: DeviceRequestMethod;
    paramsJson: string;
    signal?: AbortSignal;
  }): Promise<Response> {
    if (input.signal?.aborted) {
      return notSentResponse("failed", "Request was canceled.");
    }
    const socket = this.host.liveSocket(input.deviceId);
    if (!socket) return notSentResponse("device_offline", OFFLINE_MESSAGE);
    if (this.pending.has(input.requestId)) {
      return notSentResponse("bad_request", "That request id is already in use.");
    }
    const helperCall = input.method === "helper.fetch";
    let inFlight = 0;
    for (const entry of this.pending.values()) {
      if (entry.deviceId === input.deviceId && (entry.method === "helper.fetch") === helperCall) inFlight += 1;
    }
    if (inFlight >= (helperCall ? HELPER_FETCH_LIMITS.concurrentPerDevice : DEVICE_REQUEST_LIMITS.concurrentPerDevice)) {
      // A gallery can open the whole batch at once. Keep the existing cap on
      // in-flight bytes, but let one batch wait for slots instead of blanking it.
      if (input.method === "linkedFile.read" && (this.linkedWaiters.get(input.deviceId)?.size ?? 0) < 64) {
        const ready = await this.waitForSlot(input.deviceId, input.signal);
        if (ready) return this.open(input);
      }
      return notSentResponse(
        "device_busy",
        "Your computer is busy with other requests. Try again in a moment.",
      );
    }
    return await new Promise<Response>((resolve) => {
      const entry: Pending = {
        requestId: input.requestId,
        deviceId: input.deviceId,
        method: input.method,
        socket,
        bytes: 0,
        cancelTimer: null,
        cleanupAbort: null,
        resolveStart: resolve,
        controller: null,
      };
      if (input.signal) {
        const onAbort = () => {
          this.fail(entry, "failed", "Request was canceled.", "abort");
        };
        input.signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanupAbort = () => input.signal?.removeEventListener("abort", onAbort);
      }
      this.pending.set(input.requestId, entry);
      this.arm(entry, deviceRequestStartTimeoutMs(input.method));
      this.host.send(socket, {
        type: "request",
        requestId: input.requestId,
        method: input.method,
        paramsJson: input.paramsJson,
        mobileDeviceId: input.mobileDeviceId,
      });
    });
  }

  onFrame(socket: WebSocket, deviceId: string, frame: DeviceRequestDeviceFrame): void {
    const requestId = typeof frame.requestId === "string" ? frame.requestId : "";
    const entry = this.pending.get(requestId);
    if (!entry || entry.deviceId !== deviceId || entry.socket !== socket) return;
    const limit = entry.method === "linkedFile.read" ? LINKED_FILE_CHUNK_BYTES : DEVICE_REQUEST_LIMITS.responseBytes;
    switch (frame.type) {
      case "response.start": {
        if (!entry.resolveStart) return;
        const declared = typeof frame.sizeBytes === "number" ? frame.sizeBytes : 0;
        if (declared > limit) {
          this.fail(entry, "too_large", "That file is too large to open on your phone.");
          return;
        }
        const contentType =
          typeof frame.contentType === "string" && frame.contentType.trim()
            ? frame.contentType.trim().slice(0, 200)
            : "application/octet-stream";
        const stream = new ReadableStream<Uint8Array>({
          start: (controller) => {
            entry.controller = controller;
          },
          cancel: () => {
            this.finish(entry);
            this.host.send(entry.socket, { type: "request.cancel", requestId: entry.requestId });
          },
        });
        const resolve = entry.resolveStart;
        entry.resolveStart = null;
        this.arm(entry, DEVICE_REQUEST_IDLE_TIMEOUT_MS);
        resolve(
          new Response(stream, {
            status: 200,
            headers: {
              ...noStore,
              "content-type": contentType,
              ...(declared > 0 ? { "x-stella-size-bytes": String(declared) } : {}),
            },
          }),
        );
        return;
      }
      case "response.chunk": {
        if (entry.resolveStart || !entry.controller) return;
        const bytes = typeof frame.data === "string" ? decodeBase64(frame.data) : null;
        if (!bytes) {
          this.fail(entry, "failed", "Your computer sent a damaged response.");
          return;
        }
        entry.bytes += bytes.byteLength;
        if (entry.bytes > limit) {
          this.fail(entry, "too_large", "That file is too large to open on your phone.");
          return;
        }
        entry.controller.enqueue(bytes);
        this.arm(entry, DEVICE_REQUEST_IDLE_TIMEOUT_MS);
        return;
      }
      case "response.end": {
        if (entry.resolveStart) {
          entry.resolveStart(new Response(null, { status: 200, headers: noStore }));
          entry.resolveStart = null;
        } else {
          try {
            entry.controller?.close();
          } catch {
          }
        }
        this.finish(entry);
        return;
      }
      case "response.error": {
        const code =
          typeof frame.code === "string" && frame.code in DEVICE_REQUEST_ERROR_STATUS
            ? frame.code
            : "failed";
        const message =
          typeof frame.message === "string" && frame.message.trim()
            ? frame.message.trim().slice(0, 500)
            : "Your computer could not answer that request.";
        this.fail(entry, code, message, "device");
        return;
      }
    }
  }

  onDeviceGone(deviceId: string, socket?: WebSocket): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.deviceId !== deviceId) continue;
      if (socket && entry.socket !== socket) continue;
      this.fail(entry, "device_offline", OFFLINE_MESSAGE, "device");
    }
  }

  private arm(entry: Pending, ms: number): void {
    entry.cancelTimer?.();
    entry.cancelTimer = forkAbortTimer(ms, () => {
      entry.cancelTimer = null;
      this.fail(entry, "timeout", "Your computer took too long to answer.");
    });
  }

  private waitForSlot(deviceId: string, signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const queue = this.linkedWaiters.get(deviceId) ?? new Set<() => void>();
      this.linkedWaiters.set(deviceId, queue);
      const finish = (ready: boolean) => {
        cancelTimer();
        signal?.removeEventListener("abort", cancel);
        queue.delete(wake);
        if (!queue.size) this.linkedWaiters.delete(deviceId);
        resolve(ready);
      };
      const wake = () => finish(true);
      const cancel = () => finish(false);
      const cancelTimer = forkAbortTimer(DEVICE_REQUEST_IDLE_TIMEOUT_MS, cancel);
      signal?.addEventListener("abort", cancel, { once: true });
      queue.add(wake);
    });
  }

  private finish(entry: Pending): void {
    entry.cancelTimer?.();
    entry.cancelTimer = null;
    entry.cleanupAbort?.();
    entry.cleanupAbort = null;
    if (this.pending.delete(entry.requestId) && entry.method !== "helper.fetch") {
      this.linkedWaiters.get(entry.deviceId)?.values().next().value?.();
    }
  }

  private fail(
    entry: Pending,
    code: DeviceRequestErrorCode,
    message: string,
    source: "device" | "abort" | "relay" = "relay",
  ): void {
    if (!this.pending.has(entry.requestId)) return;
    this.finish(entry);
    // Seeking media aborts the previous range, often mid-slice.
    const canceled = source === "abort" && entry.method === "linkedFile.read";
    const event = canceled ? "linked_file_read_canceled" : "device_request_failed";
    this.host.log(code === "failed" && !canceled ? "error" : "info", event, {
      deviceId: entry.deviceId,
      method: entry.method,
      code,
      started: !entry.resolveStart,
      bytes: entry.bytes,
    });
    if (entry.resolveStart) {
      entry.resolveStart(deviceRequestErrorResponse(code, message));
      entry.resolveStart = null;
    } else {
      try {
        entry.controller?.error(new Error(message));
      } catch {
      }
    }
    if (source !== "device") {
      this.host.send(entry.socket, { type: "request.cancel", requestId: entry.requestId });
    }
  }
}
