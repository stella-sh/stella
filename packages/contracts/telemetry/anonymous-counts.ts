import { isPaidBillingPlan, normalizeBillingPlan, type PaidBillingPlan } from "../billing-plans.js";
import {
  INSTALL_SOURCE_PLANS,
  isInstallGuideId,
  type InstallSourcePlan,
} from "../install-source.js";

export const ANONYMOUS_COUNTS_ENABLED: boolean = true;

export const ANONYMOUS_COUNTS_SCHEMA_VERSION = 1 as const;

/**
 * In Stella's telemetry folder: there while this install may send counts (the user's switch is on and it is
 * signed in to a Stella account or using Stella's model), written and removed by the app. Launchers run before
 * the app and count or send setup outcomes only while it is there: a new install, or one signed out on its
 * own AI, sends nothing.
 */
export const ANONYMOUS_COUNTS_ALLOWED_FILE = "counts-allowed";

export const ANONYMOUS_COUNTS_ENDPOINTS = {
  development: "https://stella-v2-telemetry-dev.fromyou.workers.dev/v1/counts",
  production: "https://stella-v2-telemetry.fromyou.workers.dev/v1/counts",
} as const;

/**
 * The model engine a count was sent from: Stella's own AI, a Claude, ChatGPT
 * or Gemini plan (Gemini runs through Google Antigravity), the user's own API
 * key for any other provider, a local model, or none chosen yet.
 */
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
export type SetupStep = (typeof SETUP_STEPS)[number];

/**
 * How a launcher's setup of a new install ended, sent by the launcher itself:
 * `install` is everything before Stella's first window (downloading the app
 * bundle, Bun and the engine, or cloning), `hydrate` the background setup
 * after it (git, the checkout's signature, the packages).
 */
export const SETUP_OUTCOME_STAGES = ["install", "hydrate"] as const;
export type SetupOutcomeStage = (typeof SETUP_OUTCOME_STAGES)[number];

/**
 * `abandoned`: the launcher stopped mid-stage (quit, killed, the computer shut
 * down), counted by the next launch. `started`: an `install` stage began (a
 * first install, or trying one again after it failed), sent as it starts, so
 * an install that never reports how it ended still shows as started. Launchers
 * send `started` in a batch of its own, so an older worker that refuses it
 * never takes an outcome down with it.
 */
export const SETUP_OUTCOMES = ["done", "failed", "abandoned", "started"] as const;
export type SetupOutcome = (typeof SETUP_OUTCOMES)[number];

/** The step a setup stage was on when it failed or was abandoned. */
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

/** Why a setup stage failed, from its error: a class, never its text. */
export const SETUP_FAILURE_CAUSES = [
  "network",
  "checksum",
  "disk",
  "access",
  "timeout",
  "tool",
  "crash",
  "other",
] as const;
export type SetupFailureCause = (typeof SETUP_FAILURE_CAUSES)[number];

/** An install's `started` counts its try up to here ("99 or more"). */
export const SETUP_ATTEMPT_MAX = 99;

/** A stage's seconds are capped at a week. */
export const SETUP_OUTCOME_MAX_SECONDS = 7 * 24 * 60 * 60;

export const SETUP_STARTUP_PHASES = ["not-started", "launching", "spawned", "host-connected", "window-painted"] as const;
export const SETUP_STARTUP_TERMINATIONS = [
  "none", "spawn-failed", "timeout", "reported-failure",
  "exit-0", "exit-1", "exit-126", "exit-127", "exit-other",
  "signal-abort", "signal-segv", "signal-bus", "signal-ill", "signal-kill", "signal-term", "signal-trap", "signal-other",
  "windows-access-violation", "windows-illegal-instruction", "windows-dll-not-found", "windows-dll-init",
  "windows-stack-overflow", "windows-fast-fail", "windows-control-c", "windows-other-exception", "other",
] as const;

/** First install only. No free-form errors, native codes, local Git IDs, or machine data. */
export interface SetupStartup {
  appRelease: string; // A 12-hex published source revision, none, or other.
  engineVersion: string; // A 12-hex Rune pin, electron, none, or other.
  termination: (typeof SETUP_STARTUP_TERMINATIONS)[number];
  phase: (typeof SETUP_STARTUP_PHASES)[number];
}


