import { prepareTaskContainment, spawnContained } from "../shared/task-containment.js";
import { serverNow, steadyNow } from "@stella/contracts/server-clock";
import os from "node:os";
import path from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { spawn, ChildProcess } from "node:child_process";
import { Worker } from "node:worker_threads";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import {
  forkCancelableTimeout,
  runComputerUseEffect,
} from "./effect-runtime.js";

import type { BrowserUseResponseMeta } from "@stella/contracts/local-chat";
import {
  secureFieldScript,
  secureFillHash,
  type SecureFillMode,
  type SecureFillOutcome,
  type SecureFillPageReport,
} from "@stella/contracts/secure-fill";
import {
  IN_APP_BROWSER_DOWNLOADS_INDEX,
  inAppBrowserDownloadsSegments,
  parseInAppBrowserDownloadRecord,
} from "@stella/contracts/in-app-browser-downloads";
import {
  isMapRouteArtifact,
  type MapRouteArtifact,
} from "@stella/contracts/map-artifact";
import {
  nestedToolCallId,
  TOOL_CONTEXT_CODE_SHELL,
  TOOL_RESULT_AUTHORIZED_IMAGES,
  TOOL_RESULT_SHELL_CHANNELS,
  type AuthorizedToolImage,
  type CloudBrowserBridge,
  type ToolContext,
  type ToolProcessIdentity,
  type ToolResult,
  type ToolUpdateCallback,
} from "../tools/types.js";
import { isolateToolProcessLaunch } from "../tools/process-isolation.js";
import { recordTaskProcess, TASK_PROCESS_OWNER_ENV, taskProcessOwnerName } from "../shared/task-processes.js";
import { resolveToolProcessIdentity } from "../tools/shell.js";
import { toolStateEnvironment } from "@stella/contracts/cloud-tool-home";
import { acquireAbortLatch } from "../agent-core/abort-bridge.js";
import {
  CODE_RUNTIME_PROCESS_ARG,
  noteCodeRuntimeProcess,
  registerSleepHold,
  takeSleepCarry,
} from "../shared/sleep-holds.js";
import { enteredValues, rememberEnteredValue } from "../shared/entered-values.js";
import { markNewDownloads } from "./new-downloads.js";
import {
  agentBrowserOwnerId,
  getStellaBrowserSessionId,
  getStellaComputerSessionId,
} from "../tools/stella-computer-session.js";
import {
  maybeRequestBrowserExtensionConnect,
  type BrowserExtensionConnectRequester,
} from "../tools/browser-extension-offer.js";
import {
  createBrowserSession,
  WORKER_BOUND_BACKEND_PARAM,
  type BrowserBackend,
  type BrowserChainOptions,
  type BrowserChainStep,
  type BrowserCommandParams,
  type BrowserSessionAction,
  type BrowserSessionClient,
  type BrowserSessionOptions,
} from "../browser-use/client.js";
import {
  createSkyClient,
  type AuthorizeApp,
  type SkyClient,
} from "./client.js";
import { createNodeReplWorkerSource } from "./kernel-worker.js";
import { resolveNodeReplWorkerAssetPath } from "./worker-asset.js";
import {
  CODE_POSITIONAL_ARG_KEY,
  codeRuntimeErrorHint,
  directCodeToolMessage,
  repairCodeToolArgs,
  resolveCodeToolName,
  teachArgumentError,
  unknownCodeToolMessage,
} from "../tools/code-call-guide.js";
import { cellDeclarationsAsVar } from "../tools/code-cell-source.js";
import { ensureBrowserWorkerApiSource } from "../browser-use/worker-api-source.js";
import {
  TASK_TABS_FIRST_SWEEP_DELAY_MS,
  TASK_TABS_SWEEP_INTERVAL_MS,
  type TaskTabs,
} from "../browser-use/task-tabs.js";
import {
  BrowserSecretMaskRun,
  browserSecretVault,
  protectActionData,
  protectHar,
  rememberFilledSecret,
  siteOfUrl,
  substituteBrowserPlaceholders,
  withoutTypedText,
  type BrowserSecretVault,
} from "@stella/node-shared/browser/secret-masking.js";
import { saveBrowserScreenshot } from "./browser-screenshot-store.js";
import { resolveStatePath } from "@stella/node-shared/cli/shared.js";
import { expandHomePath, toolContextHome } from "../tools/utils.js";
import type { ComputerUseSession } from "./session.js";
import {
  DEFAULT_NODE_REPL_TOOL_DRAIN_TIMEOUT_MS,
  MAX_NODE_REPL_CODE_BYTES,
  MAX_NODE_REPL_OUTPUT_BYTES,
  MAX_NODE_REPL_PENDING_BROWSER_CALLS,
  MAX_NODE_REPL_PENDING_CONNECT_CALLS,
  MAX_NODE_REPL_PENDING_SKY_CALLS,
  MAX_NODE_REPL_PENDING_TOOL_CALLS,
  MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES,
  NODE_REPL_TOOL_DESCRIBE_NAME,
  NODE_REPL_TOOL_HISTORY_NAME,
  NODE_REPL_TOOL_MEMORY_NAME,
  NODE_REPL_TOOL_SEARCH_NAME,
  type CodeShellQuoting,
  type ConnectMethod,
  type NodeReplContentItem,
  type NodeReplResetReason,
  type NodeReplResetReceipt,
  type NodeReplWorkerData,
  type ParentToNodeReplWorkerMessage,
  type SerializedError,
  type SkyMethod,
  type WorkerToNodeReplParentMessage,
} from "./protocol.js";
import {
  CODE_TOOL_NAME,
  LEGACY_NODE_REPL_TOOL_NAME,
} from "../tools/code-tool.js";
import type { ReplConnectClient } from "../connectors/connect-service.js";
import { resolveToolFallbackCwd } from "../tools/cwd.js";
import { handsOnKey, noteHandsOn } from "../tools/hands-on.js";
import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import {
  CODE_AGENT_TOOLS,
  CODE_AGENT_VALUE_TOOLS,
  codeAgentToolBridge,
  codeAgentToolValue,
  orchestratorBridgeThread,
  codeModeEnv,
  workerCodeMode,
} from "@stella/contracts/worker-code-mode";
import {
  BrowserText,
  sanitizeToolError,
  sanitizeToolVisibleText,
} from "../tools/safety.js";
import { stellaAgentCodeEnvironment } from "../tools/stella-agent-env.js";
import { redactSecureValuesInText } from "../shared/secure-value-redaction.js";
import { resolveDefaultShell } from "../tools/shell/launch.js";
import { existsSync, realpathSync } from "node:fs";
import { inputBlockCollisionHint, parseInputBlocks } from "./input-blocks.js";
import { CHAT_SHOWN_TOOLS, type CodeShownCall } from "@stella/contracts/code-nested-tools";
import { codeShownCall } from "../tools/tool-result-format.js";

const browserDownloadsDir = (
  context: Pick<ToolContext, "stellaDataDir">,
  browserSessionId: string,
) =>
  path.join(
    context.stellaDataDir?.trim()
      ? path.resolve(context.stellaDataDir)
      : resolveStatePath(),
    ...inAppBrowserDownloadsSegments(browserSessionId),
  );

const DEFAULT_EVAL_TIMEOUT_MS = 11 * 60_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const CODE_MODE_CELL_YIELD_MS = 150_000;
const DEFAULT_IDLE_TIMEOUT_MS = 4 * 60 * 60_000;
const TASK_IDLE_TIMEOUT_MS = 30 * 60_000;
const SLEEP_AFTER_CODE_IDLE_MS = 10 * 60_000;
const SLEEP_CARRY_KEY = "code-kernels";
const SLEEP_CLOSED_NOTICE = `[This code runtime is new: the previous one closed while Stella slept after ${SLEEP_AFTER_CODE_IDLE_MS / 60_000} minutes with no cell, so earlier bindings are gone.]`;
const DEFAULT_KERNEL_DISPOSE_TIMEOUT_MS = 10_000;
const DEFAULT_COMPLETED_CELL_RETENTION_MS = 5 * 60_000;
const DEFAULT_MAX_RETAINED_CELLS = 128;

const CODE_JOB_OUTPUT_HEAD_CHARS = 16 * 1024;
const CODE_JOB_OUTPUT_TAIL_CHARS = 48 * 1024;
const CODE_JOB_STOP_WAIT_MS = 1_500;
const CODE_SHELL_TOOL = "$sh";
const CODE_SHELL_DEFAULT_OUTPUT_TOKENS = 250_000;

type CodeShell = Readonly<{
  path: string;
  quoting: CodeShellQuoting;
  stderrSplit: "bash" | "zsh" | undefined;
}>;

const posixShellKind = (shell: string): "bash" | "zsh" | undefined => {
  const name = path.basename(shell.replace(/\\/g, "/")).toLowerCase().replace(/\.exe$/u, "");
  return name === "bash" || name === "zsh" ? name : undefined;
};

const windowsGitBash = (environment: NodeJS.ProcessEnv): string | undefined => {
  const win = path.win32;
  const pathValue =
    Object.entries(environment).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  const pathDirs = pathValue.split(";").map((entry) => entry.trim()).filter(Boolean);
  const systemRoot = (environment.SystemRoot ?? "C:\\Windows").toLowerCase();
  const roots = [
    environment.ProgramW6432,
    environment.ProgramFiles,
    environment["ProgramFiles(x86)"],
    environment.LOCALAPPDATA ? win.join(environment.LOCALAPPDATA, "Programs") : undefined,
  ].filter((root): root is string => Boolean(root?.trim()));
  const candidates = [
    ...roots.map((root) => win.join(root, "Git", "bin", "bash.exe")),
    // git.exe lives in <Git>\cmd or <Git>\mingw64\bin; Git Bash is <Git>\bin\bash.exe.
    ...pathDirs
      .filter((dir) => existsSync(win.join(dir, "git.exe")))
      .flatMap((dir) => [win.join(dir, "..", "bin", "bash.exe"), win.join(dir, "..", "..", "bin", "bash.exe")]),
    // System32\bash.exe and the WindowsApps alias start WSL, a different machine's shell.
    ...pathDirs
      .filter((dir) => !dir.toLowerCase().startsWith(systemRoot) && !/\\windowsapps\\?$/i.test(dir))
      .map((dir) => win.join(dir, "bash.exe")),
  ];
  return candidates.find((candidate) => existsSync(candidate));
};

let resolvedCodeShell: CodeShell | undefined;

const resolveCodeShell = (): CodeShell => {
  if (resolvedCodeShell) return resolvedCodeShell;
  if (process.platform === "win32") {
    const gitBash = windowsGitBash(process.env);
    if (gitBash) {
      resolvedCodeShell = { path: gitBash, quoting: "posix", stderrSplit: "bash" };
    } else {
      const fallback = resolveDefaultShell();
      const name = path.win32.basename(fallback).toLowerCase();
      resolvedCodeShell = {
        path: fallback,
        quoting: name.startsWith("cmd") ? "cmd" : "powershell",
        stderrSplit: undefined,
      };
    }
    return resolvedCodeShell;
  }
  const preferred = resolveDefaultShell();
  const shell = posixShellKind(preferred)
    ? preferred
    : resolveDefaultShell(process.platform, process.env, { userShell: "bash" });
  resolvedCodeShell = { path: shell, quoting: "posix", stderrSplit: posixShellKind(shell) };
  return resolvedCodeShell;
};

const codeShellCommand = (
  command: string,
  split: CodeShell["stderrSplit"],
  marker: string,
): string => {
  if (!split) return command;
  const status = split === "bash" ? "${PIPESTATUS[0]}" : "${pipestatus[1]}";
  return `{ {\n${command}\n} 2>&1 1>&3 3>&- | sed 's/^/${marker}/'; __stella_sh_status=${status}; } 3>&1\nexit $__stella_sh_status`;
};

const splitCodeShellOutput = (
  output: string,
  marker: string | undefined,
): { stdout: string; stderr: string } => {
  if (!marker || !output.includes(marker)) return { stdout: output, stderr: "" };
  const stdout: string[] = [];
  const stderr: string[] = [];
  for (const line of output.split("\n")) {
    if (line.startsWith(marker)) stderr.push(line.slice(marker.length));
    else stdout.push(line);
  }
  return { stdout: stdout.join("\n"), stderr: stderr.join("\n").replace(/\n+$/, "") };
};

const headTail = (text: string, head: number, tail: number): string =>
  text.length <= head + tail
    ? text
    : `${text.slice(0, head)}\n… ${text.length - head - tail} characters omitted …\n${text.slice(-tail)}`;

export type NodeReplToolSearchResult = {
  name: string;
  signature: string;
  description?: string;
  access?: string;
  dotNotation?: boolean;
};

export type NodeReplEvaluationResult = Readonly<{
  output: string;
  content: readonly NodeReplContentItem[];
  generation: number;
  reset?: NodeReplResetReceipt;
  mapArtifacts?: readonly MapRouteArtifact[];
  responseMeta?: BrowserUseResponseMeta;
}>;

export type NodeReplCellObservation = Readonly<{
  cellId: string;
  generation: number;
  status: "running" | "completed" | "failed";
  elapsedMs: number;
  fromCursor: number;
  cursor: number;
  output?: string;
  content?: readonly NodeReplContentItem[];
  reset?: NodeReplResetReceipt;
  error?: string;
  mapArtifacts?: readonly MapRouteArtifact[];
  shownCalls?: readonly CodeShownCall[];
  pictures?: readonly AuthorizedToolImage[];
  browserText?: BrowserText;
  responseMeta?: BrowserUseResponseMeta;
  detachedCellId?: string;
}>;

export type NodeReplKernelManagerOptions = {
  browserBinPath?: string;
  sessionFactory?: ComputerUseSessionFactory;
  authorizeApp?: AuthorizeApp;
  browserSessionFactory?: (
    options: BrowserSessionOptions,
  ) => BrowserSessionClient;
  requestBrowserExtensionConnect?: BrowserExtensionConnectRequester;
  disposeSession?: (sessionId: string) => void | Promise<void>;
  evalTimeoutMs?: number;
  commandTimeoutMs?: number;
  idleTimeoutMs?: number;
  toolDrainTimeoutMs?: number;
  disposeTimeoutMs?: number;
  cellRetentionMs?: number;
  maxRetainedCells?: number;
  executeTool?: (
    toolName: string,
    args: Record<string, unknown>,
    context: ToolContext,
    signal?: AbortSignal,
    onUpdate?: ToolUpdateCallback,
  ) => Promise<ToolResult>;
  toolHoldsCell?: (toolName: string) => boolean;
  /** executeTool's Bash keeps stdout and stderr apart when a `code` cell's `sh` asks (TOOL_CONTEXT_CODE_SHELL). */
  nativeShellChannels?: boolean;
  connectClient?: ReplConnectClient;
  cloudBrowser?: CloudBrowserBridge;
  searchTools?: (
    query: string,
    context: ToolContext,
    limit?: number,
  ) => Promise<NodeReplToolSearchResult[]> | NodeReplToolSearchResult[];
  describeTool?: (
    name: string,
    context: ToolContext,
    cursor?: number,
  ) => Promise<unknown> | unknown;
  toolParameters?: (name: string) => Record<string, unknown> | undefined;
  queryHistory?: (
    args: Record<string, unknown>,
    context: ToolContext,
  ) => Promise<unknown>;
  memory?: NodeReplMemoryHost;
  taskTabs?: TaskTabs;
};

export type NodeReplMemoryHost = Readonly<{
  available: (context: ToolContext) => boolean;
  call: (
    args: Record<string, unknown>,
    context: ToolContext,
  ) => Promise<unknown>;
}>;

export type ComputerUseSessionFactoryOptions = Readonly<{
  sessionId: string;
  cwd: string;
  getSignal: () => AbortSignal | undefined;
  timeoutMs: number;
}>;

export type ComputerUseSessionFactory = (
  options: ComputerUseSessionFactoryOptions,
) => ComputerUseSession;

export type EvaluateOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  onToolResult?: (result: ToolResult) => void;
  onToolUpdate?: ToolUpdateCallback;
  onResponseMeta?: (meta: BrowserUseResponseMeta) => void;
  onContent?: (item: NodeReplContentItem, cursor: number) => void;
  onShownCall?: (call: CodeShownCall) => void;
  onPicture?: (image: AuthorizedToolImage) => void;
};

class KernelTerminatedError extends Error {
  readonly requestedAt: number;

  constructor(
    message: string,
    readonly resetReason: NodeReplResetReason,
    requestedAt = Date.now(),
    readonly resetReceipt?: NodeReplResetReceipt,
  ) {
    super(message);
    this.name = "KernelTerminatedError";
    this.requestedAt = requestedAt;
  }
}

const NODE_REPL_UNCAUGHT_ERROR_NAME = "NodeReplUncaughtError";

