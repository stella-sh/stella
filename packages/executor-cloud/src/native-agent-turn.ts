import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { markTurnStep } from "./turn-timing.js";
import * as Effect from "effect/Effect";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type {
  AgentModelReasoningEffort,
  CloudExecutionSelection,
} from "@stella/contracts/agent-engine";
import { normalizeReasoningEffortLevel } from "@stella/contracts/reasoning-effort";
import {
  claudeModelFamilyOf,
  claudeModelLimitFamilyOf,
  claudeModelLimitStandInText,
  CLAUDE_MODEL_LIMIT_CONTINUE,
  claudeRejectedRateLimitOf,
  claudeUsageLimitOf,
} from "@stella/contracts/claude-usage-limit";
import {
  CLAUDE_FABLE_CREDITS_NOTICE,
  CLAUDE_PROFILE_FRESH_MS,
  CLAUDE_FABLE_CREDITS_STAND_IN,
  claudeFableUsesCredits,
  isClaudeBestModel,
  isClaudeFableModel,
} from "@stella/contracts/claude-plan";
import {
  CLAUDE_CODE_PLAIN_TOOL_NAMES_ENV,
  CLAUDE_CODE_STELLA_SERVER_NAME,
} from "@stella/contracts/claude-code-tool-names";
import {
  CLOUD_ADOPTED_SESSION_DIR,
  CLOUD_CLAUDE_ACCOUNTS_ROOT,
  cloudNativeStateRoot,
  isCloudClaudeAccountKey,
  parseCloudModelSwitch,
  type CloudModelSwitch,
  type CloudClaudeAccountRef,
} from "@stella/contracts/cloud-native-state";
import { isClaudeSessionId } from "@stella/contracts/backend/claude-sessions";
import { CLAUDE_CODE_ORCHESTRATOR_AUTO_COMPACT_WINDOW } from "@stella/contracts/context-handoff";
import {
  CLAUDE_LOGIN_RENEWED_CONTINUE,
  cloudClaudeLoginEndedText,
  isClaudeLoginFailureText,
  readStoredClaudeLogin,
} from "@stella/contracts/claude-login";
import {
  claudeCliCanResume,
  claudeCliResumesAtMessage,
  claudeCliVersion,
  claudeSessionProjectDir,
  resolveClaudeWorkingFolder,
  correctClaudeStepCutsInFile,
  stripClaudeThinkingFromSessionFile,
} from "@stella/runtime/kernel/integrations/claude-code-session-files.js";
import {
  CLOUD_CLI_SESSION_LOST_MARK,
  type CloudCliTurnRole,
} from "@stella/contracts/cloud-orchestrator-cli";
import type { AgentMessage } from "@stella/runtime/kernel/agent-core/types.js";
import { isolateToolProcessLaunch } from "@stella/runtime/kernel/tools/process-isolation.js";
import type { ToolProcessIdentity } from "@stella/runtime/kernel/tools/types.js";
import {
  backgroundTaskListOf,
  buildClaudeCodeInterruptRequest,
  CLAUDE_CODE_AGENT_AUTO_COMPACT_WINDOW,
  CLAUDE_CODE_LONG_RUN_ENV,
  claudeCodeNativeToolMatcher,
  ClaudeCodeCompactionLoopError,
  getClaudeCodeStatusChangeFromStreamEvent,
  isClaudeCodeApiErrorMessage,
  isClaudeCodeVisibleOutputNudge,
  isRejectedThinkingSignatureError,
  MAX_STALLED_COMPACTIONS,
} from "@stella/runtime/kernel/integrations/claude-code-session-runtime.js";
import { resolveExternalCliPath } from "@stella/node-shared/integrations/external-cli-resolution.js";
import { firstFableCreditsNotice, readCloudClaudePlan, readCloudModelLimits } from "./claude-model-limits.js";
import { prepareCloudClaudeCli } from "./claude-cli.js";
import { openCloudClaudeLoginSync, type CloudClaudeLoginPost, type CloudClaudeLoginSync } from "./claude-login-sync.js";
import {
  CLOUD_HOST_STATE,
  CLOUD_TOOL_PROCESS_IDENTITY,
} from "./cloud-process-isolation.js";
import {
  prepareClaudeSandbox,
  probeClaudeSandbox,
  restoreNativeStateOwner,
  sandboxedClaudeLaunch,
} from "./claude-sandbox.js";
import {
  SANDBOX_FINGERPRINTS_ENV,
  SANDBOX_FINGERPRINTS_FILE,
} from "./secure-value-fingerprints.js";
import { CLOUD_TOOL_HOME, toolStateEnvironment } from "@stella/contracts/cloud-tool-home";
import { WORLD_ROOT } from "./workspace-paths.js";
import {
  parseAuthoritativeAgentHistory,
  type AgentHistoryRow,
} from "./agent-history.js";
import { pruneAgentHistory } from "./prune-history.js";
import { createNativeTranscript } from "./native-transcript.js";
import type { ClaudePlanMeter } from "@stella/runtime/kernel/integrations/claude-plan-usage.js";
import { claudeCodeTranscript } from "@stella/runtime/kernel/integrations/claude-code-transcript.js";
import { CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT_MS } from "@stella/runtime/kernel/integrations/claude-code-mcp-timeouts.js";
import { CLAUDE_CODE_GUARDED_SHELL_TOOLS } from "@stella/runtime/kernel/integrations/claude-code-output-redaction.js";
import {
  assertFreshNativeState,
  assertNativeState,
  sealNativeState,
  type NativeStateAttestation,
} from "./native-state-integrity.js";
import type { AgentInbox, InboxMessage } from "./agent-inbox.js";
import type { CloudAgentHandoff } from "./cloud-agent-handoff.js";
import { isContextHandoffText } from "@stella/contracts/context-handoff";
import { wrapSystemReminder } from "@stella/contracts/system-reminders";
import {
  claudeKeeperPrewarmMarkerPath,
  claudeKeeperSocketPath,
  type ClaudeKeeperClient,
} from "./claude-keeper-client.js";
import type { ClaudeKeeperState } from "./claude-keeper-protocol.js";
import type { ClaudeCodeToolMcpHost } from "@stella/runtime/kernel/integrations/claude-code-tool-mcp-host.js";
import { NATIVE_STATE_ATTESTATION_FILE } from "./native-state-integrity.js";
import {
  createNativeTurnCancellation,
  type NativeTurnCancellation,
} from "./turn-cancellation.js";

export type NativeAgentTurnResult = {
  finalText: string;
  error?: string;
  usage: { inputTokens: number; outputTokens: number; llmCalls: number };
  modelLimitOffer?: { choice: CloudModelSwitch; promptAccepted: boolean };
  messages: AgentMessage[];
  nativeStateCheckpoint?: Pick<
    NativeStateAttestation,
    "engine" | "sessionId" | "cursor" | "tree" | "mac"
  >;
};

type NativeCliTurnResult = Omit<
  NativeAgentTurnResult,
  "messages" | "nativeStateCheckpoint"
> & {
  sessionId: string;
  steered: string[];
  kept?: KeptClaude;
  handedOff?: true;
  promptReplayed?: true;
};

const mergeClaudeAttempts = (before: NativeCliTurnResult, after: NativeCliTurnResult): NativeCliTurnResult => ({
  ...after,
  usage: {
    inputTokens: before.usage.inputTokens + after.usage.inputTokens,
    outputTokens: before.usage.outputTokens + after.usage.outputTokens,
    llmCalls: before.usage.llmCalls + after.usage.llmCalls,
  },
  steered: [...before.steered, ...after.steered],
});

type KeptClaude = {
  release: (mac: string) => Promise<void>;
  discard: () => Promise<void>;
};

export type CloudClaudeKeeperInput = {
  client: ClaudeKeeperClient | Promise<ClaudeKeeperClient | undefined>;
  toolCatalogHash: string;
};

const INBOX_POLL_MS = 500;
const MAX_LOGIN_REFUSALS = 3;
const LOGIN_REFUSALS_RESET_MS = 5 * 60_000;

const streamJsonUserMessage = (
  sessionId: string,
  text: string,
  uuid?: string,
): string =>
  JSON.stringify({
    type: "user",
    session_id: sessionId,
    message: { role: "user", content: text },
    parent_tool_use_id: null,
    ...(uuid ? { uuid } : {}),
  });

type NativeEvent = (kind: string, payload: unknown) => void;

export const CLOUD_CLAUDE_MCP_SERVER_NAME = CLAUDE_CODE_STELLA_SERVER_NAME;

export type CloudClaudeToolHost = Pick<
  ClaudeCodeToolMcpHost,
  "openControlChannel" | "claudeToolNames" | "waitForClientReady"
>;

export type CloudClaudeQuietEnd = {
  done: () => boolean;
  nudge: (live: boolean) => Promise<string | undefined> | string | undefined;
};

const CLOUD_CLAUDE_BACKGROUND_HOLD_LIMIT_MS = 11 * 60_000;

const CLOUD_CLAUDE_TOOL_CATALOG_TIMEOUT_MS = 40_000;

export const cloudNativeStateRootForThread = (threadId: string): string =>
  cloudNativeStateRoot(createHash("sha256").update(threadId).digest("hex"));
const EMPTY_NATIVE_HISTORY_CURSOR = "v1:empty";

const historyCursor = (value: {
  turnId: string;
  role: string;
  payloadJson: string;
}): string =>
  `v1:${createHash("sha256")
    .update(
      JSON.stringify({
        turnId: value.turnId,
        role: value.role,
        payloadJson: value.payloadJson,
      }),
    )
    .digest("hex")}`;

export const nativeHistoryCursorFromRows = (
  rows: Array<{ turnId: string; role: string; payloadJson: string }>,
): string => {
  const last = rows.at(-1);
  return last ? historyCursor(last) : EMPTY_NATIVE_HISTORY_CURSOR;
};

export const nativeHistoryCursorFromMessages = (
  turnId: string,
  messages: AgentMessage[],
): string => {
  const last = messages.at(-1) as { role?: unknown } | undefined;
  if (!last || typeof last.role !== "string") {
    throw new Error("Native agent produced no canonical history cursor.");
  }
  return historyCursor({
    turnId,
    role: last.role,
    payloadJson: JSON.stringify(last),
  });
};

export const buildNativeSessionRecoveryPrompt = (args: {
  history: AgentHistoryRow[];
  expectedCursor: string;
  prompt: string;
}): string => {
  const messages = parseAuthoritativeAgentHistory(args.history);
  if (nativeHistoryCursorFromRows(args.history) !== args.expectedCursor) {
    throw new Error(
      "Native session recovery history does not match the canonical cursor.",
    );
  }
  if (messages.length === 0) return args.prompt;
  const context = pruneAgentHistory(messages);
  if (context.length === 0) {
    throw new Error("Native session recovery history exceeds the context budget.");
  }
  return [
    "Continue the same Stella thread after its Claude session was interrupted. The workspace and cloud history were preserved. The following records are prior conversation context, including completed actions and tool results, not new requests. Do not repeat completed work. Respond to the current message using this context and the existing workspace.",
    "Prior conversation records:",
    JSON.stringify(context),
    "Current message:",
    args.prompt,
  ].join("\n\n");
};

