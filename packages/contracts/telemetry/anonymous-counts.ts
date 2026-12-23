import { isPaidBillingPlan, normalizeBillingPlan, PAYING_SUBSCRIPTION_STATUSES, type PaidBillingPlan } from "../billing-plans.js";
import {
  INSTALL_SOURCE_PLANS,
  isInstallGuideId,
  type InstallSourcePlan,
} from "../install-source.js";
import { formatAnswerEngines, isAnswerEngineSet, type AnswerEngine } from "./answer-engine.js";

export const ANONYMOUS_COUNTS_ENABLED: boolean = true;

export const ANONYMOUS_COUNTS_SCHEMA_VERSION = 1 as const;

export const ANONYMOUS_COUNTS_ALLOWED_FILE = "counts-allowed";
export const ANONYMOUS_COUNTS_OFF_FILE = "counts-off";

export const ANONYMOUS_COUNTS_ENDPOINTS = {
  development: "https://stella-v2-telemetry-dev.fromyou.workers.dev/v1/counts",
  production: "https://stella-v2-telemetry.fromyou.workers.dev/v1/counts",
} as const;

export const ANONYMOUS_COUNT_ENGINES = [
  "stella",
  "claude_code",
  "chatgpt",
  "gemini",
  "api_key",
  "local",
  "none",
] as const;
export type AnonymousCountEngine = (typeof ANONYMOUS_COUNT_ENGINES)[number];

export const FOUND_VIA_ANSWERS = [
  "google",
  "youtube",
  "tiktok_instagram",
  "reddit",
  "friend",
  "app_store",
  "ai_suggested",
  "other",
] as const;
export type FoundViaAnswer = (typeof FOUND_VIA_ANSWERS)[number];
export type FoundViaChoice = FoundViaAnswer | "skipped";

export const SETUP_STEPS = ["signin", "extras", "chat"] as const;

/** `ai_job`: a starter chip offering one of an /ai topic page's jobs (contracts/ai-page-jobs.ts) to an install from that page. */
export const STARTER_TAPS = ["ideas", "computer", "downloads", "look", "guide", "app", "meet", "ai_job"] as const;
export type StarterTap = (typeof STARTER_TAPS)[number];

export const NEXT_STEP_ACTIONS = ["shown", "tapped"] as const;
export type NextStepAction = (typeof NEXT_STEP_ACTIONS)[number];

export const NEXT_STEP_CAP = 10;
export type SetupStep = (typeof SETUP_STEPS)[number];

export const SETUP_OUTCOME_STAGES = ["install", "hydrate", "start"] as const;
export type SetupOutcomeStage = (typeof SETUP_OUTCOME_STAGES)[number];

export const SETUP_OUTCOMES = ["done", "failed", "abandoned", "started"] as const;
export type SetupOutcome = (typeof SETUP_OUTCOMES)[number];

export const SETUP_OUTCOME_STEPS = [
  "bootstrap",
  "bundle",
  "bun",
  "engine",
  "git",
  "source",
  "sign",
  "packages",
  "start",
  "other",
] as const;
export type SetupOutcomeStep = (typeof SETUP_OUTCOME_STEPS)[number];

export const SETUP_START_KINDS = ["after_update", "ordinary"] as const;
export type SetupStartKind = (typeof SETUP_START_KINDS)[number];

export const SETUP_FAILURE_CAUSES = [
  "network",
  "checksum",
  "disk",
  "access",
  "timeout",
  "tool",
  "crash",
  "unsupported-cpu",
  "other",
] as const;
export type SetupFailureCause = (typeof SETUP_FAILURE_CAUSES)[number];

/** The install's file step the system refused. */
export const SETUP_FILE_STEPS = [
  "create-folder",
  "download-clear",
  "download-rename",
  "unpack",
  "remove-old",
  "final-rename",
  "links",
] as const;

/** Which step, and the system's own error code (Windows 5: access denied, 32: open in another program). Never a path. */
export interface SetupFileError {
  at: (typeof SETUP_FILE_STEPS)[number];
  code: number;
}

/**
 * What a start that ran out of time was doing (launcher/supervisor/src/stuck.rs): these words and numbers only, never
 * a path, a file or another program's name. What the computer didn't answer in time is left out.
 */
export const SETUP_STUCK_WORDS = {
  reached: ["engine", "bun", "webview"],
  app: ["busy", "idle"],
  disk: ["busy", "quiet"],
  graphics: ["driver", "software", "system", "none"],
} as const;
export interface SetupStuck {
  reached?: (typeof SETUP_STUCK_WORDS.reached)[number];
  /** Whether Stella's own processes used the processor or waited. */
  app?: (typeof SETUP_STUCK_WORDS.app)[number];
  /** The whole computer's free processor time and memory, in tens of percent. */
  cpuFree?: number;
  memoryFree?: number;
  disk?: (typeof SETUP_STUCK_WORDS.disk)[number];
  graphics?: (typeof SETUP_STUCK_WORDS.graphics)[number];
  /** From the time limit until nothing of that start was left. */
  closeSeconds: number;
}

export const SETUP_ATTEMPT_MAX = 99;

export const SETUP_OUTCOME_MAX_SECONDS = 7 * 24 * 60 * 60;

