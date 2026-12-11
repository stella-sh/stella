import {
  BACKGROUND_WORK_COMMAND_CHARS,
  BACKGROUND_WORK_COMMANDS_MAX,
  type AgentBackgroundWork,
} from "./code-wake-protocol.js";

export const SHELL_COMMAND_TOOL_NAME = "Bash";
/** A code-mode worker's `code`: run by the thread's code keeper in the container (`code-keeper.ts`). */
export const ATTACHED_CODE_TOOL_NAME = "code";
export const LEGACY_SHELL_COMMAND_TOOL_NAME = "exec_command";

export const isShellCommandToolName = (value: unknown): boolean =>
  value === SHELL_COMMAND_TOOL_NAME || value === LEGACY_SHELL_COMMAND_TOOL_NAME;

export const ATTACHED_TOOL_NAMES = [
  SHELL_COMMAND_TOOL_NAME,
  LEGACY_SHELL_COMMAND_TOOL_NAME,
  "write_stdin",
  "Read",
  "Write",
  "Edit",
  "Grep",
  "apply_patch",
  ATTACHED_CODE_TOOL_NAME,
] as const;

export type AttachedToolName = (typeof ATTACHED_TOOL_NAMES)[number];

const ATTACHED_TOOL_NAME_SET: ReadonlySet<string> = new Set(
  ATTACHED_TOOL_NAMES,
);

export const isAttachedToolName = (value: unknown): value is AttachedToolName =>
  typeof value === "string" && ATTACHED_TOOL_NAME_SET.has(value);

export const canonicalAttachedToolName = (toolName: string): string =>
  toolName === LEGACY_SHELL_COMMAND_TOOL_NAME
    ? SHELL_COMMAND_TOOL_NAME
    : toolName;

export const ATTACHED_TOOL_PROTOCOL_VERSION = 2;

export const ATTACHED_TOOL_ROOT = "/workspace/attached";

export type AttachedToolPaths = Readonly<{
  directory: string;
  socket: string;
  hostInput: string;
  request: string;
  result: string;
  daemonStderr: string;
  daemonPid: string;
}>;

const ATTACHED_TOOL_DIRECTORY =
  /^\/workspace\/attached\/[A-Za-z0-9._~-]{1,256}-[1-9][0-9]*$/u;

export const attachedToolPaths = (args: {
  turnId: string;
  attemptGeneration: number;
}): AttachedToolPaths => {
  if (
    !/^[A-Za-z0-9._~-]{1,256}$/u.test(args.turnId) ||
    !Number.isSafeInteger(args.attemptGeneration) ||
    args.attemptGeneration < 1
  ) {
    throw new TypeError("Attached tool identity must be exact.");
  }
  return attachedToolPathsForDirectory(
    `${ATTACHED_TOOL_ROOT}/${args.turnId}-${args.attemptGeneration}`,
  );
};

export const attachedToolPathsForDirectory = (
  directory: string,
): AttachedToolPaths => {
  if (!ATTACHED_TOOL_DIRECTORY.test(directory)) {
    throw new TypeError("Attached tool directory must be exact.");
  }
  return {
    directory,
    socket: `${directory}/tool-host.sock`,
    hostInput: `${directory}/host-input.json`,
    request: `${directory}/request.json`,
    result: `${directory}/result.json`,
    daemonStderr: `${directory}/daemon.stderr`,
    daemonPid: `${directory}/daemon.pid`,
  };
};

export type AttachedToolExchangePaths = Readonly<{
  request: string;
  result: string;
}>;

const ATTACHED_TOOL_EXCHANGE_ID = /^[A-Za-z0-9-]{8,64}$/u;

/**
 * One request/result pair per bridge exchange. Every call (and every control
 * frame) gets its own files inside the root-only daemon directory, so calls
 * that run at the same time can never read each other's request or result.
 * The shared `paths.request`/`paths.result` names are kept only for older
 * builders that still use them.
 */
