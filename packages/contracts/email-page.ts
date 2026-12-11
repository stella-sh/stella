export const EMAIL_PAGE_CANVAS = "email";
export const EMAIL_PAGE_CHECK_ACTION = "check";

export type EmailPageSection = "needs_you" | "handled" | "waiting";
export const EMAIL_PAGE_SECTIONS: readonly EmailPageSection[] = ["needs_you", "handled", "waiting"];

export type EmailPageThread = { account: string; thread: string };

export type EmailPageItem = {
  id: string;
  section: EmailPageSection;
  title: string;
  gist: string;
  detail?: string;
  action?: string;
  draft?: string;
  draftId?: string;
  from?: string;
  threads?: EmailPageThread[];
  urgent?: boolean;
  at: number;
  mailAt?: number;
};

export type EmailPage = {
  items: EmailPageItem[];
  readAt?: number;
  updatedAt: number;
};

export type EmailPageView = {
  enabled: boolean;
  accounts: string[];
  page: EmailPage;
  note: string;
  unread: number;
  nextReadAt?: number;
};

export const emptyEmailPage = (now: number): EmailPage => ({ items: [], updatedAt: now });

export const EMAIL_PAGE_LIMITS = {
  items: 40,
  action: 32,
  threads: 12,
  note: 3_000,
} as const;

const TEXT_FIELDS = {
  title: { max: 140, multiline: false },
  gist: { max: 600, multiline: true },
  detail: { max: 4_000, multiline: true },
  draft: { max: 10_000, multiline: true },
  draftId: { max: 128, multiline: false },
  from: { max: 160, multiline: false },
  action: { max: 200, multiline: false },
} as const;

type TextField = keyof typeof TEXT_FIELDS;

const ITEM_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/u;

const cleanLine = (value: string, max: number): string =>
  value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, max);

export const cleanEmailText = (value: unknown, max: number): string =>
  typeof value === "string" ? value.replace(/\r\n?/gu, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/gu, "").trim().slice(0, max) : "";

const threadsOf = (value: unknown): EmailPageThread[] => {
  if (!Array.isArray(value)) return [];
  const out: EmailPageThread[] = [];
  for (const entry of value) {
    const record = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
    const account = typeof record.account === "string" ? cleanLine(record.account, 320).toLowerCase() : "";
    const thread = typeof record.thread === "string" ? cleanLine(record.thread, 128) : "";
    if (account && /^[A-Za-z0-9_-]+$/u.test(thread)) out.push({ account, thread });
    if (out.length >= EMAIL_PAGE_LIMITS.threads) break;
  }
  return out;
};

/**
 * Items are upserted by id: a field given replaces the stored one, null or "" clears it, and a field left out keeps
 * its value. `remove` drops items by id.
 */
