import type {
  AssistantRowViewModel,
  EventRowViewModel,
} from "@/features/chat/conversation-row-types";
import { hasInlineBlocks, splitInlineViews } from "@stella/contracts/inline-views";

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

const OPENS_WITH_FENCE = /^\s*(?:`{3}|~{3})/u;

/** Whether a reply's words are only a suggested next step that isn't standing: it stands while the reply is the chat's last. */
export const onlyPastNextStep = (text: string, last: boolean): boolean => {
  if (!OPENS_WITH_FENCE.test(text) || !hasInlineBlocks(text)) return false;
  const segments = splitInlineViews(text);
  return segments.every((segment) => segment.kind === "next") && !(last && segments.some((segment) => segment.kind === "next" && segment.closed));
};

/** Whether a row has nothing to show because its reply was only a next step (`onlyPastNextStep`), with no files or cards beside it. */
export const rowIsOnlyPastNextStep = (row: EventRowViewModel, last: boolean): boolean =>
  row.kind === "assistant" &&
  onlyPastNextStep(row.text, last) &&
  !row.reminder &&
  !row.welcome &&
  !row.connectPlan &&
  !row.agentCompletion?.sections.length &&
  !assistantRowHasVisibleContent({ ...row, text: "" });
