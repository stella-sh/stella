import { renderToolSignature, schemaToTs } from "./code-catalog.js";

/**
 * What `code` does with a call a model guessed: run it when the guess clearly means a real tool (another
 * harness's name, a parameter spelled another way, one string instead of an object), otherwise fail with
 * an error that names the fix.
 */

/** Globals models reach for instead of `tools`: OpenAI's `functions.<name>`, Gemini's `default_api.<name>`. */
export const CODE_TOOL_GLOBAL_ALIASES = ["functions", "default_api"] as const;

/** The key a single positional argument travels under until the tool's schema says which field it fills. */
export const CODE_POSITIONAL_ARG_KEY = "$positional";

const comparable = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Tool names other harnesses train models on (Codex, Claude Code, Gemini/Antigravity, OpenCode, Cursor),
 * by the Stella tools they mean, most specific first. Keys are compared without case or punctuation.
 */
const TOOL_NAME_ALIASES: Readonly<Record<string, readonly string[]>> = {
  bash: ["Bash", "exec_command"],
  shell: ["Bash", "exec_command"],
  sh: ["Bash", "exec_command"],
  terminal: ["Bash", "exec_command"],
  exec: ["Bash", "exec_command"],
  execcommand: ["exec_command", "Bash"],
  runcommand: ["Bash", "exec_command"],
  runshellcommand: ["Bash", "exec_command"],
  runterminalcmd: ["Bash", "exec_command"],
  executecommand: ["Bash", "exec_command"],
  run: ["Bash", "exec_command"],
  command: ["Bash", "exec_command"],
  read: ["Read"],
  readfile: ["Read"],
  viewfile: ["Read"],
  view: ["Read"],
  openfile: ["Read"],
  cat: ["Read"],
  fileread: ["Read"],
  readfiles: ["Read"],
  write: ["Write"],
  writefile: ["Write"],
  writetofile: ["Write"],
  createfile: ["Write"],
  savefile: ["Write"],
  filewrite: ["Write"],
  edit: ["Edit", "apply_patch"],
  editfile: ["Edit", "apply_patch"],
  replacefilecontent: ["Edit", "apply_patch"],
  replaceinfile: ["Edit", "apply_patch"],
  strreplace: ["Edit", "apply_patch"],
  strreplaceeditor: ["Edit", "apply_patch"],
  strreplacebasededittool: ["Edit", "apply_patch"],
  replace: ["Edit", "apply_patch"],
  multiedit: ["Edit", "apply_patch"],
  searchreplace: ["Edit", "apply_patch"],
  applypatch: ["apply_patch", "Edit"],
  patch: ["apply_patch", "Edit"],
  grep: ["Grep"],
  grepsearch: ["Grep"],
  rg: ["Grep"],
  ripgrep: ["Grep"],
  searchfiles: ["Grep"],
  searchcode: ["Grep"],
  codesearch: ["Grep"],
  findinfiles: ["Grep"],
  glob: ["Glob", "Grep"],
  findfiles: ["Glob", "Grep"],
  filesearch: ["Glob", "Grep"],
  listfiles: ["Glob", "Grep"],
  listdir: ["Glob", "Grep"],
  listdirectory: ["Glob", "Grep"],
  ls: ["Glob", "Grep"],
  web: ["web"],
  websearch: ["web"],
  searchweb: ["web"],
  googlesearch: ["web"],
  search: ["web"],
  browse: ["web"],
  webfetch: ["web"],
  fetchurl: ["web"],
  readurl: ["web"],
  openurl: ["web"],
  urlfetch: ["web"],
  fetch: ["web"],
  toolsearch: ["$search"],
  searchtools: ["$search"],
  findtools: ["$search"],
  sendemail: ["email"],
  email: ["email"],
  upload: ["drive_upload"],
  uploadfile: ["drive_upload"],
  driveupload: ["drive_upload"],
  schedule: ["schedule_add"],
  addschedule: ["schedule_add"],
  createschedule: ["schedule_add"],
  remind: ["schedule_add"],
  reminder: ["schedule_add"],
  askuser: ["ask_user"],
  askquestion: ["ask_user"],
  requestuserinput: ["ask_user"],
};

