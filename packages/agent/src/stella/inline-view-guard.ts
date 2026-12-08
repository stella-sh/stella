import type { AssistantMessage } from "@earendil-works/pi-ai";
import { GenerationTask, hook, type ConversationId } from "@earendil-works/pi-durable";
import { hasInlineViews, splitInlineViews } from "@stella/contracts/inline-views";
import { wrapSystemReminder } from "@stella/contracts/system-reminders";
import { replyViewBlockProblems } from "@stella/runtime/kernel/tools/defs/view-kit-def.js";
import { StellaAgentDoc } from "./agent-doc.ts";

// Conversations whose next answer is the fix for a broken block: that answer stands as it is, so a block that still
// doesn't compile never loops.
const fixing = new Set<ConversationId>();

const answerText = (answer: AssistantMessage): string =>
  answer.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

export const inlineViewFixNote = (broken: ReadonlyArray<{ title: string; problems: readonly string[] }>): string =>
  wrapSystemReminder(
    [
      broken.length === 1
        ? `The \`\`\`view block${broken[0]!.title ? ` "${broken[0]!.title}"` : ""} in your reply wouldn't draw, so the user sees the reply without it:`
        : `${broken.length} \`\`\`view blocks in your reply wouldn't draw, so the user sees the reply without them:`,
      ...broken.flatMap(({ title, problems }, i) => [...(broken.length > 1 ? [`Block ${title ? `"${title}"` : i + 1}:`] : []), ...problems.map((p) => `- ${p}`)]),
      "Send the fixed block now as a message of its own, with no text around it (`tools.view_kit` gives a component's props and checks a block). If your reply says enough without it, answer <no-reply/> instead.",
    ].join("\n"),
  );

/**
 * A reply's ```view blocks are drawn by the user's devices, which can only fail quietly. Before the answer stands, each
 * closed block is compiled the way the chat compiles it; one that wouldn't draw (the chat leaves it out) comes back to
 * Stella with its errors, once, so she can send it fixed.
 */
export const inlineViewGuardHook = hook(GenerationTask, {
  onYield: async (answer, api, context) => {
    if (fixing.delete(api.conversationId)) return undefined;
    const text = answerText(answer);
    if (!hasInlineViews(text)) return undefined;
    const role = await api.snapshot(StellaAgentDoc, api.conversationId, context);
    if (role && role.agentType !== "orchestrator") return undefined;
    const broken: { title: string; problems: string[] }[] = [];
    for (const segment of splitInlineViews(text)) {
      if (segment.kind !== "view" || !segment.closed) continue;
      const problems = await replyViewBlockProblems(segment.source).catch(() => [] as string[]);
      if (problems.length > 0) broken.push({ title: segment.title, problems });
    }
    if (broken.length === 0) return undefined;
    fixing.add(api.conversationId);
    return { kind: "continue", continue: [{ type: "text", text: inlineViewFixNote(broken), stella: { hidden: true } } as { type: "text"; text: string }] };
  },
});