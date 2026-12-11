import { VIEW_TOOL, viewFromToolEvent } from "@stella/views/conversation";
import { VIEW_FILE_RE, viewFileName, viewTitle } from "@stella/views/paths";
import { viewResultHasProblems } from "@stella/views/history";
import { viewCardQuiet, VIEW_RESTORE_AUTHOR, type ViewCard } from "@stella/contracts/view-card";
import { reminderMarkOf } from "@stella/contracts/reminders";
import { WELCOME_TEXT, welcomeMarkOf } from "@stella/contracts/welcome-message";
import { withoutSafeguardRemoved } from "@stella/contracts/safeguard-block";
import { parseAskUserToolResult, type UserAskRecord } from "@stella/contracts/user-ask-deck";
import { projectMobileLifecycle, type ProjectedTurn } from "./mobile-reply-context";
import {
  journalIndex,
  type JournalIndex,
  type JournalTurn,
  type JournalView,
} from "@stella/contracts/journal-index";
import {
  journalLeadingTurnCut,
  journalToolCalls,
  projectJournal,
  type JournalRowRef,
  type JournalToolCall,
  type JournalTurnRows,
} from "@stella/contracts/journal-projection";
import { cloudFileArtifact } from "./cloud-file-payload";
import type { ChatArtifact, ChatMessage, ChatViewRef } from "../types";
import type { ReplyRef } from "@stella/contracts/reply-refs";
import {
  journalMessageTimestamp as timestampOf,
  storedJournalReplyRefs,
} from "@stella/contracts/conversation-journal-projection";
import { isMapRouteArtifact } from "@stella/contracts/map-artifact";
import { piEntryOf } from "@stella/contracts/pi-chat";
import type { ToolStep } from "./tool-activity";
import {
  type JournalMessageRecord,
  type JournalRecord,
} from "@stella/contracts/conversation-protocol";
import type { LiveTurn } from "./cloud-conversation-store";
import { chatAttachmentDisplayName } from "@stella/contracts/chat-attachments";
import type { JournalUserMessage } from "@stella/contracts/journal-user-message";
import {
  keepRepliesBelowQueuedRows,
  placeUnrecordedRows,
  type ChatRowPlace,
  type QueuedRowView,
} from "@stella/contracts/chat-placement";
import { replaceEqualDeep } from "./structural-sharing";

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const projectedMessageId = (record: JournalMessageRecord): string => {
  const origin = record.role === "user" ? record.payload.originUserMessageId : undefined;
  return (typeof origin === "string" && origin.trim()) ||
    record.clientMsgId || `cloud:${record.turnId}:message:${record.seq}`;
};

const INLINE_IMAGE_MAX_BASE64 = 2 * 1024 * 1024;

const userPresentation = (message: JournalUserMessage) => {
  const { drivePaths } = message;
  const thumbnailUris = drivePaths.length
    ? []
    : message.inlineImages.flatMap((image) =>
        image.data.length <= INLINE_IMAGE_MAX_BASE64 &&
        image.mimeType.toLowerCase().startsWith("image/")
          ? [`data:${image.mimeType};base64,${image.data}`]
          : [],
      );
  const documentNames = drivePaths.length
    ? []
    : message.declaredFiles.flatMap((file) => {
        const name = file.name?.trim() || file.path?.split(/[\\/]/).at(-1) || "";
        return name ? [name] : [];
      });
  const pastedTexts = message.displayContext?.pastedTexts ?? [];
  const quotedText = message.displayContext?.quotedText;
  return {
    text: message.text,
    ...(drivePaths.length ? {
      attachmentPaths: drivePaths,
      attachmentPreviews: drivePaths.map(path => ({ path, name: chatAttachmentDisplayName(path) })),
    } : {}),
    ...(thumbnailUris.length ? { thumbnailUris, hasImage: true } : {}),
    ...(documentNames.length ? { documentNames } : {}),
    ...(pastedTexts.length ? { pastedTexts } : {}),
    ...(quotedText ? { quotedText } : {}),
  };
};

type ToolCall = { id: string; name: string; args?: Record<string, string> };

/** A call with the arguments the chat shows: the text ones. */
const stringArgs = (call: JournalToolCall): ToolCall => {
  const args = call.args
    ? Object.fromEntries(Object.entries(call.args).flatMap(([key, raw]) => (typeof raw === "string" ? [[key, raw]] : [])))
    : undefined;
  return { id: call.id, name: call.name, ...(args && Object.keys(args).length ? { args } : {}) };
};

