import type { AssistantMessage } from "@earendil-works/pi-ai";
import { GenerationTask, hook, type ConversationId } from "@earendil-works/pi-durable";
import { hasInlineViews, hasResultCards, inlineViewFixNote, resultsFixNote, splitInlineViews } from "@stella/contracts/inline-views";
import { wrapSystemReminder } from "@stella/contracts/system-reminders";
import { replyViewBlockProblems } from "@stella/runtime/kernel/tools/defs/view-kit-def.js";
import { StellaAgentDoc } from "./agent-doc.ts";

// Conversations whose next answer is the fix for a broken block: that answer stands as it is, so a block that still
// doesn't compile never loops.
const fixing = new Set<ConversationId>();

const answerText = (answer: AssistantMessage): string =>
  answer.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

// A reply that ends on a colon promised something (often the block it just checked) and then left it out.
const DANGLING = /[:：]\s*$/u;
const DANGLING_NOTE = wrapSystemReminder(
  "Your reply ends on a colon with nothing after it. Send what was meant to follow now as a message of its own (inside ```view fences if it was something drawn), with no word about it, or answer <no-reply/> if nothing should.",
);

/**
 * A reply's ```view blocks are drawn by the user's devices, which can only fail quietly. Before the answer stands, each
 * closed block is compiled the way the chat compiles it; one that wouldn't draw (the chat leaves it out) comes back to
 * Stella with its errors, once, so she can send it fixed. A reply that ends on a colon with nothing after it (a model
 * that checked a block and then left it out) gets the same one nudge, and so does a ```results block the chat can't read.
 */
export const inlineViewGuardHook = hook(GenerationTask, {
  onYield: async (answer, api, context) => {
    if (fixing.delete(api.conversationId)) return undefined;
    const text = answerText(answer);
    const views = hasInlineViews(text);
    const results = hasResultCards(text);
    const dangling = !views && !results && DANGLING.test(text);
    if (!dangling && !views && !results) return undefined;
    const role = await api.snapshot(StellaAgentDoc, api.conversationId, context);
    if (role && role.agentType !== "orchestrator") return undefined;
    if (dangling) {
      fixing.add(api.conversationId);
      return { kind: "continue", continue: [{ type: "text", text: DANGLING_NOTE, stella: { hidden: true } } as { type: "text"; text: string }] };
    }
    const segments = splitInlineViews(text);
    const unread = segments.flatMap((segment) => (segment.kind === "results" && segment.closed && segment.problem ? [segment.problem] : []));
    if (unread.length > 0) {
      fixing.add(api.conversationId);
      return { kind: "continue", continue: [{ type: "text", text: resultsFixNote(unread), stella: { hidden: true } } as { type: "text"; text: string }] };
    }
    const broken: { title: string; problems: string[] }[] = [];
    for (const segment of segments) {
      if (segment.kind !== "view" || !segment.closed) continue;
      const problems = await replyViewBlockProblems(segment.source).catch(() => [] as string[]);
      if (problems.length > 0) broken.push({ title: segment.title, problems });
    }
    if (broken.length === 0) return undefined;
    fixing.add(api.conversationId);
    return { kind: "continue", continue: [{ type: "text", text: inlineViewFixNote(broken), stella: { hidden: true } } as { type: "text"; text: string }] };
  },
});