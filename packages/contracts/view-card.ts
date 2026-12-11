export const VIEW_CARD_TYPE = "view";

export const VIEW_CARD_MAX_SOURCE_BYTES = 256 * 1024;
export const VIEW_CARD_MAX_DATA_BYTES = 256 * 1024;

export type ViewCard = {
  type: typeof VIEW_CARD_TYPE;
  filePath: string;
  slug: string;
  title: string;
  source: string;
  data?: unknown;
  createdAt: number;
  agentId: string;
  agentTitle?: string;
  restoredFrom?: number;
};

export const VIEW_RESTORE_AUTHOR = "user";

export const viewCardTurnId = (agentId: string, slug: string): string => `view:${agentId}:${slug}`;

export const viewCardGroup = (card: Pick<ViewCard, "agentId" | "slug" | "createdAt" | "restoredFrom">): string =>
  card.restoredFrom !== undefined ? `view:${VIEW_RESTORE_AUTHOR}:${card.slug}:${card.createdAt}` : viewCardTurnId(card.agentId, card.slug);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const text = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.trim() && value.length <= max ? value : null;

export const parseViewCard = (raw: unknown): ViewCard | null => {
  if (!isRecord(raw) || raw.type !== VIEW_CARD_TYPE) return null;
  const filePath = text(raw.filePath, 1024);
  const slug = text(raw.slug, 128);
  const title = text(raw.title, 200);
  const source = text(raw.source, VIEW_CARD_MAX_SOURCE_BYTES);
  const agentId = text(raw.agentId, 128);
  const createdAt = typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : null;
  if (!filePath || !slug || !title || !source || !agentId || createdAt === null) return null;
  if (!/\.view\.(tsx|ts|jsx|js)$/iu.test(filePath)) return null;
  const agentTitle = text(raw.agentTitle, 200);
  const restoredFrom = typeof raw.restoredFrom === "number" && Number.isFinite(raw.restoredFrom) ? raw.restoredFrom : undefined;
  if (restoredFrom !== undefined && agentId !== VIEW_RESTORE_AUTHOR) return null;
  return {
    type: VIEW_CARD_TYPE,
    filePath,
    slug,
    title,
    source,
    ...("data" in raw && raw.data !== undefined ? { data: raw.data } : {}),
    createdAt,
    agentId,
    ...(agentTitle ? { agentTitle } : {}),
    ...(restoredFrom !== undefined ? { restoredFrom } : {}),
  };
};

export const viewCardQuiet = (card: Pick<ViewCard, "restoredFrom">): boolean => card.restoredFrom === undefined;

export const viewCardToolEvents = (
  card: ViewCard,
): {
  call: { toolName: "view"; args: Record<string, unknown> };
  result: { toolName: "view"; agentType: "orchestrator"; details: Record<string, unknown> };
} => ({
  call: {
    toolName: "view",
    args: {
      slug: card.slug,
      title: card.title,
      source: card.source,
      ...(card.data !== undefined ? { data: card.data } : {}),
    },
  },
  result: {
    toolName: "view",
    agentType: "orchestrator",
    details: {
      filePath: card.filePath,
      slug: card.slug,
      title: card.title,
      createdAt: card.createdAt,
      agentId: card.agentId,
      ...(card.agentTitle ? { agentTitle: card.agentTitle } : {}),
      ...(card.restoredFrom !== undefined ? { restoredFrom: card.restoredFrom } : {}),
    },
  },
});

const clock = (ms: number): string => {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
};

export const viewRestoreAssistantMessage = (card: ViewCard, createdAtMs: number) => ({
  role: "assistant" as const,
  content: [
    {
      type: "text" as const,
      text:
        `[The user restored the view "${card.title}" (slug "${card.slug}", ${card.filePath}) to its version from ${clock(card.restoredFrom ?? card.createdAt)}, ` +
        `so this is its current source, newer than any earlier view call for it:]\n\n\`\`\`tsx\n${card.source}\n\`\`\``,
    },
  ],
  api: "stella-view-restore",
  provider: "stella",
  model: "view-restore",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop" as const,
  timestamp: createdAtMs,
  viewRestore: { slug: card.slug, filePath: card.filePath, createdAt: card.createdAt, restoredFrom: card.restoredFrom ?? card.createdAt },
});