export const writeEmailPage = (
  page: EmailPage,
  write: { items?: unknown[]; remove?: unknown[] },
  now: number,
): { page: EmailPage; problems: string[]; newlyUrgent: EmailPageItem[] } => {
  const problems: string[] = [];
  const byId = new Map(page.items.map((item) => [item.id, item] as const));
  const newlyUrgent: EmailPageItem[] = [];
  for (const id of write.remove ?? []) {
    if (typeof id === "string") byId.delete(id);
  }
  for (const entry of write.items ?? []) {
    const raw = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!ITEM_ID_RE.test(id)) {
      problems.push(`Item id ${JSON.stringify(id)} must be lowercase letters, digits and '-', up to 48.`);
      continue;
    }
    const before = byId.get(id);
    const item: Record<string, unknown> = { id, ...before };
    for (const key of Object.keys(TEXT_FIELDS) as TextField[]) {
      if (!(key in raw)) continue;
      const { max, multiline } = TEXT_FIELDS[key];
      const value = typeof raw[key] === "string" ? (multiline ? cleanEmailText(raw[key], max) : cleanLine(raw[key] as string, max)) : "";
      if (value) item[key] = value;
      else delete item[key];
    }
    if ("section" in raw) item.section = EMAIL_PAGE_SECTIONS.find((section) => section === raw.section);
    if ("threads" in raw) {
      const threads = threadsOf(raw.threads);
      if (threads.length > 0) item.threads = threads;
      else delete item.threads;
    }
    if ("urgent" in raw) {
      if (raw.urgent === true) item.urgent = true;
      else delete item.urgent;
    }
    if (!item.section || !item.title || !item.gist) {
      problems.push(`Item ${id} needs a section (needs_you, handled or waiting), a title and a gist.`);
      continue;
    }
    if (typeof item.action === "string" && /^(?:none|n\/a|no action(?: needed)?|nothing)\.?$/iu.test(item.action)) delete item.action;
    if (typeof item.action === "string" && item.action.length > EMAIL_PAGE_LIMITS.action) {
      problems.push(`Item ${id}'s action "${item.action}" is too long for its button: 2 to 4 words ("Send reply", "Pay it", "Confirm 7:30").`);
      delete item.action;
    }
    if (item.section !== "needs_you") delete item.urgent;
    item.at = now;
    const written = item as EmailPageItem;
    if (written.urgent && !before?.urgent) newlyUrgent.push(written);
    byId.delete(id);
    byId.set(id, written);
  }
  let items = [...byId.values()];
  if (items.length > EMAIL_PAGE_LIMITS.items) {
    const keep = new Set(
      [...items]
        .sort((a, b) => (a.section === "needs_you" ? 0 : 1) - (b.section === "needs_you" ? 0 : 1) || b.at - a.at)
        .slice(0, EMAIL_PAGE_LIMITS.items)
        .map((item) => item.id),
    );
    problems.push(`The page holds ${EMAIL_PAGE_LIMITS.items} items; the oldest handled and waiting ones were dropped.`);
    items = items.filter((item) => keep.has(item.id));
  }
  return {
    page: { items, ...(page.readAt ? { readAt: page.readAt } : {}), updatedAt: now },
    problems,
    newlyUrgent,
  };
};

export const EMAIL_HANDLED_SHOWN_MS = 3 * 24 * 60 * 60_000;

const stillShown = (item: EmailPageItem, now: number): boolean =>
  item.section !== "handled" || typeof item.at !== "number" || now - item.at < EMAIL_HANDLED_SHOWN_MS;

export const readEmailPage = (json: string | null | undefined, now: number): EmailPage => {
  if (!json) return emptyEmailPage(now);
  try {
    const parsed = JSON.parse(json) as Partial<EmailPage>;
    return {
      items: Array.isArray(parsed.items) ? parsed.items.filter((item) => stillShown(item, now)) : [],
      ...(typeof parsed.readAt === "number" ? { readAt: parsed.readAt } : {}),
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : now,
    };
  } catch {
    return emptyEmailPage(now);
  }
};

export const describeEmailPage = (page: EmailPage, full: boolean): string => {
  if (page.items.length === 0) return "The Email page is empty.";
  const lines = EMAIL_PAGE_SECTIONS.flatMap((section) => {
    const items = page.items.filter((item) => item.section === section);
    return items.length === 0
      ? []
      : [
          `${section}:`,
          ...items.map(
            (item) =>
              `- ${item.id}${item.urgent ? " (urgent)" : ""}: ${item.title}${full ? ` — ${item.gist}` : ""}${item.action ? ` [button: ${item.action}]` : ""}${item.draftId ? ` [draft ${item.draftId}]` : ""}`,
          ),
        ];
  });
  return ["The Email page:", ...lines].join("\n");
};

export const emailNoteLines = (note: string): string[] =>
  note
    .split("\n")
    .map((line) => line.replace(/^\s*[-•*]\s+/u, "").trim())
    .filter(Boolean);

export const gmailThreadUrl = (thread: EmailPageThread): string =>
  `https://mail.google.com/mail/?authuser=${encodeURIComponent(thread.account)}#all/${encodeURIComponent(thread.thread)}`;