import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, open, readFile, readdir, rename, stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ANONYMOUS_COUNTS_ENABLED,
  ANONYMOUS_COUNTS_ENDPOINTS,
  ANONYMOUS_COUNTS_MAX_EVENTS,
  ANONYMOUS_COUNTS_SCHEMA_VERSION,
  ANONYMOUS_COUNT_LATER_ENGINES,
  ANONYMOUS_COUNT_LATER_EVENTS,
  ANONYMOUS_COUNT_LATER_TURN_ERROR_KINDS,
  ANONYMOUS_COUNT_PLATFORMS,
  DAY1_MESSAGE_CAP,
  LINUX_DESKTOPS,
  LINUX_SESSION_TYPES,
  TURN_ERRORS_PER_DAY,
  isAnonymousCountsInstallId,
  isInstallSourcePlan,
  isSetupStep,
  isTurnErrorCause,
  isTurnErrorKind,
  isUpdateOutcomeEvent,
  isBillingAccountHash,
  isPlanStartedPlan,
  isSignInFrom,
  anonymousCountOnceKey,
  isAnonymousCountsAck,
  type AnonymousCountEngine,
  type AppEngine,
  type AppEngineReason,
  type AnonymousCountEvent,
  type AnonymousCountItem,
  type AnonymousCountPlatform,
  type AnonymousCountRequest,
  type AnonymousCountsBatch,
  type TurnErrorKind,
  type UpdateOutcomeEvent,
  type PlanStartedPlan,
  type SignInFrom,
  type LinuxDesktop,
  type LinuxSessionType,
} from "@stella/contracts/telemetry/anonymous-counts";
import { isInstallGuideId, type InstallSourcePlan } from "@stella/contracts/install-source";
import {
  getAnonymousCountsEnabled,
  getOnboardingCompleted,
  loadLocalPreferences,
  setAnonymousCountsEnabled,
  answerTelemetryOptIn,
  getTelemetryOptInHeld,
  getTelemetryWanted,
} from "@stella/node-shared/preferences/local-preferences";
import { telemetryOptInRequiredHere } from "@stella/node-shared/preferences/telemetry-opt-in-region";
import { gitRaw } from "@stella/node-shared/app-source/git.js";
import { releaseLabel } from "./release-info.js";
import { ensureInstallIdentity } from "./install-identity.js";
import type { TelemetryEligibility } from "./telemetry-eligibility.js";

type CountsState = {
  installId: string;
  recorded: Record<string, true>;
  lastActiveDay: string | null;
  firstRunAtMs?: number;
  day1Messages?: number;
  turnErrorDay?: string;
  turnErrorsThatDay?: number;
  /**
   * The accounts this install saw not paying (hashes of their IDs made here, never sent), for `plan_started`:
   * paying later on that same account is a start, paying on an account first seen paying is not.
   */
  billingUnpaidAccounts?: string[];
  queue: AnonymousCountItem[];
  /** The newest intents already merged into this state (their IDs), so a spool file merged twice counts once. */
  applied?: string[];
  /**
   * The counts generation this state's queue belongs to (see CONSENT_FILE).
   * Until it matches the current one the queue holds counts from before a
   * turn-off: nothing in it is sent, and the next merge empties it.
   */
  gen?: string;
};

/**
 * A count as it was asked for, before the counts state decides whether it
 * counts (sent once, the day's cap, the first day): written to the spool by
 * itself first, so a quit, or a counts file held by another program, can't
 * lose it. Its IDs become the counts' event IDs.
 */
type Intent = {
  id: string;
  /** The second count's ID, for a failure's cause. */
  causeId?: string;
  atMs: number;
  rule: IntentRule;
  /** The counts generation it was written down in; one from an earlier generation is never counted. */
  gen?: string;
};
type IntentRule =
  /** Once per install (first_run, engine_chosen, first_reply, setup_step, install_source). */
  | {
      kind: "once";
      event: AnonymousCountEvent;
      /** first_run counted after its first start (once it could be): when Stella first started, for day one. */
      startedAtMs?: number;
    }
  /** Once per install, and only for an install whose first run was counted (plan_connected, signed_in). */
  | { kind: "new-install-once"; event: AnonymousCountEvent }
  | { kind: "day1"; engine: AnonymousCountEngine }
  | { kind: "turn-error"; errorKind: TurnErrorKind; cause?: string; engine: AnonymousCountEngine }
  | { kind: "active-day"; event: AnonymousCountEvent }
  /**
   * Counted each time it is asked for: its asker keeps which it sent (an update
   * outcome, by update-outcomes.ts), and the counts ledger keeps it once by its
   * once key, so a resend never counts twice.
   */
  | { kind: "each"; event: AnonymousCountEvent }
  /** The signed-in account's billing as last read (see `billing_seen`): counts `plan_started` once per install. */
  | { kind: "billing"; account: string; plan: PlanStartedPlan | null };

const DAY_MS = 24 * 60 * 60_000;
/** How many accounts seen not paying the counts state remembers, for `plan_started`. */
const MAX_UNPAID_ACCOUNTS = 10;

/** A Linux install's session type and desktop for its `active_day`: names from fixed lists only. */
const linuxSession = (): { session: LinuxSessionType; desktop: LinuxDesktop } | null => {
  if (process.platform !== "linux") return null;
  const env = process.env;
  const declared = env.XDG_SESSION_TYPE?.trim().toLowerCase() ?? "";
  const session: LinuxSessionType = (LINUX_SESSION_TYPES as readonly string[]).includes(declared)
    ? (declared as LinuxSessionType)
    : env.WAYLAND_DISPLAY
      ? "wayland"
      : env.DISPLAY
        ? "x11"
        : "unknown";
  const names = [env.XDG_CURRENT_DESKTOP, env.XDG_SESSION_DESKTOP, env.DESKTOP_SESSION]
    .flatMap((value) => (value ?? "").split(":"))
    .map((name) => name.trim().toLowerCase().replace(/^x-/, ""));
  const alias: Record<string, LinuxDesktop> = { plasma: "kde", plasmawayland: "kde", "ubuntu": "gnome", "gnome-classic": "gnome", "pop": "cosmic" };
  const desktop =
    names.map((name) => (LINUX_DESKTOPS as readonly string[]).includes(name) ? (name as LinuxDesktop) : undefined).find(Boolean) ??
    names.map((name) => alias[name]).find(Boolean) ??
    "other";
  return { session, desktop };
};

const RETURNED_FROM_REF = "refs/stella/returned-from";

/**
 * Whether the launcher healed a start that failed and Stella still runs the
 * result: it went back from a version that couldn't start and Stella is still
 * behind it (<root>/engine-fallback lists the trees it left, "<tree>
 * <engine|electron>"; refs/stella/returned-from is the version it left, and an
 * update past that version ends the fallback), or it runs a version
 * stella-engine couldn't start on Electron (<root>/electron-fallback names its
 * tree, until HEAD moves on).
 */
