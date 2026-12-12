import { replyRefsKey } from "@/features/chat/lib/reply-refs";
import type {
  Attachment,
  ChannelEnvelope,
} from "@/features/chat/lib/event-transforms";
import type { OfficePreviewRef } from "@stella/contracts/office-preview";
import type { DisplayPayload } from "@stella/contracts/desktop/display-payload";
import type {
  AssistantRowViewModel,
  EventRowViewModel,
  UserRowViewModel,
} from "@/features/chat/conversation-row-types";

function attachmentsEqual(a: Attachment[], b: Attachment[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;

  for (let i = 0; i < a.length; i += 1) {
    const av = a[i];
    const bv = b[i];

    if ((av.id ?? null) !== (bv.id ?? null)) return false;
    if ((av.url ?? null) !== (bv.url ?? null)) return false;
    if ((av.mimeType ?? null) !== (bv.mimeType ?? null)) return false;
    if ((av.name ?? null) !== (bv.name ?? null)) return false;
  }

  return true;
}

const reactionsEqual = (
  a: ChannelEnvelope["reactions"] | undefined,
  b: ChannelEnvelope["reactions"] | undefined,
): boolean => {
  const left = a ?? [];
  const right = b ?? [];
  if (left === right) return true;
  if (left.length !== right.length) return false;

  for (let i = 0; i < left.length; i += 1) {
    const av = left[i];
    const bv = right[i];
    if (!av || !bv) return false;
    if (av.emoji !== bv.emoji) return false;
    if (av.action !== bv.action) return false;
    if ((av.targetMessageId ?? null) !== (bv.targetMessageId ?? null))
      return false;
  }

  return true;
};

const channelEnvelopeEqual = (
  a: ChannelEnvelope | undefined,
  b: ChannelEnvelope | undefined,
): boolean => {
  if (a === b) return true;
  if (!a || !b) return a === b;

  return (
    a.provider === b.provider &&
    a.kind === b.kind &&
    reactionsEqual(a.reactions, b.reactions)
  );
};

const stringArraysEqual = (
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean => {
  if (a === b) return true;
  const al = a?.length ?? 0;
  const bl = b?.length ?? 0;
  if (al !== bl) return false;
  if (al === 0) return true;
  for (let i = 0; i < al; i += 1) {
    if (a![i] !== b![i]) return false;
  }
  return true;
};

const linkedFilesEqual = (
  a: ReadonlyArray<{ path: string }> | undefined,
  b: ReadonlyArray<{ path: string }> | undefined,
): boolean => {
  if (a === b) return true;
  const al = a?.length ?? 0;
  const bl = b?.length ?? 0;
  if (al !== bl) return false;
  if (al === 0) return true;
  for (let i = 0; i < al; i += 1) {
    if (a![i]!.path !== b![i]!.path) return false;
  }
  return true;
};

const jsonFieldEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) {
    return (a ?? null) === (b ?? null);
  }
  return JSON.stringify(a) === JSON.stringify(b);
};

const resourcePayloadEqual = (
  a: DisplayPayload | undefined,
  b: DisplayPayload | undefined,
): boolean => {
  if (a === b) return true;
  if (!a || !b) return a === b;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "canvas-html": {
      const bb = b as Extract<DisplayPayload, { kind: "canvas-html" }>;
      return (
        a.filePath === bb.filePath &&
        (a.title ?? null) === (bb.title ?? null) &&
        (a.slug ?? null) === (bb.slug ?? null) &&
        a.createdAt === bb.createdAt
      );
    }
    case "office":
      return (
        a.previewRef.sourcePath ===
        (b as { previewRef: OfficePreviewRef }).previewRef.sourcePath
      );
    case "markdown": {
      const bb = b as Extract<DisplayPayload, { kind: "markdown" }>;
      return (
        a.filePath === bb.filePath &&
        (a.createdAt ?? null) === (bb.createdAt ?? null)
      );
    }
    case "source-diff": {
      const bb = b as Extract<DisplayPayload, { kind: "source-diff" }>;
      return (
        a.filePath === bb.filePath &&
        (a.patch ?? null) === (bb.patch ?? null) &&
        (a.createdAt ?? null) === (bb.createdAt ?? null)
      );
    }
    case "file-artifact": {
      const bb = b as Extract<DisplayPayload, { kind: "file-artifact" }>;
      return (
        a.filePath === bb.filePath &&
        a.artifactKind === bb.artifactKind &&
        (a.createdAt ?? null) === (bb.createdAt ?? null)
      );
    }
    case "pdf":
      return a.filePath === (b as { filePath: string }).filePath;
    case "url": {
      const bb = b as Extract<DisplayPayload, { kind: "url" }>;
      return (
        a.url === bb.url &&
        a.title === bb.title &&
        a.tabId === bb.tabId &&
        (a.tooltip ?? null) === (bb.tooltip ?? null)
      );
    }
    case "trash": {
      const bb = b as Extract<DisplayPayload, { kind: "trash" }>;
      return (
        (a.title ?? null) === (bb.title ?? null) &&
        (a.createdAt ?? null) === (bb.createdAt ?? null)
      );
    }
    case "media": {
      const bb = b as Extract<DisplayPayload, { kind: "media" }>;
      if ((a.presentation ?? null) !== (bb.presentation ?? null)) return false;
      if ((a.numImages ?? null) !== (bb.numImages ?? null)) return false;
      if ((a.imageIndex ?? null) !== (bb.imageIndex ?? null)) return false;
      if (a.asset.kind !== bb.asset.kind) return false;
      if (a.asset.kind === "image" && bb.asset.kind === "image") {
        return a.asset.filePaths.join("|") === bb.asset.filePaths.join("|");
      }
      if (
        (a.asset.kind === "video" || a.asset.kind === "audio") &&
        (bb.asset.kind === "video" || bb.asset.kind === "audio")
      ) {
        return a.asset.filePath === bb.asset.filePath;
      }
      return JSON.stringify(a.asset) === JSON.stringify(bb.asset);
    }
  }
  return undefined as never;
};

