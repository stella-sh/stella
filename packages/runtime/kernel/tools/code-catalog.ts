import { rankTools } from "./tool-search-rank.js";

export type DemotedToolCatalogEntry = {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  resultSchema?: Record<string, unknown>;
  approval?: unknown;
  sideEffects?: unknown;
  reversible?: boolean;
  annotations?: Record<string, unknown>;
  label?: string;
  workingText?: string;
  demoted?: {
    searchTerms?: readonly string[];
    requiredConnectorProvider?: string;
  };
};

export type ToolSearchResult = {
  name: string;
  signature: string;
  description?: string;
};

export type ToolDescription = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  invocation: string;
  outputSchema?: Record<string, unknown>;
  resultSchema?: Record<string, unknown>;
  approval?: unknown;
  sideEffects?: unknown;
  reversible?: boolean;
  annotations?: Record<string, unknown>;
  label?: string;
  workingText?: string;
};

const MAX_SCHEMA_RENDER_DEPTH = 6;
const MAX_COMMENT_CHARS = 120;
const MAX_UNION_MEMBERS = 8;
const MAX_SEARCH_SIGNATURE_CHARS = 2000;
const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

export const DEFAULT_CATALOG_TOKEN_BUDGET = 2000;

const renderKey = (key: string): string =>
  IDENTIFIER_RE.test(key) ? key : JSON.stringify(key);

const renderLiteral = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? "unknown";
  } catch {
    return "unknown";
  }
};

const dedupeUnion = (parts: string[]): string => {
  const unique = [...new Set(parts.filter((part) => part.length > 0))];
  if (unique.length === 0) return "unknown";
  if (unique.length > MAX_UNION_MEMBERS) {
    return [...unique.slice(0, MAX_UNION_MEMBERS), "…"].join(" | ");
  }
  return unique.join(" | ");
};

const renderSchema = (schema: unknown, depth: number): string => {
  if (depth > MAX_SCHEMA_RENDER_DEPTH) return "unknown";
  if (schema === true) return "unknown";
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return "unknown";
  }
  const record = schema as Record<string, unknown>;
  if ("const" in record) return renderLiteral(record.const);
  if (Array.isArray(record.enum)) {
    return dedupeUnion(record.enum.map(renderLiteral));
  }
  const variants = Array.isArray(record.anyOf)
    ? record.anyOf
    : Array.isArray(record.oneOf)
      ? record.oneOf
      : null;
  // An object whose variants only pick required fields (web: exactly one of query or url) renders as one
  // object type per variant, each with the shared properties and that variant's required and forbidden keys.
  if (variants && record.properties && typeof record.properties === "object") {
    const { anyOf: _anyOf, oneOf: _oneOf, ...base } = record;
    const baseProperties = record.properties as Record<string, unknown>;
    const baseRequired = Array.isArray(record.required) ? record.required : [];
    return dedupeUnion(
      variants.map((variant) => {
        const part =
          variant && typeof variant === "object" && !Array.isArray(variant)
            ? (variant as Record<string, unknown>)
            : {};
        const not = part.not as { required?: unknown } | undefined;
        const forbidden = new Set(Array.isArray(not?.required) ? not.required : []);
        const properties = Object.fromEntries(
          Object.entries({
            ...baseProperties,
            ...((part.properties as Record<string, unknown> | undefined) ?? {}),
          }).filter(([key]) => !forbidden.has(key)),
        );
        return schemaToTs(
          {
            ...base,
            type: "object",
            properties,
            required: [...baseRequired, ...(Array.isArray(part.required) ? part.required : [])],
          },
          depth + 1,
        );
      }),
    );
  }
  if (variants) {
    return dedupeUnion(
      variants.map((variant) => schemaToTs(variant, depth + 1)),
    );
  }
  const type = record.type;
  if (Array.isArray(type)) {
    return dedupeUnion(
      type.map((entry) => schemaToTs({ ...record, type: entry }, depth + 1)),
    );
  }
  switch (type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array": {
      const items = schemaToTs(record.items, depth + 1);
      return `Array<${items}>`;
    }
    case "object": {
      const properties =
        record.properties &&
        typeof record.properties === "object" &&
        !Array.isArray(record.properties)
          ? (record.properties as Record<string, unknown>)
          : null;
      if (!properties || Object.keys(properties).length === 0) {
        return "Record<string, unknown>";
      }
      const required = new Set(
        Array.isArray(record.required)
          ? record.required.filter(
              (entry): entry is string => typeof entry === "string",
            )
          : [],
      );
      const fields = Object.entries(properties).map(
        ([key, propertySchema]) =>
          `${renderKey(key)}${required.has(key) ? "" : "?"}: ${schemaToTs(propertySchema, depth + 1)}`,
      );
      return `{ ${fields.join("; ")} }`;
    }
    default:
      return "unknown";
  }
};

const schemaToTsCache = new WeakMap<object, string>();

