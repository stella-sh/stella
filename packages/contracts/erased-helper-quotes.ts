import { isWrittenByAgent, withoutErasedQuotes, writtenTime, type ErasedMarks } from "./erased-quotes.ts";
import { ERASED_SUMMARY_NOTICE, isErasedSummaryNotice } from "./erased-summary.ts";

/** One thing a helper kept, in the order it happened: a message, or a summary of those before it. */
export type HelperRecord = { payload: unknown; at: number; summary?: boolean };

const contentOf = (payload: unknown): string => JSON.stringify((payload as { content?: unknown } | null)?.content ?? null);

/**
 * Goes through what a helper kept, from its first message on, and gives each one without its quotes of something erased.
 * What agents sent it is changed as well: its task, and messages framed as an agent's. Any other message can be the
 * person's, from when it worked on their computer, so one that quotes stays and is counted. After the first quote a
 * summary may say the same in other words, and thinking that can't be read may too, so those go. Once the person says it
 * again themselves, what is written from then on is no quote.
 */
export class HelperQuotes {
  /** Messages that quote and stay, because nothing says who wrote them. */
  unsigned = 0;
  /** When the first quote this pass found was written. */
  found?: number;
  private started: boolean;

  constructor(
    private readonly marks: ErasedMarks,
    /** When the first erased message was written: nothing before it can repeat one. */
    private readonly from: number,
    /** When its first quote was written, known from a pass before this one. */
    public since?: number,
    /** What it was started with, known from a pass before this one; otherwise the first message it was sent. */
    public task?: string,
    /** When a pass last finished: what came after that was written without those quotes in view. */
    private readonly cleanedAt = Infinity,
  ) {
    this.started = task !== undefined;
  }

  /** The same record as it goes on, or undefined to leave it. A summary's is its new text. */
  next({ payload, at, summary }: HelperRecord): unknown {
    this.marks.runs.at(writtenTime(payload, at));
    if (summary) {
      this.started = true;
      const text = typeof payload === "string" ? payload : contentOf(payload);
      if (at < this.from || isErasedSummaryNotice(typeof payload === "string" ? payload : "")) return undefined;
      const quotes = this.marks.runs.quotes(text);
      if (quotes) this.note(at);
      return quotes || this.quotedBefore(at) ? ERASED_SUMMARY_NOTICE : undefined;
    }
    const user = (payload as { role?: unknown } | null)?.role === "user";
    if (!this.started && user) this.task = contentOf(payload);
    this.started = true;
    if (at < this.from) {
      this.marks.runs.excuse(JSON.stringify(payload), at);
      return undefined;
    }
    const isTask = user && contentOf(payload) === this.task;
    if (user && !isTask && !isWrittenByAgent(payload)) {
      if (this.marks.runs.quotes(JSON.stringify(payload))) this.unsigned += 1;
      return undefined;
    }
    const without = withoutErasedQuotes(payload, this.marks, this.quotedBefore(at), isTask || undefined);
    if (without && without.taken.length > 0) this.note(at);
    // One between two erased messages is no quote of the later one.
    if (!without) this.marks.runs.excuse(JSON.stringify(payload), at);
    return without?.message;
  }

  private quotedBefore(at: number): boolean {
    return (this.since !== undefined && at >= this.since && at < this.cleanedAt) || (this.found !== undefined && at >= this.found);
  }

  private note(at: number): void {
    this.found = Math.min(at, this.found ?? Infinity);
    this.since = Math.min(at, this.since ?? Infinity);
  }
}
