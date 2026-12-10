// `stella.ask` for every views host: what a view asked for (prompt, system, images, a JSON schema,
// streaming), the model call each host makes its own way (the desktop's model route, or Stella's
// backend from the web and phones), and the JSON a schema asks for, parsed, checked and repaired
// once when the model's reply doesn't fit.
import {
  VIEW_ASK_IMAGE_LIMITS,
  VIEW_ASK_LIMITS,
  VIEW_ASK_PATH,
  viewDrivePath,
  type ViewAskEvent,
  type ViewAskImage,
  type ViewAskRequest,
} from "@stella/contracts/backend/views";
import { base64Size, base64ToBytes, bytesToBase64, dataUrlParts } from "./picked-files";
import { DRIVE_LINK_SCHEME, driveLinkPath } from "@stella/contracts/cloud-world-paths";

/** A JSON Schema, as much of it as `ask` checks: type, properties, required, items, enum, const, anyOf/oneOf, bounds. */
export type AskSchema = { [key: string]: unknown };

/** An image the model looks at: bytes the view has, or a URL the host reads (https, or a file a view kept in Drive's `Views/`). */
export type AskImage = { kind: "data"; mimeType: string; base64: string } | { kind: "url"; url: string } | { kind: "drive"; src: string };

/** One `stella.ask` call, checked. */
export type ViewAskPlan = {
  prompt: string;
  system: string;
  images: AskImage[];
  /** The JSON the reply must be, or null for text. */
  schema: AskSchema | null;
  stream: boolean;
};

/** What a host's model is asked: `system` is the view's own (the host adds its preamble). Resolves with the whole reply. */
export type ViewAskModel = (request: { prompt: string; system: string; images: AskImage[]; onDelta?: (delta: string) => void }) => Promise<string>;

/** What a streaming `ask` hands the view as the reply grows (`stella.ask`'s `onStream`). */
export type ViewAskProgress = { text: string; delta: string; partial?: unknown };

export const VIEW_ASK_SYSTEM =
  "You answer a request from a small app the user is using inside Stella. Reply with only what the app asked for: no preamble, no follow-up questions.";

const string = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** The image type of bytes from their first few (PNG, JPEG, GIF, WebP), or null. */
export function sniffImageType(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return null;
}

/** Bytes as an image the model takes, checked against the limits. */
export function askImageFromBytes(bytes: Uint8Array, declared?: string): AskImage & { kind: "data" } {
  const type = sniffImageType(bytes) ?? (declared && IMAGE_TYPES.has(declared.toLowerCase()) ? declared.toLowerCase() : null);
  if (!type) throw new Error("ask takes PNG, JPEG, GIF or WebP images");
  if (bytes.byteLength > VIEW_ASK_IMAGE_LIMITS.maxImageBytes) {
    throw new Error(`ask takes images up to ${VIEW_ASK_IMAGE_LIMITS.maxImageBytes / 1024 / 1024} MB (pick it with a smaller imageSize)`);
  }
  return { kind: "data", mimeType: type, base64: bytesToBase64(bytes) };
}