export const DAY1_MESSAGE_CAP = 30;
export const TURN_ERRORS_PER_DAY = 10;

export const TURN_ERROR_KINDS = [
  "account-auth",
  "billing",
  "capability-required",
  "chatgpt-auth",
  /** ChatGPT refused plan use for this account or workspace (not eligible, admission or scope refused). */
  "chatgpt-plan-unavailable",
  "chatgpt-usage-limit",
  "claude-code-login",
  "claude-code-not-installed",
  "claude-code-unusable",
  "claude-code-usage-limit",
  "content-blocked",
  "context-limit",
  "free-allowance-exhausted",
  /** The Gemini plan (Antigravity) is signed out on this computer. */
  "gemini-login",
  /** The Google account's own Gemini quota or AI credits ran out. */
  "gemini-usage-limit",
  "local-model-missing",
  "local-model-unreachable",
  "malformed-request",
  "model-restriction",
  /** Stella's gateway found no provider that would serve the Stella model right now. */
  "model-unavailable",
  "network",
  "provider-access",
  /** Another provider's own plan, quota or credits ran out (an own key, a Claude or ChatGPT plan whose mark was lost). */
  "provider-usage-limit",
  "rate-limit",
  "service-unavailable",
  "sign-in-required",
  "timeout",
  "unknown",
  /** A Claude plan's usage limit paused the turn until it resets (Claude Code only). */
  "usage-limit-paused",
  "login-required",
  "no-engine",
] as const;
export type TurnErrorKind = (typeof TURN_ERROR_KINDS)[number];

/**
 * What a turn error's message says about where it came from, without any of
 * its text: up to three lowercase tokens joined by ":", e.g.
 * "mint:429:rate_limited" or "relay:402:budget_exhausted" or "none:none:none".
 */
const TURN_ERROR_CAUSE = /^[a-z0-9_]{1,24}(?::[a-z0-9_]{1,40}){0,2}$/;

export const isTurnErrorCause = (value: unknown): value is string =>
  typeof value === "string" && TURN_ERROR_CAUSE.test(value);

export const ANONYMOUS_COUNT_PLATFORMS = ["darwin", "win32", "linux"] as const;
export type AnonymousCountPlatform = (typeof ANONYMOUS_COUNT_PLATFORMS)[number];

/** A Linux install's display session (`XDG_SESSION_TYPE`), on its `active_day`. */
export const LINUX_SESSION_TYPES = ["wayland", "x11", "tty", "unknown"] as const;
export type LinuxSessionType = (typeof LINUX_SESSION_TYPES)[number];

/** A Linux install's desktop or compositor (`XDG_CURRENT_DESKTOP`), from this list only. */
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

/** The desktop app engine that ran on an `active_day`: Rune or Electron. */
export const APP_ENGINES = ["rune", "electron"] as const;
export type AppEngine = (typeof APP_ENGINES)[number];

/**
 * Why that engine ran, when it isn't simply the default: `fallback` (the
 * launcher healed a start that failed: it went back to the last working
 * version, or runs a version stella-engine couldn't start on Electron), and
 * for Electron `old_launcher` (a launcher from before
 * Rune), `x11` (Linux without Wayland, which Rune needs), `chosen` (picked by
 * hand), `no_launcher` (started without one) or `other` (the engine or its
 * libraries are missing).
 */
export const APP_ENGINE_REASONS = [
  "fallback",
  "old_launcher",
  "x11",
  "chosen",
  "no_launcher",
  "other",
] as const;
export type AppEngineReason = (typeof APP_ENGINE_REASONS)[number];

/**
 * How an install's try at a newer published version of Stella stands:
 * `applied` (the published source it runs moved forward onto it, however it
 * got there: an automatic update, Update pressed, the launcher), `waiting`
 * (still not in a day after the install first saw a newer version), `failed`
 * (a try ended without taking it).
 */
export const UPDATE_OUTCOMES = ["applied", "waiting", "failed"] as const;
export type UpdateOutcome = (typeof UPDATE_OUTCOMES)[number];

