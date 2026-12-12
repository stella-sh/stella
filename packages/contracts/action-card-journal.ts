import {
  ACTION_CARD_OUTCOMES,
  ACTION_CARD_SCOPES,
  actionCardResultOf,
  normalizeActionCard,
  type ActionCardRecord,
} from "./action-cards.js";

/** An answered chat card (pay, send, approve, take over) as the conversation journal keeps it, so it shows on every device. */
export const ACTION_CARD_JOURNAL_TYPE = "action-card";
export const ACTION_CARD_JOURNAL_MAX_BYTES = 32 * 1024;

export type ActionCardJournalCard = Readonly<{ type: typeof ACTION_CARD_JOURNAL_TYPE; record: ActionCardRecord }>;

const short = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;

const recordOf = (input: unknown): ActionCardRecord | null => {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const cardId = short(raw.cardId, 128);
  const id = short(raw.id, 128) ?? cardId;
  const createdAt = typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : null;
  const outcome = ACTION_CARD_OUTCOMES.find((entry) => entry === raw.outcome);
  if (!cardId || !id || createdAt === null || !outcome) return null;
  const card = normalizeActionCard(raw.card, createdAt);
  if (!card) return null;
  const scope = ACTION_CARD_SCOPES.find((entry) => entry === raw.scope);
  const rule = short(raw.rule, 200);
  const answer = short(raw.answer, 2000);
  const answeredAt = typeof raw.answeredAt === "number" && Number.isFinite(raw.answeredAt) ? raw.answeredAt : undefined;
  const result = actionCardResultOf(raw.result, answeredAt ?? createdAt) ?? undefined;
  return {
    id,
    cardId,
    // The page picture stays on the computer that asked: it is large and only matters while the card is open.
    card: card.type === "takeover" && card.image ? (({ image: _image, ...rest }) => rest)(card) : card,
    outcome,
    ...(scope ? { scope } : {}),
    ...(rule ? { rule } : {}),
    ...(answer ? { answer } : {}),
    createdAt,
    ...(answeredAt !== undefined ? { answeredAt } : {}),
    ...(result ? { result } : {}),
  };
};

export const actionCardJournalCard = (record: ActionCardRecord): ActionCardJournalCard | null => {
  const clean = recordOf(record);
  if (!clean) return null;
  const card: ActionCardJournalCard = { type: ACTION_CARD_JOURNAL_TYPE, record: clean };
  return new TextEncoder().encode(JSON.stringify(card)).length <= ACTION_CARD_JOURNAL_MAX_BYTES ? card : null;
};

export const parseActionCardJournalCard = (input: unknown): ActionCardJournalCard | null => {
  if (!input || typeof input !== "object" || (input as { type?: unknown }).type !== ACTION_CARD_JOURNAL_TYPE) return null;
  return actionCardJournalCard((input as { record: ActionCardRecord }).record);
};

/** Each state a card reaches (answered, then paid or sent) is its own journal entry; the latest per card wins. */
export const actionCardJournalTurnId = (record: ActionCardRecord): string =>
  `action-card:${record.cardId}:${record.outcome}:${record.result?.status ?? "open"}`.slice(0, 200);