function askImageOf(raw: unknown, index: number): AskImage {
  if (isRecord(raw) && typeof raw.$bytes === "string") return askImageFromBytes(base64ToBytes(raw.$bytes));
  if (isRecord(raw) && typeof raw.data === "string" && typeof raw.mimeType === "string") return askImageOf(`data:${raw.mimeType};base64,${raw.data}`, index);
  const value = string(raw).trim();
  if (!value) throw new Error(`ask's image ${index + 1} is empty: give a picked file, its dataUrl, a keepFile src or an https URL`);
  if (/^data:/iu.test(value)) {
    const parts = dataUrlParts(value);
    if (!parts) throw new Error(`ask's image ${index + 1} isn't a base64 data: URI`);
    const type = parts.type.toLowerCase();
    if (!IMAGE_TYPES.has(type)) throw new Error(`ask takes PNG, JPEG, GIF or WebP images, not ${type || "that"}`);
    if (base64Size(parts.base64) > VIEW_ASK_IMAGE_LIMITS.maxImageBytes) {
      throw new Error(`ask takes images up to ${VIEW_ASK_IMAGE_LIMITS.maxImageBytes / 1024 / 1024} MB (pick it with a smaller imageSize)`);
    }
    return { kind: "data", mimeType: type, base64: parts.base64 };
  }
  if (value.toLowerCase().startsWith(DRIVE_LINK_SCHEME)) {
    // Only files views kept (`Views/…`): a view never shows the model the user's other Drive files.
    const path = driveLinkPath(value);
    const kept = path ? viewDrivePath(path) : null;
    if (!kept) throw new Error(`ask's image ${index + 1} isn't a file a view kept: ask reads Drive images from keepFile (in Views/), not other Drive files`);
    return { kind: "drive", src: `${DRIVE_LINK_SCHEME}${kept.split("/").map(encodeURIComponent).join("/")}` };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`ask's image ${index + 1} isn't an image it can read: give a picked file, its dataUrl, a keepFile src or an https URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`ask reads images from https URLs, not ${url.protocol}`);
  return { kind: "url", url: url.toString() };
}

// ---------------------------------------------------------------- schemas

const SCHEMA_KEYWORDS = new Set([
  "$schema", "$id", "title", "description", "type", "properties", "required", "items", "enum", "const", "anyOf", "oneOf", "allOf",
  "additionalProperties", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minItems", "maxItems", "minLength", "maxLength",
  "pattern", "format", "nullable", "default", "examples",
]);
const SCHEMA_SIGNS = ["type", "properties", "items", "enum", "const", "anyOf", "oneOf", "allOf"];
const TYPE_NAMES: Record<string, AskSchema> = {
  string: { type: "string" },
  text: { type: "string" },
  number: { type: "number" },
  float: { type: "number" },
  integer: { type: "integer" },
  int: { type: "integer" },
  boolean: { type: "boolean" },
  bool: { type: "boolean" },
  date: { type: "string", format: "date", description: "YYYY-MM-DD" },
  datetime: { type: "string", format: "date-time" },
  null: { type: "null" },
  any: {},
  unknown: {},
  object: { type: "object" },
  array: { type: "array" },
};

const isJsonSchema = (value: Record<string, unknown>): boolean => {
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => SCHEMA_KEYWORDS.has(key)) && SCHEMA_SIGNS.some((key) => key in value);
};

const nullable = (schema: AskSchema): AskSchema => ({ anyOf: [schema, { type: "null" }] });

/** A schema from a field's shorthand: "number", "string?", "number[]", "a short summary", ["a", "b"], [{…}], {…}. */
function shapeSchema(value: unknown): { schema: AskSchema; optional: boolean } {
  if (typeof value === "string") {
    let text = value.trim();
    let optional = false;
    if (text.endsWith("?")) {
      optional = true;
      text = text.slice(0, -1).trim();
    }
    const lower = text.toLowerCase();
    if (lower.endsWith("[]") && TYPE_NAMES[lower.slice(0, -2)]) return { schema: { type: "array", items: TYPE_NAMES[lower.slice(0, -2)] }, optional };
    if (TYPE_NAMES[lower]) return { schema: TYPE_NAMES[lower]!, optional };
    const union = lower.split("|").map((part) => part.trim());
    if (union.length > 1 && union.every((part) => TYPE_NAMES[part])) return { schema: { anyOf: union.map((part) => TYPE_NAMES[part]!) }, optional };
    // Anything else describes a string field.
    return { schema: { type: "string", description: text }, optional };
  }
  if (typeof value === "number") return { schema: { type: "number" }, optional: false };
  if (typeof value === "boolean") return { schema: { type: "boolean" }, optional: false };
  if (Array.isArray(value)) {
    if (value.length > 1 && value.every((v) => typeof v === "string" || typeof v === "number")) return { schema: { enum: value }, optional: false };
    return { schema: { type: "array", items: value.length ? shapeSchema(value[0]).schema : {} }, optional: false };
  }
  if (isRecord(value)) return { schema: askSchemaOf(value)!, optional: false };
  return { schema: {}, optional: false };
}

/**
 * The JSON Schema a view's `schema` stands for: a JSON Schema as given, or a shape such as
 * `{ total: "number", items: [{ name: "string", price: "number" }], note: "string?" }` (every field
 * required unless it ends in `?`; a field the model can't tell may be null). `true` takes any JSON.
 */
export function askSchemaOf(raw: unknown): AskSchema | null {
  if (raw === undefined || raw === null || raw === false) return null;
  if (raw === true) return {};
  if (isRecord(raw)) {
    if (isJsonSchema(raw)) return raw;
    const properties: Record<string, AskSchema> = {};
    const required: string[] = [];
    for (const [rawKey, value] of Object.entries(raw)) {
      const key = rawKey.endsWith("?") ? rawKey.slice(0, -1) : rawKey;
      const field = shapeSchema(value);
      properties[key] = nullable(field.schema);
      if (!rawKey.endsWith("?") && !field.optional) required.push(key);
    }
    return { type: "object", properties, required };
  }
  return shapeSchema(raw).schema;
}

/** How the model is told the reply's shape. */
const schemaInstruction = (schema: AskSchema): string =>
  Object.keys(schema).length === 0
    ? "Reply with only JSON: no Markdown fences, no words before or after it."
    : `Reply with only JSON matching this JSON Schema: no Markdown fences, no words before or after it. Use null for a value you can't tell.\n${JSON.stringify(schema)}`;

/** Where JSON starts in a reply: after a ```json fence or any prose before it. */
function jsonStart(text: string, schema: AskSchema): number {
  const fence = /```(?:json|JSON)?\s*\n?/u.exec(text);
  const from = fence ? fence.index + fence[0].length : 0;
  const wantsScalar = typeof schema.type === "string" && !["object", "array"].includes(schema.type);
  if (wantsScalar) return from;
  const object = text.indexOf("{", from);
  const array = text.indexOf("[", from);
  const first = [object, array].filter((i) => i >= 0);
  return first.length ? Math.min(...first) : from;
}

/** The whole JSON value starting at `start` (strings and escapes respected), or the rest of the text. */
function jsonSpan(text: string, start: number): string {
  const open = text[start];
  if (open !== "{" && open !== "[") {
    const rest = text.slice(start);
    const fence = rest.indexOf("```");
    return (fence >= 0 ? rest.slice(0, fence) : rest).trim();
  }
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return text.slice(start);
}

/** JSON as models write it when they slip: trailing commas, curly quotes. */
const repaired = (json: string): string =>
  json
    .replace(/[“”]/gu, '"')
    .replace(/,\s*([}\]])/gu, "$1");

