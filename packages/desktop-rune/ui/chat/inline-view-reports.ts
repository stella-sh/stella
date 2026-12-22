import { drawnPartsFixNote, inlineViewFixNote, replyGuardSeesProblem } from "@stella/contracts/inline-views";
import { isRemoteConversation } from "@stella/contracts/remote-conversations";
import { STELLA_SEND_MESSAGE_EVENT, type StellaSendMessageDetail } from "@/shared/lib/stella-send-message";
import { isMobileRuneHost, stellaHostKind } from "@/platform/capabilities";

/** Only a reply this new reports a block that failed when it drew; older replies are history. */
export const INLINE_VIEW_REPORT_WINDOW_MS = 10 * 60_000;
const MAX_REPORTS = 2;

/**
 * Where a hidden send stays hidden: the desktop app's own chats, which reach Stella through this computer's runtime
 * wherever she runs. The web and phone clients and another computer's chat send only what the user typed.
 */
export const reportsInlineViewFailures = (conversationId: string | null): boolean =>
  stellaHostKind() === "desktop" && !isMobileRuneHost() && !(conversationId && isRemoteConversation(conversationId));

const reported = new Set<string>();
let recent: number[] = [];

/**
 * A block in Stella's latest reply that compiled but failed when it drew (an undefined name, a bad value): the chat left
 * it out, so its error goes back to Stella as a hidden message for her to send it fixed. The reply guard already sent
 * back what it can see before the answer stood, so this reports only the rest, once per block, and at most twice in ten
 * minutes so a fix that fails too never loops. It speaks for this computer only: with `readElsewhere` (the person asked
 * from another device) the note says so, and that the same block may be showing there.
 */
export function reportInlineViewFailure(messageKey: string, block: { index: number; title: string; source: string; jsx?: string; problem: { phase: string; message: string } }, readElsewhere = false): void {
  if (replyGuardSeesProblem(block.problem, block.source)) return;
  const key = `${messageKey}:${block.index}`;
  if (reported.has(key)) return;
  const now = Date.now();
  recent = recent.filter((at) => now - at < INLINE_VIEW_REPORT_WINDOW_MS);
  if (recent.length >= MAX_REPORTS) return;
  reported.add(key);
  recent.push(now);
  const failed = `it failed when it drew (${block.problem.phase}): ${block.problem.message}`;
  const detail: StellaSendMessageDetail = {
    text: block.jsx ? drawnPartsFixNote({ broken: [{ jsx: block.jsx, problems: [failed] }], leaked: [], readElsewhere }) : inlineViewFixNote([{ title: block.title, problems: [failed] }], readElsewhere),
    uiVisibility: "hidden",
    triggerKind: "inline-view-error",
  };
  window.dispatchEvent(new CustomEvent<StellaSendMessageDetail>(STELLA_SEND_MESSAGE_EVENT, { detail }));
}
