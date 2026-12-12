import { readViewAction } from "@stella/contracts/backend/views";
import { canvasActionDisplay } from "@stella/contracts/canvas-actions";
import { assistantRowHasOwnContent, eventRowRendersContent } from "../lib/assistant-row-content";
import { withReplyContext } from "../lib/reply-context";
import { isUiDisplayableChatEvent, isUiHiddenChatMessagePayload } from "@stella/contracts/chat-event-visibility";
import {
  deriveConversationFiles,
  type ConversationFileEntry,
} from "@/features/workspace-display/derive-conversation-files";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { parseReplyRefs } from "@/features/chat/lib/reply-refs";
import { readMessageReaction } from "@stella/contracts/reply-refs";
import type { EventRecord } from "@/features/chat/lib/event-transforms";
import type { MessagePayload } from "@/features/chat/lib/event-transforms";
import {
  isAgentCompletedEvent,
  isAgentStartedEvent,
  isAssistantMessage,
  isUserMessage,
} from "@/features/chat/lib/event-transforms";
import type { MessageRecord } from "@stella/contracts/local-chat";
import { isOrchestratorReservedBuiltinAgentId } from "@stella/contracts/agent-runtime";
import { isOfficePreviewRef } from "@stella/contracts/office-preview";
import { parseReminderMark } from "@stella/contracts/reminders";
import { parseWelcomeMark } from "@stella/contracts/welcome-message";
import { welcomeTextHere } from "@/features/welcome/welcome-text";
import { parseScheduleNoticeCard } from "@stella/contracts/schedule-notice";
import {
  collectTurnSourceDiffPayloads,
  deriveTurnInlineImagePayloads,
  deriveTurnViewPayloads,
  deriveTurnResource,
} from "@/features/chat/lib/derive-turn-resource";
import {
  buildBackgroundTaskLifecycleIndex,
  followUpReplacesActivePredecessor,
  resolveBackgroundTaskCardLifecycle,
  type BackgroundTaskLifecycleIndex,
} from "@/features/chat/lib/background-task-lifecycle";
import type { AgentCompletionSection } from "@/features/chat/lib/agent-completion";
import { deriveTurnMapArtifacts } from "@/features/chat/lib/derive-turn-map-artifacts";
import { deriveTurnConnectPlan } from "@/features/chat/lib/derive-turn-connect-plan";
import { deriveActionCardResults, deriveTurnAskRecords } from "@/features/chat/lib/derive-turn-ask-records";
import { noteActionCardResults } from "@/features/user-ask/card-results-store";
import { filterMessagesForUiDisplay } from "@/features/chat/lib/message-display";
import {
  stabilizeTurnRows,
  type StableTurnRowsState,
} from "@/features/chat/lib/stable-rows";
import { eventRowEqual } from "@/features/chat/lib/row-equality";
import { useDeveloperResourcePreviewsEnabled } from "@/shared/lib/developer-resource-previews";
import type {
  AssistantRowViewModel,
  EventRowViewModel,
  UserRowViewModel,
  VoiceRowState,
} from "@/features/chat/conversation-row-types";
import {
  getDisplayMessageText,
  getDisplayUserText,
  getAttachments,
  getChannelEnvelope,
} from "@/features/chat/lib/message-turn-display";
import {
  assistantScrollFollowKey,
  type AgentResponseTarget,
} from "@/features/chat/streaming/streaming-types";
import { compareIds } from "@stella/contracts/compare-ids";

const sendFailureOf = (payload: unknown): string | undefined => {
  const value =
    payload && typeof payload === "object"
      ? Reflect.get(payload, "sendFailed")
      : undefined;
  return typeof value === "string" && value ? value : undefined;
};

const voiceOf = (payload: unknown): VoiceRowState | undefined => {
  const value =
    payload && typeof payload === "object" ? Reflect.get(payload, "voice") : undefined;
  return value === "transcribing" || value === "failed" || value === "leaving" ? value : undefined;
};

const voiceShapeOf = (payload: unknown): string => {
  const value =
    payload && typeof payload === "object" ? Reflect.get(payload, "voiceShape") : undefined;
  return typeof value === "string" ? value : "";
};

const getMessagePayload = (
  event?: EventRecord | MessageRecord,
): MessagePayload | null => {
  if (!event?.payload || typeof event.payload !== "object") return null;
  return event.payload as MessagePayload;
};

const getOfficePreviewRef = (events: readonly EventRecord[]) => {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event) continue;
    if (event.type !== "tool_result") continue;
    const payload = event.payload as { officePreviewRef?: unknown } | undefined;
    const previewRef = payload?.officePreviewRef;
    if (isOfficePreviewRef(previewRef)) return previewRef;
  }
  return undefined;
};

const asNonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;