function parseLoose(json: string): { ok: true; value: unknown } | { ok: false } {
  for (const candidate of [json, repaired(json)]) {
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      // The next candidate.
    }
  }
  return { ok: false };
}

const typeOf = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const NUMERIC = /^\s*[-+]?[$€£¥₹]?\s*[-+]?\d[\d,]*(\.\d+)?\s*%?\s*$/u;

/** A value as the schema wants it: numbers and booleans written as strings become them; the problems with what can't. */
function conform(value: unknown, schema: AskSchema, path: string, errors: string[]): unknown {
  if (errors.length >= 12) return value;
  const where = path || "the reply";
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) {
    const options = (schema.anyOf ?? schema.oneOf) as AskSchema[];
    for (const option of options) {
      const trial: string[] = [];
      const out = conform(value, option, path, trial);
      if (trial.length === 0) return out;
    }
    errors.push(`${where} matches none of the allowed shapes`);
    return value;
  }
  if (schema.const !== undefined && JSON.stringify(value) !== JSON.stringify(schema.const)) errors.push(`${where} must be ${JSON.stringify(schema.const)}`);
  const types = Array.isArray(schema.type) ? (schema.type as string[]) : typeof schema.type === "string" ? [schema.type] : [];
  if (schema.nullable === true && value === null) return value;
  let v = value;
  if (types.length && !types.includes(typeOf(v)) && !(types.includes("number") && typeOf(v) === "integer")) {
    if ((types.includes("number") || types.includes("integer")) && typeof v === "string" && NUMERIC.test(v)) {
      const n = Number(v.replace(/[\s$€£¥₹,%+]/gu, ""));
      if (Number.isFinite(n) && (types.includes("number") || Number.isInteger(n))) v = n;
    } else if (types.includes("boolean") && typeof v === "string" && /^(true|false)$/iu.test(v.trim())) {
      v = v.trim().toLowerCase() === "true";
    } else if (types.includes("string") && (typeof v === "number" || typeof v === "boolean")) {
      v = String(v);
    } else if (types.includes("array") && !Array.isArray(v) && v !== null && v !== undefined) {
      v = [v];
    }
    if (!types.includes(typeOf(v)) && !(types.includes("number") && typeOf(v) === "integer")) {
      errors.push(`${where} must be ${types.join(" or ")}, not ${typeOf(value)}`);
      return value;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => JSON.stringify(option) === JSON.stringify(v))) {
    errors.push(`${where} must be one of ${schema.enum.map((option) => JSON.stringify(option)).join(", ")}`);
  }
  if (typeof v === "number") {
    if (typeof schema.minimum === "number" && v < schema.minimum) errors.push(`${where} must be at least ${schema.minimum}`);
    if (typeof schema.maximum === "number" && v > schema.maximum) errors.push(`${where} must be at most ${schema.maximum}`);
  }
  if (typeof v === "string") {
    if (typeof schema.minLength === "number" && v.length < schema.minLength) errors.push(`${where} must have at least ${schema.minLength} characters`);
    if (typeof schema.maxLength === "number" && v.length > schema.maxLength) errors.push(`${where} must have at most ${schema.maxLength} characters`);
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern, "u").test(v)) errors.push(`${where} must match ${schema.pattern}`);
      } catch {
        // A pattern this engine can't read checks nothing.
      }
    }
  }
  if (Array.isArray(v)) {
    if (typeof schema.minItems === "number" && v.length < schema.minItems) errors.push(`${where} must have at least ${schema.minItems} items`);
    if (typeof schema.maxItems === "number" && v.length > schema.maxItems) errors.push(`${where} must have at most ${schema.maxItems} items`);
    if (isRecord(schema.items)) return v.map((item, i) => conform(item, schema.items as AskSchema, `${path || "the reply"}[${i}]`, errors));
    return v;
  }
  if (isRecord(v)) {
    const out: Record<string, unknown> = { ...v };
    const properties = isRecord(schema.properties) ? (schema.properties as Record<string, AskSchema>) : {};
    for (const key of Array.isArray(schema.required) ? (schema.required as string[]) : []) {
      if (!(key in out)) {
        // A field the schema allows to be null may be left out: it is null.
        const field = properties[key];
        const takesNull = field && (conformsTo(null, field) || field.nullable === true);
        if (takesNull) out[key] = null;
        else errors.push(`${path ? `${path}.` : ""}${key} is missing`);
      }
    }
    for (const [key, field] of Object.entries(properties)) {
      if (key in out && isRecord(field)) out[key] = conform(out[key], field, path ? `${path}.${key}` : key, errors);
    }
    return out;
  }
  return v;
}

