import type { UserAskOption, UserAskQuestion } from "./user-ask.js";

/**
 * Action cards: an ask_user card drawn for a moment where the user's own yes is the gate (paying, sending as them,
 * an action they may want to allow for longer, a step only their hands can do). The ask stays a "question" ask with
 * one question whose options are the card's buttons, so an app or server that doesn't know cards still shows a plain
 * question card that answers the same way.
 */
export const ACTION_CARD_TYPES = ["payment", "send", "action", "takeover"] as const;
export type ActionCardType = (typeof ACTION_CARD_TYPES)[number];

export const ACTION_CARD_QUESTION_ID = "decision";
export const ACTION_CARD_MAX_ITEMS = 8;
export const ACTION_CARD_MAX_LINES = 6;
export const ACTION_CARD_MAX_RECIPIENTS = 12;
export const ACTION_CARD_MAX_BODY = 6_000;
export const ACTION_CARD_MAX_IMAGE_CHARS = 24_000;
/** How long a price on a payment card holds when the task gave no time. */
export const ACTION_CARD_PRICE_HOLD_MS = 15 * 60_000;

export type PaymentCardItem = Readonly<{ name: string; detail?: string; amount?: number; quantity?: number }>;
export type PaymentCardLine = Readonly<{ label: string; amount: number }>;

export type PaymentCard = Readonly<{
  type: "payment";
  merchant: string;
  site?: string;
  items: readonly PaymentCardItem[];
  lines: readonly PaymentCardLine[];
  total: number;
  currency: string;
  payWith?: string;
  shipTo?: string;
  /** When the price stops holding (ms since epoch); past it the card can only ask for a fresh price. */
  validUntil: number;
}>;

export const SEND_CARD_CHANNELS = ["email", "post", "message"] as const;
export type SendCardChannel = (typeof SEND_CARD_CHANNELS)[number];

export type SendCard = Readonly<{
  type: "send";
  channel: SendCardChannel;
  app: string;
  account?: string;
  to: readonly string[];
  cc: readonly string[];
  subject?: string;
  body: string;
  attachments: readonly string[];
}>;

export type ActionApprovalCard = Readonly<{
  type: "action";
  title: string;
  app?: string;
  account?: string;
  summary?: string;
  details?: string;
  warning?: string;
  /** What "Always allow" covers, in the user's words ("Create issues in stella-sh/stella"). */
  rule?: string;
}>;

export type TakeoverCard = Readonly<{
  type: "takeover";
  site: string;
  url?: string;
  instruction: string;
  /** A small JPEG of the page as a data: URL. */
  image?: string;
  /** Where the page is on the computer that asked: Take over opens Stella's browser there; in the user's own browser they act in it. */
  browser?: "in-app" | "external";
}>;

export type ActionCard = PaymentCard | SendCard | ActionApprovalCard | TakeoverCard;

/** Choice ids a card's buttons answer with. */
export const ACTION_CARD_CHOICES = {
  pay: "pay",
  cancel: "cancel",
  recheck: "recheck",
  send: "send",
  notNow: "not_now",
  once: "once",
  task: "task",
  always: "always",
  deny: "deny",
  done: "done",
  skip: "skip",
} as const;

export const ACTION_CARD_SCOPES = ["once", "task", "always"] as const;
export type ActionCardScope = (typeof ACTION_CARD_SCOPES)[number];

const text = (value: unknown, max: number): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";

const block = (value: unknown, max: number): string =>
  typeof value === "string" ? value.replace(/\r\n?/g, "\n").replace(/\n{4,}/g, "\n\n\n").trim().slice(0, max) : "";

const money = (value: unknown): number | undefined => {
  const numeric = typeof value === "string" ? Number(value.replace(/[^0-9.-]/g, "")) : value;
  return typeof numeric === "number" && Number.isFinite(numeric) && Math.abs(numeric) < 1e9
    ? Math.round(numeric * 100) / 100
    : undefined;
};

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : typeof value === "string" && value.trim() ? [value] : []);

