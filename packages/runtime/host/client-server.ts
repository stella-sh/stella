import { randomUUID } from "node:crypto";
import { RPC_ERROR_CODES } from "@stella/contracts/protocol";
import {
  createRuntimeUnavailableError,
  RpcError,
  type JsonRpcPeer,
} from "@stella/contracts/protocol/rpc-peer";
import {
  RUNTIME_CLIENT_METHODS,
  type RuntimeClientAttachParams,
  type RuntimeSleepAnswer,
  type RuntimeSleepRequest,
  type RuntimeSleepTicket,
} from "@stella/contracts/protocol/runtime-client";
import { getFileLogger } from "@stella/node-shared/observability/file-logger.js";
import type { RuntimeServerIdentity } from "../worker/server-identity.js";
import {
  isRuntimeHostCall,
  readAttachmentId,
  RUNTIME_ATTACHMENT_STALE,
  RUNTIME_HOST_HANDLERS,
  RUNTIME_SERVER_MISMATCH,
  RUNTIME_STAGE,
  RUNTIME_UPDATE,
  type RuntimeUpdateRequest,
  type RuntimeUpdateResult,
  type FencedRuntimeAttachResult,
  type FencedRuntimeEventParams,
  type FencedRuntimeHostHandlerParams,
  type RuntimeAttachFence,
  type RuntimeHostHandler,
} from "./client-protocol.js";
import { OpenCalls } from "./open-calls.js";
import { forkDelayed, sleepMs, type WorkerTimerHandle } from "../worker/effect-runtime.js";
import { UPDATE_SETTLE_MS } from "../worker/update-boundary.js";

const UPDATE_SETTLE_STEP_MS = 100;

export type RuntimeClientServerHost = {
  start(): Promise<void>;
  stop(options?: { restarting?: boolean; sleeping?: boolean }): Promise<unknown>;
  noteRestarting?(): void;
  noteClientsChanged?(clients: { count: number; held: readonly string[] | null; holdsPresence?: boolean }): void;
  ensureWorkerStarted(): Promise<unknown>;
  checkRuntimeStaleness(): Promise<void>;
  onAny(listener: (eventName: string, payload: unknown) => void): () => void;
  sleepState?(updating?: boolean): { blockers: string[]; ticket: RuntimeSleepTicket };
  suspendScheduling?(): void;
};

export type RuntimeHostHandlers = Record<
  RuntimeHostHandler,
  (...args: unknown[]) => Promise<unknown>
>;

type ServerAttachParams = RuntimeClientAttachParams & { initialConfig?: import("@stella/contracts/protocol").RuntimeConfigureParams };

export type RuntimeClientServerOptions = {
  createHost: (
    params: ServerAttachParams,
    hostHandlers: RuntimeHostHandlers,
    activation?: Promise<void>,
  ) => RuntimeClientServerHost | Promise<RuntimeClientServerHost>;
  clientWaitMs?: number;
  update?: {
    /** "retire" also holds new tool calls and waits for the running ones (update-boundary.ts); `release` lets them go. */
    blockers: (step: "check" | "retire") => Promise<string[]>;
    release?: () => void;
    retire: () => RuntimeSleepTicket;
    verifyStartup: () => Promise<void>;
  };
  onShutdownRequested?: () => void;
  onQuitRequested?: () => Promise<void>;
  onRelaunching?: () => void;
  onActivity?: () => void;
  identity?: RuntimeServerIdentity;
};

const DEFAULT_CLIENT_WAIT_MS = 30_000;

const BEST_EFFORT_HANDLERS = new Set<RuntimeHostHandler>([
  "displayUpdate",
  "showNotification",
  "showWindow",
  "focusWindow",
]);

/**
 * Asked only of an app attached right now, never waited for: their callers have an answer to fall back on. The saved
 * values' fingerprints are the last ones read (session/runner.ts), and a quit reads them after the quitting app has
 * detached (SHUTDOWN): waiting for an app to come back held every quit on the 4 s work-interrupt timeout.
 */
const ATTACHED_ONLY_HANDLERS = new Set<RuntimeHostHandler>(["getSecureValueFingerprints"]);

const invalidParams = (message: string) =>
  new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, message);