export const getBackgroundWork = (
  events: readonly EventRecord[],
):
  | {
      threadIds: string[];
      descriptions: Record<string, string>;
      spawnedAtMs: Record<string, number>;
      statusTexts: Record<string, string>;
      followUpThreadIds: string[];
      startEventIdsByThread: Record<string, string>;
      attemptGenerationsByThread: Record<string, number>;
      rootRunIdsByThread: Record<string, string>;
      cardId: string;
    }
  | undefined => {
  const threadIds: string[] = [];
  const descriptions: Record<string, string> = {};
  const statusTexts: Record<string, string> = {};
  const followUpThreadIds: string[] = [];
  const startEventIdsByThread: Record<string, string> = {};
  const attemptGenerationsByThread: Record<string, number> = {};
  const rootRunIdsByThread: Record<string, string> = {};
  const spawnedAtMs: Record<string, number> = {};
  for (const event of events) {
    if (!isAgentStartedEvent(event)) continue;
    const agentType = asNonEmptyString(event.payload.agentType);
    if (agentType && isOrchestratorReservedBuiltinAgentId(agentType)) {
      continue;
    }
    const agentId = asNonEmptyString(event.payload.agentId);
    if (!agentId) continue;
    if (!threadIds.includes(agentId)) threadIds.push(agentId);
    const description = asNonEmptyString(event.payload.description);
    const priorTimestamp = spawnedAtMs[agentId];
    const priorEventId = startEventIdsByThread[agentId];
    const candidateAttempt =
      typeof event.payload.attemptGeneration === "number" &&
      Number.isInteger(event.payload.attemptGeneration) &&
      event.payload.attemptGeneration >= 0
        ? event.payload.attemptGeneration
        : undefined;
    const priorAttempt = attemptGenerationsByThread[agentId];
    const isLatestOccurrence =
      priorTimestamp === undefined ||
      event.timestamp > priorTimestamp ||
      (event.timestamp === priorTimestamp &&
        (candidateAttempt !== undefined || priorAttempt !== undefined
          ? candidateAttempt !== undefined &&
            (priorAttempt === undefined || candidateAttempt > priorAttempt)
          : !priorEventId || compareIds(event._id, priorEventId) > 0));
    if (isLatestOccurrence) {
      spawnedAtMs[agentId] = event.timestamp;
      startEventIdsByThread[agentId] = event._id;
      if (candidateAttempt !== undefined) {
        attemptGenerationsByThread[agentId] = candidateAttempt;
      } else {
        delete attemptGenerationsByThread[agentId];
      }
      if (description) descriptions[agentId] = description;
      const rootRunId = asNonEmptyString(event.payload.rootRunId);
      if (rootRunId) rootRunIdsByThread[agentId] = rootRunId;
      else delete rootRunIdsByThread[agentId];
      const previousFollowUpIndex = followUpThreadIds.indexOf(agentId);
      if (previousFollowUpIndex >= 0) {
        followUpThreadIds.splice(previousFollowUpIndex, 1);
      }
      delete statusTexts[agentId];
      if (event.payload.isFollowUp) {
        followUpThreadIds.push(agentId);
        const followUp = asNonEmptyString(event.payload.statusText);
        if (followUp) statusTexts[agentId] = followUp;
      }
    }
  }
  if (threadIds.length === 0) return undefined;
  const startEventIds = threadIds
    .map((threadId) => startEventIdsByThread[threadId])
    .filter((eventId): eventId is string => Boolean(eventId));
  return {
    threadIds,
    descriptions,
    spawnedAtMs,
    statusTexts,
    followUpThreadIds,
    startEventIdsByThread,
    attemptGenerationsByThread,
    rootRunIdsByThread,
    cardId: `agent-activity:${startEventIds.join("+")}`,
  };
};

export const getSpawnedThreadIds = (
  events: readonly EventRecord[],
): string[] => {
  const ids: string[] = [];
  const add = (id: unknown) => {
    const value = asNonEmptyString(id);
    if (value && !ids.includes(value)) ids.push(value);
  };
  for (const event of events) {
    if (isAgentStartedEvent(event)) {
      add(event.payload.agentId);
      continue;
    }
    const payload = event.payload as
      | { toolName?: unknown; thread_id?: unknown; result?: unknown; args?: { thread_id?: unknown } }
      | undefined;
    if (payload?.toolName !== "spawn_agent" && payload?.toolName !== "send_message") continue;
    if (event.type === "tool_request") {
      add(payload.args?.thread_id);
      continue;
    }
    if (event.type !== "tool_result") continue;
    add(payload.thread_id);
    const result = payload.result;
    if (result && typeof result === "object" && "thread_id" in result) {
      add((result as { thread_id?: unknown }).thread_id);
    }
  }
  return ids;
};

export const getSpawnedDescriptions = (
  events: readonly EventRecord[],
): string[] => {
  const descriptions: string[] = [];
  for (const event of events) {
    if (event.type !== "tool_request") continue;
    const payload = event.payload as
      | { toolName?: unknown; args?: { description?: unknown } }
      | undefined;
    if (payload?.toolName !== "spawn_agent") continue;
    const description = asNonEmptyString(payload.args?.description);
    if (description && !descriptions.includes(description)) descriptions.push(description);
  }
  return descriptions;
};

export const getBackgroundWorks = (
  events: readonly EventRecord[],
): NonNullable<ReturnType<typeof getBackgroundWork>>[] => {
  const cards: NonNullable<ReturnType<typeof getBackgroundWork>>[] = [];
  const starts = events
    .filter(isAgentStartedEvent)
    .sort((a, b) => a.timestamp - b.timestamp || compareIds(a._id, b._id));
  for (const event of starts) {
    const card = getBackgroundWork([event]);
    if (card) cards.push(card);
  }
  return cards;
};

const getCwd = (events: readonly EventRecord[]): string | undefined => {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.type !== "tool_request") continue;
    const payload = event.payload as { args?: unknown } | undefined;
    if (!payload?.args || typeof payload.args !== "object") continue;
    const args = payload.args as Record<string, unknown>;
    const cwd =
      asNonEmptyString(args.working_directory) ??
      asNonEmptyString(args.workdir) ??
      asNonEmptyString(args.cwd);
    if (cwd) return cwd;
  }
  return undefined;
};

type UseEventRowsOptions = {
  messages: MessageRecord[];
  runningPromptIds?: ReadonlySet<string>;
  maxItems?: number;
  agentTitles?: ReadonlyMap<string, string>;
  agentParents?: ReadonlyMap<string, string>;
};

type UseEventRowsResult = {
  rows: EventRowViewModel[];
};

export const assistantRowHasNonBackgroundContent = (
  row: AssistantRowViewModel,
): boolean =>
  assistantRowHasOwnContent(row) ||
  Boolean(row.reminder) ||
  (row.agentCompletion?.sections.length ?? 0) > 0;

export const dedupeAgentCompletionRows = (
  rows: EventRowViewModel[],
  droppedRowIndices: Set<number>,
): void => {
  const completionKey = (section: AgentCompletionSection) =>
    section.completionEventId ??
    `${section.agentId}\u001f${section.completedAtMs}`;
  const latestCompletionOwner = new Map<string, number>();
  rows.forEach((row, index) => {
    if (row.kind !== "assistant" || !row.agentCompletion) return;
    for (const section of row.agentCompletion.sections) {
      latestCompletionOwner.set(completionKey(section), index);
    }
  });
  rows.forEach((row, index) => {
    if (row.kind !== "assistant" || !row.agentCompletion) return;
    const surviving = row.agentCompletion.sections.filter(
      (section) => latestCompletionOwner.get(completionKey(section)) === index,
    );
    if (surviving.length === row.agentCompletion.sections.length) return;
    if (surviving.length > 0) {
      rows[index] = { ...row, agentCompletion: { sections: surviving } };
      return;
    }
    const { agentCompletion: _omitCompletion, ...rest } = row;
    if (assistantRowHasNonBackgroundContent(rest) || rest.backgroundWork) {
      rows[index] = rest;
    } else {
      droppedRowIndices.add(index);
    }
  });
};

