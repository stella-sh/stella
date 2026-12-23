import { noteSignedInClient } from "../owner-store/domains/linked-file-copies.js";
import type { OwnerSnapshot } from "@stella/contracts/turn-plane/owner-snapshot";
import { readOwnerState } from "../owner-store/domains/account.js";
import {
  deviceRequestErrorResponse,
  DeviceRequestRelay,
} from "../device-request-relay.js";
import {
  DEVICE_REQUEST_CLOUD_ASKER,
  DEVICE_REQUEST_LIMITS,
  DEVICE_REQUEST_NOT_SENT_HEADER,
  deviceRequestParamsMaxBytes,
  type DeviceRequestDeviceFrame,
  type DeviceRequestErrorCode,
  type DeviceRequestMethod,
  isDeviceRequestMethod,
} from "@stella/contracts/turn-plane/device-requests";
import {
  DEVICE_PRESENCE_CLOSE,
  DEVICE_PRESENCE_PROTOCOL_VERSION,
  DEVICE_PRESENCE_RESTART_GRACE_MS,
  DEVICE_PRESENCE_STALE_AFTER_MS,
  type AgentStopDeviceReceipt,
  type DevicePresenceDeviceFrame,
  type DevicePresenceServerFrame,
  type DeviceRemoteExecution,
  SELECTED_DEVICE_NEEDS_CONSENT,
} from "@stella/contracts/turn-plane/placement";
import {
  type DevicePresenceState,
  MAX_DEVICE_ID_CHARS,
} from "../dispatch-policy.js";
import { noteRegisteredDeviceKey, readDeviceRegistration } from "../owner-store/domains/devices.js";
import {
  HEADER_PRESENCE_DEVICE_ID,
  HEADER_DEVICE_REQUEST_MOBILE_ID,
  HEADER_DEVICE_REQUEST_ID,
  HEADER_DEVICE_REQUEST_METHOD,
  AGENT_MESSAGE_OUTCOMES,
  AGENT_STOP_OUTCOMES,
  PRESENCE_ATTACHMENT_PERSIST_MS,
} from "./constants.js";
import {
  type PresenceAttachment,
  presenceTag,
  devicePresenceProofMessage,
  verifyRegisteredDeviceProof,
  parseAvailability,
  type PresenceRow,
  presenceGraceEndsAt,
  presenceState,
} from "./presence.js";
import { forkDelayed } from "@stella/node-shared/shared/effect-timers.js";
import { log, trustedOwnerCaller } from "./support.js";
import { OwnerGateBase } from "./gate-base.js";

const WEBSOCKET_OPEN = 1;


const GRACE_SWEEP_LOOKBACK_MS = 5 * 60_000;
export abstract class OwnerGateDeviceSockets extends OwnerGateBase {
  private presenceCache: Map<string, DevicePresenceState> | null = null;
  protected readonly lastSeenMemory = new WeakMap<WebSocket, number>();

  protected invalidatePresenceCache(): void {
    this.presenceCache = null;
  }

  protected loadPresenceCache(): Map<string, DevicePresenceState> {
    if (this.presenceCache !== null) return this.presenceCache;
    this.ensureSchema();
    const map = new Map<string, DevicePresenceState>();
    for (const row of this.ctx.storage.sql
      .exec<PresenceRow>(
        `SELECT device_id, presence_session_id, connection_id, connected, ready,
                chat_slots, agent_slots, capabilities, antigravity_models, top_tier_plans, machine_load, protocol_version,
                last_seen_at, updated_at, restarting_until
           FROM device_presence`,
      )
      .toArray()) {
      map.set(row.device_id, presenceState(row));
    }
    this.presenceCache = map;
    return map;
  }

  protected earliestReconnectGrace(now: number): number | null {
    let earliest: number | null = null;
    for (const entry of this.loadPresenceCache().values()) {
      const at = presenceGraceEndsAt(entry);
      if (at === undefined || at <= now) continue;
      if (earliest === null || at < earliest) earliest = at;
    }
    return earliest;
  }