/** Parameter names models carry over from other harnesses, by the name a Stella tool may use. */
const PARAM_ALIASES: Readonly<Record<string, readonly string[]>> = {
  cmd: ["command", "cmd"],
  command: ["command", "cmd"],
  script: ["command", "cmd"],
  commandline: ["command", "cmd"],
  path: ["file_path", "path"],
  filepath: ["file_path", "path"],
  file: ["file_path", "path"],
  filename: ["file_path", "path"],
  absolutepath: ["file_path", "path"],
  targetfile: ["file_path", "path"],
  dir: ["path", "directory", "cwd"],
  directory: ["path", "directory", "cwd"],
  folder: ["path", "directory"],
  workdir: ["workdir", "cwd"],
  cwd: ["workdir", "cwd"],
  oldstr: ["old_string"],
  oldstring: ["old_string"],
  oldtext: ["old_string"],
  old: ["old_string"],
  search: ["old_string", "query", "pattern"],
  find: ["old_string", "pattern"],
  targetcontent: ["old_string"],
  newstr: ["new_string"],
  newstring: ["new_string"],
  newtext: ["new_string"],
  new: ["new_string"],
  replacement: ["new_string"],
  replacementcontent: ["new_string"],
  replace: ["new_string"],
  replaceall: ["replace_all"],
  content: ["content", "text", "body"],
  contents: ["content", "text", "body"],
  text: ["content", "text", "body", "query"],
  data: ["content", "data"],
  codecontent: ["content"],
  q: ["query", "pattern"],
  query: ["query", "pattern", "q"],
  searchterm: ["query", "pattern"],
  regex: ["pattern"],
  pattern: ["pattern", "query"],
  url: ["url", "urls"],
  uri: ["url"],
  link: ["url"],
  to: ["to", "recipients"],
  recipient: ["to", "recipients"],
  recipients: ["to", "recipients"],
  subject: ["subject", "title"],
  title: ["title", "subject"],
  message: ["message", "body", "text"],
  body: ["body", "message", "text"],
  timeout: ["timeout", "timeout_ms"],
  timeoutms: ["timeout_ms", "timeout"],
  limit: ["limit", "max_results", "head_limit"],
  maxresults: ["max_results", "limit"],
  offset: ["offset"],
  startline: ["offset"],
};

export type CodeToolResolution = {
  /** The real tool the call runs as. */
  name: string;
  /** How it was found: the exact name, the same name in another case, or another harness's name for it. */
  via: "exact" | "case" | "alias";
};

/** The real tool a called name means, when that is unambiguous; otherwise nothing. */
export const resolveCodeToolName = (
  called: string,
  available: ReadonlySet<string>,
): CodeToolResolution | undefined => {
  if (available.has(called)) return { name: called, via: "exact" };
  const wanted = comparable(called);
  if (!wanted) return undefined;
  const sameName = [...available].filter((name) => comparable(name) === wanted);
  if (sameName.length === 1) return { name: sameName[0]!, via: "case" };
  // Namespaced guesses: `default_api.Bash` arrives as one key in some runtimes, `mcp__stella__Read` from Claude Code.
  const tail = called.split(/[.:/]|__/).filter(Boolean).at(-1);
  if (tail && tail !== called) {
    const resolved = resolveCodeToolName(tail, available);
    if (resolved) return { name: resolved.name, via: resolved.via === "exact" ? "case" : resolved.via };
  }
  const alias = Object.hasOwn(TOOL_NAME_ALIASES, wanted)
    ? TOOL_NAME_ALIASES[wanted]?.find((name) => name.startsWith("$") || available.has(name))
    : undefined;
  return alias ? { name: alias, via: "alias" } : undefined;
};