export const attachedToolExchangePaths = (
  paths: AttachedToolPaths,
  exchangeId: string,
): AttachedToolExchangePaths => {
  if (!ATTACHED_TOOL_EXCHANGE_ID.test(exchangeId)) {
    throw new TypeError("Attached tool exchange id must be exact.");
  }
  return {
    request: `${paths.directory}/exchange-${exchangeId}.request.json`,
    result: `${paths.directory}/exchange-${exchangeId}.result.json`,
  };
};

/**
 * A response belongs to a request only when both its call id and the
 * fingerprint of the exact tool name + params match. Anything else is another
 * call's answer and must never be delivered as this call's result.
 */
export const attachedToolResponseMatches = (
  request: Pick<AttachedToolRequest, "toolCallId" | "fingerprint">,
  response: Pick<AttachedToolResponse, "toolCallId" | "fingerprint">,
): boolean =>
  response.toolCallId === request.toolCallId &&
  response.fingerprint === request.fingerprint;

export const ATTACHED_TOOL_REQUEST_MAX_BYTES = 1024 * 1024;

export const ATTACHED_TOOL_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const ATTACHED_TOOL_MAX_IMAGES = 8;
export const ATTACHED_TOOL_RESPONSE_MAX_BYTES = 48 * 1024 * 1024;

export const ATTACHED_TOOL_MAX_LINKED_PATHS = 512;
const MAX_LINKED_PATH_LENGTH = 4096;
export const ATTACHED_TOOL_MAX_DELIVERED_FILES = 512;

const MAX_ID_LENGTH = 256;
const MAX_ERROR_LENGTH = 8 * 1024;
const FINGERPRINT = /^[0-9a-f]{64}$/u;
const MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export type SerializedAuthorizedImage = Readonly<{
  data: string;
  mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  sourcePath: string;
}>;

export type SerializedAgentToolResult = Readonly<{
  outcome:
    | Readonly<{ kind: "ok"; text: string }>
    | Readonly<{ kind: "error"; message: string }>;
  details: unknown;
  authorizedImages: readonly SerializedAuthorizedImage[];
}>;

export type AttachedToolRequest = Readonly<{
  version: typeof ATTACHED_TOOL_PROTOCOL_VERSION;
  turnId: string;
  attemptGeneration: number;
  toolCallId: string;
  fingerprint: string;
  toolName: AttachedToolName;
  params: Readonly<Record<string, unknown>>;
  /**
   * Sent again after the agent's side restarted mid-call: answered from the call's record in this container (its
   * result, or "pending" while the earlier daemon still runs it), never by running it a second time.
   */
  resume?: true;
}>;

export type AttachedToolResponse =
  | Readonly<{
      version: typeof ATTACHED_TOOL_PROTOCOL_VERSION;
      status: "completed";
      toolCallId: string;
      fingerprint: string;
      result: SerializedAgentToolResult;
    }>
  | Readonly<{
      version: typeof ATTACHED_TOOL_PROTOCOL_VERSION;
      status: "pending";
      toolCallId: string;
      fingerprint: string;
    }>
  | Readonly<{
      version: typeof ATTACHED_TOOL_PROTOCOL_VERSION;
      status: "failed";
      toolCallId: string;
      fingerprint: string;
      error: string;
    }>;

export type AttachedToolControlRequest =
  | Readonly<{
      version: typeof ATTACHED_TOOL_PROTOCOL_VERSION;
      turnId: string;
      attemptGeneration: number;
      control: "boot_report";
    }>
  | Readonly<{
      version: typeof ATTACHED_TOOL_PROTOCOL_VERSION;
      turnId: string;
      attemptGeneration: number;
      control: "quiesce";
      linkedPaths: readonly string[];
    }>
  | Readonly<{
      // What background work the thread's code keeper still has (its wakers), for the run's end.
      version: typeof ATTACHED_TOOL_PROTOCOL_VERSION;
      turnId: string;
      attemptGeneration: number;
      control: "code_status";
    }>;