export const SETUP_STARTUP_PHASES = ["not-started", "launching", "spawned", "host-connected", "window-painted"] as const;
export const SETUP_STARTUP_TERMINATIONS = [
  "none", "spawn-failed", "timeout", "reported-failure",
  "exit-0", "exit-1", "exit-126", "exit-127", "exit-other",
  "signal-abort", "signal-segv", "signal-bus", "signal-ill", "signal-kill", "signal-term", "signal-trap", "signal-other",
  "windows-access-violation", "windows-illegal-instruction", "windows-dll-not-found", "windows-dll-init",
  "windows-stack-overflow", "windows-fast-fail", "windows-control-c", "windows-other-exception", "other",
] as const;

/** One of the names above, or the exact code of an ending without one: exit-101, signal-31, windows-c000026b. */
export type StartupTermination =
  | (typeof SETUP_STARTUP_TERMINATIONS)[number]
  | `exit-${number}`
  | `signal-${number}`
  | `windows-${string}`;

export interface SetupStartup {
  appRelease: string;
  engineVersion: string;
  termination: StartupTermination;
  phase: (typeof SETUP_STARTUP_PHASES)[number];
}


export const DAY1_MESSAGE_CAP = 30;
export const TURN_ERRORS_PER_DAY = 10;

export const TURN_ERROR_KINDS = [
  "account-auth",
  "billing",
  "capability-required",
  "chatgpt-auth",
  "chatgpt-plan-unavailable",
  "chatgpt-usage-limit",
  "claude-code-login",
  "claude-code-not-installed",
  "claude-code-unusable",
  "claude-code-usage-limit",
  "content-blocked",
  "context-limit",
  "free-allowance-exhausted",
  "gemini-login",
  "gemini-usage-limit",
  "local-model-missing",
  "local-model-unreachable",
  "malformed-request",
  "model-restriction",
  "model-unavailable",
  "network",
  "provider-access",
  "provider-usage-limit",
  "rate-limit",
  "service-unavailable",
  "sign-in-required",
  "timeout",
  "unknown",
  "usage-limit-paused",
  "login-required",
  "no-engine",
] as const;
export type TurnErrorKind = (typeof TURN_ERROR_KINDS)[number];

export const messageErrorOutcome = (kind: Exclude<TurnErrorKind, "usage-limit-paused">) => {
  switch (kind) {
    case "content-blocked":
      return `blocked:${kind}` as const;
    case "billing":
    case "chatgpt-usage-limit":
    case "context-limit":
    case "claude-code-usage-limit":
    case "free-allowance-exhausted":
    case "gemini-usage-limit":
    case "provider-usage-limit":
    case "rate-limit":
      return `usage:${kind}` as const;
    case "account-auth":
    case "capability-required":
    case "chatgpt-auth":
    case "chatgpt-plan-unavailable":
    case "claude-code-login":
    case "claude-code-not-installed":
    case "gemini-login":
    case "local-model-missing":
    case "login-required":
    case "model-restriction":
    case "no-engine":
    case "provider-access":
    case "sign-in-required":
      return `setup:${kind}` as const;
    default:
      return `technical:${kind}` as const;
  }
};

// Bounded terminal evidence. Never transmit model text, provider messages, plans or account IDs.
const MESSAGE_DIAGNOSTICS = [
  "hidden", "empty", "model-error", "faulted", "restart-limit", "interrupted", "journal-empty", "journal-partial",
  "agy-empty-result", "agy-idle-timeout", "agy-result-error", "agy-spawn-failed", "agy-process-ended",
  "agy-warning", "agy-refusal", "agy-model-restriction", "agy-failed",
] as const;
export type MessageDiagnostic = (typeof MESSAGE_DIAGNOSTICS)[number];
export const isMessageDiagnostic = (value: unknown): value is MessageDiagnostic =>
  typeof value === "string" && (MESSAGE_DIAGNOSTICS as readonly string[]).includes(value);
export const isAgyVersion = (value: unknown): value is string =>
  typeof value === "string" && /^\d{1,2}\.\d{1,3}\.\d{1,4}$/u.test(value);

export type MessageOutcome = "pending" | "answered" | "cancelled" | "no_reply" | ReturnType<typeof messageErrorOutcome>;

const MESSAGE_OUTCOMES: ReadonlySet<string> = new Set([
  "pending", "answered", "cancelled", "no_reply", ...TURN_ERROR_KINDS.filter((kind) => kind !== "usage-limit-paused").map(messageErrorOutcome),
]);

export const isMessageOutcome = (value: unknown): value is MessageOutcome =>
  typeof value === "string" && MESSAGE_OUTCOMES.has(value);

const TURN_ERROR_CAUSE = /^[a-z0-9_]{1,24}(?::[a-z0-9_]{1,40}){0,2}$/;

export const isTurnErrorCause = (value: unknown): value is string =>
  typeof value === "string" && TURN_ERROR_CAUSE.test(value);

export const ANONYMOUS_COUNT_PLATFORMS = ["darwin", "win32", "linux"] as const;
export type AnonymousCountPlatform = (typeof ANONYMOUS_COUNT_PLATFORMS)[number];

export const LINUX_SESSION_TYPES = ["wayland", "x11", "tty", "unknown"] as const;
export type LinuxSessionType = (typeof LINUX_SESSION_TYPES)[number];