/**
 * Other harnesses' names (compared without case or punctuation) for the tools `available` has, so a runtime
 * that can't call back for each guess (the cloud sandbox) still runs `tools.read_file(...)` as `tools.Read(...)`.
 */
export const codeToolAliasMap = (available: ReadonlySet<string>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(TOOL_NAME_ALIASES).flatMap(([guess, names]) => {
      const name = names.find((candidate) => available.has(candidate));
      return name && !available.has(guess) ? [[guess, name]] : [];
    }),
  );

const editDistance = (left: string, right: string): number => {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++) {
      current[j] = Math.min(
        current[j - 1]! + 1,
        previous[j]! + 1,
        previous[j - 1]! + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length]!;
};

/** Real tools nearest to a name that matched none, best first. */
export const closestCodeTools = (called: string, available: Iterable<string>, limit = 3): string[] => {
  const wanted = comparable(called);
  const words = called.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 2);
  return [...available]
    .map((name) => {
      const candidate = comparable(name);
      const shared = words.filter((word) => candidate.includes(word)).length;
      const distance =
        candidate === wanted
          ? 0
          : wanted && candidate && (candidate.includes(wanted) || wanted.includes(candidate))
            ? 1
            : editDistance(candidate, wanted) + 1 - shared * 2;
      return { name, distance };
    })
    .filter(({ distance }) => distance <= Math.max(3, Math.ceil(wanted.length / 2)))
    .sort((left, right) => left.distance - right.distance || left.name.localeCompare(right.name))
    .slice(0, limit)
    .map(({ name }) => name);
};

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export const codeToolAccess = (name: string): string =>
  IDENTIFIER_RE.test(name) ? `tools.${name}` : `tools[${JSON.stringify(name)}]`;

type Schema = Record<string, unknown> | undefined;

/**
 * Tools the agent harness offers as tools of their own on models that keep today's split: a call to one inside
 * `code` there means the model should call it directly, not a different tool with a similar name.
 */
const HARNESS_DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "Bash",
  "exec_command",
  "write_stdin",
  "Read",
  "Write",
  "Edit",
  "apply_patch",
  "Grep",
]);

/** The error for a harness tool called inside `code` where it isn't callable there, or undefined for any other name. */
export const directCodeToolMessage = (called: string, available: ReadonlySet<string>): string | undefined => {
  const direct = resolveCodeToolName(called, HARNESS_DIRECT_TOOLS);
  if (!direct || available.has(direct.name)) return undefined;
  const shell = available.has("Bash") ? " Inside code, tools.Bash can do the same with a shell command." : "";
  return `${codeToolAccess(called)} isn't callable inside code here: ${direct.name} is one of your own tools, so call it directly, outside code.${shell}`;
};