export type WorldSyncTiming = {
  pulls: number;
  pullMs: number;
  pullMaxMs: number;
  pushes: number;
  pushMs: number;
  pushMaxMs: number;
  helperStarts?: number;
};

const WORLD_SYNC_TIMING_KEYS = [
  "pulls",
  "pullMs",
  "pullMaxMs",
  "pushes",
  "pushMs",
  "pushMaxMs",
] as const;

const OPTIONAL_WORLD_SYNC_TIMING_KEYS = ["helperStarts"] as const;

const worldSyncTimingOf = (value: unknown): WorldSyncTiming => {
  const row = record(value, "worldSync");
  exactKeys(
    row,
    [...WORLD_SYNC_TIMING_KEYS, ...OPTIONAL_WORLD_SYNC_TIMING_KEYS],
    "worldSync",
  );
  const count = (entry: unknown): number => {
    if (!Number.isSafeInteger(entry) || (entry as number) < 0) {
      throw new AttachedToolProtocolError("worldSync");
    }
    return entry as number;
  };
  const timing = {} as WorldSyncTiming;
  for (const key of WORLD_SYNC_TIMING_KEYS) timing[key] = count(row[key]);
  for (const key of OPTIONAL_WORLD_SYNC_TIMING_KEYS) {
    if (row[key] !== undefined) timing[key] = count(row[key]);
  }
  return timing;
};

export type AttachedToolControlResponse =
  | Readonly<{
      version: typeof ATTACHED_TOOL_PROTOCOL_VERSION;
      status: "boot_report";
      notices: readonly string[];
    }>
  | Readonly<{
      version: typeof ATTACHED_TOOL_PROTOCOL_VERSION;
      status: "quiesced";
      deliveredFiles: readonly string[];
      worldSync?: WorldSyncTiming;
      /** Background work the code keeper carries on with after this run: it holds the container until it ends. */
      background?: AgentBackgroundWork;
    }>
  | Readonly<{
      version: typeof ATTACHED_TOOL_PROTOCOL_VERSION;
      status: "code_status";
      wakers: readonly string[];
    }>
  | Readonly<{
      // Quiesce stopped admitting calls and canceled the running ones, but
      // `running` of them had not settled in time, so nothing was synced back
      // and the workspace must not be kept or reused.
      version: typeof ATTACHED_TOOL_PROTOCOL_VERSION;
      status: "unsettled";
      running: number;
      error: string;
    }>
  | Readonly<{
      version: typeof ATTACHED_TOOL_PROTOCOL_VERSION;
      status: "failed";
      error: string;
    }>;

export class AttachedToolProtocolError extends Error {
  constructor(readonly field: string) {
    super(`Attached tool frame field ${field} is invalid.`);
    this.name = "AttachedToolProtocolError";
  }
}

const record = (value: unknown, field: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AttachedToolProtocolError(field);
  }
  return value as Record<string, unknown>;
};

const exactKeys = (
  value: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
): void => {
  const permitted = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!permitted.has(key)) throw new AttachedToolProtocolError(field);
  }
};

const boundedId = (value: unknown, field: string): string => {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_ID_LENGTH
  ) {
    throw new AttachedToolProtocolError(field);
  }
  return value;
};

const fingerprintOf = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !FINGERPRINT.test(value)) {
    throw new AttachedToolProtocolError(field);
  }
  return value;
};

const attemptGenerationOf = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new AttachedToolProtocolError("attemptGeneration");
  }
  return value as number;
};

const versionOf = (value: unknown): typeof ATTACHED_TOOL_PROTOCOL_VERSION => {
  if (value !== ATTACHED_TOOL_PROTOCOL_VERSION) {
    throw new AttachedToolProtocolError("version");
  }
  return ATTACHED_TOOL_PROTOCOL_VERSION;
};

const boundedError = (value: unknown, field: string): string => {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    new TextEncoder().encode(value).byteLength > MAX_ERROR_LENGTH
  ) {
    throw new AttachedToolProtocolError(field);
  }
  return value;
};