const isStaleAttachmentError = (error: unknown): boolean =>
  error instanceof Error && error.message.includes(RUNTIME_ATTACHMENT_STALE);

const isPeerDisposedError = (error: unknown): boolean =>
  error instanceof RpcError &&
  error.code === RPC_ERROR_CODES.INTERNAL_ERROR &&
  error.message === "RPC peer disposed.";

const readAttachParams = (value: unknown): ServerAttachParams => {
  const params = value as Partial<ServerAttachParams> | null;
  const init = params?.initializeParams;
  if (
    !init ||
    typeof init.stellaAppDir !== "string" ||
    typeof init.stellaDataDirPath !== "string" ||
    typeof init.stellaWorkspacePath !== "string" ||
    typeof init.clientName !== "string"
  ) {
    throw invalidParams("runtime.attach needs initializeParams.");
  }
  const sleep = params.sleep;
  return {
    initializeParams: init,
    ...(params.initialConfig && typeof params.initialConfig === "object" ? { initialConfig: params.initialConfig } : {}),
    ...(params.disableLocalScheduler === true
      ? { disableLocalScheduler: true }
      : {}),
    ...(sleep && typeof sleep === "object" && sleep.capable === true
      ? {
          sleep: {
            capable: true as const,
            ...(Array.isArray(sleep.heldSockets)
              ? { heldSockets: sleep.heldSockets.filter((id): id is string => typeof id === "string") }
              : {}),
            ...(sleep.config && typeof sleep.config === "object" ? { config: sleep.config } : {}),
            ...(sleep.resume && typeof sleep.resume === "object" ? { resume: sleep.resume } : {}),
          },
        }
      : {}),
  };
};

const readAttachFence = (value: unknown): RuntimeAttachFence => {
  const params = value as Record<string, unknown> | null;
  const attachmentId = readAttachmentId(params?.attachmentId);
  return {
    ...(attachmentId ? { attachmentId } : {}),
    ...(typeof params?.expectedServerId === "string"
      ? { expectedServerId: params.expectedServerId }
      : {}),
    ...(typeof params?.expectedRootHash === "string"
      ? { expectedRootHash: params.expectedRootHash }
      : {}),
  };
};

const sameRoot = (
  a: RuntimeClientAttachParams,
  b: RuntimeClientAttachParams,
): boolean =>
  a.initializeParams.stellaAppDir === b.initializeParams.stellaAppDir &&
  a.initializeParams.stellaDataDirPath === b.initializeParams.stellaDataDirPath &&
  a.initializeParams.stellaWorkspacePath ===
    b.initializeParams.stellaWorkspacePath;

export class RuntimeClientServer {
  private readonly connections = new Set<JsonRpcPeer>();
  private readonly clients: JsonRpcPeer[] = [];
  private readonly attachments = new Map<JsonRpcPeer, string>();
  private readonly clientWaiters = new Set<() => void>();
  private host: RuntimeClientServerHost | null = null;
  private hostParams: RuntimeClientAttachParams | null = null;
  private hostReady: Promise<void> | null = null;
  private stalenessTimer: WorkerTimerHandle | null = null;
  private closed = false;
  private draining = false;
  private closeComingBack = false;
  private readonly sleepCapable = new WeakSet<JsonRpcPeer>();
  private readonly openCalls = new OpenCalls();
  private staged: { owner: JsonRpcPeer; activation: Promise<void>; release: () => void; ready: boolean } | null = null;

  constructor(private readonly options: RuntimeClientServerOptions) {}

  private noteActivity(): void {
    this.options.onActivity?.();
  }

  beginDrain(): void {
    if (this.draining) return;
    this.draining = true;
    getFileLogger()?.process("runtime.draining", { clients: this.clients.length, inFlight: this.openCalls.size });
  }

  private notAdmitted(what: string): RpcError {
    return createRuntimeUnavailableError(
      `The Stella runtime is shutting down; the ${what} was not admitted.`,
      { notAdmitted: true },
    );
  }

  /** Whether the app waits for something an update must not cut. */
  get callsHoldUpdate(): boolean {
    return this.openCalls.holdsUpdate;
  }