const conformsTo = (value: unknown, schema: AskSchema): boolean => {
  const errors: string[] = [];
  conform(value, schema, "", errors);
  return errors.length === 0;
};

/** The JSON a reply holds, as the schema wants it, or what is wrong with it. */
export function parseAskJson(text: string, schema: AskSchema): { ok: true; value: unknown } | { ok: false; problems: string[] } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, problems: ["the reply was empty"] };
  const span = jsonSpan(trimmed, jsonStart(trimmed, schema));
  const parsed = parseLoose(span);
  if (!parsed.ok) {
    // A scalar the model wrote bare ("42", "yes").
    if (typeof schema.type === "string" && !["object", "array"].includes(schema.type)) {
      const errors: string[] = [];
      const value = conform(span.replace(/^"|"$/gu, ""), schema, "", errors);
      if (errors.length === 0) return { ok: true, value };
    }
    return { ok: false, problems: ["the reply isn't valid JSON"] };
  }
  const errors: string[] = [];
  const value = conform(parsed.value, schema, "", errors);
  return errors.length ? { ok: false, problems: errors } : { ok: true, value };
}

/** As much of an unfinished JSON reply as can be read so far (strings cut where they stop), or undefined. */
export function partialAskJson(text: string, schema: AskSchema | null): unknown {
  const start = jsonStart(text, schema ?? {});
  let t = text.slice(start);
  if (t[0] !== "{" && t[0] !== "[") return undefined;
  for (let attempt = 0; attempt < 8 && t.length > 0; attempt++) {
    const closed = closeJson(t);
    if (closed !== null) {
      try {
        return JSON.parse(closed);
      } catch {
        // Cut back to the last whole value below.
      }
    }
    const cut = lastBoundary(t);
    if (cut <= 0 || cut >= t.length) return undefined;
    t = t.slice(0, cut);
  }
  return undefined;
}