const sourceDiffPayloadsEqual = (
  a: DisplayPayload[] | undefined,
  b: DisplayPayload[] | undefined,
): boolean => {
  if (a === b) return true;
  if (!a || !b) return (a?.length ?? 0) === (b?.length ?? 0);
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const aa = a[index]!;
    const bb = b[index]!;
    if (aa.kind !== "source-diff" || bb.kind !== "source-diff") {
      if (!resourcePayloadEqual(aa, bb)) return false;
      continue;
    }
    if (aa.filePath !== bb.filePath) return false;
    if ((aa.patch ?? null) !== (bb.patch ?? null)) return false;
    if ((aa.createdAt ?? null) !== (bb.createdAt ?? null)) return false;
  }
  return true;
};

const backgroundWorkEqual = (
  a: AssistantRowViewModel["backgroundWork"],
  b: AssistantRowViewModel["backgroundWork"],
): boolean => {
  if (a === b) return true;
  if (!a || !b) return a === b;
  if (a.cardId !== b.cardId) return false;
  if (a.threadIds.length !== b.threadIds.length) return false;
  if (a.completedThreadIds.length !== b.completedThreadIds.length) return false;
  for (let i = 0; i < a.threadIds.length; i += 1) {
    if (a.threadIds[i] !== b.threadIds[i]) return false;
    if (a.descriptions[a.threadIds[i]] !== b.descriptions[b.threadIds[i]]) {
      return false;
    }
    if (
      (a.statusTexts?.[a.threadIds[i]] ?? null) !==
      (b.statusTexts?.[b.threadIds[i]] ?? null)
    ) {
      return false;
    }
    const threadId = a.threadIds[i]!;
    if (a.spawnedAtMs?.[threadId] !== b.spawnedAtMs?.[threadId]) return false;
    if (
      a.startEventIdsByThread[threadId] !== b.startEventIdsByThread[threadId]
    ) {
      return false;
    }
    if (
      (a.attemptGenerationsByThread?.[threadId] ?? null) !==
      (b.attemptGenerationsByThread?.[threadId] ?? null)
    ) {
      return false;
    }
    if (
      (a.rootRunIdsByThread[threadId] ?? null) !==
      (b.rootRunIdsByThread[threadId] ?? null)
    ) {
      return false;
    }
    if (
      (a.progressTexts?.[threadId] ?? null) !==
      (b.progressTexts?.[threadId] ?? null)
    ) {
      return false;
    }
    if (
      (a.terminalEventIdsByThread?.[threadId] ?? null) !==
      (b.terminalEventIdsByThread?.[threadId] ?? null)
    ) {
      return false;
    }
  }
  for (let i = 0; i < a.completedThreadIds.length; i += 1) {
    if (a.completedThreadIds[i] !== b.completedThreadIds[i]) return false;
  }
  const aStopped = a.stoppedThreadIds ?? [];
  const bStopped = b.stoppedThreadIds ?? [];
  if (aStopped.length !== bStopped.length) return false;
  for (let i = 0; i < aStopped.length; i += 1) {
    if (aStopped[i] !== bStopped[i]) return false;
  }
  const aFailed = a.failedThreadIds ?? [];
  const bFailed = b.failedThreadIds ?? [];
  if (aFailed.length !== bFailed.length) return false;
  for (let i = 0; i < aFailed.length; i += 1) {
    if (aFailed[i] !== bFailed[i]) return false;
  }
  const aSuperseded = a.supersededThreadIds ?? [];
  const bSuperseded = b.supersededThreadIds ?? [];
  if (aSuperseded.length !== bSuperseded.length) return false;
  for (let i = 0; i < aSuperseded.length; i += 1) {
    if (aSuperseded[i] !== bSuperseded[i]) return false;
  }
  const aFollowUp = a.followUpThreadIds ?? [];
  const bFollowUp = b.followUpThreadIds ?? [];
  if (aFollowUp.length !== bFollowUp.length) return false;
  for (let i = 0; i < aFollowUp.length; i += 1) {
    if (aFollowUp[i] !== bFollowUp[i]) return false;
  }
  if (
    !agentCompletionEqual(
      { sections: a.completionSections ?? [] },
      { sections: b.completionSections ?? [] },
    )
  ) {
    return false;
  }
  return true;
};