const BLOCKED_NODE_MODULE_RE =
  /(?:from\s*|import\s*\(\s*|require\s*\(\s*)["'](?:node:)?(?:child_process|process|worker_threads)["']|process\s*\.\s*(?:binding|getBuiltinModule|dlopen)/;

const CONNECT_METHODS = new Set<ConnectMethod>([
  "discover",
  "connectors",
  "addMcp",
  "remove",
]);

const CONNECTOR_TOOL_NAMES_TIMEOUT_MS = 10_000;
const mentionsTools = (code: string): boolean => /\btools\b|\bALL_TOOLS\b/u.test(code);
const TOOLS_REF_RE = /\btools\b/gu;
const DIRECT_KNOWN_TOOL_ACCESS_RE = /^\s*\.\s*([A-Za-z_$][A-Za-z0-9_$]*)/;

const needsEagerConnectorNames = (
  code: string,
  allowedSet: ReadonlySet<string>,
): boolean => {
  if (!mentionsTools(code)) return false;
  if (/\bALL_TOOLS\b/u.test(code)) return true;
  TOOLS_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOOLS_REF_RE.exec(code)) !== null) {
    const before = match.index > 0 ? code[match.index - 1] : "";
    if (before === ".") continue;
    const after = code.slice(match.index + 5);
    const prop = DIRECT_KNOWN_TOOL_ACCESS_RE.exec(after);
    if (!prop) return true;
    const name = prop[1]!;
    if (name.startsWith("$") || !allowedSet.has(name)) return true;
  }
  return false;
};

const SKY_METHODS = new Set<SkyMethod>([
  "list_apps",
  "list_windows",
  "get_app_state",
  "wait_for_change",
  "click",
  "drag",
  "perform_secondary_action",
  "press_key",
  "scroll",
  "select_text",
  "set_value",
  "type_text",
  "batch",
]);

const abortError = (signal: AbortSignal) =>
  signal.reason instanceof Error
    ? signal.reason
    : new Error("Code evaluation aborted.");

const byteLength = (value: string) => Buffer.byteLength(value, "utf8");

const serializedSize = (value: unknown): number => {
  try {
    return byteLength(JSON.stringify(value) ?? "");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

const exceedsSerializedSize = (value: unknown, maxBytes: number): boolean => {
  if (typeof value === "string") {
    if (value.length * 6 + 2 <= maxBytes) return false;
    return serializedSize(value) > maxBytes;
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    typeof value === "number"
  ) {
    return maxBytes < 5;
  }
  if (typeof value === "bigint") return true;
  let total = 0;
  let needsExact = false;
  const seen = new Set<object>();
  const walk = (v: unknown): boolean => {
    if (v === null || v === undefined) {
      total += 4;
      return total <= maxBytes;
    }
    const t = typeof v;
    if (t === "string") {
      total += (v as string).length * 6 + 2;
      return total <= maxBytes;
    }
    if (t === "boolean") {
      total += 5;
      return total <= maxBytes;
    }
    if (t === "number") {
      total += 24;
      return total <= maxBytes;
    }
    if (t === "bigint") return false;
    if (t !== "object") return true;
    const obj = v as Record<string, unknown>;
    if (typeof obj.toJSON === "function") {
      needsExact = true;
      return false;
    }
    if (seen.has(obj)) return false;
    seen.add(obj);
    if (Array.isArray(obj)) {
      total += 2;
      for (let i = 0; i < obj.length; i++) {
        total += 1;
        if (!walk(obj[i])) {
          seen.delete(obj);
          return false;
        }
      }
      seen.delete(obj);
      return total <= maxBytes;
    }
    total += 2;
    for (const key in obj) {
      if (!Object.hasOwn(obj, key)) continue;
      total += key.length * 6 + 4;
      if (total > maxBytes || !walk(obj[key])) {
        seen.delete(obj);
        return false;
      }
    }
    seen.delete(obj);
    return total <= maxBytes;
  };
  if (walk(value)) return false;
  if (needsExact || total > maxBytes) {
    return serializedSize(value) > maxBytes;
  }
  return true;
};

const contentItemUpperBoundBytes = (item: NodeReplContentItem): number => {
  if (item.type === "text") return item.text.length * 6 + 32;
  return serializedSize(item) + 2;
};

const sameStringArray = (
  left: readonly string[],
  right: readonly string[],
): boolean => {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
};

const sanitizedBrowserUrl = (rawUrl: string): string | undefined => {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return undefined;
  }
};

const browserPageOrigin = (rawUrl: string): string | undefined => {
  try {
    const origin = new URL(rawUrl).origin;
    return origin === "null" ? undefined : origin;
  } catch {
    return undefined;
  }
};

const serializeError = (error: unknown): SerializedError => {
  const truncate = (value: string, maxBytes: number) =>
    byteLength(value) <= maxBytes
      ? value
      : Buffer.from(value).subarray(0, maxBytes).toString("utf8");
  if (error instanceof Error) {
    return {
      name: truncate(error.name || "Error", 256),
      message: truncate(error.message || String(error), 16_384),
      ...(error.stack ? { stack: truncate(error.stack, 65_536) } : {}),
    };
  }
  return { name: "Error", message: truncate(String(error), 16_384) };
};

const deserializeError = (error: SerializedError): Error => {
  const result = new Error(error.message);
  result.name = error.name;
  if (error.stack) result.stack = error.stack;
  return result;
};

type ActiveEvaluation = {
  id: number;
  inputCollision?: { line: number; opener: number };
  code: string;
  controller: AbortController;
  cancelTimeout: () => void;
  timeoutMs: number;
  remainingMs: number;
  clockStartedAt: number;
  held: number;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (result: NodeReplEvaluationResult) => void;
  reject: (error: Error) => void;
  context: ToolContext;
  allowedToolNameSet: ReadonlySet<string>;
  connectorToolNames: Set<string>;
  connectorsLoaded?: Promise<void>;
  onToolResult?: (result: ToolResult) => void;
  onToolUpdate?: ToolUpdateCallback;
  onResponseMeta?: (meta: BrowserUseResponseMeta) => void;
  resetRequestedAt?: number;
  mapArtifacts: MapRouteArtifact[];
  nestedCalls: Map<string, number>;
  responseMeta?: BrowserUseResponseMeta;
  content: NodeReplContentItem[];
  contentBytesUpperBound: number;
  nextContentCursor: number;
  onContent?: (item: NodeReplContentItem, cursor: number) => void;
  onShownCall?: (call: CodeShownCall) => void;
  onPicture?: (image: AuthorizedToolImage) => void;
  browserActivity: {
    callCount: number;
    mutated: boolean;
    screenshotAttachments: BrowserScreenshotAttachment[];
    terminalLifecycle: boolean;
    lastAction?: string;
    lastBackend?: BrowserBackend;
    presentationAction?: {
      action: string;
      tabId?: number;
      backend: BrowserBackend;
    };
  };
};

type BrowserScreenshotAttachment = Readonly<{
  path: string;
  mimeType: "image/jpeg" | "image/png";
}>;

type BrowserPresentationTab = Readonly<{
  tabId: number;
  active: boolean;
  url?: string;
}>;

type BrowserPresentationTabs = Readonly<{
  tabs: BrowserPresentationTab[];
  activeTabId?: number;
}>;

type ScreenshotSavePaths = {
  command?: string;
  steps: Map<number, string>;
};

const BROWSER_METHODS = new Set(["command", "chain", "use", "downloads"]);
const MAX_LISTED_BROWSER_DOWNLOADS = 50;
const READ_ONLY_BROWSER_ACTIONS = new Set([
  "healthcheck",
  "url",
  "title",
  "screenshot",
  "snapshot",
  "content",
  "gettext",
  "getattribute",
  "innertext",
  "innerhtml",
  "inputvalue",
  "boundingbox",
  "isvisible",
  "isenabled",
  "ischecked",
  "count",
  "styles",
  "requests",
  "responsebody",
  "cookies_get",
  "tab_list",
  "wait",
  "waitforurl",
]);
const BROWSER_PRESENTATION_ACTIONS = new Set([
  "tab_close",
  "click",
  "dblclick",
  "drag",
  "press",
  "type",
  "inserttext",
  "fill",
  "select",
  "check",
  "uncheck",
  "scroll",
  "navigate",
  "back",
  "forward",
  "reload",
  "dialog",
  "download",
  "input_keyboard",
  "input_mouse",
  "keyboard",
  "mouse",
  "mousemove",
  "wheel",
]);
const BROWSER_PRESENTATION_TIMEOUT_MS = 10_000;
export const NODE_REPL_EXCLUDED_TOOL_NAMES: ReadonlySet<string> = new Set([
  CODE_TOOL_NAME,
  LEGACY_NODE_REPL_TOOL_NAME,
  "multi_tool_use_parallel",
]);

const replToolNamesForContext = (context: ToolContext): string[] => {
  const agentTools = context.codeAgentTools;
  // A task's cards are agent tools only in code mode; Stella's own code keeps ask_user as a direct call.
  const bridged = (name: string) =>
    CODE_AGENT_TOOLS.includes(name) &&
    (workerCodeMode(context.agentType) || !CODE_AGENT_VALUE_TOOLS.includes(name));
  const names = agentTools
    ? [
        ...(context.allowedToolNames ?? []).filter((name) => !bridged(name)),
        ...agentTools.map((tool) => tool.name),
      ]
    : (context.allowedToolNames ?? []);
  return [...new Set(names)].filter(
    (name) => !NODE_REPL_EXCLUDED_TOOL_NAMES.has(name) && !name.startsWith("$"),
  );
};

const JAVASCRIPT_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const replToolAccess = (name: string): string =>
  JAVASCRIPT_IDENTIFIER_RE.test(name)
    ? `tools.${name}`
    : `tools[${JSON.stringify(name)}]`;

const enrichToolSearchResults = (
  results: readonly NodeReplToolSearchResult[],
): NodeReplToolSearchResult[] =>
  results.map((result) => {
    const access = replToolAccess(result.name);
    const legacyPrefix = `tools.${result.name}`;
    const signature = result.signature.startsWith(legacyPrefix)
      ? `${access}${result.signature.slice(legacyPrefix.length)}`
      : result.signature;
    return {
      ...result,
      signature,
      access,
      dotNotation: JAVASCRIPT_IDENTIFIER_RE.test(result.name),
    };
  });

const formatNodeReplContent = (
  content: readonly NodeReplContentItem[],
): string =>
  content
    .map((item) => {
      if (item.type === "text") return item.text;
      if (item.type === "image") {
        if (item.alreadyAttached) {
          return `[stella-image-already-attached] path=${JSON.stringify(item.path)}`;
        }
        const mimeType = item.mimeType ? ` inline=${item.mimeType}` : "";
        const detail = item.detail ? ` detail=${item.detail}` : "";
        return `[stella-attach-image]${mimeType}${detail} path=${JSON.stringify(item.path)}`;
      }
      const mimeType = item.mimeType ? ` mime=${item.mimeType}` : "";
      return `[node-repl-audio]${mimeType} path=${JSON.stringify(item.path)}`;
    })
    .filter(Boolean)
    .join("\n");

const isNodeReplContentItem = (
  value: unknown,
): value is NodeReplContentItem => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (item.type === "text") return typeof item.text === "string";
  if (item.type === "image") {
    return typeof item.path === "string" && path.isAbsolute(item.path);
  }
  return (
    item.type === "audio" &&
    typeof item.path === "string" &&
    path.isAbsolute(item.path)
  );
};

const resetReceipt = (
  generation: number,
  reason: NodeReplResetReason,
  requestedAt = Date.now(),
): NodeReplResetReceipt => ({
  reset: true,
  reason,
  previousGeneration: generation,
  nextGeneration: generation + 1,
  bindingsDiscarded: true,
  requestedAt,
});

export type NodeReplTransport = {
  on(event: "message", listener: (message: unknown) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (code: number | null) => void): unknown;
  postMessage(message: ParentToNodeReplWorkerMessage): void;
  ref(): void;
  unref(): void;
  terminate(): Promise<unknown>;
};

export const isBunNodeReplRuntime = (
  versions: NodeJS.ProcessVersions & { bun?: string } = process.versions,
) => Boolean(versions.bun);

const nodeReplExecutable = (env: NodeJS.ProcessEnv): string =>
  env.STELLA_NODE_BIN?.trim() ||
  env.STELLA_HOST_EXECUTABLE_PATH?.trim() ||
  "node";

export const nodeReplChildUsesElectronRuntime = (
  env: NodeJS.ProcessEnv = process.env,
): boolean => {
  if (env.STELLA_NODE_IS_ELECTRON?.trim() === "1") return true;
  const executable = nodeReplExecutable(env);
  if (executable === env.STELLA_HOST_EXECUTABLE_PATH?.trim()) return true;
  return /^electron(\.exe)?$/i.test(path.basename(executable));
};

export type NodeReplProcessIsolation = Readonly<{
  identity: ToolProcessIdentity;
  cwd: string;
  stateRoot?: string;
}>;

export type NodeReplProcessOwner = Readonly<{
  label: string;
  taskOwner?: string;
  stellaDataDir?: string;
}>;

type ExternalNodeReplTransportOptions = Readonly<{
  env?: NodeJS.ProcessEnv;
  spawnProcess?: typeof spawn;
  isolation?: NodeReplProcessIsolation;
  owner?: NodeReplProcessOwner;
}>;

const isolatedNodeReplEnvironment = (
  isolation: NodeReplProcessIsolation,
): NodeJS.ProcessEnv => ({
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: isolation.identity.home,
  USER: isolation.identity.user,
  LOGNAME: isolation.identity.user,
  ...toolStateEnvironment(isolation.stateRoot ?? isolation.identity.home),
  LANG: "C.UTF-8",
});

/**
 * Bun cannot host the hardened REPL in-process. ChildProcess `error` events do
 * not cover errors emitted by the separate stdin Socket: when a Windows child
 * closes during bootstrap, an unobserved stdin EPIPE is fatal to the runtime
 * worker.
 */
export const createExternalNodeReplTransport = (
  source: string,
  workerData: NodeReplWorkerData,
  options: ExternalNodeReplTransportOptions = {},
): NodeReplTransport => {
  const env = options.env ?? process.env;
  const executable = nodeReplExecutable(env);
  const isolation = options.isolation;
  const owner = options.owner;
  const assetPath =
    !isolation && !options.spawnProcess
      ? resolveNodeReplWorkerAssetPath(source)
      : null;
  const entryArg = assetPath ?? "-";
  const commandArgs = owner
    ? [entryArg, `${CODE_RUNTIME_PROCESS_ARG}${owner.label.replace(/[^\w.:-]/g, "_").slice(0, 120)}`]
    : [entryArg];
  const launch = isolation
    ? isolateToolProcessLaunch({
        command: executable,
        commandArgs,
        identity: isolation.identity,
      })
    : { command: executable, args: commandArgs };
  const { child } = spawnContained(isolation ? undefined : "code", launch.command, launch.args, {
    env: {
      ...(isolation ? isolatedNodeReplEnvironment(isolation) : env),
      ...(nodeReplChildUsesElectronRuntime(env)
        ? { ELECTRON_RUN_AS_NODE: "1" }
        : {}),
      ...(owner?.taskOwner ? { [TASK_PROCESS_OWNER_ENV]: taskProcessOwnerName(owner.taskOwner) } : {}),
      STELLA_NODE_REPL_WORKER_DATA: JSON.stringify(workerData),
    },
    // The task's folder, as process.cwd() says inside it: a relative fs path in a cell otherwise lands in the
    // runtime's own folder, which is inside Stella's checkout, and a file left there stops every update going in.
    cwd: isolation ? isolation.cwd : workerData.cwd,
    stdio: assetPath
      ? ["ignore", "ignore", "ignore", "ipc"]
      : ["pipe", "ignore", "ignore", "ipc"],
    windowsHide: true,
    ...("nativeIdentity" in launch && launch.nativeIdentity
      ? { uid: launch.nativeIdentity.uid, gid: launch.nativeIdentity.gid }
      : {}),
  }, options.spawnProcess);

  const errorListeners = new Set<(error: Error) => void>();
  const bufferedErrors: Error[] = [];
  const forwardError = (error: Error) => {
    if (errorListeners.size === 0) {
      bufferedErrors.push(error);
      return;
    }
    for (const listener of errorListeners) listener(error);
  };

  child.on("error", forwardError);
  if (!assetPath) {
    child.stdin?.on("error", forwardError);
  }
  if (owner) child.once("exit", noteCodeRuntimeProcess(child.pid));
  // Windows hides every process's environment: the task's ledger is what names and ends its runtime there.
  if (owner?.taskOwner && process.platform === "win32") {
    const ended = recordTaskProcess({ [TASK_PROCESS_OWNER_ENV]: owner.taskOwner }, child.pid, owner.stellaDataDir);
    child.once("exit", ended);
  }
  if (!assetPath) {
    try {
      if (!child.stdin) {
        forwardError(new Error("Code worker child stdin is unavailable."));
      } else {
        child.stdin.end(source);
      }
    } catch (error) {
      forwardError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  return {
    on(event, listener) {
      if (event === "error") {
        const errorListener = listener as (error: Error) => void;
        errorListeners.add(errorListener);
        if (bufferedErrors.length > 0) {
          const pending = bufferedErrors.splice(0);
          queueMicrotask(() => {
            for (const error of pending) errorListener(error);
          });
        }
        return child;
      }
      child.on(event, listener as never);
      return child;
    },
    postMessage(message) {
      if (!child.connected) {
        throw new Error("Code worker child transport is not connected.");
      }
      child.send(message);
    },
    ref() {
      child.ref();
      child.channel?.ref?.();
    },
    unref() {
      child.unref();
      child.channel?.unref?.();
    },
    async terminate() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    },
  };
};

export type StandbyNodeReplWorker = {
  readonly isAlive: () => boolean;
  bind(
    workerData: NodeReplWorkerData,
    owner?: NodeReplProcessOwner,
  ): NodeReplTransport;
  terminate(): void;
};

const createStandbyNodeReplTransport = (
  source: string,
  env: NodeJS.ProcessEnv = process.env,
  onDead?: () => void,
): StandbyNodeReplWorker | null => {
  const executable = nodeReplExecutable(env);
  const assetPath = resolveNodeReplWorkerAssetPath(source);
  if (!assetPath) return null;
  let child: ChildProcess;
  try {
    // Marked as a code runtime like a fresh one (`CODE_RUNTIME_PROCESS_ARG`): Linux finds a worker's code runtimes by
    // their command line, and an idle standby must not count as live child work that keeps the runtime from sleeping.
    child = spawnContained("code", executable, [assetPath, `${CODE_RUNTIME_PROCESS_ARG}standby`], {
      env: {
        ...env,
        ...(nodeReplChildUsesElectronRuntime(env)
          ? { ELECTRON_RUN_AS_NODE: "1" }
          : {}),
        STELLA_NODE_REPL_STANDBY: "1",
      },
      cwd: os.tmpdir(),
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    }).child;
  } catch {
    return null;
  }
  child.unref();
  child.channel?.unref?.();

  let dead = false;
  let bound = false;
  let standbyReady = false;
  let exitCode: number | null = null;
  const standbyErrors: Error[] = [];
  let resolveReady!: () => void;
  const readyPromise = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });

  const markDead = () => {
    if (dead) return;
    dead = true;
    resolveReady();
    onDead?.();
  };

  child.once("exit", noteCodeRuntimeProcess(child.pid));

  const onStandbyMessage = (message: unknown) => {
    if (
      !bound &&
      message &&
      typeof message === "object" &&
      (message as { type?: unknown }).type === "standby_ready"
    ) {
      standbyReady = true;
      child.off("message", onStandbyMessage);
      resolveReady();
    }
  };
  const onStandbyError = (error: Error) => {
    standbyErrors.push(error);
    markDead();
  };
  const onStandbyExit = (code: number | null) => {
    exitCode = code;
    markDead();
  };

  child.on("message", onStandbyMessage);
  child.on("error", onStandbyError);
  child.once("exit", onStandbyExit);

  return {
    isAlive: () => !dead && !bound && child.connected && child.exitCode === null && child.signalCode === null,
    terminate: () => {
      if (bound) return;
      dead = true;
      child.off("message", onStandbyMessage);
      child.off("error", onStandbyError);
      child.off("exit", onStandbyExit);
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill();
        } catch {}
      }
    },
    bind(workerData, owner) {
      bound = true;
      child.off("message", onStandbyMessage);
      child.off("error", onStandbyError);
      child.off("exit", onStandbyExit);
      if (owner?.taskOwner && process.platform === "win32") {
        const ended = recordTaskProcess(
          { [TASK_PROCESS_OWNER_ENV]: owner.taskOwner },
          child.pid,
          owner.stellaDataDir,
        );
        child.once("exit", ended);
      }
      const messageListeners = new Set<(message: unknown) => void>();
      const errorListeners = new Set<(error: Error) => void>();
      const exitListeners = new Set<(code: number | null) => void>();
      const bufferedMessages: unknown[] = [];
      const bufferedErrors: Error[] = [...standbyErrors];

      const forwardMessage = (message: unknown) => {
        if (
          message &&
          typeof message === "object" &&
          (message as { type?: unknown }).type === "standby_ready"
        ) {
          standbyReady = true;
          resolveReady();
          return;
        }
        if (messageListeners.size === 0) {
          bufferedMessages.push(message);
          return;
        }
        for (const listener of messageListeners) listener(message);
      };
      const forwardError = (error: Error) => {
        if (errorListeners.size === 0) {
          bufferedErrors.push(error);
          return;
        }
        for (const listener of errorListeners) listener(error);
      };
      const forwardExit = (code: number | null) => {
        dead = true;
        exitCode = code;
        for (const listener of exitListeners) listener(code);
      };

      child.on("message", forwardMessage);
      child.on("error", forwardError);
      child.once("exit", forwardExit);

      const processTitle = owner
        ? `${CODE_RUNTIME_PROCESS_ARG}${owner.label.replace(/[^\w.:-]/g, "_").slice(0, 120)}`
        : undefined;
      const sendBind = () => {
        if (dead || !child.connected) return;
        try {
          child.send({
            type: "bind",
            workerData,
            ...(processTitle ? { processTitle } : {}),
          } satisfies ParentToNodeReplWorkerMessage);
        } catch (error) {
          forwardError(error instanceof Error ? error : new Error(String(error)));
        }
      };
      if (standbyReady) {
        sendBind();
      } else {
        void readyPromise.then(sendBind);
      }

      return {
        on(event, listener) {
          if (event === "message") {
            const msgListener = listener as (message: unknown) => void;
            messageListeners.add(msgListener);
            if (bufferedMessages.length > 0) {
              const pending = bufferedMessages.splice(0);
              queueMicrotask(() => {
                for (const msg of pending) msgListener(msg);
              });
            }
            return child;
          }
          if (event === "error") {
            const errListener = listener as (error: Error) => void;
            errorListeners.add(errListener);
            if (bufferedErrors.length > 0) {
              const pending = bufferedErrors.splice(0);
              queueMicrotask(() => {
                for (const err of pending) errListener(err);
              });
            }
            return child;
          }
          const exitListener = listener as (code: number | null) => void;
          exitListeners.add(exitListener);
          if (dead) {
            queueMicrotask(() => exitListener(exitCode));
          }
          return child;
        },
        postMessage(message) {
          if (!child.connected) {
            throw new Error("Code worker child transport is not connected.");
          }
          child.send(message);
        },
        ref() {
          child.ref();
          child.channel?.ref?.();
        },
        unref() {
          child.unref();
          child.channel?.unref?.();
        },
        async terminate() {
          if (child.exitCode === null && child.signalCode === null) child.kill();
        },
      };
    },
  };
};

// A code runtime never runs inside Stella's own checkout: a relative write there (a scratch script, a download) is a
// file no version has, and the launcher refuses to sign any update while one is left. A task without a folder of its
// own, or whose folder is inside the checkout, gets the home folder.
const realOr = (dir: string) => {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
};
const codeRuntimeCwd = (preferred: string | undefined, appDir: string | undefined): string => {
  const cwd = resolveToolFallbackCwd(preferred?.trim() ? preferred : os.homedir());
  if (!appDir?.trim()) return cwd;
  const inside = path.relative(realOr(appDir), realOr(cwd));
  const outside = inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside);
  return outside ? cwd : os.homedir();
};

const createNodeReplTransport = (
  source: string,
  workerData: NodeReplWorkerData,
  name: string,
  isolation?: NodeReplProcessIsolation,
  owner?: NodeReplProcessOwner,
): NodeReplTransport => {
  if (!isolation && !isBunNodeReplRuntime() && process.platform !== "linux") {
    return new Worker(source, { eval: true, workerData, name });
  }
  return createExternalNodeReplTransport(source, workerData, {
    ...(isolation ? { isolation } : {}),
    ...(owner ? { owner } : {}),
  });
};

const SCRIPT_ACTIONS: ReadonlySet<string> = new Set(["evaluate", "evaluate_detached"]);
/** Actions that hand page data to the code step, which can write it to a file. */
const PAGE_DATA_ACTIONS: ReadonlySet<string> = new Set([
  ...SCRIPT_ACTIONS,
  "responsebody",
  "authenticated_request",
  "authenticated_request_batch",
]);

