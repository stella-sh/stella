import { buildNativeConnectorCatalog, type NativeConnectorCatalogEntry } from "./native-integrations.js";

export type ConnectorKeywordIndex = {
  keywords: Map<string, Set<string>>;
  entriesById: Map<string, NativeConnectorCatalogEntry>;
};

export const CONNECTOR_KEYWORD_SYNONYMS: Record<string, readonly string[]> = {
  mail: ["gmail"],
  email: ["gmail"],
  emails: ["gmail"],
  inbox: ["gmail"],
  calendar: ["googlecalendar"],
  appointment: ["googlecalendar"],
  appointments: ["googlecalendar"],
  meeting: ["googlecalendar"],
  meetings: ["googlecalendar"],
  doc: ["googledocs"],
  docs: ["googledocs"],
  drive: ["googledrive"],
};

const GENERIC_KEYWORD_STOPLIST = new Set([
  "mail",
  "email",
  "calendar",
  "docs",
  "documents",
  "document",
  "drive",
  "sheets",
  "slides",
  "tasks",
  "task",
  "notes",
  "note",
  "chat",
  "meet",
  "maps",
  "map",
  "news",
  "search",
  "weather",
  "photos",
  "photo",
  "music",
  "video",
  "videos",
  "cloud",
  "web",
  "app",
  "apps",
  "api",
  "data",
  "ai",
  "one",
  "super",
  "team",
  "teams",
  "work",
  "workspace",
  "the",
  "and",
  "for",
  "with",
  "read",
  "send",
  "text",
  "code",
  "time",
  "today",
  "day",
  "go",
  "x",
]);

const MIN_KEYWORD_LENGTH = 4;
const MAX_MATCHES = 3;

export const normalizeKeywordText = (value: string): string =>
  ` ${value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim()} `;

const addKeyword = (
  index: ConnectorKeywordIndex,
  keyword: string,
  id: string,
) => {
  const normalized = normalizeKeywordText(keyword).trim();
  if (!normalized) return;
  const existing = index.keywords.get(normalized);
  if (existing) {
    existing.add(id);
    return;
  }
  index.keywords.set(normalized, new Set([id]));
};

export const buildConnectorKeywordIndex = (
  catalog: readonly NativeConnectorCatalogEntry[],
): ConnectorKeywordIndex => {
  const index: ConnectorKeywordIndex = {
    keywords: new Map(),
    entriesById: new Map(),
  };
  for (const entry of catalog) {
    index.entriesById.set(entry.id, entry);
    if (
      entry.id.length >= MIN_KEYWORD_LENGTH &&
      !GENERIC_KEYWORD_STOPLIST.has(entry.id)
    ) {
      addKeyword(index, entry.id, entry.id);
    }
    const namePhrase = normalizeKeywordText(entry.name).trim();
    if (
      namePhrase.length >= MIN_KEYWORD_LENGTH &&
      !GENERIC_KEYWORD_STOPLIST.has(namePhrase)
    ) {
      addKeyword(index, namePhrase, entry.id);
    }
  }
  for (const [keyword, ids] of Object.entries(CONNECTOR_KEYWORD_SYNONYMS)) {
    for (const id of ids) {
      if (!index.entriesById.has(id)) continue;
      addKeyword(index, keyword, id);
    }
  }
  return index;
};

export const matchConnectorsInMessage = (
  index: ConnectorKeywordIndex,
  message: string,
): NativeConnectorCatalogEntry[] => {
  const normalized = normalizeKeywordText(message);
  if (normalized.trim().length === 0) return [];
  const hits: Array<{ keyword: string; id: string }> = [];
  for (const [keyword, ids] of index.keywords) {
    if (!normalized.includes(` ${keyword} `)) continue;
    for (const id of ids) hits.push({ keyword, id });
  }
  hits.sort((left, right) => {
    if (right.keyword.length !== left.keyword.length) {
      return right.keyword.length - left.keyword.length;
    }
    return left.id.localeCompare(right.id);
  });
  const seen = new Set<string>();
  const matches: NativeConnectorCatalogEntry[] = [];
  for (const hit of hits) {
    if (seen.has(hit.id)) continue;
    seen.add(hit.id);
    const entry = index.entriesById.get(hit.id);
    if (!entry) continue;
    matches.push(entry);
    if (matches.length >= MAX_MATCHES) break;
  }
  return matches;
};

let cachedIndex: ConnectorKeywordIndex | undefined;

export const getConnectorKeywordIndex = () =>
  cachedIndex ??= buildConnectorKeywordIndex(buildNativeConnectorCatalog());
