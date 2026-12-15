import { applyViewEdits, viewEditsOf, ViewEditError } from "./edits";
import { isRuneViewSource } from "./rune-source";
import type { ViewShot } from "./shot";
import { VIEW_SHOT_WIDTH } from "./shot";

/** A private first draw, never a version of the View. Keep only a few pending
 * drafts per tool host; a stopped turn, eviction or restart cannot publish one. */
type Args = Record<string, unknown>;
type Preview = { shot: Pick<ViewShot, "dark" | "problem"> } | { missing: string } | null;
type Draft = { scope: string; slug: string; args: Args; expires: number; attempts: number; fault: string };
const MAX_FIXES = 2;
const MAX_PENDING = 16;
const TTL = 15 * 60_000;
const expired = "That private preview expired or belongs to a different view. Nothing was saved. Send the full source again to start a fresh preview.";

export class ViewReviews {
  private readonly pending = new Map<string, Draft>();

  // Only one visual pass. Re-measure a changed draft, but never let a bare
  // confirmation clear a fault. Each retry replaces the private edit base.
  check(scope: string, slug: string, args: Args, id: string | undefined, picture: Preview) {
    const prior = id ? this.pending.get(id) : undefined;
    if (id && !prior) return { error: reviewConflict };
    const shot = picture && "shot" in picture ? picture.shot : null;
    const missing = picture && "missing" in picture ? picture.missing : "";
    // A renderer that saw no frame is different from a disconnected renderer.
    const timeout = /drew nothing within/u.test(missing);
    const problem = shot?.problem;
    const fault = problem
      ? `${problem.phase}${problem.line ? ` at line ${problem.line}` : ""}: ${problem.message.slice(0, 1024)}`
      : timeout ? missing : shot ? "" : prior?.fault ?? "";
    if (!shot && !prior && !fault) return { warning: "" };
    const attempts = prior ? prior.attempts + 1 : 0;
    if (prior && (!fault || attempts >= MAX_FIXES)) {
      const unavailable = missing && !timeout ? ` Recheck unavailable: ${missing}.` : "";
      const warning = fault ? `Saved "${slug}" after ${MAX_FIXES} attempts with an unresolved first-screen issue: ${fault}${unavailable} Tell the user what may not work; don't claim it passed.` : "";
      return { warning };
    }
    const now = Date.now();
    if (id) this.pending.delete(id);
    for (const [key, draft] of this.pending) if (draft.expires <= now) this.pending.delete(key);
    if (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);
    const review = crypto.randomUUID().slice(0, 12);
    this.pending.set(review, { scope, slug, args: { ...args, slug }, expires: now + TTL, fault, attempts });
    const call = `await tools.view(${JSON.stringify({ slug, review })})`;
    if (prior) return { error: `Fix failed; still private, not saved. ${fault} Last attempt: call ${call} with edits against the revised draft. Then it saves even if faulty.` };
    return { note: `Private first screen (${VIEW_SHOT_WIDTH} pt, ${!shot ? "no frame" : shot.dark ? "dark" : "light"}). Not saved or shown yet. ${fault ? `Fix this: ${fault}` : "Check for clipping, missing content and wrong values."} Next, silently call ${call}${fault ? " with the fix as edits." : ", adding edits if needed."}` };
  }

  resolve(scope: string, input: Args): { args: Args; id?: string; recheck?: boolean } | { error: string } {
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
    if (!isRuneViewSource(args.source)) return { error: "Keep this draft in Rune. Retry with the same review id." };
    return { args, id, recheck: args.source !== draft.args.source || args.data !== draft.args.data || args.kind !== draft.args.kind || args.title !== draft.args.title };
  }

  // Take the draft only after validation, so an invalid fix can be retried.
  finish(id: string): boolean {
    return this.pending.delete(id);
  }
}

export const reviewConflict = "This view was saved while you were checking it. Nothing was replaced. Read the current source by slug before editing it.";