const toolCalls = (record: JournalMessageRecord): ToolCall[] => journalToolCalls(record).map(stringArgs);

/** Who made a task's view card: the task, or the user's restore. */
const cardAuthor = (card: ViewCard): NonNullable<ChatViewRef["by"]> =>
  card.agentId === VIEW_RESTORE_AUTHOR && card.restoredFrom !== undefined
    ? { kind: "restore", from: card.restoredFrom }
    : { kind: "task", agentId: card.agentId, ...(card.agentTitle ? { title: card.agentTitle } : {}) };

/** `views` (the last version per file) and, when the history differs from it, every version worth going back to. */
const withVersions = (all: ChatViewRef[], byFile: ReadonlyMap<string, ChatViewRef>): Pick<ChatMessage, "views" | "viewVersions"> => {
  const views = [...byFile.values()];
  const same = all.length === views.length && all.every((ref, i) => ref === views[i]);
  return { ...(views.length ? { views } : {}), ...(same ? {} : { viewVersions: all }) };
};

/** The Stella Views an assistant message's `view` calls made: the last version per file, and every version. */
const viewRefs = (
  record: JournalMessageRecord,
  toolResults: ReadonlyMap<string, { error: boolean; payload: Record<string, unknown> }>,
  createdAt: number,
): Pick<ChatMessage, "views" | "viewVersions"> => {
  if (!Array.isArray(record.payload.content)) return {};
  const byFile = new Map<string, ChatViewRef>();
  const all: ChatViewRef[] = [];
  for (const value of record.payload.content) {
    const block = asRecord(value);
    if (!block || block.type !== "toolCall" || typeof block.id !== "string") continue;
    const name = typeof block.name === "string" ? block.name.split("__").at(-1) : "";
    if (name !== VIEW_TOOL) continue;
    const result = toolResults.get(block.id);
    if (!result) continue;
    const view = viewFromToolEvent(
      { type: "tool_result", timestamp: createdAt, payload: { ...result.payload, toolName: VIEW_TOOL, ...(result.error ? { error: true } : {}) } },
      asRecord(block.arguments),
    );
    if (!view) continue;
    const ref: ChatViewRef = {
      filePath: view.filePath,
      slug: view.slug ?? viewFileName(view.filePath).replace(VIEW_FILE_RE, ""),
      title: view.title || viewTitle(view.filePath),
      source: view.source,
      ...(view.hasData ? { data: view.data } : {}),
      createdAt: view.createdAt,
      toolCallId: block.id,
      by: view.by ?? { kind: "stella" },
    };
    if (viewResultHasProblems(result.payload)) {
      // A broken draft stands for its file only until a good version does: it never replaces one.
      ref.problems = true;
      const prior = byFile.get(view.filePath);
      if (prior && !prior.problems) continue;
    } else all.push(ref);
    byFile.delete(view.filePath);
    byFile.set(view.filePath, ref);
  }
  return withVersions(all, byFile);
};

const stringList = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter(
        (entry): entry is string =>
          typeof entry === "string" && entry.trim().length > 0,
      )
    : [];

const generatedImageArtifacts = (args: {
  record: JournalMessageRecord;
  calls: readonly ToolCall[];
  conversationId: string;
  toolResults: ReadonlyMap<
    string,
    { error: boolean; payload: Record<string, unknown> }
  >;
  terminal: Extract<JournalRecord, { kind: "turn" }> | undefined;
  createdAt: number;
}): ChatArtifact[] => {
  const artifacts: ChatArtifact[] = [];
  for (const call of args.calls) {
    if (call.name.split("__").at(-1) !== "image_gen") continue;
    const result = args.toolResults.get(call.id);
    const details =
      asRecord(result?.payload.details) ?? asRecord(result?.payload.result);
    const drivePaths = stringList(details?.drivePaths);
    const filePaths =
      drivePaths.length > 0 ? drivePaths : stringList(details?.filePaths);
    const status = typeof details?.status === "string" ? details.status : "";
    const generationState: "running" | "completed" | "failed" | "canceled" =
      result
        ? !result.error && filePaths.length > 0
          ? "completed"
          : status === "canceled"
            ? "canceled"
            : "failed"
        : args.terminal
          ? args.terminal.phase === "canceled"
            ? "canceled"
            : "failed"
          : "running";
    const prompt =
      (typeof details?.prompt === "string" && details.prompt) ||
      call.args?.prompt;
    const aspectRatio =
      (typeof details?.aspectRatio === "string" && details.aspectRatio) ||
      call.args?.aspectRatio;
    artifacts.push({
      id: `cloud:${args.record.turnId}:image:${call.id}`,
      conversationId: args.conversationId,
      payload: {
        kind: "media",
        asset: { kind: "image", filePaths },
        createdAt: args.createdAt,
        presentation: "inline-image",
        toolCallId: call.id,
        generationState,
        ...(drivePaths.length ? { driveBacked: true } : {}),
        ...(prompt ? { prompt } : {}),
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(typeof details?.capability === "string"
          ? { capability: details.capability }
          : {}),
      },
    });
  }
  return artifacts;
};