  /** `getWebSockets()` keeps a socket this side closed until its peer answers the close, which a vanished peer never does. */
  protected sockets(deviceId?: string): WebSocket[] {
    let sockets: WebSocket[];
    try {
      sockets = deviceId
        ? this.ctx.getWebSockets(presenceTag(deviceId))
        : this.ctx.getWebSockets();
    } catch {
      return [];
    }
    if (sockets.length === 0) return [];
    // After hibernation a socket this side closed can still report OPEN with its old attachment.
    let cache: Map<string, DevicePresenceState> | null = null;
    const currentConnection = (id: string): string | null => {
      cache ??= this.loadPresenceCache();
      const entry = cache.get(id);
      return entry?.connected ? entry.connectionId : null;
    };
    return sockets.filter((socket) => {
      if (socket.readyState !== WEBSOCKET_OPEN) return false;
      const attachment = this.attachment(socket);
      if (!attachment) return true;
      if (attachment.closedAtMs !== undefined) return false;
      return (
        attachment.phase !== "connected" ||
        currentConnection(attachment.deviceId) === attachment.connectionId
      );
    });
  }

  protected attachment(socket: WebSocket): PresenceAttachment | null {
    try {
      const value = socket.deserializeAttachment() as PresenceAttachment | null;
      return value && value.v === 1 ? value : null;
    } catch {
      return null;
    }
  }

  /** The platform answers keepalives through the auto-response without waking this object. */
  protected lastSeenAt(
    socket: WebSocket,
    attachment: PresenceAttachment,
  ): number {
    let seen = Math.max(
      attachment.lastSeenAtMs,
      this.lastSeenMemory.get(socket) ?? 0,
    );
    if (attachment.phase !== "connected") return seen;
    try {
      const answered = this.ctx.getWebSocketAutoResponseTimestamp(socket);
      if (answered) seen = Math.max(seen, answered.getTime());
    } catch {
    }
    return seen;
  }

  protected persistLastSeenIfDue(
    socket: WebSocket,
    attachment: PresenceAttachment,
    now: number,
  ): void {
    this.lastSeenMemory.set(socket, now);
    if (now - attachment.lastSeenAtMs < PRESENCE_ATTACHMENT_PERSIST_MS) return;
    attachment.lastSeenAtMs = now;
    try {
      socket.serializeAttachment(attachment);
    } catch {
    }
  }

  protected send(socket: WebSocket, frame: DevicePresenceServerFrame): void {
    try {
      socket.send(JSON.stringify(frame));
    } catch {
    }
  }

  protected closeSocket(socket: WebSocket, code: number, reason: string): void {
    const attachment = this.attachment(socket);
    if (attachment && attachment.closedAtMs === undefined) {
      try {
        socket.serializeAttachment({ ...attachment, closedAtMs: Date.now() });
      } catch {
      }
    }
    try {
      socket.close(code, reason);
    } catch {
    }
  }

  protected liveSocket(deviceId: string): WebSocket | null {
    const socket = this.connectedSocket(deviceId);
    if (!socket) return null;
    const presence = this.presenceRow(deviceId);
    return presence?.connected &&
      presence.lastSeenAt + DEVICE_PRESENCE_STALE_AFTER_MS > Date.now()
      ? socket
      : null;
  }

  protected connectedSocket(deviceId: string): WebSocket | null {
    const entry = this.loadPresenceCache().get(deviceId);
    const current = entry?.connected ? entry.connectionId : null;
    if (!current) return null;
    for (const socket of this.sockets(deviceId)) {
      if (socket.readyState !== WEBSOCKET_OPEN) continue;
      const attachment = this.attachment(socket);
      if (
        attachment?.phase === "connected" &&
        attachment.connectionId === current
      ) {
        return socket;
      }
    }
    return null;
  }