const boundedPaths = (
  value: unknown,
  field: string,
  maxEntries: number,
): readonly string[] => {
  if (
    !Array.isArray(value) ||
    value.length > maxEntries ||
    !value.every(
      (entry) =>
        typeof entry === "string" &&
        entry.length > 0 &&
        entry.length <= MAX_LINKED_PATH_LENGTH,
    )
  ) {
    throw new AttachedToolProtocolError(field);
  }
  return value as readonly string[];
};

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;

const authorizedImages = (
  value: unknown,
): readonly SerializedAuthorizedImage[] => {
  if (!Array.isArray(value) || value.length > ATTACHED_TOOL_MAX_IMAGES) {
    throw new AttachedToolProtocolError("authorizedImages");
  }
  return value.map((entry) => {
    const row = record(entry, "authorizedImages");
    exactKeys(row, ["data", "mimeType", "sourcePath"], "authorizedImages");
    if (
      typeof row.data !== "string" ||
      row.data.length % 4 !== 0 ||
      !BASE64.test(row.data) ||
      row.data.length > ATTACHED_TOOL_IMAGE_MAX_BYTES ||
      typeof row.mimeType !== "string" ||
      !MIME_TYPES.has(row.mimeType) ||
      typeof row.sourcePath !== "string" ||
      row.sourcePath.length === 0 ||
      row.sourcePath.length > 4096
    ) {
      throw new AttachedToolProtocolError("authorizedImages");
    }
    return {
      data: row.data,
      mimeType: row.mimeType as SerializedAuthorizedImage["mimeType"],
      sourcePath: row.sourcePath,
    };
  });
};

export const parseSerializedAgentToolResult = (
  value: unknown,
): SerializedAgentToolResult => {
  const row = record(value, "result");
  exactKeys(row, ["outcome", "details", "authorizedImages"], "result");
  const outcomeRow = record(row.outcome, "outcome");
  let outcome: SerializedAgentToolResult["outcome"];
  if (outcomeRow.kind === "ok") {
    exactKeys(outcomeRow, ["kind", "text"], "outcome");
    if (typeof outcomeRow.text !== "string") {
      throw new AttachedToolProtocolError("outcome");
    }
    outcome = { kind: "ok", text: outcomeRow.text };
  } else if (outcomeRow.kind === "error") {
    exactKeys(outcomeRow, ["kind", "message"], "outcome");
    outcome = {
      kind: "error",
      message: boundedError(outcomeRow.message, "outcome"),
    };
  } else {
    throw new AttachedToolProtocolError("outcome");
  }
  return {
    outcome,
    details: row.details ?? null,
    authorizedImages: authorizedImages(row.authorizedImages),
  };
};

export const parseAttachedToolRequest = (
  value: unknown,
): AttachedToolRequest => {
  const row = record(value, "request");
  exactKeys(
    row,
    [
      "version",
      "turnId",
      "attemptGeneration",
      "toolCallId",
      "fingerprint",
      "toolName",
      "params",
      "resume",
    ],
    "request",
  );
  if (row.resume !== undefined && row.resume !== true) {
    throw new AttachedToolProtocolError("resume");
  }
  if (!isAttachedToolName(row.toolName)) {
    throw new AttachedToolProtocolError("toolName");
  }
  return {
    version: versionOf(row.version),
    turnId: boundedId(row.turnId, "turnId"),
    attemptGeneration: attemptGenerationOf(row.attemptGeneration),
    toolCallId: boundedId(row.toolCallId, "toolCallId"),
    fingerprint: fingerprintOf(row.fingerprint, "fingerprint"),
    toolName: row.toolName,
    params: record(row.params, "params"),
    ...(row.resume === true ? { resume: true as const } : {}),
  };
};

