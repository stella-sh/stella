import {
  TURN_BROKER_AUTH_SCHEME,
  TURN_BROKER_HEADERS,
  TURN_BROKER_TURN_STATE_CHECKPOINT_PATH,
  TURN_BROKER_RESPONSE_HEADERS,
  TURN_BROKER_TURN_TOKEN_HEADER,
  TURN_BROKER_VERSION,
  type TurnBrokerHandoff,
  type TurnBrokerInput,
  type TurnBrokerNativeStateCheckpoint,
  type TurnBrokerTurnStateCheckpointReceipt,
  type TurnBrokerTurnStateCheckpointRequest,
} from "@stella/contracts/turn-credential-broker";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import {
  runToolEffect,
  sleepWithAbortEffect,
  toolsRuntime,
} from "@stella/runtime/kernel/tools/effect-runtime.js";

const MAX_HANDOFF_BYTES = 16 * 1024;
const MAX_HANDOFF_FUTURE_MS = 30 * 60_000 + 10_000;
const MAX_CHECKPOINT_RECEIPT_BYTES = 16 * 1024;
const CAPABILITY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CHECKPOINT_REPLAY_TIMEOUT_MS = 30_000;
const SEQUENCE_RESYNC_TIMEOUT_MS = 30_000;

const HANDOFF_KEYS = [
  "attemptGeneration",
  "capability",
  "endpoint",
  "expiresAt",
  "initialSequence",
  "ownerGeneration",
  "ownerId",
  "sessionId",
  "turnId",
  "version",
] as const;

const boundedText = (value: unknown, max = 512): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  value.trim() === value &&
  !/[\u0000-\u001f\u007f]/u.test(value);

const exactKeys = (value: Record<string, unknown>): boolean => {
  const keys = Object.keys(value).sort();
  return (
    keys.length === HANDOFF_KEYS.length &&
    HANDOFF_KEYS.every((key, index) => keys[index] === key)
  );
};

const validEndpoint = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  try {
    const endpoint = new URL(value);
    const localHttp =
      endpoint.protocol === "http:" &&
      (endpoint.hostname === "127.0.0.1" || endpoint.hostname === "localhost");
    return (
      (endpoint.protocol === "https:" || localHttp) &&
      !endpoint.username &&
      !endpoint.password &&
      !endpoint.search &&
      !endpoint.hash &&
      /^\/sessions\/[A-Za-z0-9._~%-]{1,512}\/turn-broker$/.test(
        endpoint.pathname,
      ) &&
      !/%(?:2e|2f|5c)/iu.test(endpoint.pathname)
    );
  } catch {
    return false;
  }
};

export const parseTurnBrokerHandoff = (
  value: unknown,
  now = Date.now(),
): TurnBrokerHandoff => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Turn broker handoff is not an object.");
  }
  const candidate = value as Record<string, unknown>;
  if (
    !exactKeys(candidate) ||
    candidate.version !== TURN_BROKER_VERSION ||
    candidate.initialSequence !== 1 ||
    !boundedText(candidate.sessionId) ||
    !boundedText(candidate.ownerId) ||
    !boundedText(candidate.ownerGeneration) ||
    !boundedText(candidate.turnId) ||
    !Number.isSafeInteger(candidate.attemptGeneration) ||
    Number(candidate.attemptGeneration) <= 0 ||
    !validEndpoint(candidate.endpoint) ||
    typeof candidate.capability !== "string" ||
    !CAPABILITY_PATTERN.test(candidate.capability) ||
    !Number.isSafeInteger(candidate.expiresAt) ||
    Number(candidate.expiresAt) <= now ||
    Number(candidate.expiresAt) > now + MAX_HANDOFF_FUTURE_MS
  ) {
    throw new Error("Turn broker handoff is invalid or expired.");
  }
  return candidate as TurnBrokerHandoff;
};