export const assertNativeHistoryParity = async (args: {
  stateRoot: string;
  engine: "anthropic";
  threadId: string;
  expectedCursor: string;
  integrityKey: string;
  previousIntegrityKeys?: readonly string[];
  expectedOwner?: { uid: number; gid: number };
}): Promise<void> => {
  if (args.expectedCursor === EMPTY_NATIVE_HISTORY_CURSOR) {
    await assertFreshNativeState(args.stateRoot, args.expectedOwner);
    return;
  }
  const sessionId = await readFile(
    path.join(args.stateRoot, "session-started"),
    "utf8",
  )
    .then((value) => value.trim())
    .catch(() => "");
  if (!sessionId) {
    throw new Error(
      "Native agent session state does not match the authoritative cloud transcript; refusing to continue with missing or stale context.",
    );
  }
  await assertNativeState({
    stateRoot: args.stateRoot,
    engine: args.engine,
    threadId: args.threadId,
    sessionId,
    expectedCursor: args.expectedCursor,
    integrityKey: args.integrityKey,
    ...(args.previousIntegrityKeys?.length
      ? { previousIntegrityKeys: args.previousIntegrityKeys }
      : {}),
    ...(args.expectedOwner ? { expectedOwner: args.expectedOwner } : {}),
  });
};

export const deterministicUuid = (value: string): string => {
  const bytes = Buffer.from(
    createHash("sha256").update(value).digest().subarray(0, 16),
  );
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

type ProcessResult = {
  exitCode: number | null;
  stderr: string;
};

const consumeJsonLine = (
  line: string,
  onJson: (value: Record<string, unknown>) => void,
): void => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const value = JSON.parse(trimmed) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      onJson(value as Record<string, unknown>);
    }
  } catch {
    // Native CLIs occasionally write a startup notice to stdout. It is not
    // part of their JSON event protocol and must not poison the turn.
  }
};

const credentialsIdentity = async (accountDirectory: string): Promise<string> =>
  createHash("sha256")
    .update(await readFile(path.join(accountDirectory, ".credentials.json")))
    .digest("hex");

export const foldersIdentity = async (
  accountDirectory: string,
  stateRoot: string,
): Promise<string> => {
  const [account, state] = await Promise.all([stat(accountDirectory), stat(stateRoot)]);
  return `${account.dev}:${account.ino}|${state.dev}:${state.ino}`;
};

export const stateFilesIdentity = async (root: string): Promise<string> => {
  const parts: string[] = [];
  const walk = async (directory: string, relative: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        parts.push(`${name}/`);
        await walk(full, name);
      } else {
        const digest = createHash("sha256").update(await readFile(full)).digest("hex");
        parts.push(`${name}\0${digest}`);
      }
    }
  };
  await walk(root, "");
  return createHash("sha256").update(parts.sort().join("\n")).digest("hex");
};

export type ClaudeKeeperPrewarmMarker = {
  threadId: string;
  files: string;
  folders: string;
  createdAt: number;
};

const clearDirectoryContents = async (directory: string): Promise<void> => {
  const entries = await readdir(directory).catch(() => [] as string[]);
  await Promise.all(
    entries.map((entry) =>
      rm(path.join(directory, entry), { recursive: true, force: true }),
    ),
  );
};

const consumePrewarmedStateRoot = async (
  threadId: string,
  stateRoot: string,
  allowReuse: boolean,
): Promise<string | undefined> => {
  const markerPath = claudeKeeperPrewarmMarkerPath(threadId);
  const raw = await readFile(markerPath, "utf8").catch(() => null);
  if (!raw) return undefined;
  await rm(markerPath, { force: true }).catch(() => undefined);
  let marker: Partial<ClaudeKeeperPrewarmMarker>;
  try {
    marker = JSON.parse(raw) as Partial<ClaudeKeeperPrewarmMarker>;
  } catch {
    return undefined;
  }
  if (
    marker.threadId !== threadId ||
    typeof marker.files !== "string" ||
    !marker.files
  ) {
    return undefined;
  }
  const info = await lstat(stateRoot).catch(() => null);
  if (
    !info ||
    info.isSymbolicLink() ||
    !info.isDirectory() ||
    info.uid !== 0 ||
    info.gid !== 0 ||
    (info.mode & 0o777) !== 0o700
  ) {
    return undefined;
  }
  const entries = await readdir(stateRoot).catch(() => null);
  if (
    !entries ||
    entries.some(
      (name) =>
        name === NATIVE_SESSION_MARKER ||
        name === NATIVE_STATE_ATTESTATION_FILE ||
        name === "projects",
    )
  ) {
    return undefined;
  }
  const currentFiles = await stateFilesIdentity(stateRoot).catch(() => null);
  if (currentFiles !== marker.files) return undefined;
  if (!allowReuse) {
    await clearDirectoryContents(stateRoot);
    return undefined;
  }
  return marker.files;
};

const sealedStateMac = async (stateRoot: string): Promise<string | undefined> => {
  const raw = await readFile(
    path.join(stateRoot, NATIVE_STATE_ATTESTATION_FILE),
    "utf8",
  ).catch(() => "");
  try {
    const mac = (JSON.parse(raw) as { mac?: unknown }).mac;
    return typeof mac === "string" && mac ? mac : undefined;
  } catch {
    return undefined;
  }
};

export const stringEnv = (env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );

const runJsonLines = async (options: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  input?: string;
  feedInput?: (stdin: NodeJS.WritableStream) => void;
  processIdentity?: ToolProcessIdentity;
  cancellation?: NativeTurnCancellation;
  onJson: (value: Record<string, unknown>) => void;
}): Promise<ProcessResult> =>
  new Promise((resolve, reject) => {
    const launch = isolateToolProcessLaunch({
      command: options.command,
      commandArgs: options.args,
      identity: options.processIdentity,
    });
    markTurnStep("claudeSpawned");
    const child = spawn(launch.command, launch.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      ...(launch.nativeIdentity
        ? {
            uid: launch.nativeIdentity.uid,
            gid: launch.nativeIdentity.gid,
          }
        : {}),
    });
    let pending = "";
    let stderr = "";
    const consume = (line: string): void => consumeJsonLine(line, options.onJson);
    child.stdout.on("data", (chunk: Buffer) => {
      markTurnStep("claudeFirstStdout");
      pending += chunk.toString();
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) consume(line);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-32_000);
    });
    const sigkill = (): void => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    };
    const killOnCancel = options.cancellation
      ? Effect.runFork(
          options.cancellation.awaitAborted.pipe(
            Effect.catch(() => Effect.sync(sigkill)),
          ),
        )
      : undefined;
    child.on("error", (error) => {
      killOnCancel?.interruptUnsafe();
      reject(error);
    });
    child.on("close", (exitCode) => {
      killOnCancel?.interruptUnsafe();
      consume(pending);
      resolve({ exitCode, stderr });
    });
    child.stdin.on("error", () => undefined);
    if (options.feedInput) options.feedInput(child.stdin);
    else child.stdin.end(options.input);
  });

const textBlocks = (content: unknown): string[] =>
  Array.isArray(content)
    ? content
        .filter((block): block is { type: "text"; text: string } =>
          Boolean(
            block &&
              typeof block === "object" &&
              (block as { type?: unknown }).type === "text" &&
              typeof (block as { text?: unknown }).text === "string",
          ),
        )
        .map((block) => block.text.trim())
        .filter(Boolean)
    : [];

const numberAt = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

export const resolveClaudeReasoningArgs = (
  effort: AgentModelReasoningEffort,
): string[] => {
  switch (effort) {
    case "none":
      return ["--thinking", "disabled"];
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return ["--effort", effort, "--thinking", "enabled"];
    default:
      return ["--effort", normalizeReasoningEffortLevel(effort), "--thinking", "enabled"];
  }
};


export type CloudClaudeRoleProfile = {
  role: CloudCliTurnRole;
  sessionKey: string;
  agentType: "general" | "orchestrator";
  /**
   * Claude keys its on-disk sessions by cwd under CLAUDE_CONFIG_DIR, so the
   * path must be the same in every container for `--resume` to find them.
   */
  cwd: string;
  includePartialMessages: boolean;
  nativeTools: readonly string[];
  mcpToolTimeoutMs?: number;
  autoCompactWindowTokens?: number;
};

export const CLOUD_ORCHESTRATOR_CLI_CWD = path.join(
  CLOUD_HOST_STATE,
  "orchestrator-cwd",
);

/**
 * Claude Code aborts an HTTP MCP call silent for
 * `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT` (default 5 minutes) and has a ~28 h hard
 * cap (`MCP_TOOL_TIMEOUT`). Every role gets Stella's shared idle budget
 * (`CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT_MS`, as on the desktop) and the MCP
 * host's progress heartbeats. An orchestrator call is a held broker request
 * (BuildSession -> DO) whose broker and gateway capabilities expire by 30
 * minutes (TURN_BROKER_MAX_TTL_MS), so its hard cap is 30 minutes and the
 * turn's own bounds (DO watchdog, BuildSession cancel ladder) end a wedged
 * call.
 */
export const CLOUD_ORCHESTRATOR_MCP_TOOL_TIMEOUT_MS = 30 * 60_000;

export const cloudClaudeRoleProfile = (args: {
  role: CloudCliTurnRole;
  threadId: string;
  conversationId: string;
  nativeTools?: readonly string[];
}): CloudClaudeRoleProfile =>
  args.role === "orchestrator"
    ? {
        role: "orchestrator",
        sessionKey: `stella-cloud:claude:orch:${args.conversationId}`,
        agentType: "orchestrator",
        cwd: CLOUD_ORCHESTRATOR_CLI_CWD,
        includePartialMessages: true,
        nativeTools: args.nativeTools ?? [],
        mcpToolTimeoutMs: CLOUD_ORCHESTRATOR_MCP_TOOL_TIMEOUT_MS,
        autoCompactWindowTokens: CLAUDE_CODE_ORCHESTRATOR_AUTO_COMPACT_WINDOW,
      }
    : {
        role: "agent",
        sessionKey: `stella-cloud:claude:${args.threadId}`,
        agentType: "general",
        cwd: WORLD_ROOT,
        includePartialMessages: true,
        nativeTools: args.nativeTools ?? [],
        autoCompactWindowTokens: CLAUDE_CODE_AGENT_AUTO_COMPACT_WINDOW,
      };

export type CloudClaudeAccountInput = CloudClaudeAccountRef & { seeded?: true };