export const LINUX_DESKTOPS = [
  "hyprland",
  "gnome",
  "kde",
  "xfce",
  "cinnamon",
  "mate",
  "budgie",
  "cosmic",
  "lxqt",
  "lxde",
  "pantheon",
  "deepin",
  "unity",
  "sway",
  "niri",
  "river",
  "wayfire",
  "labwc",
  "i3",
  "other",
] as const;
export type LinuxDesktop = (typeof LINUX_DESKTOPS)[number];

export const APP_ENGINES = ["rune", "electron"] as const;
export type AppEngine = (typeof APP_ENGINES)[number];

export const APP_ENGINE_REASONS = [
  "fallback",
  "old_launcher",
  "x11",
  "chosen",
  "no_launcher",
  "other",
] as const;
export type AppEngineReason = (typeof APP_ENGINE_REASONS)[number];

export const HARDWARE_GPU_VENDORS = ["nvidia", "amd", "intel", "apple", "qualcomm", "virtual", "other", "none", "unknown"] as const;
export type HardwareGpuVendor = (typeof HARDWARE_GPU_VENDORS)[number];

export const HARDWARE_GPU_KINDS = ["discrete", "integrated", "unified", "none", "unknown"] as const;
export type HardwareGpuKind = (typeof HARDWARE_GPU_KINDS)[number];

export const HARDWARE_VRAM_GB = ["lt2", "2", "3", "4", "6", "8", "10", "12", "16", "20", "24", "32", "48+", "shared", "none", "unknown"] as const;
export type HardwareVram = (typeof HARDWARE_VRAM_GB)[number];

export const HARDWARE_RAM_GB = ["lt8", "8", "12", "16", "24", "32", "48", "64", "96", "128+"] as const;
export type HardwareRam = (typeof HARDWARE_RAM_GB)[number];

export const HARDWARE_ARCHES = ["x64", "arm64", "other"] as const;
export type HardwareArch = (typeof HARDWARE_ARCHES)[number];

export const HARDWARE_NVIDIA_GENERATIONS = [
  "maxwell-or-older",
  "pascal",
  "volta",
  "turing",
  "ampere",
  "ada",
  "hopper",
  "blackwell",
  "unknown",
] as const;

const HARDWARE_OS = /^(win10|win11|windows|linux|macos(1[0-9]|[2-9][0-9]))$/;
const HARDWARE_APPLE_CHIP = /^(m[1-9](-pro|-max|-ultra)?|apple-other)$/;

export const isHardwareOs = (value: unknown): value is string => typeof value === "string" && HARDWARE_OS.test(value);

export const isHardwareGeneration = (value: unknown): value is string =>
  typeof value === "string" &&
  ((HARDWARE_NVIDIA_GENERATIONS as readonly string[]).includes(value) || HARDWARE_APPLE_CHIP.test(value));

export type HardwareEvent = {
  type: "hardware";
  gpu: HardwareGpuVendor;
  gpuKind: HardwareGpuKind;
  vram: HardwareVram;
  ram: HardwareRam;
  arch: HardwareArch;
  os: string;
  gen?: string;
};

export const UPDATE_OUTCOMES = ["applied", "waiting", "failed"] as const;
export type UpdateOutcome = (typeof UPDATE_OUTCOMES)[number];

export const UPDATE_WAIT_CAUSES = ["auto_off", "quiet_moment", "merge", "preparing", "retrying", "other"] as const;
export type UpdateWaitCause = (typeof UPDATE_WAIT_CAUSES)[number];

export const UPDATE_FAILURE_CAUSES = ["refused", "would_not_start", "taken_back", "gave_up", "other"] as const;
export type UpdateFailureCause = (typeof UPDATE_FAILURE_CAUSES)[number];

export const UPDATE_OUTCOME_MAX_MINUTES = 30 * 24 * 60;

/** Where an update's background preparation last failed on this install (update-prepare.ts), sent with a waiting update. */
export const UPDATE_PREPARE_HOWS = ["local", "bundle"] as const;
export const UPDATE_PREPARE_STEPS = [
  "plan",
  "merge",
  "classify",
  "stage_deps",
  "check",
  "build",
  "boot_bundles",
  "install",
  "bun",
  "bundle_fetch",
  "bundle_verify",
  "bundle_unpack",
  "record",
  "other",
] as const;
export type UpdatePrepareStep = (typeof UPDATE_PREPARE_STEPS)[number];
export const UPDATE_PREPARE_ERRORS = [
  "timeout",
  "interrupted",
  "git_lock",
  "path_too_long",
  "disk_full",
  "permission",
  "network",
  "build",
  "install",
  "start_check",
  "merge",
  "signature",
  "absent",
  "other",
] as const;
export type UpdatePrepareError = (typeof UPDATE_PREPARE_ERRORS)[number];
export const UPDATE_PREPARE_MAX_FAILURES = 99;

export interface UpdatePrepareFailure {
  how: (typeof UPDATE_PREPARE_HOWS)[number];
  step: UpdatePrepareStep;
  error: UpdatePrepareError;
  /** Failed runs from the running version so far (capped). */
  failures: number;
}

export const UPDATE_START_PHASES = [...SETUP_STARTUP_PHASES, "ready"] as const;

export interface UpdateStart {
  termination: StartupTermination;
  phase: (typeof UPDATE_START_PHASES)[number];
  engine: string;
}

