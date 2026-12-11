/**
 * The request and response field mappings of @google/genai 3.6.1's generateContent
 * converters, for the Gemini Developer API ("mldev") and Vertex AI. Each converter is
 * a whitelist in a fixed key order; a field the other backend owns throws.
 */
type Obj = Record<string, any>;
type Backend = "mldev" | "vertex";

export type ConverterContext = { vertex: boolean; project?: string | undefined; location?: string | undefined };

const MLDEV_ONLY = (name: string) =>
  `${name} parameter is only supported in Gemini Enterprise Agent Platform mode, not in Gemini Developer API mode.`;
const VERTEX_ONLY = (name: string) =>
  `${name} parameter is only supported in Gemini Developer API mode, not in Gemini Enterprise Agent Platform mode.`;

const setValue = (target: Obj, keys: readonly string[], value: unknown) => {
  let data = target;
  for (const key of keys.slice(0, -1)) {
    if (!data[key] || typeof data[key] !== "object") data[key] = {};
    data = data[key];
  }
  const key = keys[keys.length - 1] as string;
  const existing = data[key];
  if (existing === undefined) {
    data[key] = value;
    return;
  }
  if (!value || (typeof value === "object" && Object.keys(value).length === 0)) return;
  if (value === existing) return;
  if (typeof existing === "object" && typeof value === "object" && existing !== null && value !== null) {
    Object.assign(existing, value);
    return;
  }
  throw new Error(`Cannot set value for an existing key. Key: ${key}`);
};

const getValue = (data: unknown, key: string): any =>
  typeof data === "object" && data !== null ? (data as Obj)[key] : undefined;

type Rule =
  | { from: string; to?: readonly string[]; parent?: true; map?: (value: any) => unknown; list?: (item: any) => unknown }
  | { from: string; reject: (name: string) => string };

const convert = (rules: readonly Rule[], from: Obj, parent?: Obj): Obj => {
  const to: Obj = {};
  for (const rule of rules) {
    const value = getValue(from, rule.from);
    if ("reject" in rule) {
      if (value !== undefined) throw new Error(rule.reject(rule.from));
      continue;
    }
    if (value == null) continue;
    let mapped = rule.map ? rule.map(value) : value;
    if (rule.list && Array.isArray(mapped)) mapped = mapped.map(rule.list);
    setValue(rule.parent && parent ? parent : to, rule.to ?? [rule.from], mapped);
  }
  return to;
};

const keep = (...names: string[]): Rule[] => names.map((from) => ({ from }));
const mldevOnly = (...names: string[]): Rule[] => names.map((from) => ({ from, reject: VERTEX_ONLY }));
const vertexOnly = (...names: string[]): Rule[] => names.map((from) => ({ from, reject: MLDEV_ONLY }));
const passItems = (item: unknown) => item;

const SCHEMA_TYPES = new Set(["TYPE_UNSPECIFIED", "STRING", "NUMBER", "INTEGER", "BOOLEAN", "ARRAY", "OBJECT", "NULL"]);
const schemaType = (value: string) => (SCHEMA_TYPES.has(value.toUpperCase()) ? value.toUpperCase() : "TYPE_UNSPECIFIED");

const flattenTypeArrayToAnyOf = (types: string[], result: Obj) => {
  if (types.includes("null")) result.nullable = true;
  const withoutNull = types.filter((type) => type !== "null");
  if (withoutNull.length === 1) {
    result.type = schemaType(withoutNull[0] as string);
  } else {
    result.anyOf = withoutNull.map((type) => ({ type: schemaType(type) }));
  }
};