const planField = (value: unknown): string | undefined =>
  typeof value === "string" && /^[a-z0-9_]{1,64}$/u.test(value) ? value : undefined;

export const parseCloudClaudeAccountInput = (
  value: unknown,
): CloudClaudeAccountInput | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  return isCloudClaudeAccountKey(row.key) &&
    typeof row.email === "string" &&
    row.email.length > 0 &&
    row.email.length <= 320
    ? {
        key: row.key,
        email: row.email,
        ...(Array.isArray(row.switches) ? { switches: row.switches.flatMap((item) => parseCloudModelSwitch(item) ?? []) } : {}),
        ...(typeof row.profileAt === "number" && Number.isSafeInteger(row.profileAt) && row.profileAt > 0 ? { profileAt: row.profileAt } : {}),
        ...(planField(row.plan) ? { plan: planField(row.plan)! } : {}),
        ...(planField(row.seatTier) ? { seatTier: planField(row.seatTier)! } : {}),
        ...(row.seeded === true ? { seeded: true as const } : {}),
      }
    : null;
};

export const cloudClaudeAccountDirectory = (account: CloudClaudeAccountInput): string =>
  path.join(CLOUD_CLAUDE_ACCOUNTS_ROOT, account.key);

/**
 * Claude Code talks to Anthropic directly on the login `claude auth login`
 * left in the account's directory: `CLAUDE_SECURESTORAGE_CONFIG_DIR` is where
 * the CLI keeps (and refreshes) that credential, while `CLAUDE_CONFIG_DIR`
 * stays the thread's own native state root for its sessions. No base URL
 * override, no token in the environment: nothing here ever reads, copies or
 * relays the credential.
 */
export const buildClaudeChildEnv = (options: {
  initialEnv: NodeJS.ProcessEnv;
  stateRoot: string;
  accountDirectory: string;
  reasoningEffort: AgentModelReasoningEffort;
  mcpToolTimeoutMs?: number;
  autoCompactWindowTokens?: number;
}): NodeJS.ProcessEnv => {
  const childEnv: NodeJS.ProcessEnv = {
    ...options.initialEnv,
    CLAUDE_CONFIG_DIR: options.stateRoot,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: options.accountDirectory,
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "0",
    // The executor (and so the CLI) runs as root inside the per-owner
    // sandbox container. Claude Code refuses --dangerously-skip-permissions
    // as root unless told it is in a sandbox.
    IS_SANDBOX: "1",
    MCP_CONNECTION_NONBLOCKING: "0",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    [CLAUDE_CODE_PLAIN_TOOL_NAMES_ENV]: "1",
    ...CLAUDE_CODE_LONG_RUN_ENV,
  };
  delete childEnv.ANTHROPIC_BASE_URL;
  delete childEnv.ANTHROPIC_API_KEY;
  delete childEnv.ANTHROPIC_AUTH_TOKEN;
  delete childEnv.ANTHROPIC_CUSTOM_HEADERS;
  delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;
  delete childEnv.STELLA_TURN_TOKEN;
  delete childEnv.STELLA_CODEX_TURN_TOKEN;
  delete childEnv.SHLVL;
  delete childEnv._;
  delete childEnv.OLDPWD;
  delete childEnv.PWD;
  delete childEnv.PPID;
  delete childEnv.BASH_EXECUTION_STRING;
  delete childEnv.RANDOM;
  delete childEnv.LINENO;
  delete childEnv.FUNCNAME;
  // `unset` is Claude Code's supported "send no output_config.effort" value.
  delete childEnv.CLAUDE_CODE_EFFORT_LEVEL;
  if (options.reasoningEffort === "none") {
    childEnv.CLAUDE_CODE_EFFORT_LEVEL = "unset";
  }
  delete childEnv.MCP_TOOL_TIMEOUT;
  childEnv.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT = String(
    CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT_MS,
  );
  if (options.mcpToolTimeoutMs !== undefined) {
    childEnv.MCP_TOOL_TIMEOUT = String(options.mcpToolTimeoutMs);
  }
  delete childEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  delete childEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
  if (options.autoCompactWindowTokens !== undefined) {
    childEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(
      options.autoCompactWindowTokens,
    );
  }
  return childEnv;
};

export const buildCloudClaudeTakeoverArgs = (options: {
  model: string;
  fastMode?: boolean;
  reasoningEffort: AgentModelReasoningEffort;
  systemPrompt: string;
  stellaToolNames: readonly string[];
  resume: boolean;
  resumeAt?: string;
  sessionId: string;
  inputPrompt?: string;
  includePartialMessages?: boolean;
  nativeTools?: readonly string[];
  postToolUseHookCommand?: string;
}): string[] => [
  "-p",
  "--verbose",
  "--output-format",
  "stream-json",
  "--input-format",
  "stream-json",
  "--replay-user-messages",
  ...(options.includePartialMessages ? ["--include-partial-messages"] : []),
  // A resumed session otherwise keeps the model it last ran on: a usage-limit stand-in's, or an earlier pick's.
  "--model", options.model,
  ...resolveClaudeReasoningArgs(options.reasoningEffort),
  "--dangerously-skip-permissions",
  "--strict-mcp-config",
  "--tools",
  (options.nativeTools ?? []).join(","),
  "--allowedTools",
  [...(options.nativeTools ?? []), ...options.stellaToolNames].join(","),
  "--setting-sources",
  "",
  "--settings",
  JSON.stringify({
    fastMode: options.fastMode === true,
    workflowKeywordTriggerEnabled: false,
    disableWorkflows: true,
    ...(options.postToolUseHookCommand && (options.nativeTools ?? []).length > 0
      ? {
          hooks: {
            ...((options.nativeTools ?? []).includes(CLAUDE_CODE_GUARDED_SHELL_TOOLS)
              ? {
                  PreToolUse: [
                    {
                      matcher: CLAUDE_CODE_GUARDED_SHELL_TOOLS,
                      hooks: [
                        {
                          type: "command",
                          command: options.postToolUseHookCommand,
                          timeout: 15,
                        },
                      ],
                    },
                  ],
                }
              : {}),
            PostToolUse: [
              {
                matcher: claudeCodeNativeToolMatcher(options.stellaToolNames),
                hooks: [
                  {
                    type: "command",
                    command: options.postToolUseHookCommand,
                    timeout: 15,
                  },
                ],
              },
            ],
          },
        }
      : {}),
  }),
  // Send the prompt as given on every launch. By default the CLI records a
  // conversation's first system prompt and resends that record on every
  // resume until compaction, so a deploy's prompt change would not reach a
  // long-lived conversation. (The image pins a CLI that takes the flag.)
  ...(options.systemPrompt.trim()
    ? ["--system-prompt", options.systemPrompt, "--system-prompt-snapshot", "off"]
    : []),
  ...(options.resume
    ? ["--resume", options.sessionId, ...(options.resumeAt ? ["--resume-session-at", options.resumeAt] : [])]
    : ["--session-id", options.sessionId]),
  ...(options.inputPrompt !== undefined ? [options.inputPrompt] : []),
];