const people = (value: unknown): string[] =>
  list(value)
    .flatMap((entry) => (typeof entry === "string" ? entry.split(/[,;]\s*/) : []))
    .map((entry) => text(entry, 200))
    .filter(Boolean)
    .slice(0, ACTION_CARD_MAX_RECIPIENTS);

const currencyOf = (value: unknown): string => {
  const code = text(value, 8).toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : "USD";
};

const siteOf = (value: unknown): string => {
  const raw = text(value, 300);
  if (!raw) return "";
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).host.replace(/^www\./, "");
  } catch {
    return raw.slice(0, 120);
  }
};

const httpsUrl = (value: unknown): string | undefined => {
  const raw = text(value, 2_000);
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
};

const imageOf = (value: unknown): string | undefined =>
  typeof value === "string" && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(value) && value.length <= ACTION_CARD_MAX_IMAGE_CHARS
    ? value
    : undefined;

const timeOf = (value: unknown, now: number): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value < 1e11 ? value * 1000 : value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  void now;
  return undefined;
};

const pick = (raw: Record<string, unknown>, ...keys: string[]): unknown => {
  for (const key of keys) if (raw[key] !== undefined) return raw[key];
  return undefined;
};

const normalizePayment = (raw: Record<string, unknown>, now: number): PaymentCard | null => {
  const items = list(raw.items)
    .flatMap((entry): PaymentCardItem[] => {
      const row = typeof entry === "string" ? { name: entry } : (entry as Record<string, unknown> | null);
      if (!row || typeof row !== "object") return [];
      const name = text(row.name ?? row.title, 200);
      if (!name) return [];
      const amount = money(pick(row, "amount", "price"));
      const quantity = typeof row.quantity === "number" && row.quantity > 1 ? Math.min(999, Math.round(row.quantity)) : undefined;
      const detail = text(pick(row, "detail", "options", "variant"), 200);
      return [{ name, ...(detail ? { detail } : {}), ...(amount === undefined ? {} : { amount }), ...(quantity ? { quantity } : {}) }];
    })
    .slice(0, ACTION_CARD_MAX_ITEMS);
  const lines = list(raw.lines)
    .flatMap((entry): PaymentCardLine[] => {
      const row = entry as Record<string, unknown> | null;
      if (!row || typeof row !== "object") return [];
      const label = text(row.label, 80);
      const amount = money(row.amount);
      return label && amount !== undefined ? [{ label, amount }] : [];
    })
    .slice(0, ACTION_CARD_MAX_LINES);
  const total = money(pick(raw, "total", "amount"));
  const merchant = text(pick(raw, "merchant", "store", "payee"), 120) || siteOf(raw.site);
  if (total === undefined || total <= 0 || !merchant) return null;
  const site = siteOf(pick(raw, "site", "url"));
  const payWith = text(pick(raw, "pay_with", "payWith", "card"), 120);
  const shipTo = text(pick(raw, "ship_to", "shipTo", "address"), 300);
  const until = timeOf(pick(raw, "valid_until", "validUntil", "expires_at"), now);
  return {
    type: "payment",
    merchant,
    ...(site && site !== merchant ? { site } : {}),
    items,
    lines,
    total,
    currency: currencyOf(raw.currency),
    ...(payWith ? { payWith } : {}),
    ...(shipTo ? { shipTo } : {}),
    validUntil: until && until > now ? until : now + ACTION_CARD_PRICE_HOLD_MS,
  };
};