/** An unfinished JSON text, closed: an open string ended, a dangling comma dropped, open brackets shut. */
function closeJson(text: string): string | null {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") stack.push("}");
    else if (c === "[") stack.push("]");
    else if (c === "}" || c === "]") stack.pop();
  }
  let out = text;
  if (inString) out = (escaped ? out.slice(0, -1) : out) + '"';
  out = out.trimEnd();
  if (out.endsWith(",")) out = out.slice(0, -1);
  if (out.endsWith(":")) out += "null";
  return out + stack.reverse().join("");
}

/** Where the last whole member of an unfinished JSON text ends (outside strings), to cut back to. */
function lastBoundary(text: string): number {
  let inString = false;
  let last = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === ",") last = i;
    else if (c === "{" || c === "[") last = i + 1;
  }
  return last;
}

// ---------------------------------------------------------------- the call

/** A view's `ask(prompt, options)` arguments, checked against the limits every host shares. */
export function viewAskPlan(args: unknown[]): ViewAskPlan {
  const [promptArg, optionsArg] = args;
  const options = isRecord(optionsArg) ? optionsArg : typeof optionsArg === "string" ? { system: optionsArg } : {};
  const prompt = string(promptArg).trim();
  const system = string(options.system ?? options.instructions).trim();
  if (!prompt) throw new Error("ask needs a prompt");
  if (prompt.length > VIEW_ASK_LIMITS.maxPromptChars) throw new Error(`ask takes up to ${VIEW_ASK_LIMITS.maxPromptChars / 1000}k characters of prompt`);
  const schemaArg = options.schema ?? options.shape ?? options.json ?? (options.format === "json" || options.responseFormat === "json" ? true : undefined);
  const schema = askSchemaOf(schemaArg);
  const schemaText = schema ? schemaInstruction(schema) : "";
  if (system.length + schemaText.length > VIEW_ASK_LIMITS.maxSystemChars) {
    throw new Error(`ask takes up to ${VIEW_ASK_LIMITS.maxSystemChars / 1000}k characters of system prompt and schema together`);
  }
  const given = options.images ?? options.image;
  const list = given === undefined || given === null ? [] : Array.isArray(given) ? given : [given];
  if (list.length > VIEW_ASK_IMAGE_LIMITS.maxImages) throw new Error(`ask looks at up to ${VIEW_ASK_IMAGE_LIMITS.maxImages} images at once`);
  const images = list.map(askImageOf);
  const inline = images.reduce((sum, image) => sum + (image.kind === "data" ? base64Size(image.base64) : 0), 0);
  if (inline > VIEW_ASK_IMAGE_LIMITS.maxTotalBytes) throw new Error(`ask takes up to ${VIEW_ASK_IMAGE_LIMITS.maxTotalBytes / 1024 / 1024} MB of images at once`);
  return { prompt, system: [system, schemaText].filter(Boolean).join("\n\n"), images, schema, stream: options.stream === true };
}

/** How often a streaming ask hands the view what it has so far. */
const PROGRESS_MS = 50;

/**
 * Runs a view's `ask` on a host's model: streams the reply into the view as it grows (when it asked
 * to), and for a schema, parses the reply and asks once more, with what was wrong, when it doesn't fit.
 */
export async function runViewAsk(plan: ViewAskPlan, model: ViewAskModel, progress?: (value: ViewAskProgress) => void): Promise<unknown> {
  const streams = plan.stream && progress !== undefined;
  const attempt = async (prompt: string): Promise<string> => {
    if (!streams) return await model({ prompt, system: plan.system, images: plan.images });
    let text = "";
    let sent = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      if (text.length === sent) return;
      const delta = text.slice(sent);
      sent = text.length;
      const partial = plan.schema ? partialAskJson(text, plan.schema) : undefined;
      progress!({ text, delta, ...(partial !== undefined ? { partial } : {}) });
    };
    progress!({ text: "", delta: "" });
    try {
      const whole = await model({
        prompt,
        system: plan.system,
        images: plan.images,
        onDelta: (delta) => {
          text += delta;
          timer ??= setTimeout(flush, PROGRESS_MS);
        },
      });
      if (timer) clearTimeout(timer);
      // The whole reply is what counts (a route may not stream every part of it).
      if (whole.startsWith(text) || text.length === 0) text = whole;
      flush();
      return whole;
    } catch (error) {
      if (timer) clearTimeout(timer);
      throw error;
    }
  };
  const first = await attempt(plan.prompt);
  if (!plan.schema) return first.trim();
  const parsed = parseAskJson(first, plan.schema);
  if (parsed.ok) return parsed.value;
  // One more try, with what was wrong with the first reply.
  const again = await attempt(
    `${plan.prompt}\n\nYour previous reply was:\n${first.slice(0, 4_000)}\n\nIt wasn't the JSON asked for: ${parsed.problems.join("; ")}. Reply again with only the corrected JSON.`,
  );
  const second = parseAskJson(again, plan.schema);
  if (second.ok) return second.value;
  throw new Error(`ask's reply didn't match the schema: ${second.problems.slice(0, 4).join("; ")}`);
}