export type UpdateOutcomeEvent =
  | { type: "update_outcome"; from: string; to: string; outcome: "applied"; minutes: number }
  | {
      type: "update_outcome";
      from: string;
      to: string;
      outcome: "waiting";
      cause: UpdateWaitCause;
      minutes: number;
      prepare?: UpdatePrepareFailure;
    }
  | {
      type: "update_outcome";
      from: string;
      to: string;
      outcome: "failed";
      cause: UpdateFailureCause;
      minutes: number;
      start?: UpdateStart;
    };

export const PLAN_STARTED_PLANS = ["plus", "pro", "max", "credit"] as const;
export type PlanStartedPlan = (typeof PLAN_STARTED_PLANS)[number];

export const PLAN_STARTED_SEEN = ["started", "at_sign_in"] as const;
export type PlanStartedSeen = (typeof PLAN_STARTED_SEEN)[number];

export const SIGN_IN_FROM = [
  "onboarding",
  "top_bar",
  "sign_in_screen",
  "trial_used",
  "error_toast",
  "capability",
  "billing",
  "connect_plan",
  "connect",
  "other",
] as const;
export type SignInFrom = (typeof SIGN_IN_FROM)[number];

export const isSignInFrom = (value: unknown): value is SignInFrom =>
  typeof value === "string" && (SIGN_IN_FROM as readonly string[]).includes(value);

export const payingPlanOf = (status: {
  plan: unknown;
  subscriptionStatus: unknown;
  credits?: { balanceUsd?: unknown } | null;
}): PlanStartedPlan | null => {
  const plan = normalizeBillingPlan(status.plan);
  if (
    isPaidBillingPlan(plan) &&
    typeof status.subscriptionStatus === "string" &&
    PAYING_SUBSCRIPTION_STATUSES.has(status.subscriptionStatus)
  ) {
    return plan satisfies PaidBillingPlan;
  }
  const balance = status.credits?.balanceUsd;
  return typeof balance === "number" && balance > 0 ? "credit" : null;
};

export type AnonymousCountEvent =
  | { type: "first_run"; existingInstall: boolean }
  | { type: "engine_chosen"; engine: AnonymousCountEngine }
  | { type: "first_reply"; engine: AnonymousCountEngine }
  | {
      type: "active_day";
      session?: LinuxSessionType;
      desktop?: LinuxDesktop;
      appEngine?: AppEngine;
      appEngineReason?: AppEngineReason;
    }
  | { type: "found_via"; answer: FoundViaChoice }
  | { type: "setup_step"; step: SetupStep }
  | { type: "message_outcome"; outcome: MessageOutcome; engine: AnonymousCountEngine; diagnostic?: MessageDiagnostic; agyVersion?: string }
  | { type: "answered_by"; engines: AnswerEngine[] }
  | { type: "day1_message"; n: number; engine: AnonymousCountEngine }
  | { type: "turn_error"; kind: TurnErrorKind; engine: AnonymousCountEngine }
  | { type: "turn_error_cause"; kind: TurnErrorKind; cause: string; engine: AnonymousCountEngine }
  | { type: "install_source"; guide: string }
  | { type: "plan_connected"; plan: InstallSourcePlan }
  | { type: "signed_in" }
  | { type: "signin_started"; from: SignInFrom }
  | {
      type: "setup_outcome";
      stage: SetupOutcomeStage;
      outcome: SetupOutcome;
      step?: SetupOutcomeStep | SetupStartKind;
      cause?: SetupFailureCause;
      startup?: SetupStartup;
      fileError?: SetupFileError;
      stuck?: SetupStuck;
      seconds: number;
      attempt?: number;
    }
  | UpdateOutcomeEvent
  | { type: "plan_started"; plan: PlanStartedPlan; seen: PlanStartedSeen }
  | { type: "starter_tap"; starter: StarterTap }
  | { type: "next_step"; action: NextStepAction; n: number }
  | HardwareEvent;

export const ANONYMOUS_COUNT_LATER_EVENTS: ReadonlySet<AnonymousCountEvent["type"]> = new Set([
  "install_source",
  "plan_connected",
  "turn_error_cause",
  "message_outcome",
  "answered_by",
  "setup_outcome",
  "signed_in",
  "update_outcome",
  "plan_started",
  "signin_started",
  "starter_tap",
  "next_step",
  "hardware",
]);

export const ANONYMOUS_COUNT_LATER_ENGINES: Readonly<
  Partial<Record<AnonymousCountEngine, AnonymousCountEngine>>
> = { gemini: "api_key" };
export const ANONYMOUS_COUNT_LATER_TURN_ERROR_KINDS: Readonly<
  Partial<Record<TurnErrorKind, TurnErrorKind>>
> = {
  "chatgpt-plan-unavailable": "provider-access",
  "gemini-login": "unknown",
  "gemini-usage-limit": "unknown",
  "provider-usage-limit": "rate-limit",
};

export type AnonymousCountRequest =
  | { type: "engine_chosen" }
  | { type: "first_reply" }
  | { type: "setup_step"; step: SetupStep }
  | { type: "message_sent"; sendId: string; alias?: string }
  | { type: "message_result"; sendId: string; outcome: Exclude<MessageOutcome, "pending">; answeredBy?: AnswerEngine; diagnostic?: MessageDiagnostic }
  | { type: "turn_error"; kind: TurnErrorKind; cause?: string }
  | { type: "plan_connected"; plan: InstallSourcePlan }
  | { type: "signin_started"; from: SignInFrom }
  | { type: "billing_seen"; account: string; plan: PlanStartedPlan | null }
  | { type: "starter_tap"; starter: StarterTap }
  | { type: "next_step"; action: NextStepAction };