export const takeTurnBrokerHandoff = async (
  input: TurnBrokerInput,
  now = Date.now(),
): Promise<TurnBrokerHandoff> => {
  const target = input?.credentialsPath?.trim();
  if (!target || !path.isAbsolute(target) || target.includes("\u0000")) {
    throw new Error("Turn broker credentials path is invalid.");
  }

  let bytes: Buffer | undefined;
  const handle = await open(
    target,
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
  );
  try {
    const metadata = await handle.stat();
    const currentUid =
      typeof process.getuid === "function" ? process.getuid() : undefined;
    if (
      !metadata.isFile() ||
      metadata.size <= 0 ||
      metadata.size > MAX_HANDOFF_BYTES ||
      metadata.nlink !== 1 ||
      (metadata.mode & 0o077) !== 0 ||
      (currentUid !== undefined && metadata.uid !== currentUid)
    ) {
      throw new Error(
        "Turn broker handoff file is not a private bounded regular file.",
      );
    }

    await unlink(target);
    bytes = await readBoundedFile(handle, MAX_HANDOFF_BYTES);
  } finally {
    await handle.close();
  }

  if (!bytes) throw new Error("Turn broker handoff file is unavailable.");
  try {
    return parseTurnBrokerHandoff(JSON.parse(bytes.toString("utf8")), now);
  } finally {
    bytes.fill(0);
  }
};

const readBoundedFile = async (
  handle: FileHandle,
  maxBytes: number,
): Promise<Buffer> => {
  const scratch = Buffer.alloc(maxBytes + 1);
  let total = 0;
  try {
    while (total < scratch.byteLength) {
      const { bytesRead } = await handle.read(
        scratch,
        total,
        scratch.byteLength - total,
        total,
      );
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total <= 0 || total > maxBytes) {
      throw new Error("Turn broker handoff file exceeded its bounded size.");
    }
    return Buffer.from(scratch.subarray(0, total));
  } finally {
    scratch.fill(0);
  }
};

const cleanBrokerRequestHeaders = (value?: RequestInit["headers"]): Headers => {
  const headers = new Headers(value);
  // Bun supplies transport-scoped headers on the incoming loopback request.
  // Reusing them for the public Builder fetch can preserve the localhost Host
  // (and a body framing chosen for the first hop), so the request may be
  // rejected before it reaches the broker Worker. Let fetch synthesize the
  // second hop's authority, framing, compression, and connection metadata.
  for (const name of [
    "accept-encoding",
    "connection",
    "content-length",
    "host",
    "keep-alive",
    "proxy-authenticate",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
  ]) {
    headers.delete(name);
  }
  headers.delete("authorization");
  headers.delete("proxy-authorization");
  headers.delete("x-api-key");
  headers.delete("x-goog-api-key");
  headers.delete("cookie");
  headers.delete(TURN_BROKER_TURN_TOKEN_HEADER);
  for (const name of [...headers.keys()]) {
    if (name.toLowerCase().startsWith("x-stella-broker-")) {
      headers.delete(name);
    }
  }
  return headers;
};

const targetPath = (value: string): string => {
  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\") ||
    value.includes("#") ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new Error("Turn broker target must be an origin-relative path.");
  }
  return value;
};

export type TurnBrokerFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

const validCheckpoint = (
  checkpoint: TurnBrokerNativeStateCheckpoint,
): boolean => {
  if (!checkpoint || typeof checkpoint !== "object") return false;
  const tree = (checkpoint as { tree?: unknown }).tree;
  if (!tree || typeof tree !== "object" || Array.isArray(tree)) return false;
  const candidateTree = tree as Record<string, unknown>;
  return (
    checkpoint.engine === "anthropic" &&
    boundedText(checkpoint.sessionId) &&
    boundedText(checkpoint.cursor, 1_024) &&
    candidateTree.algorithm === "sha256" &&
    typeof candidateTree.digest === "string" &&
    /^[0-9a-f]{64}$/.test(candidateTree.digest) &&
    Number.isSafeInteger(candidateTree.entries) &&
    Number(candidateTree.entries) > 0 &&
    Number.isSafeInteger(candidateTree.bytes) &&
    Number(candidateTree.bytes) >= 0 &&
    /^[0-9a-f]{64}$/.test(checkpoint.mac)
  );
};

const HISTORY_CURSOR_PATTERN = /^(?:v1:empty|v1:[0-9a-f]{64})$/;