export const parseAttachedToolResponse = (
  value: unknown,
): AttachedToolResponse => {
  const row = record(value, "response");
  const version = versionOf(row.version);
  const toolCallId = boundedId(row.toolCallId, "toolCallId");
  const fingerprint = fingerprintOf(row.fingerprint, "fingerprint");
  if (row.status === "completed") {
    exactKeys(
      row,
      ["version", "status", "toolCallId", "fingerprint", "result"],
      "response",
    );
    return {
      version,
      status: "completed",
      toolCallId,
      fingerprint,
      result: parseSerializedAgentToolResult(row.result),
    };
  }
  if (row.status === "pending") {
    exactKeys(
      row,
      ["version", "status", "toolCallId", "fingerprint"],
      "response",
    );
    return { version, status: "pending", toolCallId, fingerprint };
  }
  if (row.status === "failed") {
    exactKeys(
      row,
      ["version", "status", "toolCallId", "fingerprint", "error"],
      "response",
    );
    return {
      version,
      status: "failed",
      toolCallId,
      fingerprint,
      error: boundedError(row.error, "error"),
    };
  }
  throw new AttachedToolProtocolError("status");
};

export const parseAttachedToolControlRequest = (
  value: unknown,
): AttachedToolControlRequest => {
  const row = record(value, "control");
  if (row.control === "boot_report") {
    exactKeys(
      row,
      ["version", "turnId", "attemptGeneration", "control"],
      "control",
    );
    return {
      version: versionOf(row.version),
      turnId: boundedId(row.turnId, "turnId"),
      attemptGeneration: attemptGenerationOf(row.attemptGeneration),
      control: "boot_report",
    };
  }
  if (row.control === "code_status") {
    exactKeys(
      row,
      ["version", "turnId", "attemptGeneration", "control"],
      "control",
    );
    return {
      version: versionOf(row.version),
      turnId: boundedId(row.turnId, "turnId"),
      attemptGeneration: attemptGenerationOf(row.attemptGeneration),
      control: "code_status",
    };
  }
  if (row.control === "quiesce") {
    exactKeys(
      row,
      ["version", "turnId", "attemptGeneration", "control", "linkedPaths"],
      "control",
    );
    return {
      version: versionOf(row.version),
      turnId: boundedId(row.turnId, "turnId"),
      attemptGeneration: attemptGenerationOf(row.attemptGeneration),
      control: "quiesce",
      linkedPaths: boundedPaths(
        row.linkedPaths,
        "linkedPaths",
        ATTACHED_TOOL_MAX_LINKED_PATHS,
      ),
    };
  }
  throw new AttachedToolProtocolError("control");
};

export const parseAttachedToolControlResponse = (
  value: unknown,
): AttachedToolControlResponse => {
  const row = record(value, "control");
  const version = versionOf(row.version);
  if (row.status === "boot_report") {
    exactKeys(row, ["version", "status", "notices"], "control");
    if (
      !Array.isArray(row.notices) ||
      row.notices.length > 256 ||
      !row.notices.every(
        (notice) => typeof notice === "string" && notice.length <= 4096,
      )
    ) {
      throw new AttachedToolProtocolError("notices");
    }
    return { version, status: "boot_report", notices: row.notices };
  }
  if (row.status === "quiesced") {
    exactKeys(
      row,
      ["version", "status", "deliveredFiles", "worldSync", "background"],
      "control",
    );
    return {
      version,
      status: "quiesced",
      deliveredFiles: boundedPaths(
        row.deliveredFiles,
        "deliveredFiles",
        ATTACHED_TOOL_MAX_DELIVERED_FILES,
      ),
      ...(row.worldSync === undefined
        ? {}
        : { worldSync: worldSyncTimingOf(row.worldSync) }),
      ...(row.background === undefined
        ? {}
        : { background: backgroundWorkOf(row.background) }),
    };
  }
  if (row.status === "code_status") {
    exactKeys(row, ["version", "status", "wakers"], "control");
    return {
      version,
      status: "code_status",
      wakers: boundedStrings(row.wakers, "wakers", 64, 512),
    };
  }
  if (row.status === "unsettled") {
    exactKeys(row, ["version", "status", "running", "error"], "control");
    if (!Number.isSafeInteger(row.running) || (row.running as number) < 1) {
      throw new AttachedToolProtocolError("running");
    }
    return {
      version,
      status: "unsettled",
      running: row.running as number,
      error: boundedError(row.error, "error"),
    };
  }
  if (row.status === "failed") {
    exactKeys(row, ["version", "status", "error"], "control");
    return {
      version,
      status: "failed",
      error: boundedError(row.error, "error"),
    };
  }
  throw new AttachedToolProtocolError("status");
};