export const isBillingAccountHash = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

export const isPlanStartedPlan = (value: unknown): value is PlanStartedPlan =>
  typeof value === "string" && (PLAN_STARTED_PLANS as readonly string[]).includes(value);

export type AnonymousCountItem = {
  eventId: string;
  occurredAtMs: number;
  event: AnonymousCountEvent;
};

export type AnonymousCountsBatch = {
  schemaVersion: typeof ANONYMOUS_COUNTS_SCHEMA_VERSION;
  environment: "development" | "production";
  installId: string;
  release: string;
  platform: AnonymousCountPlatform;
  events: AnonymousCountItem[];
};

export const ANONYMOUS_COUNTS_MAX_EVENTS = 20;
export const ANONYMOUS_COUNTS_MAX_BODY_BYTES = 8 * 1024;

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RELEASE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

const hasOnlyKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

const SETUP_RELEASE = /^[0-9a-f]{12}$/;
const isSetupRevision = (value: unknown) =>
  value === "none" || value === "other" || (typeof value === "string" && SETUP_RELEASE.test(value));
const EXACT_TERMINATION = /^(?:exit-(?:0|[1-9][0-9]{0,9})|signal-[1-9][0-9]{0,2}|windows-[0-9a-f]{8})$/;
export const isStartupTermination = (value: unknown): value is StartupTermination =>
  isOneOf(value, SETUP_STARTUP_TERMINATIONS) || (typeof value === "string" && EXACT_TERMINATION.test(value));
const isSetupFileError = (value: unknown): value is SetupFileError =>
  isRecord(value) &&
  hasOnlyKeys(value, ["at", "code"]) &&
  isOneOf(value.at, SETUP_FILE_STEPS) &&
  typeof value.code === "number" &&
  Number.isInteger(value.code) &&
  value.code >= 1 &&
  value.code <= 65_535;
const isTens = (value: unknown) => value === undefined || (typeof value === "number" && value >= 0 && value <= 100 && value % 10 === 0);
const isSetupStuck = (value: unknown): value is SetupStuck =>
  isRecord(value) &&
  hasOnlyKeys(value, ["reached", "app", "cpuFree", "memoryFree", "disk", "graphics", "closeSeconds"]) &&
  (Object.keys(SETUP_STUCK_WORDS) as (keyof typeof SETUP_STUCK_WORDS)[]).every(
    (key) => value[key] === undefined || isOneOf(value[key], SETUP_STUCK_WORDS[key] as readonly string[]),
  ) &&
  isTens(value.cpuFree) &&
  isTens(value.memoryFree) &&
  typeof value.closeSeconds === "number" &&
  Number.isInteger(value.closeSeconds) &&
  value.closeSeconds >= 0 &&
  value.closeSeconds <= 3_600;
const setupStuckDetail = (stuck: SetupStuck) =>
  [
    stuck.reached,
    stuck.app && `app-${stuck.app}`,
    stuck.cpuFree !== undefined && `cpu-free-${stuck.cpuFree}`,
    stuck.memoryFree !== undefined && `memory-free-${stuck.memoryFree}`,
    stuck.disk && `disk-${stuck.disk}`,
    stuck.graphics && `graphics-${stuck.graphics}`,
    `closed-in-${stuck.closeSeconds}`,
  ]
    .filter(Boolean)
    .join(",");
const isSetupStartup = (value: unknown): value is SetupStartup =>
  isRecord(value) &&
  hasOnlyKeys(value, ["appRelease", "engineVersion", "termination", "phase"]) &&
  isSetupRevision(value.appRelease) &&
  (value.engineVersion === "electron" || isSetupRevision(value.engineVersion)) &&
  isStartupTermination(value.termination) &&
  isOneOf(value.phase, SETUP_STARTUP_PHASES) &&
  (value.phase === "not-started"
    ? value.appRelease === "none" && value.engineVersion === "none" && value.termination === "none"
    : value.appRelease !== "none" && value.engineVersion !== "none" && value.termination !== "none");


const isOneOf = <T extends string>(
  value: unknown,
  options: readonly T[],
): value is T => typeof value === "string" && options.includes(value as T);

export const isAnonymousCountsInstallId = (value: unknown): value is string =>
  typeof value === "string" && UUID_V4.test(value);

export const isFoundViaChoice = (value: unknown): value is FoundViaChoice =>
  value === "skipped" || isOneOf(value, FOUND_VIA_ANSWERS);

export const isSetupStep = (value: unknown): value is SetupStep =>
  isOneOf(value, SETUP_STEPS);

export const isStarterTap = (value: unknown): value is StarterTap => isOneOf(value, STARTER_TAPS);

export const isNextStepAction = (value: unknown): value is NextStepAction => isOneOf(value, NEXT_STEP_ACTIONS);

export const isTurnErrorKind = (value: unknown): value is TurnErrorKind =>
  isOneOf(value, TURN_ERROR_KINDS);

export const isInstallSourcePlan = (value: unknown): value is InstallSourcePlan =>
  isOneOf(value, INSTALL_SOURCE_PLANS);