/**
 * Why a newer version is still waiting: automatic updates are off (it waits
 * for Update), it is ready and waits for a quiet moment or a restart, it needs
 * a merge with this computer's own changes, it is still being prepared, its
 * tries keep failing for a while and are retried, or anything else.
 */
export const UPDATE_WAIT_CAUSES = ["auto_off", "quiet_moment", "merge", "preparing", "retrying", "other"] as const;
export type UpdateWaitCause = (typeof UPDATE_WAIT_CAUSES)[number];

/**
 * Why a try ended without taking the version: refused for good (nothing to
 * bring in, not available here, gone), it would not start (its packages or
 * Stella itself failed to start, or the launcher went back from it), it was
 * taken back after it went in, or it kept failing until Stella gave up taking
 * it by itself.
 */
export const UPDATE_FAILURE_CAUSES = ["refused", "would_not_start", "taken_back", "gave_up", "other"] as const;
export type UpdateFailureCause = (typeof UPDATE_FAILURE_CAUSES)[number];

/** An update outcome's minutes are capped at 30 days (the counts worker takes nothing older). */
export const UPDATE_OUTCOME_MAX_MINUTES = 30 * 24 * 60;

/** The last startup step an update's start reached: setup's steps, or `ready` (it said ready, then stopped). */
export const UPDATE_START_PHASES = [...SETUP_STARTUP_PHASES, "ready"] as const;

/**
 * How the start of a version the launcher went back from ended, as the launcher recorded it: setup's
 * termination values (timed out, reported a failure, an exit code bucket, a signal), the last step it reached,
 * and the engine it ran on (a 12-hex Rune pin, electron, none, or other). Only on `would_not_start`.
 */
export interface UpdateStart {
  termination: (typeof SETUP_STARTUP_TERMINATIONS)[number];
  phase: (typeof UPDATE_START_PHASES)[number];
  engine: string;
}

export type UpdateOutcomeEvent =
  | { type: "update_outcome"; from: string; to: string; outcome: "applied"; minutes: number }
  | { type: "update_outcome"; from: string; to: string; outcome: "waiting"; cause: UpdateWaitCause; minutes: number }
  | {
      type: "update_outcome";
      from: string;
      to: string;
      outcome: "failed";
      cause: UpdateFailureCause;
      minutes: number;
      start?: UpdateStart;
    };

/**
 * What the signed-in account started paying for: a Stella plan, or `credit`
 * (credit bought while on Free).
 */
export const PLAN_STARTED_PLANS = ["plus", "pro", "max", "credit"] as const;
export type PlanStartedPlan = (typeof PLAN_STARTED_PLANS)[number];

/**
 * `started`: this install saw the account it is signed in to go from not
 * paying to paying. `at_sign_in`: the account was already paying the first
 * time this install saw it (its sign-in here, or for an install from before
 * this count, its first look after updating), so an existing customer's new
 * computer isn't read as a conversion.
 */
export const PLAN_STARTED_SEEN = ["started", "at_sign_in"] as const;
export type PlanStartedSeen = (typeof PLAN_STARTED_SEEN)[number];

/**
 * Where a desktop sign-in to a Stella account was started: the onboarding
 * chat's sign-in card, the top bar's Sign in, the full-window sign-in screen,
 * the notice when the signed-out trial ran out, an error toast asking to sign
 * in, a feature that needs an account, Plans & billing, the engine picker's
 * Stella row, the Connect dialog, or somewhere else.
 */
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

/**
 * Subscription states that pay, as the backend's billing `isPaying` reads them
 * (workers/cloud-builder/src/owner-store/domains/billing.ts).
 */
const PAYING_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set(["active", "trialing", "past_due", "complimentary"]);