const onEngineFallback = async (appDir: string | null | undefined): Promise<boolean> => {
  const root = process.env.STELLA_LAUNCHER_DATA_DIR?.trim();
  if (!root || !appDir) return false;
  const git = (args: string[]) =>
    gitRaw(appDir, args, { background: true, timeoutMs: 10_000 }).catch(() => null);
  const onElectron = (await readFile(path.join(root, "electron-fallback"), "utf8").catch(() => "")).trim();
  if (onElectron && process.versions.electron) {
    const head = await git(["rev-parse", "HEAD^{tree}"]);
    if (head?.code === 0 && head.stdout.trim() === onElectron) return true;
  }
  const list = await readFile(path.join(root, "engine-fallback"), "utf8").catch(() => "");
  if (!list.trim()) return false;
  const left = await git(["rev-parse", "--verify", "--quiet", `${RETURNED_FROM_REF}^{tree}`]);
  const tree = left?.code === 0 ? left.stdout.trim() : "";
  if (!tree || !list.split("\n").some((line) => line.split(" ")[0] === tree)) return false;
  const passed = await git(["merge-base", "--is-ancestor", RETURNED_FROM_REF, "HEAD"]);
  return passed?.code === 1;
};

/** The app engine running this process (always Rune now), and whether it is a fallback. */
const appEngine = async (
  appDir: string | null | undefined,
): Promise<{ appEngine: AppEngine; appEngineReason?: AppEngineReason }> =>
  (await onEngineFallback(appDir)) ? { appEngine: "rune", appEngineReason: "fallback" } : { appEngine: "rune" };

/**
 * The batch with the `active_day` fields an older telemetry worker refuses
 * left out: first the app engine, then the Linux session too.
 */
const withoutNewerFields = (
  batch: AnonymousCountsBatch,
  keep: "session" | "none",
): AnonymousCountsBatch | null => {
  const strip = (event: AnonymousCountEvent): AnonymousCountEvent => {
    if (event.type !== "active_day") return event;
    return keep === "session" && event.session
      ? { type: "active_day", session: event.session, ...(event.desktop ? { desktop: event.desktop } : {}) }
      : { type: "active_day" };
  };
  let changed = false;
  const events = batch.events.map((item) => {
    const event = strip(item.event);
    if (Object.keys(event).length === Object.keys(item.event).length) return item;
    changed = true;
    return { ...item, event };
  });
  return changed ? { ...batch, events } : null;
};

/**
 * The batch with the engine and failure values an older telemetry worker
 * refuses swapped for the ones it took before ("gemini" was "api_key").
 */
const withOlderValues = (batch: AnonymousCountsBatch): AnonymousCountsBatch | null => {
  let changed = false;
  const events = batch.events.map((item) => {
    const event = item.event;
    const engine = "engine" in event ? ANONYMOUS_COUNT_LATER_ENGINES[event.engine] : undefined;
    const kind = "kind" in event ? ANONYMOUS_COUNT_LATER_TURN_ERROR_KINDS[event.kind] : undefined;
    // How a start the launcher went back from ended rides on its update count; a worker from before it takes the count.
    if (event.type === "update_outcome" && event.outcome === "failed" && event.start) {
      changed = true;
      const { start: _start, ...plain } = event;
      return { ...item, event: plain };
    }
    if (!engine && !kind) return item;
    changed = true;
    return { ...item, event: { ...event, ...(engine ? { engine } : {}), ...(kind ? { kind } : {}) } as AnonymousCountEvent };
  });
  return changed ? { ...batch, events } : null;
};

/** The batch without the events an older telemetry worker refuses. */
const withoutLaterEvents = (batch: AnonymousCountsBatch): AnonymousCountsBatch | null => {
  const events = batch.events.filter((item) => !ANONYMOUS_COUNT_LATER_EVENTS.has(item.event.type));
  if (events.length === batch.events.length) return null;
  return events.length > 0 ? { ...batch, events } : null;
};

const onceKey = anonymousCountOnceKey;

/**
 * The counts file or the install id can't be read right now (an antivirus or
 * indexer holding it, a permission hiccup): nothing is decided, written or
 * sent until it can, and the queue on disk is kept as it is.
 */
class CountsUnavailable extends Error {}

export type AnonymousCountsStatus = { available: boolean; enabled: boolean };

type AnonymousCountsOptions = {
  stellaDataDirPath: string;
  environment: "development" | "production";
  isSignedIn: () => Promise<boolean>;
  /** Signed in to a Stella account (not a signed-out trial). */
  hasAccount: () => boolean;
  isSelfHosted: () => boolean;
  getStellaAppDir?: () => string | null | undefined;
  /** Signed in, or using Stella's model: otherwise the counts read as off (see TelemetryEligibility). */
  eligibility: TelemetryEligibility;
  /** Whether telemetry could go may have changed (a message, the account, the model): the opt-in question looks again. */
  onCouldSendChanged?: () => void;
};

const MAX_QUEUE = 50;
const TICK_MS = 30 * 60_000;
const START_DELAY_MS = 5_000;
const SEND_TIMEOUT_MS = 10_000;
/** The worker takes counts up to 30 days old; older ones are dropped here too, so nothing waits forever. */
const MAX_EVENT_AGE_MS = 30 * DAY_MS;
/** A file this young that doesn't parse may be mid-write; older, it is damaged. */
const SETTLE_MS = 30_000;
/** Waits before sending again after the worker couldn't be reached or asked for a later try. */
const RETRY_DELAYS_MS = [15_000, 60_000, 5 * 60_000, 15 * 60_000, TICK_MS];
/** Intents that couldn't even be written to the spool, kept in memory for the next round. */
const MAX_UNSPOOLED = 50;
/** How many merged intent IDs the state remembers. */
const MAX_APPLIED = 500;
const SPOOL_DIR = "anonymous-counts-spool";
/**
 * The counts generation: a new random one is written each time the counts are
 * turned off, before anything else. Counts written down, queued or merged in
 * an earlier generation are never sent, whether or not their files could be
 * cleared yet (the counts file held by an antivirus while the user turns the
 * counts off and back on), so turning the counts off always reaches what was
 * waiting. No file: the first generation ("").
 */
const CONSENT_FILE = "anonymous-counts-consent";
/**
 * Written when Stella first starts on a computer before setup is done (local only, never sent), holding when
 * (ms): an install that is first counted later, once it signs in or uses Stella's model, still counts as a new
 * install, and its first day is still the day it was installed.
 */
const NEW_INSTALL_FILE = "new-install";

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException)?.code ?? "";

/**
 * Writes `text` to `file` whole or not at all: a private temporary file,
 * flushed to disk, then renamed over. Throws CountsUnavailable when it can't
 * (the file held by another program, a full disk): nothing is changed then.
 */
const writeDurable = async (file: string, text: string): Promise<void> => {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw new CountsUnavailable(`write ${path.basename(file)}: ${errorCode(error) || String(error)}`);
  }
};

/**
 * The counts setting as preferences.json says it, read for each decision:
 * "on" (the default, also with no preferences file yet), "off", or "unknown"
 * when the file is there but can't be read or parsed right now. Unknown never
 * sends: what is asked for meanwhile is only written down here, and goes once
 * the setting reads "on" (or is thrown away when it reads "off").
 */
