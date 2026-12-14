import { applyViewEdits, viewEditsOf, ViewEditError } from "./edits";
import type { ViewShot } from "./shot";
import { VIEW_SHOT_WIDTH } from "./shot";

/** A private first draw, never a version of the View. Keep only a few pending
 * drafts per tool host; a stopped turn, eviction or restart cannot publish one. */
type Args = Record<string, unknown>;
type Draft = { scope: string; slug: string; args: Args; expires: number };
const MAX_PENDING = 16;
const TTL = 15 * 60_000;
const expired = "That private preview expired or belongs to a different view. Nothing was saved. Send the full source again to start a fresh preview.";

export class ViewReviews {
  private readonly pending = new Map<string, Draft>();

  start(scope: string, slug: string, args: Args, shot: Pick<ViewShot, "dark" | "contentHeight">): string {
    const now = Date.now();
    for (const [id, draft] of this.pending) if (draft.expires <= now) this.pending.delete(id);
    if (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);
    const id = crypto.randomUUID().slice(0, 12);
    this.pending.set(id, { scope, slug, args: { ...args, slug }, expires: now + TTL });
    return `Private first screen (${VIEW_SHOT_WIDTH} pt, ${shot.dark ? "dark" : "light"}). Not saved or shown yet. Look once for clipping, spacing, hierarchy and wrong values. In your next call, silently finish with await tools.view(${JSON.stringify({ slug, review: id })}), adding edits for anything off. No other preview.`;
  }

  resolve(scope: string, input: Args): { args: Args; id?: string } | { error: string } {
    if (input.review === undefined) return { args: input };
    const id = typeof input.review === "string" ? input.review : "";
    const draft = this.pending.get(id);
    if (!draft || draft.scope !== scope || draft.slug !== input.slug || draft.expires <= Date.now()) return { error: expired };
    if (input.remove || input.read) return { error: "Finish a private preview with review and optional edits, not read or remove." };
    const { review: _id, edits, patch, ...changes } = input;
    const args = { ...draft.args, ...changes };
    if (edits !== undefined || patch !== undefined) {
      if (input.source !== undefined) return { error: "Give edits or the revised source, not both." };
      try {
        args.source = applyViewEdits(String(draft.args.source), viewEditsOf(edits ?? patch)).source;
      } catch (error) {
        if (!(error instanceof ViewEditError)) throw error;
        return { error: `${error.message} Nothing was saved. Retry with the same review id and corrected edits.` };
      }
    }
    if (typeof args.source !== "string" || !args.source.trim()) return { error: "The revised source can't be empty." };
    return { args, id };
  }

  // Take the draft only after validation, so an invalid fix can be retried.
  finish(id: string): boolean {
    return this.pending.delete(id);
  }
}

export const reviewConflict = "This view was saved while you were checking it. Nothing was replaced. Read the current source by slug before editing it.";