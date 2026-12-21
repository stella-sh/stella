import { messageForSyncedHistory } from "@stella/contracts/inline-views";
import { publishCloudFiles } from "../publish-cloud-files.js";
import type { StellaUsageLimitReason } from "@stella/contracts/stella-usage-limit";
import type { SafeguardBlockInfo } from "@stella/contracts/safeguard-block";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@stella/runtime/kernel/agent-core/types.js";
import { assistantMessageHasUsableOutput } from "@stella/runtime/kernel/agent-runtime/run-shared.js";
import type { TurnEventEvent } from "@stella/contracts/turn-plane/owner-events";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import type { AnswerEngine } from "@stella/contracts/telemetry/answer-engine";
import { attachmentImageKey, prepareAttachmentImage } from "../attachment-images.js";
import { sha256Hex } from "../hash.js";
import { deliverOwnerEvents } from "../owner-events.js";
import { ownerGateStub } from "../rpc-release.js";
import { crewScopeForConversation } from "../slack/scope.js";
import { unwrapRpc } from "../owner-store/errors.js";
import {
  CONTEXT_MAX_SPILL_HYDRATIONS,
  type ConversationCard,
  MAX_ROW_BYTES,
  type MessageRole,
  type TurnPhase,
  utf8Length,
} from "../conversation-types.js";
import { Journal } from "../journal.js";
import type {
  ChatTurnRequest,
  CloudTurnPhase,
  LocalTurnLease,
  OwedTerminal,
} from "./types.js";
import { settleCutOffs } from "./cut-off-asks.js";
import {
  CHAT_TURN_PHASE_KEY,
  LOCAL_TURN_LEASE_KEY,
  TERMINAL_DELIVERY_ATTEMPTS,
  turnEventSeqKey,
  TERMINAL_STATUS,
} from "./constants.js";
import {
  json,
  errorMessage,
  log,
  sharesUserChat,
} from "./support.js";
import { fitMessage } from "./fit-message.js";
import { OrchestratorOwner } from "./owner.js";

export abstract class OrchestratorTurnLifecycle extends OrchestratorOwner {
  protected nextTurnEventSeq(turnId: string): Promise<number> {
    const tail: Promise<unknown> = this.eventSeqTail ?? Promise.resolve();
    const work = tail.then(async () => {
      const key = turnEventSeqKey(turnId);
      const next = ((await this.getTurnState<number>(key)) ?? 0) + 1;
      await this.putTurnState({ [key]: next });
      return next;
    });
    this.eventSeqTail = work.catch(() => undefined);
    return work;
  }

  protected async emitTurnEvent(
    turn: ChatTurnRequest,
    eventKind: string,
    payload: unknown,
    options: {
      terminal?: boolean;
      eventSeq?: number;
      errorMessage?: string;
      resultJson?: string;
      deferred?: boolean;
      began?: boolean;
    } = {},
  ): Promise<number> {
    const eventSeq =
      options.eventSeq ?? (await this.nextTurnEventSeq(turn.turnId));
    const event = this.turnEvent(turn, eventKind, payload, eventSeq, options);
    if (options.deferred || event.terminal)
      await this.deferOwnerEvents([event]);
    else await deliverOwnerEvents(this.env, [event]);
    return eventSeq;
  }

  protected turnEvent(
    turn: ChatTurnRequest,
    eventKind: string,
    payload: unknown,
    eventSeq: number,
    options: { terminal?: boolean; errorMessage?: string; resultJson?: string; began?: boolean },
  ): TurnEventEvent {
    const terminal = options.terminal === true;
    return {
      ...this.ownerEventBase(turn, `${turn.turnId}:${eventSeq}`),
      kind: "turn.event",
      turnId: turn.turnId,
      sessionId: turn.sessionId,
      eventSeq,
      eventKind,
      payload,
      terminal,
      ...(terminal
        ? { terminalStatus: TERMINAL_STATUS[eventKind] ?? "failed" }
        : {}),
      ...(terminal && options.began !== undefined ? { began: options.began } : {}),
      ...(options.errorMessage ? { errorMessage: options.errorMessage } : {}),
      ...(options.resultJson ? { resultJson: options.resultJson } : {}),
      createdAt: Date.now(),
    };
  }