const MAX_MAP_CARDS_PER_TURN = 3;

const mapRouteArtifacts = (args: {
  record: JournalMessageRecord;
  calls: readonly ToolCall[];
  conversationId: string;
  toolResults: ReadonlyMap<
    string,
    { error: boolean; payload: Record<string, unknown> }
  >;
  createdAt: number;
}): ChatArtifact[] => {
  const artifacts: ChatArtifact[] = [];
  for (const call of args.calls) {
    if (call.name !== "map" && call.name !== "code") continue;
    const result = args.toolResults.get(call.id);
    if (!result || result.error) continue;
    const details = asRecord(result.payload.details);
    const candidates = Array.isArray(details?.maps)
      ? details.maps
      : [details?.map];
    candidates.forEach((candidate, index) => {
      if (artifacts.length >= MAX_MAP_CARDS_PER_TURN) return;
      if (!isMapRouteArtifact(candidate)) return;
      artifacts.push({
        id: `cloud:${args.record.turnId}:map:${call.id}:${index}`,
        conversationId: args.conversationId,
        payload: {
          kind: "map-route",
          version: 1,
          ...(candidate.title ? { title: candidate.title } : {}),
          markers: candidate.markers,
          ...(candidate.route ? { route: candidate.route } : {}),
        },
      });
    });
  }
  return artifacts;
};

export type DestinationSwitch = {
  toolCallId: string;
  destination: string;
  at: number;
};

export const latestDestinationSwitch = (
  records: readonly JournalRecord[],
): DestinationSwitch | null => {
  const results = new Map<string, number>();
  for (const record of records) {
    if (record.kind !== "message" || record.role !== "toolResult") continue;
    const id = record.payload.toolCallId;
    if (typeof id === "string" && id && record.payload.isError !== true) {
      results.set(id, timestampOf(record));
    }
  }
  let latest: DestinationSwitch | null = null;
  for (const record of records) {
    if (record.kind !== "message" || record.role !== "assistant") continue;
    for (const call of toolCalls(record)) {
      if (call.name !== "switch_to" && call.name !== "switch_destination") continue;
      const at = results.get(call.id);
      const destination = call.args?.destination?.trim();
      if (at === undefined || !destination) continue;
      latest = { toolCallId: call.id, destination, at };
    }
  }
  return latest;
};