const assistantTexts = new WeakMap<
  MessageRecord,
  { text: string; linkedFiles: ConversationFileEntry[] }
>();

const assistantTextOf = (
  message: MessageRecord,
): { text: string; linkedFiles: ConversationFileEntry[] } => {
  let read = assistantTexts.get(message);
  if (!read) {
    const text = getDisplayMessageText(message);
    read = { text, linkedFiles: deriveLinkedFiles(text, message.timestamp) };
    assistantTexts.set(message, read);
  }
  return read;
};

export const deriveLinkedFiles = (
  text: string,
  timestamp: number,
): ConversationFileEntry[] => {
  if (!text || !text.includes("](")) return [];
  return deriveConversationFiles([
    {
      _id: "linked-files",
      timestamp,
      type: "assistant_message",
      payload: { text },
    },
  ]).filter((entry) => entry.payload.kind !== "source-diff");
};

const isOwnTurnToolEvent = (event: EventRecord): boolean => {
  if (event.type !== "tool_result") return true;
  const agentType = asNonEmptyString(event.payload?.agentType);
  return !agentType || agentType === "orchestrator";
};

const isHiddenPromptWithViews = (message: MessageRecord): boolean =>
  message.type === "user_message" &&
  message.toolEvents.length > 0 &&
  isUiHiddenChatMessagePayload(message.payload ?? null) &&
  deriveTurnViewPayloads(message.toolEvents.filter(isOwnTurnToolEvent)).length > 0;

export const projectAgentCompletionSections = (
  toolEvents: readonly EventRecord[],
  lifecycleIndex: BackgroundTaskLifecycleIndex,
  agentId?: string,
): AgentCompletionSection[] => {
  const sections = new Map<string, AgentCompletionSection>();
  for (const event of toolEvents) {
    if (!isAgentCompletedEvent(event)) continue;
    const startEventId = lifecycleIndex.startEventIdByLifecycleEventId.get(
      event._id,
    );
    const section = startEventId
      ? lifecycleIndex.byStartEventId.get(startEventId)?.completion
      : undefined;
    if (!section) continue;
    if (agentId !== undefined && section.agentId !== agentId) continue;
    sections.set(section.completionEventId ?? event._id, section);
  }
  return [...sections.values()];
};

export const isIntraTurnAssistantRuntime = (
  runtime:
    | { followedByToolCall?: boolean; turnComplete?: boolean }
    | null
    | undefined,
): boolean =>
  runtime?.followedByToolCall === true && runtime?.turnComplete !== true;

const isImageOnlyInlineRow = (row: AssistantRowViewModel): boolean =>
  row.text.trim().length === 0 &&
  (row.inlineImagePayloads?.length ?? 0) > 0 &&
  !row.officePreviewRef &&
  !row.resourcePayload &&
  !row.sourceDiffPayloads?.length &&
  !row.voiceSession &&
  !row.backgroundWork &&
  !row.agentCompletion?.sections.length;

const coalesceInlineImageRows = (
  rows: EventRowViewModel[],
): EventRowViewModel[] => {
  let out: EventRowViewModel[] | null = null;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind !== "assistant" || !isImageOnlyInlineRow(row)) {
      if (out) out.push(row);
      continue;
    }
    const prev = out ? out[out.length - 1] : i > 0 ? rows[i - 1] : undefined;
    if (
      prev?.kind === "assistant" &&
      prev.replyToUserMessageId === row.replyToUserMessageId &&
      !prev.officePreviewRef &&
      !prev.resourcePayload &&
      !prev.sourceDiffPayloads?.length &&
      !prev.backgroundWork &&
      !prev.agentCompletion?.sections.length
    ) {
      out ??= rows.slice(0, i);
      out[out.length - 1] = {
        ...prev,
        inlineImagePayloads: [
          ...(prev.inlineImagePayloads ?? []),
          ...(row.inlineImagePayloads ?? []),
        ],
      };
      continue;
    }
    if (out) out.push(row);
  }
  return out ?? rows;
};

const moveConnectPlanToTurnEnd = (rows: EventRowViewModel[]): EventRowViewModel[] => {
  const lastOfTurn = new Map<string, number>();
  rows.forEach((row, index) => {
    if (row.kind === "assistant" && row.replyToUserMessageId && row.text.trim()) {
      lastOfTurn.set(row.replyToUserMessageId, index);
    }
  });
  let out: EventRowViewModel[] | null = null;
  rows.forEach((row, index) => {
    if (row.kind !== "assistant" || !row.connectPlan || !row.replyToUserMessageId) return;
    const target = lastOfTurn.get(row.replyToUserMessageId);
    if (target === undefined || target <= index) return;
    out ??= [...rows];
    const { connectPlan, ...rest } = row;
    out[index] = rest;
    const end = out[target] as AssistantRowViewModel;
    out[target] = { ...end, connectPlan };
  });
  return out ?? rows;
};

const NO_RUNS: ReadonlyMap<string, string> = new Map();

type ViewPayload = NonNullable<AssistantRowViewModel["viewPayloads"]>[number];

const promptRuns = (messages: readonly MessageRecord[]): ReadonlyMap<string, string> => {
  let runs: Map<string, string> | undefined;
  let previous: string | undefined;
  for (const message of messages) {
    if (message.type !== "user_message") continue;
    if (previous !== undefined && message.payload?.continuesRun === true) {
      (runs ??= new Map()).set(message._id, runs.get(previous) ?? previous);
    }
    previous = message._id;
  }
  return runs ?? NO_RUNS;
};