  protected async handleDeviceFrame(
    socket: WebSocket,
    attachment: PresenceAttachment,
    frame: DevicePresenceDeviceFrame,
    now: number,
  ): Promise<void> {
    if (frame.type === "begin") {
      if (attachment.phase !== "challenged") {
        this.closeSocket(socket, DEVICE_PRESENCE_CLOSE.protocol, "bad_request");
        return;
      }
      const presenceSessionId =
        typeof frame.presenceSessionId === "string"
          ? frame.presenceSessionId.trim()
          : "";
      const availability = parseAvailability(frame.availability);
      if (
        !presenceSessionId ||
        presenceSessionId.length > 128 ||
        frame.protocolVersion !== DEVICE_PRESENCE_PROTOCOL_VERSION ||
        !availability
      ) {
        this.closeSocket(socket, DEVICE_PRESENCE_CLOSE.protocol, "bad_request");
        return;
      }
      attachment.presenceSessionId = presenceSessionId;
      attachment.availability = availability;
      attachment.phase = "begun";
      attachment.lastSeenAtMs = now;
      socket.serializeAttachment(attachment);
      return;
    }
    if (frame.type === "proof") {
      if (attachment.phase !== "begun" || !attachment.presenceSessionId) {
        this.closeSocket(socket, DEVICE_PRESENCE_CLOSE.protocol, "bad_request");
        return;
      }
      const signature =
        typeof frame.signature === "string" ? frame.signature.trim() : "";
      const proofAlg = typeof frame.alg === "string" ? frame.alg : undefined;
      const proofKey = typeof frame.publicKey === "string" ? frame.publicKey : undefined;
      const device = readDeviceRegistration(
        this.ownerStore().context(null, now).db,
        attachment.deviceId,
      );
      let storeFailed = false;
      const verified =
        Boolean(device) &&
        Boolean(signature) &&
        (await verifyRegisteredDeviceProof({
          db: this.env.DB,
          registeredPublicKey: device!.publicKey,
          message: devicePresenceProofMessage({
            connectionId: attachment.connectionId,
            nonce: attachment.nonce,
          }),
          signature,
          ...(proofAlg !== undefined ? { alg: proofAlg } : {}),
          ...(proofKey !== undefined ? { publicKey: proofKey } : {}),
          now,
        }).catch((error: unknown) => {
          storeFailed = true;
          log("error", "device_key_pin_unavailable", {
            ownerId: this.ownerId(),
            deviceId: attachment.deviceId,
            message: error instanceof Error ? error.message : String(error),
          });
          return false;
        }));
      if (storeFailed) {
        this.closeSocket(socket, DEVICE_PRESENCE_CLOSE.internal, "presence_unavailable");
        return;
      }
      if (!verified) {
        log("error", "device_presence_proof_rejected", {
          ownerId: this.ownerId(),
          deviceId: attachment.deviceId,
          registered: Boolean(device),
        });
        this.closeSocket(
          socket,
          DEVICE_PRESENCE_CLOSE.proofRejected,
          "device_proof_rejected",
        );
        return;
      }
      await noteRegisteredDeviceKey(this.ownerStore().context(null, now), device!.publicKey);
      for (const other of this.sockets(attachment.deviceId)) {
        if (other === socket) continue;
        this.deviceRequestRelay().onDeviceGone(attachment.deviceId, other);
        this.closeSocket(other, DEVICE_PRESENCE_CLOSE.replaced, "replaced");
      }
      noteSignedInClient(this.ownerStore().context(null, now), attachment.sessionId, "desktop", attachment.deviceId);
      attachment.phase = "connected";
      attachment.lastSeenAtMs = now;
      this.lastSeenMemory.set(socket, now);
      socket.serializeAttachment(attachment);
      this.writePresence(attachment, now, true);
      await this.noteDeviceBack(attachment.deviceId);
      this.send(socket, {
        type: "connected",
        presenceSessionId: attachment.presenceSessionId,
        serverTimeMs: now,
        dispatchUpdates: true,
        reauth: true,
        restartNotice: true,
        returns: true,
      });
      if (attachment.availability?.ready) {
        await this.offerAgainTo(attachment, now);
        await this.wakeWaitingSchedules(attachment.deviceId, now);
      }
      if (device!.remoteExecution === "asking") {
        this.send(socket, {
          type: "consent.request",
          requestedAt: device!.remoteExecutionAskedAt ?? now,
        });
      }
      const flushed = await this.ownerStore().internalCall(
        "agentThreads.flushDeviceMessages",
        { deviceId: attachment.deviceId },
      );
      if (!flushed.ok) {
        log("error", "device_agent_messages_flush_failed", {
          deviceId: attachment.deviceId,
          message: flushed.error.message,
        });
      }
      await this.flushScheduledJobs("device_connected", now, {
        alwaysScheduleAlarm: true,
      });
      return;
    }
    if (attachment.phase !== "connected" || !attachment.presenceSessionId) {
      this.closeSocket(
        socket,
        DEVICE_PRESENCE_CLOSE.unauthorized,
        "unauthorized",
      );
      return;
    }
    if (frame.type === "restarting") {
      attachment.restartingAtMs = now;
      socket.serializeAttachment(attachment);
      log("info", "device_presence_restarting", {
        ownerId: this.ownerId(),
        deviceId: attachment.deviceId,
        connectionId: attachment.connectionId,
      });
      return;
    }
    if (frame.type === "ping") {
      this.persistLastSeenIfDue(socket, attachment, now);
      this.send(socket, { type: "pong", serverTimeMs: now });
      return;
    }
    if (frame.type === "availability") {
      const availability = parseAvailability(frame.availability);
      if (!availability) {
        this.closeSocket(socket, DEVICE_PRESENCE_CLOSE.protocol, "bad_request");
        return;
      }
      const becameReady = availability.ready && !attachment.availability?.ready;
      attachment.availability = availability;
      attachment.lastSeenAtMs = now;
      this.lastSeenMemory.set(socket, now);
      socket.serializeAttachment(attachment);
      this.writePresence(attachment, now, true);
      if (becameReady) {
        const offered = await this.offerAgainTo(attachment, now);
        await this.wakeWaitingSchedules(attachment.deviceId, now);
        if (offered) await this.scheduleAlarm(now);
      }
      return;
    }
    if (frame.type === "consent") {
      if (typeof frame.allow !== "boolean") {
        this.closeSocket(socket, DEVICE_PRESENCE_CLOSE.protocol, "bad_request");
        return;
      }
      this.persistLastSeenIfDue(socket, attachment, now);
      const written = await this.ownerStore().internalCall(
        "devices.setRemoteExecution",
        { deviceId: attachment.deviceId, enabled: frame.allow },
      );
      if (!written.ok) {
        log("error", "device_consent_write_failed", {
          deviceId: attachment.deviceId,
          message: written.error.message,
        });
        this.send(socket, {
          type: "error",
          code: written.error.code,
          message: written.error.message,
          retryable: true,
        });
      } else if (frame.allow) {
        await this.wakeWaitingSchedules(attachment.deviceId, now);
      }
      return;
    }
    this.persistLastSeenIfDue(socket, attachment, now);
    if (
      frame.type === "response.start" ||
      frame.type === "response.chunk" ||
      frame.type === "response.end" ||
      frame.type === "response.error"
    ) {
      this.deviceRequestRelay().onFrame(
        socket,
        attachment.deviceId,
        frame as DeviceRequestDeviceFrame,
      );
      return;
    }
    if (frame.type === "agent-message.ack") {
      const messageId =
        typeof frame.messageId === "string" ? frame.messageId : "";
      if (!messageId || !AGENT_MESSAGE_OUTCOMES.has(frame.outcome)) {
        this.closeSocket(socket, DEVICE_PRESENCE_CLOSE.protocol, "bad_request");
        return;
      }
      this.localAgentMessageAcks.get(`${attachment.deviceId}:${messageId}`)?.(
        frame.outcome,
      );
      return;
    }
    if (frame.type === "agent-pause.ack") {
      const commandId =
        typeof frame.commandId === "string" ? frame.commandId : "";
      if (!commandId || !AGENT_STOP_OUTCOMES.has(frame.outcome)) {
        this.closeSocket(socket, DEVICE_PRESENCE_CLOSE.protocol, "bad_request");
        return;
      }
      const receipt = frame.receipt === undefined ? undefined : stopReceipt(frame.receipt);
      this.localAgentStopAcks.get(`${attachment.deviceId}:${commandId}`)?.(
        receipt === null ? "refused" : frame.outcome,
        receipt ?? undefined,
      );
      return;
    }
    await this.handleExecutorFrame(socket, attachment, frame, now);
  }