const projectTurn = (
  { turnId, records: turn, rows }: JournalTurnRows,
  conversationId: string,
): ChatMessage[] => {
  const out: ChatMessage[] = [];
  const welcome = rows.find((row) => row.kind === "welcome");
  if (welcome) {
    out.push({
      id: `cloud:${turnId}:welcome:${welcome.record.seq}`,
      role: "assistant",
      text: WELCOME_TEXT,
      createdAt: welcome.record.createdAtMs,
      canonicalCreatedAt: welcome.record.createdAtMs,
      sequence: welcome.record.seq,
      welcome: welcomeMarkOf(welcome.card),
    });
    return out;
  }
  const reminder = rows.find((row) => row.kind === "reminder");
  if (reminder) {
    out.push({
      id: `cloud:${turnId}:reminder:${reminder.record.seq}`,
      role: "assistant",
      text: reminder.card.text,
      createdAt: reminder.record.createdAtMs,
      canonicalCreatedAt: reminder.record.createdAtMs,
      sequence: reminder.record.seq,
      reminder: reminderMarkOf(reminder.card),
    });
    return out;
  }
  // A task's view: its versions feed the view's history, but no row shows it (the chat shows it only
  // where Stella shows it in a reply). A restore is a row of its own, where it happened.
  const viewCards = rows.flatMap((row) => (row.kind === "view" ? [row] : []));
  if (viewCards.length > 0) {
    const first = viewCards[0]!.record;
    const byFile = new Map<string, ChatViewRef>();
    const all: ChatViewRef[] = [];
    let data: unknown;
    for (const { record, card } of viewCards) {
      if (card.data !== undefined) data = card.data;
      const ref: ChatViewRef = {
        filePath: card.filePath,
        slug: card.slug,
        title: card.title,
        source: card.source,
        ...(data !== undefined ? { data } : {}),
        createdAt: card.createdAt,
        toolCallId: `cloud:${turnId}:view-call:${record.seq}`,
        by: cardAuthor(card),
      };
      all.push(ref);
      byFile.delete(card.filePath);
      byFile.set(card.filePath, ref);
    }
    out.push({
      id: `cloud:${turnId}:view:${first.seq}`,
      role: "assistant",
      text: "",
      createdAt: first.createdAtMs,
      canonicalCreatedAt: first.createdAtMs,
      sequence: first.seq,
      ...(viewCardQuiet(viewCards[0]!.card) ? (all.length ? { viewVersions: all } : {}) : withVersions(all, byFile)),
    });
    return out;
  }
  for (const row of rows) {
    if (row.kind !== "schedule-notice") continue;
    out.push({
      id: `cloud:${turnId}:schedule-notice:${row.record.seq}`,
      role: "assistant",
      text: "",
      createdAt: row.record.createdAtMs,
      canonicalCreatedAt: row.record.createdAtMs,
      sequence: row.record.seq,
      scheduleNotice: row.card,
    });
  }
  for (const row of rows) {
    if (row.kind !== "safeguard") continue;
    out.push({
      id: `cloud:${turnId}:safeguard:${row.record.seq}`,
      role: "assistant",
      text: row.label,
      createdAt: row.record.createdAtMs,
      canonicalCreatedAt: row.record.createdAtMs,
      sequence: row.record.seq,
    });
  }
  if (out.length > 0) return out;
  let userMessageId = `cloud:${turnId}:user`;
  let terminal: Extract<JournalRecord, { kind: "turn" }> | undefined;
  for (const record of turn) {
    if (record.kind === "turn" && record.phase !== "started") terminal = record;
  }
  const toolResults = new Map<string, { error: boolean; payload: Record<string, unknown> }>();
  for (const row of rows) {
    if (row.kind !== "result") continue;
    const id = row.record.payload.toolCallId;
    if (typeof id === "string" && id) {
      toolResults.set(id, { error: row.record.payload.isError === true, payload: row.record.payload });
    }
  }

  for (const row of rows) {
    if (row.kind === "user") {
      const { record } = row;
      userMessageId = projectedMessageId(record);
      if (!row.shown) continue;
      out.push({
        id: userMessageId,
        canonicalId: `cloud:${turnId}:message:${record.seq}`,
        role: "user",
        ...userPresentation(row.message),
        ...(row.reaction ? { reaction: row.reaction.emoji, reactionAt: row.reaction.at } : {}),
        createdAt: row.at,
        canonicalCreatedAt: record.createdAtMs,
        sequence: record.seq,
        ...queuedPlaceOf(record.payload),
      });
      continue;
    }
    if (row.kind !== "reply" || row.record.hidden || row.quiet) continue;
    const { record, at: createdAt } = row;
    const calls = row.calls.map(stringArgs);
    const spawnedThreadIds: string[] = [];
    const startedThreadIds: string[] = [];
    const spawnedDescriptions: string[] = [];
    const tools: ToolStep[] = calls.flatMap((call) => {
      const result = toolResults.get(call.id);
      if (!result) return [];
      if (call.name === "spawn_agent" || call.name === "send_message") {
        const details = result.payload.details;
        const threadId = details && typeof details === "object" && "thread_id" in details ? details.thread_id : undefined;
        const argThreadId = call.args && "thread_id" in call.args ? call.args.thread_id : undefined;
        for (const candidate of [threadId, argThreadId]) {
          if (typeof candidate === "string" && candidate && !spawnedThreadIds.includes(candidate)) spawnedThreadIds.push(candidate);
        }
        if (call.name === "spawn_agent" && typeof threadId === "string" && threadId && !startedThreadIds.includes(threadId)) {
          startedThreadIds.push(threadId);
        }
        const description = call.name === "spawn_agent" && call.args && "description" in call.args ? call.args.description : undefined;
        if (typeof description === "string" && description.trim() && !spawnedDescriptions.includes(description.trim())) spawnedDescriptions.push(description.trim());
      }
      return [
        {
          id: call.id,
          toolName: call.name,
          status: result.error ? "error" : "completed",
          ...(call.args ? { args: call.args } : {}),
        },
      ];
    });
    const value = row.text;
    const storedRefs = storedJournalReplyRefs(record.payload);
    const replyRefs = storedRefs.length ? storedRefs : !value.trim() ? [] : row.refs.map(replyRefOf);
    const artifacts = [
      ...mapRouteArtifacts({ record, calls, conversationId, toolResults, createdAt }),
      ...generatedImageArtifacts({ record, calls, conversationId, toolResults, terminal, createdAt }),
    ];
    const viewed = viewRefs(record, toolResults, createdAt);
    const askRecords = calls.flatMap((call): UserAskRecord[] => {
      if (call.name !== "ask_user" && call.name !== "request_secure_input") return [];
      const result = toolResults.get(call.id);
      if (!result || result.error) return [];
      const content = Array.isArray(result.payload.content)
        ? result.payload.content
            .map((part) => asRecord(part))
            .map((part) => (typeof part?.text === "string" ? part.text : ""))
            .join("")
        : undefined;
      const parsed =
        parseAskUserToolResult(result.payload.details) ??
        parseAskUserToolResult(content);
      return parsed
        ? [{ id: `cloud:${turnId}:ask:${call.id}`, toolCallId: call.id, createdAt, ...parsed }]
        : [];
    });
    if (!value && !tools.length && !artifacts.length) continue;
    out.push({
      id: `cloud:${turnId}:message:${record.seq}`,
      requestId: userMessageId,
      role: "assistant",
      text: value,
      ...(replyRefs.length ? { replyRefs } : {}),
      createdAt,
      canonicalCreatedAt: record.createdAtMs,
      sequence: record.seq,
      ...(piEntryOf(record.payload) !== undefined ? { piEntry: piEntryOf(record.payload) } : {}),
      ...(tools.length ? { toolSteps: tools } : {}),
      ...(spawnedThreadIds.length ? { spawnedThreadIds } : {}),
      ...(startedThreadIds.length ? { startedThreadIds } : {}),
      ...(spawnedDescriptions.length ? { spawnedDescriptions } : {}),
      ...(artifacts.length ? { artifacts } : {}),
      ...viewed,
      ...(askRecords.length ? { askRecords } : {}),
    });
  }

  const htmlOutputs = new Map<string, Record<string, unknown>>();
  for (const { error, payload } of toolResults.values()) {
    const toolName =
      typeof payload.toolName === "string"
        ? (payload.toolName.split("__").at(-1) ?? payload.toolName)
        : "";
    const details = asRecord(payload.details);
    if (!error && toolName === "html" && typeof details?.filePath === "string") {
      htmlOutputs.set(details.filePath, details);
    }
  }
  const files = rows.flatMap((row) =>
    row.kind === "files" ? row.files.filter((file) => htmlOutputs.has(file.path)) : [],
  );
  const carded = new Set(files.map((file) => file.path));
  const canvases = [...htmlOutputs].filter(([filePath]) => !carded.has(filePath));
  if (files.length || canvases.length) {
    const createdAt = turn.at(-1)?.createdAtMs ?? 0;
    const artifacts: ChatArtifact[] = [
      ...files.map((file) => cloudFileArtifact(file, conversationId, createdAt)),
      ...canvases.map(([filePath, details]): ChatArtifact => ({
        id: `cloud:${turnId}:canvas:${filePath}`,
        conversationId,
        payload: {
          kind: "canvas-html",
          filePath,
          ...(typeof details.title === "string" && details.title ? { title: details.title } : {}),
          ...(typeof details.slug === "string" && details.slug ? { slug: details.slug } : {}),
          createdAt: typeof details.createdAt === "number" ? details.createdAt : createdAt,
          ...(details.driveBacked === true ? { driveBacked: true } : {}),
        },
      })),
    ];
    const lastAssistantIndex = out.findLastIndex(
      (message) =>
        message.role === "assistant" && message.requestId === userMessageId,
    );
    if (lastAssistantIndex >= 0) {
      const assistant = out[lastAssistantIndex]!;
      out[lastAssistantIndex] = {
        ...assistant,
        artifacts: [...(assistant.artifacts ?? []), ...artifacts],
      };
    } else {
      out.push({
        id: `cloud:${turnId}:files`,
        requestId: userMessageId,
        role: "assistant",
        text: "",
        artifacts,
        createdAt: turn.at(-1)?.createdAtMs,
        sequence: turn.at(-1)?.seq,
      });
    }
  }

  const notice = rows.at(-1);
  if (notice?.kind === "notice") {
    out.push({
      id: `cloud:${turnId}:notice:${notice.record.seq}`,
      requestId: userMessageId,
      role: "assistant",
      text: notice.record.notice,
      createdAt: notice.record.createdAtMs,
      canonicalCreatedAt: notice.record.createdAtMs,
      sequence: notice.record.seq,
      ...(notice.record.phase === "canceled" ? { stopped: true } : {}),
    });
  }
  return out;
};