  sleepBlockers(updating = false): string[] {
    const blockers: string[] = [];
    if (this.closed || this.draining) blockers.push("closing");
    if (this.staged) blockers.push("staged");
    if (this.clients.length !== 1 || this.connections.size !== 1) blockers.push("clients");
    else if (!updating && !this.sleepCapable.has(this.clients[0]!)) blockers.push("client-not-sleep-capable");
    if (updating ? this.openCalls.holdsUpdate : this.openCalls.size > 0) blockers.push("calls");
    if (!this.host) blockers.push("host-not-ready");
    else if (!this.host.sleepState) blockers.push("host-not-sleep-capable");
    else blockers.push(...this.host.sleepState(updating).blockers);
    return blockers;
  }

  sleepTicket(): RuntimeSleepTicket {
    return this.host?.sleepState?.().ticket ?? { wakeAt: null };
  }

  async proposeSleep(ticket: RuntimeSleepTicket, timeoutMs: number): Promise<boolean> {
    const client = this.clients.length === 1 ? this.clients[0] : undefined;
    if (!client || client.isClosed() || !this.sleepCapable.has(client)) return false;
    const answer = await client.request<RuntimeSleepAnswer>(
      RUNTIME_CLIENT_METHODS.SLEEP,
      { ticket } satisfies RuntimeSleepRequest,
      { timeoutMs },
    );
    return answer?.accept === true;
  }

  cancelSleep(): void {
    for (const client of this.clients) {
      try {
        client.notify(RUNTIME_CLIENT_METHODS.SLEEP_CANCEL, {});
      } catch {
      }
    }
  }

  private async update(peer: JsonRpcPeer, value: unknown): Promise<RuntimeUpdateResult> {
    const request = value as Partial<RuntimeUpdateRequest> | null;
    const update = this.options.update;
    if (!update || !request?.attachmentId || this.attachments.get(peer) !== request.attachmentId || !this.clients.includes(peer)) {
      throw invalidParams("Update needs a live attachment.");
    }
    if (request.action === "activate") {
      if (this.staged?.owner !== peer || !this.staged.ready || this.draining) throw invalidParams("No staged runtime.");
      this.staged.release();
      this.staged = null;
      return { ok: true };
    }
    if (request.action !== "check" && request.action !== "retire") throw invalidParams("Unknown runtime update request.");
    // A call, a sync or an offer in flight ends within moments: one sample would refuse a busy computer every time.
    let settleBy = performance.now() + UPDATE_SETTLE_MS;
    let blockers: string[];
    for (;;) {
      let activity: string[];
      const asked = performance.now();
      try {
        activity = await update.blockers(request.action);
        // Waiting for the running tool calls takes nothing from the moment the rest gets.
        settleBy += performance.now() - asked;
      } catch (error) {
        if (request.action === "retire") update.release?.();
        throw error;
      }
      if (this.attachments.get(peer) !== request.attachmentId || !this.clients.includes(peer)) {
        if (request.action === "retire") update.release?.();
        throw invalidParams("Update attachment changed while waiting for a step.");
      }
      blockers = [...this.sleepBlockers(true), ...activity];
      if (!blockers.length || activity.length || performance.now() >= settleBy) break;
      await sleepMs(UPDATE_SETTLE_STEP_MS);
    }
    if (blockers.length) {
      // A check that waited for the running calls left the gate shut too.
      update.release?.();
      return { ok: false, blockers, ...(blockers.includes("calls") ? { openCalls: this.openCalls.describeHolding() } : {}) };
    }
    if (request.action === "check") return { ok: true };
    // No await between the last check and closing admission, including to a second client.
    this.beginDrain();
    this.host?.suspendScheduling?.();
    const handedBack = this.openCalls.handBackRepeatable();
    if (handedBack > 0) getFileLogger()?.process("runtime.update-calls-handed-back", { calls: handedBack });
    return { ok: true, ticket: update.retire() };
  }