// Tools provisionally belong to the prompt or an intermediate reply. Wait
// for the run's actual reply before mounting its Views. A silent turn gets
// its standalone cards as soon as it ends.
const deferPendingViews = (
  rows: EventRowViewModel[],
  runOf: ReadonlyMap<string, string>,
  runningPromptIds?: ReadonlySet<string>,
): EventRowViewModel[] => {
  if (!runningPromptIds?.size) return rows;
  const pending = new Set<string>();
  for (const id of runningPromptIds) pending.add(runOf.get(id) ?? id);
  let out: EventRowViewModel[] | undefined;
  rows.forEach((row, index) => {
    if (row.kind === "assistant" && row.viewPayloads?.length && row.replyToUserMessageId &&
        pending.has(runOf.get(row.replyToUserMessageId) ?? row.replyToUserMessageId) &&
        (!row.text.trim() || row.isIntraTurn)) {
      out ??= rows.slice(0, index);
      const { viewPayloads, ...rest } = row;
      const resource = rest.resourcePayload;
      if (resource?.kind === "canvas-html" && viewPayloads.some(view => view.kind === "canvas-html" && view.filePath === resource.filePath)) {
        delete rest.resourcePayload;
      }
      if (eventRowRendersContent(rest) || rest.backgroundWork || rest.agentCompletion) out.push(rest);
    } else out?.push(row);
  });
  return out ?? rows;
};

const moveTurnCardsToReply = (
  rows: EventRowViewModel[],
  runOf: ReadonlyMap<string, string> = NO_RUNS,
): EventRowViewModel[] => {
  const runKey = (userMessageId: string) => runOf.get(userMessageId) ?? userMessageId;
  const lastOfTurn = new Map<string, number>();
  rows.forEach((row, index) => {
    if (row.kind === "assistant" && row.replyToUserMessageId && row.text.trim() && !row.reminder && !row.welcome) {
      lastOfTurn.set(runKey(row.replyToUserMessageId), index);
    }
  });
  if (lastOfTurn.size === 0) return rows;
  let out: EventRowViewModel[] | null = null;
  const emptied = new Set<number>();
  const movedViews = new Map<number, ViewPayload[]>();
  const movedImages = new Map<number, NonNullable<AssistantRowViewModel["inlineImagePayloads"]>>();
  rows.forEach((row, index) => {
    if (row.kind !== "assistant" || !row.replyToUserMessageId) return;
    const target = lastOfTurn.get(runKey(row.replyToUserMessageId));
    if (target === undefined || target <= index) return;
    const end = (out ?? rows)[target] as AssistantRowViewModel;
    const views = row.viewPayloads ?? [];
    const images = row.inlineImagePayloads ?? [];
    const resource = row.resourcePayload && !end.resourcePayload ? row.resourcePayload : undefined;
    const office = row.officePreviewRef && !end.officePreviewRef ? row.officePreviewRef : undefined;
    if (views.length === 0 && images.length === 0 && !resource && !office) return;
    out ??= [...rows];
    const { viewPayloads: _views, inlineImagePayloads: _images, ...kept } = row;
    const left: AssistantRowViewModel = { ...kept };
    if (resource) delete left.resourcePayload;
    if (office) delete left.officePreviewRef;
    out[index] = left;
    if (!eventRowRendersContent(left)) emptied.add(index);
    if (views.length > 0) movedViews.set(target, [...(movedViews.get(target) ?? []), ...views]);
    if (images.length > 0) movedImages.set(target, [...(movedImages.get(target) ?? []), ...images]);
    if (resource || office) {
      out[target] = { ...end, ...(resource ? { resourcePayload: resource } : {}), ...(office ? { officePreviewRef: office } : {}) };
    }
  });
  if (!out) return rows;
  const moved: EventRowViewModel[] = out;
  for (const [target, views] of movedViews) {
    const end = moved[target] as AssistantRowViewModel;
    const byFile = new Map<string, ViewPayload>();
    const unkeyed: ViewPayload[] = [];
    for (const view of [...views, ...(end.viewPayloads ?? [])]) {
      const file = (view as { filePath?: unknown }).filePath;
      if (typeof file === "string") byFile.set(file, view);
      else unkeyed.push(view);
    }
    moved[target] = { ...end, viewPayloads: [...byFile.values(), ...unkeyed] };
  }
  for (const [target, images] of movedImages) {
    const end = moved[target] as AssistantRowViewModel;
    moved[target] = { ...end, inlineImagePayloads: [...images, ...(end.inlineImagePayloads ?? [])] };
  }
  return emptied.size > 0 ? moved.filter((_, index) => !emptied.has(index)) : moved;
};

const isVoiceOnlyRow = (row: AssistantRowViewModel): boolean =>
  !!row.voiceSession &&
  row.text.trim().length === 0 &&
  !row.officePreviewRef &&
  !row.resourcePayload &&
  !row.inlineImagePayloads?.length &&
  !row.sourceDiffPayloads?.length &&
  !row.backgroundWork &&
  !row.agentCompletion?.sections.length;

const coalesceVoiceSessionRows = (
  rows: EventRowViewModel[],
): EventRowViewModel[] => {
  let out: EventRowViewModel[] | null = null;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind !== "assistant" || !isVoiceOnlyRow(row)) {
      if (out) out.push(row);
      continue;
    }
    const prev = out ? out[out.length - 1] : i > 0 ? rows[i - 1] : undefined;
    if (
      prev?.kind === "assistant" &&
      isVoiceOnlyRow(prev) &&
      prev.voiceSession &&
      row.voiceSession
    ) {
      out ??= rows.slice(0, i);
      out[out.length - 1] = {
        ...prev,
        voiceSession: {
          ...prev.voiceSession,
          durationMs:
            prev.voiceSession.durationMs + row.voiceSession.durationMs,
        },
      };
      continue;
    }
    if (out) out.push(row);
  }
  return out ?? rows;
};

const isScheduleNoticeOnlyRow = (row: EventRowViewModel): row is AssistantRowViewModel =>
  row.kind === "assistant" &&
  Boolean(row.scheduleNotice) &&
  row.text.trim().length === 0 &&
  !row.backgroundWork &&
  !row.agentCompletion?.sections.length &&
  !row.askRecords?.length &&
  !row.reminder;

