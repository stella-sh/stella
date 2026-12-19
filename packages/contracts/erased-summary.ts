import { CONTEXT_HANDOFF_PREFIX, isContextHandoffText } from "./context-handoff.ts";

/**
 * What takes the place of a context summary that covered erased messages. It opens the way a handoff does, so every
 * reader still sees the boundary, and an engine that keeps its own session starts a new one.
 */
export const ERASED_SUMMARY_NOTICE = `${CONTEXT_HANDOFF_PREFIX}\n\n<handoff_notes>\nThe notes about the earlier part of this conversation were removed because the user erased something they covered. The messages that remain are still in this conversation's history.\n</handoff_notes>`;

export const isErasedSummaryNotice = (text: string): boolean => text.startsWith(ERASED_SUMMARY_NOTICE);

/** The same for a conversation nothing was erased from, when the computer that carried it on never sent its summary. */
export const CATCH_UP_NOTICE = `${CONTEXT_HANDOFF_PREFIX}\n\n<handoff_notes>\nThere are no notes about the earlier part of this conversation: it went on at a computer, and what was said there is too long to bring over.\n</handoff_notes>`;

const SUMMARY_GAP = "\n\nMore was said after these notes, up to message #";

/**
 * What stands at a computer's summary in an erased conversation. That summary may repeat what was erased, so only its
 * position is kept: the notes already here, or the notice, move up to it. The text names the position, since a store
 * takes a checkpoint with the same text as its own for one it already has.
 */
export const standInSummary = (current: string | undefined, throughSeq: number): string => {
  if (current === undefined || isErasedSummaryNotice(current)) return `${ERASED_SUMMARY_NOTICE}\n\nThey covered everything up to message #${throughSeq}.`;
  const gap = current.indexOf(SUMMARY_GAP);
  return `${gap < 0 ? current : current.slice(0, gap)}${SUMMARY_GAP}${throughSeq}. Those messages are still in this conversation's history.`;
};

/** Whether a checkpoint only holds a place, so that notes about the same stretch may take it. */
export const isStandInSummary = (text: string): boolean => isErasedSummaryNotice(text) || text.includes(SUMMARY_GAP);

/** The message a stand-in reaches up to; undefined for the plain notice. */
export const standInThrough = (text: string): string | undefined => /message #(\d+)\.[^#]*$/u.exec(text)?.[1];

type SummaryEntry = { kind?: unknown; model?: Array<{ content?: unknown; timestamp?: unknown }> };

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part as { type?: unknown; text?: unknown } | null)?.type === "text" ? String((part as { text?: unknown }).text ?? "") : "").join("\n")
      : "";

/** Whether a stored pi entry is a context summary that still says something of its own. */
export const isStandingSummary = (record: unknown): boolean => {
  const entry = record as SummaryEntry | null;
  if (entry?.kind !== "pi.compaction" && entry?.kind !== "pi.reset") return false;
  const text = textOf(entry.model?.[0]?.content);
  if (!text || isErasedSummaryNotice(text)) return false;
  return entry.kind === "pi.compaction" || isContextHandoffText(text);
};

/** When a summary was written, or undefined for one that doesn't say. */
export const summaryWrittenAt = (record: unknown): number | undefined => {
  const at = (record as SummaryEntry | null)?.model?.[0]?.timestamp;
  return typeof at === "number" ? at : undefined;
};

/** The same entry, in the same place, with its summary replaced by the notice. */
export const withoutSummary = <T>(record: T): T => {
  const entry = record as SummaryEntry;
  return { ...entry, model: [{ ...entry.model![0], content: ERASED_SUMMARY_NOTICE }] } as T;
};