  protected async terminalEventSeq(
    turn: ChatTurnRequest,
    owed: OwedTerminal,
  ): Promise<number> {
    if (owed.eventSeq !== undefined) return owed.eventSeq;
    const eventSeq = await this.nextTurnEventSeq(turn.turnId);
    owed.eventSeq = eventSeq;
    await this.ctx.blockConcurrencyWhile(async () => {
      const phase = await this.turnPhase();
      if (phase?.s === "terminal" && phase.turnId === turn.turnId) {
        await this.putTurnState({
          [CHAT_TURN_PHASE_KEY]: { ...phase, owed: { ...phase.owed, eventSeq } },
        });
      }
    });
    return eventSeq;
  }

  protected async owedTerminal(
    turn: ChatTurnRequest,
  ): Promise<OwedTerminal | null> {
    const phase = await this.turnPhase();
    return phase?.s === "terminal" && phase.turnId === turn.turnId
      ? phase.owed
      : null;
  }

  protected async turnDecided(turnId: string): Promise<boolean> {
    const phase = await this.turnPhase();
    return phase?.turnId === turnId && phase.s === "terminal";
  }

  protected async claimTerminal(
    turnId: string,
    owed: OwedTerminal,
  ): Promise<OwedTerminal> {
    return await this.ctx.blockConcurrencyWhile(async () => {
      const phase = await this.turnPhase();
      if (phase?.turnId !== turnId) return owed;
      if (phase.s === "terminal") return phase.owed;
      await this.putTurnState({
        [CHAT_TURN_PHASE_KEY]: {
          s: "terminal",
          turnId,
          owed,
          delivered: false,
          attempts: 0,
        } satisfies CloudTurnPhase,
      });
      return owed;
    });
  }