const coalesceScheduleNoticeRows = (
  rows: EventRowViewModel[],
): EventRowViewModel[] => {
  let out: EventRowViewModel[] | null = null;
  let lastVisible = -1;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (isScheduleNoticeOnlyRow(row)) {
      const head = lastVisible >= 0 ? (out ? out[lastVisible] : rows[lastVisible]) : undefined;
      if (head && isScheduleNoticeOnlyRow(head)) {
        out ??= rows.slice(0, i);
        out[lastVisible] = {
          ...head,
          scheduleNoticeRun: [
            ...(head.scheduleNoticeRun ?? [head.scheduleNotice!]),
            row.scheduleNotice!,
          ],
        };
        continue;
      }
    }
    if (out) {
      out.push(row);
      if (eventRowRendersContent(row)) lastVisible = out.length - 1;
    } else if (eventRowRendersContent(row)) {
      lastVisible = i;
    }
  }
  return out ?? rows;
};

const isLifecycleToolEvent = (event: EventRecord): boolean =>
  event.type === "agent-started" ||
  event.type === "agent-progress" ||
  event.type === "agent-completed" ||
  event.type === "agent-failed" ||
  event.type === "agent-canceled";

const EMPTY_LIFECYCLE_INDEX: BackgroundTaskLifecycleIndex = {
  byStartEventId: new Map(),
  startEventIdByLifecycleEventId: new Map(),
};