export const processJsonSchema = (input: Obj): Obj => {
  const schema: Obj = {};
  let source = input;
  if (source.type && source.anyOf) throw new Error("type and anyOf cannot be both populated.");
  const anyOf = source.anyOf;
  if (anyOf != null && anyOf.length == 2) {
    if (anyOf[0].type === "null") {
      schema.nullable = true;
      source = anyOf[1];
    } else if (anyOf[1].type === "null") {
      schema.nullable = true;
      source = anyOf[0];
    }
  }
  if (source.type instanceof Array) flattenTypeArrayToAnyOf(source.type, schema);
  for (const [field, value] of Object.entries(source)) {
    if (value == null) continue;
    if (field == "type") {
      if (value === "null") throw new Error("type: null can not be the only possible type for the field.");
      if (value instanceof Array) continue;
      schema.type = schemaType(value as string);
    } else if (field === "items") {
      schema.items = processJsonSchema(value as Obj);
    } else if (field === "anyOf") {
      const list: Obj[] = [];
      for (const item of value as Obj[]) {
        if (item.type == "null") {
          schema.nullable = true;
          continue;
        }
        list.push(processJsonSchema(item));
      }
      schema.anyOf = list;
    } else if (field === "properties") {
      schema.properties = Object.fromEntries(Object.entries(value as Obj).map(([key, child]) => [key, processJsonSchema(child)]));
    } else if (field !== "additionalProperties") {
      schema[field] = value;
    }
  }
  return schema;
};

const tTool = (tool: Obj): Obj => {
  for (const declaration of tool.functionDeclarations ?? []) {
    if (declaration.parameters) {
      if (!Object.keys(declaration.parameters).includes("$schema")) {
        declaration.parameters = processJsonSchema(declaration.parameters);
      } else if (!declaration.parametersJsonSchema) {
        declaration.parametersJsonSchema = declaration.parameters;
        delete declaration.parameters;
      }
    }
    if (declaration.response) {
      if (!Object.keys(declaration.response).includes("$schema")) {
        declaration.response = processJsonSchema(declaration.response);
      } else if (!declaration.responseJsonSchema) {
        declaration.responseJsonSchema = declaration.response;
        delete declaration.response;
      }
    }
  }
  return tool;
};

const tTools = (tools: unknown): Obj[] => {
  if (tools === undefined || tools === null) throw new Error("tools is required");
  if (!Array.isArray(tools)) throw new Error("tools is required and must be an array of Tools");
  return [...tools];
};

const tSpeechConfig = (config: unknown): Obj => {
  if (typeof config === "object") return config as Obj;
  if (typeof config === "string") return { voiceConfig: { prebuiltVoiceConfig: { voiceName: config } } };
  throw new Error(`Unsupported speechConfig type: ${typeof config}`);
};

const isContent = (value: unknown) =>
  value !== null && value !== undefined && typeof value === "object" && "parts" in value && Array.isArray((value as Obj).parts);
const isFunctionPart = (value: unknown) =>
  value !== null && value !== undefined && typeof value === "object" && ("functionCall" in value || "functionResponse" in value);

const tPart = (origin: unknown): Obj => {
  if (origin === null || origin === undefined) throw new Error("PartUnion is required");
  if (typeof origin === "object") return origin as Obj;
  if (typeof origin === "string") return { text: origin };
  throw new Error(`Unsupported part type: ${typeof origin}`);
};

const tParts = (origin: unknown): Obj[] => {
  if (origin === null || origin === undefined || (Array.isArray(origin) && origin.length === 0)) {
    throw new Error("PartListUnion is required");
  }
  return Array.isArray(origin) ? origin.map(tPart) : [tPart(origin)];
};

const tContent = (origin: unknown): Obj => {
  if (origin === null || origin === undefined) throw new Error("ContentUnion is required");
  if (isContent(origin)) return origin as Obj;
  return { role: "user", parts: tParts(origin) };
};

const tContents = (origin: unknown): Obj[] => {
  if (origin === null || origin === undefined || (Array.isArray(origin) && origin.length === 0)) {
    throw new Error("contents are required");
  }
  if (!Array.isArray(origin)) {
    if (isFunctionPart(origin)) {
      throw new Error(
        "To specify functionCall or functionResponse parts, please wrap them in a Content object, specifying the role for them",
      );
    }
    return [tContent(origin)];
  }
  const result: Obj[] = [];
  const parts: unknown[] = [];
  const contentArray = isContent(origin[0]);
  for (const item of origin) {
    const itemIsContent = isContent(item);
    if (itemIsContent != contentArray) {
      throw new Error(
        "Mixing Content and Parts is not supported, please group the parts into a the appropriate Content objects and specify the roles for them",
      );
    }
    if (itemIsContent) {
      result.push(item);
    } else if (isFunctionPart(item)) {
      throw new Error(
        "To specify functionCall or functionResponse parts, please wrap them, and any other parts, in Content objects as appropriate, specifying the role for them",
      );
    } else {
      parts.push(item);
    }
  }
  if (!contentArray) result.push({ role: "user", parts: tParts(parts) });
  return result;
};