const boundedStrings = (
  value: unknown,
  field: string,
  maxEntries: number,
  maxLength: number,
): string[] => {
  if (
    !Array.isArray(value) ||
    value.length > maxEntries ||
    !value.every(
      (entry) => typeof entry === "string" && entry.length <= maxLength,
    )
  ) {
    throw new AttachedToolProtocolError(field);
  }
  return [...(value as string[])];
};

const backgroundWorkOf = (value: unknown): AgentBackgroundWork => {
  const row = record(value, "background");
  exactKeys(
    row,
    ["running", "commands", "restartEventId", "incarnation", "revision"],
    "background",
  );
  if (!Number.isSafeInteger(row.running) || (row.running as number) < 1) {
    throw new AttachedToolProtocolError("background");
  }
  if (!Number.isSafeInteger(row.revision) || (row.revision as number) < 0) {
    throw new AttachedToolProtocolError("background");
  }
  return {
    running: row.running as number,
    commands: boundedStrings(
      row.commands,
      "background",
      BACKGROUND_WORK_COMMANDS_MAX,
      BACKGROUND_WORK_COMMAND_CHARS,
    ),
    restartEventId: boundedId(row.restartEventId, "background"),
    incarnation: boundedId(row.incarnation, "background"),
    revision: row.revision as number,
  };
};

/**
 * The route a Pi worker's code keeper reaches its conversation through (the turn broker serves it in the Pi
 * conversation): the agent tools a cell calls (`tools.send_message(...)`, run as nested calls of that code call) and
 * the conversation's own tools (`op: "list"` names them; the keeper offers them as `tools.<name>`).
 */
export const PI_AGENT_TOOL_PATH = "/api/cloud/agent-tool";

export type PiRemoteToolSpec = Readonly<{
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}>;

export type PiAgentToolRequest =
  | Readonly<{ turnId: string; op: "list" }>
  | Readonly<{
      turnId: string;
      op: "call";
      /** `agent`: an agent tool, run as a nested call of the code call `callId`; `remote`: one of the listed tools. */
      kind: "agent" | "remote";
      callId: string;
      name: string;
      args: Record<string, unknown>;
    }>;

export type PiAgentToolResponse =
  | Readonly<{ ok: true; tools: readonly PiRemoteToolSpec[] }>
  | Readonly<{ ok: true; text: string; isError: boolean }>
  | Readonly<{ ok: false; error: string }>;

export const attachedToolFingerprint = async (args: {
  toolName: AttachedToolName;
  params: Readonly<Record<string, unknown>>;
}): Promise<string> => {
  const canonical = JSON.stringify([
    ATTACHED_TOOL_PROTOCOL_VERSION,
    args.toolName,
    canonicalize(args.params),
  ]);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
};

const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entry]) => [key, canonicalize(entry)]),
  );
};

export const encodeAttachedToolFrame = (frame: unknown): string => {
  const text = JSON.stringify(frame);
  if (
    new TextEncoder().encode(text).byteLength > ATTACHED_TOOL_RESPONSE_MAX_BYTES
  ) {
    throw new AttachedToolProtocolError("frame");
  }
  return text;
};

export const decodeAttachedToolFrame = (
  text: string,
  maxBytes: number,
): unknown => {
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new AttachedToolProtocolError("frame");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AttachedToolProtocolError("frame");
  }
};