const replyRefOf = (ref: JournalRowRef): ReplyRef =>
  ref.kind === "agent"
    ? ref
    : { kind: "message", sequence: ref.sequence, id: projectedMessageId(ref.record), role: ref.role, preview: ref.preview };

type TurnProjection = ProjectedTurn & { rows: JournalTurnRows };

type ProjectionMemo = { projection?: TurnProjection; prior?: { projection?: TurnProjection } };

const projectionOf = (rows: JournalTurnRows, conversationId: string): TurnProjection => {
  const memo = rows.turn.memo as ProjectionMemo;
  const cached = memo.projection;
  if (cached?.rows === rows) return cached;
  const messages = projectTurn(rows, conversationId);
  const before = (cached ?? memo.prior?.projection)?.messages;
  delete memo.prior;
  const projection: TurnProjection = {
    turnId: rows.turnId,
    rows,
    messages: before ? shareUnchanged(before, messages) : messages,
  };
  memo.projection = projection;
  return projection;
};

const shareUnchanged = (
  before: readonly ChatMessage[],
  after: ChatMessage[],
): ChatMessage[] =>
  after.map((message) => {
    const prior = before.find((candidate) => candidate.id === message.id);
    return prior ? replaceEqualDeep(prior, message) : message;
  });

export const projectCloudConversationMessages = (args: {
  conversationId?: string;
  records: readonly JournalRecord[];
  hasOlder?: boolean;
}): ChatMessage[] => {
  const conversationId = args.conversationId ?? "";
  const shown = withoutSafeguardRemoved(args.records);
  const index = journalIndex(shown === args.records ? conversationId : `${conversationId}:shown`, shown);
  const hasOlder = args.hasOlder === true;
  const turns = projectJournal(index, { hasOlder }).map((rows) => projectionOf(rows, conversationId));
  const cut = journalLeadingTurnCut(index, hasOlder);
  return projectMobileLifecycle(turns, index, conversationId, (turnId) => {
    const turn = index.turn(turnId);
    return turn && turn !== cut ? (turn.memo as ProjectionMemo).projection : undefined;
  });
};
type TurnPhases = { last?: string; firstAt: number; failed: boolean };

