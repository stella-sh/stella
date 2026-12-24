import {
  type CloudChatHandoff,
  cloudChatHandoffKey,
} from "../cloud-chat-admission.js";
import { cancelCloudAgentAttempt } from "../cloud-agent-dispatch.js";
import { parseDeviceAgentDispatchKey } from "../owner-store/gate-host.js";
import { readDeviceRegistration } from "../owner-store/domains/devices.js";
import type { OwnerSnapshot } from "@stella/contracts/turn-plane/owner-snapshot";
import { pickedRecency } from "@stella/contracts/turn-plane/pi-brain";
import { CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE } from "@stella/contracts/backend/billing";
import {
  DEVICE_PRESENCE_CLOSE,
  DEVICE_PRESENCE_STALE_AFTER_MS,
  type DevicePresenceDeviceFrame,
  type DeviceRemoteExecution,
  DISPATCH_ACCEPTED_LEASE_MS,
  DISPATCH_BUSY_COMPUTER_GRACE_MS,
  DISPATCH_CLAIM_LEASE_MS,
  DISPATCH_OFFER_WINDOW_MS,
  DISPATCH_PAYLOAD_TTL_MS,
  DISPATCH_RECONNECT_GRACE_MS,
  DEVICE_PRESENCE_RECONNECT_GRACE_MS,
  type DispatchError,
  type DispatchState,
  type ExecutionCapability,
  type ExecutionKind,
} from "@stella/contracts/turn-plane/placement";
import {
  type DevicePresenceState,
  type DeviceRegistration,
  FAILOVER_REASON_PREFIX,
  failsOverToDevices,
  HANDED_BACK_REASON,
  isDispatchTransition,
  isEligibleDevice,
  isOwnScheduledWork,
  isOwnSend,
  runsExecutionOn,
  isTerminalDispatchState,
  MAX_DISPATCH_PAYLOAD_BYTES,
  MAX_OFFERS_PER_DISPATCH,
} from "../dispatch-policy.js";
import { sha256Hex } from "@stella/contracts/turn-plane/pairing-proof";
import type {
  DispatchPatch,
  DispatchRow,
  DispatchTransition,
  OwnerGateCancelInput,
  OwnerGateStatusResult,
} from "./types.js";
import {
  DISPATCH_RECONCILE_MAX_MS,
  DISPATCH_STOP_HOLD_MS,
  DISPATCH_RENEW_WRITE_BELOW_MS,
  ALARM_BACKOFF_KEY,
  ALARM_BACKOFF_BY_SOURCE_KEY,
  ALARM_HOT_STREAK_KEY,
  ALARM_HOT_STREAK_BY_SOURCE_KEY,
  ALARM_RECENT_FIRES_KEY,
  type AlarmBackoffBySource,
  type AlarmHotStreakBySource,
  ALARM_HOT_REARM_MS,
  ALARM_HOT_STREAK_LIMIT,
  ALARM_URGENT_HOT_STREAK_LIMIT,
  ALARM_OBJECT_HOT_STREAK_LIMIT,
  LEGACY_OWNER_STORE_SOURCE,
  OWNER_JOB_PAGING_LIMIT,
  OWNER_JOB_PAGING_SLOW_MS,
  OWNER_JOB_SOURCE_PREFIX,
  OWNER_PAGING_PREFIX,
  OWNER_LIVE_SOURCE,
  OWNER_WAKE_SOURCE,
  ALARM_MAX_BACKOFF_MS,
  ALARM_MIN_DELAY_MS,
  ALARM_PUSH_FORWARD_MIN_MS,
  ALARM_WINDOW_HARD_LIMIT,
  ALARM_WINDOW_MS,
  ALARM_WINDOW_SOFT_LIMIT,
  BACKGROUND_ALARM_SOURCES,
  CLOUD_CANCEL_TIMEOUT_MS,
  PRESENCE_STALE_BUCKET_MS,
  PRESENCE_STALE_WATCH_INTERVAL_MS,
} from "./constants.js";
import { presenceGraceEndsAt, presenceStanding, type PresenceAttachment } from "./presence.js";
import {
  OwnerGateSnapshotError,
  log,
  snapshotAllowsCloudSandbox,
  dispatchSummary,
  fail,
  withTimeout,
} from "./support.js";
import { OwnerGateDeviceSockets } from "./device-sockets.js";

const SELECTED_DEVICE_BUSY_MESSAGE =
  "The selected computer is online but didn't pick up this message for 2 minutes. It may be overloaded. Send it again.";

const NEVER_STARTED_STATES: ReadonlySet<DispatchState> = new Set<DispatchState>(["offering", "computer_claimed"]);

const isOwnerSource = (source: string): boolean =>
  source === OWNER_LIVE_SOURCE || source.startsWith(OWNER_JOB_SOURCE_PREFIX);

export abstract class OwnerGateDispatch extends OwnerGateDeviceSockets {
  protected dispatchRow(dispatchId: string): DispatchRow | undefined {
    return this.ctx.storage.sql
      .exec<DispatchRow>(
        `SELECT * FROM dispatches WHERE dispatch_id = ?`,
        dispatchId,
      )
      .toArray()[0];
  }

  protected notifyExecutor(row: DispatchRow): void {
    if (!row.executor_device_id) return;
    const socket = this.connectedSocket(row.executor_device_id);
    if (!socket) return;
    this.send(socket, { type: "dispatch", dispatch: dispatchSummary(row) });
  }

  protected notifyRequester(row: DispatchRow, executorNotified: boolean): void {
    const deviceId = row.requesting_device_id;
    if (!deviceId) return;
    if (executorNotified && deviceId === row.executor_device_id) return;
    const socket = this.connectedSocket(deviceId);
    if (!socket) return;
    this.send(socket, { type: "dispatch", dispatch: dispatchSummary(row) });
  }

  protected async transitionDispatch(
    row: DispatchRow,
    to: DispatchState,
    patch: DispatchPatch,
    now: number,
    options: { notifyExecutor?: boolean } = {},
  ): Promise<DispatchTransition> {
    const from = row.state;
    if (!isDispatchTransition(from, to)) {
      log("error", "dispatch_transition_illegal", {
        dispatchId: row.dispatch_id,
        from,
        to,
      });
      return { applied: false, row: this.dispatchRow(row.dispatch_id) ?? row };
    }
    const columns = Object.keys(patch) as Array<keyof DispatchPatch>;
    // sql-binds: one value per DispatchPatch column, plus 4
    const next = this.ctx.storage.sql
      .exec<DispatchRow>(
        `UPDATE dispatches SET ${[
          "state = ?",
          ...columns.map((column) => `${column} = ?`),
          "revision = revision + 1",
          "updated_at = ?",
        ].join(", ")}
          WHERE dispatch_id = ? AND state = ?
          RETURNING *`,
        to,
        ...columns.map((column) => patch[column] ?? null),
        now,
        row.dispatch_id,
        from,
      )
      .toArray()[0];
    if (!next) {
      const current = this.dispatchRow(row.dispatch_id) ?? row;
      log("info", "dispatch_transition_lost", {
        dispatchId: row.dispatch_id,
        from,
        to,
        current: current.state,
      });
      return { applied: false, row: current };
    }
    const report = !isTerminalDispatchState(from) && isTerminalDispatchState(to) &&
      (next.ingress === "schedule" || (next.kind === "agent" && parseDeviceAgentDispatchKey(next.idempotency_key)));
    // Persist the obligation in the same output gate as the transition, before
    // the first await. A lost acknowledgement replays only to the idempotent
    // attempt/fire consumers. Keep the exact previous state for `started`.
    const receipt = `archive.report:${next.dispatch_id}`;
    if (report) {
      this.ownerStore().context(null).jobs.schedule("archive.report", Date.now() + 30_000,
        { dispatchId: next.dispatch_id, from }, { id: receipt });
    }
    this.invalidateDispatchDeadlines();
    const executorNotified = options.notifyExecutor !== false;
    if (executorNotified) this.notifyExecutor(next);
    this.notifyRequester(next, executorNotified);
    if (report) {
      if (await this.reportDeviceAgentSettled(next) && await this.reportScheduledRunSettled(next, from)) {
        this.ownerStore().context(null).jobs.cancel(receipt);
      } else await this.scheduleAlarm(Date.now());
    }
    return { applied: true, row: next };
  }

  protected setGateHeld(dispatchId: string, held: boolean): void {
    this.ctx.storage.sql.exec(
      `UPDATE dispatches SET gate_held = ?, revision = revision + 1,
         updated_at = ? WHERE dispatch_id = ?`,
      held ? 1 : 0,
      Date.now(),
      dispatchId,
    );
  }

  protected async reportDeviceAgentSettled(row: DispatchRow): Promise<boolean> {
    const key =
      row.kind === "agent"
        ? parseDeviceAgentDispatchKey(row.idempotency_key)
        : null;
    if (!key) return true;
    const response = await this.ownerStore().internalCall(
      "agentThreads.deviceSettled",
      {
        turnId: key.turnId,
        requeue: key.requeue,
        state: row.state,
        ...(row.error_code ? { errorCode: row.error_code } : {}),
        ...(row.result_json ? { resultJson: row.result_json } : {}),
        ...(row.error_message ? { errorMessage: row.error_message } : {}),
      },
    );
    if (!response.ok) {
      log("error", "device_agent_settle_failed", {
        dispatchId: row.dispatch_id,
        message: response.error.message,
      });
    }
    return response.ok;
  }

  protected async reportScheduledRunSettled(row: DispatchRow, from: DispatchState): Promise<boolean> {
    if (row.ingress !== "schedule") return true;
    const response = await this.ownerStore().internalCall("schedules.runSettled", {
      clientMsgId: row.idempotency_key,
      state: row.state,
      started: row.started_at !== null || !NEVER_STARTED_STATES.has(from),
      ...(row.executor_device_id ? { deviceId: row.executor_device_id } : {}),
      ...(row.error_code ? { errorCode: row.error_code } : {}),
      ...(row.error_message ? { errorMessage: row.error_message.slice(0, 2_000) } : {}),
      ...(row.state === "canceled" && row.cancel_request_id ? { onPurpose: true } : {}),
    });
    if (!response.ok) {
      log("error", "scheduled_run_settle_failed", {
        dispatchId: row.dispatch_id,
        message: response.error.message,
      });
    }
    return response.ok;
  }