export const schemaToTs = (schema: unknown, depth = 0): string => {
  if (depth === 0 && schema !== null && typeof schema === "object") {
    const cached = schemaToTsCache.get(schema);
    if (cached !== undefined) return cached;
    try {
      const rendered = renderSchema(schema, 0);
      schemaToTsCache.set(schema, rendered);
      return rendered;
    } catch {
      return "unknown";
    }
  }
  try {
    return renderSchema(schema, depth);
  } catch {
    return "unknown";
  }
};

export const renderToolSignature = (tool: {
  name: string;
  parameters?: Record<string, unknown>;
}): string => {
  try {
    return `tools.${tool.name}(input: ${schemaToTs(tool.parameters)}): Promise<unknown>`;
  } catch {
    return `tools.${tool.name}(input: unknown): Promise<unknown>`;
  }
};

const firstDescriptionLine = (
  description: unknown,
  maxChars = MAX_COMMENT_CHARS,
): string => {
  if (typeof description !== "string") return "";
  const line = description.split("\n", 1)[0]?.trim() ?? "";
  if (line.length <= maxChars) return line;
  return `${line.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
};

const namespaceOf = (tool: DemotedToolCatalogEntry): string => {
  const provider = tool.demoted?.requiredConnectorProvider;
  if (typeof provider === "string" && provider.length > 0) return provider;
  const head = tool.name.split("_", 1)[0];
  return head && head.length > 0 ? head : tool.name;
};

/**
 * The few code-only tools whose signature is always shown, picked by how often Stella and her tasks call them
 * (30 days of code cells on one install, 2026-12-02: drive_download 216, view 194, drive_upload 139, schedule_list
 * 127, schedule_add 70 from Stella; the same five lead for tasks). Every other one is listed by name and one line,
 * and tools.$describe(name) gives its schema and guidance, as Anthropic's and OpenAI's tool search defer tools.
 */
export const CODE_CATALOG_SIGNATURE_TOOLS: ReadonlySet<string> = new Set([
  "drive_download",
  "drive_upload",
  "schedule_add",
  "schedule_list",
  "view",
]);

/** Families of deferred tools that read best as one line. */
const GROUP_LINES: Readonly<Record<string, string>> = {
  schedule: "change or delete a reminder, task or watch by its jobId",
};

const DEFERRED_LINE_CHARS = 100;
const GROUP_NAMES_SHOWN = 12;

const renderToolBlock = (tool: DemotedToolCatalogEntry): string => {
  const comment = firstDescriptionLine(tool.description);
  return [...(comment ? [`// ${comment}`] : []), renderToolSignature(tool)].join("\n");
};

const deferredLines = (namespace: string, tools: readonly DemotedToolCatalogEntry[]): string[] => {
  const names = tools.map((tool) => tool.name);
  const group = GROUP_LINES[namespace];
  if (tools.length > 1 && group) return [`- ${names.join(", ")}: ${group}`];
  if (tools.length > 1 && tools.some((tool) => tool.demoted?.requiredConnectorProvider)) {
    const shown = names.slice(0, GROUP_NAMES_SHOWN).join(", ");
    const more = names.length > GROUP_NAMES_SHOWN ? `, +${names.length - GROUP_NAMES_SHOWN} more (tools.$search)` : "";
    return [`- ${namespace} (${names.length}): ${shown}${more}`];
  }
  return tools.map((tool) => {
    const line = firstDescriptionLine(tool.description, DEFERRED_LINE_CHARS);
    return `- ${tool.name}${line ? `: ${line}` : ""}`;
  });
};

export const buildCatalogSection = (
  demoted: readonly DemotedToolCatalogEntry[],
  budgetTokens = DEFAULT_CATALOG_TOKEN_BUDGET,
): string => {
  try {
    const valid = (demoted ?? []).filter(
      (tool): tool is DemotedToolCatalogEntry =>
        Boolean(tool) && typeof tool.name === "string" && tool.name.length > 0,
    );
    if (valid.length === 0) return "";
    const byName = (left: DemotedToolCatalogEntry, right: DemotedToolCatalogEntry) =>
      left.name.localeCompare(right.name);
    const signed = valid.filter((tool) => CODE_CATALOG_SIGNATURE_TOOLS.has(tool.name)).sort(byName);
    const namespaces = new Map<string, DemotedToolCatalogEntry[]>();
    for (const tool of valid) {
      if (CODE_CATALOG_SIGNATURE_TOOLS.has(tool.name)) continue;
      const namespace = namespaceOf(tool);
      let group = namespaces.get(namespace);
      if (!group) {
        group = [];
        namespaces.set(namespace, group);
      }
      group.push(tool);
    }
    const lines = [`## Tools in code (all ${valid.length})`, ...signed.map(renderToolBlock)];
    let remaining = Number.isFinite(budgetTokens) ? Math.max(0, budgetTokens) : DEFAULT_CATALOG_TOKEN_BUDGET;
    remaining -= estimateTokens(lines.join("\n"));
    let left = 0;
    for (const namespace of [...namespaces.keys()].sort((a, b) => a.localeCompare(b))) {
      const tools = (namespaces.get(namespace) ?? []).sort(byName);
      const block = deferredLines(namespace, tools);
      const cost = estimateTokens(`${block.join("\n")}\n`);
      if (cost > remaining) {
        left += tools.length;
        continue;
      }
      remaining -= cost;
      lines.push(...block);
    }
    if (left > 0) lines.push(`- ${left} more: find them with await tools.$search({ query })`);
    return lines.join("\n");
  } catch {
    return "";
  }
};