export const tModel = (context: ConverterContext, model: unknown): string => {
  if (!model || typeof model !== "string") throw new Error("model is required and must be a string");
  if (model.includes("..") || model.includes("?") || model.includes("&")) throw new Error("invalid model parameter");
  if (context.vertex) {
    if (model.startsWith("publishers/") || model.startsWith("projects/") || model.startsWith("models/")) return model;
    if (model.indexOf("/") >= 0) {
      const [publisher, name] = model.split("/", 2);
      return `publishers/${publisher}/models/${name}`;
    }
    return `publishers/google/models/${model}`;
  }
  if (model.startsWith("models/") || model.startsWith("tunedModels/")) return model;
  return `models/${model}`;
};

const tCachedContentName = (context: ConverterContext, name: unknown): string => {
  if (typeof name !== "string") throw new Error("name must be a string");
  const prefix = "cachedContents";
  const appendPrefix = !name.startsWith(`${prefix}/`) && name.split("/").length === 1;
  if (context.vertex) {
    if (name.startsWith("projects/")) return name;
    if (name.startsWith("locations/")) return `projects/${context.project}/${name}`;
    if (name.startsWith(`${prefix}/`)) return `projects/${context.project}/locations/${context.location}/${name}`;
    if (appendPrefix) return `projects/${context.project}/locations/${context.location}/${prefix}/${name}`;
    return name;
  }
  return appendPrefix ? `${prefix}/${name}` : name;
};

const PART_TAIL = keep("videoMetadata");
const PART_METADATA = keep("mediaProcessing", "speechMetadata", "documentMetadata", "spreadsheetMetadata", "audioMetadata");

const functionCallMldev: Rule[] = [...keep("args", "id", "name"), ...vertexOnly("partialArgs", "willContinue")];
const functionCallToMldev = (value: Obj) => convert(functionCallMldev, value);

const partMldev: Rule[] = [
  ...keep("mediaResolution", "toolCall", "toolResponse", "audioTranscription", "codeExecutionResult", "executableCode", "fileData"),
  { from: "functionCall", map: functionCallToMldev },
  ...keep("functionResponse", "inlineData", "text", "thought", "thoughtSignature"),
  ...PART_TAIL,
  ...keep("partMetadata"),
  ...PART_METADATA,
];

const functionResponsePartVertex: Rule[] = [
  ...keep("fileData", "inlineData"),
  ...mldevOnly("mediaProcessing"),
  ...keep("mediaResolution", "videoMetadata", "documentMetadata", "spreadsheetMetadata", "audioMetadata"),
];
const functionResponseVertex: Rule[] = [
  ...keep("id", "name"),
  { from: "parts", list: (item: Obj) => convert(functionResponsePartVertex, item) },
  ...keep("response", "scheduling"),
  ...mldevOnly("willContinue"),
];

const partVertex: Rule[] = [
  ...keep("mediaResolution"),
  ...mldevOnly("toolCall", "toolResponse"),
  ...keep("audioTranscription", "codeExecutionResult", "executableCode", "fileData", "functionCall"),
  { from: "functionResponse", map: (value: Obj) => convert(functionResponseVertex, value) },
  ...keep("inlineData", "text", "thought", "thoughtSignature"),
  ...PART_TAIL,
  ...mldevOnly("partMetadata"),
  ...PART_METADATA,
];

const contentRules = (part: Rule[]): Rule[] => [{ from: "parts", list: (item: Obj) => convert(part, item) }, ...keep("role")];
const contentMldev = contentRules(partMldev);
const contentVertex = contentRules(partVertex);

