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
  googleTierBucket,
  type GoogleTierBucket,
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
  isStarterTap,
  isPersonalSetupStep,
  isPersonalSetupCountEngine,
  isNextStepAction,
  NEXT_STEP_CAP,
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
  type NextStepAction,
  type LinuxDesktop,
  type LinuxSessionType,
  type HardwareEvent,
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
import { readHardware } from "./hardware-reading.js";

type CountsState = {
  installId: string;
  recorded: Record<string, true>;
  lastActiveDay: string | null;
  firstRunAtMs?: number;
  day1Messages?: number;
  nextSteps?: Partial<Record<NextStepAction, number>>;
  turnErrorDay?: string;
  turnErrorsThatDay?: number;
  billingUnpaidAccounts?: string[];
  queue: AnonymousCountItem[];
  applied?: string[];
  gen?: string;
};

type Intent = {
  id: string;
  causeId?: string;
  atMs: number;
  rule: IntentRule;
  gen?: string;
};
type IntentRule =
  | {
      kind: "once";
      event: AnonymousCountEvent;
      startedAtMs?: number;
    }
  | { kind: "new-install-once"; event: AnonymousCountEvent }
  | { kind: "day1"; engine: AnonymousCountEngine }
  | { kind: "first-day-once"; event: AnonymousCountEvent }
  | { kind: "next-step"; action: NextStepAction }
  | { kind: "turn-error"; errorKind: TurnErrorKind; cause?: string; engine: AnonymousCountEngine; googleTier?: GoogleTierBucket }
  | { kind: "active-day"; event: AnonymousCountEvent }
  | { kind: "each"; event: AnonymousCountEvent }
  | { kind: "billing"; account: string; plan: PlanStartedPlan | null };

const DAY_MS = 24 * 60 * 60_000;
const MAX_UNPAID_ACCOUNTS = 10;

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

const appEngine = async (
  appDir: string | null | undefined,
): Promise<{ appEngine: AppEngine; appEngineReason?: AppEngineReason }> =>
  (await onEngineFallback(appDir)) ? { appEngine: "rune", appEngineReason: "fallback" } : { appEngine: "rune" };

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

const withOlderValues = (batch: AnonymousCountsBatch): AnonymousCountsBatch | null => {
  let changed = false;
  const events = batch.events.map((item) => {
    const event = item.event;
    const engine = "engine" in event ? ANONYMOUS_COUNT_LATER_ENGINES[event.engine] : undefined;
    const kind = "kind" in event ? ANONYMOUS_COUNT_LATER_TURN_ERROR_KINDS[event.kind] : undefined;
    if (event.type === "update_outcome" && event.outcome === "failed" && event.start) {
      changed = true;
      const { start: _start, ...plain } = event;
      return { ...item, event: plain };
    }
    if ((event.type === "plan_connected" || event.type === "turn_error") && event.googleTier) {
      changed = true;
      const { googleTier: _googleTier, ...plain } = event;
      const older = { ...plain, ...(engine ? { engine } : {}), ...(kind ? { kind } : {}) } as AnonymousCountEvent;
      return { ...item, event: older };
    }
    if (!engine && !kind) return item;
    changed = true;
    return { ...item, event: { ...event, ...(engine ? { engine } : {}), ...(kind ? { kind } : {}) } as AnonymousCountEvent };
  });
  return changed ? { ...batch, events } : null;
};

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
  hasAccount: () => boolean;
  isSelfHosted: () => boolean;
  getStellaAppDir?: () => string | null | undefined;
  eligibility: TelemetryEligibility;
  onCouldSendChanged?: () => void;
};

const MAX_QUEUE = 50;
const TICK_MS = 30 * 60_000;
const START_DELAY_MS = 5_000;
const HARDWARE_DELAY_MS = 90_000;
const SEND_TIMEOUT_MS = 10_000;
const MAX_EVENT_AGE_MS = 30 * DAY_MS;
const SETTLE_MS = 30_000;
const RETRY_DELAYS_MS = [15_000, 60_000, 5 * 60_000, 15 * 60_000, TICK_MS];
const MAX_UNSPOOLED = 50;
const MAX_APPLIED = 500;
const SPOOL_DIR = "anonymous-counts-spool";
const CONSENT_FILE = "anonymous-counts-consent";
const NEW_INSTALL_FILE = "new-install";

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException)?.code ?? "";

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
  if (prefs.telemetryOptIn === "pending") return "off";
  if (prefs.telemetryOptIn !== "granted" && prefs.telemetryOptIn !== "declined" && telemetryOptInRequiredHere()) return "off";
  if (typeof prefs.anonymousCountsEnabled === "boolean") return prefs.anonymousCountsEnabled ? "on" : "off";
  return prefs.telemetryEnabled === false ? "off" : "on";
};