  protected deviceRequestRelay(): DeviceRequestRelay {
    return (this.deviceRequestRelayState ??= new DeviceRequestRelay({
      liveSocket: (deviceId) => this.liveSocket(deviceId),
      send: (socket, frame) => this.send(socket, frame),
      log: (level, event, fields) =>
        log(level, event, { ownerId: this.ownerId(), ...fields }),
    }));
  }

  protected async handleDeviceRequest(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return Response.json({ error: "Method not allowed." }, { status: 405 });
    }
    const caller = trustedOwnerCaller(request);
    if (!caller || caller.ownerId !== this.ownerId()) {
      return deviceRequestErrorResponse(
        "unauthorized",
        "Missing verified identity.",
      );
    }
    const deviceId =
      request.headers.get(HEADER_PRESENCE_DEVICE_ID)?.trim() ?? "";
    const mobileDeviceId =
      request.headers.get(HEADER_DEVICE_REQUEST_MOBILE_ID)?.trim() ?? "";
    const requestId =
      request.headers.get(HEADER_DEVICE_REQUEST_ID)?.trim() ?? "";
    const method =
      request.headers.get(HEADER_DEVICE_REQUEST_METHOD)?.trim() ?? "";
    const paramsJson = await request.text();
    if (
      !deviceId ||
      deviceId.length > MAX_DEVICE_ID_CHARS ||
      !mobileDeviceId ||
      !requestId ||
      requestId.length > DEVICE_REQUEST_LIMITS.requestId ||
      !isDeviceRequestMethod(method) ||
      paramsJson.length > deviceRequestParamsMaxBytes(method)
    ) {
      return deviceRequestErrorResponse(
        "bad_request",
        "Malformed device request.",
      );
    }
    this.ensureSchema();
    return await this.deviceRequestRelay().open({
      deviceId,
      mobileDeviceId,
      requestId,
      method,
      paramsJson,
      signal: request.signal,
    });
  }

  async relayCloudDeviceRequest(input: {
    deviceId: string;
    method: DeviceRequestMethod;
    params: Record<string, unknown>;
  }): Promise<
    | { ok: true; value: unknown }
    | { ok: false; code: DeviceRequestErrorCode; message: string; notSent?: true }
  > {
    const paramsJson = JSON.stringify(input.params);
    if (paramsJson.length > deviceRequestParamsMaxBytes(input.method)) {
      return { ok: false, code: "bad_request", message: "The request is too large to send to that computer.", notSent: true };
    }
    this.ensureSchema();
    const response = await this.deviceRequestRelay().open({
      deviceId: input.deviceId,
      mobileDeviceId: DEVICE_REQUEST_CLOUD_ASKER,
      requestId: `cloud:${crypto.randomUUID()}`,
      method: input.method,
      paramsJson,
    });
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      return {
        ok: false,
        code: "failed",
        message: error instanceof Error && error.message ? error.message : "The computer's answer broke off.",
      };
    }
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      return { ok: false, code: "failed", message: "The computer sent an answer that is not JSON." };
    }
    if (response.ok) return { ok: true, value: body };
    const error =
      body && typeof body === "object" && "error" in body
        ? ((body as { error?: { code?: unknown; message?: unknown } }).error ?? {})
        : {};
    return {
      ok: false,
      ...(response.headers.get(DEVICE_REQUEST_NOT_SENT_HEADER) === "1" ? { notSent: true as const } : {}),
      code: typeof error.code === "string" ? (error.code as DeviceRequestErrorCode) : "failed",
      message:
        typeof error.message === "string" && error.message
          ? error.message
          : `The computer could not answer (${response.status}).`,
    };
  }

  protected async dropSocket(
    socket: WebSocket,
    attachment: PresenceAttachment,
    code: number,
    reason: string,
    now: number,
  ): Promise<void> {
    if (attachment.phase === "connected") {
      await this.markDisconnected(socket, attachment, now);
    }
    this.deviceRequestRelay().onDeviceGone(attachment.deviceId, socket);
    this.closeSocket(socket, code, reason);
    await this.scheduleAlarm(now);
  }

  protected async wakeWaitingSchedules(
    deviceId: string,
    now = Date.now(),
  ): Promise<void> {
    const woke = await this.ownerStore().internalCall("schedules.computerBack", {
      deviceId,
    });
    if (!woke.ok) {
      log("error", "schedules_computer_back_failed", {
        deviceId,
        message: woke.error.message,
      });
    }
    const agents = await this.ownerStore().internalCall("agentThreads.deviceReady", {
      deviceId,
    });
    if (!agents.ok) {
      log("error", "agent_device_ready_failed", {
        deviceId,
        message: agents.error.message,
      });
    }
    await this.flushScheduledJobs("device_ready", now);
  }

  protected writePresence(
    attachment: PresenceAttachment,
    now: number,
    connected: boolean,
  ): void {
    // A deleted account keeps no computers: a desktop still connected after the purge writes nothing back.
    if (readOwnerState(this.ownerStore().context(null).db).closed) return;
    const availability = attachment.availability ?? {
      ready: false,
      capabilities: [],
    };
    this.ctx.storage.sql.exec(
      `INSERT INTO device_presence (
         device_id, presence_session_id, connection_id, connected, ready,
         chat_slots, agent_slots, capabilities, antigravity_models, top_tier_plans, machine_load,
         protocol_version, last_seen_at, updated_at, restarting_until
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(device_id) DO UPDATE SET
         presence_session_id = excluded.presence_session_id,
         connection_id = excluded.connection_id,
         connected = excluded.connected,
         ready = excluded.ready,
         chat_slots = excluded.chat_slots,
         agent_slots = excluded.agent_slots,
         capabilities = excluded.capabilities,
         antigravity_models = excluded.antigravity_models,
         top_tier_plans = excluded.top_tier_plans,
         machine_load = excluded.machine_load,
         protocol_version = excluded.protocol_version,
         last_seen_at = excluded.last_seen_at,
         updated_at = excluded.updated_at,
         restarting_until = NULL`,
      attachment.deviceId,
      attachment.presenceSessionId ?? "",
      attachment.connectionId,
      connected ? 1 : 0,
      availability.ready ? 1 : 0,
      0,
      0,
      JSON.stringify(availability.capabilities),
      availability.antigravityModels
        ? JSON.stringify(availability.antigravityModels)
        : null,
      availability.topTierPlans ? JSON.stringify(availability.topTierPlans) : null,
      availability.machine ? JSON.stringify(availability.machine) : null,
      DEVICE_PRESENCE_PROTOCOL_VERSION,
      now,
      now,
    );
    if (this.presenceCache !== null) {
      this.presenceCache.set(attachment.deviceId, {
        deviceId: attachment.deviceId,
        presenceSessionId: attachment.presenceSessionId ?? "",
        connectionId: attachment.connectionId,
        connected,
        ready: availability.ready,
        capabilities: [...availability.capabilities],
        ...(availability.antigravityModels
          ? { antigravityModels: [...availability.antigravityModels] }
          : {}),
        ...(availability.topTierPlans ? { topTierPlans: [...availability.topTierPlans] } : {}),
        ...(availability.machine ? { machine: { ...availability.machine } } : {}),
        protocolVersion: DEVICE_PRESENCE_PROTOCOL_VERSION,
        lastSeenAt: now,
        ...(!connected ? { droppedAt: now } : {}),
      });
    }
    this.ownerStore().wrote(["device_presence"]);
  }

  protected async markDisconnected(
    socket: WebSocket,
    attachment: PresenceAttachment,
    now: number,
    how: { restarting?: boolean; code?: number } = {},
  ): Promise<void> {
    this.ensureSchema();
    const seen = Math.min(now, this.lastSeenAt(socket, attachment));
    const restarting = how.restarting === true || attachment.restartingAtMs !== undefined;
    const restartingUntil = restarting ? now + DEVICE_PRESENCE_RESTART_GRACE_MS : null;
    const updated = this.ctx.storage.sql
      .exec<{ connection_id: string }>(
        `UPDATE device_presence
           SET connected = 0, ready = 0, updated_at = ?, last_seen_at = MAX(last_seen_at, ?), restarting_until = ?
         WHERE connected = 1 AND device_id = ? AND connection_id = ?
         RETURNING connection_id`,
        now,
        seen,
        restartingUntil,
        attachment.deviceId,
        attachment.connectionId,
      )
      .toArray();
    log("info", "device_presence_dropped", {
      deviceId: attachment.deviceId,
      connectionId: attachment.connectionId,
      ...(how.code !== undefined ? { code: how.code } : {}),
      restarting,
      ...(attachment.restartingAtMs !== undefined ? { notice: true } : {}),
      ...(restartingUntil !== null ? { graceMs: DEVICE_PRESENCE_RESTART_GRACE_MS } : {}),
      sinceSeenMs: now - seen,
      current: updated.length > 0,
    });
    if (updated.length === 0) return;
    if (this.presenceCache !== null) {
      const cached = this.presenceCache.get(attachment.deviceId);
      if (cached && cached.connectionId === attachment.connectionId) {
        this.presenceCache.set(attachment.deviceId, {
          ...cached,
          connected: false,
          ready: false,
          lastSeenAt: Math.max(cached.lastSeenAt, seen),
          droppedAt: now,
          ...(restartingUntil !== null ? { restartingUntil } : {}),
        });
      }
    }
    this.ownerStore().wrote(["device_presence"]);
    await this.noteDeviceLost(attachment.deviceId, attachment.connectionId);
  }

  private graceSweptAt = 0;

  private noteEndedReconnectGraces(now: number): void {
    const since = Math.max(this.graceSweptAt, now - GRACE_SWEEP_LOOKBACK_MS);
    this.graceSweptAt = now;
    let ended = false;
    for (const entry of this.loadPresenceCache().values()) {
      const endedAt = presenceGraceEndsAt(entry);
      if (endedAt === undefined) continue;
      if (endedAt > since && endedAt <= now) {
        ended = true;
        break;
      }
    }
    if (ended) this.ownerStore().wrote(["device_presence"]);
  }

  protected async noteDeviceLost(
    deviceId: string,
    connectionId?: string,
  ): Promise<void> {
    const connId =
      connectionId ??
      this.loadPresenceCache().get(deviceId)?.connectionId;
    await this.ownerStore()
      .internalCall("deviceOffline.lost", {
        deviceId,
        ...(connId ? { connectionId: connId } : {}),
      })
      .catch(() => undefined);
  }

  private readonly reconnectWaiters = new Map<string, Set<() => void>>();

  protected waitForDeviceSettle(deviceId: string, maxWaitMs: number): Promise<void> {
    if (maxWaitMs <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let waiters = this.reconnectWaiters.get(deviceId);
      if (!waiters) {
        waiters = new Set();
        this.reconnectWaiters.set(deviceId, waiters);
      }
      let settled = false;
      let stopTimer = () => {};
      const done = () => {
        if (settled) return;
        settled = true;
        stopTimer();
        const set = this.reconnectWaiters.get(deviceId);
        if (set) {
          set.delete(done);
          if (set.size === 0) this.reconnectWaiters.delete(deviceId);
        }
        resolve();
      };
      stopTimer = forkDelayed(maxWaitMs, done);
      waiters.add(done);
    });
  }

  protected wakeReconnectWaiters(deviceId: string): void {
    const waiters = this.reconnectWaiters.get(deviceId);
    if (!waiters) return;
    this.reconnectWaiters.delete(deviceId);
    for (const wake of waiters) wake();
  }

  protected async noteDeviceBack(deviceId: string): Promise<void> {
    this.wakeReconnectWaiters(deviceId);
    await this.ownerStore()
      .internalCall("deviceOffline.back", { deviceId })
      .catch(() => undefined);
  }

  protected presenceRow(deviceId: string): DevicePresenceState | undefined {
    const state = this.loadPresenceCache().get(deviceId);
    if (!state) return undefined;
    if (!state.connected) return state;
    for (const socket of this.sockets(deviceId)) {
      const attachment = this.attachment(socket);
      if (
        attachment?.phase === "connected" &&
        attachment.connectionId === state.connectionId
      ) {
        return {
          ...state,
          lastSeenAt: Math.max(
            state.lastSeenAt,
            this.lastSeenAt(socket, attachment),
          ),
        };
      }
    }
    return state;
  }

  protected selectedDeviceRefusal(args: {
    deviceId: string | null;
    now: number;
    remoteExecution?: DeviceRemoteExecution;
  }): {
    fallbackReason: string;
    errorCode: string;
    errorMessage: string;
  } | null {
    const presence = args.deviceId
      ? this.presenceRow(args.deviceId)
      : undefined;
    if (args.remoteExecution && args.remoteExecution !== "enabled") {
      return {
        fallbackReason: `selected-device-${args.remoteExecution}`,
        errorCode: SELECTED_DEVICE_NEEDS_CONSENT,
        errorMessage:
          args.remoteExecution === "declined"
            ? "That computer is set not to accept work from your other devices. Turn it on in the Account menu › Devices, or in Settings › Privacy on that computer."
            : "That computer has not agreed to run work sent from elsewhere yet. It is asking on its own screen.",
      };
    }
    if (
      !args.deviceId ||
      !presence?.connected ||
      presence.lastSeenAt + DEVICE_PRESENCE_STALE_AFTER_MS <= args.now
    ) {
      return {
        fallbackReason: "selected-device-offline",
        errorCode: "SELECTED_DEVICE_OFFLINE",
        errorMessage: "The selected computer is offline.",
      };
    }
    if (!presence.ready) {
      return {
        fallbackReason: "selected-device-unavailable",
        errorCode: "SELECTED_DEVICE_UNAVAILABLE",
        errorMessage:
          "The selected computer is online but isn't accepting work right now. It may still be starting up, be signed out, have cloud sync off, or not allow work from other devices.",
      };
    }
    return null;
  }

  protected async requestDeviceConsent(args: {
    deviceId: string;
    remoteExecution: DeviceRemoteExecution;
    requesterLabel?: string;
    now: number;
  }): Promise<void> {
    if (args.remoteExecution === "enabled") return;
    const recorded = await this.ownerStore().internalCall(
      "devices.requestRemoteExecution",
      { deviceId: args.deviceId },
    );
    if (!recorded.ok) {
      log("error", "device_consent_request_failed", {
        deviceId: args.deviceId,
        message: recorded.error.message,
      });
      return;
    }
    this.askDeviceConsent(args.deviceId, args.now, args.requesterLabel);
  }

  protected askDeviceConsent(
    deviceId: string,
    requestedAt: number,
    requesterLabel?: string,
  ): void {
    const socket = this.connectedSocket(deviceId);
    if (!socket) return;
    this.send(socket, {
      type: "consent.request",
      requestedAt,
      ...(requesterLabel ? { requesterLabel } : {}),
    });
  }

  protected async expirePresence(now: number): Promise<void> {
    this.noteEndedReconnectGraces(now);
    for (const socket of this.sockets()) {
      const attachment = this.attachment(socket);
      if (!attachment) continue;
      if (attachment.authExpiresAtMs <= now) {
        await this.dropSocket(
          socket,
          attachment,
          DEVICE_PRESENCE_CLOSE.stale,
          "stale",
          now,
        );
        continue;
      }
      if (
        this.lastSeenAt(socket, attachment) + DEVICE_PRESENCE_STALE_AFTER_MS <=
        now
      ) {
        await this.dropSocket(
          socket,
          attachment,
          DEVICE_PRESENCE_CLOSE.stale,
          "stale",
          now,
        );
      }
    }
  }

  abstract snapshot(options?: {
    refresh?: boolean;
    now?: number;
  }): Promise<OwnerSnapshot>;
  protected abstract offerAgainTo(
    attachment: PresenceAttachment,
    now: number,
  ): Promise<boolean>;
  protected abstract handleExecutorFrame(
    socket: WebSocket,
    attachment: PresenceAttachment,
    frame: DevicePresenceDeviceFrame,
    now: number,
  ): Promise<void>;
}