class NodeReplKernel {
  private readonly worker: NodeReplTransport;
  private skyInstance?: SkyClient;
  private browserSecretsInstance?: BrowserSecretVault;
  private readonly createSky: () => SkyClient;
  private readonly ownerBrowser: OwnerBrowser;
  readonly codeMode: boolean;
  private readonly codeShell?: CodeShell;
  private readonly nativeShellChannels: boolean;
  readonly browserSessionId: string;
  private browserBackend: BrowserBackend = "in-app";
  private readonly requestBrowserExtensionConnect?: BrowserExtensionConnectRequester;
  private readonly executeTool?: NodeReplKernelManagerOptions["executeTool"];
  private readonly toolHoldsCell?: NodeReplKernelManagerOptions["toolHoldsCell"];
  private readonly heldListeners = new Set<() => void>();
  private readonly searchTools?: NodeReplKernelManagerOptions["searchTools"];
  private readonly describeTool?: NodeReplKernelManagerOptions["describeTool"];
  private readonly toolParameters?: NodeReplKernelManagerOptions["toolParameters"];
  private readonly queryHistory?: NodeReplKernelManagerOptions["queryHistory"];
  private readonly memory?: NodeReplMemoryHost;
  private readonly deviceControl: boolean;
  private readonly connectClient?: ReplConnectClient;
  private knownConnectorToolNames: readonly string[] = [];
  private lastSentToolNames: readonly string[];
  private readonly cloudBrowser?: CloudBrowserBridge;
  private readonly onTerminated: (kernel: NodeReplKernel) => void;
  private tail: Promise<void> = Promise.resolve();
  private cancelIdleTimer: (() => void) | null = null;
  private pending = 0;
  private lastUsedAt = performance.now();
  private skyTail: Promise<void> = Promise.resolve();
  private browserTail: Promise<void> = Promise.resolve();
  private connectTail: Promise<void> = Promise.resolve();
  private nextEvaluationId = 1;
  private active: ActiveEvaluation | null = null;
  private activeSince = 0;
  private tookPageData = false;
  private namedDownloads = false;
  private closed = false;
  private closePromise?: Promise<void>;
  private readonly workingDirectory: string;
  readonly workerKey: string;
  readonly createdAt = performance.now();
  readonly generationStartedAt = Date.now();
  readonly idleTimeoutMs: number;
  private notice?: string;
  private _virgin = true;
  private readySettled = false;
  private readonly readyPromise: Promise<void>;
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;

  get virgin(): boolean {
    return this._virgin;
  }

  whenReady(): Promise<void> {
    return this.readyPromise;
  }

  private get sky(): SkyClient {
    return (this.skyInstance ??= this.createSky());
  }

  private get browser(): BrowserSessionClient {
    return this.ownerBrowser.client();
  }

  readonly browserText = new BrowserText();

  private get browserSecrets(): BrowserSecretVault {
    const vault = (this.browserSecretsInstance ??= browserSecretVault(
      this.browserSessionId,
    ));
    vault.forgetExpired();
    for (const [value, until] of enteredValues()) rememberFilledSecret(vault, value, until);
    return vault;
  }

  constructor(
    readonly id: string,
    readonly generation: number,
    cwd: string,
    options: Required<
      Pick<
        NodeReplKernelManagerOptions,
        | "sessionFactory"
        | "evalTimeoutMs"
        | "commandTimeoutMs"
        | "idleTimeoutMs"
        | "toolDrainTimeoutMs"
      >
    > & {
      authorizeApp?: AuthorizeApp;
      browser: OwnerBrowser;
      codeShell?: CodeShell;
      codeEnv?: Record<string, string>;
      nativeShellChannels?: boolean;
      requestBrowserExtensionConnect?: BrowserExtensionConnectRequester;
      executeTool?: NodeReplKernelManagerOptions["executeTool"];
      toolHoldsCell?: NodeReplKernelManagerOptions["toolHoldsCell"];
      searchTools?: NodeReplKernelManagerOptions["searchTools"];
      describeTool?: NodeReplKernelManagerOptions["describeTool"];
      toolParameters?: NodeReplKernelManagerOptions["toolParameters"];
      queryHistory?: NodeReplKernelManagerOptions["queryHistory"];
      memory?: NodeReplMemoryHost;
      deviceControl: boolean;
      connectClient?: ReplConnectClient;
      cloudBrowser?: CloudBrowserBridge;
      processIdentity?: ToolProcessIdentity;
      toolStateRoot?: string;
      toolNames: string[];
      browserSessionId: string;
      generation: number;
      workerKey: string;
      initialIdleTimeoutMs?: number;
      onIdle: (kernel: NodeReplKernel) => void;
      owner?: NodeReplProcessOwner;
      claimStandby?: (
        workerData: NodeReplWorkerData,
        owner?: NodeReplProcessOwner,
      ) => NodeReplTransport | null;
      notice?: string;
    },
  ) {
    this.workerKey = options.workerKey;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.readyPromise.catch(() => undefined);
    this.onTerminated = options.onIdle;
    this.idleTimeoutMs = options.idleTimeoutMs;
    if (options.notice) this.notice = options.notice;
    this.requestBrowserExtensionConnect =
      options.requestBrowserExtensionConnect;
    this.executeTool = options.executeTool;
    this.toolHoldsCell = options.toolHoldsCell;
    this.searchTools = options.searchTools;
    this.describeTool = options.describeTool;
    this.toolParameters = options.toolParameters;
    this.queryHistory = options.queryHistory;
    this.memory = options.memory;
    this.deviceControl = options.deviceControl;
    this.connectClient = options.connectClient;
    this.cloudBrowser = options.deviceControl ? undefined : options.cloudBrowser;
    this.browserSessionId = options.browserSessionId;
    this.workingDirectory = cwd;
    this.lastSentToolNames = options.toolNames;
    const getSignal = () => this.active?.controller.signal;
    this.createSky = () => {
      const session = options.sessionFactory({
        sessionId: id,
        cwd,
        getSignal,
        timeoutMs: options.commandTimeoutMs,
      });
      return createSkyClient({
        sessionId: id,
        session,
        getSignal,
        authorizeApp: options.authorizeApp,
      });
    };
    this.ownerBrowser = options.browser;
    this.codeShell = options.codeShell;
    this.nativeShellChannels = options.nativeShellChannels === true;
    this.codeMode = options.codeShell !== undefined;
    const workerData: NodeReplWorkerData = {
      cwd,
      generation: options.generation,
      generationStartedAt: this.generationStartedAt,
      moduleUrl: import.meta.url,
      maxCodeBytes: MAX_NODE_REPL_CODE_BYTES,
      maxEvalOutputBytes: MAX_NODE_REPL_OUTPUT_BYTES,
      maxProtocolMessageBytes: MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES,
      maxPendingSkyCalls: MAX_NODE_REPL_PENDING_SKY_CALLS,
      maxPendingBrowserCalls: MAX_NODE_REPL_PENDING_BROWSER_CALLS,
      maxPendingToolCalls: MAX_NODE_REPL_PENDING_TOOL_CALLS,
      maxPendingConnectCalls: MAX_NODE_REPL_PENDING_CONNECT_CALLS,
      maxToolDrainWaitMs: options.toolDrainTimeoutMs,
      toolNames: options.toolNames,
      memory: options.memory !== undefined,
      deviceControl: options.deviceControl,
      ...(options.codeShell
        ? {
            codeShell: { quoting: options.codeShell.quoting },
            codeEnv: {
              ...codeModeEnv(),
              ...options.codeEnv,
              ...(options.processIdentity
                ? {
                    HOME: options.processIdentity.home,
                    USER: options.processIdentity.user,
                    LOGNAME: options.processIdentity.user,
                  }
                : {}),
            },
          }
        : {}),
      ...(this.cloudBrowser
        ? { cloudBrowserMethods: [...this.cloudBrowser.methods] }
        : {}),
    };
    this.worker =
      options.claimStandby?.(workerData, options.owner) ??
      createNodeReplTransport(
        createNodeReplWorkerSource(options.deviceControl),
        workerData,
        `stella-node-repl-${id.slice(0, 48)}`,
        options.processIdentity
          ? {
              identity: options.processIdentity,
              cwd,
              ...(options.toolStateRoot
                ? { stateRoot: options.toolStateRoot }
                : {}),
            }
          : undefined,
        options.owner,
      );
    this.worker.on("message", (message: unknown) =>
      this.handleMessage(message),
    );
    this.worker.on("error", (error) =>
      this.handleWorkerFailure(
        error instanceof Error ? error : new Error(String(error)),
      ),
    );
    this.worker.on("exit", (code) => {
      if (!this.closed) {
        this.handleWorkerFailure(
          new Error(`Code worker exited unexpectedly with code ${code}.`),
        );
      }
    });
    this.worker.unref();
    this.scheduleIdle(
      options.initialIdleTimeoutMs ?? options.idleTimeoutMs,
      options.onIdle,
    );
  }

  heldForSleep(now: number): boolean {
    return !this.closed && (this.pending > 0 || now - this.lastUsedAt < SLEEP_AFTER_CODE_IDLE_MS);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.cancelIdleTimer?.();
    this.cancelIdleTimer = null;
    if (!this.readySettled) {
      this.readySettled = true;
      this.rejectReady(new KernelTerminatedError("Code runtime closed.", "closed"));
    }
    const active = this.active;
    if (active) {
      active.controller.abort(new Error("Code runtime closed."));
      this.settleActive(
        active,
        new KernelTerminatedError("Code runtime closed.", "closed"),
      );
    }
    this.closePromise = Promise.allSettled([
      this.worker.terminate(),
      this.ownerBrowser.release(),
    ]).then(() => undefined);
    return this.closePromise;
  }

  async retireBrowserTabs(
    backends: readonly BrowserBackend[],
    idleEpoch: number,
  ): Promise<readonly BrowserBackend[]> {
    return (await this.browser.retireTabs?.(backends, idleEpoch)) ?? [];
  }

  async fillSecureField(
    context: ToolContext,
    target: Readonly<{
      tabId?: number;
      selector: string;
      value: string;
      backend?: BrowserBackend;
      mode?: SecureFillMode;
    }>,
  ): Promise<SecureFillOutcome> {
    const turnId = context.runId ?? context.rootRunId ?? context.requestId;
    if (turnId) {
      try {
        this.browser.beginTurn?.(turnId);
      } catch {}
    }
    const backend = target.backend ?? this.browserBackend;
    const bound: BrowserCommandParams = { [WORKER_BOUND_BACKEND_PARAM]: backend };
    let tabId = target.tabId;
    if (tabId === undefined) {
      const receipt = await this.browser.command<Record<string, unknown>>(
        "tab_list",
        bound,
      );
      const data = receipt.result.data ?? {};
      const tabs = (Array.isArray(data.tabs) ? data.tabs : [])
        .map((entry) => this.recordValue(entry))
        .filter(
          (entry): entry is Record<string, unknown> =>
            typeof entry?.tabId === "number" &&
            Number.isInteger(entry.tabId) &&
            entry.tabId > 0,
        );
      const activeTabId =
        typeof data.activeTabId === "number" ? data.activeTabId : undefined;
      const chosen =
        tabs.find((entry) => entry.tabId === activeTabId) ??
        tabs.find((entry) => entry.active === true) ??
        (tabs.length === 1 ? tabs[0] : undefined);
      if (!chosen) {
        throw new Error(
          tabs.length === 0
            ? `This agent has no ${backend === "external" ? "Chrome" : "Stella browser"} tab open. Open the page with the browser API first.`
            : "This agent has several browser tabs open; pass the tab's id (tab.id) as tabId.",
        );
      }
      tabId = chosen.tabId as number;
    }
    const mode = target.mode ?? "fill";
    rememberFilledSecret(this.browserSecrets, target.value);
    rememberEnteredValue(target.value);
    const seed = Math.floor(Math.random() * 2 ** 31);
    const hash = secureFillHash(target.value, seed);
    const inspect = async (
      clear?: "all" | "visible-not-target",
    ): Promise<SecureFillPageReport | null> => {
      try {
        const receipt = await this.browser.command<Record<string, unknown>>(
          "evaluate",
          {
            ...bound,
            tabId,
            script: secureFieldScript({
              hash,
              seed,
              length: target.value.length,
              ...(mode === "clear" ? {} : { selector: target.selector }),
              ...(clear ? { clear } : {}),
            }),
          },
        );
        const data = receipt.result.data ?? {};
        const report = this.recordValue(
          "result" in data ? data.result : data,
        );
        return report && Array.isArray(report.landed)
          ? (report as unknown as SecureFillPageReport)
          : null;
      } catch {
        return null;
      }
    };
    let cleared = 0;
    if (mode === "move" || mode === "clear") {
      cleared = (await inspect("all"))?.cleared ?? 0;
    }
    if (mode === "clear") return { tabId, cleared };
    try {
      await this.browser.command("fill", {
        ...bound,
        tabId,
        selector: target.selector,
        value: target.value,
      });
    } catch (error) {
      await inspect("all");
      throw error;
    }
    const report = await inspect("visible-not-target");
    return {
      tabId,
      cleared,
      ...(report && report.cleared > 0 ? { clearedWrong: report.cleared } : {}),
      report,
    };
  }

  enqueue(
    code: string,
    context: ToolContext,
    options: EvaluateOptions,
    defaults: { evalTimeoutMs: number; idleTimeoutMs: number },
    onIdle: (kernel: NodeReplKernel) => void,
  ): Promise<NodeReplEvaluationResult> {
    if (this.closed) {
      return Promise.reject(
        new KernelTerminatedError("Kernel closed.", "closed"),
      );
    }
    if (byteLength(code) > MAX_NODE_REPL_CODE_BYTES) {
      return Promise.reject(
        new Error(
          `Code input exceeds the ${MAX_NODE_REPL_CODE_BYTES}-byte limit.`,
        ),
      );
    }
    this._virgin = false;
    this.pending += 1;
    this.lastUsedAt = performance.now();
    this.worker.ref();
    this.cancelIdleTimer?.();
    this.cancelIdleTimer = null;
    const run = async () => {
      // A worker drops what it is sent before it is ready (a standby worker reads only its bind until then), so a
      // first cell sent while the worker still starts would never run.
      await this.readyPromise;
      if (this.closed) {
        throw new KernelTerminatedError("Kernel closed.", "closed");
      }
      const allowedToolNameSet = new Set(replToolNamesForContext(context));
      const current = needsEagerConnectorNames(code, allowedToolNameSet);
      const connectorToolNames = current
        ? await this.loadConnectorToolNames()
        : this.knownConnectorToolNames;
      return await this.evaluate(
        code,
        context,
        options.timeoutMs ?? defaults.evalTimeoutMs,
        options.signal,
        options.onToolResult,
        options.onToolUpdate,
        options.onResponseMeta,
        options.onContent,
        options.onShownCall,
        options.onPicture,
        connectorToolNames,
        current,
        allowedToolNameSet,
      );
    };
    const task = this.tail.then(run, run);
    this.tail = task.then(
      () => undefined,
      () => undefined,
    );
    const finish = () => {
      this.pending -= 1;
      this.lastUsedAt = performance.now();
      if (!this.closed && this.pending === 0) {
        this.worker.unref();
        this.scheduleIdle(defaults.idleTimeoutMs, onIdle);
      }
    };
    void task.then(finish, finish);
    return task;
  }

  idleClosed = false;

  private scheduleIdle(
    timeoutMs: number,
    onIdle: (kernel: NodeReplKernel) => void,
  ) {
    this.cancelIdleTimer = forkCancelableTimeout(timeoutMs, () => {
      this.idleClosed = true;
      onIdle(this);
    });
  }