  protected openOffers(dispatchId: string): Array<{
    device_id: string;
    presence_session_id: string;
  }> {
    return this.ctx.storage.sql
      .exec<{ device_id: string; presence_session_id: string }>(
        `SELECT device_id, presence_session_id FROM dispatch_offers
          WHERE dispatch_id = ? AND status = 'open'`,
        dispatchId,
      )
      .toArray();
  }

  protected withdrawOffers(
    dispatchId: string,
    keepDeviceId: string | null,
    reason: string,
    now: number,
  ): void {
    for (const offer of this.openOffers(dispatchId)) {
      if (keepDeviceId && offer.device_id === keepDeviceId) continue;
      this.ctx.storage.sql.exec(
        `UPDATE dispatch_offers SET status = 'withdrawn', updated_at = ?
          WHERE dispatch_id = ? AND device_id = ?`,
        now,
        dispatchId,
        offer.device_id,
      );
      const socket = this.connectedSocket(offer.device_id);
      if (socket) {
        this.send(socket, { type: "offer.withdrawn", dispatchId, reason });
      }
    }
  }

  protected eligibleDevices(args: {
    snapshot: OwnerSnapshot;
    deviceIds: readonly string[];
    kind: ExecutionKind;
    requiredCapabilities: readonly ExecutionCapability[];
    now: number;
    ownWorkOf?: string;
  }): DevicePresenceState[] {
    const registrations = new Map<string, DeviceRegistration>();
    for (const device of args.snapshot.devices ?? []) {
      registrations.set(device.deviceId, device);
    }
    const eligible: DevicePresenceState[] = [];
    for (const deviceId of args.deviceIds) {
      const presence = this.presenceRow(deviceId);
      if (
        isEligibleDevice({
          presence,
          device: registrations.get(deviceId),
          kind: args.kind,
          requiredCapabilities: args.requiredCapabilities,
          now: args.now,
          staleAfterMs: DEVICE_PRESENCE_STALE_AFTER_MS,
          ownWork: args.ownWorkOf === deviceId,
        })
      ) {
        eligible.push(presence!);
      }
      if (eligible.length >= MAX_OFFERS_PER_DISPATCH) break;
    }
    return eligible;
  }

  protected offerCandidateIds(
    row: Pick<
      DispatchRow,
      | "ingress"
      | "requesting_device_id"
      | "pair_grant_device_id"
      | "requested_target_mode"
      | "requested_executor_device_id"
    >,
    snapshot: OwnerSnapshot,
  ): string[] {
    if (row.ingress === "mobile" && row.requesting_device_id) {
      return row.pair_grant_device_id ? [row.pair_grant_device_id] : [];
    }
    if (
      (row.ingress === "desktop" ||
        row.ingress === "browser" ||
        row.ingress === "schedule" ||
        row.ingress === "cloud") &&
      row.requested_target_mode === "device" &&
      row.requested_executor_device_id
    ) {
      return [row.requested_executor_device_id];
    }
    return [];
  }

  // Returned offers still authorize a hand-back acknowledgement while placement
  // is live. Even after close, allow a full desktop polling day for that ack.
  // Walk rowids, not the status index: even one stuck dispatch mustn't strand
  // the tail, and an account with a large backlog must stay responsive.
  protected pruneClosedOffers(now: number): void {
    const { sql, kv } = this.ctx.storage;
    const key = "dispatch.offerSweep";
    const prior = kv.get<{ after: number; next: number }>(key);
    if (prior && prior.next > now) return;
    const limit = 256;
    const page = sql.exec<{ rowid: number }>(
      "SELECT rowid FROM dispatch_offers WHERE rowid > ? ORDER BY rowid LIMIT ?",
      prior?.after ?? 0, limit,
    ).toArray();
    const end = page.at(-1)?.rowid;
    if (end !== undefined) {
      sql.exec(
        `DELETE FROM dispatch_offers WHERE rowid > ? AND rowid <= ? AND EXISTS (
           SELECT 1 FROM dispatches d WHERE d.dispatch_id = dispatch_offers.dispatch_id
           AND d.state IN ('completed','failed','canceled','blocked') AND d.gate_held = 0 AND d.updated_at < ?
         )`,
        prior?.after ?? 0, end, now - 86_400_000,
      );
    }
    kv.put(key, page.length === limit ? { after: end!, next: now + 5_000 } : { after: 0, next: now + 300_000 });
  }
  protected openOffer(
    dispatchId: string,
    device: DevicePresenceState,
    expiresAt: number,
    now: number,
  ): void {
    this.pruneClosedOffers(now);
    this.ctx.storage.sql.exec(
      `INSERT INTO dispatch_offers (
         dispatch_id, device_id, presence_session_id, status, expires_at,
         created_at, updated_at
       ) VALUES (?, ?, ?, 'open', ?, ?, ?)
       ON CONFLICT(dispatch_id, device_id) DO UPDATE SET
         presence_session_id = excluded.presence_session_id,
         status = 'open',
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`,
      dispatchId,
      device.deviceId,
      device.presenceSessionId,
      expiresAt,
      now,
      now,
    );
  }

  protected async deviceRemoteExecution(
    deviceId: string | null,
    now: number,
  ): Promise<DeviceRemoteExecution | undefined> {
    if (!deviceId) return undefined;
    const snapshot = await this.snapshot({ now });
    const device = (snapshot.devices ?? []).find(
      (candidate) => candidate.deviceId === deviceId,
    );
    if (!device) return undefined;
    return device.remoteExecution;
  }

  protected async offerAgainTo(
    attachment: PresenceAttachment,
    now: number,
  ): Promise<boolean> {
    const presence = this.presenceRow(attachment.deviceId);
    if (!presence?.connected || !presence.ready) return false;
    const rows = this.ctx.storage.sql
      .exec<DispatchRow>(
        `SELECT d.* FROM dispatches d
           JOIN dispatch_offers o ON o.dispatch_id = d.dispatch_id
          WHERE o.device_id = ? AND o.status = 'open'
            AND d.state = 'offering' AND d.offer_deadline_at IS NOT NULL`,
        attachment.deviceId,
      )
      .toArray();
    let extended = false;
    for (let row of rows) {
      const deadline = Math.max(
        row.offer_deadline_at ?? 0,
        now + DISPATCH_OFFER_WINDOW_MS,
      );
      if (deadline !== row.offer_deadline_at) {
        const moved = await this.transitionDispatch(
          row,
          "offering",
          { offer_deadline_at: deadline },
          now,
          { notifyExecutor: false },
        );
        if (!moved.applied) continue;
        row = moved.row;
        extended = true;
      }
      this.openOffer(row.dispatch_id, presence, deadline, now);
      this.pushOffer(row, attachment.deviceId, deadline);
      log("info", "dispatch_offered_again", {
        dispatchId: row.dispatch_id,
        deviceId: attachment.deviceId,
      });
    }
    return extended;
  }

  protected reconnectingDevice(args: {
    snapshot: OwnerSnapshot;
    deviceId: string;
    kind: ExecutionKind;
    requiredCapabilities: readonly ExecutionCapability[];
    now: number;
    ownWork?: boolean;
  }): DevicePresenceState | null {
    const presence = this.presenceRow(args.deviceId);
    if (!presence || presenceStanding(presence, args.now) !== "reconnecting") {
      return null;
    }
    const device = (args.snapshot.devices ?? []).find(
      (candidate) => candidate.deviceId === args.deviceId,
    );
    const eligible = isEligibleDevice({
      presence: { ...presence, connected: true, ready: true, lastSeenAt: args.now },
      device,
      kind: args.kind,
      requiredCapabilities: args.requiredCapabilities,
      now: args.now,
      staleAfterMs: DEVICE_PRESENCE_STALE_AFTER_MS,
      ...(args.ownWork ? { ownWork: true } : {}),
    });
    return eligible ? presence : null;
  }

  protected selectedDeviceWait(
    row: DispatchRow,
    now: number,
  ): { until: number; busy: boolean } | null {
    if (
      row.requested_target_mode !== "device" ||
      !row.requested_executor_device_id
    ) {
      return null;
    }
    const offered = this.openOffers(row.dispatch_id).some(
      (offer) => offer.device_id === row.requested_executor_device_id,
    );
    if (!offered) return null;
    const presence = this.presenceRow(row.requested_executor_device_id);
    if (presence?.connected && presence.ready) {
      const ceiling = row.created_at + DISPATCH_BUSY_COMPUTER_GRACE_MS;
      const online = presence.lastSeenAt + DEVICE_PRESENCE_STALE_AFTER_MS > now;
      if (!online || ceiling <= now) return null;
      return { until: Math.min(ceiling, now + DISPATCH_OFFER_WINDOW_MS), busy: true };
    }
    const until = Math.max(row.created_at + DISPATCH_RECONNECT_GRACE_MS, presenceGraceEndsAt(presence) ?? 0);
    if (until <= now) return null;
    return { until, busy: false };
  }

  protected selectedDeviceStayedBusy(row: DispatchRow, now: number): boolean {
    if (row.requested_target_mode !== "device" || !row.requested_executor_device_id) {
      return false;
    }
    const presence = this.presenceRow(row.requested_executor_device_id);
    return Boolean(
      presence?.connected &&
        presence.ready &&
        presence.lastSeenAt + DEVICE_PRESENCE_STALE_AFTER_MS > now,
    );
  }

  protected pushOffer(
    row: DispatchRow,
    deviceId: string,
    offerExpiresAt: number,
    preclaim?: { preclaimedForDeviceId: string; claimExpiresAt: number },
  ): void {
    const socket = this.connectedSocket(deviceId);
    if (!socket) return;
    this.send(socket, {
      type: "offer",
      dispatch: dispatchSummary(row),
      payloadJson: row.payload_json ?? "",
      payloadHash: row.payload_hash,
      offerExpiresAt,
      ...(preclaim
        ? {
            preclaimedForDeviceId: preclaim.preclaimedForDeviceId,
            claimExpiresAt: preclaim.claimExpiresAt,
          }
        : {}),
    });
  }