const canonicalCheckpointRequest = (args: {
  historyCursor: string;
  nativeCheckpoint?: TurnBrokerNativeStateCheckpoint;
}): TurnBrokerTurnStateCheckpointRequest => {
  if (!HISTORY_CURSOR_PATTERN.test(args.historyCursor)) {
    throw new Error("Turn state history cursor is invalid.");
  }
  if (
    args.nativeCheckpoint &&
    (!validCheckpoint(args.nativeCheckpoint) ||
      args.nativeCheckpoint.cursor !== args.historyCursor)
  ) {
    throw new Error("Native state checkpoint is invalid.");
  }
  return {
    schemaVersion: 1,
    historyCursor: args.historyCursor,
    ...(args.nativeCheckpoint
      ? {
          nativeCheckpoint: {
            engine: "anthropic",
            sessionId: args.nativeCheckpoint.sessionId,
            cursor: args.nativeCheckpoint.cursor,
            tree: {
              algorithm: "sha256",
              digest: args.nativeCheckpoint.tree.digest,
              entries: args.nativeCheckpoint.tree.entries,
              bytes: args.nativeCheckpoint.tree.bytes,
            },
            mac: args.nativeCheckpoint.mac,
          },
        }
      : {}),
  };
};

const checkpointRequestId = (
  identity: Pick<
    TurnBrokerHandoff,
    "ownerGeneration" | "turnId" | "attemptGeneration"
  >,
  body: string,
): string => {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        identity.ownerGeneration,
        identity.turnId,
        identity.attemptGeneration,
        body,
      ]),
    )
    .digest("hex");
  const variant = ((Number.parseInt(digest[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
};

const parseCheckpointReceipt = (
  value: unknown,
  request: TurnBrokerTurnStateCheckpointRequest,
): TurnBrokerTurnStateCheckpointReceipt => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Native state checkpoint receipt is invalid.");
  }
  const candidate = value as Record<string, unknown>;
  const keys = Object.keys(candidate).sort();
  const nativeOnly = !Object.hasOwn(candidate, "manifestId");
  const expectedKeys = nativeOnly
    ? "historyCursor,operationId"
    : "historyCursor,manifestId,operationId";
  if (
    keys.join(",") !== expectedKeys ||
    typeof candidate.operationId !== "string" ||
    !/^[0-9a-f]{64}$/.test(candidate.operationId) ||
    candidate.historyCursor !== request.historyCursor ||
    (!nativeOnly &&
      (typeof candidate.manifestId !== "string" ||
        !/^[0-9a-f]{64}$/.test(candidate.manifestId)))
  ) {
    throw new Error("Native state checkpoint receipt is invalid.");
  }
  return candidate as TurnBrokerTurnStateCheckpointReceipt;
};

class TerminalBrokerResponseError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TerminalBrokerResponseError";
  }
}

const readBoundedCheckpointReceipt = async (
  response: Response,
  request: TurnBrokerTurnStateCheckpointRequest,
): Promise<TurnBrokerTurnStateCheckpointReceipt> => {
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new TerminalBrokerResponseError(
      `Native state checkpoint was not committed (${response.status}).`,
    );
  }
  const declared = response.headers.get("content-length");
  if (
    declared &&
    (!/^[0-9]+$/.test(declared) ||
      Number(declared) > MAX_CHECKPOINT_RECEIPT_BYTES)
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new TerminalBrokerResponseError(
      "Native state checkpoint receipt exceeded its bounded size.",
    );
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        total += next.value.byteLength;
        if (total > MAX_CHECKPOINT_RECEIPT_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new TerminalBrokerResponseError(
            "Native state checkpoint receipt exceeded its bounded size.",
          );
        }
        chunks.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(bytes));
    } catch (error) {
      throw new TerminalBrokerResponseError(
        "Native state checkpoint receipt is not valid JSON.",
        { cause: error },
      );
    }
    try {
      return parseCheckpointReceipt(value, request);
    } catch (error) {
      throw new TerminalBrokerResponseError(
        "Native state checkpoint receipt is invalid.",
        { cause: error },
      );
    }
  } finally {
    bytes.fill(0);
  }
};

const MAX_IN_FLIGHT_BROKER_REQUESTS = 16;

// What the broker answers when it no longer serves this turn. Any other refusal is about the one call it answers
// (a body it won't take, a target this turn may not use, an account that failed for a moment).
const TURN_OVER_STATUSES = new Set([401, 409, 410, 429]);

const isTelemetryTargetPath = (pathValue: string): boolean =>
  pathValue.includes("/events") ||
  pathValue.includes("/activity") ||
  pathValue.includes("/steps");