  private evaluate(
    code: string,
    context: ToolContext,
    timeoutMs: number,
    signal?: AbortSignal,
    onToolResult?: (result: ToolResult) => void,
    onToolUpdate?: ToolUpdateCallback,
    onResponseMeta?: (meta: BrowserUseResponseMeta) => void,
    onContent?: (item: NodeReplContentItem, cursor: number) => void,
    onShownCall?: (call: CodeShownCall) => void,
    onPicture?: (image: AuthorizedToolImage) => void,
    connectorToolNames: readonly string[] = [],
    connectorsCurrent = true,
    precomputedAllowedSet?: ReadonlySet<string>,
  ): Promise<NodeReplEvaluationResult> {
    if (signal?.aborted) {
      return Promise.reject(
        new KernelTerminatedError(abortError(signal).message, "cancelled"),
      );
    }
    if (!this.codeMode && BLOCKED_NODE_MODULE_RE.test(code)) {
      return Promise.reject(
        new Error(
          "Direct process spawning is blocked in code; use Bash for explicit shell work.",
        ),
      );
    }

    const allowedToolNameSet =
      precomputedAllowedSet ?? new Set(replToolNamesForContext(context));
    const blocks = this.codeMode
      ? parseInputBlocks(code)
      : ({ ok: true, code, inputs: undefined, collision: undefined } as const);
    if (!blocks.ok) return Promise.reject(new SyntaxError(blocks.error.replace(/^SyntaxError: /, "")));
    code = blocks.code;

    return new Promise<NodeReplEvaluationResult>((resolve, reject) => {
      const id = this.nextEvaluationId++;
      const controller = new AbortController();
      const active: ActiveEvaluation = {
        id,
        ...(blocks.collision ? { inputCollision: blocks.collision } : {}),
        code,
        controller,
        cancelTimeout: () => {},
        timeoutMs,
        remainingMs: timeoutMs,
        clockStartedAt: performance.now(),
        held: 0,
        signal,
        resolve,
        reject,
        context,
        allowedToolNameSet,
        connectorToolNames: new Set(connectorToolNames),
        ...(connectorsCurrent ? { connectorsLoaded: Promise.resolve() } : {}),
        onToolResult,
        onToolUpdate,
        onResponseMeta,
        onContent,
        onShownCall,
        onPicture,
        content: [],
        contentBytesUpperBound: 2,
        nextContentCursor: 1,
        mapArtifacts: [],
        nestedCalls: new Map(),
        browserActivity: {
          callCount: 0,
          mutated: false,
          screenshotAttachments: [],
          terminalLifecycle: false,
        },
      };
      this.active = active;
      this.activeSince = Date.now();
      this.namedDownloads ||= /downloads/i.test(code.replace(/https?:\/\/[^\s"'`]+/gi, ""));
      this.startClock(active);
      if (signal) {
        active.onAbort = () => {
          this.terminateActive(
            new KernelTerminatedError(abortError(signal).message, "cancelled"),
          );
        };
        signal.addEventListener("abort", active.onAbort, { once: true });
        if (signal.aborted) {
          active.onAbort();
          return;
        }
      }
      try {
        const nextToolNames =
          connectorToolNames.length === 0
            ? [...allowedToolNameSet]
            : [...new Set([...allowedToolNameSet, ...connectorToolNames])];
        const sendToolNames = !sameStringArray(
          nextToolNames,
          this.lastSentToolNames,
        );
        if (sendToolNames) {
          this.lastSentToolNames = nextToolNames;
        }
        this.post({
          type: "evaluate",
          evaluationId: id,
          code: cellDeclarationsAsVar(code),
          ...(blocks.inputs ? { inputs: { ...blocks.inputs } } : {}),
          ...(sendToolNames ? { toolNames: nextToolNames } : {}),
        });
      } catch (error) {
        this.terminateActive(
          new KernelTerminatedError(
            `Failed to send code evaluation: ${error instanceof Error ? error.message : String(error)}`,
            "transport_error",
          ),
        );
      }
    });
  }

  private post(message: ParentToNodeReplWorkerMessage) {
    this.worker.postMessage(message);
  }

  private startClock(active: ActiveEvaluation) {
    active.clockStartedAt = performance.now();
    active.cancelTimeout = forkCancelableTimeout(active.remainingMs, () => {
      if (this.active !== active) return;
      this.terminateActive(
        new KernelTerminatedError(
          `Code evaluation timed out after ${active.timeoutMs}ms.`,
          "timeout",
        ),
      );
    });
  }

  get held(): boolean {
    return (this.active?.held ?? 0) > 0;
  }

  onHeldChange(listener: () => void): () => void {
    this.heldListeners.add(listener);
    return () => this.heldListeners.delete(listener);
  }

  private async whileHeld<T>(
    active: ActiveEvaluation,
    task: () => Promise<T>,
  ): Promise<T> {
    active.held += 1;
    if (active.held === 1) {
      active.cancelTimeout();
      active.cancelTimeout = () => {};
      active.remainingMs = Math.max(
        1,
        active.remainingMs - (performance.now() - active.clockStartedAt),
      );
      for (const listener of [...this.heldListeners]) listener();
    }
    try {
      return await task();
    } finally {
      active.held -= 1;
      if (active.held === 0) {
        if (this.active === active) this.startClock(active);
        for (const listener of [...this.heldListeners]) listener();
      }
    }
  }

  private handleMessage(message: unknown) {
    if (!message || typeof message !== "object" || !("type" in message)) return;
    const typed = message as WorkerToNodeReplParentMessage;
    if (typed.type === "standby_ready") return;
    if (typed.type === "ready") {
      if (!this.readySettled) {
        this.readySettled = true;
        this.resolveReady();
      }
      return;
    }
    if (typed.type === "reset-request") {
      const active = this.active;
      if (
        active &&
        typed.evaluationId === active.id &&
        Number.isFinite(typed.requestedAt)
      ) {
        active.resetRequestedAt = typed.requestedAt;
      }
      return;
    }
    if (typed.type === "sky-call") {
      const run = () => this.handleSkyCall(typed);
      const task = this.skyTail.then(run, run);
      this.skyTail = task.then(
        () => undefined,
        () => undefined,
      );
      return;
    }
    if (typed.type === "browser-call") {
      const run = () => this.handleBrowserCall(typed);
      const task = this.browserTail.then(run, run);
      this.browserTail = task.then(
        () => undefined,
        () => undefined,
      );
      return;
    }
    if (typed.type === "cloud-browser-call") {
      void this.handleCloudBrowserCall(typed);
      return;
    }
    if (typed.type === "connect-call") {
      const run = () => this.handleConnectCall(typed);
      const task = this.connectTail.then(run, run);
      this.connectTail = task.then(
        () => undefined,
        () => undefined,
      );
      return;
    }
    if (typed.type === "tool-call") {
      void this.handleToolCall(typed).catch((error) => {
        if (!this.closed) this.postToolError(typed.callId, error);
      });
      return;
    }

    const active = this.active;
    if (!active || typed.evaluationId !== active.id) return;
    if (typed.type === "evaluation-content") {
      if (
        typed.cursor !== active.nextContentCursor ||
        !isNodeReplContentItem(typed.item) ||
        exceedsSerializedSize(typed.item, MAX_NODE_REPL_OUTPUT_BYTES)
      ) {
        this.terminateActive(
          new KernelTerminatedError(
            "Code worker returned invalid or out-of-order content.",
            "protocol_error",
          ),
        );
        return;
      }
      active.content.push(typed.item);
      active.contentBytesUpperBound += contentItemUpperBoundBytes(typed.item) + 1;
      active.nextContentCursor += 1;
      try {
        active.onContent?.(typed.item, typed.cursor);
      } catch {}
      return;
    }
    if (typed.type === "evaluation-result") {
      if (
        typed.finalCursor !== active.content.length ||
        (active.contentBytesUpperBound > MAX_NODE_REPL_OUTPUT_BYTES &&
          serializedSize(active.content) > MAX_NODE_REPL_OUTPUT_BYTES)
      ) {
        this.terminateActive(
          new KernelTerminatedError(
            "Code worker returned invalid or oversized output.",
            "protocol_error",
          ),
        );
        return;
      }
      const explicitReset =
        active.resetRequestedAt === undefined
          ? undefined
          : resetReceipt(this.generation, "explicit", active.resetRequestedAt);
      void this.completeEvaluation(
        active,
        active.content,
        undefined,
        explicitReset,
      );
      return;
    }
    if (typed.type === "evaluation-error") {
      if (typed.finalCursor !== active.content.length) {
        this.terminateActive(
          new KernelTerminatedError(
            "Code worker returned an invalid terminal content cursor.",
            "protocol_error",
          ),
        );
        return;
      }
      const error = deserializeError(typed.error);
      if (error.name === "ParseError" && active.inputCollision) {
        error.message = `${error.message}\n${inputBlockCollisionHint(active.inputCollision)}`;
      }
      error.message = error.message
        .split("\n")
        .filter((line) => !/^\s+at /.test(line) || /\bstella-code\b/.test(line))
        .join("\n");
      const hint = codeRuntimeErrorHint(
        error.message,
        new Set([...(active.context.allowedToolNames ?? []), ...active.connectorToolNames]),
        active.code,
      );
      if (hint) {
        error.message = `${error.message}\n${hint}`;
      }
      if (active.resetRequestedAt !== undefined) {
        const receipt = resetReceipt(
          this.generation,
          "explicit",
          active.resetRequestedAt,
        );
        void this.completeEvaluation(
          active,
          active.content,
          new KernelTerminatedError(
            error.message,
            "explicit",
            active.resetRequestedAt,
            receipt,
          ),
          receipt,
        );
        return;
      }
      if (error.name === NODE_REPL_UNCAUGHT_ERROR_NAME) {
        void this.completeEvaluation(
          active,
          active.content,
          new KernelTerminatedError(error.message, "uncaught_error"),
          resetReceipt(this.generation, "uncaught_error"),
        );
        return;
      }
      void this.completeEvaluation(active, active.content, error);
    }
  }

  private async handleSkyCall(
    message: Extract<WorkerToNodeReplParentMessage, { type: "sky-call" }>,
  ) {
    const active = this.active;
    noteHandsOn(handsOnKey(active?.context));
    if (
      !this.deviceControl ||
      !active ||
      message.evaluationId !== active.id ||
      !SKY_METHODS.has(message.method) ||
      !Array.isArray(message.args) ||
      exceedsSerializedSize(message.args, MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES)
    ) {
      this.postSkyError(
        message.callId,
        new Error("Invalid sky protocol request."),
      );
      return;
    }

    try {
      const method = this.sky[message.method] as (
        ...args: unknown[]
      ) => Promise<unknown>;
      const value = await method(...message.args);
      if (exceedsSerializedSize(value, MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES)) {
        throw new Error("sky result exceeds the protocol limit.");
      }
      if (!this.closed && this.active === active) {
        this.post({
          type: "sky-result",
          callId: message.callId,
          ok: true,
          value,
        });
      }
    } catch (error) {
      if (!this.closed && this.active === active) {
        this.postSkyError(message.callId, error);
      }
    }
  }

  private async loadConnectorToolNames(): Promise<readonly string[]> {
    const client = this.connectClient;
    if (!client) return [];
    try {
      const entries = await runComputerUseEffect(
        Effect.raceFirst(
          Effect.tryPromise({
            try: () => client.tools(),
            catch: (error) => error,
          }),
          Effect.sleep(CONNECTOR_TOOL_NAMES_TIMEOUT_MS).pipe(
            Effect.flatMap(() => Effect.fail(new Error("timed out"))),
          ),
        ),
      );
      this.knownConnectorToolNames = entries.map((entry) => entry.name);
      return this.knownConnectorToolNames;
    } catch {
      return [];
    }
  }

  private connectorsFor(active: ActiveEvaluation, toolName: string): Promise<void> | undefined {
    if (active.connectorsLoaded) return active.connectorsLoaded;
    if (this.codeMode && toolName === CODE_SHELL_TOOL) return undefined;
    const known =
      !toolName.startsWith("$") &&
      (active.allowedToolNameSet.has(toolName) || active.connectorToolNames.has(toolName));
    if (known) return undefined;
    active.connectorsLoaded = this.loadConnectorToolNames().then((names) => {
      for (const name of names) active.connectorToolNames.add(name);
    });
    return active.connectorsLoaded;
  }

  private connectClientFor(active: ActiveEvaluation): ReplConnectClient {
    const shared = this.connectClient;
    if (!shared) {
      throw new Error("connect is not available in this session.");
    }
    return (
      shared.forCaller?.(
        {
          conversationId: active.context.conversationId,
          ...(active.context.agentId ? { agentId: active.context.agentId } : {}),
          toolCallId: active.context.requestId,
        },
        {
          awaitUser: (task) => this.whileHeld(active, task),
          signal: active.controller.signal,
        },
      ) ?? shared
    );
  }

  private async handleConnectorToolCall(
    active: ActiveEvaluation,
    message: Extract<WorkerToNodeReplParentMessage, { type: "tool-call" }>,
  ) {
    try {
      const value = await this.connectClientFor(active).callTool(
        message.toolName,
        message.args,
      );
      if (exceedsSerializedSize(value, MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES)) {
        throw new Error("Tool result exceeds the code-runtime protocol limit.");
      }
      if (!this.closed && this.active === active) {
        this.post({
          type: "tool-result",
          callId: message.callId,
          ok: true,
          value,
        });
      }
    } catch (error) {
      if (!this.closed && this.active === active) {
        this.postToolError(message.callId, error);
      }
    }
  }

  private async handleCloudBrowserCall(
    message: Extract<
      WorkerToNodeReplParentMessage,
      { type: "cloud-browser-call" }
    >,
  ) {
    const active = this.active;
    const bridge = this.cloudBrowser;
    const fail = (error: unknown) => {
      if (this.closed || this.active !== active) return;
      if (error instanceof Error) this.browserText.add(error.message);
      this.post({
        type: "cloud-browser-result",
        callId: message.callId,
        ok: false,
        error: serializeError(error),
      });
    };
    if (
      !bridge ||
      !active ||
      message.evaluationId !== active.id ||
      !bridge.methods.includes(message.method) ||
      !Array.isArray(message.args) ||
      exceedsSerializedSize(message.args, MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES)
    ) {
      fail(new Error("Invalid browser protocol request."));
      return;
    }
    try {
      let args: unknown[] = message.args;
      let savePath: string | undefined;
      if (message.method === "screenshot") {
        const split = this.splitScreenshotParams(active, args[0]);
        if (split.savePath) {
          savePath = split.savePath;
          args = [split.params, ...args.slice(1)];
        }
      }
      const run = () =>
        bridge.call(message.method, args, active.controller.signal);
      let value = bridge.awaitsUser(message.method)
        ? await this.whileHeld(active, run)
        : await run();
      const image = this.recordValue(this.recordValue(value)?.image);
      if (
        image &&
        typeof image.data === "string" &&
        (image.mimeType === "image/jpeg" || image.mimeType === "image/png")
      ) {
        const format = image.mimeType === "image/png" ? "png" : "jpeg";
        const data: Record<string, unknown> = { base64: image.data };
        await this.materializeBrowserScreenshot(active, data, {
          base64Key: "base64",
          pathKey: "path",
          format,
          ...(savePath ? { savePath } : {}),
        });
        value = {
          attached: true,
          path: data.path,
          format,
          mimeType: image.mimeType,
          width: image.width,
          height: image.height,
        };
      }
      if (exceedsSerializedSize(value, MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES)) {
        throw new Error("browser result exceeds the protocol limit.");
      }
      this.browserText.add(value);
      if (!this.closed && this.active === active) {
        this.post({
          type: "cloud-browser-result",
          callId: message.callId,
          ok: true,
          value,
        });
      }
    } catch (error) {
      fail(error);
    }
  }

  private async handleConnectCall(
    message: Extract<WorkerToNodeReplParentMessage, { type: "connect-call" }>,
  ) {
    const active = this.active;
    if (
      !active ||
      message.evaluationId !== active.id ||
      !CONNECT_METHODS.has(message.method) ||
      !Array.isArray(message.args) ||
      exceedsSerializedSize(message.args, MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES)
    ) {
      this.postConnectError(
        message.callId,
        new Error("Invalid connect protocol request."),
      );
      return;
    }

    try {
      const client = this.connectClientFor(active);
      const value = await this.dispatchConnectCall(
        client,
        message.method,
        message.args,
      );
      if (exceedsSerializedSize(value, MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES)) {
        throw new Error("connect result exceeds the protocol limit.");
      }
      if (!this.closed && this.active === active) {
        this.post({
          type: "connect-result",
          callId: message.callId,
          ok: true,
          value,
        });
      }
    } catch (error) {
      if (!this.closed && this.active === active) {
        this.postConnectError(message.callId, error);
      }
    }
  }

  private dispatchConnectCall(
    client: ReplConnectClient,
    method: ConnectMethod,
    args: readonly unknown[],
  ): Promise<unknown> {
    const isNonEmptyString = (value: unknown): value is string =>
      typeof value === "string" && value.trim().length > 0;
    const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
      value !== null && typeof value === "object" && !Array.isArray(value);
    const invalid = () =>
      Promise.reject(new Error("Invalid connect protocol request."));
    switch (method) {
      case "discover":
        return isNonEmptyString(args[0]) ? client.discover(args[0]) : invalid();
      case "connectors":
        return client.connectors();
      case "addMcp":
        return isPlainRecord(args[0]) ? client.addMcp(args[0]) : invalid();
      case "remove":
        return isNonEmptyString(args[0]) ? client.remove(args[0]) : invalid();
    }
  }

  private postConnectError(callId: number, error: unknown) {
    if (this.closed) return;
    try {
      this.post({
        type: "connect-result",
        callId,
        ok: false,
        error: serializeError(error),
      });
    } catch (postError) {
      this.handleWorkerFailure(
        postError instanceof Error ? postError : new Error(String(postError)),
      );
    }
  }

  private postSkyError(callId: number, error: unknown) {
    if (this.closed) return;
    try {
      this.post({
        type: "sky-result",
        callId,
        ok: false,
        error: serializeError(error),
      });
    } catch (postError) {
      this.handleWorkerFailure(
        postError instanceof Error ? postError : new Error(String(postError)),
      );
    }
  }

  private async handleBrowserCall(
    message: Extract<WorkerToNodeReplParentMessage, { type: "browser-call" }>,
  ) {
    const active = this.active;
    noteHandsOn(handsOnKey(active?.context));
    if (
      !this.deviceControl ||
      !active ||
      message.evaluationId !== active.id ||
      !BROWSER_METHODS.has(message.method) ||
      !Array.isArray(message.args) ||
      exceedsSerializedSize(message.args, MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES)
    ) {
      this.postBrowserError(
        message.callId,
        new Error("Invalid browser protocol request."),
      );
      return;
    }

    if (message.method === "downloads") {
      try {
        const value = new BrowserSecretMaskRun(this.browserSecrets).deep(
          await this.readInAppBrowserDownloads(active),
        );
        this.browserText.add(value);
        if (!this.closed && this.active === active) {
          this.post({
            type: "browser-result",
            callId: message.callId,
            ok: true,
            value,
          });
        }
      } catch (error) {
        if (!this.closed && this.active === active) {
          this.postBrowserError(message.callId, error);
        }
      }
      return;
    }

    let inserted: ReadonlyMap<string, string> | undefined;
    try {
      const turnId =
        active.context.runId ??
        active.context.rootRunId ??
        active.context.requestId;
      this.browser.beginTurn?.(turnId);
      const { message: forwarded, savePaths } = this.takeScreenshotSavePaths(
        active,
        this.withAbsoluteHarPaths(active, message),
      );
      const substitution = await substituteBrowserPlaceholders(
        this.browserSecrets,
        forwarded.method,
        forwarded.args,
        (tabId) =>
          this.browserTabSite(tabId, this.browserCallBackend(forwarded)),
      );
      inserted = substitution?.inserted;
      const outgoing = substitution
        ? { ...forwarded, args: substitution.args }
        : forwarded;
      let value: unknown;
      try {
        value = await this.executeBrowserMessage(active, outgoing);
      } catch (error) {
        const outcome = await this.whileHeld(active, () =>
          maybeRequestBrowserExtensionConnect({
            output: error instanceof Error ? error.message : String(error),
            command: "stella-browser node_repl",
            requestConnect: this.requestBrowserExtensionConnect,
            conversationId: active.context.conversationId,
            agentId: active.context.agentId,
            signal: active.controller.signal,
          }),
        );
        if (!outcome?.ok) throw error;
        value = await this.executeBrowserMessage(active, outgoing);
      }
      value = await this.prepareBrowserScreenshotResult(
        active,
        forwarded,
        value,
        savePaths,
      );
      value = await this.maskBrowserResult(forwarded, value, inserted);
      if (exceedsSerializedSize(value, MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES)) {
        throw new Error("browser result exceeds the protocol limit.");
      }
      this.browserText.add(value);
      this.recordBrowserActivity(active, forwarded, value);
      if (!this.closed && this.active === active) {
        this.post({
          type: "browser-result",
          callId: message.callId,
          ok: true,
          value,
        });
      }
    } catch (error) {
      if (!this.closed && this.active === active) {
        const masked = this.maskBrowserError(error, inserted);
        if (masked instanceof Error) this.browserText.add(masked.message);
        this.postBrowserError(message.callId, masked);
      }
    }
  }

  private browserCallBackend(
    message: Extract<WorkerToNodeReplParentMessage, { type: "browser-call" }>,
  ): BrowserBackend {
    const routing = this.recordValue(message.args[1]);
    const bound = routing?.[WORKER_BOUND_BACKEND_PARAM];
    return bound === "in-app" || bound === "external"
      ? bound
      : this.browserBackend;
  }

  private async browserTabSite(
    tabId: number | undefined,
    backend: BrowserBackend,
  ): Promise<string | undefined> {
    try {
      const receipt = await this.browser.command<Record<string, unknown>>(
        "url",
        {
          ...(tabId === undefined ? {} : { tabId }),
          [WORKER_BOUND_BACKEND_PARAM]: backend,
        },
      );
      const data: unknown = receipt.result.data;
      return siteOfUrl(
        typeof data === "string" ? data : this.recordValue(data)?.url,
      );
    } catch {
      return undefined;
    }
  }

  private async maskBrowserResult(
    message: Extract<WorkerToNodeReplParentMessage, { type: "browser-call" }>,
    value: unknown,
    inserted: ReadonlyMap<string, string> | undefined,
  ): Promise<unknown> {
    if (message.method === "use") return value;
    const backend = this.browserCallBackend(message);
    const run = new BrowserSecretMaskRun(this.browserSecrets, {
      ...(inserted ? { reverse: inserted } : {}),
    });
    const scriptRun = new BrowserSecretMaskRun(this.browserSecrets, {
      ...(inserted ? { reverse: inserted } : {}),
      scriptResult: true,
    });
    const receipt = this.recordValue(value);
    const result = this.recordValue(receipt?.result);
    let masked: unknown = value;
    let tabId: number | undefined;
    if (message.method === "command" && receipt && result) {
      const action = String(message.args[0] ?? "");
      const params = this.recordValue(message.args[1]);
      tabId = typeof params?.tabId === "number" ? params.tabId : undefined;
      let data = protectActionData(run, action, params, result.data);
      if (action === "har_stop") data = await this.maskHarFile(run, data);
      if (SCRIPT_ACTIONS.has(action)) data = scriptRun.deep(data);
      this.tookPageData ||= PAGE_DATA_ACTIONS.has(action);
      masked = {
        ...receipt,
        ...(params ? { params: withoutTypedText(action, params) } : {}),
        result: { ...result, data },
      };
    } else if (message.method === "chain" && receipt && result) {
      const steps = Array.isArray(message.args[0]) ? message.args[0] : [];
      const data = this.recordValue(result.data);
      const results = Array.isArray(data?.results) ? data.results : [];
      const maskedResults: unknown[] = [];
      for (let index = 0; index < results.length; index += 1) {
        const step = this.recordValue(steps[index]);
        const stepResult = this.recordValue(results[index]);
        const action = typeof step?.action === "string" ? step.action : "";
        const params = this.recordValue(step?.params);
        if (!stepResult) {
          maskedResults.push(results[index]);
          continue;
        }
        if (typeof params?.tabId === "number") tabId ??= params.tabId;
        let stepData = protectActionData(run, action, params, stepResult.data);
        if (action === "har_stop") stepData = await this.maskHarFile(run, stepData);
        if (SCRIPT_ACTIONS.has(action)) stepData = scriptRun.deep(stepData);
        this.tookPageData ||= PAGE_DATA_ACTIONS.has(action);
        maskedResults.push({ ...stepResult, data: stepData });
      }
      masked = {
        ...receipt,
        result: { ...result, data: { ...data, results: maskedResults } },
      };
    }
    masked = run.deep(masked);
    if (run.hasPendingSites) {
      run.bindPendingSites(await this.browserTabSite(tabId, backend));
    }
    return masked;
  }

  private async maskHarFile(
    run: BrowserSecretMaskRun,
    data: unknown,
  ): Promise<unknown> {
    const record = this.recordValue(data);
    if (!record) return data;
    const target =
      typeof record.path === "string" && record.path.trim()
        ? path.resolve(this.workingDirectory, record.path)
        : record.log !== undefined
          ? path.join(
              os.homedir(),
              ".stella-browser",
              "tmp",
              "har",
              `har-${Date.now()}.har`,
            )
          : undefined;
    if (!target) return data;
    if (record.log !== undefined) {
      const { log, ...rest } = record;
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, JSON.stringify({ log }, null, 2), {
        mode: 0o600,
      });
      return { ...rest, path: target };
    }
    let text: string;
    try {
      text = await readFile(target, "utf8");
    } catch {
      return data;
    }
    let har: unknown;
    try {
      har = JSON.parse(text);
    } catch {
      await writeFile(target, run.text(text), { mode: 0o600 });
      return data;
    }
    await writeFile(target, JSON.stringify(protectHar(run, har), null, 2), {
      mode: 0o600,
    });
    return data;
  }

  private maskBrowserError(
    error: unknown,
    inserted: ReadonlyMap<string, string> | undefined,
  ): unknown {
    if (!(error instanceof Error)) return error;
    const run = new BrowserSecretMaskRun(this.browserSecrets, {
      ...(inserted ? { reverse: inserted } : {}),
    });
    const message = run.text(error.message);
    if (message === error.message) return error;
    const masked = new Error(message);
    masked.name = error.name;
    return masked;
  }

  private async readInAppBrowserDownloads(active: ActiveEvaluation) {
    const indexPath = path.join(
      browserDownloadsDir(active.context, this.browserSessionId),
      IN_APP_BROWSER_DOWNLOADS_INDEX,
    );
    let text: string;
    try {
      text = await readFile(indexPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return text
      .split("\n")
      .flatMap((line) => {
        const record = line.trim() && parseInAppBrowserDownloadRecord(line);
        return record ? [record] : [];
      })
      .slice(-MAX_LISTED_BROWSER_DOWNLOADS)
      .reverse();
  }

  private async prepareBrowserScreenshotResult(
    active: ActiveEvaluation,
    message: Extract<WorkerToNodeReplParentMessage, { type: "browser-call" }>,
    value: unknown,
    savePaths: ScreenshotSavePaths,
  ): Promise<unknown> {
    const receipt = this.recordValue(value);
    const result = this.recordValue(receipt?.result);
    const data = this.recordValue(result?.data);
    if (!data) return value;

    if (message.method === "command" && message.args[0] === "screenshot") {
      const params = this.recordValue(message.args[1]);
      await this.materializeBrowserScreenshot(active, data, {
        base64Key: "base64",
        pathKey: "path",
        format: data.format ?? params?.format,
        ...(savePaths.command ? { savePath: savePaths.command } : {}),
      });
      return value;
    }

    if (message.method !== "chain") return value;
    const steps = Array.isArray(message.args[0]) ? message.args[0] : [];
    const results = Array.isArray(data.results) ? data.results : [];
    for (let index = 0; index < steps.length; index += 1) {
      const step = this.recordValue(steps[index]);
      if (step?.action !== "screenshot") continue;
      const stepResult = this.recordValue(results[index]);
      const stepData = this.recordValue(stepResult?.data);
      if (!stepData) continue;
      const stepParams = this.recordValue(step.params);
      const savePath = savePaths.steps.get(index);
      await this.materializeBrowserScreenshot(active, stepData, {
        base64Key: "base64",
        pathKey: "path",
        format: stepData.format ?? stepParams?.format,
        ...(savePath ? { savePath } : {}),
      });
    }

    const options = this.recordValue(message.args[1]);
    if (options?.returnScreenshot === true) {
      await this.materializeBrowserScreenshot(active, data, {
        base64Key: "screenshot",
        pathKey: "screenshotPath",
        format: data.screenshotFormat,
      });
    }
    return value;
  }

  private recordValue(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  }

  private async materializeBrowserScreenshot(
    active: ActiveEvaluation,
    data: Record<string, unknown>,
    options: {
      base64Key: string;
      pathKey: string;
      format: unknown;
      savePath?: string;
    },
  ): Promise<void> {
    const encoded = data[options.base64Key];
    const existingPath = data[options.pathKey];
    const format = this.browserScreenshotFormat(
      options.format,
      options.savePath ??
        (typeof existingPath === "string" ? existingPath : undefined),
    );
    let screenshotPath =
      typeof existingPath === "string" && path.isAbsolute(existingPath)
        ? existingPath
        : undefined;

    if (typeof encoded === "string") {
      delete data[options.base64Key];
      if (encoded) {
        screenshotPath = await saveBrowserScreenshot({
          stellaDataDir: active.context.stellaDataDir?.trim()
            ? path.resolve(active.context.stellaDataDir)
            : resolveStatePath(),
          scope: active.context.agentId ?? active.context.conversationId,
          bytes: Buffer.from(encoded, "base64"),
          format,
          ...(options.savePath ? { explicitPath: options.savePath } : {}),
        });
        data[options.pathKey] = screenshotPath;
      }
    }

    if (!screenshotPath) return;
    const attachment = {
      path: screenshotPath,
      mimeType: format === "png" ? "image/png" : "image/jpeg",
    } as const;
    if (
      !active.browserActivity.screenshotAttachments.some(
        (candidate) => candidate.path === attachment.path,
      )
    ) {
      active.browserActivity.screenshotAttachments.push(attachment);
    }
  }

  private browserScreenshotFormat(
    value: unknown,
    screenshotPath?: string,
  ): "jpeg" | "png" {
    if (value === "png") return "png";
    if (value === "jpeg" || value === "jpg") return "jpeg";
    return screenshotPath?.toLowerCase().endsWith(".png") ? "png" : "jpeg";
  }

  private resolveSavePath(
    active: ActiveEvaluation,
    value: unknown,
  ): string {
    if (typeof value !== "string" || !value.trim()) {
      throw new TypeError("path must be a non-empty string.");
    }
    const base = resolveToolFallbackCwd(
      active.context.toolWorkspaceRoot ??
        active.context.agentWorkingDirectory ??
        this.workingDirectory,
    );
    return path.resolve(
      base,
      expandHomePath(value.trim(), toolContextHome(active.context)),
    );
  }

  private splitScreenshotParams(
    active: ActiveEvaluation,
    value: unknown,
  ): { params: unknown; savePath?: string } {
    const record = this.recordValue(value);
    if (!record || record.path === undefined) return { params: value };
    const { path: rawPath, ...params } = record;
    const savePath = this.resolveSavePath(active, rawPath);
    if (params.format === undefined) {
      const extension = path.extname(savePath).toLowerCase();
      if (extension === ".png") params.format = "png";
      else if (extension === ".jpg" || extension === ".jpeg") {
        params.format = "jpeg";
      }
    }
    return { params, savePath };
  }

  private withAbsoluteHarPaths(
    active: ActiveEvaluation,
    message: Extract<WorkerToNodeReplParentMessage, { type: "browser-call" }>,
  ): Extract<WorkerToNodeReplParentMessage, { type: "browser-call" }> {
    const absolute = (action: unknown, rawParams: unknown): unknown => {
      const params = this.recordValue(rawParams);
      return action === "har_stop" &&
        typeof params?.path === "string" &&
        params.path.trim()
        ? {
            ...params,
            path: this.resolveSavePath(active, params.path),
          }
        : rawParams;
    };
    if (message.method === "command") {
      const [action, params, ...rest] = message.args;
      return { ...message, args: [action, absolute(action, params), ...rest] };
    }
    if (message.method !== "chain" || !Array.isArray(message.args[0])) {
      return message;
    }
    const steps = (message.args[0] as unknown[]).map((rawStep) => {
      const step = this.recordValue(rawStep);
      return step?.action === "har_stop"
        ? { ...step, params: absolute(step.action, step.params) }
        : rawStep;
    });
    return { ...message, args: [steps, ...message.args.slice(1)] };
  }

  private takeScreenshotSavePaths(
    active: ActiveEvaluation,
    message: Extract<WorkerToNodeReplParentMessage, { type: "browser-call" }>,
  ): {
    message: Extract<WorkerToNodeReplParentMessage, { type: "browser-call" }>;
    savePaths: ScreenshotSavePaths;
  } {
    const savePaths: ScreenshotSavePaths = { steps: new Map() };
    if (message.method === "command" && message.args[0] === "screenshot") {
      const { params, savePath } = this.splitScreenshotParams(
        active,
        message.args[1],
      );
      if (!savePath) return { message, savePaths };
      savePaths.command = savePath;
      return {
        message: { ...message, args: [message.args[0], params] },
        savePaths,
      };
    }
    if (message.method !== "chain" || !Array.isArray(message.args[0])) {
      return { message, savePaths };
    }
    const steps = (message.args[0] as unknown[]).map((rawStep, index) => {
      const step = this.recordValue(rawStep);
      if (step?.action !== "screenshot") return rawStep;
      const { params, savePath } = this.splitScreenshotParams(
        active,
        step.params,
      );
      if (!savePath) return rawStep;
      savePaths.steps.set(index, savePath);
      return { ...step, params };
    });
    if (savePaths.steps.size === 0) return { message, savePaths };
    return {
      message: { ...message, args: [steps, ...message.args.slice(1)] },
      savePaths,
    };
  }

  private async executeBrowserMessage(
    active: ActiveEvaluation,
    message: Extract<WorkerToNodeReplParentMessage, { type: "browser-call" }>,
  ): Promise<unknown> {
    if (message.method === "use") {
      if (message.args.length === 1 && message.args[0] === "default") {
        const result = this.browser.resolveDefaultBackend
          ? await this.browser.resolveDefaultBackend()
          : { backend: this.browserBackend };
        this.browserBackend = result.backend;
        return result;
      }
      if (
        message.args.length !== 1 ||
        (message.args[0] !== "in-app" && message.args[0] !== "external")
      ) {
        throw new Error("Invalid browser backend arguments.");
      }
      if (!this.browser.selectBackend) {
        throw new Error("Browser backend selection is unavailable.");
      }
      const backend = message.args[0] as BrowserBackend;
      const result = await this.browser.selectBackend(backend);
      this.browserBackend = backend;
      return result;
    }
    if (message.method === "command") {
      if (message.args.length < 1 || message.args.length > 2) {
        throw new Error("Invalid browser command arguments.");
      }
      return await this.browser.command(
        message.args[0] as BrowserSessionAction,
        message.args[1] as BrowserCommandParams | undefined,
        { signal: active.controller.signal },
      );
    }
    if (message.args.length < 1 || message.args.length > 2) {
      throw new Error("Invalid browser chain arguments.");
    }
    const wireOptions =
      message.args[1] && typeof message.args[1] === "object"
        ? (message.args[1] as Record<string, unknown>)
        : {};
    const wireDelay =
      wireOptions.delay && typeof wireOptions.delay === "object"
        ? (wireOptions.delay as Record<string, unknown>)
        : undefined;
    const boundBackend = wireOptions[WORKER_BOUND_BACKEND_PARAM];
    if (
      boundBackend !== undefined &&
      boundBackend !== "in-app" &&
      boundBackend !== "external"
    ) {
      throw new Error("Invalid bound browser backend.");
    }
    const chainOptions: BrowserChainOptions = {
      signal: active.controller.signal,
      ...(wireOptions.timeout === undefined
        ? {}
        : { timeoutMs: wireOptions.timeout as number }),
      ...(wireOptions.abortOnError === undefined
        ? {}
        : { abortOnError: wireOptions.abortOnError as boolean }),
      ...(wireDelay
        ? {
            delay: {
              minMs: wireDelay.min as number | undefined,
              maxMs: wireDelay.max as number | undefined,
            },
          }
        : {}),
      ...(wireOptions.waitForSelector === undefined
        ? {}
        : { waitForSelector: wireOptions.waitForSelector as boolean }),
      ...(wireOptions.waitTimeout === undefined
        ? {}
        : { waitTimeoutMs: wireOptions.waitTimeout as number }),
      ...(wireOptions.returnSnapshot === undefined
        ? {}
        : { returnSnapshot: wireOptions.returnSnapshot as boolean }),
      ...(wireOptions.returnScreenshot === undefined
        ? {}
        : { returnScreenshot: wireOptions.returnScreenshot as boolean }),
      ...(boundBackend === undefined
        ? {}
        : { [WORKER_BOUND_BACKEND_PARAM]: boundBackend }),
    };
    return await this.browser.chain(
      message.args[0] as readonly BrowserChainStep[],
      chainOptions,
    );
  }

  private postBrowserError(callId: number, error: unknown) {
    if (this.closed) return;
    try {
      this.post({
        type: "browser-result",
        callId,
        ok: false,
        error: serializeError(error),
      });
    } catch (postError) {
      this.handleWorkerFailure(
        postError instanceof Error ? postError : new Error(String(postError)),
      );
    }
  }

  private async handleToolCall(
    requested: Extract<WorkerToNodeReplParentMessage, { type: "tool-call" }>,
  ) {
    const active = this.active;
    let message: Extract<WorkerToNodeReplParentMessage, { type: "tool-call" }> | undefined;
    try {
      if (active) await this.connectorsFor(active, requested.toolName);
      message = active ? this.fitToolCall(active, requested) : requested;
    } catch (error) {
      if (!this.closed && this.active === active) {
        this.postToolError(requested.callId, error);
      }
      return;
    }
    if (!message) return;
    if (
      !active ||
      message.evaluationId !== active.id ||
      !message.args ||
      typeof message.args !== "object" ||
      Array.isArray(message.args) ||
      exceedsSerializedSize(message.args, MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES)
    ) {
      this.postToolError(
        message.callId,
        new Error("Invalid or unauthorized tool protocol request."),
      );
      return;
    }

    if (message.toolName === NODE_REPL_TOOL_SEARCH_NAME) {
      try {
        if (!this.searchTools) {
          throw new Error("tools.$search is not available in this session.");
        }
        const query =
          typeof message.args.query === "string" ? message.args.query : "";
        if (!query.trim()) {
          throw new Error(
            'tools.$search requires a non-empty { query: "<intent + key nouns>" }.',
          );
        }
        const rawLimit = message.args.limit;
        const limit =
          typeof rawLimit === "number" && Number.isFinite(rawLimit)
            ? rawLimit
            : undefined;
        const results = enrichToolSearchResults(
          await this.searchTools(query, active.context, limit),
        );
        if (exceedsSerializedSize(results, MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES)) {
          throw new Error(
            "Tool search result exceeds the code-runtime protocol limit.",
          );
        }
        if (!this.closed && this.active === active) {
          this.post({
            type: "tool-result",
            callId: message.callId,
            ok: true,
            value: results,
          });
        }
      } catch (error) {
        if (!this.closed && this.active === active) {
          this.postToolError(message.callId, error);
        }
      }
      return;
    }

    if (message.toolName === NODE_REPL_TOOL_DESCRIBE_NAME) {
      try {
        if (!this.describeTool) {
          throw new Error("tools.$describe is not available in this session.");
        }
        const name = message.args.name;
        if (typeof name !== "string" || name.trim().length === 0) {
          throw new Error(
            "tools.$describe requires an exact non-empty tool name string.",
          );
        }
        const rawCursor = message.args.cursor;
        if (
          rawCursor !== undefined &&
          (typeof rawCursor !== "number" ||
            !Number.isSafeInteger(rawCursor) ||
            rawCursor < 0)
        ) {
          throw new Error(
            "tools.$describe cursor must be a non-negative safe integer.",
          );
        }
        const callable = new Set([
          ...(active.context.allowedToolNames ?? []),
          ...active.connectorToolNames,
          ...(active.context.codeAgentTools ?? []).map((tool) => tool.name),
        ]);
        const bare = name.trim().replace(/^(?:tools|functions|default_api)\s*(?:\.|\[\s*["'])/, "").replace(/["']\s*\]$/, "");
        const meant = callable.has(bare) ? bare : (resolveCodeToolName(bare, callable)?.name ?? name);
        const result = await this.describeTool(
          meant,
          active.context,
          rawCursor as number | undefined,
        );
        if (exceedsSerializedSize(result, MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES)) {
          throw new Error(
            "Tool description exceeds the code-runtime protocol limit. The host must provide deterministic paged retrieval.",
          );
        }
        if (!this.closed && this.active === active) {
          this.post({
            type: "tool-result",
            callId: message.callId,
            ok: true,
            value: result,
          });
        }
      } catch (error) {
        if (!this.closed && this.active === active) {
          this.postToolError(message.callId, error);
        }
      }
      return;
    }

    if (message.toolName === NODE_REPL_TOOL_HISTORY_NAME) {
      try {
        if (!this.queryHistory) {
          throw new Error("history is unavailable in this session.");
        }
        const result = await this.queryHistory(message.args, active.context);
        if (exceedsSerializedSize(result, MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES)) {
          throw new Error(
            "history result exceeds the code-runtime protocol limit; add a LIMIT or select fewer columns.",
          );
        }
        if (!this.closed && this.active === active) {
          this.post({
            type: "tool-result",
            callId: message.callId,
            ok: true,
            value: result,
          });
        }
      } catch (error) {
        if (!this.closed && this.active === active) {
          this.postToolError(message.callId, error);
        }
      }
      return;
    }

    if (message.toolName === NODE_REPL_TOOL_MEMORY_NAME) {
      try {
        if (!this.memory) {
          throw new Error("memory is unavailable in this session.");
        }
        const result = await this.memory.call(message.args, active.context);
        if (exceedsSerializedSize(result, MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES)) {
          throw new Error(
            "memory result exceeds the code-runtime protocol limit.",
          );
        }
        if (!this.closed && this.active === active) {
          this.post({
            type: "tool-result",
            callId: message.callId,
            ok: true,
            value: result,
          });
        }
      } catch (error) {
        if (!this.closed && this.active === active) {
          this.postToolError(message.callId, error);
        }
      }
      return;
    }

    if (this.codeMode && message.toolName === CODE_SHELL_TOOL) {
      await this.handleCodeShellCall(active, message);
      return;
    }

    if (this.bridgesAgentTool(active, message.toolName)) {
      try {
        const bridge = codeAgentToolBridge({
          threadId: active.context.agentId ?? orchestratorBridgeThread(active.context.conversationId),
          callId: active.context.requestId,
        });
        if (!bridge) {
          throw new Error(
            `A background code job can't call ${message.toolName}; do that from a new code call.`,
          );
        }
        // A card waits on the user (and on Stella first), so like a direct call it holds the cell's clock.
        const run = () => bridge(message.toolName, message.args);
        const outcome = this.toolHoldsCell?.(message.toolName) ? await this.whileHeld(active, run) : await run();
        if (outcome.isError) throw new Error(outcome.text || `${message.toolName} failed and gave no reason.`);
        if (!this.closed && this.active === active) {
          this.post({
            type: "tool-result",
            callId: message.callId,
            ok: true,
            value: codeAgentToolValue(message.toolName, outcome.text),
          });
        }
      } catch (error) {
        if (!this.closed && this.active === active) this.postToolError(message.callId, error);
      }
      return;
    }
    if (
      active.connectorToolNames.has(message.toolName) &&
      !active.allowedToolNameSet.has(message.toolName)
    ) {
      await this.handleConnectorToolCall(active, message);
      return;
    }
    if (
      !this.executeTool ||
      NODE_REPL_EXCLUDED_TOOL_NAMES.has(message.toolName) ||
      !active.allowedToolNameSet.has(message.toolName)
    ) {
      this.postToolError(
        message.callId,
        new Error("Invalid or unauthorized tool protocol request."),
      );
      return;
    }

    try {
      const sequence = active.nestedCalls.get(message.toolName) ?? 0;
      active.nestedCalls.set(message.toolName, sequence + 1);
      const nestedContext: ToolContext = {
        ...active.context,
        nestedCallId: nestedToolCallId(active.context.requestId, message.toolName, sequence),
      };
      const execute = () =>
        this.executeTool!(
          message.toolName,
          message.args,
          nestedContext,
          active.controller.signal,
          (update) => {
            if (!this.closed && this.active === active) {
              active.onToolUpdate?.(update);
            }
          },
        );
      const result = this.toolHoldsCell?.(message.toolName)
        ? await this.whileHeld(active, execute)
        : await execute();
      if (!this.closed && this.active === active) {
        const details =
          result.details &&
          typeof result.details === "object" &&
          !Array.isArray(result.details)
            ? (result.details as Record<string, unknown>)
            : undefined;
        if (isMapRouteArtifact(details?.map)) {
          active.mapArtifacts.push(details.map);
        }
        if (CHAT_SHOWN_TOOLS.has(message.toolName)) {
          active.onShownCall?.(
            codeShownCall(
              `code-call:${randomUUID()}`,
              message.toolName,
              message.args,
              result,
            ),
          );
        }
        active.onToolResult?.(result);
        for (const image of result[TOOL_RESULT_AUTHORIZED_IMAGES] ?? []) active.onPicture?.(image);
      }
      if (result.error) {
        const taught = teachArgumentError(
          message.toolName,
          this.toolParameters?.(message.toolName),
          result.error,
        );
        throw new Error(taught);
      }
      if (
        exceedsSerializedSize(result.result, MAX_NODE_REPL_PROTOCOL_MESSAGE_BYTES)
      ) {
        throw new Error("Tool result exceeds the code-runtime protocol limit.");
      }
      if (!this.closed && this.active === active) {
        this.post({
          type: "tool-result",
          callId: message.callId,
          ok: true,
          value: result.result,
        });
      }
    } catch (error) {
      if (!this.closed && this.active === active) {
        this.postToolError(message.callId, error);
      }
    }
  }

  private bridgesAgentTool(active: ActiveEvaluation, toolName: string): boolean {
    return (
      (this.codeMode && CODE_AGENT_TOOLS.includes(toolName)) ||
      (active.context.codeAgentTools?.some((tool) => tool.name === toolName) ?? false)
    );
  }

  private fitToolCall(
    active: ActiveEvaluation,
    message: Extract<WorkerToNodeReplParentMessage, { type: "tool-call" }>,
  ): Extract<WorkerToNodeReplParentMessage, { type: "tool-call" }> | undefined {
    if (message.toolName.startsWith("$") || !message.args || typeof message.args !== "object") {
      return message;
    }
    if (this.bridgesAgentTool(active, message.toolName)) return message;
    let toolName: string;
    if (
      active.allowedToolNameSet.has(message.toolName) ||
      active.connectorToolNames.has(message.toolName)
    ) {
      toolName = message.toolName;
    } else {
      const callableSet =
        active.connectorToolNames.size === 0
          ? active.allowedToolNameSet
          : new Set([...active.allowedToolNameSet, ...active.connectorToolNames]);
      const resolved = resolveCodeToolName(message.toolName, callableSet);
      if (!resolved) {
        const direct = directCodeToolMessage(message.toolName, callableSet);
        const text =
          direct ??
          unknownCodeToolMessage(message.toolName, [...callableSet], (name) =>
            this.toolParameters?.(name),
          );
        this.postToolError(message.callId, new TypeError(text));
        return undefined;
      }
      toolName = resolved.name;
    }
    let args = message.args;
    if (toolName === NODE_REPL_TOOL_SEARCH_NAME) {
      const positional = args[CODE_POSITIONAL_ARG_KEY];
      return {
        ...message,
        toolName,
        args: typeof positional === "string" ? { query: positional } : args,
      };
    }
    const { args: fitted, repairs } = repairCodeToolArgs(this.toolParameters?.(toolName), args);
    if (repairs.length > 0) {
      args = fitted;
    }
    return toolName === message.toolName && args === message.args ? message : { ...message, toolName, args };
  }

  private async handleCodeShellCall(
    active: ActiveEvaluation,
    message: Extract<WorkerToNodeReplParentMessage, { type: "tool-call" }>,
  ): Promise<void> {
    try {
      const shell = this.codeShell;
      if (!shell || !this.executeTool || !active.allowedToolNameSet.has("Bash")) {
        throw new Error("sh is not available in this session.");
      }
      const args = message.args;
      const command = typeof args.command === "string" ? args.command : "";
      if (!command.trim()) throw new Error("sh needs a command.");
      const background = args.background === true;
      // A host that keeps stdout and stderr apart is asked to (internal context request); otherwise
      // stderr lines are tagged in the shell and split back out here.
      const nativeChannels = this.nativeShellChannels && !background && Boolean(shell.stderrSplit);
      const marker =
        background || !shell.stderrSplit || nativeChannels
          ? undefined
          : `[stderr ${randomUUID().slice(0, 4)}] `;
      const sequence = active.nestedCalls.get("Bash") ?? 0;
      active.nestedCalls.set("Bash", sequence + 1);
      const nestedContext: ToolContext = {
        ...active.context,
        nestedCallId: nestedToolCallId(active.context.requestId, "Bash", sequence),
      };
      if (this.nativeShellChannels) {
        Object.defineProperty(nestedContext, TOOL_CONTEXT_CODE_SHELL, {
          configurable: true,
          enumerable: false,
          value: { channels: nativeChannels, loginSnapshot: shell.quoting === "posix" },
          writable: false,
        });
      }
      const result = await this.executeTool(
        "Bash",
        {
          cmd: marker ? codeShellCommand(command, shell.stderrSplit, marker) : command,
          shell: shell.path,
          ...(typeof args.cwd === "string" && args.cwd.trim() ? { workdir: args.cwd } : {}),
          ...(typeof args.timeout === "number" && Number.isFinite(args.timeout) && args.timeout > 0
            ? { timeout_ms: Math.floor(args.timeout) }
            : {}),
          ...(background ? { run_in_background: true } : {}),
          ...(typeof args.login === "boolean" ? { login: args.login } : {}),
          max_output_tokens: CODE_SHELL_DEFAULT_OUTPUT_TOKENS,
        },
        nestedContext,
        active.controller.signal,
        (update) => {
          if (!this.closed && this.active === active) active.onToolUpdate?.(update);
        },
      );
      if (!this.closed && this.active === active) active.onToolResult?.(result);
      if (result.error) throw new Error(result.error);
      const details =
        result.details && typeof result.details === "object" && !Array.isArray(result.details)
          ? (result.details as Record<string, unknown>)
          : {};
      const channels = nativeChannels ? result[TOOL_RESULT_SHELL_CHANNELS] : undefined;
      let stdout: string;
      let stderr: string;
      if (channels) {
        stdout = channels.stdout;
        stderr = channels.stderr.replace(/\n+$/, "");
      } else {
        const text = typeof result.result === "string" ? result.result : "";
        const outputAt = text.indexOf("\nOutput:\n");
        let output = outputAt >= 0 ? text.slice(outputAt + "\nOutput:\n".length) : "";
        const hint = typeof details.hint === "string" ? `\nHint: ${details.hint}` : undefined;
        if (hint && output.endsWith(hint)) output = output.slice(0, -hint.length);
        ({ stdout, stderr } = splitCodeShellOutput(output, marker));
      }
      const running = details.running === true;
      const exitCode =
        !running && typeof details.exit_code === "number" ? details.exit_code : null;
      const value = {
        stdout,
        stderr,
        exitCode,
        ...(running && typeof details.session_id === "string"
          ? { running: true, sessionId: details.session_id }
          : {}),
        ...(details.stopped_with_task === true ? { stopped: true } : {}),
        ...(details.raw_output_truncated === true ? { truncated: true } : {}),
      };
      if (!this.closed && this.active === active) {
        this.post({ type: "tool-result", callId: message.callId, ok: true, value });
      }
    } catch (error) {
      if (!this.closed && this.active === active) this.postToolError(message.callId, error);
    }
  }

  private postToolError(callId: number, error: unknown) {
    if (this.closed) return;
    const serialized = serializeError(error);
    try {
      this.post({
        type: "tool-result",
        callId,
        ok: false,
        error: { ...serialized, stack: `${serialized.name}: ${serialized.message}` },
      });
    } catch (postError) {
      this.handleWorkerFailure(
        postError instanceof Error ? postError : new Error(String(postError)),
      );
    }
  }

  private recordBrowserActivity(
    active: ActiveEvaluation,
    message: Extract<WorkerToNodeReplParentMessage, { type: "browser-call" }>,
    value: unknown,
  ) {
    if (message.method === "use") return;
    const actions: Array<{
      action: string;
      params?: Record<string, unknown>;
    }> = [];
    const receipt = this.recordValue(value);
    const result = this.recordValue(receipt?.result);
    const data = this.recordValue(result?.data);
    const chainResults = Array.isArray(data?.results) ? data.results : [];
    const resultTabId = (candidate: unknown): number | undefined => {
      const record = this.recordValue(candidate);
      const nested = this.recordValue(record?.data) ?? record;
      const id = nested?.id ?? nested?.tabId;
      return typeof id === "number" && Number.isInteger(id) && id > 0
        ? id
        : undefined;
    };
    const routingParams =
      message.method === "command"
        ? this.recordValue(message.args[1])
        : message.method === "chain"
          ? this.recordValue(message.args[1])
          : undefined;
    const boundBackend = routingParams?.[WORKER_BOUND_BACKEND_PARAM];
    const actionBackend: BrowserBackend =
      boundBackend === "in-app" || boundBackend === "external"
        ? boundBackend
        : this.browserBackend;
    if (message.method === "command") {
      if (typeof message.args[0] === "string") {
        const returnedTabId = resultTabId(data);
        actions.push({
          action: message.args[0],
          params: {
            ...(this.recordValue(message.args[1]) ?? {}),
            ...(returnedTabId ? { resultTabId: returnedTabId } : {}),
          },
        });
      }
    } else if (Array.isArray(message.args[0])) {
      for (let index = 0; index < message.args[0].length; index += 1) {
        const step = message.args[0][index];
        const entry = this.recordValue(step);
        if (typeof entry?.action !== "string") continue;
        const returnedTabId = resultTabId(chainResults[index]);
        actions.push({
          action: entry.action,
          params: {
            ...(this.recordValue(entry.params) ?? {}),
            ...(returnedTabId ? { resultTabId: returnedTabId } : {}),
          },
        });
      }
    }
    active.browserActivity.callCount += 1;
    for (const { action, params } of actions) {
      active.browserActivity.lastAction = action;
      active.browserActivity.lastBackend = actionBackend;
      if (action === "finalize_tabs" || action === "close_owner") {
        active.browserActivity.terminalLifecycle = true;
      }
      if (!READ_ONLY_BROWSER_ACTIONS.has(action)) {
        active.browserActivity.mutated = true;
      }
      if (BROWSER_PRESENTATION_ACTIONS.has(action)) {
        const tabId = params?.tabId ?? params?.resultTabId;
        active.browserActivity.presentationAction = {
          action,
          backend: actionBackend,
          ...(typeof tabId === "number" && Number.isInteger(tabId) && tabId > 0
            ? { tabId }
            : {}),
        };
      }
    }
  }

  private presentationSignal(active: ActiveEvaluation): {
    signal: AbortSignal;
    dispose: () => void;
  } {
    const controller = new AbortController();
    const forwardAbort = () =>
      controller.abort(
        active.controller.signal.reason ??
          new Error("Code evaluation aborted."),
      );
    active.controller.signal.addEventListener("abort", forwardAbort, {
      once: true,
    });
    if (active.controller.signal.aborted) forwardAbort();
    const cancelTimeout = forkCancelableTimeout(
      BROWSER_PRESENTATION_TIMEOUT_MS,
      () =>
        controller.abort(
          new Error(
            `Browser presentation timed out after ${BROWSER_PRESENTATION_TIMEOUT_MS}ms.`,
          ),
        ),
    );
    return {
      signal: controller.signal,
      dispose: () => {
        cancelTimeout();
        active.controller.signal.removeEventListener("abort", forwardAbort);
      },
    };
  }

  private async readBrowserPresentationTabs(
    signal: AbortSignal,
    backend: BrowserBackend,
  ): Promise<BrowserPresentationTabs> {
    const backendParams: BrowserCommandParams =
      backend === this.browserBackend
        ? {}
        : { [WORKER_BOUND_BACKEND_PARAM]: backend };
    const tabsReceipt = await this.browser.command<Record<string, unknown>>(
      "tab_list",
      backendParams,
      { signal },
    );
    const tabsData = tabsReceipt.result.data ?? {};
    const sourceTabs = Array.isArray(tabsData.tabs) ? tabsData.tabs : [];
    const tabs: BrowserPresentationTab[] = [];
    for (const sourceTab of sourceTabs) {
      const tab = this.recordValue(sourceTab);
      if (
        typeof tab?.tabId !== "number" ||
        !Number.isInteger(tab.tabId) ||
        tab.tabId <= 0
      ) {
        continue;
      }
      tabs.push({
        tabId: tab.tabId,
        active: tab.active === true,
        ...(typeof tab.url === "string" ? { url: tab.url } : {}),
      });
    }
    let activeTabId =
      typeof tabsData.activeTabId === "number" &&
      Number.isInteger(tabsData.activeTabId) &&
      tabsData.activeTabId > 0
        ? tabsData.activeTabId
        : undefined;
    activeTabId ??= tabs.find((tab) => tab.active)?.tabId;
    return { tabs, ...(activeTabId ? { activeTabId } : {}) };
  }

  private deliverBrowserResponseMeta(
    active: ActiveEvaluation,
    meta: BrowserUseResponseMeta,
  ) {
    active.responseMeta = meta;
    try {
      active.onResponseMeta?.(meta);
    } catch {}
  }

  private async captureBrowserResponseMeta(
    active: ActiveEvaluation,
    tabState: BrowserPresentationTabs | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const activity = active.browserActivity;
    if (!active.onResponseMeta) return;
    if (activity.terminalLifecycle) {
      const backend = activity.lastBackend ?? this.browserBackend;
      this.deliverBrowserResponseMeta(active, {
        "stella/browserUse": true,
        "stella/toolSurface": {
          kind: "browserUse",
          backend: backend === "external" ? "extension" : "iab",
          browserId: this.browserSessionId,
          openTabIds: [],
          sessionEnded: true,
        },
      });
      return;
    }

    const presentation = activity.presentationAction;
    if (!presentation) return;
    const tabs = tabState?.tabs ?? [];
    const activeTab = tabs.find((tab) => tab.tabId === tabState?.activeTabId);
    const screenshotTab =
      presentation.action === "tab_close"
        ? (activeTab ?? tabs[0])
        : presentation.tabId
          ? tabs.find((tab) => tab.tabId === presentation.tabId)
          : (activeTab ?? tabs[0]);
    let screenshot:
      | NonNullable<BrowserUseResponseMeta["stella/toolSurface"]["screenshot"]>
      | undefined;
    if (screenshotTab) {
      try {
        const backendParams: BrowserCommandParams =
          presentation.backend === this.browserBackend
            ? {}
            : { [WORKER_BOUND_BACKEND_PARAM]: presentation.backend };
        const receipt = await this.browser.command<{
          base64?: string;
          format?: string;
        }>(
          "screenshot",
          {
            tabId: screenshotTab.tabId,
            format: "jpeg",
            ...backendParams,
          },
          { signal },
        );
        const encoded = receipt.result.data?.base64;
        if (typeof encoded === "string" && encoded) {
          const pageUrl = screenshotTab.url
            ? browserPageOrigin(screenshotTab.url)
            : undefined;
          screenshot = {
            tabId: String(screenshotTab.tabId),
            url: `data:image/jpeg;base64,${encoded}`,
            ...(pageUrl ? { pageUrl } : {}),
          };
        }
      } catch {}
    }
    const visibleUrl = screenshotTab?.url
      ? sanitizedBrowserUrl(screenshotTab.url)
      : undefined;
    this.deliverBrowserResponseMeta(active, {
      "stella/browserUse": true,
      "stella/toolSurface": {
        kind: "browserUse",
        backend: presentation.backend === "external" ? "extension" : "iab",
        browserId: this.browserSessionId,
        openTabIds: tabs.map((tab) => String(tab.tabId)),
        sessionEnded: false,
        ...(screenshot ? { screenshot } : {}),
      },
      ...(visibleUrl ? { browser_use: { url: visibleUrl } } : {}),
    });
  }

  private async completeEvaluation(
    active: ActiveEvaluation,
    workerContent: readonly NodeReplContentItem[] | undefined,
    error?: Error,
    terminalReset?: NodeReplResetReceipt,
  ) {
    if (this.active !== active) return;
    if (this.tookPageData && this.namedDownloads) {
      await markNewDownloads(this.activeSince);
      if (this.active !== active) return;
    }
    const activity = active.browserActivity;
    const needsPresentation =
      Boolean(active.onResponseMeta) &&
      (activity.terminalLifecycle || Boolean(activity.presentationAction));
    if (needsPresentation) active.cancelTimeout();
    const content: NodeReplContentItem[] = [...(workerContent ?? [])];
    if (this.notice) {
      content.push({ type: "text", text: this.notice });
      this.notice = undefined;
    }
    if (!error) {
      for (const attachment of activity.screenshotAttachments) {
        content.push({
          type: "image",
          path: attachment.path,
          mimeType: attachment.mimeType,
        });
      }
    }

    let tabState: BrowserPresentationTabs | undefined;
    let tabStateUnavailable = false;
    const needsTabState =
      !activity.terminalLifecycle &&
      ((activity.mutated && !error) ||
        (needsPresentation && Boolean(activity.presentationAction)));
    if (needsTabState) {
      const presentation = activity.presentationAction
        ? this.presentationSignal(active)
        : undefined;
      try {
        tabState = await this.readBrowserPresentationTabs(
          presentation?.signal ?? active.controller.signal,
          activity.presentationAction?.backend ??
            activity.lastBackend ??
            this.browserBackend,
        );
        if (needsPresentation && presentation) {
          await this.captureBrowserResponseMeta(
            active,
            tabState,
            presentation.signal,
          );
        }
      } catch {
        tabStateUnavailable = true;
        if (needsPresentation && presentation) {
          await this.captureBrowserResponseMeta(
            active,
            undefined,
            presentation.signal,
          );
        }
      } finally {
        presentation?.dispose();
      }
    } else if (needsPresentation) {
      await this.captureBrowserResponseMeta(
        active,
        undefined,
        active.controller.signal,
      );
    }

    if (!error && activity.callCount > 0) {
      if (!activity.mutated || activity.terminalLifecycle) {
        const receipt = `[browser-receipt] calls=${activity.callCount} mutated=${activity.mutated}${
          activity.lastAction ? ` last=${activity.lastAction}` : ""
        }`;
        content.push({ type: "text", text: receipt });
      } else if (tabState) {
        const receipt = `[browser-receipt] calls=${activity.callCount} mutated=${activity.mutated} tabs=${tabState.tabs.length}${
          tabState.activeTabId === undefined
            ? ""
            : ` activeTabId=${tabState.activeTabId}`
        }${activity.lastAction ? ` last=${activity.lastAction}` : ""}`;
        content.push({ type: "text", text: receipt });
      } else if (tabStateUnavailable) {
        const receipt = `[browser-receipt] calls=${activity.callCount} mutated=${activity.mutated}${
          activity.lastAction ? ` last=${activity.lastAction}` : ""
        } settled_state=unavailable`;
        content.push({ type: "text", text: receipt });
      }
    }
    if (this.active !== active) return;
    if (terminalReset && error && !active.controller.signal.aborted) {
      active.controller.abort(error);
    }
    this.settleActive(active, error ?? null, {
      output: formatNodeReplContent(content),
      content,
      generation: this.generation,
      ...(terminalReset ? { reset: terminalReset } : {}),
      ...(active.mapArtifacts.length > 0
        ? { mapArtifacts: active.mapArtifacts }
        : {}),
      ...(active.responseMeta ? { responseMeta: active.responseMeta } : {}),
    });
    if (terminalReset) {
      void this.close();
      this.onTerminated(this);
    }
  }

  private terminateActive(error: KernelTerminatedError) {
    const active = this.active;
    if (!active) return;
    active.controller.abort(error);
    this.settleActive(active, error);
    void this.close();
  }

  terminate(reason = "Code cell terminated by caller."): void {
    const active = this.active;
    if (!active) {
      void this.close();
      this.onTerminated(this);
      return;
    }
    const terminated = new KernelTerminatedError(reason, "terminated");
    this.terminateActive(terminated);
    this.onTerminated(this);
  }

  private settleActive(
    active: ActiveEvaluation,
    error: Error | null,
    result: NodeReplEvaluationResult = {
      output: "",
      content: [],
      generation: this.generation,
    },
  ) {
    if (this.active !== active) return;
    this.active = null;
    active.cancelTimeout();
    if (active.signal && active.onAbort) {
      active.signal.removeEventListener("abort", active.onAbort);
    }
    if (!active.controller.signal.aborted) {
      active.controller.abort(error ?? new Error("Code evaluation completed."));
    }
    if (error) active.reject(error);
    else active.resolve(result);
  }

  private handleWorkerFailure(error: Error) {
    if (this.closed) return;
    const terminated = new KernelTerminatedError(
      `Code worker failed: ${error.message}`,
      "worker_error",
    );
    if (!this.readySettled) {
      this.readySettled = true;
      this.rejectReady(terminated);
    }
    const active = this.active;
    if (active) {
      active.controller.abort(terminated);
      this.settleActive(active, terminated);
    }
    void this.close();
    this.onTerminated(this);
  }
}

type NodeReplCellOutcome =
  | { ok: true; value: NodeReplEvaluationResult }
  | { ok: false; error: Error };

type NodeReplCellRecord = {
  cellId: string;
  ownerId: string;
  kernel: NodeReplKernel;
  generation: number;
  startedAt: number;
  content: NodeReplContentItem[];
  cursor: number;
  deliveredCursor: number;
  listeners: Set<() => void>;
  completedAt?: number;
  lastObservedAt: number;
  outcome?: NodeReplCellOutcome;
  settled: Promise<void>;
  shownCalls: CodeShownCall[];
  shownCallsDelivered: number;
  pictures: AuthorizedToolImage[];
  picturesDelivered: number;
  job?: CodeJob;
};

type CodeJob = {
  cellId: string;
  conversationId: string;
  agentId: string;
  cwd: string;
  label: string;
  startedAtMs: number;
  exit?: CodeJobExit;
  exitCursor?: number;
  finishing?: boolean;
  claimed: boolean;
  stoppedWithTask?: boolean;
  watchers: Set<() => void>;
};

type OwnerBrowser = Readonly<{
  client: () => BrowserSessionClient;
  release: () => Promise<void>;
}>;

export type CodeJobExit = Readonly<{
  sessionId: string;
  command: string;
  cwd: string;
  exitCode: number | null;
  startedAt: number;
  completedAt: number;
  output: string;
  stoppedWithTask?: boolean;
  owner?: { conversationId: string; agentId: string };
}>;

const codeJobLabel = (cellId: string, startedAtMs: number): string => {
  const started = new Date(startedAtMs);
  const clock = `${String(started.getHours()).padStart(2, "0")}:${String(started.getMinutes()).padStart(2, "0")}`;
  return `code cell ${cellId.split("-")[0]} (started ${clock})`;
};

const notifyCellObservers = (cell: NodeReplCellRecord): void => {
  for (const listener of [...cell.listeners]) listener();
};

const waitForCellChange = async (
  cell: NodeReplCellRecord,
  afterCursor: number,
  waitMs: number,
  signal?: AbortSignal,
  wakeOnContent = true,
  until?: () => boolean,
): Promise<void> => {
  if (
    cell.outcome ||
    (wakeOnContent && cell.cursor > afterCursor) ||
    waitMs <= 0 ||
    until?.()
  ) {
    return;
  }
  if (signal?.aborted) throw abortError(signal);
  await runComputerUseEffect(
    Effect.scoped(
      Effect.gen(function* () {
        const terminal = yield* Deferred.make<void>();
        const contentReady = yield* Deferred.make<void>();
        const onChange = () => {
          if (cell.outcome || until?.()) {
            Deferred.doneUnsafe(terminal, Effect.void);
          } else if (wakeOnContent && cell.cursor > afterCursor) {
            Deferred.doneUnsafe(contentReady, Effect.void);
          }
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            cell.listeners.add(onChange);
            onChange();
          }),
          () => Effect.sync(() => cell.listeners.delete(onChange)),
        );
        const abortLatch = yield* acquireAbortLatch(signal);
        const changed = Effect.raceFirst(
          Deferred.await(terminal),
          Deferred.await(contentReady).pipe(
            Effect.flatMap(() => Effect.sleep(0)),
          ),
        );
        const aborted = Deferred.await(abortLatch).pipe(
          Effect.flatMap(() =>
            Effect.fail(
              signal ? abortError(signal) : new Error("Code wait aborted."),
            ),
          ),
        );
        yield* Effect.raceFirst(
          Number.isFinite(waitMs)
            ? Effect.raceFirst(changed, Effect.sleep(waitMs))
            : changed,
          aborted,
        );
      }),
    ),
  );
};

const MAX_VIRGIN_KERNELS = 4;
const VIRGIN_IDLE_TIMEOUT_MS = 60_000;

export class NodeReplKernelRegistry {
  private readonly kernels = new Map<string, NodeReplKernel>();
  private readonly preparingKernels = new Map<
    string,
    { workerKey: string; promise: Promise<boolean> }
  >();
  private readonly generations = new Map<string, number>();
  private readonly disposedKernels = new WeakSet<NodeReplKernel>();
  private readonly detachedKernels = new Set<NodeReplKernel>();
  onJobsChanged: (() => void) | undefined;
  private noteJobsChanged(): void {
    try {
      this.onJobsChanged?.();
    } catch {}
  }
  private readonly cells = new Map<string, NodeReplCellRecord>();
  private readonly jobs = new Map<string, CodeJob>();
  private readonly ownerLocks = new Map<string, Promise<void>>();
  private readonly ownerBrowsers = new Map<
    string,
    { create: () => BrowserSessionClient; client?: BrowserSessionClient; users: number }
  >();
  private cellCounter = 0;
  private readonly cellIncarnation = randomUUID().replaceAll("-", "").slice(0, 16);
  private readonly runningCellByOwner = new Map<string, string>();
  private readonly nativeUseEpochs = new Map<string, number>();
  private readonly sessionIdsByAgent = new Map<string, Set<string>>();
  private readonly agentOfOwner = new Map<string, string>();
  private readonly closedNotices = new Map<string, string>();
  private cancelCellCleanup?: () => void;
  private scheduledCellCleanupAt?: number;
  private cellCleanupEpoch = 0;
  private readonly evalTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly toolDrainTimeoutMs: number;
  private readonly disposeTimeoutMs: number;
  private readonly cellRetentionMs: number;
  private readonly maxRetainedCells: number;
  private readonly browserSessionFactory: (
    options: BrowserSessionOptions,
  ) => BrowserSessionClient;
  private lastOwnerLeaseIssuedAt = 0;
  private sweeping = false;
  private cancelTaskTabSweep?: () => void;
  private taskTabSweepStopped = false;
  private releaseSleepHold?: () => void;
  private readonly standbyPool = new Map<boolean, StandbyNodeReplWorker>();
  private standbyClosed = false;

  constructor(private readonly options: NodeReplKernelManagerOptions = {}) {
    this.evalTimeoutMs = options.evalTimeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS;
    this.commandTimeoutMs =
      options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.toolDrainTimeoutMs =
      options.toolDrainTimeoutMs ?? DEFAULT_NODE_REPL_TOOL_DRAIN_TIMEOUT_MS;
    this.disposeTimeoutMs =
      options.disposeTimeoutMs ?? DEFAULT_KERNEL_DISPOSE_TIMEOUT_MS;
    this.cellRetentionMs = Math.max(
      1,
      Math.floor(
        options.cellRetentionMs ?? DEFAULT_COMPLETED_CELL_RETENTION_MS,
      ),
    );
    this.maxRetainedCells = Math.max(
      1,
      Math.floor(options.maxRetainedCells ?? DEFAULT_MAX_RETAINED_CELLS),
    );
    this.browserSessionFactory =
      options.browserSessionFactory ?? createBrowserSession;
    if (options.taskTabs) {
      this.scheduleTaskTabSweep(TASK_TABS_FIRST_SWEEP_DELAY_MS);
    }
    const carried = takeSleepCarry(SLEEP_CARRY_KEY);
    if (carried && typeof carried === "object") {
      for (const [id, notice] of Object.entries(carried)) {
        if (typeof notice === "string") this.closedNotices.set(id, notice);
      }
    }
    this.releaseSleepHold = registerSleepHold({
      key: SLEEP_CARRY_KEY,
      blocker: () => this.sleepBlocker(),
      carry: () => this.sleepCarry(),
    });
    if (options.sessionFactory && isBunNodeReplRuntime()) {
      setImmediate(() => {
        if (this.standbyClosed) return;
        void ensureBrowserWorkerApiSource()
          .then(() => this.refillStandby(true))
          .catch(() => undefined);
      });
    }
  }

  private refillStandby(deviceControl: boolean): void {
    if (this.standbyClosed || !isBunNodeReplRuntime()) return;
    const existing = this.standbyPool.get(deviceControl);
    if (existing?.isAlive()) return;
    if (existing) this.standbyPool.delete(deviceControl);
    let entry: StandbyNodeReplWorker | null = null;
    entry = createStandbyNodeReplTransport(
      createNodeReplWorkerSource(deviceControl),
      process.env,
      () => {
        if (this.standbyPool.get(deviceControl) === entry) {
          this.standbyPool.delete(deviceControl);
        }
      },
    );
    if (entry) {
      this.standbyPool.set(deviceControl, entry);
    }
  }

  private claimStandbyTransport(
    deviceControl: boolean,
    workerData: NodeReplWorkerData,
    owner?: NodeReplProcessOwner,
  ): NodeReplTransport | null {
    if (this.standbyClosed || !isBunNodeReplRuntime()) return null;
    const entry = this.standbyPool.get(deviceControl);
    if (entry) {
      this.standbyPool.delete(deviceControl);
    }
    setImmediate(() => this.refillStandby(deviceControl));
    if (!entry || !entry.isAlive()) {
      entry?.terminate();
      return null;
    }
    return entry.bind(workerData, owner);
  }

  private clearStandbyPool(): void {
    for (const entry of this.standbyPool.values()) {
      entry.terminate();
    }
    this.standbyPool.clear();
  }

  private sleepBlocker(): string | null {
    if (this.runningCellByOwner.size > 0 || this.listRunningJobs().length > 0) return "code-running";
    const now = performance.now();
    for (const kernel of [...this.kernels.values(), ...this.detachedKernels]) {
      if (kernel.heldForSleep(now)) return "code-recent";
    }
    return null;
  }

  private sleepCarry(): Record<string, string> | undefined {
    this.clearStandbyPool();
    const notices: Record<string, string> = Object.fromEntries(this.closedNotices);
    for (const id of this.kernels.keys()) notices[id] = SLEEP_CLOSED_NOTICE;
    return Object.keys(notices).length > 0 ? notices : undefined;
  }

  private scheduleTaskTabSweep(delayMs: number): void {
    if (this.taskTabSweepStopped) return;
    this.cancelTaskTabSweep = forkCancelableTimeout(delayMs, () => {
      this.cancelTaskTabSweep = undefined;
      void this.sweepTaskTabs().finally(() =>
        this.scheduleTaskTabSweep(TASK_TABS_SWEEP_INTERVAL_MS),
      );
    });
  }

  browserTaskStarted(agentId: string): void {
    this.options.taskTabs?.started(agentBrowserOwnerId(agentId));
  }

  browserTaskEnded(agentId: string, keepTabs: boolean, report?: string): void {
    this.options.taskTabs?.ended(agentBrowserOwnerId(agentId), keepTabs, report);
  }

  async sweepTaskTabs(now = Date.now()): Promise<void> {
    const taskTabs = this.options.taskTabs;
    if (!taskTabs || this.sweeping) return;
    this.sweeping = true;
    try {
      for (const { owner, epoch } of taskTabs.due(now)) {
        if (!taskTabs.idleSince(owner, epoch)) continue;
        await this.retireOwnerTabs(owner, taskTabs.backends(owner), epoch).catch(
          () => undefined,
        );
      }
    } finally {
      this.sweeping = false;
    }
  }

  private async retireOwnerTabs(
    owner: string,
    backends: readonly BrowserBackend[],
    idleEpoch: number,
  ): Promise<void> {
    const taskTabs = this.options.taskTabs!;
    const current = [...this.kernels.values()].filter(
      (kernel) => kernel.browserSessionId === owner,
    );
    const kernels =
      current.length > 0
        ? current
        : [...this.detachedKernels].filter((kernel) => kernel.browserSessionId === owner).slice(0, 1);
    if (kernels.length > 0) {
      for (const kernel of kernels) await kernel.retireBrowserTabs(backends, idleEpoch);
      return;
    }
    const session = this.browserSessionFactory({
      ...(this.options.browserBinPath
        ? { binaryPath: this.options.browserBinPath }
        : {}),
      sessionId: owner,
      cwd: os.tmpdir(),
      commandTimeoutMs: this.commandTimeoutMs,
      taskTabs,
    });
    try {
      await session.retireTabs?.(backends, idleEpoch);
    } finally {
      await session.dispose().catch(() => undefined);
    }
  }

  async evaluate(
    code: string,
    context: ToolContext,
    options: EvaluateOptions = {},
  ): Promise<string> {
    return (await this.evaluateDetailed(code, context, options)).output;
  }

  async evaluateDetailed(
    code: string,
    context: ToolContext,
    options: EvaluateOptions = {},
  ): Promise<NodeReplEvaluationResult> {
    const { id, kernel } = await this.resolveKernel(context);
    return await this.runKernelEvaluation(id, kernel, code, context, options);
  }

  async startCell(
    code: string,
    context: ToolContext,
    options: EvaluateOptions & {
      yieldTimeMs?: number;
      onHeld?: (held: boolean) => void;
    } = {},
  ): Promise<NodeReplCellObservation> {
    this.pruneCells();
    const codeMode = workerCodeMode(context.agentType);
    const reserve = () => this.reserveCell(code, context, options, codeMode);
    const { cell, detachedCellId } = codeMode
      ? await this.withOwnerLock(getStellaComputerSessionId(context), reserve)
      : await reserve();
    const observation = await this.whileObserving(cell, options.onHeld, () =>
      this.observeCell(
        cell,
        options.yieldTimeMs ?? (codeMode ? CODE_MODE_CELL_YIELD_MS : 30_000),
        options.signal,
        undefined,
        false,
      ),
    );
    if (observation.status === "running" && codeMode) {
      this.markJob(cell, context);
    }
    return detachedCellId ? { ...observation, detachedCellId } : observation;
  }

  private async withOwnerLock<T>(
    owner: string | null,
    run: () => Promise<T>,
  ): Promise<T> {
    if (!owner) return await run();
    const previous = this.ownerLocks.get(owner) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => held);
    this.ownerLocks.set(owner, tail);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (this.ownerLocks.get(owner) === tail) this.ownerLocks.delete(owner);
    }
  }

  private async reserveCell(
    code: string,
    context: ToolContext,
    options: EvaluateOptions,
    codeMode: boolean,
  ): Promise<{ cell: NodeReplCellRecord; detachedCellId?: string }> {
    let { id, kernel } = await this.resolveKernel(context);
    const existingCellId = this.runningCellByOwner.get(id);
    let detachedCellId: string | undefined;
    if (existingCellId) {
      const busy = codeMode ? this.cells.get(existingCellId) : undefined;
      if (!busy || busy.outcome) {
        throw new Error(
          `Code already has a running cell for this session: ${existingCellId}. Wait for or terminate that cell before starting another.`,
        );
      }
      this.detachJob(id, busy, context);
      detachedCellId = busy.cellId;
      ({ id, kernel } = await this.resolveKernel(context));
    }
    const cellId = `c${++this.cellCounter}-${this.cellIncarnation}`;
    const cell: NodeReplCellRecord = {
      cellId,
      ownerId: id,
      kernel,
      generation: kernel.generation,
      startedAt: steadyNow(),
      content: [],
      cursor: 0,
      deliveredCursor: 0,
      listeners: new Set(),
      lastObservedAt: steadyNow(),
      settled: Promise.resolve(),
      shownCalls: [],
      shownCallsDelivered: 0,
      pictures: [],
      picturesDelivered: 0,
    };
    const callerOnContent = options.onContent;
    const evaluation = this.runKernelEvaluation(id, kernel, code, context, {
      ...options,
      onContent: (item, cursor) => {
        cell.content.push(item);
        cell.cursor = cursor;
        try {
          callerOnContent?.(item, cursor);
        } finally {
          notifyCellObservers(cell);
        }
      },
      onShownCall: (call) => {
        cell.shownCalls.push(call);
      },
      onPicture: (image) => {
        cell.pictures.push(image);
      },
    });
    cell.settled = evaluation.then(
      (value) => {
        if (value.content.length > cell.content.length) {
          cell.content.push(...value.content.slice(cell.content.length));
          cell.cursor = cell.content.length;
        }
        cell.outcome = { ok: true, value };
        cell.completedAt = steadyNow();
        notifyCellObservers(cell);
        this.pruneCells();
      },
      (error) => {
        cell.outcome = {
          ok: false,
          error: error instanceof Error ? error : new Error(String(error)),
        };
        cell.completedAt = steadyNow();
        notifyCellObservers(cell);
        this.pruneCells();
      },
    );
    this.cells.set(cellId, cell);
    this.runningCellByOwner.set(id, cellId);
    const stopWatchingUser = kernel.onHeldChange(() =>
      notifyCellObservers(cell),
    );
    void cell.settled.finally(() => {
      stopWatchingUser();
      if (this.runningCellByOwner.get(id) === cellId) {
        this.runningCellByOwner.delete(id);
      }
      if (cell.job) void this.finishJob(cell, cell.job);
    });
    return detachedCellId ? { cell, detachedCellId } : { cell };
  }

  private markJob(cell: NodeReplCellRecord, context: ToolContext): void {
    if (cell.job) return;
    if (!context.conversationId || !context.agentId) return;
    const startedAtMs = Date.now() - (steadyNow() - cell.startedAt);
    const job: CodeJob = {
      cellId: cell.cellId,
      conversationId: context.conversationId,
      agentId: context.agentId,
      cwd: context.toolWorkspaceRoot ?? context.workingDirectory ?? "",
      label: codeJobLabel(cell.cellId, startedAtMs),
      startedAtMs,
      claimed: false,
      watchers: new Set(),
    };
    cell.job = job;
    this.jobs.set(cell.cellId, job);
    if (cell.outcome) void this.finishJob(cell, job);
    this.noteJobsChanged();
  }

  private async finishJob(cell: NodeReplCellRecord, job: CodeJob): Promise<void> {
    const outcome = cell.outcome;
    if (job.finishing || !outcome) return;
    job.finishing = true;
    const exitCursor = cell.cursor;
    const printed = formatNodeReplContent(
      cell.content.slice(cell.deliveredCursor, exitCursor),
    );
    const failure = outcome.ok ? "" : outcome.error.message;
    const keep = (value: string) => cell.kernel.browserText.has(value);
    const text = [
      printed ? sanitizeToolVisibleText(printed, { keep }) : "",
      failure ? sanitizeToolError(failure, { keep }) : "",
    ]
      .filter(Boolean)
      .join("\n");
    let output: string;
    try {
      output = headTail(
        await redactSecureValuesInText(text, keep),
        CODE_JOB_OUTPUT_HEAD_CHARS,
        CODE_JOB_OUTPUT_TAIL_CHARS,
      );
    } catch {
      output = "(output withheld: it could not be checked for secure values)";
    }
    job.exitCursor = exitCursor;
    job.exit = {
      sessionId: job.cellId,
      command: job.label,
      cwd: job.cwd,
      exitCode: outcome.ok ? 0 : 1,
      startedAt: job.startedAtMs,
      completedAt: Date.now(),
      output,
      ...(job.stoppedWithTask ? { stoppedWithTask: true } : {}),
      owner: { conversationId: job.conversationId, agentId: job.agentId },
    };
    for (const watcher of [...job.watchers]) {
      try {
        watcher();
      } catch {}
    }
    job.watchers.clear();
    this.noteJobsChanged();
  }

  private detachJob(
    id: string,
    cell: NodeReplCellRecord,
    context: ToolContext,
  ): void {
    this.markJob(cell, context);
    if (this.kernels.get(id) === cell.kernel) this.kernels.delete(id);
    if (this.runningCellByOwner.get(id) === cell.cellId) {
      this.runningCellByOwner.delete(id);
    }
    this.detachedKernels.add(cell.kernel);
    void cell.settled.finally(() => void this.disposeKernel(id, cell.kernel));
  }

  listUntoldJobs(agentId: string): {
    sessionId: string;
    command: string;
    startedAt: number;
    ended: boolean;
    stoppedWithTask?: boolean;
  }[] {
    return [...this.jobs.values()]
      .filter((job) => job.agentId === agentId && !job.claimed)
      .map((job) => ({
        sessionId: job.cellId,
        command: job.label,
        startedAt: job.startedAtMs,
        ended: job.exit !== undefined,
        ...(job.stoppedWithTask ? { stoppedWithTask: true } : {}),
      }));
  }

  listRunningJobs(): {
    sessionId: string;
    command: string;
    cwd: string;
    startedAt: number;
    conversationId: string;
    agentId: string;
    background: true;
  }[] {
    return [...this.jobs.values()]
      .filter((job) => !job.exit)
      .map((job) => ({
        sessionId: job.cellId,
        command: job.label,
        cwd: job.cwd,
        startedAt: job.startedAtMs,
        conversationId: job.conversationId,
        agentId: job.agentId,
        background: true,
      }));
  }

  hasJob(cellId: string): boolean {
    return this.jobs.has(cellId);
  }

  watchJobExit(cellId: string, listener: () => void): () => void {
    const job = this.jobs.get(cellId);
    if (!job) return () => {};
    if (job.exit) {
      let disposed = false;
      queueMicrotask(() => {
        if (!disposed) listener();
      });
      return () => {
        disposed = true;
      };
    }
    job.watchers.add(listener);
    return () => job.watchers.delete(listener);
  }

  listUntoldJobExits(): CodeJobExit[] {
    return [...this.jobs.values()]
      .map((job) => job.exit)
      .filter((exit): exit is CodeJobExit => exit !== undefined);
  }

  claimJobExit(cellId: string): CodeJobExit | null {
    const job = this.jobs.get(cellId);
    if (!job?.exit || job.claimed) return null;
    job.claimed = true;
    this.noteJobsChanged();
    return job.exit;
  }

  releaseJobExit(cellId: string): void {
    const job = this.jobs.get(cellId);
    if (!job?.claimed) return;
    job.claimed = false;
    this.noteJobsChanged();
  }

  ackJobExit(sessionId: string): void {
    const job = this.jobs.get(sessionId);
    if (!job?.exit) return;
    this.jobs.delete(sessionId);
    const cell = this.cells.get(sessionId);
    if (cell && job.exitCursor !== undefined) {
      cell.deliveredCursor = Math.max(cell.deliveredCursor, job.exitCursor);
      cell.lastObservedAt = steadyNow();
    }
    this.pruneCells();
    this.noteJobsChanged();
  }

  async stopJob(cellId: string): Promise<void> {
    const job = this.jobs.get(cellId);
    const cell = this.cells.get(cellId);
    if (!job || job.exit || !cell || cell.outcome) return;
    job.stoppedWithTask = true;
    cell.kernel.terminate(`Code cell ${cellId} was stopped with its task.`);
    await runComputerUseEffect(
      Effect.raceFirst(
        Effect.promise(() => cell.settled),
        Effect.sleep(CODE_JOB_STOP_WAIT_MS),
      ),
    );
  }

  private async whileObserving<T>(
    cell: NodeReplCellRecord,
    onHeld: ((held: boolean) => void) | undefined,
    observe: () => Promise<T>,
  ): Promise<T> {
    if (!onHeld) return await observe();
    let told = false;
    const tell = () => {
      const held = !cell.outcome && cell.kernel.held;
      if (held === told) return;
      told = held;
      onHeld(held);
    };
    const stop = cell.kernel.onHeldChange(tell);
    tell();
    try {
      return await observe();
    } finally {
      stop();
      if (told) onHeld(false);
    }
  }

  async waitCell(
    cellId: string,
    context: ToolContext,
    options: {
      waitMs?: number;
      terminate?: boolean;
      afterCursor?: number;
      signal?: AbortSignal;
      onHeld?: (held: boolean) => void;
    } = {},
  ): Promise<NodeReplCellObservation> {
    this.pruneCells();
    const id = getStellaComputerSessionId(context);
    if (!id) {
      throw new Error("code requires a stable Stella agent/session identity.");
    }
    if (!cellId.endsWith(`-${this.cellIncarnation}`)) {
      throw new Error(
        `Code cell ${cellId} belongs to an earlier code session and is no longer running.`,
      );
    }
    const cell = this.cells.get(cellId);
    if (!cell || cell.ownerId !== id) {
      throw new Error(`Unknown or stale code cell id: ${cellId}.`);
    }
    if (options.terminate && !cell.outcome) {
      cell.kernel.terminate(`Code cell ${cellId} terminated by caller.`);
    }
    return await this.whileObserving(cell, options.onHeld, () =>
      this.observeCell(
        cell,
        options.waitMs ?? 10_000,
        options.signal,
        options.afterCursor,
      ),
    );
  }

  private computeWorkerKey(
    id: string,
    cwd: string,
    deviceControl: boolean,
    context: ToolContext,
  ): string {
    const processIdentity = resolveToolProcessIdentity(context);
    const rawStateRoot = context.toolStateRoot?.trim();
    const toolStateRoot =
      rawStateRoot && path.isAbsolute(rawStateRoot)
        ? path.resolve(rawStateRoot)
        : "";
    return JSON.stringify([
      id,
      cwd,
      processIdentity
        ? [
            processIdentity.user,
            processIdentity.uid,
            processIdentity.gid,
            processIdentity.home,
          ]
        : null,
      toolStateRoot,
      deviceControl,
      workerCodeMode(context.agentType),
      context.executionHost ?? "",
      Boolean(this.options.memory?.available(context)),
      Boolean(this.options.nativeShellChannels),
      Boolean(context.executionHost === "sandbox" && this.options.cloudBrowser),
    ]);
  }

  private evictExcessVirginKernels(excludeId?: string): void {
    const virgins: Array<[string, NodeReplKernel]> = [];
    for (const [id, kernel] of this.kernels) {
      if (kernel.virgin && id !== excludeId) {
        virgins.push([id, kernel]);
      }
    }
    if (virgins.length < MAX_VIRGIN_KERNELS) return;
    virgins.sort((left, right) => left[1].createdAt - right[1].createdAt);
    const toEvict = virgins.length - MAX_VIRGIN_KERNELS + 1;
    for (let index = 0; index < toEvict; index += 1) {
      const [evictId, evictKernel] = virgins[index]!;
      void this.disposeKernel(evictId, evictKernel);
    }
  }

  private createBoundKernel(
    id: string,
    browserSessionId: string,
    cwd: string,
    deviceControl: boolean,
    workerKey: string,
    context: ToolContext,
    virginStandby: boolean,
  ): NodeReplKernel {
    const sessionFactory = this.options.sessionFactory;
    if (!sessionFactory) {
      throw new Error(
        "code computer use requires a typed ComputerUseSession factory.",
      );
    }
    const browser = this.acquireOwnerBrowser(id, () => {
      const ownerLeaseIssuedAt = Math.max(
        serverNow(),
        this.lastOwnerLeaseIssuedAt + 1,
      );
      this.lastOwnerLeaseIssuedAt = ownerLeaseIssuedAt;
      const ownerLeaseId = randomUUID();
      const browserDownloadDir = browserDownloadsDir(context, browserSessionId);
      return () =>
        this.browserSessionFactory({
          ...(this.options.browserBinPath
            ? { binaryPath: this.options.browserBinPath }
            : {}),
          sessionId: browserSessionId,
          cwd,
          commandTimeoutMs: this.commandTimeoutMs,
          ownerLeaseId,
          ownerLeaseIssuedAt,
          ...(this.options.taskTabs ? { taskTabs: this.options.taskTabs } : {}),
          ...(browserDownloadDir ? { downloadDir: browserDownloadDir } : {}),
        });
    });
    const processIdentity = resolveToolProcessIdentity(context);
    const toolStateRoot = context.toolStateRoot?.trim();
    const taskAgentId =
      context.agentId && context.agentType !== AGENT_IDS.ORCHESTRATOR
        ? context.agentId
        : undefined;
    const notice = this.closedNotices.get(id);
    this.closedNotices.delete(id);
    const generation = (this.generations.get(id) ?? 0) + 1;
    this.generations.set(id, generation);
    const idleTimeoutMs = taskAgentId
      ? Math.min(this.idleTimeoutMs, TASK_IDLE_TIMEOUT_MS)
      : this.idleTimeoutMs;
    try {
      return new NodeReplKernel(id, generation, cwd, {
        ...(processIdentity ? { processIdentity } : {}),
        ...(toolStateRoot && path.isAbsolute(toolStateRoot)
          ? { toolStateRoot: path.resolve(toolStateRoot) }
          : {}),
        sessionFactory,
        authorizeApp: this.options.authorizeApp,
        browser,
        ...(workerCodeMode(context.agentType)
          ? { codeShell: resolveCodeShell(), codeEnv: stellaAgentCodeEnvironment(context) }
          : {}),
        requestBrowserExtensionConnect:
          this.options.requestBrowserExtensionConnect,
        executeTool: this.options.executeTool,
        ...(this.options.nativeShellChannels ? { nativeShellChannels: true } : {}),
        toolHoldsCell: this.options.toolHoldsCell,
        searchTools: this.options.searchTools,
        describeTool: this.options.describeTool,
        toolParameters: this.options.toolParameters,
        queryHistory: this.options.queryHistory,
        ...(this.options.memory?.available(context)
          ? { memory: this.options.memory }
          : {}),
        deviceControl,
        connectClient: this.options.connectClient,
        ...(context.executionHost === "sandbox" && this.options.cloudBrowser
          ? { cloudBrowser: this.options.cloudBrowser }
          : {}),
        toolNames: replToolNamesForContext(context),
        browserSessionId,
        generation,
        workerKey,
        evalTimeoutMs: this.evalTimeoutMs,
        commandTimeoutMs: this.commandTimeoutMs,
        idleTimeoutMs,
        ...(virginStandby
          ? { initialIdleTimeoutMs: Math.min(idleTimeoutMs, VIRGIN_IDLE_TIMEOUT_MS) }
          : {}),
        toolDrainTimeoutMs: this.toolDrainTimeoutMs,
        onIdle: (candidate) => void this.disposeKernel(id, candidate),
        owner: {
          label: id,
          ...(taskAgentId ? { taskOwner: taskAgentId } : {}),
          ...(context.stellaDataDir ? { stellaDataDir: context.stellaDataDir } : {}),
        },
        ...(!processIdentity && isBunNodeReplRuntime()
          ? {
              claimStandby: (wd, own) =>
                this.claimStandbyTransport(deviceControl, wd, own),
            }
          : {}),
        ...(notice ? { notice } : {}),
      });
    } catch (error) {
      void browser.release().catch(() => undefined);
      throw error;
    }
  }

  async prepareKernel(context: ToolContext): Promise<boolean> {
    if (!this.options.sessionFactory) return false;
    const id = getStellaComputerSessionId(context);
    const browserSessionId = getStellaBrowserSessionId(context);
    if (!id || !browserSessionId) return false;
    if (context.agentId) {
      const ids = this.sessionIdsByAgent.get(context.agentId) ?? new Set();
      ids.add(id);
      this.sessionIdsByAgent.set(context.agentId, ids);
      this.agentOfOwner.set(id, context.agentId);
    }
    const deviceControl =
      context.agentType !== AGENT_IDS.ORCHESTRATOR &&
      context.executionHost !== "sandbox";
    const cwd = codeRuntimeCwd(
      context.toolWorkspaceRoot ?? context.workingDirectory,
      context.stellaAppDir,
    );
    const workerKey = this.computeWorkerKey(id, cwd, deviceControl, context);
    const inflight = this.preparingKernels.get(id);
    if (inflight && inflight.workerKey === workerKey) {
      return await inflight.promise;
    }
    const existing = this.kernels.get(id);
    if (existing) {
      if (existing.workerKey === workerKey) {
        return await existing.whenReady().then(
          () => true,
          () => false,
        );
      }
      if (!existing.virgin) return false;
      await this.disposeKernel(id, existing);
    }
    const task = (async (): Promise<boolean> => {
      if (process.platform === "linux" && !context.toolProcessIdentity) await prepareTaskContainment();
      if (deviceControl) {
        await ensureBrowserWorkerApiSource();
      }
      const afterAwait = this.kernels.get(id);
      if (afterAwait) {
        if (afterAwait.workerKey === workerKey) {
          return await afterAwait.whenReady().then(
            () => true,
            () => false,
          );
        }
        if (!afterAwait.virgin) return false;
        await this.disposeKernel(id, afterAwait);
      }
      this.evictExcessVirginKernels(id);
      const kernel = this.createBoundKernel(
        id,
        browserSessionId,
        cwd,
        deviceControl,
        workerKey,
        context,
        true,
      );
      this.kernels.set(id, kernel);
      try {
        await kernel.whenReady();
        return true;
      } catch {
        await this.disposeKernel(id, kernel);
        return false;
      }
    })();
    this.preparingKernels.set(id, { workerKey, promise: task });
    try {
      return await task;
    } finally {
      if (this.preparingKernels.get(id)?.promise === task) {
        this.preparingKernels.delete(id);
      }
    }
  }

  private async resolveKernel(context: ToolContext): Promise<{
    id: string;
    kernel: NodeReplKernel;
  }> {
    const id = getStellaComputerSessionId(context);
    const browserSessionId = getStellaBrowserSessionId(context);
    if (!id || !browserSessionId) {
      throw new Error("code requires a stable Stella agent/session identity.");
    }
    this.nativeUseEpochs.set(id, (this.nativeUseEpochs.get(id) ?? 0) + 1);
    if (context.agentId) {
      const ids = this.sessionIdsByAgent.get(context.agentId) ?? new Set();
      ids.add(id);
      this.sessionIdsByAgent.set(context.agentId, ids);
      this.agentOfOwner.set(id, context.agentId);
    }
    const deviceControl =
      context.agentType !== AGENT_IDS.ORCHESTRATOR &&
      context.executionHost !== "sandbox";
    const cwd = codeRuntimeCwd(
      context.toolWorkspaceRoot ?? context.workingDirectory,
      context.stellaAppDir,
    );
    const workerKey = this.computeWorkerKey(id, cwd, deviceControl, context);
    if (process.platform === "linux" && !context.toolProcessIdentity) await prepareTaskContainment();
    let kernel = this.kernels.get(id);
    if (kernel && kernel.workerKey !== workerKey) {
      await this.disposeKernel(id, kernel);
      kernel = undefined;
    }
    if (!kernel && deviceControl) {
      await ensureBrowserWorkerApiSource();
      kernel = this.kernels.get(id);
      if (kernel && kernel.workerKey !== workerKey) {
        await this.disposeKernel(id, kernel);
        kernel = undefined;
      }
    }
    if (!kernel) {
      kernel = this.createBoundKernel(
        id,
        browserSessionId,
        cwd,
        deviceControl,
        workerKey,
        context,
        false,
      );
      this.kernels.set(id, kernel);
    }

    return { id, kernel };
  }

  private acquireOwnerBrowser(
    id: string,
    prepare: () => () => BrowserSessionClient,
  ): OwnerBrowser {
    let share = this.ownerBrowsers.get(id);
    if (!share) {
      share = { create: prepare(), users: 0 };
      this.ownerBrowsers.set(id, share);
    }
    const held = share;
    held.users += 1;
    let released: Promise<void> | undefined;
    return {
      client: () => (held.client ??= held.create()),
      release: () => {
        if (released) return released;
        held.users -= 1;
        if (held.users > 0) {
          released = Promise.resolve();
        } else {
          if (this.ownerBrowsers.get(id) === held) this.ownerBrowsers.delete(id);
          released = held.client ? held.client.dispose() : Promise.resolve();
        }
        return released;
      },
    };
  }

  private async runKernelEvaluation(
    id: string,
    kernel: NodeReplKernel,
    code: string,
    context: ToolContext,
    options: EvaluateOptions,
  ): Promise<NodeReplEvaluationResult> {
    try {
      return await kernel.enqueue(
        code,
        context,
        options,
        {
          evalTimeoutMs: this.evalTimeoutMs,
          idleTimeoutMs: kernel.idleTimeoutMs,
        },
        (candidate) => void this.disposeKernel(id, candidate),
      );
    } catch (error) {
      if (error instanceof KernelTerminatedError) {
        await this.disposeKernel(id, kernel);
        const receipt = resetReceipt(
          kernel.generation,
          error.resetReason,
          error.requestedAt,
        );
        throw new KernelTerminatedError(
          error.message,
          error.resetReason,
          error.requestedAt,
          receipt,
        );
      }
      throw error;
    }
  }

  private async observeCell(
    cell: NodeReplCellRecord,
    waitMs: number,
    signal?: AbortSignal,
    requestedAfterCursor?: number,
    wakeOnContent = true,
  ): Promise<NodeReplCellObservation> {
    const boundedWaitMs = Number.isFinite(waitMs)
      ? Math.max(0, Math.floor(waitMs))
      : 0;
    const fromCursor =
      requestedAfterCursor === undefined
        ? cell.deliveredCursor
        : requestedAfterCursor;
    if (
      !Number.isSafeInteger(fromCursor) ||
      fromCursor < 0 ||
      fromCursor > cell.cursor
    ) {
      throw new Error(
        `Invalid code content cursor ${String(requestedAfterCursor)} for cell ${cell.cellId}; current cursor is ${cell.cursor}.`,
      );
    }
    await waitForCellChange(
      cell,
      fromCursor,
      boundedWaitMs,
      signal,
      wakeOnContent,
    );
    while (
      !cell.outcome &&
      cell.kernel.held &&
      !(wakeOnContent && cell.cursor > fromCursor)
    ) {
      await waitForCellChange(
        cell,
        fromCursor,
        Number.POSITIVE_INFINITY,
        signal,
        wakeOnContent,
        () => !cell.kernel.held,
      );
      if (cell.outcome || cell.kernel.held) continue;
      await waitForCellChange(
        cell,
        fromCursor,
        boundedWaitMs,
        signal,
        wakeOnContent,
      );
    }
    if (signal?.aborted) throw abortError(signal);
    const cursor = cell.cursor;
    const content = cell.content.slice(fromCursor, cursor);
    cell.deliveredCursor = Math.max(cell.deliveredCursor, cursor);
    const shownCalls = cell.shownCalls.slice(cell.shownCallsDelivered);
    cell.shownCallsDelivered = cell.shownCalls.length;
    const pictures = cell.pictures.slice(cell.picturesDelivered);
    cell.picturesDelivered = cell.pictures.length;
    const shown = {
      ...(shownCalls.length > 0 ? { shownCalls } : {}),
      ...(pictures.length > 0 ? { pictures } : {}),
      browserText: cell.kernel.browserText,
    };
    cell.lastObservedAt = steadyNow();
    const elapsedMs = steadyNow() - cell.startedAt;
    if (!cell.outcome) {
      return {
        cellId: cell.cellId,
        generation: cell.generation,
        status: "running",
        elapsedMs,
        fromCursor,
        cursor,
        ...(content.length > 0
          ? { output: formatNodeReplContent(content), content }
          : {}),
        ...shown,
      };
    }
    if (cell.job && this.jobs.get(cell.cellId) === cell.job) {
      this.jobs.delete(cell.cellId);
      this.noteJobsChanged();
    }
    if (cell.outcome.ok) {
      return {
        cellId: cell.cellId,
        generation: cell.generation,
        status: "completed",
        elapsedMs,
        fromCursor,
        cursor,
        output: formatNodeReplContent(content),
        ...(content.length > 0 ? { content } : {}),
        ...(cell.outcome.value.reset
          ? { reset: cell.outcome.value.reset }
          : {}),
        ...(cell.outcome.value.mapArtifacts
          ? { mapArtifacts: cell.outcome.value.mapArtifacts }
          : {}),
        ...(cell.outcome.value.responseMeta
          ? { responseMeta: cell.outcome.value.responseMeta }
          : {}),
        ...shown,
      };
    }
    return {
      cellId: cell.cellId,
      generation: cell.generation,
      status: "failed",
      elapsedMs,
      fromCursor,
      cursor,
      ...shown,
      ...(content.length > 0
        ? { output: formatNodeReplContent(content), content }
        : {}),
      error: cell.outcome.error.message,
      ...(cell.outcome.error instanceof KernelTerminatedError &&
      cell.outcome.error.resetReceipt
        ? { reset: cell.outcome.error.resetReceipt }
        : {}),
    };
  }

  private pruneCells(now = steadyNow()): void {
    const completed: NodeReplCellRecord[] = [];
    let nextExpiry = Number.POSITIVE_INFINITY;
    for (const [cellId, cell] of this.cells) {
      if (cell.completedAt === undefined) continue;
      const expiresAt = cell.completedAt + this.cellRetentionMs;
      if (expiresAt <= now) {
        this.cells.delete(cellId);
        continue;
      }
      completed.push(cell);
      if (expiresAt < nextExpiry) nextExpiry = expiresAt;
    }
    if (completed.length > this.maxRetainedCells) {
      completed.sort(
        (left, right) =>
          left.lastObservedAt - right.lastObservedAt ||
          (left.completedAt ?? 0) - (right.completedAt ?? 0),
      );
      const dropCount = completed.length - this.maxRetainedCells;
      for (let i = 0; i < dropCount; i++) {
        this.cells.delete(completed[i]!.cellId);
      }
      nextExpiry = Number.POSITIVE_INFINITY;
      for (let i = dropCount; i < completed.length; i++) {
        const expiresAt = completed[i]!.completedAt! + this.cellRetentionMs;
        if (expiresAt < nextExpiry) nextExpiry = expiresAt;
      }
    }
    if (!Number.isFinite(nextExpiry)) {
      if (this.cancelCellCleanup) {
        this.cellCleanupEpoch += 1;
        this.cancelCellCleanup();
        this.cancelCellCleanup = undefined;
        this.scheduledCellCleanupAt = undefined;
      }
      return;
    }
    if (
      this.cancelCellCleanup &&
      this.scheduledCellCleanupAt !== undefined &&
      this.scheduledCellCleanupAt <= nextExpiry
    ) {
      return;
    }
    this.cellCleanupEpoch += 1;
    this.cancelCellCleanup?.();
    this.cancelCellCleanup = undefined;
    const cleanupEpoch = this.cellCleanupEpoch;
    this.scheduledCellCleanupAt = nextExpiry;
    this.cancelCellCleanup = forkCancelableTimeout(
      Math.max(1, nextExpiry - now),
      () => {
        if (this.cellCleanupEpoch !== cleanupEpoch) return;
        this.cancelCellCleanup = undefined;
        this.scheduledCellCleanupAt = undefined;
        this.pruneCells();
      },
    );
  }

  async dispose(): Promise<void> {
    this.releaseSleepHold?.();
    this.cellCleanupEpoch += 1;
    this.cancelCellCleanup?.();
    this.cancelCellCleanup = undefined;
    this.scheduledCellCleanupAt = undefined;
    this.taskTabSweepStopped = true;
    this.cancelTaskTabSweep?.();
    this.cancelTaskTabSweep = undefined;
    const pending: Promise<void>[] = [];
    for (const [id, kernel] of [...this.kernels]) {
      pending.push(this.disposeKernel(id, kernel));
    }
    for (const kernel of [...this.detachedKernels]) {
      pending.push(this.disposeKernel(kernel.id, kernel));
    }
    await Promise.all(pending);
    this.cells.clear();
    this.jobs.clear();
    this.runningCellByOwner.clear();
  }

  async fillSecureBrowserField(
    context: ToolContext,
    target: Readonly<{
      tabId?: number;
      selector: string;
      value: string;
      backend?: BrowserBackend;
      mode?: SecureFillMode;
    }>,
  ): Promise<SecureFillOutcome> {
    const id = getStellaComputerSessionId(context);
    const kernel = id ? this.kernels.get(id) : undefined;
    if (!kernel) {
      throw new Error(
        "This agent has no browser open yet. Open the page with the browser API in code first, then fill it.",
      );
    }
    return await kernel.fillSecureField(context, target);
  }

  async endAgent(agentId: string): Promise<number> {
    const owners = new Set(this.sessionIdsByAgent.get(agentId) ?? []);
    for (const [owner, agent] of this.agentOfOwner) {
      if (agent !== agentId) continue;
      owners.add(owner);
      this.agentOfOwner.delete(owner);
    }
    this.sessionIdsByAgent.delete(agentId);
    const targets: Array<[string, NodeReplKernel]> = [];
    for (const [id, kernel] of this.kernels) if (owners.has(id)) targets.push([id, kernel]);
    for (const kernel of this.detachedKernels) if (owners.has(kernel.id)) targets.push([kernel.id, kernel]);
    for (const job of this.jobs.values()) {
      if (job.agentId === agentId && !job.exit) job.stoppedWithTask = true;
    }
    for (const [id, kernel] of targets) {
      if (kernel.virgin) continue;
      this.closedNotices.set(
        id,
        "[This code runtime is new: the previous one closed when your task last ended, so earlier bindings are gone.]",
      );
    }
    await Promise.all(targets.map(([id, kernel]) => this.disposeKernel(id, kernel)));
    return targets.length;
  }

  async releaseAgentNativeSessions(agentId: string): Promise<number> {
    const ids = [...(this.sessionIdsByAgent.get(agentId) ?? [])];
    this.sessionIdsByAgent.delete(agentId);
    const released = await Promise.all(
      ids.map((id) => this.releaseNativeSession(id)),
    );
    return released.filter(Boolean).length;
  }

  private async releaseNativeSession(id: string): Promise<boolean> {
    const epoch = this.nativeUseEpochs.get(id) ?? 0;
    const runningCellId = this.runningCellByOwner.get(id);
    const running = runningCellId
      ? this.cells.get(runningCellId)?.settled
      : undefined;
    if (running) await running;
    await Promise.all(
      [...this.cells.values()]
        .filter((cell) => cell.ownerId === id && cell.job && !cell.outcome)
        .map((cell) => cell.settled),
    );
    if ((this.nativeUseEpochs.get(id) ?? 0) !== epoch) return false;
    if (this.runningCellByOwner.has(id)) return false;
    await this.options.disposeSession?.(id);
    return true;
  }

  async disposeAll(): Promise<void> {
    this.standbyClosed = true;
    this.clearStandbyPool();
    const targets: Array<[string, NodeReplKernel]> = [
      ...[...this.kernels.entries()],
      ...[...this.detachedKernels].map((k): [string, NodeReplKernel] => [k.id, k]),
    ];
    await Promise.all(targets.map(([id, kernel]) => this.disposeKernel(id, kernel)));
  }

  private disposeKernel(id: string, kernel: NodeReplKernel): Promise<void> {
    if (kernel.idleClosed && !kernel.virgin && this.kernels.get(id) === kernel) {
      this.closedNotices.set(
        id,
        `[This code runtime is new: the previous one closed after ${Math.round(kernel.idleTimeoutMs / 60_000)} minutes with no cell, so earlier bindings are gone.]`,
      );
    }
    this.detachedKernels.delete(kernel);
    const kernelClose = kernel.close();
    let sessionCleanup = Promise.resolve();
    if (!this.disposedKernels.has(kernel)) {
      this.disposedKernels.add(kernel);
      if (!this.ownerBrowsers.has(id)) {
        try {
          sessionCleanup = Promise.resolve(
            this.options.disposeSession?.(id),
          ).then(
            () => undefined,
            () => undefined,
          );
        } catch {}
      }
    }
    if (this.kernels.get(id) === kernel) {
      this.kernels.delete(id);
      this.nativeUseEpochs.delete(id);
    }
    const teardown = Promise.allSettled([kernelClose, sessionCleanup]).then(
      () => undefined,
    );
    return runComputerUseEffect(
      Effect.raceFirst(
        Effect.promise(() => teardown),
        Effect.sleep(this.disposeTimeoutMs),
      ),
    );
  }
}