const agentCompletionEqual = (
  a: AssistantRowViewModel["agentCompletion"],
  b: AssistantRowViewModel["agentCompletion"],
): boolean => {
  if (a === b) return true;
  if (!a || !b) return a === b;
  if (a.sections.length !== b.sections.length) return false;
  for (let i = 0; i < a.sections.length; i += 1) {
    const as = a.sections[i]!;
    const bs = b.sections[i]!;
    if (as.agentId !== bs.agentId) return false;
    if (as.title !== bs.title) return false;
    if (as.startEventId !== bs.startEventId) return false;
    if (as.completionEventId !== bs.completionEventId) return false;
    if (as.rootRunId !== bs.rootRunId) return false;
    if (as.completedAtMs !== bs.completedAtMs) return false;
    if (as.result !== bs.result) return false;
    if (as.files.length !== bs.files.length) return false;
    for (let j = 0; j < as.files.length; j += 1) {
      const af = as.files[j]!;
      const bf = bs.files[j]!;
      if (af.path !== bf.path) return false;
      if (af.timestamp !== bf.timestamp) return false;
      if (af.payload.kind !== bf.payload.kind) return false;
    }
  }
  return true;
};

const askRecordsEqual = (
  a: AssistantRowViewModel["askRecords"],
  b: AssistantRowViewModel["askRecords"],
): boolean => {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every(
    (record, index) =>
      record.id === b[index]?.id &&
      record.defaulted === b[index]?.defaulted &&
      record.answers.length === b[index]?.answers.length,
  );
};

const mapArtifactsEqual = (
  a: AssistantRowViewModel["mapArtifacts"],
  b: AssistantRowViewModel["mapArtifacts"],
): boolean => {
  if (a === b) return true;
  if (!a || !b) return (a?.length ?? 0) === (b?.length ?? 0);
  if (a.length !== b.length) return false;
  return a.every(
    (artifact, index) =>
      artifact.id === b[index].id && artifact.map === b[index].map,
  );
};

const appSelectionLabelsEqual = (
  a: UserRowViewModel["appSelectionLabels"],
  b: UserRowViewModel["appSelectionLabels"],
): boolean => {
  if (a === b) return true;
  if ((a?.length ?? 0) !== (b?.length ?? 0)) return false;
  return (a ?? []).every((label, index) => label === b?.[index]);
};

const userRowEqual = (a: UserRowViewModel, b: UserRowViewModel): boolean =>
  a.id === b.id &&
  a.text === b.text &&
  (a.timestampMs ?? null) === (b.timestampMs ?? null) &&
  a.arrivedAt === b.arrivedAt &&
  (a.windowLabel ?? null) === (b.windowLabel ?? null) &&
  (a.windowPreviewImageUrl ?? null) === (b.windowPreviewImageUrl ?? null) &&
  appSelectionLabelsEqual(a.appSelectionLabels, b.appSelectionLabels) &&
  a.viewAction?.title === b.viewAction?.title &&
  a.viewAction?.label === b.viewAction?.label &&
  a.canvasAction?.chip === b.canvasAction?.chip &&
  a.canvasAction?.canvas === b.canvasAction?.canvas &&
  (a.activityLabel ?? null) === (b.activityLabel ?? null) &&
  (a.pastedTexts?.length ?? 0) === (b.pastedTexts?.length ?? 0) &&
  (a.quotedText ?? null) === (b.quotedText ?? null) &&
  (a.reaction ?? null) === (b.reaction ?? null) &&
  (a.reactionAt ?? null) === (b.reactionAt ?? null) &&
  Boolean(a.hidden) === Boolean(b.hidden) &&
  (a.sendFailed ?? null) === (b.sendFailed ?? null) &&
  Boolean(a.sendPending) === Boolean(b.sendPending) &&
  (a.voice ?? null) === (b.voice ?? null) &&
  (a.voiceShape ?? null) === (b.voiceShape ?? null) &&
  stringArraysEqual(a.spawnedThreadIds, b.spawnedThreadIds) &&
  stringArraysEqual(a.spawnedDescriptions, b.spawnedDescriptions) &&
  attachmentsEqual(a.attachments, b.attachments) &&
  channelEnvelopeEqual(a.channelEnvelope, b.channelEnvelope);