  protected async markTerminalDelivered(turnId: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const phase = await this.turnPhase();
      if (phase?.s !== "terminal" || phase.turnId !== turnId) return;
      await this.putTurnState({
        [CHAT_TURN_PHASE_KEY]: { ...phase, delivered: true },
      });
    });
  }

  protected async deliverTerminal(
    turn: ChatTurnRequest,
    owed: OwedTerminal,
    options: { retry?: boolean } = {},
  ): Promise<boolean> {
    try {
      const eventSeq = await this.terminalEventSeq(turn, owed);
      await this.emitTurnEvent(
        turn,
        owed.kind,
        owed.payload ?? { message: owed.message },
        {
          terminal: true,
          eventSeq,
          began: eventSeq > 1,
          ...(owed.kind !== "completed" ? { errorMessage: owed.message } : {}),
          ...(owed.resultJson ? { resultJson: owed.resultJson } : {}),
        },
      );
      await this.markTerminalDelivered(turn.turnId);
      return true;
    } catch (error) {
      const abandoned = await this.ctx.blockConcurrencyWhile(async () => {
        const phase = await this.turnPhase();
        if (phase?.s !== "terminal" || phase.turnId !== turn.turnId) return false;
        const attempts = phase.attempts + (options.retry ? 1 : 0);
        const give = attempts > TERMINAL_DELIVERY_ATTEMPTS;
        await this.putTurnState({
          [CHAT_TURN_PHASE_KEY]: { ...phase, attempts, delivered: give },
        });
        if (!give) await this.armAlarmNoLaterThan(Date.now() + 30_000);
        return give;
      });
      if (abandoned) {
        log("error", "terminal_delivery_abandoned", {
          turnId: turn.turnId,
          message: errorMessage(error),
        });
      }
      return false;
    }
  }

  protected async completeChatTurn(
    turn: ChatTurnRequest,
    finalText: string,
    started: number,
  ): Promise<Response> {
    const wallClockMs = Math.round(performance.now() - started);
    await publishCloudFiles(this.env, turn, finalText).catch(() =>
      log("error", "chat_linked_files_failed", { turnId: turn.turnId }),
    );
    const completedOwed: OwedTerminal = {
      kind: "completed",
      message: "",
      payload: { text: finalText, wallClockMs },
      resultJson: JSON.stringify({ finalText }),
      eventSeq: await this.nextTurnEventSeq(turn.turnId),
    };
    if ((await this.claimTerminal(turn.turnId, completedOwed)) !== completedOwed) {
      await this.afterTerminal(turn);
      return json({ ok: false, canceled: true });
    }
    this.recordTerminal(turn, "completed", undefined, wallClockMs);
    await settleCutOffs(this.ctx.storage, turn, false);
    await this.releaseSupersededReplyHold(turn, null);
    await this.deliverTerminal(turn, completedOwed);
    await this.afterTerminal(turn);
    await this.ctx.blockConcurrencyWhile(async () => {
      const queued = await this.ctx.storage.list({
        prefix: "queued:",
        limit: 1,
      });
      if (queued.size === 0) {
        const phase = await this.turnPhase();
        if (
          (phase?.s === "terminal" && !phase.delivered) ||
          (await this.hasMaintenanceDebt())
        ) {
          const retryAt = Date.now() + 30_000;
          await this.armAlarmNoLaterThan(retryAt);
        } else {
          await this.ctx.storage.deleteAlarm();
        }
      }
    });
    log("info", "chat_turn_completed", {
      turnId: turn.turnId,
      conversationId: turn.conversationId,
      wallClockMs: Math.round(performance.now() - started),
    });
    return json({ ok: true, text: finalText });
  }

  protected async loadChatAttachmentImages(
    turn: ChatTurnRequest,
    signal?: AbortSignal,
  ): Promise<ImageContent[]> {
    const paths = (turn.attachments ?? []).slice(0, 4);
    if (paths.length === 0) return [];
    const started = performance.now();
    try {
      signal?.throwIfAborted();
      const crew = await crewScopeForConversation(this.env, turn.conversationId);
      const payload = unwrapRpc(
        await this.ownerGate(turn.ownerId).ownerInternal({
          name: "drive.turnAttachments",
          args: { paths },
          ownerGeneration: turn.ownerGeneration,
          ...(crew ? { crew } : {}),
        }),
      ) as {
        attachments?: Array<{ path: string; contentType: string; sizeBytes: number; key?: string }>;
      };
      signal?.throwIfAborted();
      const rpcMs = Math.round(performance.now() - started);
      const via: Record<string, number> = {};
      const results = await Promise.all(
        (payload.attachments ?? []).map(async (entry) => {
          if (!entry.key) return null;
          const driveKey = entry.key;
          const name = await sha256Hex(driveKey);
          try {
            const ready = await this.images.adopt(await attachmentImageKey(turn.ownerId, driveKey), name);
            signal?.throwIfAborted();
            if (ready !== "missing") {
              via[ready ? "ready" : "unusable"] = (via[ready ? "ready" : "unusable"] ?? 0) + 1;
              return ready;
            }
            const prepared = await prepareAttachmentImage(this.env, {
              ownerId: turn.ownerId,
              driveKey,
              contentType: entry.contentType,
              sizeBytes: entry.sizeBytes,
            });
            signal?.throwIfAborted();
            const adopted = prepared ? await this.images.adopt(prepared.key, name) : null;
            const outcome = adopted && adopted !== "missing" ? (prepared?.via ?? "ready") : "unusable";
            via[outcome] = (via[outcome] ?? 0) + 1;
            return adopted && adopted !== "missing" ? adopted : null;
          } catch (error) {
            signal?.throwIfAborted();
            via.failed = (via.failed ?? 0) + 1;
            log("error", "chat_attachment_prepare_failed", {
              turnId: turn.turnId,
              message: errorMessage(error),
            });
            return null;
          }
        }),
      );
      const images = results.filter((image): image is ImageContent => image !== null);
      log("info", "chat_attachments_loaded", {
        turnId: turn.turnId,
        conversationId: turn.conversationId,
        requested: paths.length,
        images: images.length,
        totalMs: Math.round(performance.now() - started),
        rpcMs,
        ...via,
      });
      return images;
    } catch (error) {
      signal?.throwIfAborted();
      log("error", "chat_attachment_hydration_failed", {
        turnId: turn.turnId,
        message: errorMessage(error),
      });
      return [];
    }
  }

  protected async resolveTurnLocale(
    turn: ChatTurnRequest,
    assertActive?: () => void,
  ): Promise<string | undefined> {
    assertActive?.();
    try {
      const carried = turn.locale?.trim();
      if (carried && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(carried)) {
        const stored = await this.ctx.storage.get<string>("locale");
        assertActive?.();
        if (stored !== carried) {
          assertActive?.();
          await this.ctx.storage.put("locale", carried);
          assertActive?.();
        }
        return carried;
      }
      const stored = await this.ctx.storage.get<string>("locale");
      assertActive?.();
      return stored;
    } catch {
      assertActive?.();
      return undefined;
    }
  }

  protected bindConversation(turn: ChatTurnRequest): void {
    this.journal.setConversationId(turn.conversationId);
    const meta = this.journal.meta();
    if (!meta.owner_id) {
      this.journal.bindOwner({
        ownerId: turn.ownerId,
        ownerGeneration: turn.ownerGeneration,
        createdAt: turn.queuedAt ?? Date.now(),
        title: turn.title ?? "",
        conversationId: turn.conversationId,
      });
    } else if (meta.owner_id !== turn.ownerId) {
      throw new Error("This conversation belongs to a different owner.");
    }
    if (turn.title) this.journal.setTitle(turn.title);
  }

  protected appendProduced(
    turn: ChatTurnRequest,
    produced: AgentMessage,
    target: { writer: string; writerKey: string; streamId: string | null },
  ): ReturnType<Journal["appendMessage"]> | null {
    const { streamId } = target;
    const message = messageForSyncedHistory(produced);
    const role = (message as { role?: string }).role;
    if (role !== "user" && role !== "assistant" && role !== "toolResult")
      return null;
    // Anthropic rejects every later request of a conversation whose history holds an assistant message with no usable output.
    if (!assistantMessageHasUsableOutput(message)) return null;
    let stored = message;
    let payloadJson = JSON.stringify(message);
    if (utf8Length(payloadJson) > MAX_ROW_BYTES) {
      stored = fitMessage(message, MAX_ROW_BYTES);
      payloadJson = JSON.stringify(stored);
      log("error", "conversation_row_truncated", {
        turnId: turn.turnId,
        role,
        bytes: utf8Length(JSON.stringify(message)),
      });
    }
    const appended = this.journal.appendMessage({
      turnId: turn.turnId,
      writer: target.writer,
      writerKey: target.writerKey,
      role: role as MessageRole,
      message: stored,
      payloadJson,
      ...(role === "assistant" && streamId ? { streamId } : {}),
    });
    this.journal.setTurnSpan(turn.turnId, appended.seq);
    return appended;
  }

  protected async hydrateWindow(
    selection: ReturnType<Journal["selectWindow"]>,
  ): Promise<AgentMessage[]> {
    if (selection.spilled.length === 0) return selection.messages;
    const messages = selection.messages.slice();
    const now = Date.now();
    let hydrated = 0;
    for (const entry of [...selection.spilled].reverse()) {
      if (hydrated < CONTEXT_MAX_SPILL_HYDRATIONS) {
        const payload = await this.archive
          .readSpill(entry.spillKey)
          .catch(() => null);
        if (payload) {
          messages[entry.index] = payload as AgentMessage;
          hydrated += 1;
          continue;
        }
      } else {
        this.journal.markModelSkip(entry.seq);
      }
      messages[entry.index] = this.journal.omittedPlaceholder(
        entry.role,
        now,
        entry.toolCallId,
      );
    }
    return messages;
  }

  protected recordTerminal(
    turn: ChatTurnRequest,
    phase: TurnPhase,
    notice?: string,
    wallClockMs?: number,
    safeguard?: SafeguardBlockInfo,
    stellaLimit?: StellaUsageLimitReason,
  ): void {
    try {
      const now = Date.now();
      const row = this.journal.appendTurn({
        turnId: turn.turnId,
        writer: "orchestrator",
        writerKey: `turn:${turn.turnId}:phase:${phase}`,
        phase,
        lane: turn.lane ?? "chat",
        source: turn.source,
        notice,
        wallClockMs,
        ...(safeguard ? { safeguard } : {}),
        ...(stellaLimit ? { stellaLimit } : {}),
        createdAt: now,
      });
      this.journal.setTurnSpan(turn.turnId, row.seq);
      this.journal.setTurnTerminal(turn.turnId, phase, now);
      this.publish(row.record);
      if (phase === "completed" && sharesUserChat(turn)) this.noteAnsweredBy(turn);
    } catch (error) {
      log("error", "conversation_terminal_record_failed", {
        turnId: turn.turnId,
        phase,
        message: errorMessage(error),
      });
    } finally {
      this.live = null;
      this.hub.endTurn(turn.turnId);
    }
    void this.publishStagedWakeCards(turn.turnId).catch((error: unknown) =>
      log("error", "conversation_wake_cards_failed", {
        turnId: turn.turnId,
        message: errorMessage(error),
      }),
    );
  }

  private answeredToday = { day: "", engines: new Set<AnswerEngine>() };

  protected noteAnsweredBy(turn: Pick<ChatTurnRequest, "ownerId" | "ownerGeneration" | "turnId">): void {
    const engine = this.journal.answerEngineOfTurn(turn.turnId);
    if (!engine) return;
    const day = new Date().toISOString().slice(0, 10);
    if (this.answeredToday.day !== day) this.answeredToday = { day, engines: new Set() };
    const { engines } = this.answeredToday;
    if (engines.has(engine)) return;
    this.ctx.waitUntil(
      (async () => {
        const response = (await ownerGateStub(this.env.OWNER_GATES, turn.ownerId).ownerInternal({
          name: "answerDays.note",
          args: { engine },
          ownerGeneration: turn.ownerGeneration,
        })) as RpcResponse;
        if (!response.ok) throw new Error(response.error.message);
        if ((response.value as { counted?: boolean }).counted) engines.add(engine);
      })().catch((error: unknown) =>
        log("error", "answer_day_note_failed", { turnId: turn.turnId, message: errorMessage(error) }),
      ),
    );
  }

  protected async afterTerminal(turn: ChatTurnRequest): Promise<void> {
    this.finalizedTurnId = turn.turnId;
    const now = Date.now();
    const indexAt = performance.now();
    await this.index
      .flush({ activity: "idle", updatedAt: now })
      .catch(() => undefined);
    const drainAt = performance.now();
    try {
      this.drainInbox();
    } catch (error) {
      log("error", "conversation_inbox_drain_aborted", {
        turnId: turn.turnId,
        message: errorMessage(error),
      });
    }
    const rolloverAt = performance.now();
    await this.archive.maybeRollover(now);
    log("info", "chat_turn_maintenance", {
      turnId: turn.turnId,
      indexFlushMs: Math.round(drainAt - indexAt),
      inboxMs: Math.round(rolloverAt - drainAt),
      rolloverMs: Math.round(performance.now() - rolloverAt),
    });
  }

  protected async finalizeTerminalTurn(turn: ChatTurnRequest): Promise<void> {
    if (this.finalizedTurnId === turn.turnId) return;
    if (this.current?.turnId === turn.turnId) return;
    await this.afterTerminal(turn);
  }

  protected async turnRunning(): Promise<boolean> {
    const localLease =
      await this.ctx.storage.get<LocalTurnLease>(LOCAL_TURN_LEASE_KEY);
    if (localLease) return true;
    const [turn, queued] = await Promise.all([
      this.ctx.storage.get<ChatTurnRequest>("turn"),
      this.ctx.storage.list<ChatTurnRequest>({
        prefix: "queued:",
        limit: 1,
      }),
    ]);
    if (queued.size > 0) return true;
    if (!turn) return false;
    const phase = await this.turnPhase();
    return phase?.turnId === turn.turnId && phase.s === "running";
  }

  protected drainInbox(): void {
    for (;;) {
      const rows = this.journal.takeInbox(50);
      if (rows.length === 0) return;
      for (const row of rows) {
        try {
          if (row.kind === "card") {
            this.publish(
              this.journal.appendCard({
                turnId: row.turn_id,
                writer: row.writer,
                writerKey: row.writer_key,
                card: JSON.parse(row.payload_json) as ConversationCard,
                createdAt: row.created_at,
              }).record,
            );
          } else if (row.kind === "turn") {
            const detail = JSON.parse(row.payload_json) as {
              phase: TurnPhase;
              lane?: string;
              source?: string;
              notice?: string;
            };
            this.publish(
              this.journal.appendTurn({
                turnId: row.turn_id,
                writer: row.writer,
                writerKey: row.writer_key,
                phase: detail.phase,
                lane: detail.lane,
                source: detail.source,
                notice: detail.notice,
                createdAt: row.created_at,
              }).record,
            );
          } else {
            this.publish(
              this.journal.appendMessage({
                turnId: row.turn_id,
                writer: row.writer,
                writerKey: row.writer_key,
                role: (row.role ?? "user") as MessageRole,
                hidden: row.hidden === 1,
                message: JSON.parse(row.payload_json) as AgentMessage,
                payloadJson: row.payload_json,
                createdAt: row.created_at,
              }).record,
            );
          }
        } catch (error) {
          log("error", "conversation_inbox_drain_failed", {
            writerKey: row.writer_key,
            message: errorMessage(error),
          });
        } finally {
          this.journal.dropInbox(row.id);
        }
      }
    }
  }
}