export class TurnCredentialBrokerClient {
  readonly identity: Omit<TurnBrokerHandoff, "capability">;
  #capability: string;
  #nextSequence: number;
  // Numbers whose call ended without the broker having surely taken them. They are used first: a gap that stays open
  // ends up blocking every call once the broker's window has moved past it.
  #openSequences: number[] = [];
  #fetch: TurnBrokerFetch;
  #inFlight = 0;
  #fenceActive = false;
  #fenceWaiters: Array<() => void> = [];
  #highWaiters: Array<() => void> = [];
  #telemetryWaiters: Array<() => void> = [];
  #closedReason: Error | undefined;
  #closedLatch = Deferred.makeUnsafe<void>();
  #requestSignal: AbortSignal;
  readonly #refused = Promise.withResolvers<void>();

  constructor(handoff: TurnBrokerHandoff, fetchImpl: TurnBrokerFetch = fetch) {
    this.identity = {
      version: handoff.version,
      endpoint: handoff.endpoint,
      expiresAt: handoff.expiresAt,
      initialSequence: handoff.initialSequence,
      sessionId: handoff.sessionId,
      ownerId: handoff.ownerId,
      ownerGeneration: handoff.ownerGeneration,
      turnId: handoff.turnId,
      attemptGeneration: handoff.attemptGeneration,
    };
    this.#capability = handoff.capability;
    this.#nextSequence = handoff.initialSequence;
    this.#fetch = fetchImpl;
    let requestSignal: AbortSignal | undefined;
    toolsRuntime.runFork(
      Effect.raceFirst(
        Effect.tryPromise({
          try: (effectSignal) => {
            requestSignal = effectSignal;
            return new Promise<void>(() => undefined);
          },
          catch: (error) => error,
        }),
        Deferred.await(this.#closedLatch),
      ),
    );
    if (!requestSignal) {
      throw new Error(
        "Turn credential broker did not acquire its abort signal.",
      );
    }
    this.#requestSignal = requestSignal;
  }

  get closed(): boolean {
    return this.#closedReason !== undefined;
  }

  /** Settles when the broker has said this turn is over: nothing the turn reports arrives from then on. */
  get refused(): Promise<void> {
    return this.#refused.promise;
  }

  #takeSequence(): number {
    const open = this.#openSequences.shift();
    if (open !== undefined) return open;
    const sequence = this.#nextSequence;
    this.#nextSequence += 1;
    return sequence;
  }

  #reopenSequence(sequence: number): void {
    if (this.#openSequences.includes(sequence)) return;
    this.#openSequences.push(sequence);
    this.#openSequences.sort((left, right) => left - right);
  }

  close(reason = new Error("Turn credential broker closed.")): void {
    if (!this.#closedReason) this.#closedReason = reason;
    Deferred.doneUnsafe(this.#closedLatch, Effect.void);
    this.#capability = "";
  }

  async #sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    await runToolEffect(
      Effect.raceFirst(
        sleepWithAbortEffect(milliseconds, signal, (activeSignal) =>
          activeSignal.reason instanceof Error
            ? activeSignal.reason
            : new Error("Turn broker request aborted."),
        ),
        Deferred.await(this.#closedLatch).pipe(
          Effect.flatMap(() =>
            Effect.fail(
              this.#closedReason ?? new Error("Turn credential broker closed."),
            ),
          ),
        ),
      ),
    );
  }