const authConfigMldev: Rule[] = [
  ...keep("apiKey"),
  ...vertexOnly("apiKeyConfig", "authType", "googleServiceAccountConfig", "httpBasicAuthConfig", "oauthConfig", "oidcConfig"),
];
const googleMapsMldev: Rule[] = [
  { from: "authConfig", map: (value: Obj) => convert(authConfigMldev, value) },
  ...keep("enableWidget"),
  ...vertexOnly("groundingTypes"),
];
const googleSearchMldev: Rule[] = [...vertexOnly("blockingConfidence", "excludeDomains"), ...keep("searchTypes", "timeRangeFilter")];

const toolMldev: Rule[] = [
  ...vertexOnly("retrieval"),
  { from: "googleMaps", map: (value: Obj) => convert(googleMapsMldev, value) },
  { from: "mcpServers", list: passItems },
  ...keep("codeExecution", "computerUse"),
  ...vertexOnly("enterpriseWebSearch", "exaAiSearch"),
  { from: "functionDeclarations", list: passItems },
  { from: "googleSearch", map: (value: Obj) => convert(googleSearchMldev, value) },
  ...keep("googleSearchRetrieval"),
  ...vertexOnly("parallelAiSearch"),
  ...keep("urlContext", "fileSearch"),
];

const mcpServerVertex: Rule[] = mldevOnly("name", "streamableHttpTransport");
const toolVertex: Rule[] = [
  ...keep("retrieval", "googleMaps"),
  { from: "mcpServers", list: (item: Obj) => convert(mcpServerVertex, item) },
  ...keep("codeExecution", "computerUse", "enterpriseWebSearch", "exaAiSearch"),
  { from: "functionDeclarations", list: passItems },
  ...keep("googleSearch", "googleSearchRetrieval", "parallelAiSearch", "urlContext"),
  ...mldevOnly("fileSearch"),
];

const functionCallingConfigMldev: Rule[] = [...keep("allowedFunctionNames", "mode"), ...vertexOnly("streamFunctionCallArguments")];
const toolConfigMldev: Rule[] = [
  { from: "functionCallingConfig", map: (value: Obj) => convert(functionCallingConfigMldev, value) },
  ...keep("retrievalConfig", "includeServerSideToolInvocations"),
];
const toolConfigVertex: Rule[] = [...keep("functionCallingConfig", "retrievalConfig"), ...mldevOnly("includeServerSideToolInvocations")];

const imageConfigMldev: Rule[] = [
  ...keep("aspectRatio", "imageSize"),
  ...vertexOnly("personGeneration", "outputMimeType", "outputCompressionQuality", "imageOutputOptions", "prominentPeople"),
];
const imageConfigVertex: Rule[] = [
  ...keep("aspectRatio", "imageSize", "personGeneration"),
  { from: "outputMimeType", to: ["imageOutputOptions", "mimeType"] },
  { from: "outputCompressionQuality", to: ["imageOutputOptions", "compressionQuality"] },
  ...keep("imageOutputOptions", "prominentPeople"),
];

const safetySettingMldev: Rule[] = [...keep("category"), ...vertexOnly("method"), ...keep("threshold")];

const replicatedVoiceVertex: Rule[] = [...keep("mimeType", "voiceSampleAudio"), ...mldevOnly("consentAudio", "voiceConsentSignature")];
const voiceConfigVertex: Rule[] = [
  { from: "replicatedVoiceConfig", map: (value: Obj) => convert(replicatedVoiceVertex, value) },
  ...keep("prebuiltVoiceConfig", "voice"),
];
const speakerVoiceVertex: Rule[] = [...keep("speaker"), { from: "voiceConfig", map: (value: Obj) => convert(voiceConfigVertex, value) }];
const speechConfigVertex: Rule[] = [
  { from: "voiceConfig", map: (value: Obj) => convert(voiceConfigVertex, value) },
  ...keep("languageCode"),
  {
    from: "multiSpeakerVoiceConfig",
    map: (value: Obj) => convert([{ from: "speakerVoiceConfigs", list: (item: Obj) => convert(speakerVoiceVertex, item) }], value),
  },
];

const SAMPLING = keep(
  "temperature",
  "topP",
  "topK",
  "candidateCount",
  "maxOutputTokens",
  "stopSequences",
  "responseLogprobs",
  "logprobs",
  "presencePenalty",
  "frequencyPenalty",
  "seed",
  "responseMimeType",
);
const SCHEMAS: Rule[] = [
  { from: "responseSchema", map: processJsonSchema },
  { from: "responseJsonSchema" },
];