const normalizeSend = (raw: Record<string, unknown>): SendCard | null => {
  const body = block(pick(raw, "body", "text", "message"), ACTION_CARD_MAX_BODY);
  if (!body) return null;
  const channel = SEND_CARD_CHANNELS.find((entry) => entry === raw.channel) ?? (raw.subject ? "email" : "message");
  const app = text(pick(raw, "app", "service"), 60) || (channel === "email" ? "Email" : channel === "post" ? "Post" : "Message");
  const account = text(pick(raw, "account", "from"), 200);
  const subject = text(raw.subject, 300);
  return {
    type: "send",
    channel,
    app,
    ...(account ? { account } : {}),
    to: people(raw.to),
    cc: people(raw.cc),
    ...(subject ? { subject } : {}),
    body,
    attachments: list(raw.attachments)
      .map((entry) => text(typeof entry === "string" ? entry.split(/[\\/]/).pop() : (entry as { name?: unknown } | null)?.name, 160))
      .filter(Boolean)
      .slice(0, ACTION_CARD_MAX_ITEMS),
  };
};

const normalizeAction = (raw: Record<string, unknown>): ActionApprovalCard | null => {
  const title = text(pick(raw, "title", "action"), 200);
  if (!title) return null;
  const app = text(pick(raw, "app", "service"), 60);
  const account = text(raw.account, 200);
  const summary = text(raw.summary, 400);
  const details = block(raw.details, 2_000);
  const warning = text(raw.warning, 200);
  const rule = text(raw.rule, 160);
  return {
    type: "action",
    title,
    ...(app ? { app } : {}),
    ...(account ? { account } : {}),
    ...(summary ? { summary } : {}),
    ...(details ? { details } : {}),
    ...(warning ? { warning } : {}),
    ...(rule ? { rule } : {}),
  };
};

const normalizeTakeover = (raw: Record<string, unknown>): TakeoverCard | null => {
  const instruction = text(pick(raw, "instruction", "title", "what"), 300);
  const url = httpsUrl(raw.url);
  const site = siteOf(raw.site) || (url ? siteOf(url) : "");
  if (!instruction || !site) return null;
  const image = imageOf(raw.image);
  const browser = raw.browser === "in-app" || raw.browser === "external" ? raw.browser : undefined;
  return {
    type: "takeover",
    site,
    ...(url ? { url } : {}),
    instruction,
    ...(image ? { image } : {}),
    ...(browser ? { browser } : {}),
  };
};

/** A card from tool arguments or a stored ask, or null when it isn't a usable card. Never throws. */
export const normalizeActionCard = (input: unknown, now = Date.now()): ActionCard | null => {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  switch (raw.type) {
    case "payment":
      return normalizePayment(raw, now);
    case "send":
      return normalizeSend(raw);
    case "action":
      return normalizeAction(raw);
    case "takeover":
      return normalizeTakeover(raw);
    default:
      return null;
  }
};

export const formatMoney = (amount: number, currency: string): string => {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
};

const recipientsLabel = (to: readonly string[]): string =>
  to.length === 0 ? "" : to.length === 1 ? to[0]! : `${to[0]} +${to.length - 1}`;

/** The scope "Always allow" saves for this card, in words, or null when the card can't be allowed for longer. */
/**
 * Broader scopes a card may offer beyond "just this once", which is always the default. Payments, takeovers and
 * anything that can't be undone ask every time; Always needs something a rule can name.
 */
export const actionCardScopes = (card: ActionCard): readonly ("task" | "always")[] => {
  // An email always asks: the user approves each exact message (the Email page's send rule holds for chat sends too).
  if (card.type === "send") return card.channel === "email" ? [] : actionCardAlwaysLabel(card) ? ["task", "always"] : ["task"];
  if (card.type === "action") return card.warning ? [] : card.rule ? ["task", "always"] : ["task"];
  return [];
};

export const actionCardAlwaysLabel = (card: ActionCard): string | null => {
  if (card.type === "send") {
    if (card.channel === "email") return null;
    const who = recipientsLabel(card.to);
    if (who) return `Always send to ${who}`;
    // A post has no recipient: the rule is posting from that account.
    return card.channel === "post" ? `Always post ${card.account ? `as ${card.account} ` : ""}on ${card.app}` : null;
  }
  if (card.type === "action" && card.rule && !card.warning) return `Always: ${card.rule}`;
  return null;
};