export function useEventRows(opts: UseEventRowsOptions): UseEventRowsResult {
  const developerResourcePreviewsEnabled =
    useDeveloperResourcePreviewsEnabled();
  const { messages, maxItems, agentTitles, agentParents, runningPromptIds } = opts;

  const displayMessages = useMemo(
    () =>
      messages.some(isHiddenPromptWithViews)
        ? messages.filter((message) => isUiDisplayableChatEvent(message) || isHiddenPromptWithViews(message))
        : filterMessagesForUiDisplay(messages),
    [messages],
  );
  const runs = useMemo(() => promptRuns(messages), [messages]);
  useEffect(() => {
    const found = messages.flatMap((message) => deriveActionCardResults(message.toolEvents));
    if (found.length > 0) noteActionCardResults(found);
  }, [messages]);

  const lifecycleCacheRef = useRef<{
    lifecycleEvents: EventRecord[];
    result: BackgroundTaskLifecycleIndex;
  } | null>(null);
  const lifecycleIndex = useMemo<BackgroundTaskLifecycleIndex>(() => {
    const events: EventRecord[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      const toolEvents = messages[i]!.toolEvents;
      for (let j = 0; j < toolEvents.length; j += 1) {
        const event = toolEvents[j]!;
        if (isLifecycleToolEvent(event)) events.push(event);
      }
    }
    if (events.length === 0) {
      lifecycleCacheRef.current = { lifecycleEvents: events, result: EMPTY_LIFECYCLE_INDEX };
      return EMPTY_LIFECYCLE_INDEX;
    }
    const cache = lifecycleCacheRef.current;
    if (
      cache &&
      cache.lifecycleEvents.length === events.length &&
      events.every((event, index) => cache.lifecycleEvents[index] === event)
    ) {
      return cache.result;
    }
    const result = buildBackgroundTaskLifecycleIndex(events);
    lifecycleCacheRef.current = { lifecycleEvents: events, result };
    return result;
  }, [messages]);

  const projectionCacheRef = useRef<{
    devFlag: boolean;
    byMessage: WeakMap<
      MessageRecord,
      { rows: EventRowViewModel[]; indexWithinTurn: number; lifecycleIndex?: BackgroundTaskLifecycleIndex }
    >;
  }>({
    devFlag: developerResourcePreviewsEnabled,
    byMessage: new WeakMap(),
  });

  const allRows = useMemo<EventRowViewModel[]>(() => {
    const computed: EventRowViewModel[] = [];
    const assistantCountByUserMessageId = new Map<string, number>();

    const buildBackgroundWorks = (toolEvents: readonly EventRecord[]) =>
      getBackgroundWorks(toolEvents).map((base) => ({
        ...base,
        ...resolveBackgroundTaskCardLifecycle(
          base.threadIds,
          base.startEventIdsByThread,
          lifecycleIndex,
        ),
      }));

    const pushAdditionalBackgroundWorkRows = (
      produced: EventRowViewModel[],
      works: ReturnType<typeof buildBackgroundWorks>,
      baseId: string,
      replyToUserMessageId?: string,
    ) => {
      for (let index = 1; index < works.length; index += 1) {
        const backgroundWork = works[index];
        if (!backgroundWork) continue;
        const id = `${baseId}:agent-activity:${backgroundWork.cardId}`;
        produced.push({
          kind: "assistant",
          id,
          text: "",
          cacheKey: id,
          ...(replyToUserMessageId ? { replyToUserMessageId } : {}),
          backgroundWork,
        });
      }
    };

    const projectionCache = projectionCacheRef.current;
    if (projectionCache.devFlag !== developerResourcePreviewsEnabled) {
      projectionCache.devFlag = developerResourcePreviewsEnabled;
      projectionCache.byMessage = new WeakMap();
    }
    const cacheByMessage = projectionCache.byMessage;

    for (const message of displayMessages) {
      let indexWithinTurn = -1;
      let assistantReplyId: string | undefined;
      if (isAssistantMessage(message)) {
        const indexPayload = getMessagePayload(message);
        assistantReplyId =
          typeof indexPayload?.userMessageId === "string" &&
          indexPayload.userMessageId.length > 0
            ? indexPayload.userMessageId
            : undefined;
        if (assistantReplyId !== undefined) {
          indexWithinTurn =
            (assistantCountByUserMessageId.get(assistantReplyId) ?? 0) + 1;
          assistantCountByUserMessageId.set(assistantReplyId, indexWithinTurn);
        }
      }

      const cachedProjection = cacheByMessage.get(message);
      if (
        cachedProjection &&
        cachedProjection.indexWithinTurn === indexWithinTurn &&
        (cachedProjection.lifecycleIndex === undefined ||
          cachedProjection.lifecycleIndex === lifecycleIndex)
      ) {
        for (const cachedRow of cachedProjection.rows) computed.push(cachedRow);
        continue;
      }

      const produced: EventRowViewModel[] = [];

      if (isHiddenPromptWithViews(message)) {
        const viewsKey = `assistant-views-${message._id}`;
        produced.push({
          kind: "assistant",
          id: viewsKey,
          text: "",
          cacheKey: viewsKey,
          replyToUserMessageId: message._id,
          viewPayloads: deriveTurnViewPayloads(message.toolEvents.filter(isOwnTurnToolEvent)),
          sourceMessageId: message._id,
          ...(typeof message.sequence === "number"
            ? { sourceMessageSequence: message.sequence }
            : {}),
        });
      } else if (isUserMessage(message)) {
        const contextMetadata = getMessagePayload(message)?.metadata?.context;
        const windowLabel =
          typeof contextMetadata?.windowLabel === "string" &&
          contextMetadata.windowLabel.trim()
            ? contextMetadata.windowLabel.trim()
            : undefined;
        const windowPreviewImageUrl =
          typeof contextMetadata?.windowPreviewImageUrl === "string" &&
          contextMetadata.windowPreviewImageUrl.trim()
            ? contextMetadata.windowPreviewImageUrl.trim()
            : undefined;
        const appSelectionLabels = (() => {
          const plural = Array.isArray(contextMetadata?.appSelectionLabels)
            ? contextMetadata.appSelectionLabels
                .filter((label): label is string => typeof label === "string")
                .map((label) => label.trim())
                .filter((label) => label.length > 0)
            : [];
          if (plural.length > 0) return plural;
          const singular =
            typeof contextMetadata?.appSelectionLabel === "string" &&
            contextMetadata.appSelectionLabel.trim()
              ? contextMetadata.appSelectionLabel.trim()
              : undefined;
          return singular ? [singular] : [];
        })();
        const activityLabel =
          typeof contextMetadata?.activityLabel === "string" &&
          contextMetadata.activityLabel.trim()
            ? contextMetadata.activityLabel.trim()
            : undefined;
        const pastedTexts =
          Array.isArray(contextMetadata?.pastedTexts) &&
          contextMetadata.pastedTexts.length > 0
            ? contextMetadata.pastedTexts
            : undefined;
        const quotedText =
          typeof contextMetadata?.quotedText === "string" &&
          contextMetadata.quotedText.trim()
            ? contextMetadata.quotedText.trim()
            : undefined;
        const messageReaction = readMessageReaction(message.payload);
        const userSpawnedThreadIds = getSpawnedThreadIds(message.toolEvents);
        const userSpawnedDescriptions = getSpawnedDescriptions(message.toolEvents);
        const userText = getDisplayUserText(message);
        const viewAction = readViewAction(contextMetadata);
        const canvasAction = viewAction ? null : canvasActionDisplay(userText);
        const row: UserRowViewModel = {
          kind: "user",
          id: message._id,
          text: canvasAction ? canvasAction.text : userText,
          ...(viewAction ? { viewAction } : {}),
          ...(canvasAction
            ? { canvasAction: { canvas: canvasAction.canvas, chip: canvasAction.chip } }
            : {}),
          timestampMs: message.timestamp,
          ...(isUiHiddenChatMessagePayload(message.payload ?? null)
            ? { hidden: true }
            : {}),
          ...(userSpawnedThreadIds.length > 0
            ? { spawnedThreadIds: userSpawnedThreadIds }
            : {}),
          ...(userSpawnedDescriptions.length > 0
            ? { spawnedDescriptions: userSpawnedDescriptions }
            : {}),
          ...(windowLabel ? { windowLabel } : {}),
          ...(windowPreviewImageUrl ? { windowPreviewImageUrl } : {}),
          ...(appSelectionLabels.length > 0 ? { appSelectionLabels } : {}),
          ...(activityLabel ? { activityLabel } : {}),
          ...(pastedTexts ? { pastedTexts } : {}),
          ...(quotedText ? { quotedText } : {}),
          ...(messageReaction
            ? { reaction: messageReaction.emoji, reactionAt: messageReaction.at }
            : {}),
          attachments: getAttachments(message),
          ...(sendFailureOf(message.payload)
            ? { sendFailed: sendFailureOf(message.payload)! }
            : {}),
          ...(voiceOf(message.payload) ? { voice: voiceOf(message.payload)!, voiceShape: voiceShapeOf(message.payload) } : {}),
          ...(getChannelEnvelope(message)
            ? { channelEnvelope: getChannelEnvelope(message) }
            : {}),
        };
        produced.push(row);
        const orphanViews = deriveTurnViewPayloads(message.toolEvents.filter(isOwnTurnToolEvent));
        if (orphanViews.length > 0) {
          const viewsKey = `assistant-views-${message._id}`;
          produced.push({
            kind: "assistant",
            id: viewsKey,
            text: "",
            cacheKey: viewsKey,
            replyToUserMessageId: message._id,
            viewPayloads: orphanViews,
            sourceMessageId: message._id,
            ...(typeof message.sequence === "number"
              ? { sourceMessageSequence: message.sequence }
              : {}),
          });
        }
        const userBackgroundWorks = buildBackgroundWorks(message.toolEvents);
        const userBackgroundWork = userBackgroundWorks[0];
        if (userBackgroundWork) {
          const activityKey = `assistant-agent-activity-${message._id}`;
          produced.push({
            kind: "assistant",
            id: activityKey,
            text: "",
            cacheKey: activityKey,
            replyToUserMessageId: message._id,
            backgroundWork: userBackgroundWork,
            sourceMessageId: message._id,
            ...(typeof message.sequence === "number"
              ? { sourceMessageSequence: message.sequence }
              : {}),
            ...(message.toolEventSummary
              ? { toolEventSummary: message.toolEventSummary }
              : {}),
          });
          pushAdditionalBackgroundWorkRows(
            produced,
            userBackgroundWorks,
            activityKey,
            message._id,
          );
        }
      } else if (isAssistantMessage(message)) {
        const { text, linkedFiles } = assistantTextOf(message);
        const payload = getMessagePayload(message);
        const replyToUserMessageId = assistantReplyId;
        const runtimeMetadata = (
          payload?.metadata as
            | {
                runtime?: {
                  responseTarget?: AgentResponseTarget;
                  replyRefs?: unknown;
                  followedByToolCall?: boolean;
                  turnComplete?: boolean;
                };
              }
            | undefined
        )?.runtime;
        const responseTarget = runtimeMetadata?.responseTarget;
        const replyRefs = parseReplyRefs(runtimeMetadata?.replyRefs);
        const stableKey =
          replyToUserMessageId !== undefined
            ? assistantScrollFollowKey(replyToUserMessageId, indexWithinTurn)
            : message._id;
        const toolEvents = message.toolEvents;
        const ownToolEvents = toolEvents.filter(isOwnTurnToolEvent);
        const resourcePayload = deriveTurnResource(
          ownToolEvents,
          text,
          getCwd(ownToolEvents),
          { developerResourcesEnabled: developerResourcePreviewsEnabled },
        );
        const inlineImagePayloads = deriveTurnInlineImagePayloads(ownToolEvents);
        const viewPayloads = deriveTurnViewPayloads(ownToolEvents);
        const mapArtifacts = deriveTurnMapArtifacts(toolEvents);
        const askRecords = deriveTurnAskRecords(toolEvents);
        const connectPlan = deriveTurnConnectPlan(toolEvents);
        const sourceDiffPayloads = collectTurnSourceDiffPayloads(ownToolEvents, {
          developerResourcesEnabled: developerResourcePreviewsEnabled,
          assistantText: text,
        });
        const officePreviewRef = getOfficePreviewRef(ownToolEvents);
        const voiceSession = payload?.metadata?.voiceSession;
        const reminder = parseReminderMark(payload?.metadata?.reminder);
        const welcome = parseWelcomeMark(payload?.metadata?.welcome);
        const scheduleNotice = parseScheduleNoticeCard(payload?.metadata?.scheduleNotice);
        const backgroundWorks = buildBackgroundWorks(toolEvents);
        const backgroundWork = backgroundWorks[0];
        const spawnedThreadIds = getSpawnedThreadIds(toolEvents);
        const spawnedDescriptions = getSpawnedDescriptions(toolEvents);
        const agentCompletionSections = projectAgentCompletionSections(
          toolEvents,
          lifecycleIndex,
        );
        const isIntraTurn = isIntraTurnAssistantRuntime(runtimeMetadata);
        const row: AssistantRowViewModel = {
          kind: "assistant",
          id: stableKey,
          text: voiceSession ? "" : welcome ? welcomeTextHere(welcome) : text,
          timestampMs: message.timestamp,
          cacheKey: stableKey,
          sourceMessageId: message._id,
          ...(typeof message.sequence === "number"
            ? { sourceMessageSequence: message.sequence }
            : {}),
          ...(message.toolEventSummary
            ? { toolEventSummary: message.toolEventSummary }
            : {}),
          ...(isIntraTurn ? { isIntraTurn: true } : {}),
          ...(responseTarget ? { responseTarget } : {}),
          ...(replyRefs.length > 0 ? { replyRefs } : {}),
          ...(replyToUserMessageId ? { replyToUserMessageId } : {}),
          ...(officePreviewRef ? { officePreviewRef } : {}),
          ...(linkedFiles.length > 0 ? { linkedFiles } : {}),
          ...(resourcePayload ? { resourcePayload } : {}),
          ...(viewPayloads.length > 0 ? { viewPayloads } : {}),
          ...(inlineImagePayloads.length > 0 ? { inlineImagePayloads } : {}),
          ...(mapArtifacts.length > 0 ? { mapArtifacts } : {}),
          ...(askRecords.length > 0 ? { askRecords } : {}),
          ...(connectPlan ? { connectPlan } : {}),
          ...(sourceDiffPayloads.length > 0 ? { sourceDiffPayloads } : {}),
          ...(voiceSession ? { voiceSession } : {}),
          ...(reminder ? { reminder } : {}),
          ...(welcome ? { welcome } : {}),
          ...(scheduleNotice ? { scheduleNotice } : {}),
          ...(backgroundWork ? { backgroundWork } : {}),
          ...(spawnedThreadIds.length > 0 ? { spawnedThreadIds } : {}),
          ...(spawnedDescriptions.length > 0 ? { spawnedDescriptions } : {}),
          ...(agentCompletionSections.length > 0
            ? { agentCompletion: { sections: agentCompletionSections } }
            : {}),
        };
        produced.push(row);
        pushAdditionalBackgroundWorkRows(
          produced,
          backgroundWorks,
          stableKey,
          replyToUserMessageId,
        );
      }

      const hasAgentActivityCard = produced.some(
        (producedRow) =>
          producedRow.kind === "assistant" &&
          (Boolean(producedRow.backgroundWork) ||
            (producedRow.agentCompletion?.sections.length ?? 0) > 0),
      );
      if (hasAgentActivityCard) {
        cacheByMessage.set(message, { rows: produced, indexWithinTurn, lifecycleIndex });
      } else {
        cacheByMessage.set(message, { rows: produced, indexWithinTurn });
      }
      for (const producedRow of produced) computed.push(producedRow);
    }

    let hasAnyCompletion = false;
    const latestOwnerByThread = new Map<string, number>();
    for (let index = 0; index < computed.length; index += 1) {
      const row = computed[index]!;
      if (row.kind !== "assistant") continue;
      if (row.agentCompletion) hasAnyCompletion = true;
      if (!row.backgroundWork) continue;
      for (const id of row.backgroundWork.threadIds) {
        latestOwnerByThread.set(id, index);
      }
    }
    const droppedRowIndices = new Set<number>();
    if (latestOwnerByThread.size > 0) {
      const ownerBackgroundWorkForThread = (id: string) => {
        const ownerIndex = latestOwnerByThread.get(id);
        if (ownerIndex === undefined) return undefined;
        const owner = computed[ownerIndex];
        if (owner?.kind !== "assistant" || !owner.backgroundWork)
          return undefined;
        return owner.backgroundWork;
      };
      computed.forEach((row, index) => {
        if (row.kind !== "assistant" || !row.backgroundWork) return;
        const superseded: string[] = [];
        const duplicated = new Set<string>();
        const replaced = new Set<string>();
        for (const id of row.backgroundWork.threadIds) {
          if (latestOwnerByThread.get(id) === index) continue;
          const owner = ownerBackgroundWorkForThread(id);
          const ownerStartEventId = owner?.startEventIdsByThread[id];
          const selfStartEventId = row.backgroundWork.startEventIdsByThread[id];
          if (
            ownerStartEventId !== undefined &&
            selfStartEventId === ownerStartEventId
          ) {
            duplicated.add(id);
          } else if (
            ownerStartEventId &&
            selfStartEventId &&
            owner?.followUpThreadIds?.includes(id) &&
            followUpReplacesActivePredecessor(
              selfStartEventId,
              ownerStartEventId,
              lifecycleIndex,
            )
          ) {
            replaced.add(id);
          } else if (owner?.followUpThreadIds?.includes(id)) {
            superseded.push(id);
          } else {
            superseded.push(id);
          }
        }
        const removed = new Set([...duplicated, ...replaced]);
        if (removed.size === 0) {
          if (superseded.length > 0) {
            computed[index] = {
              ...row,
              backgroundWork: {
                ...row.backgroundWork,
                supersededThreadIds: superseded,
              },
            };
          }
          return;
        }
        const remainingThreadIds = row.backgroundWork.threadIds.filter(
          (id) => !removed.has(id),
        );
        if (remainingThreadIds.length === 0) {
          if (assistantRowHasNonBackgroundContent(row)) {
            const { backgroundWork: _omit, ...rest } = row;
            computed[index] = rest;
          } else {
            droppedRowIndices.add(index);
          }
          return;
        }
        const descriptions = { ...row.backgroundWork.descriptions };
        const spawnedAtMs = { ...(row.backgroundWork.spawnedAtMs ?? {}) };
        const statusTexts = { ...(row.backgroundWork.statusTexts ?? {}) };
        const progressTexts = { ...(row.backgroundWork.progressTexts ?? {}) };
        const startEventIdsByThread = {
          ...row.backgroundWork.startEventIdsByThread,
        };
        const attemptGenerationsByThread = {
          ...(row.backgroundWork.attemptGenerationsByThread ?? {}),
        };
        const rootRunIdsByThread = { ...row.backgroundWork.rootRunIdsByThread };
        const terminalEventIdsByThread = {
          ...(row.backgroundWork.terminalEventIdsByThread ?? {}),
        };
        for (const id of removed) {
          delete descriptions[id];
          delete spawnedAtMs[id];
          delete statusTexts[id];
          delete progressTexts[id];
          delete startEventIdsByThread[id];
          delete attemptGenerationsByThread[id];
          delete rootRunIdsByThread[id];
          delete terminalEventIdsByThread[id];
        }
        const remainingSuperseded = superseded.filter((id) =>
          remainingThreadIds.includes(id),
        );
        const followUpThreadIds = (
          row.backgroundWork.followUpThreadIds ?? []
        ).filter((id) => !removed.has(id));
        computed[index] = {
          ...row,
          backgroundWork: {
            ...row.backgroundWork,
            threadIds: remainingThreadIds,
            completedThreadIds: row.backgroundWork.completedThreadIds.filter(
              (id) => !removed.has(id),
            ),
            ...(row.backgroundWork.stoppedThreadIds
              ? {
                  stoppedThreadIds: row.backgroundWork.stoppedThreadIds.filter(
                    (id) => !removed.has(id),
                  ),
                }
              : {}),
            ...(row.backgroundWork.failedThreadIds
              ? {
                  failedThreadIds: row.backgroundWork.failedThreadIds.filter(
                    (id) => !removed.has(id),
                  ),
                }
              : {}),
            descriptions,
            spawnedAtMs,
            statusTexts,
            progressTexts,
            startEventIdsByThread,
            attemptGenerationsByThread,
            rootRunIdsByThread,
            terminalEventIdsByThread,
            completionSections: (
              row.backgroundWork.completionSections ?? []
            ).filter(
              (section) =>
                !section.startEventId ||
                !removed.has(section.agentId) ||
                startEventIdsByThread[section.agentId] === section.startEventId,
            ),
            cardId: `agent-activity:${remainingThreadIds
              .map((id) => startEventIdsByThread[id])
              .filter(Boolean)
              .join("+")}`,
            followUpThreadIds,
            ...(remainingSuperseded.length > 0
              ? { supersededThreadIds: remainingSuperseded }
              : {}),
          },
        };
      });
    }

    if (hasAnyCompletion) {
      dedupeAgentCompletionRows(computed, droppedRowIndices);
    }

    const deduped =
      droppedRowIndices.size > 0
        ? computed.filter((_, index) => !droppedRowIndices.has(index))
        : computed;

    const moved = moveTurnCardsToReply(moveConnectPlanToTurnEnd(deduped), runs);
    const visible = deferPendingViews(moved, runs, runningPromptIds);

    return withReplyContext(
      coalesceScheduleNoticeRows(
        coalesceVoiceSessionRows(coalesceInlineImageRows(visible)),
      ),
      { agentTitles, agentParents },
    );
  }, [agentParents, agentTitles, developerResourcePreviewsEnabled, displayMessages, lifecycleIndex, runs, runningPromptIds]);

  const rowsStableRef = useRef<StableTurnRowsState<EventRowViewModel> | null>(
    null,
  );

  const stableRowsState = useMemo(
    () => stabilizeTurnRows(allRows, rowsStableRef.current, eventRowEqual),
    [allRows],
  );

  useLayoutEffect(() => {
    rowsStableRef.current = stableRowsState;
  }, [stableRowsState]);

  const stableRows = stableRowsState.result;

  const slicedRows = useMemo(() => {
    if (typeof maxItems !== "number") return stableRows;
    const cap = Math.max(0, Math.floor(maxItems));
    if (cap <= 0) return [];
    if (stableRows.length <= cap) return stableRows;
    return stableRows.slice(stableRows.length - cap);
  }, [maxItems, stableRows]);

  return {
    rows: slicedRows,
  };
}