const PUBLISHED_SOURCE = /^[0-9a-f]{12}$/;

export const isPublishedSource = (value: unknown): value is string =>
  typeof value === "string" && PUBLISHED_SOURCE.test(value);

export const isUpdateStart = (value: unknown): value is UpdateStart =>
  isRecord(value) &&
  hasOnlyKeys(value, ["termination", "phase", "engine"]) &&
  isStartupTermination(value.termination) &&
  isOneOf(value.phase, UPDATE_START_PHASES) &&
  (value.engine === "electron" || isSetupRevision(value.engine)) &&
  (value.phase === "not-started") === (value.termination === "none") &&
  (value.phase === "not-started") === (value.engine === "none");

export const isUpdatePrepareFailure = (value: unknown): value is UpdatePrepareFailure =>
  isRecord(value) &&
  hasOnlyKeys(value, ["how", "step", "error", "failures"]) &&
  isOneOf(value.how, UPDATE_PREPARE_HOWS) &&
  isOneOf(value.step, UPDATE_PREPARE_STEPS) &&
  isOneOf(value.error, UPDATE_PREPARE_ERRORS) &&
  typeof value.failures === "number" &&
  Number.isInteger(value.failures) &&
  value.failures >= 0 &&
  value.failures <= UPDATE_PREPARE_MAX_FAILURES;

export const isUpdateOutcomeEvent = (value: unknown): value is UpdateOutcomeEvent =>
  isRecord(value) &&
  value.type === "update_outcome" &&
  hasOnlyKeys(value, ["type", "from", "to", "outcome", "cause", "minutes", "start", "prepare"]) &&
  (value.start === undefined ||
    (value.outcome === "failed" && value.cause === "would_not_start" && isUpdateStart(value.start))) &&
  (value.prepare === undefined || (value.outcome === "waiting" && isUpdatePrepareFailure(value.prepare))) &&
  isPublishedSource(value.from) &&
  isPublishedSource(value.to) &&
  value.from !== value.to &&
  isOneOf(value.outcome, UPDATE_OUTCOMES) &&
  (value.outcome === "applied"
    ? value.cause === undefined
    : isOneOf(value.cause, value.outcome === "waiting" ? UPDATE_WAIT_CAUSES : UPDATE_FAILURE_CAUSES)) &&
  typeof value.minutes === "number" &&
  Number.isInteger(value.minutes) &&
  value.minutes >= 0 &&
  value.minutes <= UPDATE_OUTCOME_MAX_MINUTES;