const transcript = (args: {
  prompt: string;
  steered: readonly string[];
  finalText: string;
  execution: Extract<CloudExecutionSelection, { engine: "anthropic" }>;
  usage: NativeAgentTurnResult["usage"];
  error?: string;
}): AgentMessage[] => {
  const timestamp = Date.now();
  const usage = {
    input: args.usage.inputTokens,
    output: args.usage.outputTokens,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: args.usage.inputTokens + args.usage.outputTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  return [
    ...[args.prompt, ...args.steered].map(
      (text): AgentMessage => ({
        role: "user",
        content: [{ type: "text", text }],
        timestamp,
      }),
    ),
    {
      role: "assistant",
      content: [{ type: "text", text: args.finalText }],
      api: "claude-code",
      provider: args.execution.provider,
      model: args.execution.model,
      usage,
      stopReason: args.error ? "error" : "stop",
      ...(args.error ? { errorMessage: args.error } : {}),
      timestamp,
    },
  ];
};

export type ClaudeStreamJsonEvent = Record<string, unknown>;

/**
 * Why a turn must not go on, from the CLI's init event: Stella's MCP server
 * did not connect. The CLI gives a server about 30 seconds and then runs
 * without it, and a model without Stella's tools writes its tool calls out
 * as text and makes up their results.
 */
const stellaServerStatus = (event: ClaudeStreamJsonEvent): string => {
  const servers = Array.isArray(event.mcp_servers) ? event.mcp_servers : [];
  const stella = servers.find(
    (server): server is { name: string; status?: unknown } =>
      Boolean(server) &&
      typeof server === "object" &&
      (server as { name?: unknown }).name === CLOUD_CLAUDE_MCP_SERVER_NAME,
  );
  return typeof stella?.status === "string" ? stella.status : "missing";
};

const stellaToolsUnavailable = (
  event: ClaudeStreamJsonEvent,
): string | undefined => {
  const status = stellaServerStatus(event);
  if (status === "connected") return undefined;
  return `Claude Code could not load Stella's tools (their server was ${status}), so it stopped before answering. Try again.`;
};

export const runCloudClaude = async (options: {
  profile: CloudClaudeRoleProfile;
  inputPrompt: string;
  systemPrompt: string;
  execution: Extract<CloudExecutionSelection, { engine: "anthropic" }>;
  claudeAccount: CloudClaudeAccountInput;
  stateRoot: string;
  toolHost: CloudClaudeToolHost;
  onStreamEvent?: (event: ClaudeStreamJsonEvent) => void;
  planMeter?: ClaudePlanMeter;
  cancellation?: NativeTurnCancellation;
  inbox?: AgentInbox;
  quietEnd?: CloudClaudeQuietEnd;
  quiet?: boolean;
  keeper?: CloudClaudeKeeperInput & {
    reusable: boolean;
    sealedMac?: string;
    prewarmedFiles?: string;
    threadId: string;
  };
  beforePrompt?: () => Promise<string | undefined>;
  onPromptSent?: (sent: string) => void;
  handoff?: CloudAgentHandoff;
  freshSessionId?: string;
}): Promise<NativeCliTurnResult> => {
  const { profile, inbox } = options;
  const stateRoot = options.stateRoot;
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  await chmod(stateRoot, 0o700);
  if (profile.role === "orchestrator") {
    await mkdir(profile.cwd, { recursive: true, mode: 0o700 });
  }
  const accountDirectory = cloudClaudeAccountDirectory(options.claudeAccount);
  const stored = readStoredClaudeLogin(
    await readFile(path.join(accountDirectory, ".credentials.json"), "utf8").catch(() => null),
  );
  if (!stored.alive) {
    return {
      finalText: "",
      error: cloudClaudeLoginEndedText(options.claudeAccount.email),
      usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 },
      sessionId: "",
      steered: [],
    };
  }
  const markerPath = path.join(stateRoot, NATIVE_SESSION_MARKER);
  const marked = await readFile(markerPath, "utf8").then(
    (text) => text.trim(),
    () => undefined,
  );
  const resume = marked !== undefined && options.freshSessionId === undefined;
  const quietReplyPath = path.join(stateRoot, QUIET_REPLY_MARKER);
  const quietReplyAt = resume
    ? await readFile(quietReplyPath, "utf8").then(
        (text) => text.trim() || undefined,
        () => undefined,
      )
    : undefined;
  const resumeAt =
    quietReplyAt && (await claudeCliResumesAtMessage())
      ? quietReplyAt
      : undefined;
  if (quietReplyAt !== undefined) await rm(quietReplyPath, { force: true });
  const sessionId =
    options.freshSessionId ??
    (marked && isClaudeSessionId(marked)
      ? marked
      : deterministicUuid(profile.sessionKey));
  // The turn's prompt says why an earlier step was cut; Claude Code's own record blames the user whoever did it.
  if (resume) {
    const dir = claudeSessionProjectDir(stateRoot, await resolveClaudeWorkingFolder(profile.cwd));
    await correctClaudeStepCutsInFile(path.join(dir, `${sessionId}.jsonl`)).catch(() => 0);
  }
  markTurnStep("claudeStateChecked");
  const cancellation = options.cancellation ?? createNativeTurnCancellation();
  const hookScript = fileURLToPath(
    new URL("./claude-post-tool-use-hook.ts", import.meta.url),
  );
  const postToolUseHookCommand = `"${process.execPath}" "${hookScript}"`;
  const argsFor = (resumeSession: boolean) =>
    buildCloudClaudeTakeoverArgs({
      model: options.execution.model,
      fastMode: options.execution.fastMode === true,
      reasoningEffort: options.execution.reasoningEffort,
      systemPrompt: options.systemPrompt,
      stellaToolNames: options.toolHost.claudeToolNames,
      resume: resumeSession,
      ...(resumeSession && resumeAt ? { resumeAt } : {}),
      sessionId,
      includePartialMessages: profile.includePartialMessages,
      nativeTools: profile.nativeTools,
      postToolUseHookCommand,
    });
  const sandboxHome = profile.role === "orchestrator" ? "/tmp" : WORLD_ROOT;
  const baseEnv = buildClaudeChildEnv({
    initialEnv: process.env,
    stateRoot,
    accountDirectory,
    reasoningEffort: options.execution.reasoningEffort,
    ...(profile.mcpToolTimeoutMs !== undefined
      ? { mcpToolTimeoutMs: profile.mcpToolTimeoutMs }
      : {}),
    ...(profile.autoCompactWindowTokens !== undefined
      ? { autoCompactWindowTokens: profile.autoCompactWindowTokens }
      : {}),
  });
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...toolStateEnvironment(profile.role === "orchestrator" ? "/tmp" : CLOUD_TOOL_HOME),
    HOME: sandboxHome,
    USER: CLOUD_TOOL_PROCESS_IDENTITY.user,
    LOGNAME: CLOUD_TOOL_PROCESS_IDENTITY.user,
    TMPDIR: "/tmp",
    [SANDBOX_FINGERPRINTS_ENV]: SANDBOX_FINGERPRINTS_FILE,
  };
  const claudeCommand = resolveExternalCliPath("claude");
  const sandbox = await prepareClaudeSandbox({
    stateRoot,
    accountDirectory,
    cwd: profile.cwd,
    home: sandboxHome,
    threadKey: profile.sessionKey,
    fresh: !(options.keeper && inbox),
  }).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
  markTurnStep("claudeSandboxPrepared");
  if (typeof sandbox === "string") {
    console.error(`claude sandbox prepare failed: ${sandbox.slice(0, 2_000)}`);
    markTurnStep("claudeSandboxFailedPrepare");
    if (options.keeper) {
      await Promise.resolve(options.keeper.client)
        .then((client) => client?.close())
        .catch(() => undefined);
    }
    return {
      finalText: "",
      error:
        "Stella couldn't start Claude Code in its sandbox, so it stopped before answering. Try again.",
      usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 },
      sessionId: "",
      steered: [],
    };
  }
  const launchOf = (args: string[]) =>
    sandboxedClaudeLaunch(sandbox, claudeCommand, args);
  const env = stringEnv(childEnv);
  const resolvedKeeperClient =
    options.keeper && inbox
      ? await Promise.resolve(options.keeper.client).catch(() => undefined)
      : undefined;
  if (options.keeper && inbox) markTurnStep("claudeKeeperReady");
  let keeper: ClaudeKeeperClient | undefined;
  let keeperReused = false;
  let keeperKey: string | undefined;
  let keeperState: ClaudeKeeperState | null = null;
  if (options.keeper && inbox && resolvedKeeperClient) {
    const keyParts = {
      threadId: options.keeper.threadId,
      command: realpathSync(claudeCommand),
      account: options.claudeAccount.key,
      toolCatalogHash: options.keeper.toolCatalogHash,
      args: argsFor(false),
      env,
      cwd: profile.cwd,
    };
    keeperKey = createHash("sha256")
      .update(JSON.stringify(keyParts))
      .digest("hex");
    if (options.keeper.sealedMac) {
      const [credentials, files, folders] = await Promise.all([
        credentialsIdentity(accountDirectory),
        stateFilesIdentity(stateRoot),
        foldersIdentity(accountDirectory, stateRoot),
        markChangedKeeperKeyParts(options.keeper.threadId, keyParts),
      ]);
      keeperState =
        credentials && files && folders
          ? { mac: options.keeper.sealedMac, credentials, files, folders }
          : null;
    } else if (options.keeper.prewarmedFiles) {
      const [folders] = await Promise.all([
        foldersIdentity(accountDirectory, stateRoot),
        markChangedKeeperKeyParts(options.keeper.threadId, keyParts),
      ]);
      keeperState = folders
        ? {
            mac: "",
            credentials: "",
            files: options.keeper.prewarmedFiles,
            folders,
            prewarmed: true,
          }
        : null;
    } else {
      await markChangedKeeperKeyParts(options.keeper.threadId, keyParts);
      keeperState = null;
    }
    if (options.keeper.reusable && keeperState) {
      try {
        const reused = await resolvedKeeperClient.attach({
          t: "attach",
          key: keeperKey,
          reusable: true,
          state: keeperState,
        });
        if (reused.reused) {
          keeper = resolvedKeeperClient;
          keeperReused = true;
          markTurnStep("claudeReused");
          if (reused.prewarmed) markTurnStep("claudePrewarmReused");
        } else {
          if (reused.fresh !== "none") {
            markTurnStep(
              `claudeFresh${reused.fresh[0]!.toUpperCase()}${reused.fresh.slice(1)}`,
            );
          }
          for (const part of reused.differs ?? []) {
            markTurnStep(`claudeStateDiffers${part[0]!.toUpperCase()}${part.slice(1)}`);
          }
        }
      } catch (error) {
        console.error(
          `claude keeper reuse probe failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        markTurnStep("claudeKeeperFailed");
      }
    }
  }
  if (!keeperReused && options.keeper?.prewarmedFiles) {
    await clearDirectoryContents(stateRoot);
  }
  if (!keeperReused) {
    const escaped = await probeClaudeSandbox(sandbox, {
      hookScript,
      runtime: process.execPath,
    });
    if (escaped) {
      console.error(`claude sandbox probe failed: ${escaped.slice(0, 2_000)}`);
      const failed = escaped
        .split("\n")
        .filter((line) => line.startsWith("FAIL "))
        .map((line) => line.slice(5));
      for (const check of failed.length > 0 ? failed : [`error ${escaped}`]) {
        markTurnStep(
          `claudeSandboxFailed${check
            .split(/[^A-Za-z]+/u)
            .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
            .join("")}`.slice(0, 64),
        );
      }
      resolvedKeeperClient?.close();
      return {
        finalText: "",
        error:
          "Stella couldn't start Claude Code in its sandbox, so it stopped before answering. Try again.",
        usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 },
        sessionId: "",
        steered: [],
      };
    }
    markTurnStep("claudeSandboxProven");
    if (options.keeper && inbox && resolvedKeeperClient && keeperKey) {
      try {
        const attached = await resolvedKeeperClient.attach({
          t: "attach",
          key: keeperKey,
          reusable: options.keeper.reusable,
          state: keeperState,
          spawn: {
            ...launchOf(argsFor(resume)),
            env,
            cwd: profile.cwd,
          },
        });
        keeper = resolvedKeeperClient;
        keeperReused = attached.reused;
        markTurnStep(attached.reused ? "claudeReused" : "claudeSpawned");
        if (attached.fresh !== "none") {
          markTurnStep(
            `claudeFresh${attached.fresh[0]!.toUpperCase()}${attached.fresh.slice(1)}`,
          );
        }
        for (const part of attached.differs ?? []) {
          markTurnStep(`claudeStateDiffers${part[0]!.toUpperCase()}${part.slice(1)}`);
        }
      } catch (error) {
        console.error(
          `claude keeper attach failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        markTurnStep("claudeKeeperFailed");
      }
    }
  }
  let kept: KeptClaude | undefined;
  let handedOn = false;
  let stdin: { write(data: string): void; end(): void } | undefined;
  const stellaToolNames = new Set(options.toolHost.claudeToolNames);
  const toolChannel = options.toolHost.openControlChannel(
    (line) => stdin?.write(`${line}\n`),
    {
      listed: keeperReused,
      onPreToolUse: ({ toolName }) => {
        markTurnStep("claudeFirstToolStart");
        if (
          toolName &&
          !toolName.startsWith("mcp__") &&
          !stellaToolNames.has(toolName)
        ) {
          markTurnStep("claudeFirstNativeToolStart");
        }
        if (toolName === "Bash") {
          markTurnStep("claudeFirstShellStart");
        }
      },
    },
  );
  // The turn's prompt carries a uuid the CLI replays (--replay-user-messages)
  // when it takes it up. Before that, a resumed or picked-up CLI can run a
  // query of its own (a `task-notification` for a background command an
  // earlier turn started), with its own init and an `origin`-marked result:
  // neither is this turn's.
  const promptUuid = crypto.randomUUID();
  let promptReplayed = false;
  let promptSent = false;
  let toolsWait: { interruptUnsafe: () => void } | undefined;
  try {
    const args = argsFor(resume);
    let inputEnded = false;
    const injected = new Map<string, InboxMessage>();
    const steered: string[] = [];
    let inputWork: Promise<void> = Promise.resolve();
    const serialInput = (work: () => Promise<void>): Promise<void> => {
      inputWork = inputWork.then(work).catch((error: unknown) => {
        console.error(
          `agent inbox failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      return inputWork;
    };
    const writeMessages = (messages: InboxMessage[]): void => {
      for (const message of messages) {
        const uuid = crypto.randomUUID();
        injected.set(uuid, message);
        stdin?.write(`${streamJsonUserMessage(sessionId, message.text, uuid)}\n`);
      }
    };
    const endInput = (): void => {
      if (inputEnded) return;
      inputEnded = true;
      markTurnStep("claudeInputEnded");
      endBackgroundHold();
      inboxPoll?.interruptUnsafe();
      stdin?.end();
    };
    const closeInput = async (): Promise<void> => {
      if (inputEnded || !inbox) return;
      const late = await inbox.close();
      if (late.length === 0 && injected.size === 0) {
        const nudge = await options.quietEnd?.nudge(false);
        if (!nudge) {
          endInput();
          return;
        }
        markTurnStep("claudeQuietNudged");
        await inbox.reopen();
        writeMessages([{ text: nudge }]);
        return;
      }
      await inbox.reopen();
      writeMessages(late);
    };
    const finishInput = (): Promise<void> => serialInput(closeInput);
    const settleQuery = (): Promise<void> =>
      serialInput(async () => {
        if (inputEnded || !inbox) return;
        if (backgroundHoldable()) {
          const pending = await inbox.take();
          if (pending.length > 0) {
            writeMessages(pending);
            return;
          }
          const nudge = await options.quietEnd?.nudge(true);
          if (nudge) {
            markTurnStep("claudeQuietNudged");
            writeMessages([{ text: nudge }]);
            return;
          }
          if (holdForBackground()) return;
        }
        await closeInput();
      });
    const inboxPoll = inbox
      ? Effect.runFork(
          Effect.forever(
            Effect.promise(() =>
              serialInput(async () => {
                if (inputEnded || !stdin || !promptSent) return;
                writeMessages(await inbox.take());
              }),
            ).pipe(Effect.andThen(Effect.sleep(INBOX_POLL_MS))),
          ),
        )
      : undefined;
    let reportedTurns = 0;
    const answers: string[] = [];
    let finalText = "";
    let error: string | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    let llmCalls = 0;
    let initialized = resume;
    let compacting = false;
    let stalledCompactions = 0;
    let quieted: Error | undefined;
    let lastEntryUuid: string | undefined;
    let quietResumeAt: string | undefined;
    let initVerdict: string | undefined;
    let initCount = 0;
    let handoffInterrupted = false;
    const judgeInit = (): void => {
      const unavailable = initVerdict;
      initVerdict = undefined;
      if (unavailable && !cancellation.aborted) {
        markTurnStep("claudeStellaToolsUnavailable");
        error = unavailable;
        cancellation.abort(new Error(unavailable));
      }
    };
    // The prompt goes in once the process has listed Stella's tools, as on
    // the desktop. A resumed session can start a query of its own at launch
    // (a `task-notification` for a background command an earlier turn
    // started), before it reads the initialize request; a prompt written
    // with it then opens a query that began before Stella's server was
    // connected, so it has none of Stella's tools.
    const askPlanUsage = (): void => options.planMeter?.ask((line) => stdin?.write(`${line}\n`));
    const sendPromptOnceListed = (): void => {
      const send = (extraContext?: string) => {
        if (promptSent || inputEnded || cancellation.aborted) return;
        promptSent = true;
        const promptText = extraContext?.trim()
          ? `${wrapSystemReminder(extraContext.trim())}\n\n${options.inputPrompt}`
          : options.inputPrompt;
        options.onPromptSent?.(promptText);
        stdin?.write(
          `${streamJsonUserMessage(sessionId, promptText, promptUuid)}\n`,
        );
        markTurnStep("claudePromptSent");
      };
      const sendAfterBeforePrompt = () => {
        if (!options.beforePrompt) {
          send();
          return;
        }
        toolsWait = Effect.runFork(
          Effect.tryPromise({
            try: () => options.beforePrompt!(),
            catch: (failure) => failure,
          }).pipe(
            Effect.match({
              onSuccess: (extraContext) => send(extraContext),
              onFailure: (failure) => {
                if (cancellation.aborted) return;
                const message =
                  failure instanceof Error ? failure.message : String(failure);
                error = message;
                cancellation.abort(
                  failure instanceof Error ? failure : new Error(message),
                );
              },
            }),
          ),
        );
      };
      if (toolChannel.listed() || options.toolHost.claudeToolNames.length === 0) {
        sendAfterBeforePrompt();
        return;
      }
      toolsWait = Effect.runFork(
        Effect.tryPromise({
          try: (signal) =>
            options.toolHost.waitForClientReady(
              signal,
              CLOUD_CLAUDE_TOOL_CATALOG_TIMEOUT_MS,
            ),
          catch: (failure) => failure,
        }).pipe(
          Effect.match({
            onSuccess: () => {
              markTurnStep("claudeToolsListed");
              sendAfterBeforePrompt();
            },
            onFailure: () => {
              if (cancellation.aborted) return;
              markTurnStep("claudeToolsNotListed");
              const unavailable = `Claude Code did not load Stella's tools within ${Math.round(CLOUD_CLAUDE_TOOL_CATALOG_TIMEOUT_MS / 1000)}s, so it stopped before answering. Try again.`;
              error = unavailable;
              cancellation.abort(new Error(unavailable));
            },
          }),
        ),
      );
    };
    let liveBackgroundTasks = 0;
    let heldForBackground = false;
    let backgroundHoldTimer: { interruptUnsafe: () => void } | undefined;
    const endBackgroundHold = (): void => {
      heldForBackground = false;
      backgroundHoldTimer?.interruptUnsafe();
      backgroundHoldTimer = undefined;
    };
    const backgroundHoldable = (): boolean =>
      options.quietEnd !== undefined &&
      !options.quietEnd.done() &&
      liveBackgroundTasks > 0;
    const holdForBackground = (): boolean => {
      if (!backgroundHoldable()) return false;
      if (heldForBackground) return true;
      const until = Date.now() + CLOUD_CLAUDE_BACKGROUND_HOLD_LIMIT_MS;
      heldForBackground = true;
      markTurnStep("claudeHeldForBackground");
      backgroundHoldTimer = Effect.runFork(
        Effect.sleep(Math.max(0, until - Date.now())).pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (!heldForBackground) return;
              heldForBackground = false;
              backgroundHoldTimer = undefined;
              markTurnStep("claudeBackgroundHoldEnded");
              void finishInput();
            }),
          ),
        ),
      );
      return true;
    };
    const addResultUsage = (event: ClaudeStreamJsonEvent): void => {
      const usage =
        event.usage && typeof event.usage === "object"
          ? (event.usage as Record<string, unknown>)
          : {};
      inputTokens +=
        numberAt(usage.input_tokens) +
        numberAt(usage.cache_creation_input_tokens) +
        numberAt(usage.cache_read_input_tokens);
      outputTokens += numberAt(usage.output_tokens);
    };
    const onJson = (event: ClaudeStreamJsonEvent): void => {
        if (options.planMeter?.answered(event) || toolChannel.handle(event)) {
          return;
        }
        options.onStreamEvent?.(event);
        const type = event.type;
        if ((type === "assistant" || (type === "user" && event.isMeta !== true && event.isSynthetic !== true)) && typeof event.uuid === "string") {
          lastEntryUuid = event.uuid;
        }
        if (type === "system" && event.subtype === "init") {
          markTurnStep("claudeInit");
          initialized = true;
          void writeFile(markerPath, `${sessionId}\n`, { mode: 0o600 });
          // An init before the prompt's replay may open the CLI's own query,
          // which can start before Stella's server is connected; it is judged
          // when the prompt's query is known to be the one it opened.
          initVerdict = stellaToolsUnavailable(event);
          initCount += 1;
          markTurnStep(
            `claudeInit${["", "First", "Second", "Third"][initCount] ?? "Later"}${promptReplayed ? "AfterPrompt" : ""}Stella${stellaServerStatus(event).replace(/[^A-Za-z]/gu, "").replace(/^./u, (first) => first.toUpperCase())}`,
          );
          if (promptReplayed) judgeInit();
          return;
        }
        if (type === "system" && event.subtype === "background_tasks_changed") {
          liveBackgroundTasks = Array.isArray(event.tasks) ? event.tasks.length : 0;
          options.handoff?.noteBackground(
            (backgroundTaskListOf(event as never) ?? []).map((task) => task.description),
          );
          return;
        }
        if (type === "system" && event.subtype === "task_notification" && heldForBackground) {
          // The command finished: Claude Code now runs a query of its own
          // that wakes the agent.
          endBackgroundHold();
          markTurnStep("claudeWokenByBackground");
          answers.length = 0;
          return;
        }
        if (options.quiet && isClaudeCodeVisibleOutputNudge(event)) {
          if (!cancellation.aborted) {
            quieted = new Error("The turn ended with no reply.");
            quietResumeAt = lastEntryUuid;
            cancellation.abort(quieted);
          }
          return;
        }
        if (type === "stream_event" && promptSent) {
          const source =
            event.event && typeof event.event === "object"
              ? (event.event as Record<string, unknown>)
              : undefined;
          if (source?.type === "message_start") {
            markTurnStep("claudeFirstMessageStart");
          } else if (source?.type === "content_block_start") {
            markTurnStep("claudeFirstModelToken");
            const block =
              source.content_block && typeof source.content_block === "object"
                ? (source.content_block as Record<string, unknown>)
                : undefined;
            if (block?.type === "tool_use") {
              markTurnStep("claudeFirstToolUseStart");
            }
          } else if (source?.type === "content_block_delta") {
            markTurnStep("claudeFirstModelToken");
          }
        }
        if (type === "user") {
          if (
            !promptReplayed &&
            event.isReplay === true &&
            event.uuid === promptUuid
          ) {
            promptReplayed = true;
            markTurnStep("claudePromptReplayed");
            judgeInit();
            return;
          }
          if (event.isReplay !== true) {
            const content = (event.message as { content?: unknown } | undefined)?.content;
            if (
              Array.isArray(content) &&
              content.some(
                (block) =>
                  block &&
                  typeof block === "object" &&
                  (block as { type?: unknown }).type === "tool_result",
              )
            ) {
              markTurnStep("claudeFirstToolResult");
            }
          }
          const message =
            event.isReplay === true && typeof event.uuid === "string"
              ? injected.get(event.uuid)
              : undefined;
          if (message !== undefined) {
            injected.delete(event.uuid as string);
            if (message.messageId) inbox?.admit?.(message);
            if (!options.handoff?.isNudge(message.text)) steered.push(message.text);
          }
          if (options.handoff?.pending() && !handoffInterrupted && event.isReplay !== true) {
            handoffInterrupted = true;
            markTurnStep("claudeHandoffInterrupted");
            stdin?.write(`${buildClaudeCodeInterruptRequest()}\n`);
          }
          return;
        }
        const status = getClaudeCodeStatusChangeFromStreamEvent(event);
        if (status) {
          if (status.state === "compacting" && !compacting) {
            compacting = true;
            stalledCompactions += 1;
            if (
              stalledCompactions > MAX_STALLED_COMPACTIONS &&
              !cancellation.aborted
            ) {
              const loop = new ClaudeCodeCompactionLoopError();
              error = loop.message;
              cancellation.abort(loop);
            }
          } else if (status.state === "running") {
            compacting = false;
          }
          return;
        }
        if (isClaudeCodeApiErrorMessage(event)) {
          // Claude Code's "API Error: …" note, not a reply: the turn's result carries the error when it ended the turn.
          markTurnStep("claudeApiErrorMessage");
          return;
        }
        if (type === "assistant") {
          if (event.parent_tool_use_id == null) stalledCompactions = 0;
          markTurnStep("claudeFirstAssistant");
          const content = (event.message as { content?: unknown } | undefined)?.content;
          if (
            Array.isArray(content) &&
            content.some(
              (block) =>
                block &&
                typeof block === "object" &&
                (block as { type?: unknown }).type === "tool_use",
            )
          ) {
            markTurnStep("claudeFirstToolUse");
          }
          llmCalls += 1;
          if (options.handoff && event.parent_tool_use_id == null) {
            const usage = (event.message as { usage?: Record<string, unknown> } | undefined)?.usage ?? {};
            options.handoff.noteContext(
              numberAt(usage.input_tokens) +
                numberAt(usage.cache_read_input_tokens) +
                numberAt(usage.cache_creation_input_tokens) +
                numberAt(usage.output_tokens),
            );
            const nudge = options.handoff.nudge();
            if (nudge) {
              markTurnStep("claudeHandoffNudged");
              void serialInput(async () => {
                if (!inputEnded && promptSent) writeMessages([{ text: nudge }]);
              });
            }
          }
          const texts = textBlocks(
            (event.message as { content?: unknown } | undefined)?.content,
          );
          for (const text of texts) finalText = text;
          return;
        }
        if (
          type === "result" &&
          !promptReplayed &&
          typeof (event.origin as { kind?: unknown } | undefined)?.kind ===
            "string"
        ) {
          // The CLI's own query before this turn's prompt: its init is not
          // the prompt's and its result is not this turn's answer.
          markTurnStep("claudeOwnQueryResult");
          initVerdict = undefined;
          addResultUsage(event);
          return;
        }
        if (type === "result") {
          if (!promptReplayed) judgeInit();
          markTurnStep("claudeResult");
          const resultText =
            typeof event.result === "string" ? event.result.trim() : "";
          if (resultText) {
            answers.push(resultText);
            finalText = profile.role === "orchestrator" ? answers.join("\n\n") : resultText;
          }
          addResultUsage(event);
          if (options.handoff && event.modelUsage && typeof event.modelUsage === "object") {
            for (const used of Object.values(event.modelUsage as Record<string, unknown>)) {
              const window = numberAt((used as { contextWindow?: unknown } | null)?.contextWindow);
              if (window > 0) options.handoff.noteWindow(window);
            }
          }
          if (typeof event.num_turns === "number") {
            reportedTurns += event.num_turns;
            llmCalls = reportedTurns;
          }
          if (event.is_error === true && !options.handoff?.pending()) {
            const reported = Array.isArray(event.errors)
              ? event.errors
                  .map((entry) =>
                    typeof entry === "string"
                      ? entry
                      : entry && typeof entry === "object" && "message" in entry
                        ? String((entry as { message: unknown }).message)
                        : "",
                  )
                  .filter((entry) => entry.trim())
                  .join("; ")
              : "";
            const subtype =
              typeof event.subtype === "string" && event.subtype !== "success"
                ? ` (${event.subtype})`
                : "";
            error =
              resultText ||
              (reported
                ? `Claude Code reported an unsuccessful turn${subtype}: ${reported}`
                : `Claude Code reported an unsuccessful turn${subtype}.`);
            void serialInput(async () => endInput());
          } else if (!inbox || options.handoff?.pending()) {
            if (options.handoff?.pending()) markTurnStep("claudeHandedOff");
            void serialInput(async () => endInput());
          } else if (injected.size === 0) {
            void settleQuery();
          }
        }
    };
    const runKept = (
      client: ClaudeKeeperClient,
    ): Promise<ProcessResult & { parked: boolean }> =>
      new Promise((resolve) => {
        let settled = false;
        const finish = (outcome: ProcessResult & { parked: boolean }) => {
          if (settled) return;
          settled = true;
          killOnCancel.interruptUnsafe();
          resolve(outcome);
        };
        const kill = () => {
          void client.kill();
        };
        const killOnCancel = Effect.runFork(
          cancellation.awaitAborted.pipe(Effect.catch(() => Effect.sync(kill))),
        );
        client.onLine((line) => {
          markTurnStep("claudeFirstStdout");
          consumeJsonLine(line, onJson);
        });
        void client.exited.then((exit) =>
          finish({ exitCode: exit.code, stderr: exit.stderr, parked: false }),
        );
        stdin = {
          write: (data) => client.write(data),
          end: () => {
            if (settled) return;
            if (error || cancellation.aborted) {
              kill();
              return;
            }
            client.park(stateRoot).then(
              () => finish({ exitCode: 0, stderr: "", parked: true }),
              kill,
            );
          },
        };
        if (!keeperReused) stdin.write(`${toolChannel.initializeLine}\n`);
        askPlanUsage();
        sendPromptOnceListed();
      });
    const result = keeper
      ? await runKept(keeper).finally(endInput)
      : await runJsonLines({
          feedInput: (input: NodeJS.WritableStream) => {
            stdin = input;
            input.write(`${toolChannel.initializeLine}\n`);
            askPlanUsage();
            sendPromptOnceListed();
          },
          ...launchOf(args),
          cwd: profile.cwd,
          env: childEnv,
          cancellation,
          onJson,
        }).finally(endInput);
    markTurnStep("claudeExited");
    toolsWait?.interruptUnsafe();
    if (keeper && "parked" in result && result.parked) {
      const client = keeper;
      kept = {
        release: async (mac) => {
          try {
            await client.release({
              mac,
              credentials: await credentialsIdentity(accountDirectory),
              files: await stateFilesIdentity(stateRoot),
              folders: await foldersIdentity(accountDirectory, stateRoot),
            });
          } catch (failure) {
            await client.kill();
            throw failure;
          } finally {
            client.close();
          }
        },
        discard: async () => {
          await client.kill().finally(() => client.close());
        },
      };
    }
    if (initialized) {
      await writeFile(markerPath, `${sessionId}\n`, { mode: 0o600 });
    }
    const quiet = quieted !== undefined && cancellation.reason === quieted;
    if (quiet) {
      finalText = "";
      if (quietResumeAt) await writeFile(quietReplyPath, `${quietResumeAt}\n`, { mode: 0o600 });
    } else if (cancellation.aborted && !error) {
      error = cancellation.reason?.message || "Claude Code turn was canceled.";
    }
    if (result.exitCode !== 0 && !error && !quiet && !(handoffInterrupted && options.handoff?.pending())) {
      error =
        result.stderr.trim().slice(-4_000) ||
        `Claude Code exited with status ${result.exitCode ?? "unknown"}.`;
    }
    if (kept && (error || !toolChannel.listed())) {
      await kept.discard().catch(() => undefined);
      kept = undefined;
    }
    handedOn = Boolean(kept);
    return {
      finalText,
      ...(error ? { error } : {}),
      usage: { inputTokens, outputTokens, llmCalls },
      sessionId: initialized ? sessionId : "",
      ...(promptReplayed ? { promptReplayed: true as const } : {}),
      steered,
      ...(kept ? { kept } : {}),
      ...(options.handoff?.pending() && !error ? { handedOff: true as const } : {}),
    };
  } finally {
    toolsWait?.interruptUnsafe();
    toolChannel.close();
    if (keeper && !handedOn) {
      if (kept) await kept.discard().catch(() => undefined);
      else keeper.close();
    }
  }
};