  protected async releaseGate(row: DispatchRow): Promise<void> {
    if (row.gate_held !== 1) return;
    if (this.dispatchRow(row.dispatch_id)?.gate_held !== 1) return;
    const handoff = await this.ctx.storage.get<CloudChatHandoff>(
      cloudChatHandoffKey(row.dispatch_id),
    );
    await this.release({
      turnId:
        handoff?.phase === "registered"
          ? handoff.authority.turnId
          : (handoff?.turnId ?? row.dispatch_id),
    });
    this.setGateHeld(row.dispatch_id, false);
    row.gate_held = 0;
  }

  protected failoverCandidates(
    row: Pick<
      DispatchRow,
      | "dispatch_id"
      | "kind"
      | "subject"
      | "ingress"
      | "requested_target_mode"
      | "requested_executor_device_id"
      | "requesting_device_id"
      | "required_capabilities"
      | "on_no_eligible_computer"
    >,
    snapshot: OwnerSnapshot,
    now: number,
  ): DevicePresenceState[] {
    if (!failsOverToDevices(row)) return [];
    const offered = this.ctx.storage.sql
      .exec<{ device_id: string }>(
        `SELECT device_id FROM dispatch_offers WHERE dispatch_id = ?`,
        row.dispatch_id,
      )
      .toArray()
      .map((offer) => offer.device_id)
      .filter((deviceId) => deviceId !== row.requested_executor_device_id);
    const skip = new Set([...offered, row.requested_executor_device_id]);
    const required = JSON.parse(row.required_capabilities) as ExecutionCapability[];
    const pick = snapshot.picked ?? snapshot.execution;
    const ranked: Array<{ presence: DevicePresenceState; rank: number[] }> = [];
    for (const device of snapshot.devices ?? []) {
      if (skip.has(device.deviceId)) continue;
      const presence = this.presenceRow(device.deviceId);
      if (!presence?.capabilities.includes("chat-failover")) continue;
      const own = isOwnSend(row, device.deviceId);
      if (
        !isEligibleDevice({
          presence,
          device,
          kind: row.kind as ExecutionKind,
          requiredCapabilities: required,
          now,
          staleAfterMs: DEVICE_PRESENCE_STALE_AFTER_MS,
          ownWork: own,
        })
      ) {
        continue;
      }
      ranked.push({
        presence,
        rank: [
          pickedRecency(device),
          own ? 1 : 0,
          runsExecutionOn(presence, pick) ? 1 : 0,
          presence.lastSeenAt,
        ],
      });
    }
    ranked.sort((a, b) => {
      for (let index = 0; index < a.rank.length; index += 1) {
        const order = b.rank[index]! - a.rank[index]!;
        if (order !== 0) return order;
      }
      return 0;
    });
    return ranked.map((entry) => entry.presence);
  }

  protected async offerFailover(
    row: DispatchRow,
    now: number,
    fallbackReason: string,
  ): Promise<DispatchRow | null> {
    if (!failsOverToDevices(row)) return null;
    const snapshot = await this.snapshot({ now }).catch(() => null);
    const next = snapshot ? this.failoverCandidates(row, snapshot, now)[0] : undefined;
    if (!next) return null;
    const deadline = now + DISPATCH_OFFER_WINDOW_MS;
    const reason = fallbackReason.startsWith(FAILOVER_REASON_PREFIX)
      ? fallbackReason
      : `${FAILOVER_REASON_PREFIX}${fallbackReason}`;
    const moved = await this.transitionDispatch(
      row,
      "offering",
      {
        executor_device_id: null,
        executor_presence_session_id: null,
        lease_expires_at: null,
        offer_deadline_at: deadline,
        fallback_reason: reason.slice(0, 200),
      },
      now,
      { notifyExecutor: false },
    );
    if (!moved.applied) return null;
    this.openOffer(row.dispatch_id, next, deadline, now);
    this.pushOffer(moved.row, next.deviceId, deadline);
    log("info", "dispatch_failover_offered", {
      dispatchId: row.dispatch_id,
      fromDeviceId: row.requested_executor_device_id,
      deviceId: next.deviceId,
      reason: fallbackReason,
    });
    await this.scheduleAlarm(now);
    return moved.row;
  }

  protected async resolveUnaccepted(
    row: DispatchRow,
    now: number,
    fallbackReason: string,
  ): Promise<DispatchRow> {
    if (row.state !== "offering" && row.state !== "computer_claimed") {
      return row;
    }
    this.withdrawOffers(row.dispatch_id, null, fallbackReason, now);
    const failedOver = await this.offerFailover(row, now, row.fallback_reason?.startsWith(FAILOVER_REASON_PREFIX) ? row.fallback_reason : fallbackReason);
    if (failedOver) return failedOver;
    if (row.on_no_eligible_computer === "cloud" && row.kind === "agent") {
      const snapshot = await this.snapshot({ now }).catch(() => null);
      if (snapshot && !snapshotAllowsCloudSandbox(snapshot)) {
        const refused = await this.transitionDispatch(
          row,
          "blocked",
          {
            executor_device_id: null,
            executor_presence_session_id: null,
            offer_deadline_at: null,
            lease_expires_at: null,
            payload_json: null,
            payload_expires_at: null,
            fallback_reason: "subscription-required",
            error_code: "SUBSCRIPTION_REQUIRED",
            error_message: CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE,
          },
          now,
        );
        if (refused.applied) await this.releaseGate(refused.row);
        return refused.row;
      }
    }
    if (row.on_no_eligible_computer === "cloud") {
      const committed = await this.transitionDispatch(
        row,
        "cloud_committed",
        {
          placement: "cloud",
          executor_device_id: null,
          executor_presence_session_id: null,
          offer_deadline_at: null,
          lease_expires_at: now + DISPATCH_ACCEPTED_LEASE_MS,
          fallback_reason: fallbackReason,
        },
        now,
      );
      return committed.applied
        ? await this.runCloudBranch(committed.row, now)
        : committed.row;
    }
    const explicitDevice = row.requested_target_mode === "device";
    const stayedBusy = explicitDevice && fallbackReason === "selected-device-busy";
    const ownWork = isOwnScheduledWork(row, row.requested_executor_device_id);
    const refusal = explicitDevice
      ? this.selectedDeviceRefusal({
          deviceId: row.requested_executor_device_id,
          now,
          ...(ownWork
            ? {}
            : await this.deviceRemoteExecution(
                row.requested_executor_device_id,
                now,
              ).then((state) => (state ? { remoteExecution: state } : {}))),
        })
      : null;
    const blocked = await this.transitionDispatch(
      row,
      "blocked",
      {
        executor_device_id: null,
        executor_presence_session_id: null,
        offer_deadline_at: null,
        lease_expires_at: null,
        payload_json: null,
        payload_expires_at: null,
        fallback_reason: refusal
          ? refusal.fallbackReason
          : explicitDevice
            ? stayedBusy
              ? "selected-device-busy"
              : "selected-device-unavailable"
            : "no-eligible-paired-computer",
        error_code: refusal
          ? refusal.errorCode
          : explicitDevice
            ? "SELECTED_DEVICE_UNAVAILABLE"
            : "COMPUTER_REQUIRED_UNAVAILABLE",
        error_message: refusal
          ? refusal.errorMessage
          : explicitDevice
            ? stayedBusy
              ? SELECTED_DEVICE_BUSY_MESSAGE
              : "The selected computer did not accept the request."
            : "This work requires your paired computer, but no eligible computer is reachable.",
      },
      now,
    );
    if (blocked.applied) await this.releaseGate(blocked.row);
    return blocked.row;
  }

  protected async submitSnapshot(
    expectedGeneration: string | undefined,
    now: number,
  ): Promise<
    | { ok: true; snapshot: OwnerSnapshot }
    | { ok: false; error: DispatchError["error"] }
  > {
    let snapshot: OwnerSnapshot;
    try {
      snapshot = await this.snapshot({ now });
      if (
        expectedGeneration &&
        expectedGeneration !== snapshot.ownerGeneration
      ) {
        snapshot = await this.snapshot({ refresh: true, now });
      }
    } catch (error) {
      const purged =
        error instanceof OwnerGateSnapshotError &&
        error.code === "owner_purged";
      log("error", "dispatch_snapshot_unavailable", {
        ownerId: this.ownerId(),
        message: error instanceof Error ? error.message : String(error),
      });
      return purged
        ? fail(
            "owner_purged",
            "This account's cloud data is no longer available.",
            false,
          )
        : fail(
            "internal",
            "Stella can't check your plan right now. Try again shortly.",
            true,
          );
    }
    if (expectedGeneration && expectedGeneration !== snapshot.ownerGeneration) {
      return fail(
        "generation_stale",
        "This cloud owner generation is no longer current.",
        false,
      );
    }
    if (snapshot.enforcement?.status === "suspended") {
      return fail(
        "owner_suspended",
        "This account can't use Stella's cloud right now.",
        false,
      );
    }
    if (!snapshot.writable) {
      return fail(
        "owner_purged",
        "This account's cloud data is being reset or deleted.",
        false,
      );
    }
    return { ok: true, snapshot };
  }

