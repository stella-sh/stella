import { CONTEXT_HANDOFF_PREFIX, isContextHandoffText } from "./context-handoff.ts";

/**
 * What takes the place of a context summary that covered erased messages. It opens the way a handoff does, so every
 * reader still sees the boundary, and an engine that keeps its own session starts a new one.
 */
export const ERASED_SUMMARY_NOTICE = `${CONTEXT_HANDOFF_PREFIX}\n\n<handoff_notes>\nThe notes about the earlier part of this conversation were removed because the user erased something they covered. The messages that remain are still in this conversation's history.\n</handoff_notes>`;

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
  if (!text || text === ERASED_SUMMARY_NOTICE) return false;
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