const cloneState = (state: CountsState): CountsState => structuredClone(state);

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
      if (rule.event.type === "signin_started" && state.recorded.signed_in) return false;
      if (rule.kind === "new-install-once" && state.firstRunAtMs === undefined) {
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
    case "first-day-once": {
      const key = onceKey(rule.event);
      const firstRunAt = state.firstRunAtMs;
      if (!key || state.recorded[key] || firstRunAt === undefined || intent.atMs - firstRunAt > DAY_MS) return false;
      state.recorded[key] = true;
      push(intent.id, rule.event);
      return true;
    }
    case "next-step": {
      const firstRunAt = state.firstRunAtMs;
      if (firstRunAt === undefined || intent.atMs - firstRunAt > DAY_MS) return false;
      const n = (state.nextSteps?.[rule.action] ?? 0) + 1;
      if (n > NEXT_STEP_CAP) return false;
      state.nextSteps = { ...state.nextSteps, [rule.action]: n };
      push(intent.id, { type: "next_step", action: rule.action, n });
      return true;
    }
    case "turn-error": {
      const day = localDay(new Date(intent.atMs));
      const count = state.turnErrorDay === day ? (state.turnErrorsThatDay ?? 0) : 0;
      if (count >= TURN_ERRORS_PER_DAY) return false;
      state.turnErrorDay = day;
      state.turnErrorsThatDay = count + 1;
      const kind = rule.errorKind;
      push(intent.id, {
        type: "turn_error",
        kind,
        engine: rule.engine,
        ...(rule.googleTier ? { googleTier: rule.googleTier } : {}),
      });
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

type SendResult =
  | { outcome: "sent"; stored: Set<string> | null; rejected: Set<string>; deferred: Set<string> }
  | { outcome: "drop" }
  | { outcome: "retry" };

const localDay = (date = new Date()): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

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

/** How long a Gemini connection waits for Antigravity to report its Google plan before it is counted as "unknown". */
const GOOGLE_TIER_WAIT_MS = 3 * DAY_MS;

const readJsonFile = (file: string): Record<string, unknown> | null => {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/**
 * The Google plan of this computer's Antigravity sign-in, as Antigravity reported it (the runtime keeps it in the
 * profile's stella-plan.json; the sign-in record says when the account last changed). `ready` is false while a
 * fresh sign-in hasn't had its plan reported yet, so the count can wait for it instead of guessing.
 */
const googleTierHere = (stellaDataDir: string): { tier: GoogleTierBucket; ready: boolean } => {
  const home = process.env.STELLA_ANTIGRAVITY_CLI_HOME?.trim() || path.join(stellaDataDir, "antigravity-cli", "default");
  const signIn = readJsonFile(path.join(home, "stella-sign-in.json"));
  const plan = readJsonFile(path.join(home, "stella-plan.json"));
  const since = typeof signIn?.signedOutAt === "number" ? signIn.signedOutAt : 0;
  const tierId = typeof plan?.tier === "string" && typeof plan.at === "number" && plan.at >= since ? plan.tier : undefined;
  if (tierId) return { tier: googleTierBucket(tierId), ready: true };
  const signedInAt = typeof signIn?.at === "number" ? signIn.at : 0;
  return { tier: "unknown", ready: !signedInAt || Date.now() - signedInAt > GOOGLE_TIER_WAIT_MS };
};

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
  private hardwareTimer: NodeJS.Timeout | null = null;
  private hardware: HardwareEvent | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private retries = 0;
  private sending = false;
  private inFlight: AbortController | null = null;
  private unspooled: Intent[] = [];
  private pendingGen: string | null = null;
  private offSeen = false;
  private spoolDrained = false;
  private readonly spoolDir: string;
  private readonly consentPath: string;
  private readonly newInstallPath: string;
  private installGuide: string | null = null;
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

  private active(): boolean {
    return this.activeGeneration() !== null;
  }

  private activeGeneration(): string | null {
    if (!this.available() || this.consent() !== "on") return null;
    const gen = this.generation();
    if (gen !== null) this.offSeen = false;
    return gen;
  }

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

  private async writeGeneration(): Promise<void> {
    const gen = this.pendingGen;
    if (!gen) return;
    await this.serial(async () => {
      await writeDurable(this.consentPath, JSON.stringify({ gen }));
      if (this.pendingGen === gen) this.pendingGen = null;
    }).catch(() => undefined);
  }

  private consent(): "on" | "off" | "unknown" {
    const setting = readAnonymousCountsConsent(this.options.stellaDataDirPath);
    if (setting !== "on") return setting;
    return this.options.eligibility.eligible() ? "on" : "off";
  }

  private syncLauncherMarker(): void {
    if (!this.available()) return this.options.eligibility.syncLauncherMarker(false);
    if (this.active()) this.options.eligibility.syncLauncherMarker(this.options.eligibility.mayCount());
    else if (this.consent() === "off") this.options.eligibility.syncLauncherMarker(false);
  }

  private mayCount(): boolean {
    return this.options.eligibility.mayCount();
  }

  private async closeCutoffIfSent(): Promise<void> {
    if (this.stopped || this.options.eligibility.cutoff() !== "closing") return;
    if (this.consent() === "unknown") return;
    if (this.active()) {
      const state = await this.serial(() => this.load()).catch(() => null);
      if (!state || state.queue.length > 0 || this.unspooled.length > 0 || !this.spoolDrained) return;
    }
    this.options.eligibility.finishCutoff();
    this.options.onCouldSendChanged?.();
    this.syncLauncherMarker();
    if (this.activeGeneration() === null) await this.discardIfOff();
  }

  private noteNewInstall(): void {
    if (getOnboardingCompleted(this.options.stellaDataDirPath) || existsSync(this.statePath)) return;
    try {
      mkdirSync(path.dirname(this.newInstallPath), { recursive: true, mode: 0o700 });
      writeFileSync(this.newInstallPath, String(Date.now()), { flag: "wx", mode: 0o600 });
    } catch {}
  }

  private firstStartedAtMs(): number | undefined {
    try {
      const at = Number(readFileSync(this.newInstallPath, "utf8").trim());
      return Number.isSafeInteger(at) && at > 0 ? at : undefined;
    } catch {
      return undefined;
    }
  }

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

  askOptIn(): boolean {
    return (
      getTelemetryOptInHeld(this.options.stellaDataDirPath) &&
      getTelemetryWanted(this.options.stellaDataDirPath) &&
      this.available() &&
      this.mayCount()
    );
  }

  allowed(): boolean {
    return !this.stopped && this.active() && this.mayCount();
  }

  async modelChanged(): Promise<void> {
    if (this.stopped) return;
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
    if (!this.hardware && !this.hardwareTimer) {
      this.hardwareTimer = setTimeout(() => void this.readHardwareOnce(), HARDWARE_DELAY_MS);
      this.hardwareTimer.unref();
    }
  }

  private async readHardwareOnce(): Promise<void> {
    if (this.stopped || this.hardware) return;
    this.hardware = await readHardware().catch(() => null);
    if (this.stopped || !this.hardware) return;
    const gen = this.activeGeneration();
    if (gen === null) return;
    if (await this.note(() => [...this.firstRunIntents(), ...this.hardwareIntents()], gen).catch(() => false)) void this.flush();
  }

  private hardwareIntents(): Intent[] {
    const event = this.hardware;
    const key = event ? onceKey(event) : null;
    return event && key ? this.wanted(key, { kind: "once", event }) : [];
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
    if (this.hardwareTimer) clearTimeout(this.hardwareTimer);
    this.hardwareTimer = null;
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
    const firstReply = request?.type === "first_reply" && this.options.eligibility.cutoff() === "open";
    const mayCount = this.mayCount();
    if (firstReply) {
      this.options.eligibility.beginCutoff();
      this.options.onCouldSendChanged?.();
    }
    this.syncLauncherMarker();
    const gen = this.activeGeneration();
    if (gen === null || (!mayCount && !firstReply)) {
      if (gen === null) await this.discardIfOff();
      return void this.closeCutoffIfSent();
    }
    const queued = await this.note(async () => [
      ...this.firstRunIntents(),
      ...this.planIntents(),
      ...this.signedInIntents(),
      ...(await this.requestIntents(request)),
    ], gen, firstReply);
    if (queued) void this.flush();
    else void this.closeCutoffIfSent();
  }

  async accountChanged(): Promise<void> {
    if (this.stopped) return;
    this.options.onCouldSendChanged?.();
    this.syncLauncherMarker();
    const gen = this.activeGeneration();
    if (gen === null) return await this.discardIfOff();
    if (await this.note(() => [...this.firstRunIntents(), ...this.signedInIntents()], gen)) void this.flush();
  }

  async recordInstallSource(guide: string): Promise<void> {
    if (this.stopped || !isInstallGuideId(guide)) return;
    if (readAnonymousCountsConsent(this.options.stellaDataDirPath) === "on") this.installGuide = guide;
    const gen = this.activeGeneration();
    if (gen === null) return;
    const queued = await this.note(() => [
      ...this.firstRunIntents(),
      ...this.wanted("install_source", { kind: "once", event: { type: "install_source", guide } }),
    ], gen);
    if (queued) void this.flush();
  }

  async recordUpdateOutcome(event: UpdateOutcomeEvent): Promise<void> {
    if (this.stopped || !isUpdateOutcomeEvent(event)) return;
    const gen = this.activeGeneration();
    if (gen === null) return;
    const queued = await this.note(() => [...this.firstRunIntents(), this.intent({ kind: "each", event })], gen);
    if (queued) void this.flush();
  }

  private async note(
    make: () => Intent[] | Promise<Intent[]>,
    expectedGen: string,
    atCutoff = false,
  ): Promise<boolean> {
    if (this.stopped) return false;
    const intents = atCutoff || this.mayCount() ? await make() : [];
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
      ...(this.installGuide && firstRun.length > 0
        ? this.wanted("install_source", { kind: "once", event: { type: "install_source", guide: this.installGuide } })
        : []),
    ];
  }

  private planIntents(plan?: InstallSourcePlan | null): Intent[] {
    if (this.state && this.state.firstRunAtMs === undefined && this.state.recorded.first_run) return [];
    const resolved = plan === undefined ? connectedPlan(this.options.stellaDataDirPath) : plan;
    if (!resolved) return [];
    if (resolved === "gemini") {
      const google = googleTierHere(this.options.stellaDataDirPath);
      if (!google.ready) return [];
      return this.wanted(`plan_connected:${resolved}`, {
        kind: "new-install-once",
        event: { type: "plan_connected", plan: resolved, googleTier: google.tier },
      });
    }
    return this.wanted(`plan_connected:${resolved}`, { kind: "new-install-once", event: { type: "plan_connected", plan: resolved } });
  }

  private signedInIntents(): Intent[] {
    if (!this.options.hasAccount()) return [];
    if (this.state && this.state.firstRunAtMs === undefined && this.state.recorded.first_run) return [];
    return this.wanted("signed_in", { kind: "new-install-once", event: { type: "signed_in" } });
  }

  private signInStartedIntents(from: SignInFrom): Intent[] {
    if (this.state && this.state.firstRunAtMs === undefined && this.state.recorded.first_run) return [];
    if (this.state?.recorded.signed_in) return [];
    return this.wanted(`signin_started:${from}`, {
      kind: "new-install-once",
      event: { type: "signin_started", from },
    });
  }

  private onFirstDay(): boolean {
    const state = this.state;
    return !state || (state.firstRunAtMs !== undefined && Date.now() - state.firstRunAtMs <= DAY_MS);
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
        if (state?.recorded.plan_started || (!plan && state?.billingUnpaidAccounts?.includes(request.account))) return [];
        return [this.intent({ kind: "billing", account: request.account, plan })];
      }
      case "starter_tap":
        return isStarterTap(request.starter) && this.onFirstDay()
          ? this.wanted(`starter_tap:${request.starter}`, { kind: "first-day-once", event: { type: "starter_tap", starter: request.starter } })
          : [];
      case "personal_setup":
        return isPersonalSetupStep(request.step) && isPersonalSetupCountEngine(request.ai)
          ? this.wanted(`personal_setup:${request.step}`, {
              kind: "once",
              event: { type: "personal_setup", step: request.step, ai: request.ai },
            })
          : [];
      case "next_step":
        return isNextStepAction(request.action) && this.onFirstDay()
          ? [this.intent({ kind: "next-step", action: request.action })]
          : [];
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
            {
              kind: "turn-error",
              errorKind: request.kind,
              ...(cause ? { cause } : {}),
              engine: await this.engine(),
              ...(request.kind === "gemini-usage-limit"
                ? { googleTier: googleTierHere(this.options.stellaDataDirPath).tier }
                : {}),
            },
            Boolean(cause),
          ),
        ];
      }
      default:
        return [];
    }
  }

  private async discardIfOff(): Promise<void> {
    if (!this.available() || this.consent() !== "off") return;
    if (!this.offSeen) {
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
    if (gen === null) {
      await this.discardIfOff();
      return await this.closeCutoffIfSent();
    }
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
        ...this.hardwareIntents(),
        ...(dayDone ? [] : [this.intent({ kind: "active-day", event: { type: "active_day", ...linuxSession(), ...engine } })]),
      ];
    }, gen).catch(() => false);
    if (!this.stopped) await this.flush();
  }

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
        this.unspooled = [];
        await Promise.all(names.map((name) => unlink(path.join(this.spoolDir, name)).catch(() => undefined)));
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
          continue;
        }
        try {
          const parsed: unknown = JSON.parse(text);
          files.push({ name, intents: Array.isArray(parsed) ? parsed.filter(isIntent) : [] });
        } catch {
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
        if ((intent.gen ?? "") !== gen) continue;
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

  async flush(): Promise<void> {
    if (this.stopped || this.sending || !this.active()) return;
    const currentPlatform = platform();
    if (!currentPlatform) return;
    this.sending = true;
    let release: string | undefined;
    let again = false;
    try {
      await this.merge();
      const later = new Set<string>();
      while (this.active()) {
        const gen = this.generation();
        const state = await this.serial(() => this.load());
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
      else void this.closeCutoffIfSent();
    }
  }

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

  private async deliver(
    batch: AnonymousCountsBatch,
    gen: string,
  ): Promise<"retry" | { done: Set<string>; keep: Set<string> }> {
    const ids = batch.events.map((item) => item.eventId);
    const later = new Set(
      batch.events.filter((item) => ANONYMOUS_COUNT_LATER_EVENTS.has(item.event.type)).map((item) => item.eventId),
    );
    const answered = (result: SendResult & { outcome: "sent" }, sentIds: string[]) => {
      const stored = result.stored ?? new Set(sentIds);
      const refused = [...result.rejected].filter((id) => !later.has(id));
      const done = new Set([...stored, ...refused].filter((id) => ids.includes(id)));
      return { done, keep: new Set(ids.filter((id) => !done.has(id))) };
    };
    let result = await this.send(batch, gen);
    if (result.outcome === "retry") return "retry";
    if (result.outcome === "sent") {
      const first = result;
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

    const asOlder = withOlderValues(batch);
    if (asOlder) result = await this.send(asOlder, gen);
    if (result.outcome === "retry") return "retry";
    if (result.outcome === "sent") return answered(result, ids);
    const sent = asOlder ?? batch;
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
        const age = await stat(this.statePath).then((info) => Date.now() - info.mtimeMs, () => null);
        if (age === null || age < SETTLE_MS) throw new CountsUnavailable("counts file not settled");
        damaged = true;
      }
    }
    const identity = await ensureInstallIdentity(this.options.stellaDataDirPath);
    if (!identity) throw new CountsUnavailable("install id unavailable");
    if (damaged) {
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
      ...(parsed?.nextSteps && typeof parsed.nextSteps === "object"
        ? {
            nextSteps: Object.fromEntries(
              Object.entries(parsed.nextSteps).filter(([action, n]) => isNextStepAction(action) && typeof n === "number"),
            ),
          }
        : {}),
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
    if (!parsed || parsed.installId !== state.installId) await this.save(state);
    else this.state = state;
    return state;
  }

  private async save(state: CountsState): Promise<void> {
    if (this.stopped) return;
    await writeDurable(this.statePath, JSON.stringify(state));
    this.state = state;
  }
}