/** The card's title as one line (notifications, records, older apps). */
export const actionCardTitle = (card: ActionCard): string => {
  switch (card.type) {
    case "payment":
      return `Pay ${formatMoney(card.total, card.currency)} to ${card.merchant}?`;
    case "send": {
      const who = recipientsLabel(card.to);
      const what = card.channel === "email" ? "this email" : card.channel === "post" ? "this post" : "this message";
      return `Send ${what}${who ? ` to ${who}` : ""}${card.account ? ` from ${card.account}` : card.app ? ` from ${card.app}` : ""}?`;
    }
    case "action":
      return `${card.title}?`.replace(/\?\?$/, "?");
    case "takeover":
      return card.instruction;
  }
};

const sendDetail = (card: SendCard): string =>
  [card.subject ? `Subject: ${card.subject}` : "", card.body].filter(Boolean).join("\n\n").slice(0, 3_900);

const paymentDetail = (card: PaymentCard): string =>
  [
    ...card.items.map((item) => `${item.quantity ? `${item.quantity} × ` : ""}${item.name}${item.amount === undefined ? "" : ` · ${formatMoney(item.amount, card.currency)}`}`),
    ...card.lines.map((line) => `${line.label}: ${formatMoney(line.amount, card.currency)}`),
    card.payWith ? `Pay with ${card.payWith}` : "",
    card.shipTo ? `Ship to ${card.shipTo}` : "",
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 3_900);

const option = (id: string, label: string, hint?: string): UserAskOption => ({ id, label, ...(hint ? { hint } : {}) });

/** The one question an action card is asked as: its buttons as options, in the order an older card lists them. */
export const actionCardQuestion = (card: ActionCard): UserAskQuestion => {
  const C = ACTION_CARD_CHOICES;
  const base = { id: ACTION_CARD_QUESTION_ID, question: actionCardTitle(card) };
  switch (card.type) {
    case "payment":
      return { ...base, detail: paymentDetail(card), options: [option(C.pay, `Pay ${formatMoney(card.total, card.currency)}`), option(C.cancel, "Don't buy"), option(C.recheck, "Check the price again")] };
    case "send": {
      const always = actionCardAlwaysLabel(card);
      return {
        ...base,
        detail: sendDetail(card),
        options: [option(C.send, card.channel === "post" ? "Post" : "Send"), option(C.notNow, "Not now"), ...(actionCardScopes(card).includes("task") ? [option(C.task, "Send, and allow sends for this task")] : []), ...(always ? [option(C.always, always)] : [])],
      };
    }
    case "action": {
      const always = actionCardAlwaysLabel(card);
      return {
        ...base,
        ...(card.summary || card.details ? { detail: [card.summary, card.details].filter(Boolean).join("\n\n").slice(0, 3_900) } : {}),
        options: [option(C.once, "Allow"), option(C.deny, "Deny"), ...(actionCardScopes(card).includes("task") ? [option(C.task, "Allow for this task")] : []), ...(always ? [option(C.always, always)] : [])],
      };
    }
    case "takeover":
      return { ...base, detail: card.url ?? card.site, options: [option(C.done, "I'm done"), option(C.skip, "Skip")] };
  }
};

/** Rule identity for "always" and "this task": the same app, account and target ask the same way. */
export const actionCardRuleKey = (card: ActionCard): string | null => {
  const norm = (value: string | undefined) => (value ?? "").trim().toLowerCase();
  if (card.type === "send") {
    if (card.to.length === 0 && card.channel !== "post") return null;
    return ["send", card.channel, norm(card.app), norm(card.account), [...card.to].map(norm).sort().join(",")].join("|");
  }
  if (card.type === "action") return ["action", norm(card.app), norm(card.account), norm(card.rule || card.title)].join("|");
  return null;
};