/** An unknown name's error: the nearest real tool with its signature, then every callable name. */
export const unknownCodeToolMessage = (
  called: string,
  available: readonly string[],
  parameters: (name: string) => Schema,
): string => {
  const close = closestCodeTools(called, available);
  const lines = [`${codeToolAccess(called)} doesn't exist.`];
  if (close.length > 0) {
    lines.push(
      `Closest: ${close
        .map((name) => renderToolSignature({ name, ...(parameters(name) ? { parameters: parameters(name) } : {}) }))
        .join("; ")}.`,
    );
  }
  const sorted = [...available].sort();
  lines.push(
    sorted.length <= 40
      ? `Callable: ${sorted.map(codeToolAccess).join(", ")}. Each takes one object argument.`
      : `${sorted.length} tools are callable; await tools.$search({ query }) finds one by what it does.`,
  );
  return lines.join(" ");
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const schemaProperties = (schema: Schema): Record<string, Record<string, unknown>> => {
  const out = Object.create(null) as Record<string, Record<string, unknown>>;
  const properties = record(schema?.properties);
  if (!properties) return out;
  for (const [key, value] of Object.entries(properties)) {
    const prop = record(value);
    if (prop) out[key] = prop;
  }
  return out;
};

const requiredOf = (schema: Schema): string[] =>
  Array.isArray(schema?.required) ? schema.required.filter((key): key is string => typeof key === "string") : [];

const typesOf = (property: Record<string, unknown>): string[] => {
  const type = property.type;
  if (typeof type === "string") return [type];
  if (Array.isArray(type)) return type.filter((entry): entry is string => typeof entry === "string");
  const variants = Array.isArray(property.anyOf) ? property.anyOf : Array.isArray(property.oneOf) ? property.oneOf : [];
  return variants.flatMap((variant) => (record(variant) ? typesOf(record(variant)!) : []));
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

type CachedSchemaInfo = {
  properties: Record<string, Record<string, unknown>>;
  names: string[];
  required: string[];
  requiredSet: ReadonlySet<string>;
  typesByProp: Map<string, string[]>;
};

const schemaInfoCache = new WeakMap<object, CachedSchemaInfo>();

const getSchemaInfo = (schema: Schema): CachedSchemaInfo | undefined => {
  if (!schema) return undefined;
  let info = schemaInfoCache.get(schema);
  if (info) return info;
  const properties = schemaProperties(schema);
  const names = Object.keys(properties);
  const required = requiredOf(schema);
  const requiredSet = new Set(required);
  const typesByProp = new Map<string, string[]>();
  for (const name of names) {
    typesByProp.set(name, typesOf(properties[name]!));
  }
  info = { properties, names, required, requiredSet, typesByProp };
  schemaInfoCache.set(schema, info);
  return info;
};

const coerceWithTypes = (value: unknown, types: readonly string[]): unknown => {
  if (typeof value !== "string" || types.length === 0 || types.includes("string")) {
    if (Array.isArray(value) && types.includes("string") && !types.includes("array") && value.every((v) => typeof v === "string")) {
      return value.join(" ");
    }
    if (typeof value === "string" && types.includes("array") && !types.includes("string")) return [value];
    return value;
  }
  const trimmed = value.trim();
  if ((types.includes("number") || types.includes("integer")) && /^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (types.includes("boolean") && (trimmed === "true" || trimmed === "false")) return trimmed === "true";
  if ((types.includes("object") || types.includes("array")) && /^[[{]/.test(trimmed)) {
    const parsed = parseJson(trimmed);
    if (parsed !== undefined) return parsed;
  }
  if (types.includes("array")) return [value];
  return value;
};

export type CodeArgsRepair = { args: Record<string, unknown>; repairs: string[] };

const EMPTY_REPAIRS: string[] = [];

/**
 * Arguments as the tool's schema reads them, when the call's intent is unambiguous: a single string for the one
 * field it can fill, a JSON string for an object, another harness's parameter names, and strings for numbers or
 * booleans. Anything else passes through for the tool's own validation.
 */
export const repairCodeToolArgs = (schema: Schema, input: Record<string, unknown>): CodeArgsRepair => {
  const info = getSchemaInfo(schema);
  if (!info || info.names.length === 0) {
    if (!(CODE_POSITIONAL_ARG_KEY in input)) {
      return { args: input, repairs: EMPTY_REPAIRS };
    }
  }
  // Fast path: well-formed args with no positional key, no unknown keys, no nulls, and no coercions needed.
  if (info && info.names.length > 0 && !Object.hasOwn(input, CODE_POSITIONAL_ARG_KEY)) {
    let needsSlowPath = false;
    for (const key in input) {
      if (!Object.hasOwn(input, key)) continue;
      const types = info.typesByProp.get(key);
      if (types === undefined) {
        needsSlowPath = true;
        break;
      }
      const value = input[key];
      if (value === null && !info.requiredSet.has(key)) {
        needsSlowPath = true;
        break;
      }
      if (typeof value === "string") {
        if (types.length > 0 && !types.includes("string")) {
          needsSlowPath = true;
          break;
        }
      } else if (Array.isArray(value) && types.includes("string") && !types.includes("array")) {
        needsSlowPath = true;
        break;
      }
    }
    if (!needsSlowPath) {
      return { args: input, repairs: EMPTY_REPAIRS };
    }
  }

  const repairs: string[] = [];
  const properties = info ? info.properties : (Object.create(null) as Record<string, Record<string, unknown>>);
  const names = info ? info.names : [];
  const required = info ? info.required : [];
  let args: Record<string, unknown> = { ...input };

  if (Object.hasOwn(args, CODE_POSITIONAL_ARG_KEY)) {
    const positional = args[CODE_POSITIONAL_ARG_KEY];
    delete args[CODE_POSITIONAL_ARG_KEY];
    const parsed = typeof positional === "string" && /^\s*\{/.test(positional) ? record(parseJson(positional)) : record(positional);
    if (parsed) {
      args = { ...parsed, ...args };
      repairs.push("object passed as JSON text");
    } else {
      const stringFields = names.filter((name) => (info?.typesByProp.get(name) ?? typesOf(properties[name]!)).includes("string"));
      const target =
        required.filter((name) => stringFields.includes(name)).length === 1
          ? required.find((name) => stringFields.includes(name))
          : stringFields.length === 1
            ? stringFields[0]
            : undefined;
      if (target !== undefined && !Object.hasOwn(args, target)) {
        args[target] = positional;
        repairs.push(`positional argument → ${target}`);
      } else {
        args[CODE_POSITIONAL_ARG_KEY] = positional;
      }
    }
  }
  if (names.length === 0) return { args, repairs };

  for (const key of Object.keys(args)) {
    if (Object.hasOwn(properties, key) || key === CODE_POSITIONAL_ARG_KEY) continue;
    const wanted = comparable(key);
    const exact = names.filter((name) => comparable(name) === wanted);
    const target =
      exact.length === 1
        ? exact[0]
        : Object.hasOwn(PARAM_ALIASES, wanted)
          ? PARAM_ALIASES[wanted]?.find((name) => Object.hasOwn(properties, name) && !Object.hasOwn(args, name))
          : undefined;
    if (target !== undefined && !Object.hasOwn(args, target)) {
      args[target] = args[key];
      delete args[key];
      repairs.push(`${key} → ${target}`);
    }
  }
  const missing = required.filter((name) => !Object.hasOwn(args, name));
  const unknown = Object.keys(args).filter((key) => !Object.hasOwn(properties, key));
  if (missing.length === 1 && unknown.length === 1) {
    const [target] = missing;
    const [key] = unknown;
    args[target!] = args[key!];
    delete args[key!];
    repairs.push(`${key} → ${target}`);
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) continue;
    const property = properties[key]!;
    if (value === null && !info?.requiredSet.has(key)) {
      delete args[key];
      continue;
    }
    const types = info?.typesByProp.get(key) ?? typesOf(property);
    const next = coerceWithTypes(value, types);
    if (next !== value) {
      args[key] = next;
      repairs.push(`${key} as ${types.join("|")}`);
    }
  }
  return { args, repairs };
};

const placeholder = (property: Record<string, unknown>): string => {
  if (Array.isArray(property.enum) && property.enum.length > 0) return JSON.stringify(property.enum[0]);
  const [type] = typesOf(property);
  switch (type) {
    case "number":
    case "integer":
      return "1";
    case "boolean":
      return "true";
    case "array":
      return "[…]";
    case "object":
      return "{…}";
    default:
      return '"…"';
  }
};

/** A tool's signature and a minimal call with its required fields. */
export const codeToolUsage = (name: string, schema: Schema): string => {
  const properties = schemaProperties(schema);
  const required = requiredOf(schema);
  const example = `${codeToolAccess(name)}({ ${required
    .map((key) => `${IDENTIFIER_RE.test(key) ? key : JSON.stringify(key)}: ${properties[key] ? placeholder(properties[key]!) : '"…"'}`)
    .join(", ")} })`;
  return `Expected ${codeToolAccess(name)}(input: ${schemaToTs(schema)}). Example: await ${example}`;
};

/** A failed call's error with what the tool takes, when the failure was about its arguments. */
export const teachArgumentError = (name: string, schema: Schema, message: string): string =>
  /validation failed|invalid arg|required|must be|expected|missing|unknown (field|key|property)/i.test(message) &&
  !message.includes(`Expected ${codeToolAccess(name)}(`)
    ? `${message}\n\n${codeToolUsage(name, schema)}`
    : message;

const GLOBAL_HINTS: Readonly<Record<string, string>> = {
  print: "print isn't a function here: use console.log(...) or end the cell with the value to return it.",
  fs: "Load node:fs first: const fs = require('node:fs').",
  path: "Load node:path first: const path = require('node:path').",
  exit: "End the cell with a value (or return) instead of exit().",
};

/**
 * A hint for an error a cell threw on its own (a bare ReferenceError or TypeError), which otherwise gets a blind
 * retry. Tool names used as globals point at `tools.<name>`.
 */
export const codeRuntimeErrorHint = (
  message: string,
  available: ReadonlySet<string>,
  code = "",
): string | undefined => {
  // The REPL renders a cell's error as "Uncaught ReferenceError: x is not defined" and its stack; the first line says it.
  const line = message
    .replace(/^\s*Uncaught\s*:?\s*/i, "")
    .replace(/^(?:Error \[)?\w*Error\]?:\s*/, "")
    .split("\n")[0]!
    .trim();
  const notDefined = /^(\S+) is not defined\.?$/.exec(line)?.[1];
  if (notDefined) {
    if (Object.hasOwn(GLOBAL_HINTS, notDefined)) return GLOBAL_HINTS[notDefined];
    const tool = resolveCodeToolName(notDefined, available);
    if (tool) return `Tools are on the tools object: await ${codeToolAccess(tool.name)}({ … }).`;
    return undefined;
  }
  // V8: "Identifier 'x' has already been declared"; JavaScriptCore (Bun): "Cannot declare a const variable twice: 'x'."
  const redeclared = /Identifier '([^']+)' has already been declared|Cannot declare an? (?:const|let|class) variable twice: '([^']+)'/.exec(message);
  if (redeclared) {
    return `Cells share one scope and ${redeclared[1] ?? redeclared[2]} already exists from an earlier cell: reuse it, or pick a new name.`;
  }
  // JSON.parse on a tool's display text: Read and Bash return text for reading, not raw file or stdout.
  if (/is not valid JSON|Unexpected token .* in JSON|JSON Parse error|JSON\.parse/.test(message)) {
    return /tools\.(Read|Bash|exec_command)\b/.test(code)
      ? "tools.Read returns the file under a header with LINE#HASH prefixes, and tools.Bash puts its wall time and exit code before Output:, so neither is raw JSON. To parse a file, use require('node:fs').readFileSync(path, 'utf8')."
      : "That text isn't JSON. Log the first part of it, e.g. console.log(String(text).slice(0, 300)), before parsing.";
  }
  // A shell or Python script inside a template literal: its `${…}` is read as JavaScript interpolation.
  if (
    /Unexpected token|Invalid or unexpected token|Unexpected identifier|Unexpected string|Unexpected number|Unterminated template|Unexpected end of|missing \) after|Expected an? /.test(message) &&
    /`[^`]*\$\{[^`]*`/.test(code)
  ) {
    return "If this cell puts a shell or Python script in a template literal, `${` there starts JavaScript interpolation: write it as \\${, or save the script with tools.Write and run the file.";
  }
  // V8: "Cannot read properties of undefined"; JavaScriptCore: "undefined is not an object (evaluating 'x.y')".
  if (/is not a function|is not iterable|Cannot read properties of (undefined|null)|(?:undefined|null) is not an object/.test(message)) {
    return "A value isn't the shape this code assumed (often a tool result). Log it first, e.g. console.log(JSON.stringify(result).slice(0, 800)), then use the fields it really has.";
  }
  return undefined;
};

