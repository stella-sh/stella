import { LEGACY_IMAGE_TOOL, MEDIA_GENERATE_TOOL, MEDIA_IMAGE_TOOL } from "@stella/contracts/native-api-tools";
import { steadyNow } from "@stella/contracts/server-clock";
import { extractLocalFileLinkPaths } from "@stella/contracts/local-file-links";
import { codeShownCalls } from "@stella/contracts/code-nested-tools";

const READ_BATCH = 200;
const MAX_RECORDS = 4_000;
const CACHE_TTL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 10_000;
const DISPLAY_TOOLS = new Set(["html", MEDIA_IMAGE_TOOL, MEDIA_GENERATE_TOOL, LEGACY_IMAGE_TOOL]);

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const messageTexts = (payload: Record<string, unknown>): string[] => {
  const content = payload.content;
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (const entry of content) {
    const block = asRecord(entry);
    if (block?.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    }
  }
  return texts;
};

const parsePayload = (value: unknown): Record<string, unknown> | null => {
  if (typeof value === "string") {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return asRecord(value);
};

export const journalRecordFilePaths = (raw: unknown): string[] => {
  const record = asRecord(raw);
  if (!record) return [];
  const paths: string[] = [];
  const addLinks = (text: unknown) => {
    if (typeof text === "string") paths.push(...extractLocalFileLinkPaths(text));
  };
  if (record.kind === "message") {
    const payload = parsePayload(record.payload);
    if (!payload) return [];
    const role = record.role ?? payload.role;
    if (role === "assistant") {
      for (const text of messageTexts(payload)) addLinks(text);
    } else if (role === "user" && payload.source === "agent-thread") {
      for (const text of messageTexts(payload)) addLinks(text);
    } else if (
      role === "toolResult" &&
      typeof payload.toolName === "string" &&
      DISPLAY_TOOLS.has(payload.toolName) &&
      payload.isError !== true
    ) {
      const details = asRecord(payload.details);
      if (typeof details?.filePath === "string") paths.push(details.filePath);
    } else if (role === "toolResult" && payload.isError !== true) {
      for (const call of codeShownCalls(payload.toolName, payload.details)) {
        const filePath = asRecord(call.details)?.filePath;
        if (DISPLAY_TOOLS.has(call.toolName) && !call.isError && typeof filePath === "string") paths.push(filePath);
      }
    }
    return paths;
  }
  if (record.kind === "card") {
    const card = asRecord(record.card);
    if (card?.type === "files" && Array.isArray(card.files)) {
      for (const file of card.files) {
        const filePath = asRecord(file)?.path;
        if (typeof filePath === "string") paths.push(filePath);
      }
    } else if (card?.type === "agent-lifecycle") {
      const event = asRecord(card.event);
      if (event?.type === "agent-completed") {
        addLinks(asRecord(event.payload)?.result);
      }
    }
  }
  return paths;
};

type Deps = {
  getBackendUrl: () => string | null;
  getAuthToken: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
};

export type CloudConversationFileGrants = {
  listPaths: (conversationId: string) => Promise<string[]>;
};

export const createCloudConversationFileGrants = (
  deps: Deps,
): CloudConversationFileGrants => {
  const cache = new Map<string, { at: number; paths: Promise<string[]> }>();

  const historyCall = async (
    baseUrl: string,
    token: string,
    conversationId: string,
    body: unknown,
  ): Promise<unknown> => {
    const response = await (deps.fetchImpl ?? fetch)(
      `${baseUrl}/conversations/${encodeURIComponent(conversationId)}/history/query`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      throw new Error(`Conversation history is unavailable (${response.status}).`);
    }
    return await response.json();
  };

  const load = async (conversationId: string): Promise<string[]> => {
    const baseUrl = deps.getBackendUrl()?.trim().replace(/\/+$/, "");
    const token = await deps.getAuthToken().catch(() => null);
    if (!baseUrl || !token) return [];
    const headRows = await historyCall(baseUrl, token, conversationId, {
      op: "sql",
      query: "SELECT MAX(seq) AS head FROM journal",
    });
    const head = Number(
      Array.isArray(headRows) ? asRecord(headRows[0])?.head : Number.NaN,
    );
    if (!Number.isSafeInteger(head) || head < 0) return [];
    const paths = new Set<string>();
    const floor = Math.max(0, head - MAX_RECORDS + 1);
    for (let to = head; to >= floor; to -= READ_BATCH) {
      const from = Math.max(floor, to - READ_BATCH + 1);
      const range = asRecord(
        await historyCall(baseUrl, token, conversationId, {
          op: "read",
          fromSeq: from,
          toSeq: to,
        }),
      );
      const records = Array.isArray(range?.records) ? range.records : [];
      for (const record of records) {
        for (const filePath of journalRecordFilePaths(record)) {
          paths.add(filePath);
        }
      }
    }
    return [...paths];
  };

  return {
    listPaths: (conversationId) => {
      const id = conversationId.trim();
      if (!id) return Promise.resolve([]);
      const now = steadyNow();
      const cached = cache.get(id);
      if (cached && now - cached.at < CACHE_TTL_MS) return cached.paths;
      const paths = load(id).catch((error: unknown) => {
        cache.delete(id);
        console.warn(
          "[device-requests] Could not read the conversation's files from the cloud journal:",
          error instanceof Error ? error.message : String(error),
        );
        return [] as string[];
      });
      cache.set(id, { at: now, paths });
      for (const [key, entry] of cache) {
        if (now - entry.at >= CACHE_TTL_MS) cache.delete(key);
      }
      return paths;
    },
  };
};