/** Scope-free key for "this task": a task allowed to send (or to take this action) keeps going without new cards. */
export const actionCardTaskKey = (card: ActionCard): string | null => {
  if (card.type === "send") return ["send", card.channel, card.app.toLowerCase(), (card.account ?? "").toLowerCase()].join("|");
  if (card.type === "action") return ["action", (card.app ?? "").toLowerCase(), (card.rule || card.title).toLowerCase()].join("|");
  return null;
};

export type ApprovalRule = Readonly<{
  id: string;
  key: string;
  label: string;
  cardType: "send" | "action";
  app?: string;
  account?: string;
  createdAt: number;
  lastUsedAt?: number;
  uses?: number;
}>;

export const approvalRuleOf = (card: ActionCard, id: string, now: number): ApprovalRule | null => {
  if (card.type !== "send" && card.type !== "action") return null;
  const key = actionCardRuleKey(card);
  const label = actionCardAlwaysLabel(card);
  if (!key || !label) return null;
  return {
    id,
    key,
    label: label.replace(/^Always:?\s*/, "").replace(/^allow\s+/i, "").replace(/^send to/i, "Send to").replace(/^post /i, "Post "),
    cardType: card.type,
    ...(card.app ? { app: card.app } : {}),
    ...(card.account ? { account: card.account } : {}),
    createdAt: now,
  };
};

/** What the chat keeps once a card is answered: the card, how it was answered, and what happened after. */
export const ACTION_CARD_OUTCOMES = ["approved", "declined", "expired", "canceled", "done", "skipped", "allowed_by_rule"] as const;
export type ActionCardOutcome = (typeof ACTION_CARD_OUTCOMES)[number];

export const ACTION_CARD_RESULT_STATUSES = ["paid", "sent", "done", "failed"] as const;
export type ActionCardResultStatus = (typeof ACTION_CARD_RESULT_STATUSES)[number];

export type ActionCardResult = Readonly<{
  status: ActionCardResultStatus;
  note?: string;
  confirmation?: string;
  at: number;
}>;

export type ActionCardRecord = Readonly<{
  id: string;
  cardId: string;
  card: ActionCard;
  outcome: ActionCardOutcome;
  scope?: ActionCardScope;
  rule?: string;
  answer?: string;
  createdAt: number;
  answeredAt?: number;
  result?: ActionCardResult;
}>;

export const actionCardResultOf = (input: unknown, now = Date.now()): ActionCardResult | null => {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const status = ACTION_CARD_RESULT_STATUSES.find((entry) => entry === raw.status);
  if (!status) return null;
  const note = text(raw.note, 300);
  const confirmation = text(raw.confirmation, 120);
  return { status, ...(note ? { note } : {}), ...(confirmation ? { confirmation } : {}), at: typeof raw.at === "number" ? raw.at : now };
};

/** The card's outcome from the decision the user picked. */
export const actionCardOutcomeOf = (card: ActionCard, choiceId: string | undefined, typed: boolean): { outcome: ActionCardOutcome; scope?: ActionCardScope } => {
  const C = ACTION_CARD_CHOICES;
  if (typed) return { outcome: "declined" };
  switch (choiceId) {
    case C.pay:
    case C.send:
    case C.once:
      return { outcome: "approved", scope: "once" };
    case C.task:
      return { outcome: "approved", scope: "task" };
    case C.always:
      return { outcome: "approved", scope: "always" };
    case C.done:
      return { outcome: "done" };
    case C.skip:
      return { outcome: "skipped" };
    case C.recheck:
      return { outcome: "expired" };
    default:
      return { outcome: card.type === "takeover" ? "skipped" : "declined" };
  }
};

export const isActionCardRecord = (value: unknown): value is ActionCardRecord =>
  !!value && typeof value === "object" && typeof (value as ActionCardRecord).cardId === "string" && normalizeActionCard((value as ActionCardRecord).card) !== null;