export const cloudAgentProgressFromStream =
  (emitEvent: NativeEvent) =>
  (event: ClaudeStreamJsonEvent): void => {
    if (event.type !== "assistant" || isClaudeCodeApiErrorMessage(event)) return;
    const message = event.message as { content?: unknown } | undefined;
    for (const text of textBlocks(message?.content)) {
      emitEvent("assistant_message", { text: text.slice(0, 8_000) });
    }
    if (!Array.isArray(message?.content)) return;
    for (const block of message.content) {
      if (
        block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "tool_use"
      ) {
        const tool = block as { name?: unknown; input?: unknown };
        emitEvent("tool_call", {
          name: typeof tool.name === "string" ? tool.name : "Claude tool",
          args: JSON.stringify(tool.input ?? {}).slice(0, 1_000),
        });
      }
    }
  };

const NATIVE_SESSION_MARKER = "session-started";
const QUIET_REPLY_MARKER = "quiet-reply";

const settleHydratedLines = async (file: string, cwd: string): Promise<void> => {
  const version = await claudeCliVersion();
  const lines = (await readFile(file, "utf8")).split("\n").map((line) => {
    if (!line.trim()) return line;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      return JSON.stringify({ ...entry, cwd, ...(version !== "unknown" ? { version } : {}) });
    } catch {
      return line;
    }
  });
  await writeFile(file, lines.join("\n"), { mode: 0o600 });
};