const clampSearchLimit = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return 6;
  return Math.max(1, Math.min(12, Math.floor(value)));
};

const toSearchResult = (tool: DemotedToolCatalogEntry): ToolSearchResult => {
  const description = firstDescriptionLine(tool.description, 200);
  const rendered = renderToolSignature(tool);
  const signature =
    rendered.length > MAX_SEARCH_SIGNATURE_CHARS
      ? `${rendered.slice(0, MAX_SEARCH_SIGNATURE_CHARS - 1)}…`
      : rendered;
  return {
    name: tool.name,
    signature,
    ...(description ? { description } : {}),
  };
};

export const searchToolCatalog = (
  tools: readonly DemotedToolCatalogEntry[],
  query: string,
  limit?: number,
): ToolSearchResult[] => {
  try {
    const valid = (tools ?? []).filter(
      (tool): tool is DemotedToolCatalogEntry =>
        Boolean(tool) && typeof tool.name === "string" && tool.name.length > 0,
    );
    const normalized =
      typeof query === "string" ? query.trim().toLowerCase() : "";
    if (!normalized) return [];
    const exact = valid.filter(
      (tool) => tool.name.toLowerCase() === normalized,
    );
    if (exact.length > 0) return exact.map(toSearchResult);
    return rankTools(valid, query, clampSearchLimit(limit)).map(
      toSearchResult,
    );
  } catch {
    return [];
  }
};

export const describeToolCatalogEntry = (
  tool: DemotedToolCatalogEntry & {
    description: string;
    parameters: Record<string, unknown>;
  },
): ToolDescription => ({
  name: tool.name,
  description: tool.description,
  inputSchema: tool.parameters,
  invocation: `tools.${tool.name}(args)`,
  ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
  ...(tool.resultSchema ? { resultSchema: tool.resultSchema } : {}),
  ...(tool.approval !== undefined ? { approval: tool.approval } : {}),
  ...(tool.sideEffects !== undefined ? { sideEffects: tool.sideEffects } : {}),
  ...(tool.reversible !== undefined ? { reversible: tool.reversible } : {}),
  ...(tool.annotations ? { annotations: tool.annotations } : {}),
  ...(tool.label ? { label: tool.label } : {}),
  ...(tool.workingText ? { workingText: tool.workingText } : {}),
});

export const DEMOTED_WORKFLOW_TEXT =
  "Some tools are callable only here, as tools.<name>(args); all of them are listed below. Call one shown with its signature as shown. For any other, read its schema and guidance first with await tools.$describe(name). Do not guess tool names.";

export const buildDemotedCodeSuffix = (
  demotedTools: readonly DemotedToolCatalogEntry[],
): string =>
  demotedTools.length > 0
    ? `\n\n${DEMOTED_WORKFLOW_TEXT}\n\n${buildCatalogSection(demotedTools)}`
    : "";

/** Claude Code cuts an MCP tool description off at 2048 characters. */
const CLAUDE_CODE_DESCRIPTION_LIMIT = 2000;
const CODE_PROMPT_HEADING = "# The `code` tool";
const CODE_PROMPT_POINTER =
  "More of this tool's documentation, including every tool callable only inside it, is in your system prompt under \"The `code` tool\".";

export const fitCodeDescriptionForClaudeCode = <
  T extends { name: string; description: string },
>(
  tools: readonly T[],
  systemPrompt: string,
): { tools: T[]; systemPrompt: string } => {
  const code = tools.find((tool) => tool.name === "code");
  if (!code || code.description.length <= CLAUDE_CODE_DESCRIPTION_LIMIT) {
    return { tools: [...tools], systemPrompt };
  }
  const full = code.description;
  const catalogAt = full.indexOf(`\n\n${DEMOTED_WORKFLOW_TEXT}`);
  const contract = catalogAt >= 0 ? full.slice(0, catalogAt) : full;
  const contractFits =
    contract.length + CODE_PROMPT_POINTER.length + 2 <=
    CLAUDE_CODE_DESCRIPTION_LIMIT;
  const moved = contractFits ? full.slice(catalogAt + 2) : full;
  const kept = contractFits
    ? `${contract}\n\n${CODE_PROMPT_POINTER}`
    : `${firstDescriptionLine(contract, 600) || "Run JavaScript."}\n\n${CODE_PROMPT_POINTER}`;
  return {
    tools: tools.map((tool) =>
      tool === code ? { ...tool, description: kept } : tool,
    ),
    systemPrompt: `${systemPrompt.trimEnd()}\n\n${CODE_PROMPT_HEADING}\n\n${moved}`,
  };
};