const turnPhases = (turn: JournalTurn): TurnPhases => {
  const memo = turn.memo as { phases?: TurnPhases };
  if (!memo.phases) {
    const phases: TurnPhases = { firstAt: Infinity, failed: false };
    for (const record of turn.records) {
      if (record.kind !== "turn") continue;
      if (phases.last === undefined) phases.firstAt = record.seq;
      phases.last = record.phase;
      if (record.phase !== "started" && record.phase !== "completed") phases.failed = true;
    }
    memo.phases = phases;
  }
  return memo.phases;
};

export const journalTurnUnsuccessful = (index: JournalIndex, turnId: string): boolean => {
  const turn = index.turn(turnId);
  return turn ? turnPhases(turn).failed : false;
};

export const activeCloudTurnId = (
  index: JournalIndex,
  live: LiveTurn | null,
): string | null => {
  if (live) {
    const turn = index.turn(live.turnId);
    const last = turn ? turnPhases(turn).last : undefined;
    if (last === undefined || last === "started") return live.turnId;
  }
  let active: { turnId: string; at: number } | null = null;
  for (const turn of index.turns) {
    const phases = turnPhases(turn);
    if (phases.last === "started" && (!active || phases.firstAt > active.at)) {
      active = { turnId: turn.turnId, at: phases.firstAt };
    }
  }
  return active?.turnId ?? null;
};

