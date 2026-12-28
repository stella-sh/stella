import {
  type AdmittedCloudChat,
  chatTurnFingerprintSource,
  type CloudChatPreparation,
} from "../cloud-chat-admission.js";
import { runsOnOwnAccountPlan, type CloudExecutionSelection } from "@stella/contracts/agent-engine";
import type { PiBrainClaimDecision, PiBrainRecord } from "@stella/contracts/turn-plane/pi-brain";
import { TERMINAL_DISPATCH_STATES } from "@stella/contracts/turn-plane/placement";
import type {
  ConversationCreatedEvent,
  OwnerEvent,
  TurnStartedEvent,
} from "@stella/contracts/turn-plane/owner-events";
import {
  type CloudTurnContext,
  type CloudTurnLane,
  type CloudTurnStartResponse,
  TURN_OWNER_GENERATION_HEADER,
  TURN_PLANE_PROTOCOL,
  TURN_PROMPT_MAX_CHARS,
} from "@stella/contracts/turn-plane/turn-start";
import {
  type OwnerGateAdmission,
  type OwnerGateAdmissionWithLease,
  type OwnerGateAdmitInput,
  cloudAgentModelRefusal,
  cloudTurnRefusal,
  snapshotAllowsCloudSandbox,
  snapshotAllowsExecution,
} from "../owner-gate.js";
import {
  conversationTitleFor,
  HEADER_TURN_AUTH_KIND,
  parseCloudTurnStartRequest,
  serviceOnlyTurnFields,
  turnStartErrorResponse,
} from "../turn-start-request.js";
import { sha256Hex } from "../hash.js";
import { HANDED_BACK_REASON } from "../dispatch-policy.js";
import { HEADER_OWNER } from "../conversation-types.js";
import { HEADER_CONVERSATION_ID } from "../build-session/shared/keys.js";
import { normalizeOwnerGeneration } from "../owner-generation.js";
import type {
  ChatTurnRequest,
  ChatTurnAdmissionReceipt,
  OwnerFencedTurn,
  OwnerFenceLeaseReceipt,
  LocalTurnLease,
} from "./types.js";
import {
  CHAT_WATCHDOG_MS,
  AGENT_RUNTIME_KEY,
  PI_BRAIN_KEY,
  PI_BRAIN_CLEARED_EPOCH_KEY,
  LOCAL_TURN_LEASE_KEY,
  chatTurnAdmissionKey,
  CONVERSATION_EXECUTION_KEY,
  CONVERSATION_PROJECTED_KEY,
  ownerPurgeImportedLeaseKey,
  orchestratorFenceLeaseReceiptKey,
} from "./constants.js";
import {
  OwnerFenceBusyError,
  OwnerPurgeFenceError,
  ownerFenceRefused,
  OwnerFenceLeaseConflictError,
  OwnerFenceRegistrationUncertainError,
  mintOrchestratorTurnCapability,
  isDurableChatTurnAdmissionIntent,
  localTurnRetirementDeadline,
  json,
  errorMessage,
  log,
  sharesUserChat,
  PiBrainPlacementRefused,
} from "./support.js";
import { piBrainPlacementKey } from "./pi.js";
import { OrchestratorLocalTurn } from "./local-turn.js";

const PI_PLACED_LEGACY_KEY = "piPlacedChats";
const PI_PLACED_PREFIX = "piPlacedChat:";
const piPlacedKey = (clientMsgId: string) => `${PI_PLACED_PREFIX}${clientMsgId}`;
const PI_PLACED_RECEIPT_PREFIX = "piPlacedReceipt:";
const piPlacedReceiptKey = (clientMsgId: string) => `${PI_PLACED_RECEIPT_PREFIX}${clientMsgId}`;
const PI_PLACED_CHECK_MS = 15_000;
const PI_PLACED_GIVE_UP_MS = 3 * 60_000;

type PiPlacedChat = {
  clientMsgId: string;
  dispatchId: string;
  ownerId: string;
  prompt: string;
  attachments?: string[];
  context?: CloudTurnContext;
  locale?: string;
  placedAt: number;
};

type PiPlacedReceipt = { fingerprint: string; deviceId?: string; brainEpoch?: number; dispatchId?: string };
const PI_PLACED_RECEIPTS_SINCE_KEY = "piPlacedReceiptsSince";
const PI_PLACED_LEGACY_LOOKUP_MS = 7 * 24 * 60 * 60_000;

function unplacedCancelRequestId(clientMsgId: string): string {
  return `pi-brain-unplaced:${clientMsgId}`.slice(0, 128);
}

const settleArrival = async <T>(clear: (() => void) | undefined, admit: () => Promise<T>): Promise<T> => {
  try {
    return await admit();
  } finally {
    clear?.();
  }
};

export abstract class OrchestratorTurnStart extends OrchestratorLocalTurn {
  private async followPlacedChat(placed: PiPlacedChat, fingerprint: string): Promise<void> {
    await this.ctx.storage.put({
      [piPlacedKey(placed.clientMsgId)]: placed,
      [piPlacedReceiptKey(placed.clientMsgId)]: {
        fingerprint,
        dispatchId: placed.dispatchId,
      } satisfies PiPlacedReceipt,
    });
    await this.armAlarmNoLaterThan(Date.now() + PI_PLACED_CHECK_MS);
  }

  private async unfollowPlacedChat(placed: PiPlacedChat): Promise<void> {
    const key = piPlacedKey(placed.clientMsgId);
    const current = await this.ctx.storage.get<PiPlacedChat>(key);
    if (current?.dispatchId === placed.dispatchId) await this.ctx.storage.delete(key);
  }