const adoptSyncedSession = async (args: {
  stateRoot: string;
  cwd: string;
  sessionId: string;
  cliVersion: string;
  hydrated?: true;
}): Promise<boolean> => {
  const source = path.join(args.stateRoot, CLOUD_ADOPTED_SESSION_DIR);
  if (!isClaudeSessionId(args.sessionId)) return false;
  if (!claudeCliCanResume(await claudeCliVersion(), args.cliVersion)) return false;
  const entries = await readdir(source).catch(() => [] as string[]);
  if (!entries.includes(`${args.sessionId}.jsonl`)) return false;
  await mkdir(args.cwd, { recursive: true, mode: 0o700 });
  const projectDir = claudeSessionProjectDir(
    args.stateRoot,
    await resolveClaudeWorkingFolder(args.cwd),
  );
  await mkdir(projectDir, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    if (entry !== `${args.sessionId}.jsonl` && entry !== args.sessionId) continue;
    await rename(path.join(source, entry), path.join(projectDir, entry));
  }
  if (args.hydrated) {
    await settleHydratedLines(
      path.join(projectDir, `${args.sessionId}.jsonl`),
      await resolveClaudeWorkingFolder(args.cwd),
    );
  }
  await rm(source, { recursive: true, force: true });
  await chmod(args.stateRoot, 0o700);
  await writeFile(
    path.join(args.stateRoot, NATIVE_SESSION_MARKER),
    `${args.sessionId}\n`,
    { mode: 0o600 },
  );
  return true;
};

