export const MEMORY_MERGE_THREAD_PREFIX = "memory-merge-";

export const isMemoryMergeThread = (threadId: unknown): threadId is string =>
  typeof threadId === "string" && threadId.length > MEMORY_MERGE_THREAD_PREFIX.length && threadId.startsWith(MEMORY_MERGE_THREAD_PREFIX);

const REPORT_HEAD = /^\[Agent [^\]\n]{1,60}\]\n(?:[^\n]*\n){0,4}?thread_id: (\S+)/;
const REPORT_CLIENT_MSG_ID = /^report:([^:]+):\d+$/;

const firstText = (message: unknown): string | undefined => {
  if (!message || typeof message !== "object") return undefined;
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  for (const part of content) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string") return text;
    }
  }
  return undefined;
};

type PartMeta = { clientMsgId?: unknown; agentReport?: { threadId?: unknown } };

const partMetaOf = (message: unknown): PartMeta[] => {
  const content = message && typeof message === "object" ? (message as { content?: unknown }).content : undefined;
  if (!Array.isArray(content)) return [];
  const metas: PartMeta[] = [];
  for (const part of content) {
    const meta = part && typeof part === "object" ? (part as { stella?: unknown }).stella : undefined;
    if (meta && typeof meta === "object") metas.push(meta as PartMeta);
  }
  return metas;
};

/** The thread an agent report delivered to its starter came from, read from the report message as it is stored. */
export const reportedThreadOf = (message: unknown, clientMsgId?: string | null): string | undefined => {
  if (!message || typeof message !== "object" || (message as { role?: unknown }).role !== "user") return undefined;
  const metas = partMetaOf(message);
  const topLevel = (message as { agentReport?: { threadId?: unknown } }).agentReport?.threadId;
  if (typeof topLevel === "string") return topLevel;
  for (const meta of metas) if (typeof meta.agentReport?.threadId === "string") return meta.agentReport.threadId;
  for (const id of [clientMsgId, ...metas.map((meta) => meta.clientMsgId)]) {
    const thread = typeof id === "string" ? REPORT_CLIENT_MSG_ID.exec(id)?.[1] : undefined;
    if (thread) return thread;
  }
  const text = firstText(message);
  return text ? REPORT_HEAD.exec(text)?.[1] : undefined;
};

export const isMemoryMergeReport = (message: unknown, clientMsgId?: string | null): boolean =>
  isMemoryMergeThread(reportedThreadOf(message, clientMsgId));