// ---------------------------------------------------------------- Stella's backend

/** The images an ask sends Stella's backend: bytes inline, URLs (https and Drive files) for it to read. */
export const backendAskImages = (images: AskImage[]): ViewAskImage[] =>
  images.map((image) => (image.kind === "data" ? { data: image.base64, mimeType: image.mimeType } : { url: image.kind === "url" ? image.url : image.src }));

/** The backend has no ask route yet (a client newer than its server): the RPC answers text-only asks. */
export class ViewAskRouteMissing extends Error {}

/** The account has no AI an App's ask can run on. The message is the sentence the App shows; the host also offers to connect one. */
export class ViewAskNeedsOwnAi extends Error {}

type StreamingResponse = {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  body?: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } } | null;
};

/**
 * Asks Stella's backend (`VIEW_ASK_PATH`) from a browser or phone, handing each delta to `onDelta` as
 * it arrives; resolves with the whole reply.
 */
export async function askStellaBackend(args: {
  baseUrl: string;
  token: string | null;
  request: ViewAskRequest;
  onDelta?: (delta: string) => void;
  fetch: (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<StreamingResponse>;
  timeoutMs?: number;
}): Promise<{ text: string; model: string }> {
  if (!args.token) throw new Error("ask needs you signed in to Stella");
  const timeout = args.timeoutMs ?? VIEW_ASK_LIMITS.timeoutMs * 2 + 10_000;
  const response = await args.fetch(`${args.baseUrl.replace(/\/+$/u, "")}${VIEW_ASK_PATH}`, {
    method: "POST",
    headers: { authorization: `Bearer ${args.token}`, "content-type": "application/json", accept: "application/x-ndjson" },
    body: JSON.stringify(args.request),
    signal: AbortSignal.timeout(timeout),
  });
  if (response.status === 404 || response.status === 405) throw new ViewAskRouteMissing("Stella's server doesn't take this ask yet");
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    let message = "";
    let ownAi = false;
    try {
      const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string; cause?: string };
      message = typeof parsed.error === "string" ? parsed.error : (parsed.error?.message ?? parsed.message ?? "");
      ownAi = parsed.cause === "own_ai";
    } catch {
      message = body.slice(0, 200);
    }
    if (ownAi && message) throw new ViewAskNeedsOwnAi(message);
    throw new Error(message || `Stella's model didn't answer (${response.status})`);
  }
  let text = "";
  let done: { text: string; model: string } | null = null;
  const take = (line: string) => {
    if (!line.trim()) return;
    let event: ViewAskEvent;
    try {
      event = JSON.parse(line) as ViewAskEvent;
    } catch {
      return;
    }
    if (event.t === "delta") {
      text += event.d;
      args.onDelta?.(event.d);
    } else if (event.t === "done") done = { text: event.text, model: event.model };
    else if (event.t === "error") {
      if (event.reason === "own_ai" && event.message) throw new ViewAskNeedsOwnAi(event.message);
      throw new Error(event.message || "Stella's model didn't answer");
    }
  };
  const reader = response.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder();
    let buffered = "";
    for (;;) {
      const { done: ended, value } = await reader.read();
      if (ended) break;
      buffered += decoder.decode(value, { stream: true });
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        take(buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");
      }
    }
    take(buffered + decoder.decode());
  } else {
    for (const line of (await response.text()).split("\n")) take(line);
  }
  const finished = done as { text: string; model: string } | null;
  if (!finished) throw new Error(text ? "Stella's model stopped before it finished" : "Stella's model didn't answer");
  return finished;
}
