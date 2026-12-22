import type { PlanUsage } from "@stella/contracts/plan-usage";
import { steadyNow } from "@stella/contracts/server-clock";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { unwatchFile, watchFile } from "node:fs";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { JSONRPCMessage } from "@stella/mcp-server";
import {
  antigravityModelBase,
  antigravityModelInUse,
  antigravityModelLevels,
  antigravityModelName,
  antigravityModelRemoved,
  antigravityModelsOf,
  antigravityPlanFallbackNotice,
  antigravityPlanIsBaseline,
  antigravityPlanModels,
  type AntigravityPlan,
} from "@stella/contracts/engine-model-catalog";
import { parseReasoningEffortLevel, reasoningEffortRunsAt, type ReasoningEffortLevel } from "@stella/contracts/reasoning-effort";
import type { ImageContent, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  createClaudeCodeToolMcpHost,
  type ClaudeCodeToolMcpHost,
} from "./claude-code-tool-mcp-host.js";
import type { ToolResult } from "../tools/types.js";
import { forkTimeoutFiber } from "../cli/effect-runtime.js";
import { watchNetwork } from "../shared/network-watch.js";
import { prepareTaskContainment, spawnContained } from "../shared/task-containment.js";
import { antigravityCliExecutable, antigravityCliKeeper } from "./antigravity-cli-install.js";
import { sampleAntigravityPlan } from "./antigravity-plan-usage.js";
import type { CliLaunch } from "./cli-keeper.js";
import {
  ACP_INITIALIZE,
  antigravityAcpArgs,
  antigravityAccountEpoch,
  antigravityCliEnv,
  antigravitySignedOutByUserSince,
  antigravitySignInRecordFile,
  claimAntigravityRemovalNotice,
  currentAntigravitySignIn,
  isAntigravityAuthRequired,
  isAntigravityUsageLimit,
  isAntigravityModelQuota,
  antigravityPlanOf,
  knownAntigravityPlan,
  noteAntigravityModels,
  noteAntigravityTier,
  noteAntigravityVersion,
  noteAntigravitySignIn,
  refreshAntigravitySignIn,
} from "./antigravity-cli-status.js";
import { ANTIGRAVITY_NATIVE_TOOLS } from "./antigravity-native-tools.js";
import { appInstructionsBlock, CLI_RESTARTED_NOTE } from "./antigravity-instructions.js";
import {
  ANTIGRAVITY_MCP_SERVER_NAME,
  ANTIGRAVITY_MCP_SOCKET_ENV,
  ANTIGRAVITY_MCP_TOKEN_ENV,
  createAntigravityProfile,
} from "./antigravity-profile.js";
import { antigravityCouldNotReachGoogle, clearAntigravityVerification, noteAntigravityVerification } from "./antigravity-verification.js";
import { antigravityForkConfig, forkAntigravitySession, removeAntigravityFork } from "./antigravity-session-fork.js";
import { antigravityCommand, isAntigravityStandIn } from "./stand-in/antigravity-cli-launch.js";
import { STAND_IN_LOG_PREFIX } from "@stella/contracts/stand-in";
import { formatClaudeUsageLimitReset, type UsageLimitChoice, type UsageLimitOffer } from "@stella/contracts/claude-usage-limit";

const MCP_TOOL_PREFIX = `mcp_${ANTIGRAVITY_MCP_SERVER_NAME}_`;
const NATIVE_PREFIX = "agy_";
const OTHER_NATIVE_TOOL = `${NATIVE_PREFIX}tool`;
/** Arguments Antigravity adds to every call for its own display; Stella's tools never take them. */
const DISPLAY_ARGS = new Set(["toolSummary"]);
const TOOL_GROUP_SETTLE_MS = 250;
const NETWORK_LOSS_SILENCE_MS = 20_000;
const NETWORK_LOSS_DRAIN_MS = 3_000;
const NETWORK_LOST = "The network changed and the model request timed out.";
const TAKE_IN_LIMIT_MS = 2_000;
const IDLE_CLOSE_MS = 10 * 60_000;
const SIGN_OUT_CHECK_MS = 1_000;
const START_TIMEOUT_MS = 60_000;
const PROMPT_SILENCE_MS = 3 * 60_000;
const NATIVE_TOOL_SILENCE_MS = 20 * 60_000;
/**
 * The CLI keeps the first 192,000 bytes of each message it is sent and silently drops the rest, so a longer prompt goes
 * as several messages of at most this size, one after another, which it takes as one turn.
 */
const MESSAGE_MAX_BYTES = 160_000;
const CONTINUED = "\n[This message continues in the next one.]";
/** A drop in the context the CLI reports this large means it compacted the conversation, which can lose Stella's instructions. */
const COMPACTED_FROM_TOKENS = 100_000;
const COMPACTED_SHARE = 0.6;

export const ANTIGRAVITY_LOGIN_REQUIRED = "ANTIGRAVITY_CLI_LOGIN_REQUIRED";
export const ANTIGRAVITY_USAGE_LIMIT = "ANTIGRAVITY_CLI_USAGE_LIMIT";
export const ANTIGRAVITY_TURN_FAILED = "ANTIGRAVITY_CLI_TURN_FAILED";

// agy ends a failed turn (its model call, network or executor gave up) with one text chunk "\n⚠ <reason>\n" and a
// plain end_turn that carries no usage, instead of an error reply. Seen on 1.5.25: "⚠ agent executor error:
// generating and executing: A response attempt was discarded due to an unspecified provider stop reason …",
// "⚠ There was a network issue connecting to the server, please try again."
// The CLI frames its line exactly so ("\n⚠ " … "\n", one chunk); a model's own warning arrives as prose inside a turn
// that reports usage, so it is shown as it is.
const AGY_FAILURE_NOTICE = /^\n\u26a0\ufe0f? \S[\s\S]*\n$/u;
// Refused before the turn starts, the same reason comes as an error reply to session/prompt.
const AGY_UNDELIVERED = /^Failed to send user message: (?:failed to [^:]*: )?([\s\S]+)$/u;
const agyFailureText = (notice: string) => notice.replace(/^\s*\u26a0\ufe0f?\s*/u, "").trim();
const isAgyTurnFailure = (error: unknown): error is Error & { code: string } => (error as { code?: unknown })?.code === ANTIGRAVITY_TURN_FAILED;
// Failures that another try won't fix: the account, its plan or the request itself.
// agy's ACP failure line carries only Google's sentence, without the status, e.g. "This service has been disabled in this
// account for violation of Terms of Service. Please submit an appeal …".
const AGY_LASTING_FAILURE =
  /credits balance|PERMISSION[_ ]DENIED|Verify your account|disabled in this account|violation of Terms of Service|submit an appeal|NOT_FOUND|INVALID_ARGUMENT|UNAUTHENTICATED|HTTP 4\d\d|sign in|log ?in/iu;
const AGY_VERIFICATION_NEEDED = /verification required|verify your account/iu;
const AGY_LOCATION_REFUSED = /not (?:currently )?(?:available|supported|eligible)[^.]{0,60}\b(?:location|country|region)\b|\blocation is not (?:supported|eligible)/iu;
const AGY_NO_MODELS = /plan model not specified|failed to construct executor/iu;
const AGY_NETWORK_FAILURE = /network issue|network error|connection|unreachable|DNS/iu;
// Google's own words out of agy's failure line. Over ACP it is the reason itself ("This service has been disabled in
// this account for violation of Terms of Service. Please submit an appeal to continue using this product.\n\nSubmit
// Appeal: https://antigravity.google.com/appeal"); other agy surfaces wrap it in the executor chain ("agent executor
// error: generating and executing: transport error (PermissionDenied, HTTP 403): <reason>: PERMISSION_DENIED (code 403):
// <reason>").
const googleReason = (detail: string) => {
  const reason = (detail.split(/HTTP \d{3}\):\s*/u).pop() ?? detail)
    .replace(/:\s*[A-Z_]+ \(code \d+\)[\s\S]*$/u, "")
    .replace(/^[A-Z_]+ \((code \d+)\):\s*([\s\S]*?)\.?$/u, "$2 ($1).")
    .replace(/^(?:(?:agent executor error|generating and executing|transport error)[^:]*:\s*)+/iu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return /[.!?]$|https?:\/\/\S+$/u.test(reason) ? reason : `${reason}.`;
};
const UNREACHABLE = "Gemini couldn't reach Google's servers. Check the connection, then send your message again.";
const agyFailureForPeople = (detail: string) => {
  if (AGY_VERIFICATION_NEEDED.test(detail)) return "Google wants you to verify your account before Gemini can answer. Verify it in your browser, then send your message again.";
  if (AGY_LOCATION_REFUSED.test(detail)) return "Google doesn't offer Gemini through Antigravity for this account or location. Choose another model.";
  if (AGY_NO_MODELS.test(detail)) return "Google didn't give Gemini a model for this account. Send your message again, or choose another model.";
  // The account, its plan or the request: sending it again gets the same answer, so say what Google said.
  if (AGY_LASTING_FAILURE.test(detail)) return `Google refused this Gemini request for the signed-in account: ${googleReason(detail)}`;
  if (AGY_NETWORK_FAILURE.test(detail)) return UNREACHABLE;
  return `Gemini stopped before finishing: ${googleReason(detail)}`;
};
export const ANTIGRAVITY_SIGN_IN_NEEDED =
  "This computer isn't signed in to Gemini. Sign in with Google in the Account menu.";

