import { Effect } from "effect";
import { parseCloudAgentLifecycleCard } from "@stella/contracts/cloud-agent-lifecycle";
import {
  applySafeguardEvent,
  emptySafeguardFold,
  parseSafeguardCard,
  SAFEGUARD_CARD_TYPE,
  SAFEGUARD_CLEARED_CONTEXT_NOTICE,
  safeguardEventOfRecord,
  safeguardNotice,
  type SafeguardAction,
  type SafeguardCard,
} from "@stella/contracts/safeguard-block";
import { redactToolResultJson } from "@stella/contracts/sensitive-data";
import { parseViewCard, VIEW_CARD_TYPE, viewCardGroup } from "@stella/contracts/view-card";
import { ACTION_CARD_JOURNAL_TYPE, actionCardJournalTurnId, parseActionCardJournalCard } from "@stella/contracts/action-card-journal";
import type { AgentMessage } from "@stella/runtime/kernel/agent-core/types.js";
import type { ConversationDeletedEvent } from "@stella/contracts/turn-plane/owner-events";
import { sha256Hex } from "../hash.js";
import {
  APPEND_MAX_BYTES,
  APPEND_MAX_ROWS,
  APPEND_WINDOW_MAX_BYTES,
  APPEND_WINDOW_MAX_REQUESTS,
  APPEND_WINDOW_MS,
  CLOSE_DELETED,
  CONVERSATION_MAX_STORED_BYTES,
  type ConversationCard,
  INBOX_MAX_BYTES,
  INBOX_MAX_ROWS,
  type JournalRecord,
  isSpillStub,
  MAX_ROW_BYTES,
  type MessageRole,
  utf8Length,
} from "../conversation-types.js";
import { ConversationDeletedError, type JournalRow } from "../journal.js";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import { isErasedMessage } from "@stella/contracts/erased-message";
import { EARLIER_TOOL_RESULT_CHARS } from "@stella/contracts/context-handoff";
import type { JournalCheckpoint, JournalErased } from "@stella/contracts/journal-checkpoint";
import { isStandingSummary, standInSummary, summaryWrittenAt } from "@stella/contracts/erased-summary";
import { reportedThreadOf } from "@stella/contracts/memory-merge-traces";
import { picturesNamedIn } from "@stella/contracts/conversation-image-ref";
import { ConversationImages, type ConversationImageScope } from "../conversation-images.js";
import type { FitPictureResult } from "../picture-fitter.js";
import { CLOSE_INTERNAL } from "../conversation-types.js";
import {
  isLocalTurnId,
  LOCAL_DEVICE_ID_PATTERN,
  LOCAL_TURN_ID_PATTERN,
  parseExpectedOwnerGeneration,
} from "../local-turn-protocol.js";
import { parseVoiceJournalRecords } from "../journal-append-protocol.js";
import type { ChatTurnRequest, OwnerFencedTurn } from "./types.js";
import { fitMessage } from "./fit-message.js";
import { hasPictures, withSmallerPictures } from "./smaller-pictures.js";
import { json, errorMessage, log } from "./support.js";
import { OrchestratorRunTurn } from "./run-turn.js";
import { CLAUDE_CODE_SESSION_KEY, ERASED_SPAN_KEY, JOURNAL_CHECKPOINT_KEY, type ErasedSpan } from "./constants.js";

const SAFEGUARD_FOLD_RECORDS = 400;
/** Archived segments one /erase-agent-threads request reads (each is an R2 read and a decode of up to 1000 rows). */
const ERASE_AGENT_THREADS_SEGMENTS_PER_REQUEST = 6;
const SUMMARY_REBUILD_ATTEMPTS = 2;
const PICTURES_REPAIRED_KEY = "lost-pictures-repaired";
const PICTURES_RELOAD_KEY = "lost-pictures-reload";
const PICTURE_REPAIR_QUIET_MS = 2 * 60_000;
const EARLIER_HELD_BYTES = 8 * 1024 * 1024;
/** What was found and cleaned for one erase (one epoch); `checked` once everything could be looked through. */
type ErasedRecord = { epoch: number; span: ErasedSpan | null; checked: boolean; cleanedAt: number; forgotten?: boolean; rebuilds?: number; through?: string };
const ERASE_AGENT_THREADS_SCAN_KEY = "erase-agent-threads-scan";
type EraseAgentThreadsScan = {
  scope: string;
  phase: number;
  cursor: number;
  reportTurns: string[];
  mixedTurns: string[];
  erased: number;
  /** The stored pictures of what is erased; those the rest of the chat names too come off again. */
  pictures?: string[];
  /** Everything is erased, and the rows from here on are still to be read for the pictures they keep. */
  keptFrom?: number;
};
const SAFEGUARD_REMOVED_TURNS = 64;
/** Imported history (a chat copied in, a fresh journal filled from this computer) keeps the day each message was said. */
const importedAt = (message: AgentMessage, now: number): number => {
  const said = (message as { timestamp?: unknown }).timestamp;
  return typeof said === "number" && Number.isSafeInteger(said) && said > 0 && said <= now ? said : now;
};