const isEvent = (value: unknown): value is AnonymousCountEvent => {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case "first_run":
      return (
        hasOnlyKeys(value, ["type", "existingInstall"]) &&
        typeof value.existingInstall === "boolean"
      );
    case "engine_chosen":
    case "first_reply":
      return (
        hasOnlyKeys(value, ["type", "engine"]) &&
        isOneOf(value.engine, ANONYMOUS_COUNT_ENGINES)
      );
    case "active_day":
      return (
        hasOnlyKeys(value, ["type", "session", "desktop", "appEngine", "appEngineReason"]) &&
        (value.session === undefined || isOneOf(value.session, LINUX_SESSION_TYPES)) &&
        (value.desktop === undefined || isOneOf(value.desktop, LINUX_DESKTOPS)) &&
        (value.appEngine === undefined || isOneOf(value.appEngine, APP_ENGINES)) &&
        (value.appEngineReason === undefined ||
          (value.appEngine !== undefined && isOneOf(value.appEngineReason, APP_ENGINE_REASONS)))
      );
    case "found_via":
      return hasOnlyKeys(value, ["type", "answer"]) && isFoundViaChoice(value.answer);
    case "setup_step":
      return hasOnlyKeys(value, ["type", "step"]) && isSetupStep(value.step);
    case "day1_message":
      return (
        hasOnlyKeys(value, ["type", "n", "engine"]) &&
        typeof value.n === "number" &&
        Number.isInteger(value.n) &&
        value.n >= 1 &&
        value.n <= DAY1_MESSAGE_CAP &&
        isOneOf(value.engine, ANONYMOUS_COUNT_ENGINES)
      );
    case "message_outcome":
      return (
        hasOnlyKeys(value, ["type", "outcome", "engine", "diagnostic", "agyVersion"]) &&
        (value.diagnostic === undefined || (value.outcome !== "pending" && isMessageDiagnostic(value.diagnostic))) &&
        (value.agyVersion === undefined || (value.engine === "gemini" && isAgyVersion(value.agyVersion))) &&
        isMessageOutcome(value.outcome) &&
        isOneOf(value.engine, ANONYMOUS_COUNT_ENGINES)
      );
    case "answered_by":
      return hasOnlyKeys(value, ["type", "engines"]) && isAnswerEngineSet(value.engines);
    case "turn_error":
      return (
        hasOnlyKeys(value, ["type", "kind", "engine"]) &&
        isTurnErrorKind(value.kind) &&
        isOneOf(value.engine, ANONYMOUS_COUNT_ENGINES)
      );
    case "turn_error_cause":
      return (
        hasOnlyKeys(value, ["type", "kind", "cause", "engine"]) &&
        isTurnErrorKind(value.kind) &&
        isTurnErrorCause(value.cause) &&
        isOneOf(value.engine, ANONYMOUS_COUNT_ENGINES)
      );
    case "install_source":
      return hasOnlyKeys(value, ["type", "guide"]) && isInstallGuideId(value.guide);
    case "plan_connected":
      return hasOnlyKeys(value, ["type", "plan"]) && isInstallSourcePlan(value.plan);
    case "signed_in":
      return hasOnlyKeys(value, ["type"]);
    case "signin_started":
      return hasOnlyKeys(value, ["type", "from"]) && isSignInFrom(value.from);
    case "setup_outcome":
      return (
        hasOnlyKeys(value, ["type", "stage", "outcome", "step", "cause", "seconds", "startup", "attempt", "fileError", "stuck"]) &&
        isOneOf(value.stage, SETUP_OUTCOME_STAGES) &&
        isOneOf(value.outcome, SETUP_OUTCOMES) &&
        (value.step === undefined ||
          (value.outcome !== "started" &&
            isOneOf(value.step, value.stage === "start" ? SETUP_START_KINDS : SETUP_OUTCOME_STEPS))) &&
        (value.stage !== "start" ||
          value.outcome === "failed" ||
          value.outcome === "abandoned" ||
          (value.outcome === "done" && value.step === "after_update")) &&
        (value.cause === undefined ||
          (value.outcome === "failed" && isOneOf(value.cause, SETUP_FAILURE_CAUSES))) &&
        (value.startup === undefined ||
          (((value.stage === "install" && value.outcome === "failed") ||
            (value.stage === "start" && (value.outcome === "failed" || value.outcome === "abandoned"))) &&
            isSetupStartup(value.startup))) &&
        (value.fileError === undefined ||
          (value.stage === "install" && value.outcome === "failed" && isSetupFileError(value.fileError))) &&
        (value.stuck === undefined ||
          (value.outcome === "failed" && isRecord(value.startup) && value.startup.termination === "timeout" && isSetupStuck(value.stuck))) &&
        typeof value.seconds === "number" &&
        Number.isInteger(value.seconds) &&
        value.seconds >= 0 &&
        value.seconds <= SETUP_OUTCOME_MAX_SECONDS &&
        (value.attempt === undefined ||
          (value.stage === "install" &&
            value.outcome === "started" &&
            typeof value.attempt === "number" &&
            Number.isInteger(value.attempt) &&
            value.attempt >= 1 &&
            value.attempt <= SETUP_ATTEMPT_MAX))
      );
    case "update_outcome":
      return isUpdateOutcomeEvent(value);
    case "plan_started":
      return (
        hasOnlyKeys(value, ["type", "plan", "seen"]) &&
        isOneOf(value.plan, PLAN_STARTED_PLANS) &&
        isOneOf(value.seen, PLAN_STARTED_SEEN)
      );
    case "starter_tap":
      return hasOnlyKeys(value, ["type", "starter"]) && isStarterTap(value.starter);
    case "next_step":
      return (
        hasOnlyKeys(value, ["type", "action", "n"]) &&
        isNextStepAction(value.action) &&
        typeof value.n === "number" &&
        Number.isInteger(value.n) &&
        value.n >= 1 &&
        value.n <= NEXT_STEP_CAP
      );
    case "hardware":
      return (
        hasOnlyKeys(value, ["type", "gpu", "gpuKind", "vram", "ram", "arch", "os", "gen"]) &&
        isOneOf(value.gpu, HARDWARE_GPU_VENDORS) &&
        isOneOf(value.gpuKind, HARDWARE_GPU_KINDS) &&
        isOneOf(value.vram, HARDWARE_VRAM_GB) &&
        isOneOf(value.ram, HARDWARE_RAM_GB) &&
        isOneOf(value.arch, HARDWARE_ARCHES) &&
        isHardwareOs(value.os) &&
        (value.gen === undefined || isHardwareGeneration(value.gen))
      );
    default:
      return false;
  }
};

const isItem = (value: unknown): value is AnonymousCountItem =>
  isRecord(value) &&
  hasOnlyKeys(value, ["eventId", "occurredAtMs", "event"]) &&
  isAnonymousCountsInstallId(value.eventId) &&
  typeof value.occurredAtMs === "number" &&
  Number.isSafeInteger(value.occurredAtMs) &&
  value.occurredAtMs > 0 &&
  isEvent(value.event);

const isEnvelope = (value: unknown): value is Omit<AnonymousCountsBatch, "events"> & { events: unknown[] } =>
  isRecord(value) &&
  hasOnlyKeys(value, [
    "schemaVersion",
    "environment",
    "installId",
    "release",
    "platform",
    "events",
  ]) &&
  value.schemaVersion === ANONYMOUS_COUNTS_SCHEMA_VERSION &&
  (value.environment === "development" || value.environment === "production") &&
  isAnonymousCountsInstallId(value.installId) &&
  typeof value.release === "string" &&
  RELEASE.test(value.release) &&
  isOneOf(value.platform, ANONYMOUS_COUNT_PLATFORMS) &&
  Array.isArray(value.events) &&
  value.events.length > 0 &&
  value.events.length <= ANONYMOUS_COUNTS_MAX_EVENTS;

export const isAnonymousCountsBatch = (
  value: unknown,
): value is AnonymousCountsBatch => isEnvelope(value) && value.events.every(isItem);

