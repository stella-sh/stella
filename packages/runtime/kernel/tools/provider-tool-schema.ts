const ROOT_COMBINATOR_KEYS = ["oneOf", "anyOf", "allOf"] as const;
/** Root keywords OpenAI's function schemas also refuse; they only narrow, so dropping them loosens. */
const ROOT_DROPPED_KEYS = ["not", "enum", "const", "if", "then", "else"] as const;
const ROOT_NORMALIZED_KEYS = [
  ...ROOT_COMBINATOR_KEYS,
  ...ROOT_DROPPED_KEYS,
] as const;

export const needsProviderToolSchemaNormalization = (
  schema: Record<string, unknown>,
): boolean => {
  if (schema.type !== "object") return true;
  for (let i = 0; i < ROOT_NORMALIZED_KEYS.length; i++) {
    if (schema[ROOT_NORMALIZED_KEYS[i]!] !== undefined) return true;
  }
  return false;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const stringArray = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];

const objectBranches = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

const intersectRequired = (branches: Record<string, unknown>[]): string[] => {
  if (branches.length === 0) return [];
  const [first, ...rest] = branches.map(
    (branch) => new Set(stringArray(branch.required)),
  );
  return [...first].filter((name) =>
    rest.every((required) => required.has(name)),
  );
};

const normalizedSchemaCache = new WeakMap<object, Record<string, unknown>>();

/**
 * Anthropic custom tools reject root-level `oneOf`, `anyOf`, and `allOf`;
 * OpenAI's function schemas also refuse root `not`, `enum` and `const`
 * ("schema must have type 'object' and not have …"). OpenAI-compatible routers can forward the same schema to Anthropic or to
 * other providers with similarly narrow tool-schema support, so normalize at
 * every wire boundary instead of keying the behavior to the selected model.
 */
export const normalizeProviderToolInputSchema = (
  schema: Record<string, unknown>,
): Record<string, unknown> => {
  const cached = normalizedSchemaCache.get(schema);
  if (cached) return cached;

  const normalized: Record<string, unknown> = { ...schema };
  const rootProperties = isRecord(normalized.properties)
    ? normalized.properties
    : {};
  const properties: Record<string, unknown> = { ...rootProperties };
  const required = new Set(stringArray(normalized.required));

  for (const key of ROOT_COMBINATOR_KEYS) {
    const branches = objectBranches(normalized[key]);
    for (const branch of branches) {
      if (isRecord(branch.properties)) {
        Object.assign(properties, branch.properties);
      }
    }
    if (key === "allOf") {
      for (const branch of branches) {
        for (const name of stringArray(branch.required)) required.add(name);
      }
    } else {
      for (const name of intersectRequired(branches)) required.add(name);
    }
    delete normalized[key];
  }
  for (const key of ROOT_DROPPED_KEYS) delete normalized[key];

  const result: Record<string, unknown> = {
    ...normalized,
    type: "object",
    properties,
    required: [...required],
  };
  normalizedSchemaCache.set(schema, result);
  return result;
};