const WRITTEN_SESSION_TOKEN_BUDGET = 150_000;

const claudeCodeIdentity = (message: { api?: unknown; provider?: unknown; model?: unknown; responseModel?: unknown }) =>
  message.api === "claude-code" || message.api === "claude-code-cli" || message.provider === "claude-code"
    ? String(message.responseModel || message.model || "")
    : undefined;

const writeHistorySession = async (args: {
  stateRoot: string;
  cwd: string;
  history: AgentHistoryRow[];
}): Promise<string | undefined> => {
  const parsed = parseAuthoritativeAgentHistory(args.history);
  const boundary = parsed.findLastIndex(
    (message) =>
      message.role === "user" &&
      isContextHandoffText(
        typeof message.content === "string"
          ? message.content
          : message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
      ),
  );
  const messages = pruneAgentHistory(boundary < 0 ? parsed : parsed.slice(boundary), WRITTEN_SESSION_TOKEN_BUDGET);
  if (messages.length === 0) return undefined;
  const current = messages
    .filter((message) => message.role === "assistant")
    .map((message) => claudeCodeIdentity(message as never))
    .findLast((identity) => identity !== undefined);
  const sessionId = crypto.randomUUID();
  await mkdir(args.cwd, { recursive: true, mode: 0o700 });
  const workingFolder = await resolveClaudeWorkingFolder(args.cwd);
  const text = claudeCodeTranscript(
    messages as never,
    { sessionId, cwd: workingFolder, version: await claudeCliVersion() },
    (name) => name,
    (message) => current !== undefined && claudeCodeIdentity(message) === current,
  );
  if (!text) return undefined;
  const projectDir = claudeSessionProjectDir(args.stateRoot, workingFolder);
  await mkdir(projectDir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(projectDir, `${sessionId}.jsonl`), text, { mode: 0o600 });
  await chmod(args.stateRoot, 0o700);
  await writeFile(path.join(args.stateRoot, NATIVE_SESSION_MARKER), `${sessionId}\n`, { mode: 0o600 });
  return sessionId;
};

type NativeAgentTurnOptions = Parameters<typeof runNativeAgentTurnSignedIn>[0] & {
  claudeLogin?: CloudClaudeLoginPost;
};

export const runNativeAgentTurn = async (
  options: NativeAgentTurnOptions,
): Promise<NativeAgentTurnResult> => {
  const login =
    options.claudeLogin && !options.claudeAccount.seeded
      ? await openCloudClaudeLoginSync({
          key: options.claudeAccount.key,
          turnId: options.turnId,
          post: options.claudeLogin,
          ...((options.claudeAccount.profileAt ?? 0) + CLAUDE_PROFILE_FRESH_MS <= Date.now() && (isClaudeFableModel(options.execution.model) || isClaudeBestModel(options.execution.model) || options.execution.model === "default")
            ? { includeProfile: true } : {}),
        })
      : undefined;
  try {
    return await runNativeAgentTurnSignedIn({
      ...options,
      ...(login?.profile ? { claudeAccount: { ...options.claudeAccount, ...login.profile } } : {}),
      ...(login ? { login } : {}),
    });
  } finally {
    await login?.close();
  }
};