const configRules = (context: ConverterContext, backend: Backend): Rule[] => {
  const mldev = backend === "mldev";
  return [
    { from: "serviceTier", parent: true },
    {
      from: "systemInstruction",
      parent: true,
      map: (value: unknown) => convert(mldev ? contentMldev : contentVertex, tContent(value)),
    },
    ...SAMPLING,
    ...SCHEMAS,
    ...(mldev ? vertexOnly("routingConfig", "modelSelectionConfig") : [{ from: "routingConfig" }, { from: "modelSelectionConfig", to: ["modelConfig"] }]),
    { from: "safetySettings", parent: true, list: mldev ? (item: Obj) => convert(safetySettingMldev, item) : passItems },
    { from: "tools", parent: true, map: tTools, list: (item: Obj) => convert(mldev ? toolMldev : toolVertex, tTool(item)) },
    { from: "toolConfig", parent: true, map: (value: Obj) => convert(mldev ? toolConfigMldev : toolConfigVertex, value) },
    { from: "labels", parent: true },
    { from: "cachedContent", parent: true, map: (value: unknown) => tCachedContentName(context, value) },
    ...keep("responseModalities", "mediaResolution"),
    {
      from: "speechConfig",
      map: mldev ? tSpeechConfig : (value: unknown) => convert(speechConfigVertex, tSpeechConfig(value)),
    },
    ...(mldev ? vertexOnly("audioTimestamp") : keep("audioTimestamp")),
    ...keep("thinkingConfig", "audioTranscriptionConfig"),
    { from: "imageConfig", map: (value: Obj) => convert(mldev ? imageConfigMldev : imageConfigVertex, value) },
    ...(mldev ? keep("enableEnhancedCivicAnswers") : mldevOnly("enableEnhancedCivicAnswers")),
    ...(mldev ? vertexOnly("modelArmorConfig") : [{ from: "modelArmorConfig", parent: true } as Rule]),
    { from: "continuationToken", parent: true },
    ...(mldev ? vertexOnly("generationOutputConfig") : [{ from: "generationOutputConfig", parent: true, to: ["outputConfig"] } as Rule]),
    ...(mldev ? [{ from: "store", parent: true } as Rule] : mldevOnly("store")),
  ];
};

export const generateContentRequest = (context: ConverterContext, params: Obj): { model: string; body: Obj } => {
  const backend: Backend = context.vertex ? "vertex" : "mldev";
  const body: Obj = {};
  const model = params.model != null ? tModel(context, params.model) : undefined;
  if (params.contents != null) {
    const content = backend === "mldev" ? contentMldev : contentVertex;
    body.contents = tContents(params.contents).map((item) => convert(content, item));
  }
  if (params.config != null) {
    setValue(body, ["generationConfig"], convert(configRules(context, backend), params.config, body));
  }
  return { model: model as string, body };
};

const candidateMldev: Rule[] = [
  ...keep("content"),
  {
    from: "citationMetadata",
    map: (value: Obj) => convert([{ from: "citationSources", to: ["citations"], list: passItems }], value),
  },
  ...keep("tokenCount", "finishReason", "groundingMetadata", "avgLogprobs", "index", "logprobsResult"),
  { from: "safetyRatings", list: passItems },
  ...keep("urlContextMetadata", "continuationToken"),
];

const responseMldev: Rule[] = [
  ...keep("sdkHttpResponse"),
  { from: "candidates", list: (item: Obj) => convert(candidateMldev, item) },
  ...keep("modelVersion", "promptFeedback", "responseId", "usageMetadata", "modelStatus"),
];
const responseVertex: Rule[] = [
  ...keep("sdkHttpResponse"),
  { from: "candidates", list: passItems },
  ...keep("createTime", "modelVersion", "promptFeedback", "responseId", "usageMetadata"),
];

export const generateContentResponse = (context: ConverterContext, raw: Obj): Obj =>
  convert(context.vertex ? responseVertex : responseMldev, raw);