  attach(peer: JsonRpcPeer): void {
    if (this.closed) {
      peer.dispose();
      return;
    }
    this.connections.add(peer);
    peer.registerRequestHandler(RUNTIME_CLIENT_METHODS.ATTACH, (params) =>
      this.handleAttach(peer, params),
    );
    peer.registerRequestHandler(RUNTIME_STAGE, (params) => this.handleAttach(peer, params, true));
    peer.registerRequestHandler(RUNTIME_UPDATE, (params) => this.update(peer, params));
    peer.registerRequestHandler(RUNTIME_CLIENT_METHODS.CALL, (params) =>
      this.handleCall(peer, params),
    );
    peer.registerRequestHandler(RUNTIME_CLIENT_METHODS.SHUTDOWN, async (params) => {
      if (!this.attachments.has(peer)) {
        throw invalidParams("Attach before stopping the runtime.");
      }
      this.detachClient(peer);
      const quit = (params as { mode?: unknown } | null)?.mode === "quit";
      if (!quit || (params as { comingBack?: unknown } | null)?.comingBack === true) {
        this.closeComingBack = true;
        this.noteRestarting();
      }
      if (quit && this.options.onQuitRequested) {
        await this.options.onQuitRequested();
        return { ok: true };
      }
      setImmediate(() => this.options.onShutdownRequested?.());
      return { ok: true };
    });
    peer.registerRequestHandler(RUNTIME_CLIENT_METHODS.RELAUNCHING, async () => {
      if (!this.attachments.has(peer)) {
        throw invalidParams("Attach before relaunching.");
      }
      this.detachClient(peer);
      this.options.onRelaunching?.();
      return { ok: true };
    });
    peer.on("closed", () => {
      if (this.staged?.owner === peer && !this.closed) this.options.onShutdownRequested?.();
      this.connections.delete(peer);
      this.detachClient(peer);
      this.attachments.delete(peer);
    });
  }

  private detachClient(peer: JsonRpcPeer): void {
    const index = this.clients.indexOf(peer);
    if (index >= 0) {
      this.clients.splice(index, 1);
      this.host?.noteClientsChanged?.({ count: this.clients.length, held: null });
    }
  }

  private wakeClientWaiters(): void {
    const waiters = [...this.clientWaiters];
    this.clientWaiters.clear();
    for (const wake of waiters) wake();
  }

  attachedClientCount(): number {
    return this.clients.length;
  }

  noteRestarting(): void {
    this.host?.noteRestarting?.();
  }