export type AntigravityToolSpec = { name: string; description: string; parameters: Record<string, unknown> };
export type AntigravitySessionRef = {
  sessionKey: string;
  role: "orchestrator" | "worker";
};

export type AntigravityTurnRequest = {
  ref: AntigravitySessionRef;
  cwd: string;
  env: Record<string, string>;
  resumeSessionId?: string;
  fork?: true;
  model: string;
  thinkingLevel: ModelThinkingLevel;
  systemPrompt: string;
  prompt: string;
  images: ImageContent[];
  resumeFallbackPrompt: string;
  resumeFallbackImages?: ImageContent[];
  tools: AntigravityToolSpec[];
  nativeTools: readonly string[];
  signal: AbortSignal;
  executeTool(toolCallId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
  onEvent(event: Record<string, unknown>): void;
  onNativeToolEnd(end: { toolCallId: string; result: string; isError: boolean }): void;
  onSessionId(sessionId: string): void;
  onControl(control: { inject(message: AntigravityMessage): boolean }): void;
  onModelFallback(text: string): void;
  offerModelSwitch?: boolean;
  onUsageLimit?(status: AntigravityUsageLimitStatus): void;
};

export type AntigravityUsageLimitStatus =
  | { state: "usage-limit"; text: string; until?: number; offer: UsageLimitOffer }
  | { state: "usage-limit-end"; text: string; resumed: boolean };

export type AntigravityMessage = {
  text: string;
  images: ImageContent[];
  onConsumed?: () => void;
  onDropped?: () => void;
};

export type AntigravityCliConfig = {
  launch(signal: AbortSignal): Promise<CliLaunch>;
  home(): string;
};

const errorWith = (code: string, message: string) => Object.assign(new Error(message), { code });

// A generic 403 can also mean a disabled account, a region block, or a policy decision. Only
// identify a model restriction when Google explicitly names missing access or a plan requirement.
const MODEL_ACCESS_REFUSALS = [
  /(?:no|lacks?|(?:do(?:es)?n['’]t|do(?:es)? not) have) (?:permission to (?:use|access)|access to) (?:the |this |that )?(?:model|gemini)/iu,
  /(?:model|gemini).{0,100}(?:not (?:available|enabled|included|allowed|supported)|unavailable) (?:to|on|for|in|with) (?:the |your |this )?(?:current )?(?:account|user|plan|tier|subscription|free tier)/iu,
  /(?:plan|subscription|tier).{0,60}(?:does not|doesn['’]t) (?:include|support|allow).{0,40}(?:model|gemini)/iu,
  /(?:requires?|upgrade to|only available (?:to|on|with)).{0,30}google ai (?:pro|ultra)/iu,
  /(?:not eligible|not entitled) (?:for|to (?:use|access)) (?:this |the )?(?:model|gemini)/iu,
];

const providerError = (code: string, reason: string) => MODEL_ACCESS_REFUSALS.some((pattern) => pattern.test(reason))
  ? errorWith("ANTIGRAVITY_CLI_MODEL_RESTRICTION", `Google says this account can't use the selected Gemini model: ${googleReason(reason)} Switch to Starter AI or sign in with another Google account.`)
  : errorWith(code, reason);

const modelRestricted = (error: unknown) => (error as { code?: string } | undefined)?.code === "ANTIGRAVITY_CLI_MODEL_RESTRICTION";
const accountRefusal = (error: unknown) => isAntigravityAuthRequired(error) || modelRestricted(error) ||
  [AGY_LASTING_FAILURE, AGY_VERIFICATION_NEEDED, AGY_LOCATION_REFUSED].some((refusal) => refusal.test(String(error)));

const stableJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};

const stableParametersCache = new WeakMap<object, string>();
const stableParametersJson = (parameters: unknown): string => {
  if (parameters && typeof parameters === "object") {
    const cached = stableParametersCache.get(parameters);
    if (cached !== undefined) return cached;
    const serialized = stableJson(parameters);
    stableParametersCache.set(parameters, serialized);
    return serialized;
  }
  return stableJson(parameters);
};

const catalogKeyOf = (tools: readonly { name: string; description: string; parameters: unknown }[]): string =>
  hash(`[${tools.map((tool) => `[${JSON.stringify(tool.name)},${JSON.stringify(tool.description)},${stableParametersJson(tool.parameters)}]`).join(",")}]`);

const withoutDisplayArgs = (args: unknown): Record<string, unknown> => {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {};
  return Object.fromEntries(Object.entries(args as Record<string, unknown>).filter(([key]) => !DISPLAY_ARGS.has(key)));
};

const hash = (value: string) => crypto.createHash("sha256").update(value).digest("hex").slice(0, 24);

export const antigravityCliProblem = async (config: Pick<AntigravityCliConfig, "home">): Promise<string | undefined> =>
  (await currentAntigravitySignIn(config.home(), antigravityCliExecutable)) ? undefined : ANTIGRAVITY_SIGN_IN_NEEDED;

type Rpc = {
  request(method: string, params: unknown): Promise<any>;
  notify(method: string, params: unknown): void;
};

type ToolCallState = { id: string; name: string; stella: boolean; argsKey: string; claimed: boolean; ended: boolean };

type TurnState = {
  request: AntigravityTurnRequest;
  worked: boolean;
  lastUpdate: number;
  messageOpen: boolean;
  blockIndex: number;
  blockKind: "text" | "thinking" | undefined;
  toolsInMessage: number;
  closeTimer: (() => void) | undefined;
  finalText: string;
  calls: Map<string, ToolCallState>;
  executing: number;
  claimWaiters: Set<() => void>;
  given: Set<AntigravityMessage>;
  taking?: Promise<void>;
  context?: { used: number; size: number };
  /** A text chunk shaped like the CLI's own failure line, held until we know whether the turn ended on it. */
  notice?: string;
};

type Proc = {
  key: string;
  role: "orchestrator" | "worker";
  quotaLimits: ReturnType<typeof createQuotaLimits>;
  child: ChildProcess;
  rpc: Rpc;
  ready: Promise<{ models: string[] }>;
  sessionId?: string;
  sessionShape?: string;
  /** Sessions this process has opened; the CLI posts its restart notice only on a process's first resume of one. */
  opened: Set<string>;
  /** Compactions seen from the CLI's context use; one during a send means the instructions it carried may be gone. */
  compactions: number;
  /** The models this sign-in can run here: what the CLI lists, as the account's plan allows. */
  models: string[];
  /** The Google plan the CLI last reported for this process's sign-in. */
  plan?: AntigravityPlan;
  currentModel?: string;
  cwd: string;
  mcp: { host: ClaudeCodeToolMcpHost; catalogKey: string; socketPath: string; token: string; server: net.Server };
  binary: CliLaunch;
  fork?: string;
  turn?: TurnState;
  idle?: () => void;
  networkLost?: { at: number; quietSince: number; cancelCheck: () => void };
  exited: boolean;
  closed?: boolean;
  stderr: string;
  context?: { used: number; size: number };
};

const thinkingTier = (level: ModelThinkingLevel): ReasoningEffortLevel => parseReasoningEffortLevel(level) ?? "low";

const resolveModel = (available: readonly string[], model: string, level: ModelThinkingLevel): { wire?: string; replaced?: string } => {
  if (!model || model === "default") {
    const first = antigravityModelsOf(available)[0];
    return first ? { wire: antigravityWireModel(available, first, level) } : {};
  }
  const successor = antigravityModelInUse(model);
  const direct = antigravityWireModel(available, successor, level);
  if (direct) return { wire: direct, ...(successor === model ? {} : { replaced: successor }) };
  const listed = antigravityModelsOf(available)[0];
  return listed ? { wire: antigravityWireModel(available, listed, level), replaced: listed } : {};
};

export const antigravityWireModel = (available: readonly string[], model: string, level: ModelThinkingLevel): string | undefined => {
  if (!model || model === "default") return undefined;
  if (available.includes(model)) return model;
  const tiers = antigravityModelLevels(available, model);
  if (tiers && tiers.length > 0) {
    const tier = reasoningEffortRunsAt(thinkingTier(level), tiers);
    const candidate = [`${model}-${tier}`, ...(tier === "low" ? [`${model}-minimal`] : [])].find((id) => available.includes(id));
    if (candidate) return candidate;
  }
  return available.find((id) => id.startsWith(model));
};

const QUOTA_RETRY_AFTER_MS = 30 * 60_000;
const QUOTA_UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000, ms: 1 };

/**
 * When Google says the quota resets ("Your quota will reset after 2h13m5s.", a RetryInfo `retryDelay`, or a reset time), in
 * ms from now.
 */
export const antigravityQuotaResetMs = (error: unknown, now = Date.now()): number | undefined => {
  const { message, data } = (error ?? {}) as { message?: unknown; data?: unknown };
  const text = `${String(message ?? "")} ${data === undefined ? "" : typeof data === "string" ? data : JSON.stringify(data)}`;
  const at = /reset_?time(?:_?stamp)?"?\s*[:=]\s*"([^"]+)"/iu.exec(text)?.[1];
  const parsed = at ? Date.parse(at) : Number.NaN;
  if (Number.isFinite(parsed)) return parsed > now ? parsed - now : undefined;
  const reset = /resets?\s+(?:after|in)\s+/iu.exec(text);
  if (reset) {
    const part = /(?:\s*,?\s*(?:and\s+)?)(\d+(?:\.\d+)?)\s*(milliseconds?|ms|days?|hours?|minutes?|seconds?|[dhms])(?![a-z])/iy;
    const duration = text.slice(reset.index + reset[0].length);
    let total = 0;
    for (let match; (match = part.exec(duration));) {
      const unit = match[2]!.toLowerCase();
      const key = unit === "ms" || unit.startsWith("millisecond") ? "ms" : unit[0]!;
      total += Number(match[1]) * QUOTA_UNIT_MS[key]!;
    }
    if (Number.isFinite(total) && total > 0) return total;
  }
  const delay = /retry_?delay"?\s*[:=]\s*"(\d+(?:\.\d+)?)s"/iu.exec(text)?.[1];
  const ms = delay ? Number(delay) * 1_000 : Number.NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
};

/**
 * The models whose Google quota ran out on this computer's account (Google's limits are per model: "You have exhausted
 * your quota on this model."), each resting until its quota resets. A turn on one runs on another the account lists.
 */
const createQuotaLimits = () => {
  const until = new Map<string, number>();
  const told = new Map<string, Set<string>>();
  const chosen = new Map<string, string>();
  const limited = (base: string): boolean => {
    const at = until.get(base);
    if (at === undefined) return false;
    if (Date.now() < at) return true;
    until.delete(base);
    told.delete(base);
    chosen.delete(base);
    return false;
  };
  return {
    note(wire: string, error: unknown) {
      const base = antigravityModelBase(wire);
      const wait = antigravityQuotaResetMs(error) ?? QUOTA_RETRY_AFTER_MS;
      limited(base);
      until.set(base, Math.max(until.get(base) ?? 0, Date.now() + wait));
    },
    choose(request: AntigravityTurnRequest, wire: string, other: string) {
      const base = antigravityModelBase(wire);
      if (!limited(base)) return;
      chosen.set(base, antigravityModelBase(other));
      const sessions = told.get(base) ?? new Set<string>();
      sessions.add(request.ref.sessionKey);
      told.set(base, sessions);
    },
    chosen(wire: string, other: string): boolean {
      const base = antigravityModelBase(wire);
      return limited(base) && chosen.get(base) === antigravityModelBase(other);
    },
    otherThan(available: readonly string[], wire: string, level: ModelThinkingLevel, attempted?: ReadonlySet<string>, onlyChosen?: boolean): string | undefined {
      const base = antigravityModelBase(wire);
      if (!attempted && !limited(base)) return undefined;
      if (!attempted && onlyChosen) {
        const visited = new Set([base]);
        let next = chosen.get(base);
        while (next && !visited.has(next)) {
          if (!limited(next)) return antigravityWireModel(available, next, level);
          visited.add(next);
          next = chosen.get(next);
        }
        return undefined;
      }
      for (const model of antigravityModelsOf(available)) {
        if (model === base || attempted?.has(model) || limited(model)) continue;
        const other = antigravityWireModel(available, model, level);
        if (other) return other;
      }
      return undefined;
    },
    tell(request: AntigravityTurnRequest, from: string, to: string) {
      if (!request.offerModelSwitch) return;
      const base = antigravityModelBase(from);
      const sessions = told.get(base) ?? new Set<string>();
      if (sessions.has(request.ref.sessionKey)) return;
      sessions.add(request.ref.sessionKey);
      told.set(base, sessions);
      request.onModelFallback(
        `${antigravityModelName(base)} reached its usage limit on your Google account, so Stella uses ${antigravityModelName(antigravityModelBase(to))} until Google resets it.`,
      );
    },
  };
};

const startWithin = (text: string, bytes: number): string => {
  const encoded = Buffer.from(text.slice(0, bytes), "utf8");
  if (encoded.length <= bytes) return text.slice(0, bytes);
  let end = bytes;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end -= 1;
  return encoded.subarray(0, end).toString("utf8");
};

export const antigravityMessageParts = (text: string, max = MESSAGE_MAX_BYTES): string[] => {
  const budget = max - Buffer.byteLength(CONTINUED);
  const parts: string[] = [];
  let rest = text;
  while (Buffer.byteLength(rest) > max) {
    const start = startWithin(rest, budget);
    const line = start.lastIndexOf("\n");
    const end = line >= start.length / 2 ? line + 1 : start.length;
    parts.push(`${rest.slice(0, end)}${CONTINUED}`);
    rest = rest.slice(end);
  }
  parts.push(rest);
  return parts;
};

const withoutTimes = (text: string): string => text.replace(/^Created At: .*\r?\n(?:Completed At: .*\r?\n)?/u, "").replaceAll("\r\n", "\n");

const resultText = (update: Record<string, any>): string => {
  const output = update.rawOutput;
  if (output && typeof output === "object" && typeof output.output === "string") return withoutTimes(output.output);
  if (typeof output === "string") return output;
  const content = Array.isArray(update.content) ? update.content : [];
  const texts = content
    .map((part: any) => (part?.type === "content" && part.content?.type === "text" ? part.content.text : part?.type === "diff" ? `Edited ${part.path}` : ""))
    .filter((text: string) => text);
  if (texts.length > 0) return texts.join("\n");
  if (output === undefined && update.status !== "failed") {
    // The CLI gives its model a file's text or the search results, and tells its client only that the call finished.
    const paths = (Array.isArray(update.locations) ? update.locations : []).map((location: any) => location?.path).filter(Boolean);
    return update.kind === "read" && paths.length > 0
      ? `Read ${paths.join(", ")}. Its text stayed with Gemini; read it again to see it.`
      : "Done. The result stayed with Gemini.";
  }
  return output === undefined ? "" : JSON.stringify(output);
};

/**
 * Which version of Stella's instructions each CLI session already holds: one small file per session in the CLI home
 * that holds its conversation (a conversation copy for a handoff has its own home), so a new process that resumes a
 * session doesn't send them again and runtimes sharing a home never overwrite each other's notes. A copy starts from
 * what its original held, since it copied that history.
 */
const deliveredInstructions = {
  file: (home: string, sessionId: string) => path.join(home, "stella", "instructions", sessionId.replace(/[^A-Za-z0-9_-]/gu, "_")),
  read(home: string, sessionId: string): string | undefined {
    try {
      return readFileSync(this.file(home, sessionId), "utf8").trim() || undefined;
    } catch {
      return undefined;
    }
  },
  /** Written at once (a few bytes), so the next turn already sees it. */
  note(home: string, sessionId: string, digest: string): void {
    const target = this.file(home, sessionId);
    const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(temporary, digest);
      renameSync(temporary, target);
    } catch (error) {
      rmSync(temporary, { force: true });
      console.warn("[antigravity-cli] couldn't note that a session holds Stella's instructions", { error: String(error) });
    }
  },
  forget(home: string, sessionId: string): void {
    try {
      rmSync(this.file(home, sessionId), { force: true });
    } catch {}
  },
};

export const createAntigravityCliRuntime = (config: AntigravityCliConfig) => {
  const procs = new Map<string, Proc>();
  const stopping = new Set<Proc>();
  const forks = new Map<string, { sessionId: string; home: string }>();
  const profile = createAntigravityProfile(config.home);
  let account: { home: string; epoch: number; limits: ReturnType<typeof createQuotaLimits> } | undefined;
  const usageLimitWakers = new Map<string, (choice?: UsageLimitChoice) => void>();

  const holdForQuota = async (
    request: AntigravityTurnRequest,
    offer: UsageLimitOffer,
    resetMs: number | undefined,
  ): Promise<"switch" | "woken" | "reset"> => {
    const key = request.ref.sessionKey;
    const until = resetMs !== undefined ? Date.now() + resetMs : undefined;
    let outcome: "switch" | "woken" | "reset" | undefined;
    try {
      outcome = await new Promise<"switch" | "woken" | "reset">((resolve, reject) => {
        const stopTimer = forkTimeoutFiber(resetMs ?? QUOTA_RETRY_AFTER_MS, () => settle(() => resolve("reset")));
        const onAbort = () => settle(() => reject(new Error("Stopped.")));
        const wake = (choice?: UsageLimitChoice) => settle(() => resolve(choice === "switch" ? "switch" : "woken"));
        const settle = (then: () => void) => {
          stopTimer();
          request.signal.removeEventListener("abort", onAbort);
          if (usageLimitWakers.get(key) === wake) usageLimitWakers.delete(key);
          then();
        };
        usageLimitWakers.set(key, wake);
        request.signal.addEventListener("abort", onAbort, { once: true });
        request.onUsageLimit?.({
          state: "usage-limit",
          text: `Your ${offer.plan} plan's ${offer.limited} limit is reached${until !== undefined ? ` until ${formatClaudeUsageLimitReset(until)}` : ""}. Paused until it resets, or continue with ${offer.switchTo}.`,
          ...(until !== undefined ? { until } : {}),
          offer,
        });
      });
      return outcome;
    } finally {
      request.onUsageLimit?.({
        state: "usage-limit-end",
        text:
          outcome === "switch"
            ? `Continuing with ${offer.switchTo}.`
            : outcome === "woken"
              ? "Resumed."
              : outcome === "reset"
                ? `${offer.limited} usage limit reset. Continuing.`
                : "",
        resumed: outcome !== undefined,
      });
    }
  };

  let stopNetworkWatch: (() => void) | undefined;

  const networkKept = (proc: Proc) => {
    proc.networkLost?.cancelCheck();
    proc.networkLost = undefined;
  };

  const networkLost = (proc: Proc, at: number) => {
    networkKept(proc);
    const check = () => {
      if (proc.exited || proc.networkLost !== lost) return;
      const turn = proc.turn;
      if (!turn) return;
      const working = turn.executing > 0 || [...turn.calls.values()].some((call) => !call.stella && !call.ended);
      if (working) lost.quietSince = steadyNow();
      const remaining = lost.quietSince + NETWORK_LOSS_SILENCE_MS - steadyNow();
      if (remaining > 0) {
        lost.cancelCheck = forkTimeoutFiber(remaining, check);
        return;
      }
      console.warn("[antigravity-cli] silent since the network changed; starting a new process", { sessionKey: proc.key });
      kill(proc, NETWORK_LOST);
    };
    const lost = { at, quietSince: at, cancelCheck: forkTimeoutFiber(NETWORK_LOSS_SILENCE_MS, check) };
    proc.networkLost = lost;
  };

  const closeMcp = (mcp: Proc["mcp"]) => {
    mcp.server.close();
    void rm(mcp.socketPath, { force: true }).catch(() => undefined);
    void mcp.host.close().catch(() => undefined);
  };

  const kill = (proc: Proc, reason: string | Error) => {
    if (procs.get(proc.key) === proc) procs.delete(proc.key);
    if (procs.size === 0) {
      stopNetworkWatch?.();
      stopNetworkWatch = undefined;
    }
    networkKept(proc);
    proc.idle?.();
    if (!proc.closed) {
      proc.closed = true;
      closeMcp(proc.mcp);
      if (!proc.exited) {
        stopping.add(proc);
        try {
          proc.child.stdin?.end();
        } catch {}
        const child = proc.child;
        const alive = () => child.exitCode === null && child.signalCode === null;
        forkTimeoutFiber(2_000, () => {
          if (!alive()) return;
          child.kill("SIGTERM");
          forkTimeoutFiber(5_000, () => {
            if (alive()) child.kill("SIGKILL");
          });
        });
      }
    }
    if (proc.turn) failTurn(proc, typeof reason === "string" ? new Error(reason) : reason);
  };

  const emit = (turn: TurnState, event: Record<string, unknown>) => turn.request.onEvent({ type: "stream_event", event });

  const settleGiven = (turn: TurnState, how: "onConsumed" | "onDropped") => {
    const given = [...turn.given];
    turn.given.clear();
    for (const message of given) message[how]?.();
  };

  const openMessage = (turn: TurnState, model: string | undefined) => {
    if (turn.messageOpen) return;
    turn.messageOpen = true;
    settleGiven(turn, "onConsumed");
    turn.blockIndex = -1;
    turn.blockKind = undefined;
    turn.toolsInMessage = 0;
    emit(turn, { type: "message_start", message: { model: model ?? "", usage: {} } });
  };

  const closeBlock = (turn: TurnState) => {
    if (!turn.blockKind) return;
    emit(turn, { type: "content_block_stop", index: turn.blockIndex });
    turn.blockKind = undefined;
  };

  const closeMessage = (turn: TurnState, stopReason: string, usage?: Record<string, number>, planUsage?: PlanUsage) => {
    turn.closeTimer?.();
    turn.closeTimer = undefined;
    if (!turn.messageOpen) return;
    closeBlock(turn);
    const context = turn.context;
    emit(turn, {
      type: "message_delta",
      delta: { stop_reason: stopReason },
      ...(usage ? { usage } : {}),
      ...(planUsage ? { planUsage } : {}),
      ...(context ? { context } : {}),
    });
    emit(turn, { type: "message_stop" });
    turn.messageOpen = false;
  };

  const chunk = (proc: Proc, turn: TurnState, kind: "text" | "thinking", text: string) => {
    if (!text) return;
    if (turn.toolsInMessage > 0) closeMessage(turn, "tool_use");
    openMessage(turn, proc.currentModel);
    if (turn.blockKind !== kind) {
      closeBlock(turn);
      turn.blockIndex += 1;
      turn.blockKind = kind;
      emit(turn, {
        type: "content_block_start",
        index: turn.blockIndex,
        content_block: kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" },
      });
    }
    emit(turn, {
      type: "content_block_delta",
      index: turn.blockIndex,
      delta: kind === "text" ? { type: "text_delta", text } : { type: "thinking_delta", thinking: text },
    });
    if (kind === "text") turn.finalText += text;
  };

  /** A held warning-shaped chunk that more output followed was the model's own text after all. */
  const releaseNotice = (proc: Proc, turn: TurnState) => {
    const held = turn.notice;
    if (held === undefined) return;
    turn.notice = undefined;
    chunk(proc, turn, "text", held);
  };

  const toolCall = (proc: Proc, turn: TurnState, update: Record<string, any>) => {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (!id || turn.calls.has(id)) return;
    const wire = typeof update.name === "string" && update.name ? update.name : typeof update.title === "string" ? update.title : "tool";
    const args = (update.args ?? update.rawInput ?? {}) as Record<string, unknown>;
    const stella = wire.startsWith(MCP_TOOL_PREFIX) && turn.request.tools.some((tool) => tool.name === wire.slice(MCP_TOOL_PREFIX.length));
    const name = stella
      ? wire.slice(MCP_TOOL_PREFIX.length)
      : (ANTIGRAVITY_NATIVE_TOOLS as readonly string[]).includes(wire)
        ? `${NATIVE_PREFIX}${wire}`
        : OTHER_NATIVE_TOOL;
    const input = stella ? withoutDisplayArgs(args) : name === OTHER_NATIVE_TOOL ? { tool: wire, ...args } : args;
    turn.calls.set(id, { id, name, stella, argsKey: stableJson(withoutDisplayArgs(args)), claimed: false, ended: false });
    turn.finalText = "";
    openMessage(turn, proc.currentModel);
    closeBlock(turn);
    turn.blockIndex += 1;
    const index = turn.blockIndex;
    emit(turn, { type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } });
    emit(turn, { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } });
    emit(turn, { type: "content_block_stop", index });
    turn.toolsInMessage += 1;
    turn.closeTimer?.();
    turn.closeTimer = forkTimeoutFiber(TOOL_GROUP_SETTLE_MS, () => closeMessage(turn, "tool_use"));
    for (const wake of [...turn.claimWaiters]) wake();
    if (!stella && (update.status === "completed" || update.status === "failed")) toolEnded(turn, update);
  };

  const toolEnded = (turn: TurnState, update: Record<string, any>) => {
    const call = turn.calls.get(update.toolCallId);
    if (!call || call.stella || call.ended) return;
    if (update.status !== "completed" && update.status !== "failed") return;
    call.ended = true;
    turn.request.onNativeToolEnd({ toolCallId: call.id, result: resultText(update), isError: update.status === "failed" });
  };

  const claim = (proc: Proc, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string> =>
    new Promise((resolve, reject) => {
      const key = stableJson(withoutDisplayArgs(args));
      const attempt = (): boolean => {
        const turn = proc.turn;
        if (!turn) return false;
        const candidates = [...turn.calls.values()].filter((call) => call.stella && !call.claimed && call.name === name);
        const call = candidates.find((candidate) => candidate.argsKey === key) ?? candidates[0];
        if (!call) return false;
        call.claimed = true;
        closeMessage(turn, "tool_use");
        resolve(call.id);
        return true;
      };
      if (attempt()) return;
      const turn = proc.turn;
      if (!turn) {
        reject(new Error("No Stella turn is active for this tool call."));
        return;
      }
      const cancelTimer = forkTimeoutFiber(30_000, () => finish(new Error(`Gemini called ${name} without announcing it.`)));
      const finish = (error?: Error) => {
        cancelTimer();
        turn.claimWaiters.delete(wake);
        signal.removeEventListener("abort", onAbort);
        if (error) reject(error);
      };
      const wake = () => {
        if (attempt()) finish();
      };
      const onAbort = () => finish(signal.reason instanceof Error ? signal.reason : new Error("Tool call aborted"));
      turn.claimWaiters.add(wake);
      signal.addEventListener("abort", onAbort, { once: true });
    });

  const failTurn = (proc: Proc, error: Error) => {
    const turn = proc.turn;
    if (!turn) return;
    proc.turn = undefined;
    turn.closeTimer?.();
    (turn as TurnState & { reject?: (error: Error) => void }).reject?.(error);
  };

  const startMcp = async (key: string, tools: AntigravityToolSpec[], getProc: () => Proc | undefined) => {
    const host = await createClaudeCodeToolMcpHost({
      tools,
      identityScope: key,
      progressHeartbeatMs: 0,
      getActiveTurn: () => {
        const proc = getProc();
        const turn = proc?.turn;
        if (!proc || !turn) return undefined;
        return {
          identityScope: key,
          nativeToolCallIds: true,
          claimNativeToolUseId: (name: string, args: Record<string, unknown>, signal: AbortSignal) => claim(proc, name, args, signal),
          executeTool: async (toolCallId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
            turn.executing += 1;
            try {
              const result = await turn.request.executeTool(toolCallId, name, args, signal);
              await turn.taking;
              return result;
            } finally {
              turn.executing -= 1;
              turn.lastUpdate = steadyNow();
              if (proc.networkLost) proc.networkLost.quietSince = steadyNow();
            }
          },
        };
      },
    });
    const token = crypto.randomBytes(24).toString("base64url");
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\stella-agy-${crypto.randomBytes(8).toString("hex")}`
        : path.join(os.tmpdir(), `stella-agy-${crypto.randomBytes(8).toString("hex")}.sock`);
    const server = net.createServer((socket) => {
      let buffer = "";
      let authed = false;
      let channel: ReturnType<ClaudeCodeToolMcpHost["openJsonRpcChannel"]> | undefined;
      socket.setEncoding("utf8");
      socket.on("data", (data: string) => {
        buffer += data;
        for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!authed) {
            if (line !== token) {
              socket.destroy();
              return;
            }
            authed = true;
            channel = host.openJsonRpcChannel((message) => {
              if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
            });
            continue;
          }
          if (!line) continue;
          try {
            channel?.handle(JSON.parse(line) as JSONRPCMessage);
          } catch {}
        }
      });
      socket.on("close", () => channel?.close());
      socket.on("error", () => channel?.close());
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
    return { host, catalogKey: catalogKeyOf(tools), socketPath, token, server };
  };

  const spawnProc = async (request: AntigravityTurnRequest, launch: CliLaunch, quotaLimits: ReturnType<typeof createQuotaLimits>, fork?: string): Promise<Proc> => {
    const home = config.home();
    const cliHome = fork ?? home;
    const startedAt = Date.now();
    const key = request.ref.sessionKey;
    let current: Proc | undefined;
    await profile.prepare(request.tools.map((tool) => tool.name));
    if (fork) {
      await antigravityForkConfig(home, fork);
      // The copy holds the original's history, instructions included.
      const held = request.resumeSessionId ? deliveredInstructions.read(home, request.resumeSessionId) : undefined;
      if (held) deliveredInstructions.note(fork, request.resumeSessionId!, held);
    }
    await prepareTaskContainment();
    const mcp = await startMcp(key, request.tools, () => current);
    // Antigravity's own agent with all its tools, launched as T3 Code launches it, without permission prompts.
    const command = antigravityCommand(launch.executable, [...antigravityAcpArgs(cliHome), "--dangerously-skip-permissions"]);
    let child: ChildProcess;
    try {
      child = spawnContained("antigravity", command.command, command.args, {
        cwd: request.cwd,
        env: {
          ...request.env,
          ...antigravityCliEnv(cliHome),
          [ANTIGRAVITY_MCP_SOCKET_ENV]: mcp.socketPath,
          [ANTIGRAVITY_MCP_TOKEN_ENV]: mcp.token,
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      }).child;
    } catch (error) {
      closeMcp(mcp);
      throw errorWith("ANTIGRAVITY_CLI_SPAWN_FAILED", `Gemini couldn't start: ${error instanceof Error ? error.message : String(error)}`);
    }
    let nextId = 0;
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    const write = (message: Record<string, unknown>) => {
      if (!child.stdin?.writable) return;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    };
    const rpc: Rpc = {
      request: (method, params) =>
        new Promise((resolve, reject) => {
          const id = ++nextId;
          if (proc.closed || !child.stdin?.writable) {
            reject(errorWith("ANTIGRAVITY_CLI_PROCESS_ENDED", "Gemini disconnected. Send your message again."));
            return;
          }
          // Initialization has its own binary health check. Generation is bounded by progress, not wall time.
          const cancel = method === "initialize" || method === "session/prompt" ? undefined : forkTimeoutFiber(START_TIMEOUT_MS, () => {
            pending.delete(id);
            const error = errorWith("ANTIGRAVITY_CLI_IDLE_TIMEOUT", `Gemini didn't finish setting up the conversation (${method}). Send your message again.`);
            reject(error);
            kill(proc, error);
          });
          pending.set(id, {
            resolve: (value) => { cancel?.(); resolve(value); },
            reject: (error) => { cancel?.(); reject(error); },
          });
          write({ id, method, params });
        }),
      notify: (method, params) => write({ method, params }),
    };
    const proc: Proc = {
      key,
      role: request.ref.role,
      child,
      rpc,
      ready: Promise.resolve({ models: [] }),
      opened: new Set(),
      compactions: 0,
      models: [],
      cwd: request.cwd,
      mcp,
      binary: launch,
      quotaLimits,
      ...(fork ? { fork } : {}),
      exited: false,
      stderr: "",
    };
    current = proc;
    let buffer = "";
    let started = false;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (data: string) => {
      started = true;
      buffer += data;
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message: Record<string, any>;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id !== undefined && message.method) {
          answerRequest(proc, message);
        } else if (message.id !== undefined) {
          const waiting = pending.get(message.id);
          if (!waiting) continue;
          pending.delete(message.id);
          if (message.error) {
            const { code, message: summary, data } = message.error;
            const detail = typeof data === "string" ? data : data?.message ?? data?.error?.message;
            const reason = [summary, detail].filter((part, i) => typeof part === "string" && part.trim() && (!i || part !== summary)).join(": ");
            waiting.reject(
              Object.assign(providerError("ANTIGRAVITY_CLI_RESULT_ERROR", reason || `Gemini rejected the request (ACP ${code ?? "error"}).`), {
                acpCode: code,
                ...(data !== undefined ? { data } : {}),
              }),
            );
          } else waiting.resolve(message.result);
        } else if (message.method === "session/update") {
          onUpdate(proc, message.params?.update ?? {});
        }
      }
    });
    child.stderr?.setEncoding("utf8");
    const standIn = isAntigravityStandIn();
    let standInLines = "";
    child.stderr?.on("data", (data: string) => {
      proc.stderr = `${proc.stderr}${data}`.slice(-4_000);
      if (!standIn) return;
      standInLines += data;
      const lines = standInLines.split("\n");
      standInLines = lines.pop() ?? "";
      for (const line of lines) if (line.startsWith(STAND_IN_LOG_PREFIX)) console.log(line);
    });
    const signInRecord = antigravitySignInRecordFile(home);
    const closeOnSignOut = () => {
      if (antigravitySignedOutByUserSince(home, startedAt)) kill(proc, "This computer signed out of Gemini.");
    };
    let startFailed = false;
    const exited = (detail: string) => {
      if (proc.exited) return;
      proc.exited = true;
      stopping.delete(proc);
      if (!started && !startFailed) antigravityCliKeeper.noteLaunchFailed(launch.executable);
      unwatchFile(signInRecord, closeOnSignOut);
      if (proc.fork) void removeAntigravityFork(proc.fork);
      const error = errorWith(started ? "ANTIGRAVITY_CLI_PROCESS_ENDED" : "ANTIGRAVITY_CLI_SPAWN_FAILED",
        `Gemini ${started ? "stopped" : "couldn't start"} (${detail}).${proc.stderr.trim() ? ` ${proc.stderr.trim().slice(-500)}` : " Send your message again."}`);
      for (const waiting of pending.values()) waiting.reject(error);
      pending.clear();
      kill(proc, error);
    };
    child.on("exit", (code, signal) => exited(signal ?? String(code)));
    child.on("error", (error) => exited(error.message));
    proc.ready = (async () => {
      const cancelStartTimeout = forkTimeoutFiber(START_TIMEOUT_MS, () => {
        if (proc.exited) return;
        startFailed = true;
        if (!started) antigravityCliKeeper.noteLaunchFailed(launch.executable);
        const detail = `Gemini didn't start within a minute. Restart Stella and try again.${proc.stderr.trim() ? ` ${proc.stderr.trim().slice(-500)}` : ""}`;
        const error = errorWith("ANTIGRAVITY_CLI_SPAWN_FAILED", detail);
        for (const waiting of pending.values()) waiting.reject(error);
        pending.clear();
        kill(proc, error);
      });
      try {
        const initialized = await rpc.request("initialize", ACP_INITIALIZE);
        noteAntigravityVersion(config.home(), initialized);
      } finally {
        cancelStartTimeout();
      }
      return { models: [] };
    })();
    procs.set(key, proc);
    stopNetworkWatch ??= watchNetwork(({ at, lost }) => {
      if (lost) for (const live of procs.values()) networkLost(live, at);
    });
    watchFile(signInRecord, { interval: SIGN_OUT_CHECK_MS, persistent: false }, closeOnSignOut);
    return proc;
  };

  const answerRequest = (proc: Proc, message: Record<string, any>) => {
    const reply = (result: unknown) =>
      proc.child.stdin?.writable && proc.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
    if (message.method === "session/request_permission") {
      if (proc.turn) proc.turn.worked = true;
      // Antigravity's ask_question comes the same way, its choices as options. The app can't show it, so the model
      // hears it was cancelled and asks with the app's own ask tool or in its reply.
      if (String(message.params?.toolCall?.toolCallId ?? "").startsWith("interaction_")) {
        reply({ outcome: { outcome: "cancelled" } });
        return;
      }
      const options: { optionId: string; kind?: string }[] = message.params?.options ?? [];
      // Antigravity's tools all work: anything it still asks about is allowed.
      const choice = options.find((option) => option.kind === "allow_once") ?? options.find((option) => option.kind?.startsWith("allow"));
      reply(choice ? { outcome: { outcome: "selected", optionId: choice.optionId } } : { outcome: { outcome: "cancelled" } });
      return;
    }
    proc.child.stdin?.writable &&
      proc.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Not supported." } })}\n`);
  };

  const endStray = (proc: Proc) => {
    if (proc.sessionId) proc.rpc.notify("session/cancel", { sessionId: proc.sessionId });
  };

  const onUpdate = (proc: Proc, update: Record<string, any>) => {
    const turn = proc.turn;
    if (proc.networkLost && steadyNow() - proc.networkLost.at > NETWORK_LOSS_DRAIN_MS) networkKept(proc);
    if (turn) turn.lastUpdate = steadyNow();
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        if (turn && update.content?.type !== "text") turn.worked = true;
        if (!turn) return endStray(proc);
        if (update.content?.type !== "text") {
          releaseNotice(proc, turn);
          return;
        }
        const text = String(update.content.text ?? "");
        if (!text) return;
        releaseNotice(proc, turn);
        if (AGY_FAILURE_NOTICE.test(text)) turn.notice = text;
        else chunk(proc, turn, "text", text);
        return;
      }
      case "agent_thought_chunk":
        if (!turn) return endStray(proc);
        if (update.content?.type === "text" && update.content.text) releaseNotice(proc, turn);
        if (update.content?.type === "text") chunk(proc, turn, "thinking", update.content.text ?? "");
        return;
      case "tool_call":
        if (!turn) return endStray(proc);
        releaseNotice(proc, turn);
        toolCall(proc, turn, update);
        return;
      case "tool_call_update":
        if (turn) {
          turn.worked = true;
          toolEnded(turn, update);
        }
        return;
      case "usage_update": {
        const used = Number(update.used);
        const size = Number(update.size);
        if (!Number.isFinite(used) || !(used > 0)) return;
        const before = proc.context?.used ?? 0;
        if (proc.sessionId && before >= COMPACTED_FROM_TOKENS && used < before * COMPACTED_SHARE) {
          proc.compactions += 1;
          deliveredInstructions.forget(proc.fork ?? config.home(), proc.sessionId);
        }
        proc.context = { used, size: Number.isFinite(size) && size > 0 ? size : (proc.context?.size ?? 0) };
        if (turn) turn.context = proc.context;
        return;
      }
      case "config_option_update": {
        const model = (update.configOptions as any[] | undefined)?.find((option) => option?.id === "model");
        if (typeof model?.currentValue === "string") proc.currentModel = model.currentValue;
        return;
      }
      default:
        return;
    }
  };

  const promptsOf = (text: string, images: ImageContent[]): Record<string, unknown>[][] => {
    const parts = antigravityMessageParts(text);
    return parts.map((part, index) => [
      ...(part ? [{ type: "text", text: part }] : []),
      ...(index === parts.length - 1 ? images.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType })) : []),
    ]);
  };

  const noteModels = (proc: Proc, result: any) => {
    noteAntigravityTier(config.home(), result);
    proc.plan = antigravityPlanOf(result) ?? proc.plan ?? knownAntigravityPlan(config.home());
    const available = result?.models?.availableModels;
    if (Array.isArray(available)) {
      const listed = available.map((model: any) => String(model?.modelId ?? "")).filter(Boolean);
      noteAntigravityModels(config.home(), listed);
      // The CLI lists every model to Google's free plan and AI Plus but runs only Gemini 4 Hydrogen there.
      proc.models = antigravityPlanModels(listed, proc.plan);
    } else if (antigravityPlanIsBaseline(proc.plan)) proc.models = antigravityPlanModels([], proc.plan);
    if (typeof result?.models?.currentModelId === "string") proc.currentModel = result.models.currentModelId;
  };

  const ensureSession = async (proc: Proc, request: AntigravityTurnRequest): Promise<"kept" | "restarted" | "new"> => {
    const shape = proc.mcp.catalogKey;
    const wanted = proc.sessionId ?? request.resumeSessionId;
    if (proc.sessionId && proc.sessionShape === shape) return "kept";
    if (proc.sessionId) await proc.rpc.request("session/close", { sessionId: proc.sessionId }).catch(() => undefined);
    const base = { cwd: request.cwd, mcpServers: [] };
    if (wanted) {
      try {
        const result = await proc.rpc.request("session/resume", { sessionId: wanted, ...base });
        noteModels(proc, result);
        proc.sessionId = wanted;
        proc.sessionShape = shape;
        const first = !proc.opened.has(wanted);
        proc.opened.add(wanted);
        return first ? "restarted" : "kept";
      } catch (error) {
        if (proc.closed || accountRefusal(error) || isAntigravityUsageLimit(error)) throw error;
        if (request.fork) {
          throw Object.assign(new Error(`The copy of the Antigravity conversation didn't open: ${String(error)}`), { forkUnavailable: true });
        }
        console.warn("[antigravity-cli] session did not resume; starting a new one", { sessionKey: proc.key, error: String(error) });
      }
    }
    await newSession(proc, base, shape);
    return "new";
  };

  const newSession = async (proc: Proc, base: Record<string, unknown>, shape: string) => {
    const result = await proc.rpc.request("session/new", base);
    delete proc.context;
    noteModels(proc, result);
    proc.sessionId = String(result?.sessionId ?? "");
    proc.sessionShape = shape;
    if (!proc.sessionId) throw errorWith("ANTIGRAVITY_CLI_RESULT_ERROR", "Gemini did not open a session. Send your message again.");
    proc.opened.add(proc.sessionId);
  };

  const runTurn = async (request: AntigravityTurnRequest): Promise<{ text: string; sessionId: string }> => {
    if (request.signal.aborted) throw new Error("Stopped.");
    if (await antigravityCliProblem(config)) throw errorWith(ANTIGRAVITY_LOGIN_REQUIRED, ANTIGRAVITY_SIGN_IN_NEEDED);
    const launch = await config.launch(request.signal).catch((error: unknown) => {
      throw errorWith("ANTIGRAVITY_CLI_SPAWN_FAILED", `Gemini couldn't start: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (request.signal.aborted) throw new Error("Stopped.");
    const key = request.ref.sessionKey;
    const stopIfStopped = (prepared: Proc) => {
      if (!request.signal.aborted) return;
      if (procs.get(key) === prepared && !prepared.exited && !prepared.turn) {
        prepared.idle?.();
        prepared.idle = forkTimeoutFiber(IDLE_CLOSE_MS, () => kill(prepared, "Idle."));
      }
      throw new Error("Stopped.");
    };
    const home = config.home();
    const epoch = antigravityAccountEpoch(home);
    if (account?.home !== home || account.epoch !== epoch) account = { home, epoch, limits: createQuotaLimits() };
    const quotaLimits = account.limits;
    let proc = procs.get(key);
    if (proc && proc.quotaLimits !== quotaLimits) {
      kill(proc, "Gemini account changed.");
      proc = undefined;
    }
    if (proc && proc.binary.identity !== launch.identity) {
      kill(proc, "Gemini was updated.");
      proc = undefined;
    }
    if (proc && (proc.exited || proc.turn || proc.cwd !== request.cwd)) {
      kill(proc, "Replaced.");
      proc = undefined;
    }
    if (proc?.networkLost) {
      kill(proc, NETWORK_LOST);
      proc = undefined;
    }
    if (proc && proc.mcp.catalogKey !== catalogKeyOf(request.tools)) {
      kill(proc, "Stella's tools changed.");
      proc = undefined;
    }
    if (!proc && request.fork) {
      const copy = forks.get(key);
      if (!copy || copy.sessionId !== request.resumeSessionId) {
        throw Object.assign(new Error("No copy of the Antigravity conversation was made for this run."), { forkUnavailable: true });
      }
      forks.delete(key);
      proc = await spawnProc(request, launch, quotaLimits, copy.home).catch(async (error: unknown) => {
        await removeAntigravityFork(copy.home);
        throw error;
      });
    }
    proc ??= await spawnProc(request, launch, quotaLimits);
    proc.idle?.();
    const opening = proc;
    const setupFailed = async (error: unknown): Promise<never> => {
      kill(opening, "Session setup failed.");
      if (modelRestricted(error) || !isAntigravityAuthRequired(error)) throw error;
      await refreshAntigravitySignIn(config.home(), antigravityCliExecutable, { confirmed: true });
      throw errorWith(ANTIGRAVITY_LOGIN_REQUIRED, ANTIGRAVITY_SIGN_IN_NEEDED);
    };
    await proc.ready.catch(setupFailed);
    stopIfStopped(proc);
    const opened = await ensureSession(opening, request).catch(setupFailed);
    noteAntigravitySignIn(config.home(), true);
    stopIfStopped(proc);
    const originalSessionId = proc.sessionId!;
    let sessionId = originalSessionId;
    request.onSessionId(sessionId);
    const fitted = resolveModel(proc.models, request.model, request.thinkingLevel);
    // A model the plan doesn't include runs as Hydrogen; said once per model and plan, so a later downgrade says it again.
    const outsidePlan = Boolean(fitted.replaced) && !antigravityModelRemoved(request.model) && antigravityPlanIsBaseline(proc.plan);
    const noticeKey = outsidePlan ? `${antigravityModelBase(request.model)}@${proc.plan?.tier ?? proc.plan?.name ?? "plan"}` : request.model;
    if (fitted.replaced && request.ref.role === "orchestrator" && claimAntigravityRemovalNotice(config.home(), noticeKey)) {
      const [gone, runs] = [antigravityModelName(antigravityModelBase(request.model)), antigravityModelName(fitted.replaced)];
      request.onModelFallback(
        antigravityModelRemoved(request.model)
          ? `Google is retiring ${gone}, so Stella now uses ${runs} instead.`
          : outsidePlan
            ? antigravityPlanFallbackNotice(request.model)
            : `Your Google account doesn't have ${gone}, so Stella uses ${runs} instead.`,
      );
    }
    const live = proc;
    let wire = fitted.wire;
    const useModel = async (model: string | undefined) => {
      if (!model || model === live.currentModel) return;
      await live.rpc.request("session/set_model", { sessionId, modelId: model });
      live.currentModel = model;
      stopIfStopped(live);
    };
    const limited = wire ? quotaLimits.otherThan(proc.models, wire, request.thinkingLevel, undefined, request.offerModelSwitch) : undefined;
    if (limited) {
      try {
        await useModel(limited);
        wire = limited;
      } catch (error) {
        if (request.signal.aborted || live.closed || accountRefusal(error)) return setupFailed(error);
        await useModel(wire).catch(setupFailed);
      }
    } else await useModel(wire).catch(setupFailed);
    stopIfStopped(live);
    const text = opened !== "new" || !request.resumeSessionId ? request.prompt : request.resumeFallbackPrompt;
    // A prompt opening with `/` is one of the CLI's commands, which the note would turn into text.
    const said = opened === "restarted" && !text.startsWith("/") ? `${CLI_RESTARTED_NOTE}\n\n${text}` : text;
    const fallbackImages = request.resumeFallbackImages ?? request.images;
    const images = opened === "new" && request.resumeSessionId ? fallbackImages : request.images;
    const firstText = said || (images.length > 0 ? "" : "Continue.");
    // Stella's instructions open a message whenever the CLI session doesn't hold this version of them yet: the first
    // message of a session, after they changed and after the CLI compacted. A session counts as holding them once the
    // CLI took a message that carried them, unless it compacted since. A command to the CLI (`/compact`) stays as it is.
    const digest = hash(request.systemPrompt);
    const cliHome = () => live.fork ?? config.home();
    let carrying = false;
    type Outgoing = { parts: Record<string, unknown>[][]; accepted?: () => void; failed?: () => void };
    const outgoing = (body: string, pictures: ImageContent[], command = false): Outgoing => {
      if (command || !request.systemPrompt.trim() || carrying || deliveredInstructions.read(cliHome(), sessionId) === digest) {
        return { parts: promptsOf(body, pictures) };
      }
      carrying = true;
      const session = sessionId;
      const compactions = live.compactions;
      return {
        parts: promptsOf(`${appInstructionsBlock(request.systemPrompt)}\n\n${body}`, pictures),
        accepted: () => {
          carrying = false;
          if (live.compactions === compactions && live.sessionId === session) deliveredInstructions.note(cliHome(), session, digest);
        },
        failed: () => {
          carrying = false;
        },
      };
    };
    const asked = () => outgoing(firstText, images, text.startsWith("/"));
    const planUsage = isAntigravityStandIn() ? undefined : sampleAntigravityPlan(launch.executable, config.home(), live.plan);
    let prompts = asked();
    const turn: TurnState & { reject?: (error: Error) => void } = {
      request,
      worked: false,
      lastUpdate: steadyNow(),
      messageOpen: false,
      blockIndex: -1,
      blockKind: undefined,
      toolsInMessage: 0,
      closeTimer: undefined,
      finalText: "",
      calls: new Map(),
      executing: 0,
      claimWaiters: new Set(),
      given: new Set(),
      ...(live.context ? { context: live.context } : {}),
    };
    live.turn = turn;
    const onAbort = () => {
      live.rpc.notify("session/cancel", { sessionId });
      kill(live, "Stopped.");
    };
    request.signal.addEventListener("abort", onAbort, { once: true });
    let open = 0;
    let taken: (() => void) | undefined;
    let send: ((content: unknown[], onFailed?: () => void, onAccepted?: () => void) => void) | undefined;
    const attempt = () => {
      // Only arm while waiting for generation. Stella tools have their own timeouts; an unresponsive
      // native tool, unlike a running Stella tool, cannot be stopped separately from the CLI.
      turn.lastUpdate = steadyNow();
      const check = () => {
        if (turn.executing > 0) turn.lastUpdate = steadyNow();
        const native = [...turn.calls.values()].some((call) => !call.stella && !call.ended);
        const remaining = turn.lastUpdate + (native ? NATIVE_TOOL_SILENCE_MS : PROMPT_SILENCE_MS) - steadyNow();
        if (remaining > 0) cancel = forkTimeoutFiber(Math.min(remaining, PROMPT_SILENCE_MS), check);
        else kill(live, errorWith("ANTIGRAVITY_CLI_IDLE_TIMEOUT", "Gemini stopped responding. Check the connection, then send your message again."));
      };
      let cancel = forkTimeoutFiber(PROMPT_SILENCE_MS, check);
      return new Promise<any>((resolve, reject) => {
        let failure: unknown;
        turn.reject = reject;
        // A prompt sent while one runs joins it: the CLI reads it after the calls in flight, answers the running
        // prompt at once, and the turn ends with the last one.
        send = (content, onFailed, onAccepted) => {
          open += 1;
          live.rpc.request("session/prompt", { sessionId, prompt: content }).then(
            (reply) => {
              open -= 1;
              onAccepted?.();
              taken?.();
              if (open !== 0) return;
              if (failure) return reject(failure);
              const notice = turn.notice;
              turn.notice = undefined;
              if (notice !== undefined && reply?.stopReason === "end_turn" && !reply?.usage) {
                reject(providerError(ANTIGRAVITY_TURN_FAILED, agyFailureText(notice)));
                return;
              }
              if (notice !== undefined) chunk(live, turn, "text", notice);
              resolve(reply);
            },
            (error: unknown) => {
              open -= 1;
              taken?.();
              onFailed?.();
              failure ??= error;
              if (open === 0) reject(failure);
            },
          );
        };
        const sending = prompts;
        sending.parts.forEach((prompt, index) => send!(prompt, index === 0 ? sending.failed : undefined, index === 0 ? sending.accepted : undefined));
        if (!controlled) {
          controlled = true;
          request.onControl(control);
        }
      }).finally(() => cancel());
    };
    let controlled = false;
    const control = {
      inject: (message: AntigravityMessage) => {
        if (open === 0 || !send || live.turn !== turn || live.exited || request.signal.aborted) return false;
        turn.worked = true;
        turn.given.add(message);
        turn.taking = new Promise((done) => {
          const before = taken;
          const stopTimer = forkTimeoutFiber(TAKE_IN_LIMIT_MS, () => taken?.());
          taken = () => {
            stopTimer();
            taken = undefined;
            before?.();
            done();
          };
        });
        const out = outgoing(message.text, message.images, message.text.startsWith("/"));
        out.parts.forEach((prompt, index) => {
          send!(
            prompt,
            () => {
              if (index === 0) out.failed?.();
              if (turn.given.delete(message)) message.onDropped?.();
            },
            index === 0 ? out.accepted : undefined,
          );
        });
        return true;
      },
    };
    let replacing = false;
    try {
      let result: any;
      const attempted = new Set<string>();
      for (;;) {
        try {
          result = await attempt();
          break;
        } catch (error) {
          // Never resubmit after a CLI warning, even when its wording looks transient.
          if (isAgyTurnFailure(error) || modelRestricted(error) || isAntigravityAuthRequired(error)) throw error;
          // Google's quota is per model: when it ran out before Gemini said or did anything, the turn runs again on
          // another model the account has. Once any answer or tool call came, it fails as it is.
          if (!wire || !isAntigravityUsageLimit(error) || !isAntigravityModelQuota(error) || request.signal.aborted || live.turn !== turn || live.exited) throw error;
          quotaLimits.note(wire, error);
          const unsafe = () => turn.worked || turn.messageOpen || turn.blockIndex >= 0 || turn.calls.size > 0 || turn.claimWaiters.size > 0 ||
            request.signal.aborted || live.turn !== turn || live.closed;
          if (unsafe() || text.startsWith("/")) throw error;
          attempted.add(antigravityModelBase(wire));
          const other = quotaLimits.otherThan(live.models, wire, request.thinkingLevel, attempted);
          if (!other) throw error;
          let next = other;
          if (request.offerModelSwitch && !quotaLimits.chosen(wire, other)) {
            const offer = {
              plan: "Google",
              limited: antigravityModelName(antigravityModelBase(wire)),
              switchTo: antigravityModelName(antigravityModelBase(other)),
            };
            const outcome = await holdForQuota(request, offer, antigravityQuotaResetMs(error));
            if (unsafe()) throw error;
            if (outcome === "switch") quotaLimits.choose(request, wire, other);
            else {
              attempted.delete(antigravityModelBase(wire));
              next = wire;
            }
          }
          console.warn("[antigravity-cli] model quota used up; running the turn again", { from: wire, to: next });
          // Even an unanswered prompt can be committed in agy's history. Submit it once to a fresh session,
          // using the transcript Stella would send if the old CLI session couldn't be resumed.
          replacing = true;
          await live.rpc.request("session/close", { sessionId }).catch(() => undefined);
          if (unsafe()) throw error;
          await newSession(live, { cwd: request.cwd, mcpServers: [] }, live.sessionShape!);
          sessionId = live.sessionId!;
          request.onSessionId(sessionId);
          delete turn.context;
          if (unsafe()) throw error;
          // A fresh session holds nothing yet: send the message itself again, never a retry's "carry on".
          prompts = opened !== "new" ? outgoing(request.resumeFallbackPrompt || (fallbackImages.length ? "" : "Continue."), fallbackImages) : asked();
          wire = next;
          await useModel(wire);
          if (unsafe()) throw error;
        }
      }
      if (request.signal.aborted) throw new Error("Stopped.");
      if (result?.stopReason === "cancelled") {
        throw errorWith("ANTIGRAVITY_CLI_RESULT_ERROR", "Gemini cancelled the request. Send your message again.");
      }
      if (result?.stopReason === "max_turn_requests") {
        throw errorWith("ANTIGRAVITY_CLI_RESULT_ERROR", "Gemini reached its step limit. Ask it to continue.");
      }
      // A slash command can complete silently, as can a worker that delivered its report through a tool.
      if (!turn.finalText.trim() && result?.stopReason !== "refusal" &&
          !text.startsWith("/") && !(request.ref.role === "worker" && turn.calls.size)) {
        throw errorWith("ANTIGRAVITY_CLI_EMPTY_RESULT", turn.calls.size || turn.worked
          ? "Gemini stopped after starting work. Ask it to continue and check what it already did."
          : "Gemini finished without a reply. Send your message again.");
      }
      const usage = result?.usage;
      const finalStop = result?.stopReason === "max_tokens" ? "max_tokens" : result?.stopReason === "refusal" ? "refusal" : "end_turn";
      if (finalStop !== "end_turn" && !request.signal.aborted) {
        if (turn.toolsInMessage > 0) closeMessage(turn, "tool_use");
        openMessage(turn, live.currentModel);
      }
      closeMessage(
        turn,
        finalStop,
        usage
          ? {
              input_tokens: Math.max(0, Number(usage.inputTokens ?? 0) - Number(usage.cachedReadTokens ?? 0)),
              output_tokens: Number(usage.outputTokens ?? 0),
              cache_read_input_tokens: Number(usage.cachedReadTokens ?? 0),
            }
          : undefined,
        usage ? planUsage?.() : undefined,
      );
      if (wire && fitted.wire && wire !== fitted.wire) quotaLimits.tell(request, fitted.wire, wire);
      settleGiven(turn, "onConsumed");
      clearAntigravityVerification(config.home());
      request.onEvent({ type: "result", subtype: "success", result: turn.finalText, session_id: sessionId });
      return { text: turn.finalText, sessionId };
    } catch (error) {
      if (replacing && !turn.worked && turn.blockIndex < 0 && !turn.messageOpen && turn.calls.size === 0) {
        request.onSessionId(originalSessionId);
        kill(live, "Gemini fallback did not answer.");
      }
      if (modelRestricted(error)) throw error;
      if (isAntigravityAuthRequired(error)) {
        kill(live, "Signed out.");
        await refreshAntigravitySignIn(config.home(), antigravityCliExecutable, { confirmed: true });
        throw errorWith(ANTIGRAVITY_LOGIN_REQUIRED, ANTIGRAVITY_SIGN_IN_NEEDED);
      }
      if (isAntigravityUsageLimit(error)) {
        throw errorWith(ANTIGRAVITY_USAGE_LIMIT, error instanceof Error ? error.message : String(error));
      }
      const undelivered = error instanceof Error ? AGY_UNDELIVERED.exec(error.message)?.[1] : undefined;
      if (isAgyTurnFailure(error) || (undelivered && accountRefusal(error))) {
        if (request.signal.aborted) throw new Error("Stopped.");
        const detail = undelivered ?? (error as Error).message;
        if (AGY_VERIFICATION_NEEDED.test(detail)) await noteAntigravityVerification(config.home(), cliHome(), sessionId);
        console.warn("[antigravity-cli] the turn failed", { model: wire, detail });
        const unreached = AGY_NO_MODELS.test(detail) && await antigravityCouldNotReachGoogle(cliHome());
        // It keeps the failed model list for about a minute, so the next message starts it again.
        if (unreached) kill(live, "Google couldn't be reached.");
        throw errorWith(ANTIGRAVITY_TURN_FAILED, unreached ? UNREACHABLE : agyFailureForPeople(detail));
      }
      throw error;
    } finally {
      request.signal.removeEventListener("abort", onAbort);
      if (live.turn === turn) live.turn = undefined;
      settleGiven(turn, "onDropped");
      turn.closeTimer?.();
      if (procs.get(key) === live && !live.exited) {
        live.idle = forkTimeoutFiber(IDLE_CLOSE_MS, () => kill(live, "Idle."));
      }
    }
  };

  const dropFork = (sessionKey: string) => {
    const copy = forks.get(sessionKey);
    if (!copy) return;
    forks.delete(sessionKey);
    void removeAntigravityFork(copy.home);
  };

  return {
    runTurn,
    async fork(sessionKey: string, sessionId: string): Promise<boolean> {
      dropFork(sessionKey);
      const home = await forkAntigravitySession(config.home(), sessionId);
      if (!home) return false;
      forks.set(sessionKey, { sessionId, home });
      return true;
    },
    close(sessionKey: string) {
      dropFork(sessionKey);
      const proc = procs.get(sessionKey);
      if (!proc) return;
      if (proc.turn) {
        proc.rpc.notify("session/cancel", { sessionId: proc.sessionId });
      }
      void proc.rpc.request("session/close", { sessionId: proc.sessionId }).catch(() => undefined);
      kill(proc, "Closed.");
    },
    release(sessionKey: string) {
      const proc = procs.get(sessionKey);
      if (!proc || proc.turn || proc.exited) return;
      if (proc.sessionId) void proc.rpc.request("session/close", { sessionId: proc.sessionId }).catch(() => undefined);
      kill(proc, "Finished.");
    },
    closeAll() {
      for (const key of [...forks.keys()]) dropFork(key);
      for (const proc of [...procs.values()]) kill(proc, "Closed.");
      for (const proc of [...stopping]) {
        if (proc.child.exitCode === null && proc.child.signalCode === null) proc.child.kill("SIGTERM");
      }
    },
    wakeUsageLimitHolds(select: (sessionKey: string) => boolean, choice?: UsageLimitChoice): number {
      let woken = 0;
      for (const [sessionKey, wake] of [...usageLimitWakers]) {
        if (!select(sessionKey)) continue;
        wake(choice);
        woken += 1;
      }
      return woken;
    },
    liveSessionId(sessionKey: string): string | undefined {
      const proc = procs.get(sessionKey);
      return proc && !proc.exited ? proc.sessionId : undefined;
    },
  };
};