/**
 * What an account's billing status says it pays for, as the backend's
 * `isPaying` decides it (a paid plan with a paying subscription, or a credit
 * balance from a purchase), or null when it doesn't pay.
 */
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
  | { type: "day1_message"; n: number; engine: AnonymousCountEngine }
  | { type: "turn_error"; kind: TurnErrorKind; engine: AnonymousCountEngine }
  /** Sent with each counted `turn_error`: its kind and coarse cause. */
  | { type: "turn_error_cause"; kind: TurnErrorKind; cause: string; engine: AnonymousCountEngine }
  /** The stella.sh guide the download came from (`niche/slug`), once per install. */
  | { type: "install_source"; guide: string }
  /** A Claude, ChatGPT or Gemini plan connected inside Stella, once per plan. */
  | { type: "plan_connected"; plan: InstallSourcePlan }
  /**
   * A new install's first sign-in to a Stella account (not a signed-out
   * trial), once: no account, email or user ID goes with it.
   */
  | { type: "signed_in" }
  /**
   * A new install opened the browser to sign in to a Stella account before
   * its first sign-in, once per place it started from: with `signed_in`, it
   * tells fewer people trying from tries that didn't finish.
   */
  | { type: "signin_started"; from: SignInFrom }
  /** How a launcher's setup stage ended and how long it ran (launchers send it, not the app). */
  | {
      type: "setup_outcome";
      stage: SetupOutcomeStage;
      outcome: SetupOutcome;
      step?: SetupOutcomeStep;
      cause?: SetupFailureCause;
      startup?: SetupStartup;
      seconds: number;
      /**
       * Which try at installing this computer this is (1 the first, 99 = "99
       * or more"): only on an install's `started`, from launchers that know it.
       */
      attempt?: number;
    }
  /**
   * An install's try at a newer published version, once per version and
   * outcome: `from` the published source it ran and `to` the version (both
   * published commits, 12 hex), with how many minutes since it first saw a
   * newer version than it runs.
   */
  | UpdateOutcomeEvent
  /** The account this install is signed in to pays (a plan, or credit bought on Free), once per install. */
  | { type: "plan_started"; plan: PlanStartedPlan; seen: PlanStartedSeen };

/** Events an older telemetry worker refuses; a refused batch is resent without them. */
export const ANONYMOUS_COUNT_LATER_EVENTS: ReadonlySet<AnonymousCountEvent["type"]> = new Set([
  "install_source",
  "plan_connected",
  "turn_error_cause",
  "setup_outcome",
  "signed_in",
  "update_outcome",
  "plan_started",
  "signin_started",
]);

/**
 * Values an older telemetry worker refuses, each with the value it took for
 * them before: a refused batch is resent with these swapped in.
 */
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
  | { type: "message_sent" }
  | { type: "turn_error"; kind: TurnErrorKind; cause?: string }
  | { type: "plan_connected"; plan: InstallSourcePlan }
  | { type: "signin_started"; from: SignInFrom }
  /**
   * The signed-in account's billing as the app last read it: `account` is a
   * one-way hash of its ID made on this computer, kept here only to tell
   * accounts apart (never sent), `plan` what it pays for (null: nothing).
   */
  | { type: "billing_seen"; account: string; plan: PlanStartedPlan | null };

/** A `billing_seen` account: a SHA-256 in hex. */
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
const isSetupStartup = (value: unknown): value is SetupStartup =>
  isRecord(value) &&
  hasOnlyKeys(value, ["appRelease", "engineVersion", "termination", "phase"]) &&
  isSetupRevision(value.appRelease) &&
  (value.engineVersion === "electron" || isSetupRevision(value.engineVersion)) &&
  isOneOf(value.termination, SETUP_STARTUP_TERMINATIONS) &&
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

export const isTurnErrorKind = (value: unknown): value is TurnErrorKind =>
  isOneOf(value, TURN_ERROR_KINDS);

export const isInstallSourcePlan = (value: unknown): value is InstallSourcePlan =>
  isOneOf(value, INSTALL_SOURCE_PLANS);

const PUBLISHED_SOURCE = /^[0-9a-f]{12}$/;

/** A published Stella source as counts carry it: its commit's first 12 hex digits. */
export const isPublishedSource = (value: unknown): value is string =>
  typeof value === "string" && PUBLISHED_SOURCE.test(value);

export const isUpdateStart = (value: unknown): value is UpdateStart =>
  isRecord(value) &&
  hasOnlyKeys(value, ["termination", "phase", "engine"]) &&
  isOneOf(value.termination, SETUP_STARTUP_TERMINATIONS) &&
  isOneOf(value.phase, UPDATE_START_PHASES) &&
  (value.engine === "electron" || isSetupRevision(value.engine)) &&
  (value.phase === "not-started") === (value.termination === "none") &&
  (value.phase === "not-started") === (value.engine === "none");