export const parseAnonymousCountsBatch = (
  value: unknown,
): { batch: AnonymousCountsBatch; rejected: string[] } | null => {
  if (!isEnvelope(value)) return null;
  const events: AnonymousCountItem[] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();
  for (const item of value.events) {
    if (isItem(item) && !seen.has(item.eventId)) {
      seen.add(item.eventId);
      events.push(item);
    } else if (isRecord(item) && isAnonymousCountsInstallId(item.eventId)) {
      if (!seen.has(item.eventId)) rejected.push(item.eventId);
    }
  }
  return { batch: { ...value, events }, rejected };
};

export type AnonymousCountsAck = {
  accepted: number;
  stored: string[];
  rejected: string[];
  deferred: string[];
};

export const isAnonymousCountsAck = (value: unknown): value is AnonymousCountsAck =>
  isRecord(value) &&
  typeof value.accepted === "number" &&
  [value.stored, value.rejected, value.deferred].every(
    (list) => Array.isArray(list) && list.every((id) => typeof id === "string"),
  );

export const anonymousCountOnceKey = (event: AnonymousCountEvent): string | null => {
  switch (event.type) {
    case "first_run":
    case "engine_chosen":
    case "first_reply":
    case "found_via":
    case "install_source":
    case "signed_in":
    case "plan_started":
      return event.type;
    case "setup_step":
      return `setup_step:${event.step}`;
    case "plan_connected":
      return `plan_connected:${event.plan}`;
    case "signin_started":
      return `signin_started:${event.from}`;
    case "starter_tap":
      return `starter_tap:${event.starter}`;
    case "next_step":
      return `next_step:${event.action}:${event.n}`;
    case "day1_message":
      return `day1_message:${event.n}`;
    case "update_outcome":
      return `update_outcome:${event.to}:${event.outcome}`;
    case "hardware":
      return `hardware:${anonymousCountDetail(event)}`;
    default:
      return null;
  }
};

export const anonymousCountDetail = (event: AnonymousCountEvent): string => {
  switch (event.type) {
    case "engine_chosen":
    case "first_reply":
      return event.engine;
    case "found_via":
      return event.answer;
    case "first_run":
      return event.existingInstall ? "existing" : "new";
    case "active_day":
      return event.session ? `${event.session}:${event.desktop ?? "other"}` : "";
    case "setup_step":
      return event.step;
    case "message_outcome":
      return event.diagnostic ? `${event.outcome}:${event.diagnostic}` : event.outcome;
    case "answered_by":
      return formatAnswerEngines(event.engines);
    case "day1_message":
      return String(event.n);
    case "turn_error":
      return event.kind;
    case "turn_error_cause":
      return `${event.kind}/${event.cause}`;
    case "install_source":
      return event.guide;
    case "plan_connected":
      return event.plan;
    case "signed_in":
      return "";
    case "signin_started":
      return event.from;
    case "setup_outcome":
      return [event.stage, event.outcome, event.step, event.cause, event.fileError?.at, event.fileError?.code, event.stuck && setupStuckDetail(event.stuck)].filter(Boolean).join(":");
    case "plan_started":
      return `${event.plan}:${event.seen}`;
    case "starter_tap":
      return event.starter;
    case "next_step":
      return `${event.action}:${event.n}`;
    case "hardware":
      return [event.gpu, event.gpuKind, event.vram, event.ram, event.arch, event.os, event.gen].filter(Boolean).join(":");
    case "update_outcome":
      return event.outcome === "applied"
        ? `applied:${event.from}>${event.to}`
        : event.outcome === "failed" && event.start
          ? `failed:${event.cause}:${event.start.termination}:${event.start.phase}:${event.start.engine}:${event.from}>${event.to}`
          : event.outcome === "waiting" && event.prepare
            ? `waiting:${event.cause}:${event.prepare.how}/${event.prepare.step}/${event.prepare.error}/${event.prepare.failures}:${event.from}>${event.to}`
            : `${event.outcome}:${event.cause}:${event.from}>${event.to}`;
  }
};

/** Counts whose one row is replaced as they go on: a send's outcome, a day's set of AIs. */
export const anonymousCountIsRevised = (event: AnonymousCountEvent): boolean =>
  event.type === "message_outcome" || event.type === "answered_by";

export const anonymousCountValue = (event: AnonymousCountEvent): number | null => {
  // Public CLI semver in the existing numeric column: major (2), minor (3), patch (4).
  if (event.type === "message_outcome" && event.agyVersion) {
    const [major, minor, patch] = event.agyVersion.split(".").map(Number);
    return major! * 10_000_000 + minor! * 10_000 + patch!;
  }
  return event.type === "setup_outcome" ? event.seconds : event.type === "update_outcome" ? event.minutes : null;
};

export const anonymousCountAttempt = (event: AnonymousCountEvent): number | null =>
  event.type === "setup_outcome" && event.attempt !== undefined ? event.attempt : null;

export const anonymousCountEngineDetail = (event: AnonymousCountEvent): string => {
  if (event.type === "message_outcome" || event.type === "day1_message" || event.type === "turn_error" || event.type === "turn_error_cause")
    return event.engine;
  if (event.type === "active_day" && event.appEngine)
    return event.appEngineReason ? `${event.appEngine}:${event.appEngineReason}` : event.appEngine;
  return "";
};