  protected async cancelCloudDispatch(
    row: DispatchRow,
    cancelRequestId: string,
    reason: string,
  ): Promise<boolean> {
    const body = {
      turnId: row.cloud_turn_id,
      cancelRequestId,
      ownerId: this.ownerId(),
      ownerGeneration: row.owner_generation,
      ...(row.kind === "agent" ? { attemptGeneration: 1 } : {}),
      ...(reason ? { reason } : {}),
    };
    try {
      if (row.kind === "chat") {
        const stub = this.env.ORCHESTRATOR_SESSIONS?.getByName(
          row.conversation_id,
        );
        if (stub) {
          const response = await withTimeout(
            stub.fetch("https://orchestrator-session/cancel", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
            CLOUD_CANCEL_TIMEOUT_MS,
            "Cloud chat cancel timed out.",
          );
          await response.body?.cancel().catch(() => undefined);
          return response.ok;
        }
      } else if (row.cloud_thread_id && row.cloud_turn_id) {
        const stopped = await cancelCloudAgentAttempt({
          env: this.env as unknown as Cloudflare.Env,
          conversationId: row.conversation_id,
          threadId: row.cloud_thread_id,
          ownerId: this.ownerId(),
          ownerGeneration: row.owner_generation,
          turnId: row.cloud_turn_id,
          attemptGeneration: 1,
          cancelRequestId,
          reason,
        });
        return stopped === "canceled";
      }
    } catch (error) {
      log("error", "dispatch_cloud_cancel_failed", {
        dispatchId: row.dispatch_id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return false;
  }

  /**
   * Ends a stopped dispatch whose start never got an answer. The stop is kept where the work would run, so it can't
   * begin any more; and if the start never arrived, no end would ever come from there.
   */
  protected async settleStoppedStart(row: DispatchRow, now: number): Promise<DispatchRow> {
    const ended = await this.transitionDispatch(
      row,
      "canceled",
      { payload_json: null, payload_expires_at: null, lease_expires_at: null },
      now,
    );
    if (ended.applied) await this.releaseGate(ended.row);
    return ended.row;
  }

  protected async handleExecutorFrame(
    socket: WebSocket,
    attachment: PresenceAttachment,
    frame: DevicePresenceDeviceFrame,
    now: number,
  ): Promise<void> {
    const dispatchId =
      "dispatchId" in frame && typeof frame.dispatchId === "string"
        ? frame.dispatchId.trim()
        : "";
    if (!dispatchId) {
      this.closeSocket(socket, DEVICE_PRESENCE_CLOSE.protocol, "bad_request");
      return;
    }
    const row = this.dispatchRow(dispatchId);
    if (!row && (frame.type === "complete" || frame.type === "return")) {
      const ended = await this.closedDispatch(dispatchId, attachment).catch(() => null);
      if (!ended) {
        this.send(socket, { type: "error", code: "unavailable", message: "Try again shortly.", retryable: true });
        return;
      }
      if (ended.ok) {
        this.send(socket, { type: "dispatch", dispatch: ended.response.dispatch });
        return;
      }
    }
    if (!row) {
      this.send(socket, {
        type: "error",
        code: "not_found",
        message: "Dispatch not found.",
        retryable: false,
      });
      return;
    }
    const deny = (code: string, message: string) =>
      this.send(socket, { type: "error", code, message, retryable: false });
    if (frame.type === "steer.ack") {
      if (row.executor_device_id === attachment.deviceId) {
        this.steerAcks.get(`${dispatchId}:${frame.messageId}`)?.(
          frame.delivered === true,
        );
      }
      return;
    }
    if (frame.type === "claim") {
      await this.handleClaim(socket, attachment, row, frame, now);
      return;
    }
    if (frame.type === "return") {
      await this.handleReturn(socket, attachment, row, frame, now);
      return;
    }
    if (
      row.executor_device_id !== attachment.deviceId ||
      row.executor_presence_session_id !== attachment.presenceSessionId
    ) {
      deny("forbidden", "This runtime session does not own the dispatch.");
      return;
    }
    if (frame.type === "release") {
      if (row.state !== "computer_claimed") {
        deny(
          "conflict",
          "A durably accepted execution cannot be released or rerouted.",
        );
        return;
      }
      const released = await this.transitionDispatch(
        row,
        "offering",
        {
          executor_device_id: null,
          executor_presence_session_id: null,
          lease_expires_at: null,
        },
        now,
        { notifyExecutor: false },
      );
      if (!released.applied) return;
      this.ctx.storage.sql.exec(
        `UPDATE dispatch_offers SET status = 'withdrawn', updated_at = ?
          WHERE dispatch_id = ? AND device_id = ?`,
        now,
        released.row.dispatch_id,
        attachment.deviceId,
      );
      await this.resolveUnaccepted(
        released.row,
        now,
        `computer-claim-released:${(frame.reason ?? "").slice(0, 160)}`,
      );
      return;
    }
    if (frame.type === "ack") {
      if (
        row.state === "computer_accepted" ||
        row.state === "computer_running" ||
        row.state === "reconciliation_required"
      ) {
        return;
      }
      if (
        row.state !== "computer_claimed" ||
        row.lease_expires_at === null ||
        row.lease_expires_at <= now
      ) {
        deny("conflict", "Claim expired before durable local acceptance.");
        return;
      }
      await this.transitionDispatch(
        row,
        "computer_accepted",
        {
          placement: "computer",
          payload_json: null,
          payload_expires_at: null,
          lease_expires_at: now + DISPATCH_ACCEPTED_LEASE_MS,
        },
        now,
      );
      return;
    }
    if (frame.type === "running") {
      if (frame.ack === true && row.state === "computer_claimed") {
        if (row.lease_expires_at === null || row.lease_expires_at <= now) {
          deny("conflict", "Claim expired before durable local acceptance.");
          return;
        }
        await this.transitionDispatch(
          row,
          row.cancel_request_id ? "cancel_pending" : "computer_running",
          {
            placement: "computer",
            payload_json: null,
            payload_expires_at: null,
            started_at: row.started_at ?? now,
            lease_expires_at: now + DISPATCH_ACCEPTED_LEASE_MS,
          },
          now,
        );
        if (row.started_at === null) {
          log("info", "dispatch_computer_started", {
            dispatchId: row.dispatch_id,
            ingress: row.ingress,
            sinceSubmitMs: now - row.created_at,
          });
        }
        return;
      }
      if (
        row.state !== "computer_accepted" &&
        row.state !== "computer_running" &&
        row.state !== "reconciliation_required"
      ) {
        deny("conflict", "Only an accepted computer execution can start.");
        return;
      }
      await this.transitionDispatch(
        row,
        row.cancel_request_id ? "cancel_pending" : "computer_running",
        {
          started_at: row.started_at ?? now,
          lease_expires_at: now + DISPATCH_ACCEPTED_LEASE_MS,
        },
        now,
      );
      if (row.started_at === null) {
        log("info", "dispatch_computer_started", {
          dispatchId: row.dispatch_id,
          ingress: row.ingress,
          sinceSubmitMs: now - row.created_at,
        });
      }
      return;
    }
    if (frame.type === "renew") {
      if (
        row.state !== "computer_accepted" &&
        row.state !== "computer_running" &&
        row.state !== "cancel_pending" &&
        row.state !== "reconciliation_required"
      ) {
        deny("conflict", "Execution is not renewable.");
        return;
      }
      const state: DispatchState =
        row.state === "reconciliation_required"
          ? row.cancel_request_id
            ? "cancel_pending"
            : row.started_at
              ? "computer_running"
              : "computer_accepted"
          : row.state;
      if (
        state === row.state &&
        row.lease_expires_at !== null &&
        row.lease_expires_at - now > DISPATCH_RENEW_WRITE_BELOW_MS
      ) {
        this.notifyExecutor(row);
        return;
      }
      await this.transitionDispatch(
        row,
        state,
        { lease_expires_at: now + DISPATCH_ACCEPTED_LEASE_MS },
        now,
      );
      return;
    }
    if (frame.type === "complete") {
      const outcome = frame.outcome;
      if (
        outcome !== "completed" &&
        outcome !== "failed" &&
        outcome !== "canceled"
      ) {
        deny("bad_request", "A completion needs a terminal outcome.");
        return;
      }
      if (isTerminalDispatchState(row.state)) {
        this.notifyExecutor(row);
        return;
      }
      if (
        row.state !== "computer_accepted" &&
        row.state !== "computer_running" &&
        row.state !== "cancel_pending" &&
        row.state !== "reconciliation_required"
      ) {
        deny(
          "conflict",
          "Execution is not owned by an accepted computer claim.",
        );
        return;
      }
      const terminal = await this.transitionDispatch(
        row,
        outcome,
        {
          result_json:
            typeof frame.resultJson === "string" ? frame.resultJson : null,
          payload_json: null,
          payload_expires_at: null,
          lease_expires_at: null,
          ...(frame.errorCode
            ? { error_code: frame.errorCode.slice(0, 128) }
            : {}),
          ...(frame.errorMessage
            ? { error_message: frame.errorMessage.slice(0, 1024) }
            : {}),
        },
        now,
      );
      if (terminal.applied) await this.releaseGate(terminal.row);
      await this.flushScheduledJobs("executor_complete", now, {
        alwaysScheduleAlarm: true,
      });
      return;
    }
    this.closeSocket(socket, DEVICE_PRESENCE_CLOSE.protocol, "bad_request");
  }

  protected async handleReturn(
    socket: WebSocket,
    attachment: PresenceAttachment,
    row: DispatchRow,
    frame: Extract<DevicePresenceDeviceFrame, { type: "return" }>,
    now: number,
    rechecked = false,
  ): Promise<void> {
    const answer = (current: DispatchRow) =>
      this.send(socket, { type: "dispatch", dispatch: dispatchSummary(current) });
    const deny = (code: string, message: string, retryable = false) =>
      this.send(socket, { type: "error", code, message, retryable });
    if (
      row.executor_device_id !== attachment.deviceId ||
      row.executor_presence_session_id !== attachment.presenceSessionId
    ) {
      const returned = this.ctx.storage.sql
        .exec(
          `SELECT 1 FROM dispatch_offers WHERE dispatch_id = ? AND device_id = ? AND status = 'returned'`,
          row.dispatch_id,
          attachment.deviceId,
        )
        .toArray()[0];
      if (returned) answer(row);
      else deny("forbidden", "This runtime session does not own the dispatch.");
      return;
    }
    if (isTerminalDispatchState(row.state)) {
      answer(row);
      return;
    }
    if (
      (row.state !== "computer_accepted" &&
        row.state !== "computer_running" &&
        row.state !== "reconciliation_required") ||
      row.cancel_request_id ||
      !failsOverToDevices(row) ||
      row.requested_executor_device_id === attachment.deviceId
    ) {
      deny("conflict", "Only a chat taken over for another computer can be handed back.");
      return;
    }
    const payloadJson = JSON.stringify(frame.payload ?? null);
    if (
      new TextEncoder().encode(payloadJson).byteLength > MAX_DISPATCH_PAYLOAD_BYTES ||
      (await sha256Hex(payloadJson)) !== row.payload_hash
    ) {
      deny("bad_request", "A handed-back chat must carry the payload it was accepted with.");
      return;
    }
    const snapshot = await this.snapshot({ now }).catch(() => null);
    if (!snapshot) {
      deny("unavailable", "The chat can't be handed back yet.", true);
      return;
    }
    const fresh = this.dispatchRow(row.dispatch_id);
    if (!fresh || fresh.revision !== row.revision) {
      if (fresh && !rechecked) await this.handleReturn(socket, attachment, fresh, frame, now, true);
      else deny("conflict", "The dispatch changed while it was handed back.", true);
      return;
    }
    const deviceId = row.requested_executor_device_id!;
    const ownWork = isOwnScheduledWork(row, deviceId);
    const kind = row.kind as ExecutionKind;
    const requiredCapabilities = JSON.parse(row.required_capabilities) as ExecutionCapability[];
    let target = this.eligibleDevices({
      snapshot,
      deviceIds: this.offerCandidateIds(row, snapshot),
      kind,
      requiredCapabilities,
      now,
      ...(ownWork ? { ownWorkOf: deviceId } : {}),
    })[0];
    let deadline = now + DISPATCH_OFFER_WINDOW_MS;
    if (!target) {
      const reconnecting = this.reconnectingDevice({
        snapshot,
        deviceId,
        kind,
        requiredCapabilities,
        now,
        ownWork,
      });
      if (reconnecting) {
        target = reconnecting;
        deadline = Math.max(now + DISPATCH_RECONNECT_GRACE_MS, presenceGraceEndsAt(reconnecting) ?? 0);
      }
    }
    const moved = await this.transitionDispatch(
      row,
      "offering",
      {
        placement: null,
        executor_device_id: null,
        executor_presence_session_id: null,
        lease_expires_at: null,
        started_at: null,
        offer_deadline_at: target ? deadline : now,
        payload_json: payloadJson,
        payload_expires_at: now + DISPATCH_PAYLOAD_TTL_MS,
        fallback_reason: HANDED_BACK_REASON,
      },
      now,
      { notifyExecutor: false },
    );
    if (!moved.applied) {
      answer(moved.row);
      return;
    }
    this.ctx.storage.sql.exec(
      `UPDATE dispatch_offers SET status = 'returned', updated_at = ?
        WHERE dispatch_id = ? AND device_id = ?`,
      now,
      row.dispatch_id,
      attachment.deviceId,
    );
    log("info", "dispatch_handed_back", {
      dispatchId: row.dispatch_id,
      fromDeviceId: attachment.deviceId,
      deviceId,
      offered: Boolean(target),
      ...(frame.reason ? { reason: frame.reason.slice(0, 160) } : {}),
    });
    let current = moved.row;
    if (target) {
      this.openOffer(row.dispatch_id, target, deadline, now);
      this.pushOffer(current, deviceId, deadline);
    } else {
      current = await this.resolveUnaccepted(current, now, "selected-device-unavailable");
    }
    answer(current);
    await this.scheduleAlarm(now);
  }

  protected async handleClaim(
    socket: WebSocket,
    attachment: PresenceAttachment,
    row: DispatchRow,
    frame: Extract<DevicePresenceDeviceFrame, { type: "claim" }>,
    now: number,
  ): Promise<void> {
    const claimRequestId =
      typeof frame.claimRequestId === "string"
        ? frame.claimRequestId.trim().slice(0, 128)
        : "";
    if (!claimRequestId) {
      this.closeSocket(socket, DEVICE_PRESENCE_CLOSE.protocol, "bad_request");
      return;
    }
    const sameClaim =
      row.state === "computer_claimed" &&
      row.executor_device_id === attachment.deviceId &&
      row.executor_presence_session_id === attachment.presenceSessionId &&
      row.cancel_request_id === null;
    if (sameClaim) {
      this.send(socket, {
        type: "claimed",
        dispatchId: row.dispatch_id,
        claimExpiresAt: row.lease_expires_at ?? now,
        replayed: true,
      });
      return;
    }
    if (
      row.state !== "offering" ||
      row.offer_deadline_at === null ||
      row.offer_deadline_at <= now
    ) {
      this.send(socket, {
        type: "error",
        code: "conflict",
        message: "Execution offer is no longer claimable.",
        retryable: false,
      });
      return;
    }
    const offered = this.openOffers(row.dispatch_id).some(
      (offer) =>
        offer.device_id === attachment.deviceId &&
        offer.presence_session_id === attachment.presenceSessionId,
    );
    if (!offered) {
      this.send(socket, {
        type: "error",
        code: "forbidden",
        message: "This runtime session was not offered the execution.",
        retryable: false,
      });
      return;
    }
    const device = readDeviceRegistration(
      this.ownerStore().context(null, now).db,
      attachment.deviceId,
    );
    const presence = this.presenceRow(attachment.deviceId);
    const required = JSON.parse(
      row.required_capabilities,
    ) as ExecutionCapability[];
    const ownWork =
      isOwnScheduledWork(row, attachment.deviceId) ||
      (failsOverToDevices(row) && isOwnSend(row, attachment.deviceId));
    if (
      !isEligibleDevice({
        presence,
        device: device ?? undefined,
        kind: row.kind as ExecutionKind,
        requiredCapabilities: required,
        now,
        staleAfterMs: DEVICE_PRESENCE_STALE_AFTER_MS,
        ownWork,
      })
    ) {
      this.send(socket, {
        type: "error",
        code: "conflict",
        message: "This runtime is no longer eligible for the execution.",
        retryable: false,
      });
      return;
    }
    const startRefusal = this.claimScheduledStart(row);
    if (startRefusal) {
      this.send(socket, {
        type: "error",
        code: "conflict",
        message: startRefusal,
        retryable: false,
      });
      await this.cancelDispatch({
        dispatchId: row.dispatch_id,
        cancelRequestId: `start-revoked:${row.dispatch_id}`,
        reason: startRefusal,
        onlyUnaccepted: true,
        now,
      });
      return;
    }
    const claimExpiresAt = now + DISPATCH_CLAIM_LEASE_MS;
    const claimed = await this.transitionDispatch(
      row,
      "computer_claimed",
      {
        executor_device_id: attachment.deviceId,
        executor_presence_session_id: attachment.presenceSessionId ?? "",
        lease_expires_at: claimExpiresAt,
      },
      now,
      { notifyExecutor: false },
    );
    if (!claimed.applied) {
      this.send(socket, {
        type: "error",
        code: "conflict",
        message: "Execution offer is no longer claimable.",
        retryable: false,
      });
      return;
    }
    this.ctx.storage.sql.exec(
      `UPDATE dispatch_offers SET status = 'claimed', updated_at = ?
        WHERE dispatch_id = ? AND device_id = ?`,
      now,
      row.dispatch_id,
      attachment.deviceId,
    );
    this.withdrawOffers(row.dispatch_id, attachment.deviceId, "claimed", now);
    log("info", "dispatch_computer_claimed", {
      dispatchId: row.dispatch_id,
      ingress: row.ingress,
      sinceSubmitMs: now - row.created_at,
    });
    this.send(socket, {
      type: "claimed",
      dispatchId: row.dispatch_id,
      claimExpiresAt,
      replayed: false,
    });
    await this.scheduleAlarm(now);
  }

  private alarmBackoffCache: AlarmBackoffBySource | undefined = undefined;
  private alarmHotStreakCache: AlarmHotStreakBySource | undefined = undefined;
  private alarmRecentFiresCache: number[] | undefined = undefined;
  private cachedAlarmAt: number | null | undefined = undefined;
  private dispatchDeadlinesCache: Array<[string, number]> | undefined = undefined;
  protected pendingMemoryPolicyCache: boolean | undefined = undefined;
  protected pendingFenceBarrierCache: boolean | undefined = undefined;

  protected invalidateCachedAlarm(): void {
    this.cachedAlarmAt = undefined;
  }

  protected invalidateDispatchDeadlines(): void {
    this.dispatchDeadlinesCache = undefined;
  }

  protected override invalidateAlarmAndPendingCaches(): void {
    this.cachedAlarmAt = undefined;
    this.alarmBackoffCache = undefined;
    this.alarmHotStreakCache = undefined;
    this.alarmRecentFiresCache = undefined;
    this.pendingMemoryPolicyCache = undefined;
    this.pendingFenceBarrierCache = undefined;
  }

  protected readDispatchDeadlines(): Array<[string, number]> {
    if (this.dispatchDeadlinesCache !== undefined) {
      return this.dispatchDeadlinesCache;
    }
    // Scalar subqueries rather than a compound SELECT, whose term limit Durable Object SQLite enforces.
    const rows = this.ctx.storage.sql
      .exec<Record<string, number | null>>(
        `SELECT
           (SELECT MIN(offer_deadline_at) FROM dispatches
              WHERE state = 'offering' AND offer_deadline_at IS NOT NULL) AS offer,
           (SELECT MIN(lease_expires_at) FROM dispatches
              WHERE state = 'computer_claimed' AND lease_expires_at IS NOT NULL) AS claimed,
           (SELECT MIN(lease_expires_at) FROM dispatches
              WHERE state = 'computer_accepted' AND lease_expires_at IS NOT NULL) AS accepted,
           (SELECT MIN(lease_expires_at) FROM dispatches
              WHERE state = 'computer_running' AND lease_expires_at IS NOT NULL) AS running,
           (SELECT MIN(lease_expires_at) FROM dispatches
              WHERE state = 'cloud_committed' AND lease_expires_at IS NOT NULL) AS committed,
           (SELECT MIN(lease_expires_at) FROM dispatches
              WHERE state = 'cancel_pending' AND lease_expires_at IS NOT NULL) AS canceling,
           (SELECT MIN(lease_expires_at) FROM dispatches
              WHERE state = 'reconciliation_required' AND lease_expires_at IS NOT NULL) AS reconciling,
           (SELECT MIN(cloud_retry_at) FROM dispatches
              WHERE state IN ('cloud_committed', 'cancel_pending') AND cloud_retry_at IS NOT NULL) AS retry,
           (SELECT MIN(payload_expires_at) FROM dispatches
              WHERE payload_json IS NOT NULL AND payload_expires_at IS NOT NULL) AS payload`,
      )
      .toArray()[0];
    const result: Array<[string, number]> = [];
    for (const [column, at] of Object.entries(rows ?? {})) {
      if (typeof at === "number" && Number.isFinite(at)) {
        result.push([`dispatch_${column}`, at]);
      }
    }
    this.dispatchDeadlinesCache = result;
    return result;
  }

  private devicesListWatchers(): {
    watched: boolean;
    sessions: Set<string>;
    hasUnknownSession: boolean;
  } {
    const empty = { watched: false, sessions: new Set<string>(), hasUnknownSession: false };
    const liveSockets = this.ownerStore().liveSockets();
    if (liveSockets.length === 0) return empty;
    this.ownerStore().ensureSchema();
    const watchingConns = new Set(
      this.ctx.storage.sql
        .exec<{ conn_id: string }>(
          "SELECT DISTINCT conn_id FROM owner_live_subs WHERE view = 'devices.list'",
        )
        .toArray()
        .map((row) => row.conn_id),
    );
    if (watchingConns.size === 0) return empty;
    const sessions = new Set<string>();
    let watched = false;
    let hasUnknownSession = false;
    for (const socket of liveSockets) {
      let raw: unknown;
      try {
        raw = socket.deserializeAttachment();
      } catch {
        continue;
      }
      if (!raw || typeof raw !== "object") continue;
      const att = raw as { kind?: unknown; connId?: unknown; caller?: { sessionId?: unknown } };
      if (att.kind !== "live" || typeof att.connId !== "string") continue;
      if (!watchingConns.has(att.connId)) continue;
      watched = true;
      const sid = typeof att.caller?.sessionId === "string" ? att.caller.sessionId : "";
      if (sid) sessions.add(sid);
      else hasUnknownSession = true;
    }
    return { watched, sessions, hasUnknownSession };
  }

  private async kvGet<T>(key: string): Promise<T | undefined> {
    if (this.ctx.storage.kv) return this.ctx.storage.kv.get<T>(key);
    return await this.ctx.storage.get<T>(key);
  }

  private async kvPut(key: string, value: unknown): Promise<void> {
    if (this.ctx.storage.kv) this.ctx.storage.kv.put(key, value);
    else await this.ctx.storage.put(key, value);
  }

  private async kvDelete(keys: string[]): Promise<void> {
    if (this.ctx.storage.kv) {
      for (const key of keys) this.ctx.storage.kv.delete(key);
    } else {
      await this.ctx.storage.delete(keys);
    }
  }

  private async loadAlarmBackoff(now: number): Promise<AlarmBackoffBySource> {
    if (this.alarmBackoffCache === undefined) {
      const [stored, legacy] = await Promise.all([
        this.kvGet<unknown>(ALARM_BACKOFF_BY_SOURCE_KEY),
        this.kvGet<unknown>(ALARM_BACKOFF_KEY),
      ]);
      if (legacy !== undefined) {
        await this.kvDelete([ALARM_BACKOFF_KEY]);
      }
      const parsed: AlarmBackoffBySource = {};
      if (
        stored &&
        typeof stored === "object" &&
        !Array.isArray(stored) &&
        !Array.isArray((stored as { sources?: unknown }).sources)
      ) {
        for (const [source, until] of Object.entries(stored)) {
          if (typeof until === "number" && Number.isFinite(until) && until > now) {
            parsed[source] = until;
          }
        }
      }
      this.alarmBackoffCache = parsed;
      return parsed;
    }
    const active: AlarmBackoffBySource = {};
    for (const [source, until] of Object.entries(this.alarmBackoffCache)) {
      if (until > now) active[source] = until;
    }
    this.alarmBackoffCache = active;
    return active;
  }

  private async loadAlarmHotStreak(): Promise<{
    streaks: AlarmHotStreakBySource;
    hadStoredValue: boolean;
  }> {
    if (this.alarmHotStreakCache === undefined) {
      const [stored, legacy] = await Promise.all([
        this.kvGet<unknown>(ALARM_HOT_STREAK_BY_SOURCE_KEY),
        this.kvGet<unknown>(ALARM_HOT_STREAK_KEY),
      ]);
      if (legacy !== undefined) {
        await this.kvDelete([ALARM_HOT_STREAK_KEY]);
      }
      const parsed: AlarmHotStreakBySource = {};
      if (stored && typeof stored === "object" && !Array.isArray(stored)) {
        for (const [source, count] of Object.entries(stored)) {
          if (typeof count === "number" && Number.isFinite(count) && count > 0) {
            parsed[source] = count;
          }
        }
      }
      this.alarmHotStreakCache = parsed;
      return { streaks: parsed, hadStoredValue: stored !== undefined };
    }
    return {
      streaks: this.alarmHotStreakCache,
      hadStoredValue: Object.keys(this.alarmHotStreakCache).length > 0,
    };
  }

  private async loadAlarmRecentFires(now: number): Promise<number[]> {
    if (this.alarmRecentFiresCache === undefined) {
      const stored = await this.kvGet<number[]>(ALARM_RECENT_FIRES_KEY);
      this.alarmRecentFiresCache = Array.isArray(stored)
        ? stored.filter((t) => typeof t === "number" && Number.isFinite(t))
        : [];
    }
    const cutoff = now - ALARM_WINDOW_MS;
    if (
      this.alarmRecentFiresCache.length > 0 &&
      this.alarmRecentFiresCache[0]! <= cutoff
    ) {
      this.alarmRecentFiresCache = this.alarmRecentFiresCache.filter(
        (t) => t > cutoff,
      );
    }
    return this.alarmRecentFiresCache;
  }

  /** A legacy `owner_store` hold longer than every owner source's own was written by the old code, and holds every kind. */
  private legacyOwnerHold(backoff: AlarmBackoffBySource, now: number): number {
    const legacy = backoff[LEGACY_OWNER_STORE_SOURCE];
    if (legacy === undefined || legacy <= now) return Number.NEGATIVE_INFINITY;
    for (const [source, until] of Object.entries(backoff)) {
      if (isOwnerSource(source) && until >= legacy) return Number.NEGATIVE_INFINITY;
    }
    return legacy;
  }

  /** A legacy `owner_store` streak with no owner source streaks beside it was written by the old code. */
  private legacyOwnerStreak(streaks: AlarmHotStreakBySource): number {
    const legacy = streaks[LEGACY_OWNER_STORE_SOURCE];
    if (legacy === undefined) return 0;
    for (const source of Object.keys(streaks)) {
      if (isOwnerSource(source)) return 0;
    }
    return legacy;
  }

  private syncJobHolds(backoff: AlarmBackoffBySource, now: number): void {
    const kinds = new Map<string, number>();
    for (const [source, until] of Object.entries(backoff)) {
      if (until > now && source.startsWith(OWNER_JOB_SOURCE_PREFIX)) {
        kinds.set(source.slice(OWNER_JOB_SOURCE_PREFIX.length), until);
      }
    }
    this.ownerStore().holdJobKinds(kinds, this.legacyOwnerHold(backoff, now));
  }

  protected override async loadJobHolds(now: number): Promise<void> {
    this.syncJobHolds(await this.loadAlarmBackoff(now), now);
  }

  private alarmWindowFloor(now: number, recentFires: number[]): number {
    const count = recentFires.length;
    if (count < ALARM_WINDOW_SOFT_LIMIT) return Number.NEGATIVE_INFINITY;
    if (count >= ALARM_WINDOW_HARD_LIMIT) {
      const oldest = recentFires[0] ?? now;
      const waitForWindow = oldest + ALARM_WINDOW_MS;
      return Math.min(
        now + ALARM_MAX_BACKOFF_MS,
        Math.max(waitForWindow, now + 15_000),
      );
    }
    const over = count - ALARM_WINDOW_SOFT_LIMIT + 1;
    return (
      now +
      Math.min(ALARM_MAX_BACKOFF_MS, ALARM_MIN_DELAY_MS * 2 ** (over + 2))
    );
  }

  protected async armSoonDrainBackstop(at: number): Promise<void> {
    const now = Date.now();
    const guardedAt = Math.max(now + ALARM_MIN_DELAY_MS, at);
    if (this.cachedAlarmAt === undefined) {
      this.cachedAlarmAt = await this.ctx.storage.getAlarm();
    }
    const existing = this.cachedAlarmAt;
    if (this.conversationCalls.waiting || (existing !== null && existing <= guardedAt)) return;
    try {
      await this.ctx.storage.setAlarm(guardedAt);
      this.cachedAlarmAt = guardedAt;
    } catch {
      this.cachedAlarmAt = undefined;
    }
  }

  protected async scheduleAlarm(
    now: number,
    options: {
      preserveExisting?: boolean;
      afterAlarm?: boolean;
    } = {},
  ): Promise<void> {
    this.ensureSchema();
    const deadlines: Array<[string, number]> = [];
    const add = (source: string, at: number | null | undefined) => {
      if (typeof at === "number" && Number.isFinite(at)) {
        deadlines.push([source, at]);
      }
    };
    if (this.pendingMemoryPolicyCache === undefined) {
      this.pendingMemoryPolicyCache = await this.memoryPolicy().pending();
    }
    if (this.pendingMemoryPolicyCache) add("memory_policy", now + 5_000);
    if (this.pendingFenceBarrierCache === undefined) {
      this.pendingFenceBarrierCache = Boolean(
        await this.modelGrants().pendingFenceBarrier(),
      );
    }
    if (this.pendingFenceBarrierCache) {
      add("grant_fence_barrier", now + 5_000);
    }
    const handledAt = options.afterAlarm ? now : undefined;
    const addSocket = (source: string, at: number) => {
      if (handledAt !== undefined && at <= handledAt) return;
      add(source, at);
    };
    const ownerDeadlines = this.ownerStore().nextDeadlines();
    add(OWNER_LIVE_SOURCE, ownerDeadlines.live);
    for (const [kind, at] of ownerDeadlines.kinds) {
      add(OWNER_JOB_SOURCE_PREFIX + kind, at);
    }
    const watchers = this.devicesListWatchers();
    const watched = watchers.watched;
    for (const socket of this.sockets()) {
      const attachment = this.attachment(socket);
      if (!attachment) continue;
      addSocket("presence_auth", attachment.authExpiresAtMs);
      if (attachment.phase !== "connected") {
        addSocket(
          "presence_handshake",
          attachment.lastSeenAtMs + DEVICE_PRESENCE_STALE_AFTER_MS,
        );
      } else if (watched) {
        let externalWatcher = watchers.hasUnknownSession || !attachment.sessionId;
        if (!externalWatcher) {
          for (const sid of watchers.sessions) {
            if (sid !== attachment.sessionId) {
              externalWatcher = true;
              break;
            }
          }
        }
        if (externalWatcher) {
          const lastSeen = this.lastSeenAt(socket, attachment);
          const staleAt = lastSeen + DEVICE_PRESENCE_STALE_AFTER_MS;
          const watchAt =
            staleAt <= now
              ? staleAt
              : Math.ceil(
                  (lastSeen + PRESENCE_STALE_WATCH_INTERVAL_MS) /
                    PRESENCE_STALE_BUCKET_MS,
                ) * PRESENCE_STALE_BUCKET_MS;
          addSocket("presence_stale", watchAt);
        }
      }
    }
    if (watched) {
      const graceAt = this.earliestReconnectGrace(now);
      if (graceAt !== null) {
        addSocket("presence_grace", graceAt);
      }
    }
    for (const [source, at] of this.readDispatchDeadlines()) {
      add(source, at);
    }
    const sourceDeadlines = new Map<string, number>();
    for (const [source, at] of deadlines) {
      const prev = sourceDeadlines.get(source);
      if (prev === undefined || at < prev) {
        sourceDeadlines.set(source, at);
      }
    }
    const [backoff, loadedRecentFires] = await Promise.all([
      this.loadAlarmBackoff(now),
      this.loadAlarmRecentFires(now),
    ]);
    let recentFires = loadedRecentFires;
    this.syncJobHolds(backoff, now);
    const legacyHold = this.legacyOwnerHold(backoff, now);
    const heldUntil = new Map<string, number>();
    const effectiveDeadlines = new Map<string, number>();
    for (const [source, rawAt] of sourceDeadlines) {
      const held = Math.max(
        backoff[source] ?? Number.NEGATIVE_INFINITY,
        isOwnerSource(source) ? legacyHold : Number.NEGATIVE_INFINITY,
      );
      if (held > now) heldUntil.set(source, held);
      effectiveDeadlines.set(source, held > now ? Math.max(rawAt, held) : rawAt);
    }
    if (this.cachedAlarmAt === undefined || options.afterAlarm) {
      this.cachedAlarmAt = await this.ctx.storage.getAlarm();
    }
    const existingAlarm = this.cachedAlarmAt;
    if (options.afterAlarm) {
      recentFires = [...recentFires, now];
      this.alarmRecentFiresCache = recentFires;
      await this.kvPut(ALARM_RECENT_FIRES_KEY, recentFires);
      const { streaks: storedStreaks, hadStoredValue: hadStoredStreaks } =
        await this.loadAlarmHotStreak();
      const outcomes = this.ownerStore().takeJobOutcomes();
      let anyWork = false;
      for (const outcome of outcomes.values()) anyWork ||= outcome !== "loop";
      const legacyStreak = this.legacyOwnerStreak(storedStreaks);
      let objectLoop = false;
      const nextStreaks: AlarmHotStreakBySource = {};
      const nextBackoff: AlarmBackoffBySource = {};
      for (const [source, until] of Object.entries(backoff)) {
        if (until > now) nextBackoff[source] = until;
      }
      const windowFloor = this.alarmWindowFloor(now, recentFires);
      const loggedSources: string[] = [];
      let maxLoggedBackoffMs = 0;
      let maxLoggedStreak = 0;
      let shouldLogHotLoop = false;
      for (const [source, effectiveAt] of effectiveDeadlines) {
        const isBackground = BACKGROUND_ALARM_SOURCES.has(source);
        const isHot = effectiveAt - now < ALARM_HOT_REARM_MS;
        const kind = source.startsWith(OWNER_JOB_SOURCE_PREFIX)
          ? source.slice(OWNER_JOB_SOURCE_PREFIX.length)
          : null;
        if (kind !== null && isHot && outcomes.get(kind) === "done") {
          // Its runs finished without bringing the kind back soon: separate jobs coming due close
          // together (one check per finished helper, say), not one job coming back.
          continue;
        }
        if (kind !== null && isHot && outcomes.get(kind) === "progress") {
          // It wrote rows or moved its payload cursor: a paging job moving on, not a loop. It keeps
          // the alarm's 1 s minimum gap as its pace until it has paged for a long time in a row.
          const runs = (storedStreaks[OWNER_PAGING_PREFIX + kind] ?? 0) + 1;
          nextStreaks[OWNER_PAGING_PREFIX + kind] = runs;
          if (runs >= OWNER_JOB_PAGING_LIMIT) {
            const until = now + OWNER_JOB_PAGING_SLOW_MS;
            effectiveDeadlines.set(source, Math.max(effectiveAt, until));
            nextBackoff[source] = Math.max(nextBackoff[source] ?? 0, until);
            if (runs % OWNER_JOB_PAGING_LIMIT === 0) {
              log("warn", "owner_job_paging", {
                ownerId: this.ownerId(),
                kind,
                runs,
                stepMs: OWNER_JOB_PAGING_SLOW_MS,
              });
            }
          }
          continue;
        }
        const heldTill = heldUntil.get(source);
        if (kind !== null && heldTill !== undefined && heldTill > now && !outcomes.has(kind)) {
          // Held and not run on this wake: its streak and paging count stay as they are, even when
          // the hold ends within the hot limit, so a slowed or backed-off kind is not reset.
          const kept = storedStreaks[source];
          if (kept !== undefined) nextStreaks[source] = kept;
          const pages = storedStreaks[OWNER_PAGING_PREFIX + kind];
          if (pages !== undefined) nextStreaks[OWNER_PAGING_PREFIX + kind] = pages;
          continue;
        }
        if (!isHot) {
          // Held back, not quiet: keep the streak so a looping kind that wakes again backs off
          // further, and the paging count so a slowed paging kind stays slowed.
          const held = heldUntil.get(source);
          if (held !== undefined && held > now) {
            const kept = storedStreaks[source];
            if (kept !== undefined) nextStreaks[source] = kept;
            const pages = kind !== null ? storedStreaks[OWNER_PAGING_PREFIX + kind] : undefined;
            if (pages !== undefined) nextStreaks[OWNER_PAGING_PREFIX + kind!] = pages;
          }
        }
        let streakOver = 0;
        let sourceStreak = 0;
        if (isHot) {
          sourceStreak =
            (storedStreaks[source] ?? (isOwnerSource(source) ? legacyStreak : 0)) + 1;
          nextStreaks[source] = sourceStreak;
          const limit = isBackground
            ? ALARM_HOT_STREAK_LIMIT
            : ALARM_URGENT_HOT_STREAK_LIMIT;
          streakOver = Math.max(0, sourceStreak - limit);
        }
        const streakUntil =
          streakOver > 0
            ? now +
              Math.min(
                ALARM_MAX_BACKOFF_MS,
                ALARM_MIN_DELAY_MS * 2 ** streakOver,
              )
            : Number.NEGATIVE_INFINITY;
        const sourceWindowFloor = isBackground
          ? windowFloor
          : Number.NEGATIVE_INFINITY;
        const sourceBackoffUntil = Math.max(streakUntil, sourceWindowFloor);
        if (sourceBackoffUntil > now && effectiveAt <= sourceBackoffUntil) {
          effectiveDeadlines.set(source, Math.max(effectiveAt, sourceBackoffUntil));
          nextBackoff[source] = Math.max(
            nextBackoff[source] ?? 0,
            sourceBackoffUntil,
          );
          loggedSources.push(source);
          maxLoggedBackoffMs = Math.max(
            maxLoggedBackoffMs,
            sourceBackoffUntil - now,
          );
          maxLoggedStreak = Math.max(maxLoggedStreak, sourceStreak);
          if (
            (streakOver > 0 && (streakOver & (streakOver - 1)) === 0) ||
            (isBackground && recentFires.length === ALARM_WINDOW_HARD_LIMIT)
          ) {
            shouldLogHotLoop = true;
          }
        }
      }
      // The whole object: something due again within the hot limit, wake after wake, with no owner
      // job making progress or finishing means several kinds spin together. Hold those due soon.
      let soonest = Number.POSITIVE_INFINITY;
      for (const at of effectiveDeadlines.values()) soonest = Math.min(soonest, at);
      if (!anyWork && soonest - now < ALARM_HOT_REARM_MS) {
        const objectStreak = (storedStreaks[OWNER_WAKE_SOURCE] ?? 0) + 1;
        nextStreaks[OWNER_WAKE_SOURCE] = objectStreak;
        const over = objectStreak - ALARM_OBJECT_HOT_STREAK_LIMIT;
        if (over > 0) {
          const until =
            now + Math.min(ALARM_MAX_BACKOFF_MS, ALARM_MIN_DELAY_MS * 2 ** over);
          let held = false;
          for (const [source, effectiveAt] of effectiveDeadlines) {
            if (!isOwnerSource(source) || effectiveAt - now >= ALARM_HOT_REARM_MS) continue;
            held = true;
            effectiveDeadlines.set(source, Math.max(effectiveAt, until));
            nextBackoff[source] = Math.max(nextBackoff[source] ?? 0, until);
            if (!loggedSources.includes(source)) loggedSources.push(source);
          }
          if (held) {
            maxLoggedBackoffMs = Math.max(maxLoggedBackoffMs, until - now);
            maxLoggedStreak = Math.max(maxLoggedStreak, objectStreak);
            if ((over & (over - 1)) === 0) {
              shouldLogHotLoop = true;
              objectLoop = true;
            }
          }
        }
      }
      // Mirror the owner sources under the legacy name, so a rollback keeps holding what is held.
      let ownerHold = legacyHold;
      let ownerStreak = 0;
      for (const [source, until] of Object.entries(nextBackoff)) {
        if (isOwnerSource(source)) ownerHold = Math.max(ownerHold, until);
      }
      for (const [source, streak] of Object.entries(nextStreaks)) {
        if (isOwnerSource(source)) ownerStreak = Math.max(ownerStreak, streak);
      }
      if (ownerHold > now) nextBackoff[LEGACY_OWNER_STORE_SOURCE] = ownerHold;
      else delete nextBackoff[LEGACY_OWNER_STORE_SOURCE];
      if (ownerStreak > 0) nextStreaks[LEGACY_OWNER_STORE_SOURCE] = ownerStreak;
      if (Object.keys(nextStreaks).length > 0) {
        await this.kvPut(ALARM_HOT_STREAK_BY_SOURCE_KEY, nextStreaks);
      } else if (hadStoredStreaks) {
        await this.kvDelete([ALARM_HOT_STREAK_BY_SOURCE_KEY]);
      }
      this.alarmHotStreakCache = nextStreaks;
      if (Object.keys(nextBackoff).length > 0) {
        await this.kvPut(ALARM_BACKOFF_BY_SOURCE_KEY, nextBackoff);
      } else {
        await this.kvDelete([ALARM_BACKOFF_BY_SOURCE_KEY]);
      }
      this.alarmBackoffCache = nextBackoff;
      this.syncJobHolds(nextBackoff, now);
      if (shouldLogHotLoop && loggedSources.length > 0) {
        log("error", "owner_alarm_hot_loop", {
          ownerId: this.ownerId(),
          streak: maxLoggedStreak,
          recentFires: recentFires.length,
          backoffMs: maxLoggedBackoffMs,
          sources: loggedSources,
          ...(objectLoop ? { scope: "object" } : {}),
        });
      }
    } else {
      const windowFloor = this.alarmWindowFloor(now, recentFires);
      if (windowFloor > now) {
        for (const [source, effectiveAt] of effectiveDeadlines) {
          if (
            BACKGROUND_ALARM_SOURCES.has(source) &&
            windowFloor > effectiveAt
          ) {
            effectiveDeadlines.set(source, windowFloor);
          }
        }
      }
    }
    let next = Number.POSITIVE_INFINITY;
    for (const effectiveAt of effectiveDeadlines.values()) {
      next = Math.min(next, effectiveAt);
    }
    if (options.preserveExisting === true && existingAlarm !== null) {
      next = Math.min(next, existingAlarm);
    }
    // The pending conversation batch already armed the next alarm. Don't
    // delete it or move it behind a housekeeping/backoff deadline.
    if (this.conversationCalls.waiting) return;
    if (!Number.isFinite(next)) {
      if (existingAlarm !== null) {
        try {
          await this.ctx.storage.deleteAlarm();
          this.cachedAlarmAt = null;
        } catch {
          this.cachedAlarmAt = undefined;
        }
      }
      return;
    }
    const at = Math.max(now + ALARM_MIN_DELAY_MS, next);
    if (
      existingAlarm === at ||
      (existingAlarm !== null && existingAlarm > now && existingAlarm === next)
    ) {
      return;
    }
    if (
      !options.afterAlarm &&
      existingAlarm !== null &&
      existingAlarm > now &&
      at > existingAlarm &&
      at - existingAlarm < ALARM_PUSH_FORWARD_MIN_MS
    ) {
      return;
    }
    try {
      await this.ctx.storage.setAlarm(at);
      this.cachedAlarmAt = at;
    } catch {
      this.cachedAlarmAt = undefined;
    }
  }

  protected async expireDispatches(now: number): Promise<void> {
    const deadlines = this.readDispatchDeadlines();
    if (!deadlines.some(([, at]) => at <= now)) return;
    const expired = this.ctx.storage.sql
      .exec<DispatchRow>(
        `SELECT * FROM dispatches
          WHERE (state = 'offering' AND offer_deadline_at IS NOT NULL
                 AND offer_deadline_at <= ?)
             OR (state IN ('cloud_committed', 'cancel_pending') AND cloud_retry_at IS NOT NULL
                 AND cloud_retry_at <= ?)
             OR (state IN ('computer_claimed', 'computer_accepted',
                           'computer_running', 'cloud_committed',
                           'cancel_pending', 'reconciliation_required')
                 AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
             OR (payload_json IS NOT NULL AND payload_expires_at IS NOT NULL
                 AND payload_expires_at <= ?)
          ORDER BY updated_at ASC
          LIMIT 64`,
        now,
        now,
        now,
        now,
      )
      .toArray();
    for (const row of expired) {
      const offerLapsed =
        row.state === "offering" &&
        row.offer_deadline_at !== null &&
        row.offer_deadline_at <= now;
      const leaseLapsed =
        row.lease_expires_at !== null && row.lease_expires_at <= now;
      if (offerLapsed) {
        const wait = this.selectedDeviceWait(row, now);
        if (wait !== null) {
          const moved = await this.transitionDispatch(
            row,
            "offering",
            { offer_deadline_at: wait.until },
            now,
            { notifyExecutor: false },
          );
          const deviceId = row.requested_executor_device_id!;
          const presence = wait.busy ? this.presenceRow(deviceId) : undefined;
          if (moved.applied && presence) {
            this.openOffer(row.dispatch_id, presence, wait.until, now);
            this.pushOffer(moved.row, deviceId, wait.until);
          }
          log("info", wait.busy ? "dispatch_offer_awaits_busy_computer" : "dispatch_offer_awaits_reconnect", {
            dispatchId: row.dispatch_id,
            deviceId,
            ...(wait.busy ? { sinceSubmitMs: now - row.created_at } : {}),
          });
          continue;
        }
        await this.resolveUnaccepted(
          row,
          now,
          this.selectedDeviceStayedBusy(row, now)
            ? "selected-device-busy"
            : "computer-offer-expired-unaccepted",
        );
        continue;
      }
      if (
        row.state === "cloud_committed" &&
        row.cloud_retry_at !== null &&
        row.cloud_retry_at <= now
      ) {
        await this.runCloudBranch(row, now);
        continue;
      }
      if (row.state === "cancel_pending" && !leaseLapsed && row.cloud_retry_at !== null && row.cloud_retry_at <= now) {
        await this.stopUnansweredStart(row, now);
        continue;
      }
      if (row.state === "computer_claimed" && leaseLapsed) {
        await this.resolveUnaccepted(row, now, "computer-claim-expired");
        continue;
      }
      if (
        leaseLapsed &&
        (row.state === "computer_accepted" ||
          row.state === "computer_running" ||
          row.state === "cloud_committed" ||
          row.state === "cancel_pending")
      ) {
        if (row.kind === "agent" && row.executor_device_id && row.state !== "cloud_committed") {
          await this.noteDeviceLost(row.executor_device_id);
        }
        await this.transitionDispatch(
          row,
          "reconciliation_required",
          {
            lease_expires_at: now + DISPATCH_RECONCILE_MAX_MS,
            fallback_reason: `${row.state}-lease-expired`,
          },
          now,
          { notifyExecutor: false },
        );
        continue;
      }
      if (
        leaseLapsed &&
        row.state === "reconciliation_required" &&
        row.kind === "agent" &&
        row.executor_device_id &&
        !row.cancel_request_id
      ) {
        await this.transitionDispatch(
          row,
          "reconciliation_required",
          {
            payload_json: null,
            payload_expires_at: null,
            lease_expires_at: now + DISPATCH_RECONCILE_MAX_MS,
          },
          now,
          { notifyExecutor: false },
        );
        continue;
      }
      if (
        leaseLapsed &&
        row.state === "reconciliation_required" &&
        row.kind === "agent" &&
        row.executor_device_id &&
        row.cancel_request_id &&
        now < row.updated_at + DISPATCH_STOP_HOLD_MS &&
        !this.liveSocket(row.executor_device_id)
      ) {
        this.ctx.storage.sql.exec(
          `UPDATE dispatches SET lease_expires_at = ?
            WHERE dispatch_id = ? AND state = 'reconciliation_required'`,
          Math.min(now + DISPATCH_RECONCILE_MAX_MS, row.updated_at + DISPATCH_STOP_HOLD_MS),
          row.dispatch_id,
        );
        this.invalidateDispatchDeadlines();
        continue;
      }
      if (leaseLapsed && row.state === "reconciliation_required") {
        const ended = await this.transitionDispatch(
          row,
          row.cancel_request_id ? "canceled" : "failed",
          row.cancel_request_id
            ? {
                payload_json: null,
                payload_expires_at: null,
                lease_expires_at: null,
              }
            : {
                payload_json: null,
                payload_expires_at: null,
                lease_expires_at: null,
                error_code: "RECONCILIATION_EXPIRED",
                error_message: row.placement === "cloud"
                  ? "Stella's cloud never said how this ended."
                  : "The device running this never reported how it ended.",
              },
          now,
        );
        if (ended.applied) await this.releaseGate(ended.row);
        continue;
      }
      if (row.payload_json !== null) {
        await this.transitionDispatch(
          row,
          row.state,
          { payload_json: null, payload_expires_at: null },
          now,
          { notifyExecutor: false },
        );
      }
    }
  }

  protected abstract closedDispatch(id: string, executor?: PresenceAttachment): Promise<OwnerGateStatusResult>;
  abstract release(input: { turnId: string }): Promise<void>;
  abstract cancelDispatch(input: OwnerGateCancelInput): Promise<OwnerGateStatusResult>;
  protected abstract claimScheduledStart(row: DispatchRow): string | null;
  protected abstract runCloudBranch(
    row: DispatchRow,
    now: number,
  ): Promise<DispatchRow>;
  protected abstract stopUnansweredStart(row: DispatchRow, now: number): Promise<DispatchRow>;
}