export const isUpdateOutcomeEvent = (value: unknown): value is UpdateOutcomeEvent =>
  isRecord(value) &&
  value.type === "update_outcome" &&
  hasOnlyKeys(value, ["type", "from", "to", "outcome", "cause", "minutes", "start"]) &&
  (value.start === undefined ||
    (value.outcome === "failed" && value.cause === "would_not_start" && isUpdateStart(value.start))) &&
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
        hasOnlyKeys(value, ["type", "stage", "outcome", "step", "cause", "seconds", "startup", "attempt"]) &&
        isOneOf(value.stage, SETUP_OUTCOME_STAGES) &&
        isOneOf(value.outcome, SETUP_OUTCOMES) &&
        (value.step === undefined || (value.outcome !== "started" && isOneOf(value.step, SETUP_OUTCOME_STEPS))) &&
        (value.cause === undefined ||
          (value.outcome === "failed" && isOneOf(value.cause, SETUP_FAILURE_CAUSES))) &&
        (value.startup === undefined ||
          (value.stage === "install" && value.outcome === "failed" && isSetupStartup(value.startup))) &&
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

/**
 * A batch read event by event: its envelope must be right, but one event the
 * worker doesn't take never takes the others down with it. `rejected` lists
 * the IDs of the events it can't take (null when the batch itself is wrong).
 */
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

/**
 * What the counts worker answers a batch it took (HTTP 202). Every event ID
 * the app sent is in one list: `stored` are kept for good (written to the
 * counts ledger now, or already there from an earlier send: the app stops
 * sending them), `rejected` the worker will never take (too old, or not a
 * count it knows: the app drops them), `deferred` not yet (dated too far in
 * the future by this computer's clock: the app sends them again later).
 * Workers from before the ledger answer only `{ accepted }`.
 */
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

/**
 * The count an install sends at most once, as a key ("first_run",
 * "setup_step:chat", "day1_message:3"), or null for one it may send again
 * (`active_day`, `turn_error`, a launcher's setup outcome). The counts ledger
 * keeps one row per install and key, whatever event ID it came under.
 */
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
    case "day1_message":
      return `day1_message:${event.n}`;
    case "update_outcome":
      return `update_outcome:${event.to}:${event.outcome}`;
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
      return [event.stage, event.outcome, event.step, event.cause].filter(Boolean).join(":");
    case "plan_started":
      return `${event.plan}:${event.seen}`;
    case "update_outcome":
      // "applied:94e565cd5882>1a2b3c4d5e6f", "waiting:quiet_moment:94e565cd5882>1a2b3c4d5e6f",
      // "failed:would_not_start:timeout:window-painted:142baf2af22d:94e565cd5882>1a2b3c4d5e6f" (how its start ended)
      return event.outcome === "applied"
        ? `applied:${event.from}>${event.to}`
        : event.outcome === "failed" && event.start
          ? `failed:${event.cause}:${event.start.termination}:${event.start.phase}:${event.start.engine}:${event.from}>${event.to}`
          : `${event.outcome}:${event.cause}:${event.from}>${event.to}`;
  }
};

/** The event's number beside its time: a setup stage's seconds, an update outcome's minutes. */
export const anonymousCountValue = (event: AnonymousCountEvent): number | null =>
  event.type === "setup_outcome" ? event.seconds : event.type === "update_outcome" ? event.minutes : null;

/** Which try at installing an install's `started` is, when its launcher says. */
export const anonymousCountAttempt = (event: AnonymousCountEvent): number | null =>
  event.type === "setup_outcome" && event.attempt !== undefined ? event.attempt : null;

/**
 * The event's engine column: the model engine for `day1_message` and
 * `turn_error`; for `active_day`, the app engine that ran ("rune",
 * "electron", or with its reason, "electron:x11").
 */
export const anonymousCountEngineDetail = (event: AnonymousCountEvent): string => {
  if (event.type === "day1_message" || event.type === "turn_error" || event.type === "turn_error_cause")
    return event.engine;
  if (event.type === "active_day" && event.appEngine)
    return event.appEngineReason ? `${event.appEngine}:${event.appEngineReason}` : event.appEngine;
  return "";
};