const STOP_RECEIPT_MAX_AGENTS = 512;
const STOP_ROOTS = new Set(["stopped", "held", "not_running", "missed"]);
const STOP_BELOW = new Set(["stopped", "held", "not_running"]);
const STOP_MISSES = new Set(["no", "refused", "unconfirmed", "superseded", "pending"]);
const shortText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

const stopReceipt = (raw: unknown): AgentStopDeviceReceipt | null => {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.root !== "string" || !STOP_ROOTS.has(value.root)) return null;
  if (value.where !== undefined && !shortText(value.where, 512)) return null;
  if (value.note !== undefined && !shortText(value.note, 2_000)) return null;
  const { descendants, missed } = value;
  if (!Array.isArray(descendants) || !Array.isArray(missed)) return null;
  if (descendants.length + missed.length > STOP_RECEIPT_MAX_AGENTS) return null;
  const below: AgentStopDeviceReceipt["descendants"] = [];
  for (const entry of descendants as unknown[]) {
    const row = (entry ?? {}) as Record<string, unknown>;
    if (!shortText(row.threadId, 256) || typeof row.outcome !== "string" || !STOP_BELOW.has(row.outcome)) return null;
    if (row.where !== undefined && !shortText(row.where, 512)) return null;
    below.push({
      threadId: row.threadId,
      outcome: row.outcome as AgentStopDeviceReceipt["descendants"][number]["outcome"],
      ...(row.where !== undefined ? { where: row.where as string } : {}),
    });
  }
  const misses: AgentStopDeviceReceipt["missed"] = [];
  for (const entry of missed as unknown[]) {
    const row = (entry ?? {}) as Record<string, unknown>;
    if (!shortText(row.threadId, 512) || typeof row.sent !== "string" || !STOP_MISSES.has(row.sent)) return null;
    misses.push({
      threadId: row.threadId,
      sent: row.sent as AgentStopDeviceReceipt["missed"][number]["sent"],
      ...(typeof row.detail === "string" && row.detail ? { detail: row.detail.slice(0, 500) } : {}),
    });
  }
  return {
    root: value.root as AgentStopDeviceReceipt["root"],
    ...(value.where !== undefined ? { where: value.where as string } : {}),
    ...(value.note !== undefined ? { note: value.note as string } : {}),
    descendants: below,
    missed: misses,
  };
};