const assistantRowEqual = (
  a: AssistantRowViewModel,
  b: AssistantRowViewModel,
): boolean =>
  a.id === b.id &&
  a.text === b.text &&
  (a.timestampMs ?? null) === (b.timestampMs ?? null) &&
  a.cacheKey === b.cacheKey &&
  (a.sourceMessageId ?? null) === (b.sourceMessageId ?? null) &&
  (a.sourceMessageSequence ?? null) === (b.sourceMessageSequence ?? null) &&
  (a.toolEventSummary?.totalCount ?? 0) ===
    (b.toolEventSummary?.totalCount ?? 0) &&
  (a.toolEventSummary?.loadedCount ?? 0) ===
    (b.toolEventSummary?.loadedCount ?? 0) &&
  Boolean(a.toolEventSummary?.truncated) ===
    Boolean(b.toolEventSummary?.truncated) &&
  Boolean(a.toolEventSummary?.totalCountIsLowerBound) ===
    Boolean(b.toolEventSummary?.totalCountIsLowerBound) &&
  Boolean(a.toolEventSummary?.detailLoaded) ===
    Boolean(b.toolEventSummary?.detailLoaded) &&
  Boolean(a.toolEventSummary?.detailHasMore) ===
    Boolean(b.toolEventSummary?.detailHasMore) &&
  Boolean(a.toolEventSummary?.livePinsPending) ===
    Boolean(b.toolEventSummary?.livePinsPending) &&
  (a.toolEventSummary?.detailCursor?.timestamp ?? null) ===
    (b.toolEventSummary?.detailCursor?.timestamp ?? null) &&
  (a.toolEventSummary?.detailCursor?.id ?? null) ===
    (b.toolEventSummary?.detailCursor?.id ?? null) &&
  (a.toolEventSummary?.detailCursor?.sequence ?? null) ===
    (b.toolEventSummary?.detailCursor?.sequence ?? null) &&
  a.arrivedAt === b.arrivedAt &&
  Boolean(a.isIntraTurn) === Boolean(b.isIntraTurn) &&
  (a.replyToUserMessageId ?? null) === (b.replyToUserMessageId ?? null) &&
  jsonFieldEqual(a.responseTarget, b.responseTarget) &&
  (a.replyRefs === b.replyRefs || replyRefsKey(a.replyRefs) === replyRefsKey(b.replyRefs)) &&
  stringArraysEqual(a.agentLabelIds, b.agentLabelIds) &&
  stringArraysEqual(a.spawnedThreadIds, b.spawnedThreadIds) &&
  stringArraysEqual(a.spawnedDescriptions, b.spawnedDescriptions) &&
  (a.officePreviewRef?.sessionId ?? null) ===
    (b.officePreviewRef?.sessionId ?? null) &&
  resourcePayloadEqual(a.resourcePayload, b.resourcePayload) &&
  sourceDiffPayloadsEqual(a.viewPayloads, b.viewPayloads) &&
  linkedFilesEqual(a.linkedFiles, b.linkedFiles) &&
  sourceDiffPayloadsEqual(a.inlineImagePayloads, b.inlineImagePayloads) &&
  sourceDiffPayloadsEqual(a.sourceDiffPayloads, b.sourceDiffPayloads) &&
  mapArtifactsEqual(a.mapArtifacts, b.mapArtifacts) &&
  askRecordsEqual(a.askRecords, b.askRecords) &&
  (a.connectPlan === undefined) === (b.connectPlan === undefined) &&
  a.connectPlan?.recommended === b.connectPlan?.recommended &&
  backgroundWorkEqual(a.backgroundWork, b.backgroundWork) &&
  agentCompletionEqual(a.agentCompletion, b.agentCompletion) &&
  (a.voiceSession?.durationMs ?? null) ===
    (b.voiceSession?.durationMs ?? null) &&
  (a.reminder?.fireId ?? null) === (b.reminder?.fireId ?? null) &&
  (a.welcome?.version ?? null) === (b.welcome?.version ?? null) &&
  (a.welcome?.guide?.id ?? null) === (b.welcome?.guide?.id ?? null) &&
  jsonFieldEqual(a.scheduleNotice, b.scheduleNotice) &&
  jsonFieldEqual(a.scheduleNoticeRun, b.scheduleNoticeRun);

export const eventRowEqual = (
  a: EventRowViewModel,
  b: EventRowViewModel,
): boolean => {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === "user" && b.kind === "user") return userRowEqual(a, b);
  if (a.kind === "assistant" && b.kind === "assistant")
    return assistantRowEqual(a, b);
  return false;
};