  private async placedChats(): Promise<PiPlacedChat[]> {
    const legacy = await this.ctx.storage.get<PiPlacedChat[]>(PI_PLACED_LEGACY_KEY);
    if (legacy) {
      const existing = await this.ctx.storage.get<PiPlacedChat>(legacy.map((placed) => piPlacedKey(placed.clientMsgId)));
      const moved: Record<string, PiPlacedChat> = {};
      for (const placed of legacy) {
        const key = piPlacedKey(placed.clientMsgId);
        if (!existing.has(key)) moved[key] = placed;
      }
      if (Object.keys(moved).length > 0) await this.ctx.storage.put(moved);
      await this.ctx.storage.delete(PI_PLACED_LEGACY_KEY);
    }
    return [...(await this.ctx.storage.list<PiPlacedChat>({ prefix: PI_PLACED_PREFIX })).values()];
  }

  protected async checkPlacedChats(): Promise<void> {
    const pending = await this.placedChats();
    if (pending.length === 0) return;
    for (const placed of pending) {
      const journaled = this.ctx.storage.sql
        .exec<{ found: number }>(
          "SELECT 1 AS found FROM journal WHERE kind = 'message' AND role = 'user' AND client_msg_id IN (?, ?) LIMIT 1",
          placed.clientMsgId,
          placed.dispatchId,
        )
        .toArray()[0];
      if (journaled) {
        await this.unfollowPlacedChat(placed);
        continue;
      }
      const status = await this.ownerGate(placed.ownerId)
        .dispatchStatus(placed.dispatchId)
        .catch(() => undefined);
      if (!status) continue;
      let dispatch = status.ok ? status.response.dispatch : undefined;
      const ownCancelRequestId = unplacedCancelRequestId(placed.clientMsgId);
      if (
        dispatch?.state === "canceled" &&
        dispatch.cancelRequestId &&
        dispatch.cancelRequestId !== ownCancelRequestId
      ) {
        await this.unfollowPlacedChat(placed);
        continue;
      }
      if (dispatch?.state === "completed") {
        await this.unfollowPlacedChat(placed);
        continue;
      }
      const givenUp = (state: string | undefined) =>
        state === "failed" ||
        state === "blocked" ||
        (state === "canceled" &&
          (!dispatch?.cancelRequestId ||
            dispatch.cancelRequestId === ownCancelRequestId));
      let settled =
        (!status.ok && status.error.code === "not_found") ||
        givenUp(dispatch?.state);
      const offeredAt =
        dispatch?.fallbackReason === HANDED_BACK_REASON
          ? Math.max(placed.placedAt, dispatch.updatedAt)
          : placed.placedAt;
      if (
        !settled &&
        (dispatch?.state === "offering" ||
          dispatch?.state === "computer_claimed") &&
        Date.now() - offeredAt >= PI_PLACED_GIVE_UP_MS
      ) {
        const withdrawn = await this.ownerGate(placed.ownerId)
          .cancelDispatch({
            dispatchId: placed.dispatchId,
            cancelRequestId: ownCancelRequestId,
            reason: "The computer holding Stella did not take this message.",
            onlyUnaccepted: true,
          })
          .catch(() => undefined);
        dispatch = withdrawn?.ok ? withdrawn.response.dispatch : dispatch;
        settled = Boolean(withdrawn?.ok) && givenUp(dispatch?.state);
      }
      if (!settled) continue;
      const journaledSince = this.ctx.storage.sql
        .exec<{ found: number }>(
          "SELECT 1 AS found FROM journal WHERE kind = 'message' AND role = 'user' AND client_msg_id IN (?, ?) LIMIT 1",
          placed.clientMsgId,
          placed.dispatchId,
        )
        .toArray()[0];
      if (journaledSince) {
        await this.unfollowPlacedChat(placed);
        continue;
      }
      const answered = await this.answerUnplacedChat(placed).catch(
        (error: unknown) => {
          log("error", "pi_brain_unplaced_answer_failed", {
            dispatchId: placed.dispatchId,
            message: errorMessage(error),
          });
          return false;
        },
      );
      log("info", "pi_brain_unplaced_answered", {
        dispatchId: placed.dispatchId,
        state: dispatch?.state ?? "unknown",
        answered,
      });
      if (answered) await this.unfollowPlacedChat(placed);
    }
    if ((await this.ctx.storage.list({ prefix: PI_PLACED_PREFIX, limit: 1 })).size > 0) {
      await this.armAlarmNoLaterThan(Date.now() + PI_PLACED_CHECK_MS);
    }
  }