export { journalWorkingActivity as cloudTurnActivity } from "@stella/contracts/journal-working-activity";

export const canonicalCloudDispatchIdForTurn = (
  index: JournalIndex,
  turnId: string | null,
): string | null => {
  const records = turnId ? index.turn(turnId)?.records : undefined;
  if (!records) return null;
  for (let at = records.length - 1; at >= 0; at -= 1) {
    const record = records[at]!;
    if (record.kind === "message" && record.role === "user" && record.clientMsgId) {
      return record.clientMsgId;
    }
  }
  return null;
};

const turnSentMessageIds = (turn: JournalTurn): readonly string[] => {
  const memo = turn.memo as { sentMessageIds?: readonly string[] };
  return (memo.sentMessageIds ??= turn.records.flatMap((record) => {
    if (record.kind !== "message" || record.role !== "user") return [];
    const origin = record.payload.originUserMessageId;
    return [
      ...(record.clientMsgId ? [record.clientMsgId] : []),
      ...(typeof origin === "string" && origin.trim() ? [origin.trim()] : []),
    ];
  }));
};

/**
 * The phone's sends whose message the journal window holds, by the phone's own
 * message id. The journal names a send in different ways depending on where it
 * ran: a computer keeps the phone's id as `clientMsgId`, a cloud turn uses the
 * placement dispatch id (`dsp:…`) and keeps the phone's id as
 * `originUserMessageId`. Match all of them, or a send that ran on a computer is
 * never seen as recorded.
 */
export const recordedCloudSendIds = (
  index: JournalIndex,
  dispatchBindings: ReadonlyMap<string, string | null>,
): ReadonlySet<string> => {
  const found = new Set<string>();
  if (dispatchBindings.size === 0) return found;
  const sendByJournalId = new Map<string, string>();
  for (const [localId, dispatchId] of dispatchBindings) {
    sendByJournalId.set(localId, localId);
    if (dispatchId) sendByJournalId.set(dispatchId, localId);
  }
  for (
    let at = index.turns.length - 1;
    at >= 0 && found.size < dispatchBindings.size;
    at -= 1
  ) {
    for (const id of turnSentMessageIds(index.turns[at]!)) {
      const localId = sendByJournalId.get(id);
      if (localId) found.add(localId);
    }
  }
  return found;
};

/**
 * Remembers every send the journal has recorded, for the whole session. The
 * window can later drop that record (a long background reloads only the newest
 * records); the send must stay recorded, or its local copy would come back as
 * unsent below the newest reply.
 */
export const createRecordedCloudSends = () => {
  let recorded: ReadonlySet<string> = new Set();
  return (seen: ReadonlySet<string>): ReadonlySet<string> => {
    let grown: Set<string> | null = null;
    for (const id of seen) {
      if (!recorded.has(id)) (grown ??= new Set(recorded)).add(id);
    }
    if (grown) recorded = grown;
    return recorded;
  };
};

const SWITCH_RECORDS: JournalView = {
  id: "destination-switches",
  test: (record) => {
    if (record.kind !== "message") return false;
    if (record.role === "assistant") {
      return toolCalls(record).some((call) => call.name === "switch_to" || call.name === "switch_destination");
    }
    if (record.role !== "toolResult") return false;
    const toolName = record.payload.toolName;
    return typeof toolName !== "string" || toolName.includes("switch_to") || toolName.includes("switch_destination");
  },
};

const switches = new WeakMap<readonly JournalRecord[], DestinationSwitch | null>();

export const latestJournalDestinationSwitch = (
  index: JournalIndex,
): DestinationSwitch | null => {
  const records = index.view(SWITCH_RECORDS);
  let latest = switches.get(records);
  if (latest === undefined) {
    latest = latestDestinationSwitch(records);
    switches.set(records, latest);
  }
  return latest;
};

const safeNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;

/** The place a message sent while Stella was busy keeps: a computer marks the runtime entry, the cloud the record. */
const queuedPlaceOf = (payload: Record<string, unknown>): Pick<ChatMessage, "sentAfterEntry" | "sentAfterSequence"> => {
  const entry = safeNumber(payload.sentAfterEntry);
  if (entry !== undefined) return { sentAfterEntry: entry };
  const sequence = safeNumber(payload.sentAfterSeq);
  return sequence !== undefined ? { sentAfterSequence: sequence } : {};
};