  async fetchTarget(
    target: string,
    init: RequestInit & { method: "POST" | "GET" | "DELETE" },
  ): Promise<Response> {
    return await this.#enqueueRequest<Response>(target, init, {
      requestId: crypto.randomUUID(),
      replaySafe: false,
    });
  }

  #pumpWaiters(): void {
    if (this.#fenceActive) return;
    if (this.#fenceWaiters.length > 0) {
      if (this.#inFlight === 0) {
        this.#fenceActive = true;
        const wake = this.#fenceWaiters.shift()!;
        wake();
      }
      return;
    }
    while (this.#inFlight < MAX_IN_FLIGHT_BROKER_REQUESTS) {
      const wake = this.#highWaiters.shift() ?? this.#telemetryWaiters.shift();
      if (!wake) break;
      this.#inFlight += 1;
      wake();
    }
  }

  async #acquireSlot(fenced: boolean, highPriority: boolean): Promise<void> {
    if (fenced) {
      if (!this.#fenceActive && this.#inFlight === 0 && this.#fenceWaiters.length === 0) {
        this.#fenceActive = true;
        return;
      }
      await new Promise<void>((resolve) => {
        this.#fenceWaiters.push(resolve);
      });
      return;
    }
    if (
      !this.#fenceActive &&
      this.#fenceWaiters.length === 0 &&
      this.#inFlight < MAX_IN_FLIGHT_BROKER_REQUESTS &&
      (highPriority || this.#highWaiters.length === 0)
    ) {
      this.#inFlight += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      if (highPriority) this.#highWaiters.push(resolve);
      else this.#telemetryWaiters.push(resolve);
    });
  }

  #releaseSlot(fenced: boolean): void {
    if (fenced) {
      this.#fenceActive = false;
    } else {
      this.#inFlight = Math.max(0, this.#inFlight - 1);
    }
    this.#pumpWaiters();
  }

  async #enqueueRequest<T>(
    target: string,
    init: RequestInit & { method: "POST" | "GET" | "DELETE" },
    options: {
      requestId: string;
      replaySafe: boolean;
      consumeResponse?: (response: Response) => Promise<T>;
    },
  ): Promise<T> {
    const pathValue = targetPath(target);
    const fenced = options.replaySafe;
    const highPriority = !isTelemetryTargetPath(pathValue);
    await this.#acquireSlot(fenced, highPriority);
    try {
      if (this.#closedReason) throw this.#closedReason;

      const method = init.method;
      let sequence = this.#takeSequence();
      let resyncUntil = 0;
      const onCallerAbort = () =>
        this.close(
          init.signal?.reason ?? new Error("Turn broker request aborted."),
        );
      if (init.signal?.aborted) onCallerAbort();
      else
        init.signal?.addEventListener("abort", onCallerAbort, { once: true });
      try {
        if (this.#closedReason) throw this.#closedReason;
        const headers = cleanBrokerRequestHeaders(init.headers);
        headers.set(
          "authorization",
          `${TURN_BROKER_AUTH_SCHEME} ${this.#capability}`,
        );
        headers.set(TURN_BROKER_HEADERS.ownerId, this.identity.ownerId);
        headers.set(
          TURN_BROKER_HEADERS.ownerGeneration,
          this.identity.ownerGeneration,
        );
        headers.set(TURN_BROKER_HEADERS.turnId, this.identity.turnId);
        headers.set(
          TURN_BROKER_HEADERS.attemptGeneration,
          String(this.identity.attemptGeneration),
        );
        headers.set(TURN_BROKER_HEADERS.sequence, String(sequence));
        headers.set(TURN_BROKER_HEADERS.requestId, options.requestId);
        headers.set(TURN_BROKER_HEADERS.targetMethod, method);
        headers.set(TURN_BROKER_HEADERS.targetPath, pathValue);

        const retryDeadline = Date.now() + CHECKPOINT_REPLAY_TIMEOUT_MS;
        let delayMs = 25;
        let lastError: unknown;
        while (true) {
          try {
            const response = await this.#fetch(this.identity.endpoint, {
              ...init,
              method,
              headers,
              signal: this.#requestSignal,
              redirect: "manual",
            });
            if (response.status >= 300 && response.status < 400) {
              await response.body?.cancel().catch(() => undefined);
              throw new TerminalBrokerResponseError(
                "Turn credential broker refused an HTTP redirect.",
              );
            }
            // A 5xx the broker didn't mark as its own refusal comes from the platform (the
            // broker's session reset mid-call): whether the call was taken is unknown. A
            // replay-safe call is resent unchanged; the broker answers the exact replay with its
            // receipt, or takes it now.
            if (
              options.replaySafe &&
              response.status >= 500 &&
              !response.headers.has(TURN_BROKER_RESPONSE_HEADERS.denial)
            ) {
              await response.body?.cancel().catch(() => undefined);
              throw new Error(
                `Turn credential broker answered ${response.status} without a decision.`,
              );
            }
            if (
              options.replaySafe &&
              response.headers.has(TURN_BROKER_RESPONSE_HEADERS.replayPending)
            ) {
              await response.body?.cancel().catch(() => undefined);
              if (Date.now() >= retryDeadline) {
                throw new TerminalBrokerResponseError(
                  "Turn credential broker replay remained pending.",
                );
              }
              try {
                await this.#sleep(delayMs, this.#requestSignal);
              } catch (error) {
                lastError = error;
                break;
              }
              delayMs = Math.min(delayMs * 2, 1_000);
              continue;
            }
            const expected = Number(
              response.headers.get(TURN_BROKER_RESPONSE_HEADERS.nextSequence) ?? "",
            );
            if (
              response.status === 409 &&
              response.headers.has(TURN_BROKER_RESPONSE_HEADERS.denial) &&
              Number.isSafeInteger(expected) &&
              expected >= 1 &&
              expected !== sequence &&
              Date.now() < (resyncUntil ||= Date.now() + SEQUENCE_RESYNC_TIMEOUT_MS)
            ) {
              await response.body?.cancel().catch(() => undefined);
              // The broker did not take this call, so it is sent again under another number. Of the calls that go for
              // the same one, the broker takes one and names the next to the others: each round ends at least one.
              if (expected < sequence) {
                // The broker still waits on a lower number: a call that ended before the broker took it (network
                // error, platform 5xx) left a gap its window can't move past. Fill it, and leave this call's own
                // number for the next call. If the gap's first owner was only slow, it is told to take another.
                this.#reopenSequence(sequence);
                this.#openSequences = this.#openSequences.filter((open) => open !== expected);
                sequence = expected;
              } else {
                this.#openSequences = this.#openSequences.filter((open) => open >= expected);
                this.#nextSequence = Math.max(this.#nextSequence, expected);
                sequence = this.#takeSequence();
              }
              headers.set(TURN_BROKER_HEADERS.sequence, String(sequence));
              continue;
            }
            const consumed = options.consumeResponse
              ? await options.consumeResponse(response)
              : (response as T);
            if (fenced) {
              this.#nextSequence = Math.max(this.#nextSequence, sequence + 1);
            }
            const denied = response.headers.has(TURN_BROKER_RESPONSE_HEADERS.denial);
            if (denied && TURN_OVER_STATUSES.has(response.status)) {
              this.close(new Error(`Turn credential broker denied request (${response.status}).`));
              this.#refused.resolve();
            } else if (denied || response.status >= 500) {
              this.#reopenSequence(sequence);
            }
            return consumed;
          } catch (error) {
            lastError = error;
            if (
              options.replaySafe &&
              !(error instanceof TerminalBrokerResponseError) &&
              !this.#requestSignal.aborted &&
              Date.now() < retryDeadline
            ) {
              try {
                await this.#sleep(delayMs, this.#requestSignal);
              } catch (sleepError) {
                lastError = sleepError;
                break;
              }
              delayMs = Math.min(delayMs * 2, 1_000);
              continue;
            }
            break;
          }
        }
        const ambiguous = new Error(
          "Turn credential broker response was ambiguous.",
          { cause: lastError },
        );
        if (this.#requestSignal.aborted || lastError instanceof TerminalBrokerResponseError) {
          this.close(ambiguous);
        } else {
          this.#reopenSequence(sequence);
        }
        throw ambiguous;
      } finally {
        init.signal?.removeEventListener("abort", onCallerAbort);
      }
    } finally {
      this.#releaseSlot(fenced);
    }
  }

  postJson(
    target: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    return this.fetchTarget(target, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  }

  async commitTurnStateCheckpoint(
    checkpoint: {
      historyCursor: string;
      nativeCheckpoint?: TurnBrokerNativeStateCheckpoint;
    },
    signal?: AbortSignal,
  ): Promise<TurnBrokerTurnStateCheckpointReceipt> {
    const request = canonicalCheckpointRequest(checkpoint);
    const body = JSON.stringify(request);
    return await this.#enqueueRequest<TurnBrokerTurnStateCheckpointReceipt>(
      TURN_BROKER_TURN_STATE_CHECKPOINT_PATH,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        ...(signal ? { signal } : {}),
      },
      {
        requestId: checkpointRequestId(this.identity, body),
        replaySafe: true,
        consumeResponse: (response) =>
          readBoundedCheckpointReceipt(response, request),
      },
    );
  }
}
