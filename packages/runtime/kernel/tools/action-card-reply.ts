import type { UserAskResolution } from "@stella/contracts/user-ask";
import {
  ACTION_CARD_QUESTION_ID,
  actionCardOutcomeOf,
  formatMoney,
  type ActionCard,
  type ActionCardOutcome,
  type ActionCardRecord,
  type ActionCardScope,
} from "@stella/contracts/action-cards";

// Shared by every host that asks with a card (the desktop and cloud runtimes, and the cloud orchestrator).
const DECISION_NOTES: Record<ActionCardOutcome, (card: ActionCard) => string> = {
  approved: (card) =>
    card.type === "payment"
      ? `The user approved paying ${formatMoney(card.total, card.currency)} to ${card.merchant}. Pay exactly this; if the total changes at checkout, stop and show a new card.`
      : card.type === "send"
        ? "The user approved sending exactly this. Send it now, unchanged."
        : "The user allowed this. Go ahead.",
  declined: (card) => (card.type === "payment" ? "The user chose not to buy. Nothing may be charged." : card.type === "send" ? "The user chose not to send it now. Don't send it." : "The user denied this. Don't do it."),
  expired: (card) =>
    card.type === "payment"
      ? "The price hold ran out before the user paid; they asked for a fresh price. Check the price again and show a new card."
      : "Nobody answered in time, so it was closed. Don't do it.",
  canceled: () => "The card was closed before the user answered.",
  done: () => "The user says they finished the step on the page. Check the page and continue.",
  skipped: () => "The user skipped this step. Continue without it, or tell them what can't be done.",
  allowed_by_rule: () => "Allowed by a rule the user saved.",
};

/** The ask_user reply for an answered card: the decision, what to do next, and the record the chat keeps. */
export const actionCardReply = (
  card: ActionCard,
  resolution: UserAskResolution,
  options: { toolCallId?: string; grant?: (card: ActionCard, scope: "task" | "always") => string | null },
): { result: Record<string, unknown>; details: { cardRecord: ActionCardRecord } } => {
  const cardId = options.toolCallId || resolution.askId;
  const now = Date.now();
  let outcome: ActionCardOutcome;
  let scope: ActionCardScope | undefined;
  let answer: string | undefined;
  if (resolution.outcome === "answered" || resolution.outcome === "defaulted") {
    const response = resolution.responses?.find((entry) => entry.questionId === ACTION_CARD_QUESTION_ID) ?? resolution.responses?.[0];
    const typed = response?.kind === "text";
    if (typed) answer = response.text;
    ({ outcome, scope } = actionCardOutcomeOf(card, response?.kind === "option" ? response.choiceId : undefined, typed));
  } else {
    outcome = resolution.outcome === "expired" ? "expired" : resolution.outcome === "declined" ? "declined" : "canceled";
    if (resolution.outcome === "declined" && resolution.reason) answer = resolution.reason;
  }
  // A Pay tap after the price hold (an older app that doesn't grey it out) is a recheck, never a yes to a stale price.
  if (outcome === "approved" && card.type === "payment" && card.validUntil < now) outcome = "expired";
  let rule: string | undefined;
  if (outcome === "approved" && (scope === "task" || scope === "always")) {
    try {
      rule = options.grant?.(card, scope) ?? undefined;
    } catch {}
  }
  const record: ActionCardRecord = {
    id: cardId,
    cardId,
    card: card.type === "takeover" ? { ...card, image: undefined } : card,
    outcome,
    ...(scope ? { scope } : {}),
    ...(rule ? { rule } : {}),
    ...(answer ? { answer } : {}),
    createdAt: now,
    answeredAt: now,
  };
  const follow =
    outcome === "approved" && card.type !== "takeover"
      ? ` Afterwards call ask_user with card_result {card_id: "${cardId}", status: ${card.type === "payment" ? "paid" : card.type === "send" ? "sent" : "done"} or failed, confirmation?} so the card becomes the record.`
      : "";
  return {
    result: {
      outcome: "answered",
      decision: outcome,
      card_id: cardId,
      ...(scope && scope !== "once" ? { scope } : {}),
      ...(rule ? { savedRule: rule } : {}),
      ...(answer ? { userSaid: answer } : {}),
      cardRecord: record,
      note: `${(resolution.outcome === "canceled" && resolution.note) || DECISION_NOTES[outcome](card)}${answer ? ` They said: "${answer}"` : ""}${rule ? ` They allowed this ${scope === "task" ? "for the rest of this task" : "from now on"} ("${rule}"): matching cards come back allowed without asking.` : ""}${follow}`,
    },
    details: { cardRecord: record },
  };
};