  private async answerUnplacedChat(placed: PiPlacedChat): Promise<boolean> {
    const owner = await this.resolveOwnerForCaller({ ownerId: placed.ownerId });
    if (!owner) return false;
    const response = await this.handleTurnStart(
      new Request("https://orchestrator.internal/turns", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HEADER_OWNER]: placed.ownerId,
          [HEADER_TURN_AUTH_KIND]: "service",
          [TURN_OWNER_GENERATION_HEADER]: owner.ownerGeneration,
        },
        body: JSON.stringify({
          protocol: TURN_PLANE_PROTOCOL,
          clientMsgId: placed.clientMsgId,
          prompt: placed.prompt,
          lane: "chat",
          source: "placement",
          ...(placed.attachments?.length
            ? { attachments: placed.attachments }
            : {}),
          ...(placed.context ? { context: placed.context } : {}),
          ...(placed.locale ? { locale: placed.locale } : {}),
        }),
      }),
    );
    await response.body?.cancel().catch(() => undefined);
    return response.ok;
  }

  private async piPlacedLegacyLookup(): Promise<boolean> {
    let since = await this.ctx.storage.get<number>(PI_PLACED_RECEIPTS_SINCE_KEY);
    if (since === undefined) {
      since = (await this.ctx.storage.get<boolean>(CONVERSATION_PROJECTED_KEY)) ? Date.now() : 0;
      await this.ctx.storage.put(PI_PLACED_RECEIPTS_SINCE_KEY, since);
    }
    if (!since || Date.now() - since > PI_PLACED_LEGACY_LOOKUP_MS) return false;
    return (
      (await this.ctx.storage.get(PI_BRAIN_KEY)) !== undefined ||
      (await this.ctx.storage.get(PI_BRAIN_CLEARED_EPOCH_KEY)) !== undefined
    );
  }

  protected async handleTurnStart(
    request: Request,
    handoff?: {
      authority: AdmittedCloudChat;
      preparation: CloudChatPreparation;
    },
  ): Promise<Response> {
    const ownerId = request.headers.get(HEADER_OWNER)?.trim() ?? "";
    const authKind = request.headers.get(HEADER_TURN_AUTH_KIND)?.trim() ?? "";
    if (!ownerId || (authKind !== "user" && authKind !== "service")) {
      return turnStartErrorResponse(
        "unauthorized",
        "Sign in to send messages.",
        false,
      );
    }
    const expectedGeneration =
      authKind === "service"
        ? normalizeOwnerGeneration(
            request.headers.get(TURN_OWNER_GENERATION_HEADER),
          )
        : null;
    if (authKind === "service" && !expectedGeneration) {
      return turnStartErrorResponse(
        "bad_request",
        `Service callers must send ${TURN_OWNER_GENERATION_HEADER}.`,
        false,
      );
    }
    const parsed = parseCloudTurnStartRequest(
      await request.json().catch(() => null),
    );
    if (!parsed.ok) {
      return turnStartErrorResponse("bad_request", parsed.message, false);
    }
    const start = parsed.request;
    if (authKind === "user") {
      const restricted = serviceOnlyTurnFields(start);
      if (restricted.length > 0) {
        return turnStartErrorResponse(
          "forbidden",
          `${restricted.join(", ")} require service authentication.`,
          false,
        );
      }
    }
    const lane: CloudTurnLane = start.lane ?? "chat";
    if (lane !== "wake" && start.agentThreadControl !== undefined) {
      return turnStartErrorResponse(
        "bad_request",
        "Only wake turns carry agentThreadControl.",
        false,
      );
    }
    if (this.purged()) {
      return turnStartErrorResponse(
        "owner_purged",
        "This conversation was deleted.",
        false,
      );
    }
    const wakeReportSpillKey = await this.spillLargeWakeReport(start);
    if (wakeReportSpillKey === null) {
      return turnStartErrorResponse(
        "internal",
        "The agent report could not be stored yet.",
        true,
        5_000,
      );
    }
    const conversationId = this.conversationId();
    const admissionFingerprint = await sha256Hex(
      chatTurnFingerprintSource(ownerId, conversationId, start),
    );
    const imported = handoff?.authority;
    if (
      imported &&
      (imported.version !== 1 ||
        imported.ownerId !== ownerId ||
        imported.conversationId !== conversationId ||
        imported.clientMsgId !== start.clientMsgId ||
        imported.ownerGeneration !== expectedGeneration ||
        imported.snapshot.ownerGeneration !== expectedGeneration ||
        imported.fingerprint !== admissionFingerprint ||
        !imported.turnId ||
        !imported.leaseId ||
        !imported.fenceGeneration)
    ) {
      return turnStartErrorResponse(
        "idempotency_conflict",
        "Invalid cloud admission identity.",
        false,
      );
    }
    // A user's message that a running turn should make room for is noted from here, once it is
    // authenticated for this conversation, until admitted or refused: the turn's next tool round
    // waits briefly for it instead of starting another round the message would sit behind.
    const arriving =
      lane === "chat" &&
      !start.piAgent &&
      (handoff ? imported !== undefined : authKind === "user") &&
      !["schedule", "agent-thread", "probe", "slack"].includes(start.source ?? "") &&
      this.journal.meta().owner_id === ownerId &&
      (handoff !== undefined ||
        request.headers.get(HEADER_CONVERSATION_ID) === conversationId);
    const clearArrival = arriving ? this.arrivingUserChats.mark() : undefined;
    return await settleArrival(clearArrival, () => this.withTurnAdmissionLock(async () => {
      const boundOwner = this.journal.meta().owner_id;
      if (boundOwner && boundOwner !== ownerId) {
        return turnStartErrorResponse(
          "owner_mismatch",
          "That conversation belongs to another account.",
          false,
        );
      }
      const receiptKey = chatTurnAdmissionKey(start.clientMsgId);
      const stored =
        await this.ctx.storage.get<Partial<ChatTurnAdmissionReceipt>>(
          receiptKey,
        );
      const placedHere = authKind === "service" && start.source === "placement";
      const userChat = authKind === "user" && lane === "chat" && !start.piAgent;
      const handedOn = start.source === "desktop";
      const placedReceipt = userChat
        ? await this.ctx.storage.get<PiPlacedReceipt>(
            piPlacedReceiptKey(start.clientMsgId),
          )
        : undefined;
      const following =
        userChat && !placedReceipt && !stored
          ? await this.ctx.storage.get<PiPlacedChat>(piPlacedKey(start.clientMsgId))
          : undefined;
      const placedBefore = handedOn
        ? undefined
        : placedReceipt?.dispatchId
          ? { dispatchId: placedReceipt.dispatchId }
          : following;
      if (
        !handedOn &&
        (placedReceipt
          ? placedReceipt.fingerprint !== admissionFingerprint
          : following && following.prompt !== start.prompt)
      ) {
        return turnStartErrorResponse(
          "idempotency_conflict",
          "That message id was already used for a different message.",
          false,
        );
      }
      if (placedBefore) {
        if (
          await this.ctx.storage.get<PiPlacedChat>(piPlacedKey(start.clientMsgId))
        ) {
          await this.armAlarmNoLaterThan(Date.now() + PI_PLACED_CHECK_MS);
        }
        log("info", "pi_brain_turn_placed", {
          dispatchId: placedBefore.dispatchId,
          replayed: true,
        });
        return json(
          {
            protocol: TURN_PLANE_PROTOCOL,
            conversationId,
            turnId: `placed:${placedBefore.dispatchId}`,
            accepted: true,
            replayed: true,
            createdConversation: false,
          } satisfies CloudTurnStartResponse,
          202,
        );
      }
      const placeHere = async (
        deviceId: string,
        brainEpoch: number | undefined,
      ): Promise<{ response?: Response }> => {
        const key = piPlacedReceiptKey(start.clientMsgId);
        await this.ctx.storage.put(key, {
          fingerprint: admissionFingerprint,
          deviceId,
          ...(brainEpoch !== undefined ? { brainEpoch } : {}),
        } satisfies PiPlacedReceipt);
        const place = () =>
          this.placeOnPiBrain({
            ownerId,
            deviceId,
            clientMsgId: start.clientMsgId,
            prompt: start.prompt,
            ...(start.attachments?.length
              ? { attachments: start.attachments }
              : {}),
            ...(start.context ? { context: start.context } : {}),
            ...(start.locale ? { locale: start.locale } : {}),
            ...(brainEpoch !== undefined ? { brainEpoch } : {}),
            cloudRunsHere: true,
          });
        let dispatchId: string | undefined;
        for (let attempt = 1; dispatchId === undefined; attempt += 1) {
          try {
            dispatchId = await place();
          } catch (error) {
            log("info", "pi_brain_turn_unplaced", {
              deviceId,
              attempt,
              refused: error instanceof PiBrainPlacementRefused,
              message: errorMessage(error),
            });
            if (error instanceof PiBrainPlacementRefused) {
              await this.ctx.storage.delete(key);
              return {};
            }
            if (attempt >= 2) {
              return {
                response: turnStartErrorResponse(
                  "internal",
                  "Your message could not be placed yet. Send it again.",
                  true,
                  2_000,
                ),
              };
            }
          }
        }
        log("info", "pi_brain_turn_dispatched", { deviceId, dispatchId });
        await this.followPlacedChat({
          clientMsgId: start.clientMsgId,
          dispatchId,
          ownerId,
          prompt: start.prompt,
          ...(start.attachments?.length
            ? { attachments: start.attachments }
            : {}),
          ...(start.context ? { context: start.context } : {}),
          ...(start.locale ? { locale: start.locale } : {}),
          placedAt: Date.now(),
        }, admissionFingerprint);
        return {
          response: json(
            {
              protocol: TURN_PLANE_PROTOCOL,
              conversationId,
              turnId: `placed:${dispatchId}`,
              accepted: true,
              replayed: false,
              createdConversation: false,
            } satisfies CloudTurnStartResponse,
            202,
          ),
        };
      };
      if (
        userChat &&
        !handedOn &&
        !stored &&
        !placedReceipt &&
        !following &&
        (await this.piPlacedLegacyLookup())
      ) {
        const earlier = await this.ownerGate(ownerId)
          .placementByKey(piBrainPlacementKey(start.clientMsgId))
          .catch((error: unknown) => {
            log("error", "pi_brain_placement_lookup_failed", { message: errorMessage(error) });
            throw error;
          });
        if (earlier) {
          await this.ctx.storage.put(piPlacedReceiptKey(start.clientMsgId), {
            fingerprint: admissionFingerprint,
            dispatchId: earlier.dispatchId,
          } satisfies PiPlacedReceipt);
          log("info", "pi_brain_turn_placed", {
            dispatchId: earlier.dispatchId,
            replayed: true,
            before: "receipts",
          });
          return json(
            {
              protocol: TURN_PLANE_PROTOCOL,
              conversationId,
              turnId: `placed:${earlier.dispatchId}`,
              accepted: true,
              replayed: true,
              createdConversation: false,
            } satisfies CloudTurnStartResponse,
            202,
          );
        }
      }
      if (
        !handedOn &&
        placedReceipt &&
        !placedReceipt.dispatchId &&
        placedReceipt.deviceId
      ) {
        const again = await placeHere(placedReceipt.deviceId, placedReceipt.brainEpoch);
        if (again.response) return again.response;
      }
      const weighsBrain =
        !stored &&
        !(handedOn && placedReceipt) &&
        (authKind === "user" || placedHere) &&
        lane === "chat" &&
        !start.piAgent;
      const home = weighsBrain ? await this.piBrainHome(ownerId) : undefined;
      if (home) await this.bringPiBrainHome(home);
      let brain = weighsBrain
        ? await this.ctx.storage.get<PiBrainRecord>(PI_BRAIN_KEY)
        : undefined;
      if (weighsBrain && !placedHere) {
        const moved = await this.piBrainLeavesCloudFallback(ownerId, brain);
        if (moved !== undefined) brain = moved ?? undefined;
      }
      if (brain?.host === "device" && placedHere) {
        const holder = await this.piBrainHolderState(ownerId, brain.deviceId);
        const claim = await this.claimPiBrain({
          claimant: { host: "cloud" },
          claimEpoch: null,
          holder: { forEpoch: brain.epoch, ...holder },
        });
        if (claim.record?.host === "device") {
          log("info", "pi_brain_turn_unleased", {
            deviceId: claim.record.deviceId,
            epoch: claim.record.epoch,
          });
        }
      } else if (brain?.host === "device") {
        const holder = await this.piBrainHolderState(ownerId, brain.deviceId);
        const failsOver =
          (holder.gone === true || holder.refusal !== undefined) &&
          (await this.piBrainFailsOver(ownerId, brain.deviceId));
        let claim: {
          decision: PiBrainClaimDecision;
          record: PiBrainRecord | null;
          takenOver: boolean;
        } = failsOver
          ? { decision: { kind: "elsewhere", reason: "holder_live" }, record: brain, takenOver: false }
          : await this.claimPiBrain({
              claimant: { host: "cloud" },
              claimEpoch: null,
              holder: { forEpoch: brain.epoch, ...holder },
            });
        const placeOn = failsOver
          ? brain
          : claim.decision.kind === "elsewhere" &&
              claim.record?.host === "device" &&
              !(claim.record.epoch === brain.epoch && holder.refusal)
            ? claim.record
            : undefined;
        if (placeOn) {
          const placing = await placeHere(placeOn.deviceId, placeOn.epoch);
          if (placing.response) {
            log("info", "pi_brain_turn_placed", {
              deviceId: placeOn.deviceId,
              epoch: placeOn.epoch,
              ...(failsOver ? { failover: true } : {}),
            });
            return placing.response;
          }
          claim = await this.claimPiBrain({
            claimant: { host: "cloud" },
            claimEpoch: placeOn.epoch,
            holder: {
              forEpoch: placeOn.epoch,
              ...(await this.piBrainHolderState(ownerId, placeOn.deviceId)),
            },
          });
        }
        if (claim.record?.host === "device") {
          log("info", "pi_brain_turn_unleased", {
            deviceId: claim.record.deviceId,
            epoch: claim.record.epoch,
          });
        }
      }
      let receipt: ChatTurnAdmissionReceipt | undefined;
      if (stored) {
        if (
          imported &&
          (stored.turnId !== imported.turnId ||
            stored.leaseId !== imported.leaseId ||
            stored.ownerGeneration !== imported.ownerGeneration)
        ) {
          return turnStartErrorResponse(
            "idempotency_conflict",
            "Cloud admission identity changed.",
            false,
          );
        }
        if (stored.fingerprint !== admissionFingerprint) {
          return turnStartErrorResponse(
            "idempotency_conflict",
            "That message id was already used for a different message.",
            false,
          );
        }
        if (
          !isDurableChatTurnAdmissionIntent(stored) ||
          stored.ownerId !== ownerId
        ) {
          return turnStartErrorResponse(
            "idempotency_conflict",
            "That message id has malformed admission authority.",
            false,
          );
        }
        if (stored.phase === "accepted") {
          return json(
            {
              protocol: TURN_PLANE_PROTOCOL,
              conversationId,
              turnId: stored.turnId,
              accepted: true,
              replayed: true,
              createdConversation: stored.createdConversation,
            } satisfies CloudTurnStartResponse,
            202,
          );
        }
        receipt = stored;
      }
      const turnId = receipt?.turnId ?? imported?.turnId ?? crypto.randomUUID();
      const leaseId =
        receipt?.leaseId ?? imported?.leaseId ?? crypto.randomUUID();
      const queuedAt = receipt?.queuedAt ?? Date.now();

      const admittedAt = performance.now();
      const admissionInput: OwnerGateAdmitInput = {
        lane: "chat",
        turnId,
        conversationId,
        ...(expectedGeneration ? { expectedGeneration } : {}),
      };
      let admission: OwnerGateAdmission | undefined = imported
        ? { ok: true, snapshot: imported.snapshot, replayed: false }
        : undefined;
      let combinedGeneration: string | undefined;
      let admittedHomeContext = handoff?.preparation.homeContext;
      let admittedDestinations = handoff?.preparation.destinations;
      let admittedSpareThreadId = handoff?.preparation.spareThreadId;
      if (
        !imported &&
        !receipt &&
        boundOwner === ownerId &&
        this.ownerGeneration
      ) {
        const intentAt = Date.now();
        receipt = {
          schemaVersion: 2,
          fingerprint: admissionFingerprint,
          ownerId,
          ownerGeneration: this.ownerGeneration,
          turnId,
          leaseId,
          phase: "registering",
          createdConversation: !(await this.ctx.storage.get<boolean>(
            CONVERSATION_PROJECTED_KEY,
          )),
          queuedAt,
          createdAt: intentAt,
          updatedAt: intentAt,
        };
        await this.putTurnState({ [receiptKey]: receipt });
        const leaseTurn: OwnerFencedTurn = {
          ownerId,
          ownerGeneration: receipt.ownerGeneration,
          turnId,
          ownerPurgeLeaseId: leaseId,
        };
        const observed: { result?: OwnerGateAdmissionWithLease } = {};
        try {
          combinedGeneration = await this.registerOwnerTurn(
            leaseTurn,
            false,
            admissionFingerprint,
            async (registeredOwnerId, lease) => {
              const result = await this.ownerGate(
                registeredOwnerId,
              ).admitWithFenceLease({
                admission: admissionInput,
                lease,
                includeHomeContext:
                  !this.current && this.turnExecutions.size === 0,
              });
              observed.result = result;
              if (result.admission.ok && "homeContext" in result)
                admittedHomeContext = result.homeContext;
              if (result.admission.ok && "destinations" in result)
                admittedDestinations = result.destinations;
              if (result.admission.ok && "spareThreadId" in result)
                admittedSpareThreadId = result.spareThreadId;
              if (result.lease.status === "registered") return { generation: result.lease.generation };
              if (result.lease.status === "refused") {
                const refused = ownerFenceRefused({ status: result.lease.httpStatus, code: result.lease.code });
                if (refused instanceof OwnerFenceBusyError) throw refused;
              }
              return null;
            },
          );
          admission = observed.result?.admission;
        } catch (error) {
          const result = observed.result;
          if (result?.lease.status === "skipped") {
            await this.ctx.blockConcurrencyWhile(async () => {
              const key = orchestratorFenceLeaseReceiptKey(leaseId);
              const local =
                await this.getTurnState<OwnerFenceLeaseReceipt>(key);
              if (local?.phase === "registering" && local.turnId === turnId) {
                await this.ctx.storage.delete(key);
                if (local.runSlotKey)
                  await this.ctx.storage.delete(local.runSlotKey);
              }
              await this.ctx.storage.delete(receiptKey);
            });
            receipt = undefined;
            admission = result.admission;
          } else {
            await this.releaseOwnerGate({ ownerId, turnId });
            if (error instanceof OwnerFenceBusyError) return turnStartErrorResponse("internal", error.message, true);
            return turnStartErrorResponse(
              error instanceof OwnerFenceRegistrationUncertainError
                ? "internal"
                : "owner_purged",
              error instanceof OwnerFenceRegistrationUncertainError
                ? "Starting that turn is still being reconciled. Try again."
                : "This account's cloud data is being reset or deleted.",
              error instanceof OwnerFenceRegistrationUncertainError,
            );
          }
        }
      }
      admission ??= await this.ownerGateAdmit(ownerId, admissionInput);
      if (!admission.ok) {
        return turnStartErrorResponse(
          admission.code,
          admission.message,
          admission.retryable,
          admission.retryAfterMs,
        );
      }
      const ownerGateMs = Math.round(performance.now() - admittedAt);
      const snapshot = admission.snapshot;
      const refuse = async (
        code: Parameters<typeof turnStartErrorResponse>[0],
        message: string,
        retryable: boolean,
      ): Promise<Response> => {
        if (combinedGeneration && receipt) {
          await this.unregisterOwnerTurn({
            ownerId,
            ownerGeneration: receipt.ownerGeneration,
            turnId,
            ownerPurgeLeaseId: leaseId,
            ownerPurgeGeneration: combinedGeneration,
          });
        }
        await this.releaseOwnerGate({ ownerId, turnId });
        if (receipt?.phase === "registering") await this.ctx.storage.delete(receiptKey);
        return turnStartErrorResponse(code, message, retryable);
      };
      const allowed = (candidate: CloudExecutionSelection): boolean =>
        (candidate.engine !== "anthropic" ||
          snapshotAllowsCloudSandbox(snapshot)) &&
        snapshotAllowsExecution(snapshot, candidate);
      const conversationExecution =
        lane === "wake" && !start.execution
          ? await this.ctx.storage.get<CloudExecutionSelection>(
              CONVERSATION_EXECUTION_KEY,
            )
          : undefined;
      // Phone and web echo the saved picker value, even when that login exists only
      // on a computer. Once placed in the cloud, honor the owner's runnable stand-in
      // for that exact disconnected pick. Keep the original request for deduplication.
      const picked = snapshot.picked;
      const requested = start.execution;
      const disconnectedPick =
        placedHere && lane === "chat" && !start.piAgent && !start.hiddenMessage &&
        requested && picked && !snapshotAllowsExecution(snapshot, requested) &&
        requested.engine === picked.engine && requested.provider === picked.provider &&
        requested.model === picked.model && requested.reasoningEffort === picked.reasoningEffort &&
        Boolean(requested.fastMode) === Boolean(picked.fastMode);
      const execution = disconnectedPick
        ? snapshot.execution
        : requested ??
          (conversationExecution && allowed(conversationExecution)
            ? conversationExecution
            : snapshot.execution);
      if (start.piAgent?.ownPlan && !runsOnOwnAccountPlan(execution)) {
        log("info", "turn_refused_not_own_plan", { conversationId, turnId, engine: execution.engine });
        return await refuse(
          "execution_unavailable",
          "This upkeep runs only on the user's own Claude or ChatGPT plan.",
          false,
        );
      }
      const refusal =
        (start.piAgent?.model && !start.piAgent.ownPlan ? cloudAgentModelRefusal(snapshot, execution, start.piAgent.model) : null) ??
        cloudTurnRefusal(snapshot, execution, lane);
      if (refusal) {
        if (refusal.code === "usage_limit") {
          log("info", "turn_refused_usage_limit", {
            conversationId,
            turnId,
            lane,
            reason: snapshot.usageLimit?.reason ?? null,
          });
        } else if (refusal.code === "billing_unavailable") {
          log("error", "turn_refused_billing_unavailable", {
            conversationId,
            turnId,
            lane,
          });
        } else {
          log("info", "turn_refused_execution", { turnId, lane, code: refusal.code, engine: execution.engine });
        }
        return await refuse(refusal.code, refusal.message, refusal.retryable);
      }

      const now = Date.now();
      const createdConversation =
        receipt?.createdConversation ??
        !(await this.ctx.storage.get<boolean>(CONVERSATION_PROJECTED_KEY));
      if (!this.journal.meta().owner_id) {
        this.journal.bindOwner({
          ownerId,
          ownerGeneration: snapshot.ownerGeneration,
          createdAt: now,
          title: conversationTitleFor(start),
          conversationId,
        });
        log("info", "conversation_adopted", { conversationId, via: "turn" });
      } else if (start.title || !this.journal.meta().title) {
        this.journal.setTitle(conversationTitleFor(start));
      }
      if ((await this.ctx.storage.get<string>(AGENT_RUNTIME_KEY)) !== "pi") {
        await this.ctx.storage.put(AGENT_RUNTIME_KEY, "pi");
        if (!createdConversation) {
          log("info", "pi_conversation_migrated", { conversationId });
        }
      }
      if (this.ownerGeneration !== snapshot.ownerGeneration) {
        this.ownerGeneration = snapshot.ownerGeneration;
        await this.ctx.storage.put(
          "ownerDataGeneration",
          snapshot.ownerGeneration,
        );
      }

      const turn: ChatTurnRequest = {
        kind: "chat",
        ownerId,
        ownerGeneration: snapshot.ownerGeneration,
        conversationId,
        turnId,
        sessionId: `chat-${conversationId.slice(0, 8)}`,
        prompt: wakeReportSpillKey
          ? `${start.prompt.slice(0, TURN_PROMPT_MAX_CHARS)}\n\n[The full report is stored with this turn.]`
          : start.prompt,
        execution,
        audience: snapshot.allowance.audience,
        budgetMicroCents: snapshot.allowance.budgetMicroCents,
        ...(snapshot.allowance.lighterUntil !== undefined
          ? { lighterUntil: snapshot.allowance.lighterUntil }
          : {}),
        ...(snapshot.standing ? { standing: snapshot.standing } : {}),
        lane,
        clientMsgId: start.clientMsgId,
        ...(start.originUserMessageId
          ? { originUserMessageId: start.originUserMessageId }
          : {}),
        ...(start.source ? { source: start.source } : {}),
        ...(start.title ? { title: start.title } : {}),
        ...(start.hiddenMessage || start.piAgent
          ? { hiddenMessage: true }
          : {}),
        ...(start.userTurn ? { userTurn: true } : {}),
        ...(start.piAgent ? { piAgent: start.piAgent } : {}),
        ...(start.locale ? { locale: start.locale } : {}),
        ...(snapshot.timeZone ? { timeZone: snapshot.timeZone } : {}),
        ...(start.attachments ? { attachments: start.attachments } : {}),
        ...(start.context ? { context: start.context } : {}),
        ...(start.agentThreadControl
          ? {
              agentThreadControl: wakeReportSpillKey
                ? {
                    ...start.agentThreadControl,
                    ...(start.agentThreadControl.lifecycleReport !== undefined
                      ? {
                          lifecycleReport:
                            start.agentThreadControl.lifecycleReport.slice(
                              0,
                              TURN_PROMPT_MAX_CHARS + 1,
                            ),
                        }
                      : {}),
                  }
                : start.agentThreadControl,
            }
          : {}),
        ...(wakeReportSpillKey ? { wakeReportSpillKey } : {}),
        ownerPurgeLeaseId: leaseId,
        queuedAt,
      };

      if (!receipt) {
        receipt = {
          schemaVersion: 2,
          fingerprint: admissionFingerprint,
          ownerId,
          ownerGeneration: snapshot.ownerGeneration,
          turnId,
          leaseId,
          phase: "registering",
          createdConversation,
          queuedAt,
          createdAt: now,
          updatedAt: now,
        };
        await this.putTurnState({ [receiptKey]: receipt });
      }

      if (
        !this.current &&
        this.turnExecutions.size === 0 &&
        this.ctx.storage.kv &&
        !this.ctx.storage.kv.get(LOCAL_TURN_LEASE_KEY) &&
        Array.from(this.ctx.storage.kv.list({ prefix: "queued:", limit: 1 }))
          .length === 0
      ) {
        const harnessExecution =
          turn.execution.engine === "anthropic" ? undefined : turn.execution;
        const userChat = lane === "chat" && !turn.piAgent;
        if (!harnessExecution) {
          if (!turn.piAgent) {
            this.prewarmCliContainer(turn.ownerId, turn.conversationId, true, { noSpare: !userChat });
          }
        } else if (snapshotAllowsCloudSandbox(snapshot) && userChat) {
          this.prepareAgentSpareFor(turn.ownerId, "message");
        }
        if (admittedSpareThreadId) {
          this.ctx.waitUntil(
            this.env.BUILD_SESSIONS.getByName(admittedSpareThreadId)
              .fetch("https://build-session/warm", { method: "POST" })
              .then((response) => response.body?.cancel())
              .catch(() => undefined),
          );
        }
        const work = Promise.all([
          harnessExecution
            ? mintOrchestratorTurnCapability(this.env, turn, harnessExecution)
            : Promise.resolve(),
          this.prepareCloudHomeContext(turn, admittedHomeContext),
        ]).then(([, context]) => context);
        void work.catch(() => undefined);
        this.cloudHomePreparations.set(turnId, {
          home: work,
          destinations: admittedDestinations
            ? Promise.resolve(admittedDestinations)
            : this.ownerGate(turn.ownerId)
                .devices()
                .catch(() => null),
        });
      }
      const registrationStarted = performance.now();
      let freshAdmission = false;
      try {
        let registeredNow = combinedGeneration !== undefined;
        turn.ownerPurgeGeneration =
          combinedGeneration ??
          (await this.registerOwnerTurn(
            turn,
            false,
            admissionFingerprint,
            async (registeredOwnerId, body) => {
              if (imported) {
                if (
                  registeredOwnerId !== imported.ownerId ||
                  body.turnId !== imported.turnId ||
                  body.leaseId !== imported.leaseId ||
                  body.ownerGeneration !== imported.ownerGeneration
                )
                  throw new OwnerPurgeFenceError();
                const canceled = await this.getTurnState(
                  ownerPurgeImportedLeaseKey(body.leaseId),
                );
                if (canceled) throw new OwnerPurgeFenceError();
                registeredNow = Date.now() - imported.admittedAt < 1_000;
                return { generation: imported.fenceGeneration };
              }
              const result = await this.registerOwnerFenceLease(
                registeredOwnerId,
                body,
              );
              registeredNow = result !== null;
              return result;
            },
          ));
        if (!registeredNow) await this.assertOwnerTurn(turn);
        freshAdmission = registeredNow && admittedHomeContext !== undefined;
      } catch (error) {
        this.cloudHomePreparations.delete(turnId);
        if (error instanceof OwnerFenceLeaseConflictError) {
          return await refuse(
            "idempotency_conflict",
            "That message id was already used for a different message.",
            false,
          );
        }
        if (error instanceof OwnerFenceRegistrationUncertainError) {
          return await refuse(
            "internal",
            "Starting that turn is still being reconciled. Try again.",
            true,
          );
        }
        await this.unregisterOwnerTurn(turn);
        if (error instanceof OwnerFenceBusyError) return await refuse("internal", error.message, true);
        if (error instanceof OwnerPurgeFenceError) {
          return await refuse(
            "owner_purged",
            "This account's cloud data is being reset or deleted.",
            false,
          );
        }
        await this.releaseOwnerGate({ ownerId, turnId });
        throw error;
      }

      const registrationMs = Math.round(
        performance.now() - registrationStarted,
      );
      const commitStarted = performance.now();
      let heldForLocalTurn = false;
      await this.ctx.blockConcurrencyWhile(async () => {
        await this.assertOwnerFenceLeaseReceiptActive(turn);
        if (turn.ownerPurgeLeaseId !== receipt!.leaseId) {
          throw new OwnerPurgeFenceError();
        }
        if (turn.agentThreadControl) {
          await this.rememberCloudAgentControlReceipt(turn.agentThreadControl);
        }
        const localLease =
          await this.ctx.storage.get<LocalTurnLease>(LOCAL_TURN_LEASE_KEY);
        if (
          (this.current || this.turnExecutions.size > 0 || localLease) &&
          !turn.hiddenMessage &&
          sharesUserChat(turn)
        ) {
          turn.sentAfterSeq = this.journal.meta().next_seq - 1;
        }
        await this.putTurnState({
          [`queued:${turn.turnId}`]: turn,
          [receiptKey]: {
            ...receipt!,
            phase: "accepted",
            acceptedAt: turn.queuedAt!,
            updatedAt: Date.now(),
          } satisfies ChatTurnAdmissionReceipt,
          ownerDataGeneration: turn.ownerGeneration,
          [CONVERSATION_PROJECTED_KEY]: true,
          ...((lane === "chat" || start.execution) && !turn.piAgent
            ? { [CONVERSATION_EXECUTION_KEY]: execution }
            : {}),
        });
        heldForLocalTurn = localLease !== undefined;
        if (localLease) {
          const retirementAt = localTurnRetirementDeadline(localLease);
          await this.armAlarmNoLaterThan(retirementAt);
        } else if ((await this.ctx.storage.getAlarm()) === null) {
          await this.ctx.storage.setAlarm(
            Date.now() + Math.max(1_000, turn.watchdogMs ?? CHAT_WATCHDOG_MS),
          );
        }
      });
      const admissionCommitMs = Math.round(performance.now() - commitStarted);
      const projectionStarted = performance.now();
      const projections: OwnerEvent[] = [];
      if (createdConversation) {
        const meta = this.journal.meta();
        projections.push({
          ...this.ownerEventBase(turn, conversationId),
          kind: "conversation.created",
          conversationId,
          createdAt: meta.created_at > 0 ? meta.created_at : now,
          title: meta.title,
          execution,
        } satisfies ConversationCreatedEvent);
      }
      projections.push({
        ...this.ownerEventBase(turn, turnId),
        kind: "turn.started",
        turnId,
        turnKind: "chat",
        conversationId,
        sessionId: turn.sessionId,
        lane,
        ...(turn.source ? { source: turn.source } : {}),
        clientMsgId: turn.clientMsgId,
        ...(turn.hiddenMessage ? { hidden: true } : {}),
        ...(turn.agentThreadControl
          ? {
              threadId: turn.agentThreadControl.threadId,
              attemptGeneration: turn.agentThreadControl.attemptGeneration,
            }
          : {}),
        agentType: "orchestrator",
        execution,
        prompt: turn.prompt,
        createdAt: queuedAt,
      } satisfies TurnStartedEvent);
      await this.deferOwnerEvents(projections);

      if (!heldForLocalTurn) {
        this.enqueue(turn, freshAdmission);
      } else this.cloudHomePreparations.delete(turnId);
      log("info", "chat_turn_admitted", {
        turnId,
        conversationId,
        admissionTransport: imported
          ? "owner_handoff"
          : combinedGeneration
            ? "combined"
            : "separate",
        ownerGateMs,
        registrationMs,
        admissionCommitMs,
        projectionMs: Math.round(performance.now() - projectionStarted),
        totalMs: Math.round(performance.now() - admittedAt),
      });
      return json(
        {
          protocol: TURN_PLANE_PROTOCOL,
          conversationId,
          turnId,
          accepted: true,
          replayed: false,
          createdConversation,
        } satisfies CloudTurnStartResponse,
        202,
      );
    }));
  }
}
