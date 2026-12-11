import type {
  AssistantRowViewModel,
  EventRowViewModel,
} from "@/features/chat/conversation-row-types";

export const SHOW_AGENT_CARDS = false;

export const shownAgentLabelIds = (row: AssistantRowViewModel): string[] =>
  SHOW_AGENT_CARDS ? (row.agentLabelIds ?? []) : [];

export const assistantRowHasVisibleContent = (
  row: AssistantRowViewModel,
): boolean =>
  assistantRowHasOwnContent(row) || shownAgentLabelIds(row).length > 0;

export const assistantRowHasOwnContent = (
  row: AssistantRowViewModel,
): boolean =>
  row.text.trim().length > 0 ||
  Boolean(row.officePreviewRef) ||
  Boolean(row.resourcePayload) ||
  (row.linkedFiles?.length ?? 0) > 0 ||
  (row.inlineImagePayloads?.length ?? 0) > 0 ||
  (row.viewPayloads?.length ?? 0) > 0 ||
  (row.mapArtifacts?.length ?? 0) > 0 ||
  (row.askRecords?.length ?? 0) > 0 ||
  (row.sourceDiffPayloads?.length ?? 0) > 0 ||
  Boolean(row.voiceSession) ||
  Boolean(row.scheduleNotice);
export const eventRowRendersContent = (row: EventRowViewModel): boolean =>
  row.kind === "user" ? !row.hidden : assistantRowHasVisibleContent(row);