export abstract class OrchestratorJournalWrites extends OrchestratorRunTurn {
  protected async handleJournalAppend(request: Request): Promise<Response> {
    const ownerId = request.headers.get("x-stella-owner") ?? "";
    if (!ownerId) return json({ error: "Unauthorized." }, 401);
    if (this.purged()) {
      return json(
        { code: "deleted", message: "This conversation was deleted." },
        410,
      );
    }
    let body: {
      deviceId?: string;
      expectedOwnerGeneration?: unknown;
      localTurnId?: string;
      source?: unknown;
      records?: unknown;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ code: "bad_request", message: "Malformed request." }, 400);
    }
    const deviceId = body.deviceId?.trim();
    const expectedOwnerGeneration = parseExpectedOwnerGeneration(
      body.expectedOwnerGeneration,
    );
    const localTurnId = body.localTurnId?.trim();
    const records = body.records;
    if (
      !deviceId ||
      !LOCAL_DEVICE_ID_PATTERN.test(deviceId) ||
      !expectedOwnerGeneration ||
      !localTurnId ||
      !LOCAL_TURN_ID_PATTERN.test(localTurnId) ||
      (body.source !== "voice" && body.source !== "import" && body.source !== "note") ||
      !Array.isArray(records) ||
      records.length === 0
    ) {
      return json({ code: "bad_request", message: "Malformed request." }, 400);
    }
    const ownerRecord = await this.resolveOwnerForCaller(
      { ownerId },
      { refreshGeneration: true },
    );
    if (!ownerRecord) {
      return json({ error: "Conversation not found." }, 404);
    }
    const bound = this.journal.ownerId() || ownerRecord.ownerId;
    if (!bound) return json({ error: "Conversation not found." }, 404);
    if (bound !== ownerId)
      return json({ error: "Conversation not found." }, 404);
    const currentOwnerGeneration = ownerRecord.ownerGeneration;
    if (currentOwnerGeneration !== expectedOwnerGeneration) {
      return json(
        {
          code: "owner_generation_stale",
          message: "This cloud owner generation is no longer current.",
        },
        409,
      );
    }
    if (records.length > APPEND_MAX_ROWS) {
      return json(
        {
          code: "too_many_records",
          message: "That's more history than one request can carry.",
        },
        413,
      );
    }
    const parsedRecords = parseVoiceJournalRecords(records);
    if (
      !parsedRecords ||
      (body.source === "note" && parsedRecords.some((record) => record.role !== "user" || !record.hidden))
    ) {
      return json({ code: "bad_request", message: "Malformed request." }, 400);
    }
    let totalBytes = 0;
    for (const record of parsedRecords)
      totalBytes += utf8Length(record.payloadJson);
    if (totalBytes > APPEND_MAX_BYTES) {
      return json(
        {
          code: "too_large",
          message: "That's more history than one request can carry.",
        },
        413,
      );
    }
    const source: "voice" | "import" | "note" = body.source;
    const receiptKey = `${source}:${deviceId}:${localTurnId}`;
    const turnId = `${source}:${deviceId}:${localTurnId}`;
    const appendLease: OwnerFencedTurn = {
      ownerId: bound,
      ownerGeneration: expectedOwnerGeneration,
      turnId,
    };
    try {
      appendLease.ownerPurgeGeneration = await this.registerOwnerTurn(
        appendLease,
        true,
      );
    } catch {
      return json(
        { code: "owner_purge", message: "Cloud activity is being reset." },
        409,
      );
    }
    let settleAppend!: () => void;
    const appendSettled = new Promise<void>((resolve) => {
      settleAppend = resolve;
    });
    const activeAppend = { lease: appendLease, settled: appendSettled };
    const appendLeaseId = appendLease.ownerPurgeLeaseId;
    if (!appendLeaseId) {
      await this.unregisterOwnerTurn(appendLease);
      return json(
        { code: "owner_purge", message: "Cloud activity is being reset." },
        409,
      );
    }
    this.ownerFencedAppends.set(appendLeaseId, activeAppend);
    try {
      const fingerprint = await sha256Hex(
        JSON.stringify({
          deviceId,
          expectedOwnerGeneration,
          localTurnId,
          source,
          records,
        }),
      );
      const receiptResponse = (): Response | null => {
        const receipt = this.journal.appendReceipt(receiptKey);
        if (!receipt) return null;
        if (receipt.fingerprint !== fingerprint) {
          return json(
            {
              code: "idempotency_conflict",
              message: "That append id was already used for different history.",
            },
            409,
          );
        }
        return json({
          firstSeq: receipt.first_seq,
          lastSeq: receipt.last_seq,
          epoch: receipt.epoch,
          replayed: true,
        });
      };
      const replay = receiptResponse();
      if (replay) return replay;
      const storedBytes = this.journal.storedBytes();
      if (storedBytes + totalBytes > CONVERSATION_MAX_STORED_BYTES) {
        log("error", "conversation_storage_ceiling", {
          conversationId: this.conversationId(),
          storedBytes,
        });
        return json(
          {
            code: "conversation_full",
            message:
              "This conversation has reached its size limit. Start a new conversation to keep going.",
          },
          413,
        );
      }
      const budgetArgs = {
        bytes: totalBytes,
        windowMs: APPEND_WINDOW_MS,
        maxRequests: APPEND_WINDOW_MAX_REQUESTS,
        maxBytes: APPEND_WINDOW_MAX_BYTES,
      };
      const probe = this.journal.appendBudget({
        ...budgetArgs,
        now: Date.now(),
        commit: false,
      });
      if (!probe.allowed) {
        return json(
          {
            code: "rate_limited",
            message:
              "That's more history than this conversation can take right now.",
            retryAfterMs: probe.retryAfterMs,
          },
          429,
        );
      }
      if (await this.turnRunning()) {
        return json(
          {
            code: "turn_in_progress",
            message: "Stella is mid-reply — try again in a moment.",
            retryAfterMs: 3_000,
          },
          409,
        );
      }
      const now = Date.now();
      const prepared: Array<{
        kind: "message";
        writerKey: string;
        role: MessageRole;
        hidden: boolean;
        message: AgentMessage;
        payloadJson: string;
        spillKey?: string;
        originalKey?: string;
        createdAt: number;
      }> = [];
      for (let ordinal = 0; ordinal < parsedRecords.length; ordinal += 1) {
        const record = parsedRecords[ordinal]!;
        const writerKey = `${source}:${deviceId}:${localTurnId}:${ordinal}`;
        const sized = await this.prepareOversize(
          record.role,
          record.message,
          record.payloadJson,
          writerKey,
        );
        prepared.push({
          kind: "message",
          writerKey,
          role: record.role,
          hidden: record.hidden,
          message: sized.message,
          payloadJson: sized.payloadJson,
          ...(sized.spillKey ? { spillKey: sized.spillKey } : {}),
          ...(sized.originalKey ? { originalKey: sized.originalKey } : {}),
          createdAt: source === "import" ? importedAt(record.message, now) : now,
        });
      }

      try {
        await this.assertOwnerTurn(appendLease);
      } catch {
        return json(
          { code: "owner_purge", message: "Cloud activity is being reset." },
          409,
        );
      }

      let firstSeq: number | null = null;
      let lastSeq = -1;
      const publishAfterCommit: JournalRecord[] = [];
      let finalResponse: Response | null = null;
      let appendFailure: unknown;
      await this.ctx.blockConcurrencyWhile(async () => {
        if (await this.turnRunning()) {
          finalResponse = json(
            {
              code: "turn_in_progress",
              message: "Stella is mid-reply — try again in a moment.",
              retryAfterMs: 3_000,
            },
            409,
          );
          return;
        }
        if (this.purged()) {
          finalResponse = json(
            { code: "deleted", message: "This conversation was deleted." },
            410,
          );
          return;
        }
        const racedReplay = receiptResponse();
        if (racedReplay) {
          finalResponse = racedReplay;
          return;
        }
        try {
          this.journal.appendBudget({ ...budgetArgs, now, commit: true });
          const writer = `${source}:${deviceId}`;
          this.journal.transactionSync(() => {
            this.journal.upsertTurn({
              turnId,
              sessionId: `${source}-${deviceId}`.slice(0, 64),
              ownerId: bound,
              lane: "chat",
              source,
              state: "terminal",
              now,
            });
            for (const entry of prepared) {
              const appended = this.journal.appendMessage({
                turnId,
                writer,
                writerKey: entry.writerKey,
                role: entry.role,
                hidden: entry.hidden,
                message: entry.message,
                payloadJson: entry.payloadJson,
                ...(entry.spillKey ? { spillKey: entry.spillKey } : {}),
                ...(entry.originalKey ? { originalKey: entry.originalKey } : {}),
                createdAt: entry.createdAt,
              });
              if (firstSeq === null) firstSeq = appended.seq;
              lastSeq = appended.seq;
              this.journal.setTurnSpan(turnId, appended.seq);
              if (appended.inserted) publishAfterCommit.push(appended.record);
            }
            this.journal.setTurnTerminal(turnId, "completed", now);
            this.journal.putAppendReceipt({
              writerKey: receiptKey,
              fingerprint,
              firstSeq: firstSeq ?? lastSeq,
              lastSeq,
              epoch: this.journal.meta().epoch,
              createdAt: now,
            });
          });
        } catch (error) {
          appendFailure = error;
        }
      });
      if (finalResponse) return finalResponse;
      if (appendFailure) {
        if (appendFailure instanceof ConversationDeletedError) {
          return json(
            { code: "deleted", message: "This conversation was deleted." },
            410,
          );
        }
        log("error", "conversation_desktop_append_failed", {
          deviceId,
          localTurnId,
          message: errorMessage(appendFailure),
        });
        return json(
          {
            code: "append_failed",
            message: "Saving that to the cloud conversation failed. Try again.",
          },
          503,
        );
      }
      for (const record of publishAfterCommit) this.publish(record);
      void this.index
        .flush({ activity: "idle", updatedAt: now })
        .catch(() => undefined);
      if (!(await this.turnRunning())) {
        await this.archive.maybeRollover(Date.now());
      }
      return json({
        firstSeq: firstSeq ?? lastSeq,
        lastSeq,
        epoch: this.journal.meta().epoch,
        replayed: false,
      });
    } finally {
      await this.unregisterOwnerTurn(appendLease);
      if (this.ownerFencedAppends.get(appendLeaseId) === activeAppend) {
        this.ownerFencedAppends.delete(appendLeaseId);
      }
      settleAppend();
    }
  }

  /** Durable Object SQLite refuses a row over 2 MB. Providers reject a tool result whose assistant tool call is missing, so an oversize assistant message is shortened rather than spilled. A user's message keeps smaller pictures in its row, so that every device shows them, next to its stored original. Every message comes out storable: a computer whose reply is refused sends it again for as long as it runs, and the whole turn stays out of the cloud. */
  protected async prepareOversize(
    role: MessageRole,
    message: AgentMessage,
    payloadJson: string,
    writerKey: string,
    /** For a sender that tries again: fails rather than shortening what may be stored whole the next time. */
    spill: "once" | "or_fail" | "never" = "once",
  ): Promise<{
    message: AgentMessage;
    payloadJson: string;
    spillKey?: string;
    originalKey?: string;
  }> {
    if (utf8Length(payloadJson) <= MAX_ROW_BYTES) {
      return { message, payloadJson };
    }
    if (role !== "assistant" && spill !== "never") {
      // A sender that asks again after its row was written gets that row.
      const shown = role === "user" && !this.journal.hasRow(writerKey) ? this.smallerPictures(message, utf8Length(payloadJson)) : null;
      const spillKey = await this.archive
        .writeSpill(
          writerKey,
          role === "toolResult"
            ? redactToolResultJson(payloadJson)
            : payloadJson,
        )
        .catch((error: unknown) => {
          log("error", "conversation_spill_failed", { role, message: errorMessage(error) });
          if (spill === "or_fail") throw error;
          return null;
        });
      const pictures = await shown;
      if (pictures) return { ...pictures, ...(spillKey ? { originalKey: spillKey } : {}) };
      if (spillKey) return { message, payloadJson, spillKey };
    }
    const fitted = fitMessage(message, MAX_ROW_BYTES);
    log("info", "conversation_row_truncated", { role, bytes: utf8Length(payloadJson) });
    return { message: fitted, payloadJson: JSON.stringify(fitted) };
  }

  private pictureRepair?: Promise<void>;

  /**
   * Messages from before rows held their pictures: each is a stub with only its text. Once per opening, after two
   * quiet minutes, their stored originals are read and the rows get their pictures, and every client loads the chat
   * again. Anything in the way leaves it for the next opening. Off unless LOST_PICTURE_REPAIR is "1".
   */
  protected repairLostPictures(): void {
    if (this.env.LOST_PICTURE_REPAIR !== "1" || this.pictureRepair || !this.journal.hasSpills()) return;
    this.pictureRepair = (async () => {
      const done = await this.ctx.storage.get<number>(PICTURES_REPAIRED_KEY);
      if (done !== undefined && done >= this.journal.newestSpillAt()) return;
      await Effect.runPromise(Effect.sleep(PICTURE_REPAIR_QUIET_MS));
      await this.repairPictures();
    })()
      .catch((error: unknown) => {
        log("error", "lost_pictures_repair_failed", { conversationId: this.conversationId(), message: errorMessage(error) });
      })
      .finally(() => {
        this.pictureRepair = undefined;
      });
    this.ctx.waitUntil(this.pictureRepair);
  }

  /** Whether this chat is at rest: no turn runs or waits, no agent works for it, and nothing was added in the last two minutes. */
  private async quietForRepair(): Promise<boolean> {
    const busy =
      this.purged() || this.live || this.ownerFencedAppends.size > 0 || (await this.turnRunning())
        ? "turn"
        : this.journal.runningAgents(1).length > 0
          ? "agent"
          : Date.now() - this.journal.newestRowAt() < PICTURE_REPAIR_QUIET_MS
            ? "recent"
            : undefined;
    if (busy) log("info", "lost_pictures_repair_put_off", { conversationId: this.conversationId(), busy });
    return !busy;
  }

  private async repairPictures(): Promise<void> {
    const startedAt = Date.now();
    if (!(await this.quietForRepair())) return;
    let kept = 0;
    const repaired = async (rows: readonly JournalRow[]): Promise<Map<number, AgentMessage>> => {
      const found = new Map<number, AgentMessage>();
      for (const row of rows) {
        if (row.kind !== "message" || row.role !== "user" || !row.spill_key || !isSpillStub(this.journal.rowMessage(row))) continue;
        const original = (await this.archive.readSpill(row.spill_key)) as AgentMessage | null;
        if (!original || !hasPictures(original)) continue;
        const shown = await this.smallerPictures(original, utf8Length(JSON.stringify(original)));
        if (shown) found.set(row.seq, shown.message);
        else kept += 1;
      }
      return found;
    };
    let count = 0;
    const since = this.journal.oldestSpillAt();
    for (const segment of this.journal.committedSegments()) {
      if (segment.created_at < since) continue;
      const found = await repaired(await this.archive.segmentRows(segment));
      if (found.size === 0) continue;
      if (!(await this.quietForRepair())) return;
      // Kept first: a stop between here and the new epoch must not make the next opening miss the reload.
      await this.ctx.storage.put(PICTURES_RELOAD_KEY, true);
      await this.archive.rewriteSegment(segment, (row) => {
        const message = found.get(row.seq);
        return message ? this.journal.changedRow(row, message, { keepOriginal: true }) : row;
      });
      count += found.size;
    }
    for (const row of this.journal.spilledUserRows()) {
      const message = (await repaired([row])).get(row.seq);
      if (!message) continue;
      if (!(await this.quietForRepair())) return;
      await this.ctx.storage.put(PICTURES_RELOAD_KEY, true);
      this.journal.changeHotMessage(row, message, Date.now(), { keepOriginal: true });
      count += 1;
    }
    if (await this.ctx.storage.get(PICTURES_RELOAD_KEY)) {
      let reloaded = false;
      await this.ctx.blockConcurrencyWhile(async () => {
        if (!(await this.quietForRepair())) return;
        const previous = this.journal.meta().epoch;
        const epoch = await this.journal.renewEpoch();
        // The records are the same ones, so what is known about them stays: an earlier erase isn't a new one.
        const [checkpoint, erased] = await Promise.all([
          this.ctx.storage.get<JournalCheckpoint & { epoch: number }>(JOURNAL_CHECKPOINT_KEY),
          this.ctx.storage.get<ErasedRecord>(ERASED_SPAN_KEY),
        ]);
        if (checkpoint?.epoch === previous) await this.ctx.storage.put(JOURNAL_CHECKPOINT_KEY, { ...checkpoint, epoch });
        if (erased?.epoch === previous) await this.ctx.storage.put(ERASED_SPAN_KEY, { ...erased, epoch });
        else if (previous <= 1) {
          await this.ctx.storage.put(ERASED_SPAN_KEY, { epoch, span: null, checked: true, cleanedAt: 0 } satisfies ErasedRecord);
        }
        await this.ctx.storage.delete(PICTURES_RELOAD_KEY);
        reloaded = true;
      });
      if (!reloaded) return;
      this.hub.closeAll(CLOSE_INTERNAL);
    }
    await this.ctx.storage.put(PICTURES_REPAIRED_KEY, startedAt);
    log("info", "lost_pictures_repaired", { conversationId: this.conversationId(), count, kept, ms: Date.now() - startedAt });
  }

  protected async smallerPictures(
    message: AgentMessage,
    payloadBytes: number,
  ): Promise<{ message: AgentMessage; payloadJson: string } | null> {
    const { owner_id: ownerId, conversation_id: conversationId } = this.journal.meta();
    if (!ownerId || !conversationId) return null;
    const fitter = this.ctx.exports.PictureFitter({});
    const startedAt = Date.now();
    const scope = { ownerId, conversationId };
    const fits: Array<ReturnType<typeof fitter.fit>> = [];
    let transformations = 0;
    const shown = await withSmallerPictures(message, payloadBytes, MAX_ROW_BYTES, async (picture) => {
      const fit = fitter.fit({ scope, ...picture });
      fits.push(fit);
      const fitted = await fit;
      transformations += fitted.transformations;
      return fitted;
    }).catch((error: unknown) => {
      log("error", "message_pictures_failed", { message: errorMessage(error) });
      return null;
    });
    if (fits.length > 0) {
      log("info", "message_pictures_fitted", { conversationId, pictures: fits.length, transformations, kept: Boolean(shown), ms: Date.now() - startedAt });
      this.ctx.waitUntil(this.forgetPicturesOfDeletedChat(scope, fits));
    }
    return shown;
  }

  /** A chat deleted meanwhile swept its pictures already: those stored after that go too, also of a fit nobody waits for. */
  private async forgetPicturesOfDeletedChat(scope: ConversationImageScope, fits: ReadonlyArray<PromiseLike<FitPictureResult>>): Promise<void> {
    const settled = await Promise.allSettled(fits);
    if (!this.purged()) return;
    const stored = settled.flatMap((fit) => (fit.status === "fulfilled" && fit.value.picture ? [fit.value.picture.original] : []));
    if (stored.length === 0) return;
    // The chat's own scope is gone with it.
    const images = new ConversationImages({ env: this.env, scope: () => scope, log: (event, fields) => log("info", event, fields) });
    await images.forget(stored).then(
      () => log("info", "deleted_chat_pictures_forgotten", { pictures: stored.length }),
      (error: unknown) => log("error", "deleted_chat_pictures_kept", { pictures: stored.length, message: errorMessage(error) }),
    );
  }
  protected async handleCard(request: Request): Promise<Response> {
    let body: {
      ownerId?: string;
      ownerGeneration?: string;
      sourceTurnId?: string;
      card?: ConversationCard;
      onlyFirst?: boolean;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ error: "Malformed request." }, 400);
    }
    const sourceTurnId = body.sourceTurnId?.trim();
    const ownerId = body.ownerId?.trim();
    const ownerGeneration = body.ownerGeneration?.trim();
    const card = body.card;
    if (!ownerId || !ownerGeneration || !sourceTurnId || !card?.type) {
      return json({ error: "Malformed request." }, 400);
    }
    if (this.purged()) {
      return json({ error: "This conversation was deleted." }, 410);
    }
    try {
      const owner = await this.resolveOwnerForCaller(
        { ownerId },
        { refreshGeneration: true },
      );
      if (
        !owner ||
        owner.ownerId !== ownerId ||
        owner.ownerGeneration !== ownerGeneration
      ) {
        return json({ error: "Conversation generation is stale." }, 409);
      }
    } catch (error) {
      log("error", "conversation_card_owner_lookup_failed", {
        sourceTurnId,
        message: errorMessage(error),
      });
      return json({ error: "Conversation owner is unavailable." }, 409);
    }
    let writerKey = `card:${sourceTurnId}:${card.type}`;
    if (body.onlyFirst === true && this.journal.meta().next_seq > 0) {
      return json({ skipped: true });
    }
    if (card.type === "agent-lifecycle") {
      const lifecycle = parseCloudAgentLifecycleCard(card);
      if (!lifecycle) return json({ error: "Malformed request." }, 400);
      writerKey = `card:${lifecycle.eventId}`;
      this.refreshAgentsSoon();
    }
    if (card.type === VIEW_CARD_TYPE) {
      const view = parseViewCard(card);
      if (!view || sourceTurnId !== viewCardGroup(view)) {
        return json({ error: "Malformed request." }, 400);
      }
      writerKey = `card:${sourceTurnId}:${view.createdAt}`;
    }
    if (card.type === ACTION_CARD_JOURNAL_TYPE) {
      const action = parseActionCardJournalCard(card);
      if (!action || sourceTurnId !== actionCardJournalTurnId(action.record)) {
        return json({ error: "Malformed request." }, 400);
      }
    }
    const payloadJson = JSON.stringify(card);
    const now = Date.now();
    if (utf8Length(payloadJson) > MAX_ROW_BYTES) {
      return json({ error: "Card payload is too large." }, 413);
    }
    try {
      if (this.purged()) {
        return json({ error: "This conversation was deleted." }, 410);
      }
      if (await this.turnRunning()) {
        const size = this.journal.inboxSize();
        if (size.rows >= INBOX_MAX_ROWS || size.bytes >= INBOX_MAX_BYTES) {
          return json(
            {
              code: "inbox_full",
              message: "Stella is mid-reply — try again in a moment.",
              retryAfterMs: 5_000,
            },
            429,
          );
        }
        this.journal.stageInbox({
          writer: "service",
          writerKey,
          kind: "card",
          turnId: sourceTurnId,
          payloadJson,
          now,
        });
        return json({ staged: true });
      }
      const appended = this.journal.appendCard({
        turnId: sourceTurnId,
        writer: "service",
        writerKey,
        card,
        createdAt: now,
      });
      this.publish(appended.record);
      void this.index
        .flush({ activity: "idle", updatedAt: now })
        .catch(() => undefined);
      if (!(await this.turnRunning())) {
        await this.archive.maybeRollover(Date.now());
      }
      return json({ seq: appended.seq });
    } catch (error) {
      log("error", "conversation_card_failed", {
        sourceTurnId,
        message: errorMessage(error),
      });
      return json({ error: "Recording that card failed." }, 503);
    }
  }

  protected async handleSafeguard(request: Request): Promise<Response> {
    let body: {
      ownerId?: string;
      ownerGeneration?: string;
      action?: SafeguardAction;
      requestId?: string;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ error: "Malformed request." }, 400);
    }
    const ownerId = body.ownerId?.trim();
    const ownerGeneration = body.ownerGeneration?.trim();
    const requestId = body.requestId?.trim();
    const action = body.action;
    if (
      !ownerId ||
      !ownerGeneration ||
      !requestId ||
      (action !== "remove" && action !== "switch" && action !== "clear")
    ) {
      return json({ error: "Malformed request." }, 400);
    }
    if (this.purged()) {
      return json({ error: "This conversation was deleted." }, 410);
    }
    const owner = await this.resolveOwnerForCaller(
      { ownerId },
      { refreshGeneration: true },
    ).catch(() => null);
    if (
      !owner ||
      owner.ownerId !== ownerId ||
      owner.ownerGeneration !== ownerGeneration
    ) {
      return json({ error: "Conversation generation is stale." }, 409);
    }
    const writerKey = `card:safeguard:${requestId}:${SAFEGUARD_CARD_TYPE}`;
    const settled = parseSafeguardCard(this.journal.cardByWriterKey(writerKey));
    if (settled) return json({ resolved: true, card: settled, ranInCloud: false });
    if (await this.turnRunning()) {
      return json(
        {
          code: "turn_running",
          message: "Stella is replying right now. Try again when she's done.",
        },
        409,
      );
    }
    let fold = emptySafeguardFold();
    for (const record of this.journal.recentOutcomes(SAFEGUARD_FOLD_RECORDS)) {
      const event = safeguardEventOfRecord(record);
      if (event) fold = applySafeguardEvent(fold, event);
    }
    const block = fold.block;
    if (!block) {
      return json(
        {
          code: "not_blocked",
          message: "Nothing is stopped in this conversation right now.",
        },
        409,
      );
    }
    const meta = this.journal.meta();
    const base = { type: SAFEGUARD_CARD_TYPE, requestId };
    let card: SafeguardCard;
    if (action === "remove") {
      const checkpoint = await this.journalCheckpoint();
      const fromSeq = Math.max(
        this.journal.lastCompletedSeq() + 1,
        meta.hot_min_seq,
        (checkpoint?.throughSeq ?? -1) + 1,
        0,
      );
      const toSeq = Math.max(fromSeq, meta.next_seq - 1);
      card = {
        ...base,
        state: "removed",
        fromSeq,
        toSeq,
        turnIds: this.journal.skipModelRange(fromSeq, toSeq, SAFEGUARD_REMOVED_TURNS),
      };
    } else if (action === "clear") {
      card = { ...base, state: "cleared" };
    } else {
      const to = safeguardNotice(fold)?.switchTo;
      if (!to) {
        return json(
          {
            code: "no_other_model",
            message: "There is no other model to continue with here.",
          },
          409,
        );
      }
      card = {
        ...base,
        state: "switched",
        turnId: block.turnId,
        pick: to.pick,
        label: to.label,
      };
    }
    const now = Date.now();
    const appended = this.journal.appendCard({
      turnId: `safeguard:${requestId}`,
      writer: "service",
      writerKey,
      card,
      createdAt: now,
    });
    if (card.state === "cleared") {
      await this.ctx.storage.put(JOURNAL_CHECKPOINT_KEY, {
        summary: SAFEGUARD_CLEARED_CONTEXT_NOTICE,
        throughSeq: appended.seq,
        epoch: meta.epoch,
      });
    }
    this.publish(appended.record);
    void this.index
      .flush({ activity: "idle", updatedAt: now })
      .catch(() => undefined);
    log("info", "safeguard_block_resolved", {
      conversationId: this.conversationId(),
      action,
      seq: appended.seq,
      ...(card.state === "removed"
        ? { fromSeq: card.fromSeq, toSeq: card.toSeq, turns: card.turnIds.length }
        : {}),
    });
    return json({
      resolved: true,
      card,
      ranInCloud: !isLocalTurnId(block.turnId),
    });
  }

  /**
   * Erases from this conversation what the given agent threads left in it (`threadIds`, or every thread under
   * `threadPrefix`): their reports, the turns those reports alone started, and their lifecycle cards. A long history
   * can't be read in one request, so the work goes a few archived segments per request and its progress is kept here:
   * the caller repeats the request until it answers `done: true`. Three passes over the segments, each resumable:
   * 1. the turns that hold a report, 2. which of those also hold a user's own message (then only the reports go),
   * 3. rewriting the segments. Each pass also takes the rows still hot when it reaches the end. Segments committed
   * meanwhile come after the cursor, and the passes only add to sets, so rows that move from hot to a segment count
   * the same either way.
   */
  protected async handleEraseAgentThreads(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as
      | { ownerId?: unknown; threadPrefix?: unknown; threadIds?: unknown }
      | null;
    const ownerId = typeof body?.ownerId === "string" ? body.ownerId : "";
    const threadPrefix = typeof body?.threadPrefix === "string" ? body.threadPrefix : "";
    const threadIds = Array.isArray(body?.threadIds)
      ? new Set(body.threadIds.filter((id): id is string => typeof id === "string"))
      : null;
    if (!ownerId || threadPrefix.length < 4) return json({ error: "Malformed request." }, 400);
    if (this.purged()) return json({ done: true, erased: 0 });
    const owner = this.journal.meta().owner_id;
    if (!owner) return json({ done: true, erased: 0 });
    if (owner !== ownerId) return json({ error: "owner_mismatch" }, 403);
    if (await this.turnRunning()) return json({ done: false, reason: "turn_running" }, 409);
    const isTarget = (threadId: string) =>
      threadId.startsWith(threadPrefix) &&
      threadId.length > threadPrefix.length &&
      (threadIds === null || threadIds.has(threadId));
    const scope = await sha256Hex(JSON.stringify([threadPrefix, threadIds === null ? null : [...threadIds].sort()]));
    const saved = await this.ctx.storage.get<EraseAgentThreadsScan>(ERASE_AGENT_THREADS_SCAN_KEY);
    const scan: EraseAgentThreadsScan =
      saved?.scope === scope ? saved : { scope, phase: 1, cursor: 0, reportTurns: [], mixedTurns: [], erased: 0 };
    const reportTurns = new Set(scan.reportTurns);
    const mixedTurns = new Set(scan.mixedTurns);
    const pictures = new Set(scan.pictures);
    const isReport = (row: JournalRow) =>
      row.kind === "message" && row.role === "user" && isTarget(reportedThreadOf(this.journal.rowMessage(row), row.client_msg_id) ?? "");
    const noteReport = (row: JournalRow) => {
      if (isReport(row)) reportTurns.add(row.turn_id);
    };
    const picturesOf = async (row: JournalRow): Promise<string[]> => {
      const named = picturesNamedIn(this.journal.rowMessage(row));
      // A row whose message was stored aside may show none of them. A person's row with smaller pictures names each one.
      if (!row.spill_key || (row.role === "user" && named.length > 0)) return named;
      return [...named, ...picturesNamedIn(await this.archive.readSpill(row.spill_key))];
    };
    const noteMixed = async (row: JournalRow) => {
      if (row.kind === "message" && row.role === "user" && reportTurns.has(row.turn_id) && !isReport(row)) {
        mixedTurns.add(row.turn_id);
      }
      if (row.kind === "message" && reportTurns.has(row.turn_id)) {
        for (const ref of await picturesOf(row)) pictures.add(ref);
      }
    };
    const lifecycleOfTarget = (row: JournalRow): boolean => {
      if (row.kind !== "card") return false;
      const turnThread = /^thread:(.+):\d+$/.exec(row.turn_id)?.[1];
      if (turnThread && isTarget(turnThread)) return true;
      const card = this.journal.rowMessage(row) as { type?: unknown; event?: { payload?: { agentId?: unknown } } } | null;
      const agentId = card?.type === "agent-lifecycle" ? card.event?.payload?.agentId : undefined;
      return typeof agentId === "string" && isTarget(agentId);
    };
    const erases = (row: JournalRow): boolean => {
      if (lifecycleOfTarget(row)) return true;
      if (row.kind !== "message" || !reportTurns.has(row.turn_id)) return false;
      return !mixedTurns.has(row.turn_id) || isReport(row);
    };
    const saveScan = () =>
      this.ctx.storage.put(ERASE_AGENT_THREADS_SCAN_KEY, {
        ...scan,
        reportTurns: [...reportTurns],
        mixedTurns: [...mixedTurns],
        pictures: [...pictures],
      } satisfies EraseAgentThreadsScan);
    const now = Date.now();
    const segments = this.journal.committedSegments();
    let budget = ERASE_AGENT_THREADS_SEGMENTS_PER_REQUEST;
    /** After everything else: deletes the erased pictures that nothing left in the chat names. False when there is more to read. */
    const forgetPictures = async (): Promise<boolean> => {
      const keep = async (row: JournalRow) => {
        for (const ref of await picturesOf(row)) pictures.delete(ref);
      };
      for (const segment of segments) {
        if (pictures.size === 0) break;
        if (segment.first_seq < scan.keptFrom!) continue;
        if (budget <= 0) {
          await saveScan();
          return false;
        }
        budget -= 1;
        for (const row of await this.archive.segmentRows(segment)) await keep(row);
        scan.keptFrom = segment.last_seq + 1;
      }
      if (pictures.size > 0) for (const row of this.journal.hotMessageRows()) await keep(row);
      await this.images.forget([...pictures]);
      await this.ctx.storage.delete(ERASE_AGENT_THREADS_SCAN_KEY);
      return true;
    };
    if (scan.keptFrom !== undefined) return json({ done: await forgetPictures(), erased: scan.erased });
    while (scan.phase <= 3) {
      const segment = segments.find((candidate) => candidate.first_seq >= scan.cursor);
      if (!segment) {
        if (scan.phase === 1) for (const row of this.journal.hotMessageRows()) noteReport(row);
        if (scan.phase === 2) for (const row of this.journal.hotMessageRows()) await noteMixed(row);
        if (scan.phase === 3) break;
        scan.phase += 1;
        scan.cursor = 0;
        // From here the reports empty: a retry has to know already which turns were theirs and what they showed.
        if (scan.phase === 3 && reportTurns.size > 0) await saveScan();
        continue;
      }
      if (budget === 0) break;
      budget -= 1;
      const rows = await this.archive.segmentRows(segment);
      if (scan.phase === 1) for (const row of rows) noteReport(row);
      else if (scan.phase === 2) for (const row of rows) await noteMixed(row);
      else if (rows.some(erases)) {
        await this.archive.rewriteSegment(segment, (row) => {
          if (!erases(row)) return row;
          scan.erased += 1;
          if (row.spill_key) this.journal.queueErasedSpill(row.spill_key, now);
          this.journal.forgetSearchRow(row.seq);
          return this.journal.erasedRow(row);
        });
      }
      scan.cursor = segment.last_seq + 1;
    }
    const finished = scan.phase === 3 && !segments.some((candidate) => candidate.first_seq >= scan.cursor);
    if (!finished) {
      await saveScan();
      log("info", "agent_threads_erase_progress", {
        conversationId: this.conversationId(),
        phase: scan.phase,
        cursor: scan.cursor,
        segments: segments.length,
        erased: scan.erased,
      });
      return json({ done: false, phase: scan.phase, cursor: scan.cursor });
    }
    const hot = this.journal.hotMessageRows();
    const erased = scan.erased + this.journal.eraseHotMessages(hot.filter(erases).map((row) => row.seq), now);
    // Kept first: a stop between here and the new epoch must not make the retry look like nothing was erased.
    if (erased > scan.erased || pictures.size > 0) {
      scan.erased = erased;
      await saveScan();
    }
    const piEntries = await this.erasePiAgentThreads(isTarget, pictures, saveScan);
    if (erased + piEntries > 0) {
      await this.archive.drainPurge();
      const epoch = await this.journal.renewEpoch();
      await this.erasedSpan();
      this.hub.closeAll(CLOSE_INTERNAL);
      void this.index.flush({ activity: "idle", updatedAt: now }).catch(() => undefined);
      log("info", "agent_threads_erased", { conversationId: this.conversationId(), erased, piEntries, epoch });
    }
    scan.keptFrom = 0;
    await saveScan();
    return json({ done: await forgetPictures(), erased, piEntries });
  }
  private erasedSummariesInFlight?: Promise<ErasedSpan | null>;

  /**
   * Where this conversation's erased messages begin, or null without any. The first time after an erase it also takes
   * away what may still repeat them: context summaries, the stored checkpoint and the cloud's Claude Code sessions. Only
   * an erase raises the epoch, so each one is looked at once. A conversation that can't be looked through opens without
   * its summaries and is tried again the next time.
   */
  protected erasedSpan(): Promise<ErasedSpan | null> {
    this.erasedSummariesInFlight ??= this.findErasedSpan().finally(() => {
      this.erasedSummariesInFlight = undefined;
    });
    return this.erasedSummariesInFlight;
  }

  /** What computers are told, so that each cleans its own copy before it answers here again. */
  protected async erasedForComputers(): Promise<JournalErased | undefined> {
    if (!(await this.erasedSpan())) return undefined;
    const { epoch } = this.journal.meta();
    const saved = await this.ctx.storage.get<ErasedRecord>(ERASED_SPAN_KEY);
    return saved?.epoch === epoch ? { epoch, at: saved.cleanedAt } : undefined;
  }

  private async findErasedSpan(): Promise<ErasedSpan | null> {
    const { epoch, owner_id: owner } = this.journal.meta();
    if (!owner || epoch <= 1 || this.purged()) return null;
    const saved = await this.ctx.storage.get<ErasedRecord>(ERASED_SPAN_KEY);
    const seen = saved?.epoch === epoch ? saved : undefined;
    if (seen?.checked) return seen.span;
    // Nothing may change an open store under it. It opened without its old summaries; the next opening tries again.
    if (this.piRuntime) return { seq: 0, at: 0 };
    // Summaries written after the first look were written without the old ones, so they stay.
    const cleanedAt = seen?.cleanedAt ?? Date.now();
    let span: ErasedSpan | null = null;
    let checked = true;
    let forgotten = seen?.forgotten === true;
    try {
      span = await this.firstErased();
    } catch (error) {
      checked = false;
      span = { seq: 0, at: 0 };
      log("error", "erased_summaries_unreadable", { conversationId: this.conversationId(), message: errorMessage(error) });
    }
    if (span) {
      const { at } = span;
      const covers = (record: unknown) => {
        const written = summaryWrittenAt(record) ?? at;
        return isStandingSummary(record) && written >= at && written < cleanedAt;
      };
      const summaries = await this.dropPiSummaries(covers);
      if (!seen) {
        const sessions = await this.ctx.storage.list({ prefix: CLAUDE_CODE_SESSION_KEY });
        const sessionKeys = [...sessions.keys()];
        for (let index = 0; index < sessionKeys.length; index += 128) await this.ctx.storage.delete(sessionKeys.slice(index, index + 128));
        // Its place stays, so the next turn here doesn't catch up on everything a computer said since the last one.
        const checkpoint = await this.ctx.storage.get<JournalCheckpoint>(JOURNAL_CHECKPOINT_KEY);
        if (checkpoint) {
          const { throughSeq } = checkpoint;
          const summary = throughSeq < span.seq ? checkpoint.summary : standInSummary(undefined, throughSeq);
          await this.ctx.storage.put(JOURNAL_CHECKPOINT_KEY, { summary, throughSeq, epoch });
        }
      }
      forgotten ||= await this.forgetClaudeSession();
      checked &&= forgotten;
      let archived = 0;
      try {
        archived = await this.archive.rewritePiEntries(
          async (entries) => new Set(entries.filter(({ record }) => covers(record)).map(({ id }) => id)),
        );
      } catch (error) {
        checked = false;
        log("error", "erased_summaries_archive_failed", { conversationId: this.conversationId(), message: errorMessage(error) });
      }
      log("info", "erased_summaries_dropped", {
        conversationId: this.conversationId(),
        epoch,
        summaries,
        archived,
        checked,
      });
    }
    await this.ctx.storage.put(ERASED_SPAN_KEY, { epoch, span, checked, cleanedAt, ...(forgotten ? { forgotten } : {}) } satisfies ErasedRecord);
    return span;
  }

  /** Deletes the copy a computer synced of this conversation's Claude session, which may hold what was erased. */
  private async forgetClaudeSession(): Promise<boolean> {
    try {
      const identity = this.indexIdentity();
      if (!identity) throw new Error("The conversation's owner isn't known yet.");
      const response = (await this.ownerGate(identity.ownerId).ownerInternal({
        name: "history.forgetSession",
        args: { threadId: this.conversationId(), epoch: this.journal.meta().epoch },
        ownerGeneration: identity.ownerGeneration,
      })) as RpcResponse;
      if (!response.ok) throw new Error(response.error.message);
      return true;
    } catch (error) {
      log("error", "erased_session_copy_kept", { conversationId: this.conversationId(), message: errorMessage(error) });
      return false;
    }
  }

  /** One attempt at writing the notes up to a message again; each such place allows two. */
  protected async claimSummaryRebuild(through: string): Promise<boolean> {
    return await this.ctx.storage.transaction(async (txn) => {
      const { epoch } = this.journal.meta();
      const found = await txn.get<ErasedRecord>(ERASED_SPAN_KEY);
      const saved = epoch > 1 ? found : (found ?? { epoch, span: null, checked: true, cleanedAt: 0 });
      if (!saved?.checked || saved.epoch !== epoch) return false;
      const used = (saved.through ?? "") === through ? (saved.rebuilds ?? 0) : 0;
      if (used >= SUMMARY_REBUILD_ATTEMPTS) return false;
      await txn.put(ERASED_SPAN_KEY, { ...saved, rebuilds: used + 1, through });
      return true;
    });
  }

  /** The conversation's messages from before that one that the model may read, the newest `maxChars` of them in order. */
  protected async messagesBefore({ seq, at }: { seq?: number; at: number }, maxChars: number): Promise<AgentMessage[]> {
    const pages: AgentMessage[][] = [];
    let room = maxChars;
    let held = 0;
    const take = (rows: readonly JournalRow[]) => {
      const page: AgentMessage[] = [];
      for (let index = rows.length - 1; index >= 0 && room > 0; index -= 1) {
        const row = rows[index]!;
        if (row.kind !== "message" || row.model_skip === 1 || (seq === undefined ? row.created_at >= at : row.seq >= seq)) continue;
        const message = this.journal.rowMessage(row) as AgentMessage | null;
        if (!message) continue;
        // The notes get only the start of a tool's result, so a long one takes no more room than that.
        room -= row.role === "toolResult" ? Math.min(row.bytes, EARLIER_TOOL_RESULT_CHARS) : row.bytes;
        held += row.bytes;
        if (held > EARLIER_HELD_BYTES) room = 0;
        page.unshift(message);
      }
      pages.unshift(page);
    };
    take(this.journal.hotMessageRows());
    for (const segment of [...this.journal.committedSegments()].sort((a, b) => b.first_seq - a.first_seq)) {
      if (room <= 0) break;
      take(await this.archive.segmentRows(segment));
    }
    return pages.flat();
  }

  private async firstErased(): Promise<ErasedSpan | null> {
    const found = (rows: readonly JournalRow[]): ErasedSpan | null => {
      const row = rows.find((candidate) => candidate.kind === "message" && candidate.model_skip === 1 && isErasedMessage(this.journal.rowMessage(candidate)));
      return row ? { seq: row.seq, at: row.created_at } : null;
    };
    for (const segment of this.journal.committedSegments()) {
      const rows = await this.archive.segmentRows(segment);
      if (rows.length === 0) throw new Error(`The archived messages from ${segment.first_seq} could not be read.`);
      const span = found(rows);
      if (span) return span;
    }
    return found(this.journal.hotMessageRows());
  }

  private hasPiStore(): boolean {
    return (
      this.ctx.storage.sql
        .exec<{ count: number }>(
          `SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'
            AND name IN ('conversations', 'entries', 'tasks', 'submissions', 'documents', 'document_revisions', 'record_ids')`,
        )
        .one().count >= 7
    );
  }

  private async dropPiSummaries(covers: (record: unknown) => boolean): Promise<number> {
    if (!this.hasPiStore()) return 0;
    const [{ dropErasedSummaries }, { piDatabase, PI_CHUNK_PREFIX, readHotPiJson }] = await Promise.all([
      import("@stella/agent/storage/agent-thread-scrub"),
      import("../pi-sqlite.js"),
    ]);
    return await dropErasedSummaries(piDatabase(this.ctx.storage), covers, {
      prefix: PI_CHUNK_PREFIX,
      read: (stored) => readHotPiJson(this.ctx.storage.sql, stored),
    });
  }
  private async erasePiAgentThreads(
    isTarget: (threadId: string) => boolean,
    pictures: Set<string>,
    savePictures: () => Promise<void>,
  ): Promise<number> {
    const tables = this.ctx.storage.sql
      .exec<{ count: number }>(
        `SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'
          AND name IN ('conversations', 'entries', 'tasks', 'submissions', 'documents', 'document_revisions', 'record_ids')`,
      )
      .one().count;
    if (tables < 7) return 0;
    const pi = this.piRuntime;
    this.piRuntime = undefined;
    const runtime = await pi?.catch(() => undefined);
    await runtime?.close().catch(() => undefined);
    const [{ scrubAgentThreads, reportTurnEntries }, { clearPendingPiDetails, piDatabase, PI_CHUNK_PREFIX, readHotPiJson, readPiJson }] = await Promise.all([
      import("@stella/agent/storage/agent-thread-scrub"),
      import("../pi-sqlite.js"),
    ]);
    clearPendingPiDetails(this.ctx.storage.sql);
    // Pictures of a cloud turn are named here only, not in the chat's rows.
    const named = (): Set<string> => {
      const found = new Set<string>();
      for (let after = 0; ; ) {
        const rows = this.ctx.storage.sql.exec<{ id: number; record: string }>("SELECT id, record FROM entries WHERE id > ? ORDER BY id LIMIT 20", after).toArray();
        for (const { record } of rows) for (const ref of picturesNamedIn(readPiJson(this.ctx.storage.sql, record))) found.add(ref);
        if (rows.length < 20) return found;
        after = rows[rows.length - 1]!.id;
      }
    };
    // Noted before anything goes, so that a retry knows them too. Those still named afterwards come off again below.
    const before = named();
    for (const ref of before) pictures.add(ref);
    if (before.size > 0) await savePictures();
    const scrub = await scrubAgentThreads(
      piDatabase(this.ctx.storage),
      isTarget,
      { prefix: PI_CHUNK_PREFIX, read: (stored) => readHotPiJson(this.ctx.storage.sql, stored) },
      { dropSummaries: true },
    );
    const kept = before.size > 0 ? named() : before;
    const archived = await this.archive.rewritePiEntries(async (entries) => {
      const gone = reportTurnEntries(
        entries.map((entry) => ({
          id: entry.id,
          kind: String((entry.record as { kind?: unknown } | null)?.kind ?? ""),
          record: JSON.stringify(entry.record),
        })),
        isTarget,
      );
      const known = pictures.size;
      for (const { id, record } of entries) for (const ref of picturesNamedIn(record)) (gone.has(id) ? pictures : kept).add(ref);
      if (pictures.size > known) await savePictures();
      return gone;
    }, async (entries) => {
      const known = pictures.size;
      for (const { record } of entries) for (const ref of picturesNamedIn(record)) pictures.add(ref);
      if (pictures.size > known) await savePictures();
    });
    for (const ref of kept) pictures.delete(ref);
    return scrub.entries + scrub.conversations + archived;
  }
  private purgeInFlight?: Promise<{ body: Record<string, unknown>; status: number }>;

  protected async handlePurge(request: Request): Promise<Response> {
    // The purge erases this conversation for the account asking. One bound to a different account (its id was purged
    // before and another account has since started a conversation under it) is not that account's to erase.
    const asked = (await request.json().catch(() => null)) as { ownerId?: unknown } | null;
    const askingOwner = typeof asked?.ownerId === "string" ? asked.ownerId : "";
    const boundOwner = this.journal.meta().owner_id;
    if (boundOwner && askingOwner && boundOwner !== askingOwner) {
      log("error", "conversation_purge_owner_mismatch", { conversationId: this.conversationId() });
      return json({ purged: false, error: "owner_mismatch" }, 403);
    }
    this.purgeInFlight ??= this.purgeOnce().finally(() => {
      this.purgeInFlight = undefined;
    });
    const { body, status } = await this.purgeInFlight;
    return json(body, status);
  }

  private async purgeOnce(): Promise<{ body: Record<string, unknown>; status: number }> {
    const now = Date.now();
    const identity = this.indexIdentity();
    this.journal.markDeleted(now);
    this.sealed = true;
    this.archive.seal();
    this.hub.closeAll(CLOSE_DELETED);
    const pi = this.piRuntime;
    this.piRuntime = undefined;
    const runtime = await pi?.catch(() => undefined);
    if (runtime) {
      await runtime.discard().then(
        (runs) => log("info", "pi_purge_discarded", { runs }),
        (error: unknown) =>
          log("error", "pi_purge_discard_failed", {
            message: errorMessage(error),
          }),
      );
    }
    await this.archive.quiesce();
    await this.journal.bootstrap();
    const enqueued = new Set<string>();
    const enqueueNewKeys = (): number => {
      const keys = [
        ...this.journal.allSegmentKeys(),
        ...this.journal.allSpillKeys(),
        ...this.archive.piEntryArchiveKeys(),
      ].filter((key) => !enqueued.has(key));
      for (const key of keys) enqueued.add(key);
      this.journal.enqueuePurge(keys, now);
      return keys.length;
    };
    enqueueNewKeys();
    let { pending } = await this.archive.drainPurge();
    const images = await this.images.purge().catch((error: unknown) => {
      log("error", "conversation_images_purge_failed", { message: errorMessage(error) });
      return { deleted: 0, done: false };
    });
    if (!images.done) pending += 1;
    if (pending === 0 && enqueueNewKeys() > 0) {
      pending = (await this.archive.drainPurge()).pending;
    }
    if (pending === 0 && !(await this.archive.sweepPiEntries())) pending++;
    if (pending > 0) {
      log("error", "conversation_purge_incomplete", {
        conversationId: this.conversationId(),
        pending,
      });
      return { body: { purged: false, pending }, status: 202 };
    }
    const purgedId = this.conversationId();
    await this.ctx.storage.deleteAll();
    const dropped: ChatTurnRequest[] = [];
    await this.ctx.blockConcurrencyWhile(async () => {
      const stragglers = await this.ctx.storage.list<ChatTurnRequest>({
        prefix: "queued:",
      });
      for (const [key, straggler] of stragglers) {
        dropped.push(straggler);
        await this.ctx.storage.delete(key);
      }
      await this.ctx.storage.deleteAlarm();
      if (stragglers.size > 0) {
        log("info", "conversation_purge_dropped_queued", {
          conversationId: this.ctx.id.name ?? "",
          dropped: stragglers.size,
        });
      }
    });
    for (const straggler of dropped) await this.releaseOwnerGate(straggler);
    // `deleteAll()` drops the tables while this instance keeps serving.
    await this.journal.bootstrap();
    if (this.ctx.id.name) this.journal.setConversationId(this.ctx.id.name);
    if (identity) {
      await this.deferOwnerEvents([
        {
          ...this.ownerEventBase(identity, purgedId),
          kind: "conversation.deleted",
          conversationId: purgedId,
          deletedAt: now,
        } satisfies ConversationDeletedEvent,
      ]).catch(() => undefined);
    }
    log("info", "conversation_purged", { conversationId: purgedId });
    return { body: { purged: true }, status: 200 };
  }
}