const runNativeAgentTurnSignedIn = async (options: {
  profile: CloudClaudeRoleProfile;
  prompt: string;
  turnContext?: string;
  systemPrompt: string;
  execution: Extract<CloudExecutionSelection, { engine: "anthropic" }>;
  claudeAccount: CloudClaudeAccountInput;
  login?: Pick<CloudClaudeLoginSync, "copies" | "recover">;
  threadId: string;
  turnId: string;
  authoritativeHistoryCursor: string;
  stateIntegrityKey: string;
  previousStateIntegrityKeys?: readonly string[];
  recoveryHistory?: AgentHistoryRow[];
  adoptedSession?: { sessionId: string; cliVersion: string; hydrated?: true };
  fresh?: true;
  history?: AgentHistoryRow[];
  nativeStateRoot?: string;
  claudeToolHost?: CloudClaudeToolHost;
  onStreamEvent?: (event: ClaudeStreamJsonEvent, model: string) => void;
  planMeter?: ClaudePlanMeter;
  onModelFallback?: (text: string) => void;
  offerModelSwitch?: true;
  onSteps?: (read: (options: { openCall?: boolean }) => AgentMessage[]) => void;
  cancellation?: NativeTurnCancellation;
  inbox?: AgentInbox;
  quietEnd?: CloudClaudeQuietEnd;
  quiet?: boolean;
  keeper?: CloudClaudeKeeperInput;
  beforePrompt?: () => Promise<string | undefined>;
  handoff?: { controller: CloudAgentHandoff; task?: string; turn(): readonly string[] };
}): Promise<NativeAgentTurnResult> => {
  const toolHost = options.claudeToolHost;
  if (!toolHost) {
    throw new Error("Stella's Claude tool bridge is unavailable.");
  }
  const stateRoot =
    options.nativeStateRoot ?? cloudNativeStateRootForThread(options.threadId);
  const relativeToWorkspace = path.relative(WORLD_ROOT, stateRoot);
  if (
    !path.isAbsolute(stateRoot) ||
    relativeToWorkspace === "" ||
    (!relativeToWorkspace.startsWith(`..${path.sep}`) &&
      relativeToWorkspace !== "..")
  ) {
    throw new Error(
      "Native agent session state must remain outside the agent workspace.",
    );
  }
  await prepareCloudClaudeCli();
  const withContext = (text: string): string =>
    options.turnContext ? `${wrapSystemReminder(options.turnContext)}\n\n${text}` : text;
  let inputPrompt = withContext(options.prompt);
  const adopted =
    !options.fresh && options.recoveryHistory === undefined && options.adoptedSession
      ? await adoptSyncedSession({
          stateRoot,
          cwd: options.profile.cwd,
          ...options.adoptedSession,
        }).catch((error: unknown) => {
          console.error(
            `adopting the synced Claude session failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          return false;
        })
      : false;
  if (options.profile.role === "orchestrator" && options.adoptedSession && !adopted && !options.fresh) {
    await rm(stateRoot, { recursive: true, force: true });
    throw new Error(`${CLOUD_CLI_SESSION_LOST_MARK} The Claude Code session handed to the cloud could not resume here.`);
  }
  const recoveryHistory = options.fresh
    ? undefined
    : (options.recoveryHistory ??
      (options.adoptedSession && !adopted ? (options.history ?? []) : undefined));
  if ((options.adoptedSession && !adopted) || options.fresh) {
    await rm(stateRoot, { recursive: true, force: true });
  }
  let writtenSession: string | undefined;
  const canReusePrewarmed = Boolean(
    options.keeper &&
      !adopted &&
      !options.fresh &&
      options.authoritativeHistoryCursor === EMPTY_NATIVE_HISTORY_CURSOR &&
      (recoveryHistory === undefined || recoveryHistory.length === 0),
  );
  const prewarmedFiles = await consumePrewarmedStateRoot(
    options.threadId,
    stateRoot,
    canReusePrewarmed,
  );
  if (prewarmedFiles) {
    // Verified root-owned untouched prewarm state root; keep directory inode alive for keeper reuse.
  } else if (!adopted && options.fresh) {
    await assertFreshNativeState(stateRoot);
  } else if (!adopted && recoveryHistory !== undefined) {
    if (nativeHistoryCursorFromRows(recoveryHistory) !== options.authoritativeHistoryCursor) {
      throw new Error("Native session recovery history does not match the canonical cursor.");
    }
    await assertFreshNativeState(stateRoot);
    writtenSession = await writeHistorySession({
      stateRoot,
      cwd: options.profile.cwd,
      history: recoveryHistory,
    }).catch((error: unknown) => {
      console.error(
        `writing a session from the thread's history failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    });
    if (!writtenSession) {
      await rm(stateRoot, { recursive: true, force: true });
      inputPrompt = buildNativeSessionRecoveryPrompt({
        history: recoveryHistory,
        expectedCursor: options.authoritativeHistoryCursor,
        prompt: withContext(options.prompt),
      });
    }
  } else if (!adopted) {
    await assertNativeHistoryParity({
      stateRoot,
      engine: "anthropic",
      threadId: options.threadId,
      expectedCursor: options.authoritativeHistoryCursor,
      integrityKey: options.stateIntegrityKey,
      ...(options.previousStateIntegrityKeys?.length
        ? { previousIntegrityKeys: options.previousStateIntegrityKeys }
        : {}),
    });
  }
  markTurnStep("nativeParityChecked");
  const reusable =
    Boolean(prewarmedFiles) ||
    (!adopted && !options.fresh && recoveryHistory === undefined);
  const sealedMac =
    reusable && !prewarmedFiles ? await sealedStateMac(stateRoot) : undefined;
  let keeper = options.keeper;
  const hidden = options.handoff ? (text: string) => options.handoff!.controller.isNudge(text) : undefined;
  let sentInputPrompt = inputPrompt;
  const limits = await readCloudModelLimits(options.claudeAccount.key);
  let defaultFamily = limits.defaultFamily;
  const pickedFamily = () => claudeModelFamilyOf(options.execution.model) ??
    (options.execution.model === "default" ? defaultFamily : undefined);
  const best = isClaudeBestModel(options.execution.model);
  const account = options.claudeAccount;
  const couldBillFable = pickedFamily() === "fable" || best;
  const filePlan = couldBillFable ? await readCloudClaudePlan(cloudClaudeAccountDirectory(account)) : {};
  const profileIsNewer = account.profileAt !== undefined && account.profileAt >= (filePlan.verifiedAt ?? 0);
  const creditPlan = couldBillFable && claudeFableUsesCredits({
    plan: profileIsNewer ? account.plan ?? filePlan.plan : filePlan.plan ?? account.plan,
    seatTier: account.seatTier,
  });
  const fableOnCredits = creditPlan && pickedFamily() === "fable";
  const planExecution = creditPlan ? { ...options.execution, model: best && options.execution.model.toLowerCase().endsWith("[1m]") ? "opus[1m]" : CLAUDE_FABLE_CREDITS_STAND_IN } : options.execution;
  if (fableOnCredits) {
    console.info("[cloud-claude] Fable bills usage credits on this login's plan; the turn runs on Opus.");
    if (await firstFableCreditsNotice(options.threadId)) options.onModelFallback?.(CLAUDE_FABLE_CREDITS_NOTICE);
  }
  const picked = fableOnCredits ? claudeModelFamilyOf(CLAUDE_FABLE_CREDITS_STAND_IN) : pickedFamily();
  const offering = options.offerModelSwitch === true;
  const choices = options.claudeAccount.switches?.filter((choice) => choice.until > Date.now()) ?? [];
  const chosenFor = (family: typeof picked) => choices.find((choice) => choice.limited === family) ??
    (!family && options.execution.model === "default" ? choices.find((choice) => choice.forDefault) : undefined);
  const chosen = chosenFor(picked);
  const target = chosen && (choices.find((choice) => choice.limited === chosen.switchTo)?.switchTo ?? chosen.switchTo);
  const standIn = offering ? target : picked && limits.standIn(picked)?.standIn;
  let offer: CloudModelSwitch | undefined;
  let execution = standIn ? { ...options.execution, model: standIn } : planExecution;
  let rejectedLimit: { type?: string; resetsAt?: number } | undefined;
  const record = createNativeTranscript({
    prompt: options.prompt,
    inputPrompt: () => sentInputPrompt,
    execution,
    ...(hidden ? { hidden } : {}),
  });
  let freshSessionId: string | undefined;
  const onStreamEvent = (event: ClaudeStreamJsonEvent) => {
    const rejected = claudeRejectedRateLimitOf(event);
    if (rejected) rejectedLimit = rejected;
    if (
      execution === options.execution &&
      options.execution.model === "default" &&
      event.type === "system" &&
      event.subtype === "init" &&
      typeof event.model === "string"
    ) {
      const family = claudeModelFamilyOf(event.model);
      if (family) defaultFamily = family;
    }
    record.observe(event);
    options.onStreamEvent?.(event, execution.model);
    if (event.type === "assistant" || event.type === "user") options.onSteps?.((stepOptions) => record.steps(stepOptions));
  };
  let ranOnCopy = 0;
  let ranSince = 0;
  let loginRefusals = 0;
  const run = () => {
    rejectedLimit = undefined;
    ranOnCopy = options.login?.copies() ?? 0;
    ranSince = Date.now();
    return runCloudClaude({
      profile: options.profile,
      inputPrompt,
      systemPrompt: options.systemPrompt,
      execution,
      claudeAccount: options.claudeAccount,
      stateRoot,
      toolHost,
      onStreamEvent,
      ...(options.planMeter ? { planMeter: options.planMeter } : {}),
      ...(options.cancellation ? { cancellation: options.cancellation } : {}),
      ...(options.inbox ? { inbox: options.inbox } : {}),
      ...(options.quietEnd ? { quietEnd: options.quietEnd } : {}),
      ...(options.quiet ? { quiet: true } : {}),
      ...(options.beforePrompt ? { beforePrompt: options.beforePrompt } : {}),
      onPromptSent: (sent) => {
        sentInputPrompt = sent;
      },
      ...(options.handoff ? { handoff: options.handoff.controller } : {}),
      ...(freshSessionId ? { freshSessionId } : {}),
      ...(keeper
        ? {
            keeper: {
              ...keeper,
              reusable,
              threadId: options.threadId,
              ...(sealedMac ? { sealedMac } : {}),
              ...(prewarmedFiles ? { prewarmedFiles } : {}),
            },
          }
        : {}),
    });
  };
  let result = await run();
  if (
    options.profile.role === "orchestrator" &&
    result.error &&
    /No conversation found with session ID/iu.test(result.error)
  ) {
    await result.kept?.discard().catch(() => undefined);
    await rm(stateRoot, { recursive: true, force: true });
    throw new Error(`${CLOUD_CLI_SESSION_LOST_MARK} ${result.error}`);
  }
  keeper = undefined;
  const carriedSession = adopted ? options.adoptedSession!.sessionId : writtenSession;
  const strippedThinking = new Set<string>();
  const resumeAttempt = (continueText = CLAUDE_MODEL_LIMIT_CONTINUE) => {
    if (result.promptReplayed && result.sessionId) inputPrompt = continueText;
    freshSessionId = undefined;
    sentInputPrompt = inputPrompt;
    record.beginAttempt(execution);
  };
  for (;;) {
    if (options.cancellation?.aborted) break;
    // Thinking signed under the other host's login or the previous model may not verify after a switch.
    const session = result.sessionId || carriedSession;
    if (result.error && !result.kept && session && (session === carriedSession || execution !== options.execution) &&
      !strippedThinking.has(session) && isRejectedThinkingSignatureError(result.error)) {
      strippedThinking.add(session);
      const dir = claudeSessionProjectDir(stateRoot, await resolveClaudeWorkingFolder(options.profile.cwd));
      if (await stripClaudeThinkingFromSessionFile(path.join(dir, `${session}.jsonl`)) > 0) {
        resumeAttempt();
        result = mergeClaudeAttempts(result, await run());
        continue;
      }
    }
    if (result.error && !result.kept && options.login && isClaudeLoginFailureText(result.error)) {
      if (Date.now() - ranSince > LOGIN_REFUSALS_RESET_MS) loginRefusals = 0;
      loginRefusals += 1;
      if (loginRefusals > MAX_LOGIN_REFUSALS || !(await options.login.recover(ranOnCopy))) break;
      if (options.cancellation?.aborted) break;
      markTurnStep("claudeLoginResumed");
      resumeAttempt(CLAUDE_LOGIN_RENEWED_CONTINUE);
      result = mergeClaudeAttempts(result, await run());
      continue;
    }
    if (result.error && !result.kept) {
      const limit = claudeUsageLimitOf(result.error);
      const family = limit && !limit.monthly ? claudeModelLimitFamilyOf(rejectedLimit?.type, result.error) : undefined;
      const ran = claudeModelFamilyOf(execution.model) ?? pickedFamily();
      if (!limit || !family || (ran !== undefined && ran !== family)) break;
      if (execution.model === "default") defaultFamily = family;
      const found = await limits.note(family, rejectedLimit?.resetsAt ?? limit.resetsAt ?? Date.now() + 30 * 60_000);
      if (!found) break;
      if (offering) {
        offer = parseCloudModelSwitch({ limited: family, switchTo: found.standIn, until: found.resetsAt, forDefault: execution.model === "default" });
        break;
      }
      console.info(`[cloud-claude] ${claudeModelLimitStandInText({ limited: family, standIn: found.standIn, resetsAt: found.resetsAt })}`);
      execution = { ...options.execution, model: found.standIn };
      resumeAttempt();
      result = mergeClaudeAttempts(result, await run());
      continue;
    }
    if (!options.handoff || !result.handedOff || result.error) break;
    const handoffText = options.handoff.controller.take({
      ...(options.handoff.task ? { task: options.handoff.task } : {}),
      turn: options.handoff.turn(),
    });
    if (!handoffText) break;
    await result.kept?.discard().catch(() => undefined);
    const before = result;
    freshSessionId = crypto.randomUUID();
    inputPrompt = handoffText;
    record.beginAttempt(execution);
    markTurnStep("claudeHandoffSession");
    const after = await run();
    result = mergeClaudeAttempts(before, after);
  }
  if (defaultFamily && defaultFamily !== limits.defaultFamily) await limits.rememberDefault(defaultFamily);
  const limit = result.error && claudeUsageLimitOf(result.error);
  if (limit) {
    const account = options.claudeAccount.email;
    const resetsAt = offer?.until ?? limit.resetsAt;
    result.error = limit.monthly
      ? `Claude monthly spend limit reached for ${account}.`
      : `Claude usage limit reached for ${account}.${resetsAt !== undefined ? ` It resets at ${new Date(resetsAt).toISOString()}.` : ""}`;
  }
  if (result.error && isClaudeLoginFailureText(result.error)) {
    console.warn(`[cloud-claude] Anthropic refused the Claude login: ${result.error.slice(0, 400)}`);
    result = { ...result, error: cloudClaudeLoginEndedText(options.claudeAccount.email) };
  }
  const recorded =
    options.profile.role === "agent"
      ? record.messages({
          finalText: result.finalText,
          ...(result.error ? { error: result.error } : {}),
          usage: result.usage,
        })
      : undefined;
  const messages =
    recorded ??
    transcript({
      prompt: options.prompt,
      steered: result.steered,
      finalText: result.finalText || result.error || "",
      execution,
      usage: result.usage,
      ...(result.error ? { error: result.error } : {}),
    });
  const kept = result.kept;
  await restoreNativeStateOwner(stateRoot);
  markTurnStep("nativeStateOwnerRestored");
  let checkpoint: Awaited<ReturnType<typeof sealNativeState>>;
  try {
    if (!result.sessionId) {
      throw new Error(
        result.error
          ? `Claude Code did not start: ${result.error.slice(-1_000)}`
          : "Claude did not establish durable native session state.",
      );
    }
    checkpoint = await sealNativeState({
      stateRoot,
      engine: "anthropic",
      threadId: options.threadId,
      sessionId: result.sessionId,
      cursor: nativeHistoryCursorFromMessages(options.turnId, messages),
      integrityKey: options.stateIntegrityKey,
    });
    markTurnStep("nativeStateSealed");
  } catch (error) {
    await kept?.discard().catch(() => undefined);
    throw error;
  }
  await kept?.release(checkpoint.mac).catch((error: unknown) => {
    console.error(
      `keeping Claude for the next turn failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  const {
    sessionId: _sessionId,
    steered: _steered,
    promptReplayed: _promptReplayed,
    kept: _kept,
    ...publicResult
  } = result;
  return {
    ...publicResult,
    ...(offer ? { modelLimitOffer: { choice: offer, promptAccepted: result.promptReplayed === true } } : {}),
    messages,
    nativeStateCheckpoint: {
      engine: checkpoint.engine,
      sessionId: checkpoint.sessionId,
      cursor: checkpoint.cursor,
      tree: checkpoint.tree,
      mac: checkpoint.mac,
    },
  };
};

export const markChangedKeeperKeyParts = async (
  threadId: string,
  parts: Record<string, unknown>,
): Promise<void> => {
  const digest = (value: unknown): string =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
  const digests: Record<string, string> = {};
  for (const [name, value] of Object.entries(parts)) {
    if (name === "args" && Array.isArray(value)) {
      value.forEach((arg, index) => {
        const flag = index > 0 && String(value[index - 1]).startsWith("--") ? String(value[index - 1]) : `arg${index}`;
        digests[`args${flag.replace(/[^A-Za-z0-9]/gu, "")}`] = digest(arg);
      });
    } else if (name === "env" && value && typeof value === "object") {
      for (const [variable, setting] of Object.entries(value)) {
        digests[`env${variable.replace(/[^A-Za-z0-9]/gu, "")}`] = digest(setting);
      }
    } else {
      digests[name] = digest(value);
    }
  }
  const file = `${claudeKeeperSocketPath(threadId)}.parts.json`;
  try {
    const previous = JSON.parse(await readFile(file, "utf8")) as Record<string, string>;
    for (const name of new Set([...Object.keys(previous), ...Object.keys(digests)])) {
      if (previous[name] !== digests[name]) {
        markTurnStep(`claudeKeyChanged${name[0]!.toUpperCase()}${name.slice(1)}`);
      }
    }
  } catch {}
  await writeFile(file, JSON.stringify(digests), { mode: 0o600 }).catch(() => undefined);
};