const queuedRowView = (message: ChatMessage): QueuedRowView => {
  if (message.role === "assistant") {
    return {
      kind: "reply",
      ...(message.piEntry !== undefined ? { entry: message.piEntry } : {}),
      ...(message.sequence !== undefined ? { sequence: message.sequence } : {}),
    };
  }
  if (message.sentAfterEntry !== undefined) return { kind: "message", sentAfter: { entry: message.sentAfterEntry } };
  return {
    kind: "message",
    ...(message.sentAfterSequence !== undefined ? { sentAfter: { sequence: message.sentAfterSequence } } : {}),
  };
};

export const mergeCanonicalCloudMessages = (args: {
  canonical: readonly ChatMessage[];
  local: readonly ChatMessage[];
  dispatchBindings: ReadonlyMap<string, string | null>;
  /** Local ids of the sends the journal has recorded (`recordedCloudSendIds`). */
  recordedSendIds: ReadonlySet<string>;
}): ChatMessage[] => {
  if (args.local.length === 0) return keepRepliesBelowQueuedRows(args.canonical, queuedRowView);
  const canonicalIds = new Set(args.canonical.map((message) => message.id));
  const canonicalAssistantOwners = new Set(
    args.canonical.flatMap((message) =>
      message.role === "assistant" && message.requestId
        ? [message.requestId]
        : [],
    ),
  );
  const pendingLocalIds = new Set(
    [...args.dispatchBindings.keys()].filter(
      (localId) => !args.recordedSendIds.has(localId),
    ),
  );
  const trackedLocalIds = new Set(args.dispatchBindings.keys());
  const optimistic = args.local.filter((message) => {
    if (canonicalIds.has(message.id)) return false;
    if (message.role === "user") return pendingLocalIds.has(message.id);
    const owner = message.requestId;
    return Boolean(
      owner &&
        trackedLocalIds.has(owner) &&
        !canonicalAssistantOwners.has(owner) &&
        (pendingLocalIds.has(owner) || canonicalIds.has(owner)),
    );
  });
  const localById = new Map(args.local.map(message => [message.id, message]));
  const canonical = args.canonical.map(message => {
    const local = localById.get(message.id);
    if (message.role !== "user" || local?.role !== "user") return message;
    return {
      ...message,
      ...(message.attachmentPaths?.length ? {
        attachmentPreviews: message.attachmentPaths.map(path =>
          local.attachmentPreviews?.find(preview => preview.path === path)
          ?? message.attachmentPreviews?.find(preview => preview.path === path)
          ?? { path, name: chatAttachmentDisplayName(path) }),
      } : {}),
      ...(!message.thumbnailUris?.length && local.thumbnailUris?.length
        ? { thumbnailUris: local.thumbnailUris, hasImage: true } : {}),
      ...(!message.documentNames?.length && local.documentNames?.length
        ? { documentNames: local.documentNames } : {}),
      ...(!message.quotedText && local.quotedText ? { quotedText: local.quotedText } : {}),
    };
  });
  return keepRepliesBelowQueuedRows(placeUnrecordedRows(canonical, optimistic, placeOfMessage), queuedRowView);
};

const placeOfMessage = (message: ChatMessage): ChatRowPlace => ({
  id: message.id,
  ...(message.requestId ? { ownerId: message.requestId } : {}),
  ...(message.sequence !== undefined ? { sequence: message.sequence } : {}),
  ...(message.send === "not_sent" && message.sentAfterSequence !== undefined
    ? { afterSequence: message.sentAfterSequence }
    : {}),
});

export const rebindCanonicalCloudMessages = (
  canonical: readonly ChatMessage[],
  dispatchBindings: ReadonlyMap<string, string | null>,
): ChatMessage[] => {
  const localByDispatch = new Map<string, string>();
  for (const [localId, dispatchId] of dispatchBindings) {
    if (dispatchId) localByDispatch.set(dispatchId, localId);
  }
  if (localByDispatch.size === 0) return canonical as ChatMessage[];
  return canonical.map((message) => {
    const localId = localByDispatch.get(message.id);
    const localRequestId = message.requestId
      ? localByDispatch.get(message.requestId)
      : undefined;
    if (!localId && !localRequestId) return message;
    return {
      ...message,
      ...(localId
        ? {
            id: localId,
            canonicalId: message.canonicalId ?? message.id,
          }
        : {}),
      ...(localRequestId ? { requestId: localRequestId } : {}),
    };
  });
};