export const readAnonymousCountsConsent = (stellaDataDir: string): "on" | "off" | "unknown" => {
  let text: string;
  try {
    text = readFileSync(path.join(stellaDataDir, "preferences.json"), "utf8");
  } catch (error) {
    if (errorCode(error) !== "ENOENT") return "unknown";
    return telemetryOptInRequiredHere() ? "off" : "on";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "unknown";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "unknown";
  const prefs = parsed as { anonymousCountsEnabled?: unknown; telemetryEnabled?: unknown; telemetryOptIn?: unknown };
  // Waiting for a yes where telemetry needs one first (telemetry-opt-in.ts).
  if (prefs.telemetryOptIn === "pending") return "off";
  if (prefs.telemetryOptIn !== "granted" && prefs.telemetryOptIn !== "declined" && telemetryOptInRequiredHere()) return "off";
  if (typeof prefs.anonymousCountsEnabled === "boolean") return prefs.anonymousCountsEnabled ? "on" : "off";
  return prefs.telemetryEnabled === false ? "off" : "on";
};

const cloneState = (state: CountsState): CountsState => structuredClone(state);

/**
 * Applies one intent to `state` (a copy being prepared), adding the counts it
 * makes to the queue. False when it counts nothing (already counted, over a
 * cap, not a new install).
 */
const applyIntent = (state: CountsState, intent: Intent): boolean => {
  const push = (eventId: string, event: AnonymousCountEvent) => {
    state.queue.push({ eventId, occurredAtMs: intent.atMs, event });
  };
  const rule = intent.rule;
  switch (rule.kind) {
    case "once":
    case "new-install-once": {
      const key = onceKey(rule.event);
      if (!key || state.recorded[key]) return false;
      // A sign-in try counts only before the install's first sign-in, checked here against the state it
      // merges into (a signed_in written down earlier in the same spool comes first).
      if (rule.event.type === "signin_started" && state.recorded.signed_in) return false;
      if (rule.kind === "new-install-once" && state.firstRunAtMs === undefined) {
        // An install whose first run wasn't counted as new (an update): mark it, never count it.
        if (state.recorded.first_run) state.recorded[key] = true;
        return false;
      }
      state.recorded[key] = true;
      if (rule.event.type === "first_run" && !rule.event.existingInstall) {
        const started = rule.kind === "once" && Number.isSafeInteger(rule.startedAtMs) ? rule.startedAtMs! : intent.atMs;
        state.firstRunAtMs = Math.min(started, intent.atMs);
      }
      push(intent.id, rule.event);
      return true;
    }
    case "day1": {
      const firstRunAt = state.firstRunAtMs;
      if (firstRunAt === undefined || intent.atMs - firstRunAt > DAY_MS) return false;
      const n = (state.day1Messages ?? 0) + 1;
      if (n > DAY1_MESSAGE_CAP) return false;
      state.day1Messages = n;
      push(intent.id, { type: "day1_message", n, engine: rule.engine });
      return true;
    }
    case "turn-error": {
      const day = localDay(new Date(intent.atMs));
      const count = state.turnErrorDay === day ? (state.turnErrorsThatDay ?? 0) : 0;
      if (count >= TURN_ERRORS_PER_DAY) return false;
      state.turnErrorDay = day;
      state.turnErrorsThatDay = count + 1;
      const kind = rule.errorKind;
      push(intent.id, { type: "turn_error", kind, engine: rule.engine });
      if (rule.cause && isTurnErrorCause(rule.cause) && intent.causeId) {
        push(intent.causeId, { type: "turn_error_cause", kind, cause: rule.cause, engine: rule.engine });
      }
      return true;
    }
    case "active-day": {
      const day = localDay(new Date(intent.atMs));
      if (state.lastActiveDay === day) return false;
      state.lastActiveDay = day;
      push(intent.id, rule.event);
      return true;
    }
    case "each":
      push(intent.id, rule.event);
      return true;
    case "billing": {
      if (state.recorded.plan_started) return false;
      const unpaid = state.billingUnpaidAccounts ?? [];
      if (!rule.plan) {
        if (!unpaid.includes(rule.account)) state.billingUnpaidAccounts = [...unpaid, rule.account].slice(-MAX_UNPAID_ACCOUNTS);
        return false;
      }
      const seen = unpaid.includes(rule.account) ? "started" : "at_sign_in";
      state.recorded.plan_started = true;
      delete state.billingUnpaidAccounts;
      push(intent.id, { type: "plan_started", plan: rule.plan, seen });
      return true;
    }
    default:
      return false;
  }
};

const isIntent = (value: unknown): value is Intent => {
  const item = value as Partial<Intent> | null;
  return (
    Boolean(item && typeof item === "object") &&
    isAnonymousCountsInstallId(item!.id) &&
    (item!.causeId === undefined || isAnonymousCountsInstallId(item!.causeId)) &&
    (item!.gen === undefined || typeof item!.gen === "string") &&
    Number.isSafeInteger(item!.atMs) &&
    Boolean(item!.rule && typeof item!.rule === "object" && typeof item!.rule.kind === "string")
  );
};

/**
 * The queue as kept: counts older than the worker takes are dropped, and when
 * it is over its size the oldest repeatable counts go first. Counts an
 * install sends once (first_run and the rest) are never dropped for room.
 */
const trimQueue = (queue: AnonymousCountItem[], now = Date.now()): AnonymousCountItem[] => {
  const fresh = queue.filter((item) => item.occurredAtMs >= now - MAX_EVENT_AGE_MS);
  let extra = fresh.length - MAX_QUEUE;
  if (extra <= 0) return fresh;
  return fresh.filter((item) => {
    if (extra > 0 && onceKey(item.event) === null) {
      extra -= 1;
      return false;
    }
    return true;
  });
};

/** What a send got back: taken (with the worker's per-event answer, when it gives one), refused, or try later. */
type SendResult =
  | { outcome: "sent"; stored: Set<string> | null; rejected: Set<string>; deferred: Set<string> }
  | { outcome: "drop" }
  | { outcome: "retry" };

const localDay = (date = new Date()): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/**
 * A launcher test install counts in the development dataset: a test root
 * (STELLA_LAUNCHER_ROOT, which the launchers hand on as
 * STELLA_LAUNCHER_USER_DATA_DIR), a local launcher build (version 0), or a
 * launcher built without publishing it (STELLA_LAUNCHER_PUBLISHED=0: a branch
 * run's artifact or a local build given a version number). Launchers from
 * before that variable leave it unset and count as published. Agents'
 * first-install runs otherwise show up as new production installs.
 *
 * Our own computers and agents' copies count there too, so they never land in
 * user numbers: a computer is ours when a file named `.stella-internal` sits in
 * the user's home folder (outside Stella's data, so a reinstall or a wiped
 * data folder keeps it), and a copy is ours when started with
 * STELLA_COUNTS_INTERNAL=1. Read before every send, so marking a computer takes
 * effect without a restart, including for counts already waiting to go.
 */
export const INTERNAL_MARKER_FILE = ".stella-internal";

const isInternal = (): boolean => {
  if (process.env.STELLA_COUNTS_INTERNAL?.trim() === "1") return true;
  try {
    return existsSync(path.join(os.homedir(), INTERNAL_MARKER_FILE));
  } catch {
    return false;
  }
};

const countsEnvironment = (
  environment: AnonymousCountsOptions["environment"],
): AnonymousCountsOptions["environment"] => {
  if (environment !== "production") return environment;
  if (isInternal()) return "development";
  const testRoot = Boolean(process.env.STELLA_LAUNCHER_USER_DATA_DIR?.trim());
  const unpublishedLauncher =
    process.env.STELLA_LAUNCHER_VERSION?.trim() === "0" ||
    process.env.STELLA_LAUNCHER_PUBLISHED?.trim() === "0";
  return testRoot || unpublishedLauncher ? "development" : environment;
};

const platform = (): AnonymousCountPlatform | null =>
  (ANONYMOUS_COUNT_PLATFORMS as readonly string[]).includes(process.platform)
    ? (process.platform as AnonymousCountPlatform)
    : null;

export const classifyAnonymousCountEngine = (
  stellaDataDir: string,
  signedIn: boolean,
): AnonymousCountEngine => {
  const prefs = loadLocalPreferences(stellaDataDir);
  if (prefs.agentRuntimeEngine === "claude_code_local") return "claude_code";
  if (prefs.agentRuntimeEngine === "codex_cli") return "chatgpt";
  const provider = prefs.modelOverrides?.orchestrator?.split("/")[0]?.trim();
  if (provider === "local") return "local";
  if (provider === "chatgpt") return "chatgpt";
  if (provider === "antigravity") return "gemini";
  if (provider && provider !== "stella") return "api_key";
  return signedIn ? "stella" : "none";
};

/** The Claude, ChatGPT or Gemini plan this computer's assistant runs on, if any. */
const connectedPlan = (stellaDataDir: string): InstallSourcePlan | null => {
  const prefs = loadLocalPreferences(stellaDataDir);
  if (prefs.agentRuntimeEngine === "claude_code_local") return "claude";
  if (prefs.agentRuntimeEngine === "codex_cli") return "chatgpt";
  const provider = prefs.modelOverrides?.orchestrator?.split("/")[0]?.trim();
  if (provider === "chatgpt") return "chatgpt";
  if (provider === "antigravity") return "gemini";
  return null;
};

export class AnonymousCounts {
  private readonly statePath: string;
  private state: CountsState | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private startTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private retries = 0;
  private sending = false;
  /** Aborts a send in flight when the counts are turned off. */
  private inFlight: AbortController | null = null;
  /** Intents the spool couldn't take yet (its folder unwritable), written on the next round. */
  private unspooled: Intent[] = [];
  /** A turn-off's new generation not written to disk yet: nothing is written down or sent until it is. */
  private pendingGen: string | null = null;
  /** This run has seen the counts off and started a new generation for it. */
  private offSeen = false;
  /** True after a merge confirmed the spool folder has no waiting files and unspooled is empty. */
  private spoolDrained = false;
  private readonly spoolDir: string;
  private readonly consentPath: string;
  private readonly newInstallPath: string;
  /** The stella.sh guide this install came from, when found in this run: counted once the counts may go. */
  private installGuide: string | null = null;
  /** Where counts go right now; re-read for every batch (see countsEnvironment). */
  private get environment(): AnonymousCountsOptions["environment"] {
    return countsEnvironment(this.options.environment);
  }

  constructor(private readonly options: AnonymousCountsOptions) {
    this.statePath = path.join(
      options.stellaDataDirPath,
      "telemetry",
      "anonymous-counts.json",
    );
    this.spoolDir = path.join(options.stellaDataDirPath, "telemetry", SPOOL_DIR);
    this.consentPath = path.join(options.stellaDataDirPath, "telemetry", CONSENT_FILE);
    this.newInstallPath = path.join(options.stellaDataDirPath, "telemetry", NEW_INSTALL_FILE);
  }

  private available(): boolean {
    return ANONYMOUS_COUNTS_ENABLED && platform() !== null && !this.options.isSelfHosted();
  }

  /**
   * Writing counts down, merging and sending: only while the setting reads "on"
   * from disk and the current generation is known. A setting that can't be
   * read right now counts nothing and sends nothing.
   */
  private active(): boolean {
    return this.activeGeneration() !== null;
  }

  /** Current counts generation when available and consent reads "on", else null (single consent + generation read). */
  private activeGeneration(): string | null {
    if (!this.available() || this.consent() !== "on") return null;
    const gen = this.generation();
    // On again: the next turn-off (or loss of eligibility) makes a generation of its own.
    if (gen !== null) this.offSeen = false;
    return gen;
  }

  /**
   * The current counts generation, read from disk for each decision; null
   * while it isn't known (its file can't be read, or a turn-off's new one
   * isn't written yet).
   */
  private generation(): string | null {
    if (this.pendingGen) return null;
    let text: string;
    try {
      text = readFileSync(this.consentPath, "utf8");
    } catch (error) {
      return errorCode(error) === "ENOENT" ? "" : null;
    }
    try {
      const parsed = JSON.parse(text) as { gen?: unknown } | null;
      return typeof parsed?.gen === "string" && parsed.gen ? parsed.gen : null;
    } catch {
      return null;
    }
  }

  /** Writes a turn-off's new generation; kept in memory and written again on the next round when it can't be. */
  private async writeGeneration(): Promise<void> {
    const gen = this.pendingGen;
    if (!gen) return;
    await this.serial(async () => {
      await writeDurable(this.consentPath, JSON.stringify({ gen }));
      if (this.pendingGen === gen) this.pendingGen = null;
    }).catch(() => undefined);
  }

  /**
   * The setting, and off while this install may not send (signed out and not using Stella's model): then
   * nothing is written down or sent, and what waits is dropped, as when the setting is turned off.
   */
  private consent(): "on" | "off" | "unknown" {
    const setting = readAnonymousCountsConsent(this.options.stellaDataDirPath);
    if (setting !== "on") return setting;
    return this.options.eligibility.eligible() ? "on" : "off";
  }

  /** The launchers' marker follows: there while counts may go, gone once they may not (kept while unsure). */
  private syncLauncherMarker(): void {
    if (!this.available()) return this.options.eligibility.syncLauncherMarker(false);
    if (this.active()) this.options.eligibility.syncLauncherMarker(true);
    else if (this.consent() === "off") this.options.eligibility.syncLauncherMarker(false);
  }

  /** A first start before setup is done, noted on this computer only (see NEW_INSTALL_FILE). */
  private noteNewInstall(): void {
    if (getOnboardingCompleted(this.options.stellaDataDirPath) || existsSync(this.statePath)) return;
    try {
      mkdirSync(path.dirname(this.newInstallPath), { recursive: true, mode: 0o700 });
      writeFileSync(this.newInstallPath, String(Date.now()), { flag: "wx", mode: 0o600 });
    } catch {}
  }

  /** When this install first started, from NEW_INSTALL_FILE (written once); undefined when not noted. */
  private firstStartedAtMs(): number | undefined {
    try {
      const at = Number(readFileSync(this.newInstallPath, "utf8").trim());
      return Number.isSafeInteger(at) && at > 0 ? at : undefined;
    } catch {
      return undefined;
    }
  }

  /** The opt-in question was answered: a yes starts counting now; a no turns counts off as Settings does. */
  async optInAnswered(allow: boolean): Promise<{ restoreAccount: boolean }> {
    const answer = answerTelemetryOptIn(this.options.stellaDataDirPath, allow);
    if (!answer.applied) return { restoreAccount: false };
    if (allow) {
      this.syncLauncherMarker();
      this.start();
      void this.tick();
    } else {
      await this.setEnabled(false);
    }
    this.options.onCouldSendChanged?.();
    return { restoreAccount: answer.restoreAccount };
  }

  /** Ask whether optional telemetry may go: only where it waits for a yes, and once it could go (signed in, or using Stella's model). */
  askOptIn(): boolean {
    return (
      getTelemetryOptInHeld(this.options.stellaDataDirPath) &&
      getTelemetryWanted(this.options.stellaDataDirPath) &&
      this.available() &&
      this.options.eligibility.eligible()
    );
  }

  /** Counts may be written down and sent now (setting on, this install eligible, generation known). */
  allowed(): boolean {
    return !this.stopped && this.active();
  }

  /** The model choice changed (any writer): a switch away from Stella's model, signed out, stops counts at once. */
  async modelChanged(): Promise<void> {
    if (this.stopped) return;
    this.options.eligibility.modelChanged();
    this.options.onCouldSendChanged?.();
    this.syncLauncherMarker();
    if (this.activeGeneration() === null) await this.discardIfOff();
  }

  status(): AnonymousCountsStatus {
    return {
      available: this.available(),
      enabled: getAnonymousCountsEnabled(this.options.stellaDataDirPath),
    };
  }

  start(): void {
    if (!this.timer) this.noteNewInstall();
    this.syncLauncherMarker();
    if (!this.available() || this.timer) return;
    this.stopped = false;
    // Check read-only whether first_run is already recorded on disk: on an existing install this
    // avoids two fsync'd writes and a spool create/unlink on every launch without mutating state
    // before first_run is captured. On a new install or unreadable file, spool first_run at once.
    const gen = this.activeGeneration();
    if (gen !== null) void this.ensureFirstRun(gen).catch(() => undefined);
    else void this.discardIfOff();
    const tick = () => void this.tick();
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      tick();
    }, START_DELAY_MS);
    this.startTimer.unref();
    this.timer = setInterval(tick, TICK_MS);
    this.timer.unref();
  }

  private async ensureFirstRun(expectedGen: string): Promise<void> {
    if (this.stopped) return;
    try {
      const text = await readFile(this.statePath, "utf8");
      const parsed = JSON.parse(text) as { recorded?: { first_run?: unknown } } | null;
      if (parsed?.recorded?.first_run === true) return;
    } catch {
      // Missing, unreadable, or damaged: fall through to spool first_run durably.
    }
    if (this.stopped || this.activeGeneration() !== expectedGen) return;
    await this.note(() => this.firstRunIntents(), expectedGen);
  }

  stop(): void {
    this.syncLauncherMarker();
    this.stopped = true;
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.inFlight?.abort();
  }

  async setEnabled(enabled: boolean): Promise<AnonymousCountsStatus> {
    setAnonymousCountsEnabled(this.options.stellaDataDirPath, enabled);
    this.syncLauncherMarker();
    if (!enabled) {
      // Turned off: nothing more leaves, including what was waiting or on its way. A new
      // generation makes everything from before inert at once, even counts whose files
      // can't be cleared right now; clearing them is tidying, done when the files allow.
      this.pendingGen = randomUUID();
      this.offSeen = true;
      this.spoolDrained = false;
      this.inFlight?.abort();
      this.unspooled = [];
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = null;
      await this.writeGeneration();
      await this.merge().catch(() => false);
    } else {
      this.start();
      void this.tick();
    }
    return this.status();
  }

  async record(request: AnonymousCountRequest): Promise<void> {
    if (this.stopped) return;
    // Signed out, a message sent to Stella's model is where its use starts: that message counts.
    if (request?.type === "message_sent") {
      this.options.eligibility.noteMessageSent();
      this.options.onCouldSendChanged?.();
    }
    this.syncLauncherMarker();
    const gen = this.activeGeneration();
    if (gen === null) return void this.discardIfOff();
    const queued = await this.note(async () => [
      ...this.firstRunIntents(),
      ...this.planIntents(),
      ...this.signedInIntents(),
      ...(await this.requestIntents(request)),
    ], gen);
    if (queued) void this.flush();
  }

  /** The account changed: count a new install's first sign-in as it happens. */
  async accountChanged(): Promise<void> {
    if (this.stopped) return;
    this.options.onCouldSendChanged?.();
    this.syncLauncherMarker();
    const gen = this.activeGeneration();
    if (gen === null) return await this.discardIfOff();
    if (await this.note(() => [...this.firstRunIntents(), ...this.signedInIntents()], gen)) void this.flush();
  }

  /** The stella.sh guide this install was downloaded from, once. */
  async recordInstallSource(guide: string): Promise<void> {
    if (this.stopped || !isInstallGuideId(guide)) return;
    // Kept for this install's first count only, and never when counts are turned off.
    if (readAnonymousCountsConsent(this.options.stellaDataDirPath) === "on") this.installGuide = guide;
    const gen = this.activeGeneration();
    if (gen === null) return;
    const queued = await this.note(() => [
      ...this.firstRunIntents(),
      ...this.wanted("install_source", { kind: "once", event: { type: "install_source", guide } }),
    ], gen);
    if (queued) void this.flush();
  }

  /**
   * How a try at a newer published version stands (update-outcomes.ts decides
   * when, and sends each version and outcome once). Resolves once it is written
   * down here (or not counted: counts off, or not a valid outcome).
   */
  async recordUpdateOutcome(event: UpdateOutcomeEvent): Promise<void> {
    if (this.stopped || !isUpdateOutcomeEvent(event)) return;
    const gen = this.activeGeneration();
    if (gen === null) return;
    const queued = await this.note(() => [...this.firstRunIntents(), this.intent({ kind: "each", event })], gen);
    if (queued) void this.flush();
  }

  /**
   * Writes what was asked for to the spool (each call's intents in a file of
   * their own, flushed to disk) and then merges the spool into the counts
   * state. Resolves whether anything new was queued to send.
   */
  private async note(make: () => Intent[] | Promise<Intent[]>, expectedGen: string): Promise<boolean> {
    if (this.stopped) return false;
    const intents = await make();
    if (this.stopped) return false;
    if (intents.length > 0) {
      await this.spool(intents, expectedGen);
      return await this.merge();
    }
    if (this.spoolDrained && this.unspooled.length === 0 && this.state !== null) {
      return false;
    }
    return await this.merge();
  }

  private intent(rule: IntentRule, withCause = false): Intent {
    return { id: randomUUID(), ...(withCause ? { causeId: randomUUID() } : {}), atMs: Date.now(), rule };
  }

  /**
   * The intent unless the state in memory already shows it counted. With no
   * state in memory (its file couldn't be read) it is written down anyway:
   * the merge drops it if it was.
   */
  private wanted(key: string, rule: IntentRule): Intent[] {
    return this.state?.recorded[key] ? [] : [this.intent(rule)];
  }

  private firstRunIntents(): Intent[] {
    const existingInstall =
      getOnboardingCompleted(this.options.stellaDataDirPath) && !existsSync(this.newInstallPath);
    const firstRun = this.wanted("first_run", {
      kind: "once",
      event: { type: "first_run", existingInstall },
      ...(existingInstall ? {} : { startedAtMs: this.firstStartedAtMs() }),
    });
    return [
      ...firstRun,
      // The guide this install came from, found in this run before it could be counted: part of its first count
      // only (it isn't kept for a count that comes later).
      ...(this.installGuide && firstRun.length > 0
        ? this.wanted("install_source", { kind: "once", event: { type: "install_source", guide: this.installGuide } })
        : []),
    ];
  }

  /** A new install's first Claude, ChatGPT or Gemini plan, however it was connected. */
  private planIntents(plan?: InstallSourcePlan | null): Intent[] {
    if (this.state && this.state.firstRunAtMs === undefined && this.state.recorded.first_run) return [];
    const resolved = plan === undefined ? connectedPlan(this.options.stellaDataDirPath) : plan;
    if (!resolved) return [];
    return this.wanted(`plan_connected:${resolved}`, { kind: "new-install-once", event: { type: "plan_connected", plan: resolved } });
  }

  /**
   * A new install's first sign-in to a Stella account, once. Counted for
   * installs whose first run was counted, so updating installs that were
   * already signed in don't show up.
   */
  private signedInIntents(): Intent[] {
    if (!this.options.hasAccount()) return [];
    if (this.state && this.state.firstRunAtMs === undefined && this.state.recorded.first_run) return [];
    return this.wanted("signed_in", { kind: "new-install-once", event: { type: "signed_in" } });
  }

  /**
   * A new install opening the browser to sign in, once per place it started
   * from, and only until its first sign-in (`signed_in`) is counted.
   */
  private signInStartedIntents(from: SignInFrom): Intent[] {
    if (this.state && this.state.firstRunAtMs === undefined && this.state.recorded.first_run) return [];
    if (this.state?.recorded.signed_in) return [];
    return this.wanted(`signin_started:${from}`, {
      kind: "new-install-once",
      event: { type: "signin_started", from },
    });
  }

  private async engine(): Promise<AnonymousCountEngine> {
    return classifyAnonymousCountEngine(
      this.options.stellaDataDirPath,
      await this.options.isSignedIn().catch(() => false),
    );
  }

  private async requestIntents(request: AnonymousCountRequest): Promise<Intent[]> {
    switch (request?.type) {
      case "engine_chosen":
      case "first_reply":
        return this.state?.recorded[request.type]
          ? []
          : [this.intent({ kind: "once", event: { type: request.type, engine: await this.engine() } })];
      case "setup_step":
        return isSetupStep(request.step)
          ? this.wanted(`setup_step:${request.step}`, { kind: "once", event: { type: "setup_step", step: request.step } })
          : [];
      case "plan_connected":
        return isInstallSourcePlan(request.plan) ? this.planIntents(request.plan) : [];
      case "signin_started":
        return isSignInFrom(request.from) ? this.signInStartedIntents(request.from) : [];
      case "billing_seen": {
        if (!isBillingAccountHash(request.account)) return [];
        const plan = isPlanStartedPlan(request.plan) ? request.plan : null;
        const state = this.state;
        // Nothing new: already counted, or the same account still not paying.
        if (state?.recorded.plan_started || (!plan && state?.billingUnpaidAccounts?.includes(request.account))) return [];
        return [this.intent({ kind: "billing", account: request.account, plan })];
      }
      case "message_sent": {
        const state = this.state;
        if (state && (state.firstRunAtMs === undefined || Date.now() - state.firstRunAtMs > DAY_MS)) return [];
        return [this.intent({ kind: "day1", engine: await this.engine() })];
      }
      case "turn_error": {
        if (!isTurnErrorKind(request.kind)) return [];
        const cause = isTurnErrorCause(request.cause) ? request.cause : undefined;
        return [
          this.intent(
            { kind: "turn-error", errorKind: request.kind, ...(cause ? { cause } : {}), engine: await this.engine() },
            Boolean(cause),
          ),
        ];
      }
      default:
        return [];
    }
  }

  /** Counts turned off (in Settings or in preferences.json): what was written down or queued here goes. */
  private async discardIfOff(): Promise<void> {
    if (!this.available() || this.consent() !== "off") return;
    if (!this.offSeen) {
      // Turned off outside Settings (preferences.json edited), off at start, or no longer eligible (signed out,
      // moved off Stella's model): a new generation as Settings makes, so nothing from before can go if it is
      // turned on again, and nothing waiting or on its way leaves.
      this.offSeen = true;
      this.pendingGen ??= randomUUID();
      this.spoolDrained = false;
      this.inFlight?.abort();
      this.unspooled = [];
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = null;
      await this.writeGeneration();
    }
    await this.merge().catch(() => false);
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.pendingGen) await this.writeGeneration();
    this.syncLauncherMarker();
    const gen = this.activeGeneration();
    if (gen === null) return await this.discardIfOff();
    this.offSeen = false;
    this.spoolDrained = false;
    await this.note(async () => {
      const today = localDay();
      const dayDone = this.state?.lastActiveDay === today;
      const engine = dayDone ? {} : await appEngine(this.options.getStellaAppDir?.());
      return [
        ...this.firstRunIntents(),
        ...this.planIntents(),
        ...this.signedInIntents(),
        ...(dayDone ? [] : [this.intent({ kind: "active-day", event: { type: "active_day", ...linuxSession(), ...engine } })]),
      ];
    }, gen).catch(() => false);
    if (!this.stopped) await this.flush();
  }

  /**
   * Writes intents to a spool file of their own, whole or not at all, marked
   * with the current generation. The setting and generation are checked again
   * here against `expectedGen`, after async intent construction: counts asked
   * for before a turn-off (even if turned back on while awaiting) are dropped.
   * When even the write fails they wait in memory (and are written on the next round).
   */
  private async spool(intents: Intent[], expectedGen?: string): Promise<void> {
    if (this.stopped) return;
    const gen = this.activeGeneration();
    if (gen === null || (expectedGen !== undefined && gen !== expectedGen)) return;
    this.spoolDrained = false;
    const waiting = [...this.unspooled, ...intents.map((intent) => ({ ...intent, gen }))];
    if (waiting.length === 0) return;
    this.unspooled = [];
    try {
      const first = waiting[0]!;
      await writeDurable(
        path.join(this.spoolDir, `${String(first.atMs).padStart(15, "0")}-${first.id}.json`),
        JSON.stringify(waiting),
      );
    } catch (error) {
      if (!(error instanceof CountsUnavailable)) throw error;
      this.unspooled = [...this.unspooled, ...waiting].slice(-MAX_UNSPOOLED);
      this.scheduleRetry();
    }
  }

  /**
   * Merges the spool into the counts state: a copy of the state gets every
   * intent (in the order they were asked for, each once), is written whole, and
   * only then replaces the state in memory and the spool files go. While the
   * state can't be read or written the spool waits, so nothing is lost and
   * nothing is half-counted. With the counts off the spool is thrown away.
   */
  private merge(): Promise<boolean> {
    return this.serial(async () => {
      if (this.stopped) return false;
      const consent = this.consent();
      if (consent === "unknown" || !this.available()) return false;
      const gen = this.generation();
      if (consent === "on" && gen === null) return false;
      if (consent === "on" && this.unspooled.length > 0) await this.spool([], gen!);
      let dirReadable = true;
      const names = (await readdir(this.spoolDir).catch((error: unknown) => {
        if (errorCode(error) !== "ENOENT") dirReadable = false;
        return [] as string[];
      }))
        .filter((name) => name.endsWith(".json"))
        .sort();
      if (consent === "off") {
        // Tidying only: the generation already keeps all of it from being sent.
        this.unspooled = [];
        await Promise.all(names.map((name) => unlink(path.join(this.spoolDir, name)).catch(() => undefined)));
        // Nothing counted here yet: nothing to clear (and no install id to make).
        if (!this.state && !(await stat(this.statePath).catch(() => null))) return false;
        const held = await this.load().catch(() => null);
        if (held && (held.queue.length > 0 || (gen !== null && (held.gen ?? "") !== gen))) {
          await this.save({ ...cloneState(held), queue: [], ...(gen !== null ? { gen } : {}) }).catch(() => undefined);
        }
        return false;
      }
      if (gen === null) return false;
      let state: CountsState;
      try {
        state = await this.load();
      } catch (error) {
        if (!(error instanceof CountsUnavailable)) throw error;
        this.scheduleRetry();
        return false;
      }
      // A queue from an earlier generation (counts turned off and on again while it
      // couldn't be cleared): emptied in this same write, before anything new joins it.
      const stale = (state.gen ?? "") !== gen;
      if (names.length === 0 && !stale) {
        this.spoolDrained = dirReadable && this.unspooled.length === 0;
        return false;
      }
      const files: { name: string; intents: Intent[] }[] = [];
      for (const name of names) {
        const file = path.join(this.spoolDir, name);
        let text: string;
        try {
          text = await readFile(file, "utf8");
        } catch {
          continue; // held right now: next round
        }
        try {
          const parsed: unknown = JSON.parse(text);
          files.push({ name, intents: Array.isArray(parsed) ? parsed.filter(isIntent) : [] });
        } catch {
          // Written whole by rename, so this is damage: kept aside, not merged.
          await rename(file, `${file}.damaged`).catch(() => undefined);
        }
      }
      if (files.length === 0 && !stale) return false;
      const next = cloneState(state);
      if (stale) {
        next.queue = [];
        next.gen = gen;
      }
      const applied = new Set(next.applied ?? []);
      let queued = false;
      for (const intent of files.flatMap((file) => file.intents).sort((a, b) => a.atMs - b.atMs)) {
        if ((intent.gen ?? "") !== gen) continue; // asked for before a turn-off: never counted
        if (applied.has(intent.id)) continue;
        applied.add(intent.id);
        if (intent.atMs < Date.now() - MAX_EVENT_AGE_MS) continue;
        if (applyIntent(next, intent)) queued = true;
      }
      next.applied = [...applied].slice(-MAX_APPLIED);
      next.queue = trimQueue(next.queue);
      try {
        await this.save(next);
      } catch (error) {
        if (!(error instanceof CountsUnavailable)) throw error;
        this.scheduleRetry();
        return false;
      }
      // Merged and written: the spool files can go (a file that stays is merged again, as a no-op).
      const unlinked = await Promise.all(
        files.map((file) =>
          unlink(path.join(this.spoolDir, file.name)).then(
            () => true,
            (error: unknown) => errorCode(error) === "ENOENT",
          ),
        ),
      );
      if (dirReadable && files.length === names.length && unlinked.every(Boolean) && this.unspooled.length === 0) {
        this.spoolDrained = true;
      }
      return queued;
    });
  }

  /**
   * Sends what is queued until the worker has answered for every count. A count
   * leaves the queue only when the worker stored it (or says it never will take
   * it); one it couldn't take yet, or a send that didn't get through, is sent
   * again with the same event ID, so the counts ledger keeps it once.
   */
  async flush(): Promise<void> {
    if (this.stopped || this.sending || !this.active()) return;
    const currentPlatform = platform();
    if (!currentPlatform) return;
    this.sending = true;
    let release: string | undefined;
    let again = false;
    try {
      // What was asked for while the counts file was held goes into the state first.
      await this.merge();
      // Counts held back in this round: sent again on the next one, never blocking the ones behind them.
      const later = new Set<string>();
      while (this.active()) {
        const gen = this.generation();
        const state = await this.serial(() => this.load());
        // Its queue is from before a turn-off the merge couldn't clear yet: none of it goes.
        if (gen === null || (state.gen ?? "") !== gen) {
          again = true;
          return;
        }
        const events = state.queue
          .filter((item) => !later.has(item.eventId))
          .slice(0, ANONYMOUS_COUNTS_MAX_EVENTS);
        if (events.length === 0) break;
        release ??= await releaseLabel(this.options.getStellaAppDir?.());
        const batch: AnonymousCountsBatch = {
          schemaVersion: ANONYMOUS_COUNTS_SCHEMA_VERSION,
          environment: this.environment,
          installId: state.installId,
          release,
          platform: currentPlatform,
          events,
        };
        const answer = await this.deliver(batch, gen);
        if (answer === "retry") {
          again = true;
          return;
        }
        const { done, keep } = answer;
        for (const id of keep) later.add(id);
        if (done.size > 0) {
          await this.serial(async () => {
            const latest = await this.load();
            await this.save({ ...cloneState(latest), queue: latest.queue.filter((item) => !done.has(item.eventId)) });
          });
        }
      }
      again = later.size > 0;
      if (!again) this.retries = 0;
    } catch (error) {
      again = true;
      if (!(error instanceof CountsUnavailable)) throw error;
    } finally {
      this.sending = false;
      if (again) this.scheduleRetry();
    }
  }

  /** The next flush, sooner after a first miss and backing off to the regular round. */
  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer || !this.active()) return;
    const delay = RETRY_DELAYS_MS[Math.min(this.retries, RETRY_DELAYS_MS.length - 1)]!;
    this.retries += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flush();
    }, delay);
    this.retryTimer.unref();
  }

  /**
   * One batch to the worker, and which of its counts are finished with (`done`:
   * stored, or refused for good) and which wait for a later round (`keep`).
   * "retry" when the worker couldn't be reached: everything stays.
   */
  private async deliver(
    batch: AnonymousCountsBatch,
    gen: string,
  ): Promise<"retry" | { done: Set<string>; keep: Set<string> }> {
    const ids = batch.events.map((item) => item.eventId);
    // A worker that reads a batch event by event refuses a count newer than it only by that count's ID: those wait for
    // a worker that takes them (up to the age the worker takes), as they do with a worker that refuses the whole batch.
    const later = new Set(
      batch.events.filter((item) => ANONYMOUS_COUNT_LATER_EVENTS.has(item.event.type)).map((item) => item.eventId),
    );
    const answered = (result: SendResult & { outcome: "sent" }, sentIds: string[]) => {
      // A worker with the counts ledger answers for each count; one from before it took them all.
      const stored = result.stored ?? new Set(sentIds);
      const refused = [...result.rejected].filter((id) => !later.has(id));
      const done = new Set([...stored, ...refused].filter((id) => ids.includes(id)));
      return { done, keep: new Set(ids.filter((id) => !done.has(id))) };
    };
    let result = await this.send(batch, gen);
    if (result.outcome === "retry") return "retry";
    if (result.outcome === "sent") {
      const first = result;
      // A worker from before a would_not_start count said how its start ended refuses that count alone: it goes again
      // without that detail, under the same ID.
      const refused = batch.events.filter(
        (item) => first.rejected.has(item.eventId) && item.event.type === "update_outcome" && "start" in item.event,
      );
      const plain = refused.length > 0 ? withOlderValues({ ...batch, events: refused }) : null;
      if (plain) {
        const again = await this.send(plain, gen);
        if (again.outcome === "sent") {
          const storedAgain =
            again.stored ?? new Set(plain.events.map((item) => item.eventId).filter((id) => !again.rejected.has(id)));
          for (const id of storedAgain) {
            first.rejected.delete(id);
            first.stored?.add(id);
          }
        }
      }
      return answered(first, ids);
    }

    // An older telemetry worker refused the batch. It refuses newer engine and
    // failure values: send them as it knew them (the same events, under the same IDs).
    const asOlder = withOlderValues(batch);
    if (asOlder) result = await this.send(asOlder, gen);
    if (result.outcome === "retry") return "retry";
    if (result.outcome === "sent") return answered(result, ids);
    const sent = asOlder ?? batch;
    // It refuses newer events: send the rest, and keep those for once the worker knows them.
    const older = withoutLaterEvents(sent);
    let attempt = older ?? sent;
    if (older) result = await this.send(older, gen);
    for (const keep of ["session", "none"] as const) {
      if (result.outcome !== "drop") break;
      const stripped = withoutNewerFields(attempt, keep);
      if (!stripped) continue;
      attempt = stripped;
      result = await this.send(stripped, gen);
    }
    if (result.outcome === "retry") return "retry";
    if (result.outcome === "sent") return answered(result, attempt.events.map((item) => item.eventId));
    // Still refused. A repeatable count goes; one sent once per install (first_run
    // and the rest) waits for a worker that takes it, up to the age the worker takes.
    const done = new Set(
      batch.events
        .filter((item) => onceKey(item.event) === null && !ANONYMOUS_COUNT_LATER_EVENTS.has(item.event.type))
        .map((item) => item.eventId),
    );
    return { done, keep: new Set(ids.filter((id) => !done.has(id))) };
  }

  private async send(batch: AnonymousCountsBatch, gen: string): Promise<SendResult> {
    const endpoint =
      process.env.STELLA_ANONYMOUS_COUNTS_ENDPOINT?.trim() ||
      ANONYMOUS_COUNTS_ENDPOINTS[batch.environment];
    // Checked again right before it leaves: off, unknown, or turned off and on since this batch was made.
    if (!this.active() || this.generation() !== gen) return { outcome: "retry" };
    const controller = new AbortController();
    this.inFlight = controller;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(batch),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(SEND_TIMEOUT_MS)]),
      });
      if (response.ok) {
        const body: unknown = await response.json().catch(() => null);
        if (!isAnonymousCountsAck(body)) {
          return { outcome: "sent", stored: null, rejected: new Set(), deferred: new Set() };
        }
        return {
          outcome: "sent",
          stored: new Set(body.stored),
          rejected: new Set(body.rejected),
          deferred: new Set(body.deferred),
        };
      }
      if (response.status === 429 || response.status >= 500) return { outcome: "retry" };
      return { outcome: "drop" };
    } catch {
      return { outcome: "retry" };
    } finally {
      if (this.inFlight === controller) this.inFlight = null;
    }
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /**
   * The counts state, read once and then kept in memory. Throws
   * CountsUnavailable while the file or the install id can't be read: then
   * nothing is written, so a passing lock never turns into a new install or an
   * emptied queue.
   */
  private async load(): Promise<CountsState> {
    if (this.state) return this.state;
    let parsed: Partial<CountsState> | null = null;
    let damaged = false;
    try {
      parsed = JSON.parse(await readFile(this.statePath, "utf8")) as Partial<CountsState>;
      if (!parsed || typeof parsed !== "object") damaged = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        if (!(error instanceof SyntaxError)) throw new CountsUnavailable("counts file unreadable");
        // Unparsable: mid-write if it is young, else damaged.
        const age = await stat(this.statePath).then((info) => Date.now() - info.mtimeMs, () => null);
        if (age === null || age < SETTLE_MS) throw new CountsUnavailable("counts file not settled");
        damaged = true;
      }
    }
    // The install id first, before this file is written: an older install's id is read from it.
    const identity = await ensureInstallIdentity(this.options.stellaDataDirPath);
    if (!identity) throw new CountsUnavailable("install id unavailable");
    if (damaged) {
      // Kept beside it for a look later. What it said was sent once is lost, but the
      // counts ledger keeps one first_run (and each other once-only count) per install.
      await rename(this.statePath, `${this.statePath}.damaged-${Date.now()}`).catch(() => undefined);
      parsed = null;
    }
    const state: CountsState = {
      installId: identity.installId,
      recorded:
        parsed?.recorded && typeof parsed.recorded === "object" ? parsed.recorded : {},
      lastActiveDay:
        typeof parsed?.lastActiveDay === "string" ? parsed.lastActiveDay : null,
      ...(typeof parsed?.firstRunAtMs === "number" ? { firstRunAtMs: parsed.firstRunAtMs } : {}),
      ...(typeof parsed?.day1Messages === "number" ? { day1Messages: parsed.day1Messages } : {}),
      ...(typeof parsed?.turnErrorDay === "string" ? { turnErrorDay: parsed.turnErrorDay } : {}),
      ...(typeof parsed?.turnErrorsThatDay === "number"
        ? { turnErrorsThatDay: parsed.turnErrorsThatDay }
        : {}),
      ...(typeof parsed?.gen === "string" ? { gen: parsed.gen } : {}),
      ...(Array.isArray(parsed?.billingUnpaidAccounts)
        ? { billingUnpaidAccounts: parsed.billingUnpaidAccounts.filter(isBillingAccountHash).slice(-MAX_UNPAID_ACCOUNTS) }
        : {}),
      ...(Array.isArray(parsed?.applied)
        ? { applied: parsed.applied.filter((id): id is string => typeof id === "string").slice(-MAX_APPLIED) }
        : {}),
      queue: Array.isArray(parsed?.queue)
        ? trimQueue(
            parsed.queue.filter(
              (item) =>
                Boolean(item && typeof item === "object") &&
                isAnonymousCountsInstallId(item.eventId) &&
                Number.isSafeInteger(item.occurredAtMs) &&
                Boolean(item.event && typeof item.event === "object"),
            ),
          )
        : [],
    };
    // installId stays mirrored here for launchers from before install-id.
    if (!parsed || parsed.installId !== state.installId) await this.save(state);
    else this.state = state;
    return state;
  }

  /**
   * Writes `state` whole (flushed, then renamed over the file) and only then
   * makes it the state in memory: a write that fails (the file held by an
   * antivirus or indexer) leaves both as they were and throws CountsUnavailable,
   * so memory never claims a count the file doesn't have.
   */
  private async save(state: CountsState): Promise<void> {
    if (this.stopped) return;
    await writeDurable(this.statePath, JSON.stringify(state));
    this.state = state;
  }
}