  async close(options: { restarting?: boolean; sleeping?: boolean } = {}): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stalenessTimer?.cancel();
    this.stalenessTimer = null;
    this.wakeClientWaiters();
    const host = this.host;
    this.host = null;
    this.hostReady = null;
    const restarting = options.restarting === true || this.closeComingBack;
    await host
      ?.stop(options.sleeping ? { sleeping: true } : restarting ? { restarting: true } : undefined)
      .catch(() => undefined);
    for (const peer of [...this.connections]) peer.dispose();
    this.wakeClientWaiters();
  }

  private async handleAttach(
    peer: JsonRpcPeer,
    value: unknown,
    stage = false,
  ): Promise<FencedRuntimeAttachResult> {
    if (this.draining || this.staged) throw this.notAdmitted("attach");
    const params = readAttachParams(value);
    const fence = readAttachFence(value);
    const identity = this.options.identity;
    if (identity) {
      const wrongServer =
        fence.expectedServerId !== undefined &&
        fence.expectedServerId !== identity.serverId;
      const wrongRoot =
        fence.expectedRootHash !== undefined &&
        fence.expectedRootHash !== identity.rootHash;
      if (wrongServer || wrongRoot) {
        getFileLogger()?.process("runtime.attach-refused", {
          reason: wrongServer ? "server" : "root",
          expectedServerId: fence.expectedServerId,
          expectedRootHash: fence.expectedRootHash,
          serverId: identity.serverId,
          rootHash: identity.rootHash,
        });
        throw invalidParams(
          `${RUNTIME_SERVER_MISMATCH}: this is runtime ${identity.serverId} (root ${identity.rootHash}); the client expected ${
            fence.expectedServerId ?? "any instance"
          } (root ${fence.expectedRootHash ?? "any"}).`,
        );
      }
    }
    if (this.hostParams && !sameRoot(this.hostParams, params)) {
      throw invalidParams(
        "This runtime serves a different Stella root; attach to that root's runtime.",
      );
    }
    if (stage) {
      if (!this.options.update || this.hostReady || this.connections.size !== 1) throw this.notAdmitted("stage");
      let release!: () => void;
      const activation = new Promise<void>((resolve) => { release = resolve; });
      this.staged = { owner: peer, activation, release, ready: false };
    }
    const attachmentId = fence.attachmentId ?? randomUUID();
    const previousAttachment = this.attachments.get(peer);
    if (previousAttachment && previousAttachment !== attachmentId) {
      getFileLogger()?.process("runtime.attachment-replaced", {
        previousAttachment,
        attachmentId,
      });
    }
    this.attachments.set(peer, attachmentId);
    if (!this.clients.includes(peer)) this.clients.push(peer);
    if (params.sleep?.capable) this.sleepCapable.add(peer);
    else this.sleepCapable.delete(peer);
    this.noteActivity();
    const heldSockets = params.sleep?.heldSockets ?? [];
    this.wakeClientWaiters();

    const hostCreated = !this.hostReady;
    if (!this.hostReady) this.startHost(params);
    try {
      await this.hostReady;
      if (stage) {
        await this.options.update!.verifyStartup();
        if (!this.staged || this.draining) throw this.notAdmitted("stage");
        this.staged.ready = true;
      }
    } catch (error) {
      throw new RpcError(
        RPC_ERROR_CODES.INTERNAL_ERROR,
        `The Stella runtime failed to start: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    this.host?.noteClientsChanged?.({
      count: this.clients.length,
      held: this.sleepCapable.has(peer) ? heldSockets : [],
      holdsPresence: this.sleepCapable.has(peer),
    });
    if (!hostCreated) {
      this.stalenessTimer?.cancel();
      this.stalenessTimer = forkDelayed(250, () => {
        this.stalenessTimer = null;
        if (!this.closed) {
          void this.host?.checkRuntimeStaleness().catch(() => undefined);
        }
      });
    }
    return {
      pid: process.pid,
      hostCreated,
      attachmentId,
      ...(identity ? { serverId: identity.serverId } : {}),
    };
  }

  private startHost(params: ServerAttachParams): void {
    this.hostParams = params;
    let created: RuntimeClientServerHost | null = null;
    let ready!: Promise<void>;
    ready = (async () => {
      const host = await this.options.createHost(params, this.hostHandlers(), this.staged?.activation);
      created = host;
      if (this.closed || this.hostReady !== ready) {
        await host.stop().catch(() => undefined);
        throw createRuntimeUnavailableError("The Stella runtime is closing.");
      }
      this.host = host;
      host.onAny((name, payload) => {
        this.noteActivity();
        for (const client of this.clients) {
          try {
            client.notify(RUNTIME_CLIENT_METHODS.EVENT, {
              name,
              payload,
              attachmentId: this.attachments.get(client),
            } satisfies FencedRuntimeEventParams);
          } catch {
          }
        }
      });
      await host.start();
      await host.ensureWorkerStarted();
    })();
    this.hostReady = ready;
    ready.catch(async () => {
      if (this.hostReady !== ready) return;
      this.host = null;
      this.hostParams = null;
      this.hostReady = null;
      await created?.stop().catch(() => undefined);
    });
  }

  private async handleCall(peer: JsonRpcPeer, value: unknown): Promise<unknown> {
    if (!this.clients.includes(peer)) {
      throw invalidParams("Attach before calling the runtime.");
    }
    const params = value as {
      method?: unknown;
      args?: unknown;
      attachmentId?: unknown;
    } | null;
    const callAttachment = readAttachmentId(params?.attachmentId);
    const liveAttachment = this.attachments.get(peer);
    if (callAttachment && callAttachment !== liveAttachment) {
      getFileLogger()?.process("runtime.stale-call-dropped", {
        method: String(params?.method),
        attachmentId: callAttachment,
        liveAttachment,
      });
      throw invalidParams(
        `${RUNTIME_ATTACHMENT_STALE}: attachment ${callAttachment} is not live on this connection.`,
      );
    }
    if (!isRuntimeHostCall(params?.method)) {
      throw new RpcError(
        RPC_ERROR_CODES.METHOD_NOT_FOUND,
        `Unknown runtime call: ${String(params?.method)}`,
      );
    }
    if (this.draining || this.staged) throw this.notAdmitted(`call ${params.method}`);
    const args = Array.isArray(params.args) ? params.args : [];
    const keepalive = params.method === "presenceSocketEvents";
    const name = params.method;
    let handBack!: (error: Error) => void;
    const handedBack = new Promise<never>((_resolve, reject) => { handBack = reject; });
    handedBack.catch(() => undefined);
    const answered = this.openCalls.begin(name, args, () => handBack(this.notAdmitted(`call ${name}`)));
    if (!keepalive) this.noteActivity();
    try {
      await this.hostReady;
      const host = this.host as unknown as Record<
        string,
        (...args: unknown[]) => unknown
      > | null;
      const method = host?.[params.method];
      if (!host || typeof method !== "function") {
        throw createRuntimeUnavailableError("The Stella runtime is not running.");
      }
      return await Promise.race([method.apply(host, args), handedBack]);
    } finally {
      answered();
      if (!keepalive) this.noteActivity();
    }
  }

  private hostHandlers(): RuntimeHostHandlers {
    const handlers = {} as RuntimeHostHandlers;
    for (const name of RUNTIME_HOST_HANDLERS) {
      handlers[name] = BEST_EFFORT_HANDLERS.has(name)
        ? async (...args: unknown[]) =>
            await this.requestClient(name, args).catch(() => undefined)
        : async (...args: unknown[]) => await this.requestClient(name, args);
    }
    return handlers;
  }

  private async requestClient(
    name: RuntimeHostHandler,
    args: unknown[],
  ): Promise<unknown> {
    const keepalive = name === "presenceSocket";
    const answered = this.openCalls.begin(name, args);
    if (!keepalive) this.noteActivity();
    try {
      return await this.requestClientNow(name, args);
    } finally {
      answered();
      if (!keepalive) this.noteActivity();
    }
  }

  private async requestClientNow(
    name: RuntimeHostHandler,
    args: unknown[],
  ): Promise<unknown> {
    const deadline =
      performance.now() + (this.options.clientWaitMs ?? DEFAULT_CLIENT_WAIT_MS);
    let excludedPeer: JsonRpcPeer | null = null;
    while (!this.closed) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      const client: JsonRpcPeer | null = ATTACHED_ONLY_HANDLERS.has(name)
        ? this.attachedClient(excludedPeer)
        : await this.waitForClient(remaining, excludedPeer);
      if (!client) break;
      excludedPeer = null;
      const attachmentId = this.attachments.get(client);
      try {
        return await client.request(RUNTIME_CLIENT_METHODS.HOST_HANDLER, {
          name,
          args,
          attachmentId,
        } satisfies FencedRuntimeHostHandlerParams);
      } catch (error) {
        const stale = isStaleAttachmentError(error);
        const disconnected =
          client.isClosed() ||
          !this.clients.includes(client) ||
          isPeerDisposedError(error);
        if (
          this.closed ||
          (!stale && !disconnected) ||
          performance.now() >= deadline
        ) {
          throw error;
        }
        if (stale) {
          this.detachClient(client);
          excludedPeer = client;
        }
      }
    }
    throw createRuntimeUnavailableError("The Stella app is not running.");
  }

  private attachedClient(excludePeer: JsonRpcPeer | null = null): JsonRpcPeer | null {
    for (let i = this.clients.length - 1; i >= 0; i -= 1) {
      const candidate = this.clients[i];
      if (candidate && candidate !== excludePeer && !candidate.isClosed()) {
        return candidate;
      }
    }
    return null;
  }

  private async waitForClient(
    timeoutMs = this.options.clientWaitMs ?? DEFAULT_CLIENT_WAIT_MS,
    excludePeer: JsonRpcPeer | null = null,
  ): Promise<JsonRpcPeer> {
    const deadline = performance.now() + timeoutMs;
    while (!this.closed) {
      const candidate = this.attachedClient(excludePeer);
      if (candidate) return candidate;
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await new Promise<void>((resolve) => {
        let timer: WorkerTimerHandle | null = null;
        const wake = () => {
          timer?.cancel();
          this.clientWaiters.delete(wake);
          resolve();
        };
        this.clientWaiters.add(wake);
        timer = forkDelayed(remaining, wake);
      });
    }
    throw createRuntimeUnavailableError("The Stella app is not running.");
  }
}
