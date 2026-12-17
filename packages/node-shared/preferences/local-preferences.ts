import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";
import {
  ensurePrivateDirSync,
  writePrivateFileSync,
} from "../shared/private-fs.js";
import { telemetryOptInRequiredHere } from "./telemetry-opt-in-region.js";
import type { WakeWordAction } from "@stella/contracts/desktop/desktop-types";
import {
  coerceRealtimeVoiceProvider,
  type RealtimeVoicePreferences,
  type RealtimeVoiceSelections,
  type RealtimeVoiceUnderlyingProvider,
} from "@stella/contracts/local-preferences";
import {
  coerceAgentRuntimeEngine,
  splitPlanSpeed,
  DEFAULT_CODEX_MODEL,
  DEFAULT_CODEX_SERVICE_TIER,
  type AgentRuntimeEngine,
  type CodexServiceTier,
} from "@stella/contracts/agent-engine";
import {
  CHATGPT_MODEL_GENERATION,
  chatGptModelSuccessor,
} from "@stella/contracts/engine-model-catalog";
import {
  DEFAULT_REASONING_EFFORT,
  normalizeReasoningEffortLevel,
  parseReasoningEffortLevel,
  type ReasoningEffortLevel,
} from "@stella/contracts/reasoning-effort";
import { isRetiredStellaModel } from "@stella/contracts/stella-api";
import { backgroundUpkeepChoiceOf, type BackgroundUpkeepChoice } from "@stella/contracts/upkeep";
import {
  DEFAULT_MESSAGE_SOUND,
  normalizeMessageSound,
  type MessageSound,
  type MessageSoundPreferences,
} from "@stella/contracts/message-sound";
import { sleepSync } from "../shared/sleep-sync";
import { tryHoldKernelLock } from "../shared/kernel-lock.js";

type AgentEngine = AgentRuntimeEngine;
export const DEFAULT_CLAUDE_CODE_MODEL = "default";
export type ReasoningEffort = ReasoningEffortLevel;
export type ImageGenerationProvider =
  | "stella"
  | "openai"
  | "openrouter"
  | "fal";

export type ImageGenerationPreferences = {
  provider: ImageGenerationProvider;
  model?: string;
};

export type { WakeWordAction };

export type {
  RealtimeVoiceUnderlyingProvider,
  RealtimeVoicePreferences,
} from "@stella/contracts/local-preferences";

export type LocalPreferences = {
  defaultModels: Record<string, string>;
  modelOverrides: Record<string, string>;
  assistantPropagatedAgents: string[];
  reasoningEfforts: Record<string, ReasoningEffort>;
  stellaConversationModelOverrides: Record<string, string>;
  stellaConversationReasoningEfforts: Record<string, ReasoningEffort>;
  agentRuntimeEngine: AgentEngine;
  claudeCodeFastMode: boolean;
  codexModel: string;
  codexModelExplicit: boolean;
  modelRevision: number;
  modelChangedAt: number;
  chatGptModelGeneration: number;
  codexReasoningEffort: ReasoningEffort;
  codexServiceTier: CodexServiceTier;
  claudeCodeModel: string;
  claudeCodeReasoningEffort: ReasoningEffort;
  maxAgentConcurrency: number;
  imageGeneration: ImageGenerationPreferences;
  realtimeVoice: RealtimeVoicePreferences;
  memoryEnabled: boolean;
  memoryChoice: boolean | null;
  dictationShortcut: string;
  voiceRtcShortcut: string;
  preventComputerSleep: boolean;
  lockedComputerUseEnabled: boolean;
  messageSoundEnabled: boolean;
  messageSoundChoice: MessageSound | null;
  dictationSoundEffectsEnabled: boolean;
  telemetryEnabled: boolean;
  telemetryAccountOffPending: boolean;
  anonymousCountsEnabled: boolean | null;
  telemetryOptIn: TelemetryOptIn | null;
  telemetryAccountHeld: boolean;
  readAloudEnabled: boolean;
  companionEnabled: boolean;
  companionAnchor: { x: number; y: number } | null;
  chronicleEnabled: boolean;
  chroniclePendingEnable: boolean;
  wakeWordEnabled: boolean;
  wakeWordAction: WakeWordAction;
  onboardingCompleted: boolean;
  wakeWordThreshold: number;
  promptPresetSelections: Record<string, string>;
  userAskNotifications: boolean;
  backgroundUpkeep: BackgroundUpkeepChoice | null;
  backgroundUpkeepOwner: string | null;
};

export type LocalModelPreferencesSnapshot = Pick<
  LocalPreferences,
  | "defaultModels"
  | "modelOverrides"
  | "assistantPropagatedAgents"
  | "reasoningEfforts"
  | "stellaConversationModelOverrides"
  | "stellaConversationReasoningEfforts"
  | "agentRuntimeEngine"
  | "claudeCodeFastMode"
  | "codexModel"
  | "codexModelExplicit"
  | "codexReasoningEffort"
  | "codexServiceTier"
  | "claudeCodeModel"
  | "claudeCodeReasoningEffort"
  | "maxAgentConcurrency"
  | "imageGeneration"
  | "realtimeVoice"
  | "memoryEnabled"
  | "memoryChoice"
  | "modelRevision"
  | "modelChangedAt"
>;

const DEFAULT_MAX_AGENT_CONCURRENCY = 24;
const MAX_AGENT_CONCURRENCY_CEILING = 48;

const DEFAULT_PREFERENCES: LocalPreferences = {
  defaultModels: {},
  modelOverrides: {},
  assistantPropagatedAgents: [],
  reasoningEfforts: {},
  stellaConversationModelOverrides: {},
  stellaConversationReasoningEfforts: {},
  agentRuntimeEngine: "default",
  claudeCodeFastMode: false,
  codexModel: DEFAULT_CODEX_MODEL,
  codexModelExplicit: false,
  modelRevision: 0,
  modelChangedAt: 0,
  chatGptModelGeneration: CHATGPT_MODEL_GENERATION,
  codexReasoningEffort: DEFAULT_REASONING_EFFORT,
  codexServiceTier: DEFAULT_CODEX_SERVICE_TIER,
  claudeCodeModel: DEFAULT_CLAUDE_CODE_MODEL,
  claudeCodeReasoningEffort: DEFAULT_REASONING_EFFORT,
  maxAgentConcurrency: DEFAULT_MAX_AGENT_CONCURRENCY,
  imageGeneration: { provider: "stella" },
  realtimeVoice: { provider: "stella" },
  memoryEnabled: true,
  memoryChoice: null,
  dictationShortcut: "Alt",
  voiceRtcShortcut: "CommandOrControl+Shift+D",
  preventComputerSleep: false,
  lockedComputerUseEnabled: false,
  messageSoundEnabled: true,
  messageSoundChoice: null,
  dictationSoundEffectsEnabled: true,
  telemetryEnabled: true,
  telemetryAccountOffPending: false,
  anonymousCountsEnabled: null,
  telemetryOptIn: null,
  telemetryAccountHeld: false,
  wakeWordEnabled: false,
  wakeWordAction: "voice",
  onboardingCompleted: false,
  wakeWordThreshold: 0.6,
  readAloudEnabled: false,
  companionEnabled: false,
  companionAnchor: null,
  chronicleEnabled: false,
  chroniclePendingEnable: false,
  promptPresetSelections: {},
  userAskNotifications: true,
  backgroundUpkeep: null,
  backgroundUpkeepOwner: null,
};

const normalizeUserAskNotifications = (
  parsed: Partial<LocalPreferences> & {
    userAskEscalationPolicy?: { ceiling?: unknown };
  },
): boolean => {
  if (typeof parsed.userAskNotifications === "boolean") {
    return parsed.userAskNotifications;
  }
  const ceiling = parsed.userAskEscalationPolicy?.ceiling;
  return !(typeof ceiling === "number" && ceiling < 2);
};

const normalizePromptPresetSelections = (
  value: unknown,
): Record<string, string> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [agentId, presetId] of Object.entries(value)) {
    if (typeof presetId !== "string") continue;
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(presetId) || presetId === "default")
      continue;
    if (!/^[a-z0-9_-]{1,64}$/.test(agentId)) continue;
    out[agentId] = presetId;
  }
  return out;
};

const LEGACY_STELLA_DEFAULT_MODEL = "stella/default";
const RETIRED_MODEL_PROVIDERS = new Set([
  "google-antigravity",
  "google-gemini-cli",
  "groq",
  "mistral",
  "fal",
]);
const RETIRED_OPENAI_CODEX_MODELS = new Set([
  "gpt-5.1",
  "gpt-5.1-codex-max",
  "gpt-5.1-codex-mini",
  "gpt-5.2",
  "gpt-5.2-codex",
  "gpt-5.3-codex",
]);

const prefsPath = (stellaDataDir: string) =>
  path.join(stellaDataDir, "preferences.json");

const chatGptModelGenerationOf = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;

const upgradeChatGptRoutes = (
  map: Record<string, string>,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(map).map(([agentType, model]) => [
      agentType,
      model.startsWith("chatgpt/")
        ? `chatgpt/${chatGptModelSuccessor(model.slice("chatgpt/".length))}`
        : model,
    ]),
  );

const normalizeCurrentPreferences = (
  parsed: Partial<LocalPreferences>,
): LocalPreferences => ({
  ...DEFAULT_PREFERENCES,
  defaultModels: normalizeModelPreferenceMap(parsed.defaultModels),
  modelOverrides: normalizeModelPreferenceMap(parsed.modelOverrides),
  assistantPropagatedAgents: normalizeAssistantPropagatedAgents(
    parsed.assistantPropagatedAgents,
  ),
  reasoningEfforts: normalizeReasoningEfforts(parsed.reasoningEfforts),
  stellaConversationModelOverrides: normalizeModelPreferenceMap(
    parsed.stellaConversationModelOverrides,
  ),
  stellaConversationReasoningEfforts: normalizeReasoningEfforts(
    parsed.stellaConversationReasoningEfforts,
  ),
  agentRuntimeEngine: normalizeEngine(parsed.agentRuntimeEngine),
  claudeCodeFastMode: parsed.claudeCodeFastMode === true,
  codexModel: normalizeCodexModel(parsed.codexModel),
  codexModelExplicit: parsed.codexModelExplicit === true,
  modelRevision:
    typeof parsed.modelRevision === "number" && Number.isSafeInteger(parsed.modelRevision) && parsed.modelRevision > 0
      ? parsed.modelRevision
      : 0,
  modelChangedAt:
    typeof parsed.modelChangedAt === "number" && Number.isSafeInteger(parsed.modelChangedAt) && parsed.modelChangedAt > 0
      ? parsed.modelChangedAt
      : 0,
  chatGptModelGeneration: chatGptModelGenerationOf(parsed.chatGptModelGeneration),
  codexReasoningEffort: normalizeReasoningEffort(parsed.codexReasoningEffort),
  codexServiceTier: normalizeCodexServiceTier(parsed.codexServiceTier),
  claudeCodeModel: normalizeClaudeCodeModel(parsed.claudeCodeModel),
  claudeCodeReasoningEffort: normalizeReasoningEffort(
    parsed.claudeCodeReasoningEffort,
  ),
  maxAgentConcurrency: normalizeConcurrency(parsed.maxAgentConcurrency),
  imageGeneration: normalizeImageGenerationPreferences(parsed.imageGeneration),
  realtimeVoice: normalizeRealtimeVoicePreferences(parsed.realtimeVoice),
  memoryEnabled: parsed.memoryEnabled !== false,
  memoryChoice:
    typeof parsed.memoryChoice === "boolean" ? parsed.memoryChoice : null,
  dictationShortcut:
    typeof parsed.dictationShortcut === "string"
      ? parsed.dictationShortcut
      : DEFAULT_PREFERENCES.dictationShortcut,
  voiceRtcShortcut:
    typeof parsed.voiceRtcShortcut === "string"
      ? parsed.voiceRtcShortcut
      : DEFAULT_PREFERENCES.voiceRtcShortcut,
  preventComputerSleep: parsed.preventComputerSleep === true,
  lockedComputerUseEnabled: parsed.lockedComputerUseEnabled === true,
  messageSoundEnabled:
    (parsed.messageSoundEnabled ??
      (parsed as { soundNotificationsEnabled?: unknown }).soundNotificationsEnabled) !== false,
  messageSoundChoice:
    parsed.messageSoundChoice == null
      ? null
      : normalizeMessageSound(parsed.messageSoundChoice),
  dictationSoundEffectsEnabled: parsed.dictationSoundEffectsEnabled !== false,
  telemetryEnabled: parsed.telemetryEnabled !== false,
  telemetryAccountOffPending: parsed.telemetryAccountOffPending === true,
  anonymousCountsEnabled:
    typeof parsed.anonymousCountsEnabled === "boolean"
      ? parsed.anonymousCountsEnabled
      : null,
  telemetryOptIn:
    parsed.telemetryOptIn === "pending" || parsed.telemetryOptIn === "granted" || parsed.telemetryOptIn === "declined"
      ? parsed.telemetryOptIn
      : null,
  telemetryAccountHeld: parsed.telemetryAccountHeld === true,
  wakeWordEnabled:
    typeof parsed.wakeWordEnabled === "boolean"
      ? parsed.wakeWordEnabled
      : DEFAULT_PREFERENCES.wakeWordEnabled,
  wakeWordAction: parsed.wakeWordAction === "dictate" ? "dictate" : DEFAULT_PREFERENCES.wakeWordAction,
  onboardingCompleted: parsed.onboardingCompleted === true,
  wakeWordThreshold:
    typeof parsed.wakeWordThreshold === "number" &&
    Number.isFinite(parsed.wakeWordThreshold) &&
    parsed.wakeWordThreshold > 0 &&
    parsed.wakeWordThreshold <= 1
      ? parsed.wakeWordThreshold
      : DEFAULT_PREFERENCES.wakeWordThreshold,
  readAloudEnabled: parsed.readAloudEnabled === true,
  companionEnabled: parsed.companionEnabled === true,
  companionAnchor: normalizeCompanionAnchor(parsed.companionAnchor),
  chronicleEnabled: parsed.chronicleEnabled === true,
  chroniclePendingEnable:
    parsed.chronicleEnabled !== true && parsed.chroniclePendingEnable === true,
  promptPresetSelections: normalizePromptPresetSelections(
    parsed.promptPresetSelections,
  ),
  userAskNotifications: normalizeUserAskNotifications(parsed),
  backgroundUpkeep: backgroundUpkeepChoiceOf(parsed.backgroundUpkeep),
  backgroundUpkeepOwner:
    typeof parsed.backgroundUpkeepOwner === "string" && parsed.backgroundUpkeepOwner ? parsed.backgroundUpkeepOwner : null,
});

const normalizeStoredPreferences = (
  parsed: Partial<LocalPreferences>,
): LocalPreferences => {
  const prefs = normalizeCurrentPreferences(parsed);
  if (chatGptModelGenerationOf(parsed.chatGptModelGeneration) >= CHATGPT_MODEL_GENERATION) {
    return prefs;
  }
  return {
    ...prefs,
    defaultModels: upgradeChatGptRoutes(prefs.defaultModels),
    modelOverrides: upgradeChatGptRoutes(prefs.modelOverrides),
    codexModel: chatGptModelSuccessor(prefs.codexModel),
    chatGptModelGeneration: CHATGPT_MODEL_GENERATION,
  };
};

/**
 * Linux stamps mtime from a coarse clock, so two writes a few ms apart can share
 * it. Like git's "racily clean" index entries, an entry is trusted only when it
 * was observed more than `RACY_WINDOW_MS` after the file's mtime.
 */
type FileKey = {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly ino: number;
};

type CacheEntry = {
  readonly prefs: LocalPreferences;
  readonly key: FileKey | null;
  readonly observedAtMs: number;
};

const RACY_WINDOW_MS = 2_000;

const isTrustedHit = (
  entry: CacheEntry | null,
  key: FileKey,
): entry is CacheEntry =>
  entry !== null &&
  sameFileKey(entry.key, key) &&
  entry.observedAtMs - key.mtimeMs > RACY_WINDOW_MS;

const fileKeyOf = (filePath: string, stat: fs.Stats): FileKey => ({
  filePath,
  mtimeMs: stat.mtimeMs,
  size: stat.size,
  ino: stat.ino,
});

const sameFileKey = (a: FileKey | null, b: FileKey): boolean =>
  a !== null &&
  a.filePath === b.filePath &&
  a.mtimeMs === b.mtimeMs &&
  a.size === b.size &&
  a.ino === b.ino;

export type PreferencesPatch = Partial<LocalPreferences>;
export type PreferencesUpdate =
  | PreferencesPatch
  | ((current: LocalPreferences) => PreferencesPatch | null);

class UnreadablePreferencesError extends Error {}

const LOCK_WAIT_MS = 2_000;
const LOCK_POLL_MS = 5;
const UNREADABLE_RETRIES = 3;

class PreferencesBusyError extends Error {}

const LEGACY_OWNER_CHECK_MS = 250;

/** Whether a process has `file` open: Linux /proc fd links, macOS lsof; null where neither answers. */
const openedByAnyProcess = (file: string): boolean | null => {
  if (process.platform === "linux") {
    let pids: string[];
    try { pids = fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p)); } catch { return null; }
    for (const pid of pids) {
      let fds: string[];
      try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
      for (const fd of fds) {
        try { if (fs.readlinkSync(`/proc/${pid}/fd/${fd}`) === file) return true; } catch {}
      }
    }
    return false;
  }
  if (process.platform === "darwin") {
    const found = spawnSync("/usr/sbin/lsof", ["-t", "--", file], { encoding: "utf8", timeout: 2_000 });
    if (found.error || (found.status !== 0 && found.status !== 1)) return null;
    return found.stdout.trim().length > 0;
  }
  return null;
};

/**
 * The `<prefs>.lock` file Stella builds before the kernel lock create exclusively and keep open while they update the
 * preferences (and delete after 2 s of waiting). Held inside the kernel lock, so those processes and these exclude
 * each other. A file naming a pid was left by a holder of the kernel lock we now hold, so its holder is gone; an empty
 * one belongs to an older build's process and is waited for while any process has it open (on Windows, which can't
 * tell, for that build's own 2 s). Those builds still take the file after 2 s, so a holder that finds it taken reads and
 * merges again before it writes.
 */
const holdLegacyLock = (lockPath: string, deadline: number): number => {
  let checkedAt = -Infinity;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeSync(fd, String(process.pid));
      return fd;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const now = performance.now();
    if (now - checkedAt >= LEGACY_OWNER_CHECK_MS) {
      checkedAt = now;
      let stale = false;
      try {
        if (fs.readFileSync(lockPath, "utf8").trim()) stale = true;
        else {
          const open = openedByAnyProcess(fs.realpathSync(lockPath));
          stale = open === null ? Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_WAIT_MS : !open;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        continue;
      }
      if (stale) {
        fs.rmSync(lockPath, { force: true });
        continue;
      }
    }
    if (now >= deadline) {
      throw new PreferencesBusyError(`${lockPath} stayed held by another live Stella process for ${LOCK_WAIT_MS} ms; this change was not saved.`);
    }
    sleepSync(LOCK_POLL_MS);
  }
};

class LegacyLockTaken extends Error {}

const withFileLock = <A>(filePath: string, run: (stillHeld: () => void) => A): A => {
  const deadline = performance.now() + LOCK_WAIT_MS;
  const lockPath = `${filePath}.lock`;
  let hold = tryHoldKernelLock(lockPath);
  while (!hold) {
    if (performance.now() >= deadline) {
      throw new PreferencesBusyError(`${filePath} stayed locked by another live Stella process for ${LOCK_WAIT_MS} ms; this change was not saved.`);
    }
    sleepSync(LOCK_POLL_MS);
    hold = tryHoldKernelLock(lockPath);
  }
  try {
    for (;;) {
      const legacy = holdLegacyLock(lockPath, deadline);
      const ours = fs.fstatSync(legacy).ino;
      const held = () => { try { return fs.statSync(lockPath).ino === ours; } catch { return false; } };
      try {
        return run(() => { if (!held()) throw new LegacyLockTaken(); });
      } catch (error) {
        if (!(error instanceof LegacyLockTaken)) throw error;
      } finally {
        fs.closeSync(legacy);
        if (held()) fs.rmSync(lockPath, { force: true });
      }
    }
  } finally {
    hold.release();
  }
};

const readEntry = (filePath: string): CacheEntry | null => {
  const observedAtMs = Date.now();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new UnreadablePreferencesError(String(error));
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return {
      prefs: normalizeStoredPreferences(parsed as Partial<LocalPreferences>),
      key: fileKeyOf(filePath, stat),
      observedAtMs,
    };
  } catch (error) {
    throw new UnreadablePreferencesError(String(error));
  }
};

const writeAtomicSync = (filePath: string, prefs: LocalPreferences) => {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) ensurePrivateDirSync(dir);
  const tmpPath = `${filePath}.${process.pid}.${Math.random()
    .toString(36)
    .slice(2)}.tmp`;
  writePrivateFileSync(tmpPath, JSON.stringify(prefs, null, 2));
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
};

let cachedPrefs: CacheEntry | null = null;
let lastGoodPrefs: LocalPreferences | null = null;

export const PREFERENCES_OVERLAY_ENV = "STELLA_PREFERENCES_OVERLAY";

let overlayCache: { raw: string; overlay: Partial<LocalPreferences> | null } | null = null;
const preferencesOverlay = (): Partial<LocalPreferences> | null => {
  const raw = process.env[PREFERENCES_OVERLAY_ENV]?.trim() ?? "";
  if (overlayCache?.raw === raw) return overlayCache.overlay;
  let overlay: Partial<LocalPreferences> | null = null;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const known = Object.entries(parsed).filter(([key]) => Object.hasOwn(DEFAULT_PREFERENCES, key));
        if (known.length > 0) overlay = Object.fromEntries(known) as Partial<LocalPreferences>;
      }
    } catch {
      console.warn(`[preferences] ${PREFERENCES_OVERLAY_ENV} isn't a JSON object; it's ignored.`);
    }
  }
  overlayCache = { raw, overlay };
  return overlay;
};

const overlaid = new WeakMap<LocalPreferences, LocalPreferences>();
const withOverlay = (prefs: LocalPreferences): LocalPreferences => {
  const overlay = preferencesOverlay();
  if (!overlay) return prefs;
  let result = overlaid.get(prefs);
  if (!result) {
    result = normalizeStoredPreferences({ ...prefs, ...overlay });
    overlaid.set(prefs, result);
  }
  return result;
};

export const loadLocalPreferences = (
  stellaDataDir: string,
): LocalPreferences => {
  const filePath = prefsPath(stellaDataDir);
  let loaded: CacheEntry | null | "unreadable";
  try {
    const stat = fs.statSync(filePath);
    if (isTrustedHit(cachedPrefs, fileKeyOf(filePath, stat))) {
      loaded = cachedPrefs;
    } else {
      loaded = readEntry(filePath);
    }
  } catch (error) {
    loaded =
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? null
        : "unreadable";
  }
  if (loaded === "unreadable") {
    return withOverlay(lastGoodPrefs ? { ...lastGoodPrefs } : { ...DEFAULT_PREFERENCES });
  }
  if (loaded === null) {
    return withOverlay({ ...DEFAULT_PREFERENCES });
  }
  if (loaded !== cachedPrefs) {
    cachedPrefs = loaded;
    lastGoodPrefs = loaded.prefs;
  }
  return withOverlay(loaded.prefs);
};

export const updateLocalPreferences = (
  stellaDataDir: string,
  change: PreferencesUpdate,
): LocalPreferences => {
  const filePath = prefsPath(stellaDataDir);
  const good = lastGoodPrefs;
  const written = withFileLock(filePath, (stillHeld): CacheEntry | null => {
    let current: LocalPreferences | null = null;
    for (let attempt = 0; current === null; attempt += 1) {
      try {
        current = readEntry(filePath)?.prefs ?? {
          ...DEFAULT_PREFERENCES,
        };
      } catch (error) {
        if (!(error instanceof UnreadablePreferencesError)) throw error;
        if (attempt + 1 < UNREADABLE_RETRIES) {
          sleepSync(20);
          continue;
        }
        const asidePath = `${filePath}.unreadable-${Date.now()}`;
        fs.renameSync(filePath, asidePath);
        console.warn(
          `[preferences] ${filePath} was unreadable (${error.message}); moved it to ${asidePath}.`,
        );
        current = good ? { ...good } : { ...DEFAULT_PREFERENCES };
      }
    }
    const patch = typeof change === "function" ? change(current) : change;
    if (patch === null) return null;
    const merged: Partial<LocalPreferences> = { ...current, ...patch };
    const saved: Partial<LocalPreferences> = current;
    for (const key of Object.keys(preferencesOverlay() ?? {}) as (keyof LocalPreferences)[]) {
      (merged as Record<string, unknown>)[key] = saved[key];
    }
    const prefs = normalizeStoredPreferences(merged);
    stillHeld();
    writeAtomicSync(filePath, prefs);
    return {
      prefs,
      key: fileKeyOf(filePath, fs.statSync(filePath)),
      observedAtMs: Date.now(),
    };
  });
  if (written === null) return loadLocalPreferences(stellaDataDir);
  cachedPrefs = written;
  lastGoodPrefs = written.prefs;
  return withOverlay(written.prefs);
};

export const getModelOverride = (
  stellaDataDir: string,
  agentType: string,
): string | undefined => {
  const prefs = loadLocalPreferences(stellaDataDir);
  return prefs.modelOverrides[agentType];
};

export const getReasoningEffort = (
  stellaDataDir: string,
  agentType: string,
): ReasoningEffort => {
  const prefs = loadLocalPreferences(stellaDataDir);
  const own = parseReasoningEffortLevel(prefs.reasoningEfforts[agentType]);
  if (own) return own;
  if (prefs.agentRuntimeEngine === "claude_code_local") return prefs.claudeCodeReasoningEffort;
  if (prefs.agentRuntimeEngine === "codex_cli") return prefs.codexReasoningEffort;
  return DEFAULT_REASONING_EFFORT;
};

export const getAgentRuntimeEngine = (stellaDataDir: string): AgentEngine => {
  return loadLocalPreferences(stellaDataDir).agentRuntimeEngine;
};

export const getImageGenerationPreferences = (
  stellaDataDir: string,
): ImageGenerationPreferences => {
  return normalizeImageGenerationPreferences(
    loadLocalPreferences(stellaDataDir).imageGeneration,
  );
};

export const getRealtimeVoicePreferences = (
  stellaDataDir: string,
): RealtimeVoicePreferences => {
  return normalizeRealtimeVoicePreferences(
    loadLocalPreferences(stellaDataDir).realtimeVoice,
  );
};

const modelPreferencesOf = (
  prefs: LocalPreferences,
): LocalModelPreferencesSnapshot => {
  return {
    defaultModels: { ...prefs.defaultModels },
    modelOverrides: { ...prefs.modelOverrides },
    assistantPropagatedAgents: [...prefs.assistantPropagatedAgents],
    reasoningEfforts: { ...prefs.reasoningEfforts },
    stellaConversationModelOverrides: {
      ...prefs.stellaConversationModelOverrides,
    },
    stellaConversationReasoningEfforts: {
      ...prefs.stellaConversationReasoningEfforts,
    },
    agentRuntimeEngine: prefs.agentRuntimeEngine,
    claudeCodeFastMode: prefs.claudeCodeFastMode,
    codexModel: prefs.codexModel,
    codexModelExplicit: prefs.codexModelExplicit,
    modelRevision: prefs.modelRevision,
    modelChangedAt: prefs.modelChangedAt,
    codexReasoningEffort: prefs.codexReasoningEffort,
    codexServiceTier: prefs.codexServiceTier,
    claudeCodeModel: prefs.claudeCodeModel,
    claudeCodeReasoningEffort: prefs.claudeCodeReasoningEffort,
    maxAgentConcurrency: prefs.maxAgentConcurrency,
    imageGeneration: { ...prefs.imageGeneration },
    realtimeVoice: { ...prefs.realtimeVoice },
    memoryEnabled: prefs.memoryEnabled,
    memoryChoice: prefs.memoryChoice,
  };
};

export const getLocalModelPreferences = (
  stellaDataDir: string,
): LocalModelPreferencesSnapshot =>
  modelPreferencesOf(loadLocalPreferences(stellaDataDir));

type ModelPreferencesChange =
  | Partial<LocalModelPreferencesSnapshot>
  | ((current: LocalModelPreferencesSnapshot) => Partial<LocalModelPreferencesSnapshot>);

const MODEL_CHOICE_FIELDS = [
  "agentRuntimeEngine",
  "defaultModels",
  "modelOverrides",
  "reasoningEfforts",
  "stellaConversationModelOverrides",
  "stellaConversationReasoningEfforts",
  "codexModel",
  "codexReasoningEffort",
  "codexServiceTier",
  "claudeCodeFastMode",
  "claudeCodeModel",
  "claudeCodeReasoningEffort",
] as const satisfies ReadonlyArray<keyof LocalModelPreferencesSnapshot>;

const writeModelPreferences = (
  stellaDataDir: string,
  change: ModelPreferencesChange,
  ifRevision?: number,
  changedAt?: number,
): { applied: boolean; preferences: LocalModelPreferencesSnapshot } => {
  let applied = true;
  const written = updateLocalPreferences(stellaDataDir, (prefs) => {
    if (ifRevision !== undefined && prefs.modelRevision !== ifRevision) {
      applied = false;
      return null;
    }
    const patch = typeof change === "function" ? change(modelPreferencesOf(prefs)) : change;
    const next = {
      defaultModels:
        patch.defaultModels === undefined
          ? prefs.defaultModels
          : normalizeModelPreferenceMap(patch.defaultModels),
      modelOverrides:
        patch.modelOverrides === undefined
          ? prefs.modelOverrides
          : normalizeModelPreferenceMap(patch.modelOverrides),
      assistantPropagatedAgents:
        patch.assistantPropagatedAgents === undefined
          ? prefs.assistantPropagatedAgents
          : normalizeAssistantPropagatedAgents(patch.assistantPropagatedAgents),
      reasoningEfforts:
        patch.reasoningEfforts === undefined
          ? prefs.reasoningEfforts
          : normalizeReasoningEfforts(patch.reasoningEfforts),
      stellaConversationModelOverrides:
        patch.stellaConversationModelOverrides === undefined
          ? prefs.stellaConversationModelOverrides
          : normalizeModelPreferenceMap(patch.stellaConversationModelOverrides),
      stellaConversationReasoningEfforts:
        patch.stellaConversationReasoningEfforts === undefined
          ? prefs.stellaConversationReasoningEfforts
          : normalizeReasoningEfforts(patch.stellaConversationReasoningEfforts),
      agentRuntimeEngine:
        patch.agentRuntimeEngine === undefined
          ? prefs.agentRuntimeEngine
          : normalizeEngine(patch.agentRuntimeEngine),
      claudeCodeFastMode:
        patch.claudeCodeFastMode === undefined
          ? prefs.claudeCodeFastMode
          : patch.claudeCodeFastMode === true,
      codexModel:
        patch.codexModel === undefined
          ? prefs.codexModel
          : normalizeCodexModel(patch.codexModel),
      codexModelExplicit:
        patch.codexModelExplicit === undefined
          ? prefs.codexModelExplicit
          : patch.codexModelExplicit === true,
      codexReasoningEffort:
        patch.codexReasoningEffort === undefined
          ? prefs.codexReasoningEffort
          : normalizeReasoningEffort(patch.codexReasoningEffort),
      codexServiceTier:
        patch.codexServiceTier === undefined
          ? prefs.codexServiceTier
          : normalizeCodexServiceTier(patch.codexServiceTier),
      claudeCodeModel:
        patch.claudeCodeModel === undefined
          ? prefs.claudeCodeModel
          : normalizeClaudeCodeModel(patch.claudeCodeModel),
      claudeCodeReasoningEffort:
        patch.claudeCodeReasoningEffort === undefined
          ? prefs.claudeCodeReasoningEffort
          : normalizeReasoningEffort(patch.claudeCodeReasoningEffort),
      maxAgentConcurrency:
        patch.maxAgentConcurrency === undefined
          ? prefs.maxAgentConcurrency
          : normalizeConcurrency(patch.maxAgentConcurrency),
      imageGeneration:
        patch.imageGeneration === undefined
          ? prefs.imageGeneration
          : normalizeImageGenerationPreferences(patch.imageGeneration),
      realtimeVoice:
        patch.realtimeVoice === undefined
          ? prefs.realtimeVoice
          : normalizeRealtimeVoicePreferences(patch.realtimeVoice),
      memoryEnabled:
        patch.memoryEnabled === undefined
          ? prefs.memoryEnabled
          : patch.memoryEnabled !== false,
      memoryChoice:
        patch.memoryChoice === undefined
          ? prefs.memoryChoice
          : typeof patch.memoryChoice === "boolean"
            ? patch.memoryChoice
            : null,
    };
    const before = modelPreferencesOf(prefs);
    const after = modelPreferencesOf({ ...prefs, ...next });
    if (JSON.stringify(after) === JSON.stringify(before)) return next;
    const choiceOf = (snapshot: LocalModelPreferencesSnapshot) => JSON.stringify(MODEL_CHOICE_FIELDS.map((key) => snapshot[key]));
    return {
      ...next,
      modelRevision: prefs.modelRevision + 1,
      modelChangedAt: choiceOf(after) === choiceOf(before) ? prefs.modelChangedAt : (changedAt ?? Date.now()),
    };
  });
  return { applied, preferences: modelPreferencesOf(written) };
};

export const updateLocalModelPreferences = (
  stellaDataDir: string,
  change: ModelPreferencesChange,
): LocalModelPreferencesSnapshot => writeModelPreferences(stellaDataDir, change).preferences;

export const updateLocalModelPreferencesAt = (
  stellaDataDir: string,
  revision: number,
  change: ModelPreferencesChange,
  changedAt?: number,
): { applied: boolean; preferences: LocalModelPreferencesSnapshot } =>
  writeModelPreferences(stellaDataDir, change, revision, changedAt);

export const getPreventComputerSleep = (stellaDataDir: string): boolean => {
  return loadLocalPreferences(stellaDataDir).preventComputerSleep;
};

export const getMessageSoundPreferences = (
  stellaDataDir: string,
): MessageSoundPreferences => {
  const prefs = loadLocalPreferences(stellaDataDir);
  return {
    enabled: prefs.messageSoundEnabled,
    sound: prefs.messageSoundChoice ?? DEFAULT_MESSAGE_SOUND,
  };
};

export type TelemetryOptIn = "pending" | "granted" | "declined";

const optInHeld = (prefs: Pick<LocalPreferences, "telemetryOptIn">): boolean =>
  prefs.telemetryOptIn === "pending" || (prefs.telemetryOptIn === null && telemetryOptInRequiredHere());

export const getTelemetryOptInHeld = (stellaDataDir: string): boolean => {
  try {
    return optInHeld(loadLocalPreferences(stellaDataDir));
  } catch {
    return telemetryOptInRequiredHere();
  }
};

export const getTelemetryEnabled = (stellaDataDir: string): boolean => {
  try {
    const prefs = loadLocalPreferences(stellaDataDir);
    return !optInHeld(prefs) && prefs.telemetryEnabled;
  } catch {
    return !telemetryOptInRequiredHere();
  }
};

export const getAnonymousCountsEnabled = (stellaDataDir: string): boolean => {
  try {
    const prefs = loadLocalPreferences(stellaDataDir);
    return !optInHeld(prefs) && (prefs.anonymousCountsEnabled ?? prefs.telemetryEnabled);
  } catch {
    return false;
  }
};

export const getAnonymousCountsTurnedOff = (stellaDataDir: string): boolean => {
  try {
    return loadLocalPreferences(stellaDataDir).anonymousCountsEnabled === false;
  } catch {
    return false;
  }
};

export const getTelemetryWanted = (stellaDataDir: string): boolean => {
  try {
    const prefs = loadLocalPreferences(stellaDataDir);
    return prefs.telemetryEnabled || (prefs.anonymousCountsEnabled ?? prefs.telemetryEnabled);
  } catch {
    return false;
  }
};

export const setAnonymousCountsEnabled = (
  stellaDataDir: string,
  enabled: boolean,
): boolean => {
  const prefs = updateLocalPreferences(stellaDataDir, (current) =>
    enabled && optInHeld(current)
      ? {
          anonymousCountsEnabled: true,
          telemetryEnabled: false,
          telemetryAccountOffPending: true,
          telemetryAccountHeld: false,
          telemetryOptIn: "granted",
        }
      : { anonymousCountsEnabled: enabled },
  );
  return !optInHeld(prefs) && prefs.anonymousCountsEnabled === true;
};

export const answerTelemetryOptIn = (
  stellaDataDir: string,
  allow: boolean,
): { applied: boolean; restoreAccount: boolean } => {
  let applied = false;
  let restoreAccount = false;
  updateLocalPreferences(stellaDataDir, (current) => {
    if (!optInHeld(current)) return null;
    applied = true;
    restoreAccount = allow && current.telemetryAccountHeld;
    return allow
      ? { telemetryOptIn: "granted", telemetryAccountHeld: false }
      : {
          telemetryOptIn: "declined",
          anonymousCountsEnabled: false,
          telemetryEnabled: false,
          telemetryAccountOffPending: true,
          telemetryAccountHeld: false,
        };
  });
  return { applied, restoreAccount };
};

export const noteTelemetryAccountHeld = (stellaDataDir: string): void => {
  updateLocalPreferences(stellaDataDir, (current) => (optInHeld(current) ? { telemetryAccountHeld: true } : null));
};

export type TelemetryState = {
  enabled: boolean;
  accountOffPending: boolean;
  held?: boolean;
};

export const getTelemetryState = (stellaDataDir: string): TelemetryState => {
  try {
    const prefs = loadLocalPreferences(stellaDataDir);
    const held = optInHeld(prefs);
    return {
      enabled: !held && prefs.telemetryEnabled,
      accountOffPending: prefs.telemetryAccountOffPending,
      held,
    };
  } catch {
    return { enabled: !telemetryOptInRequiredHere(), accountOffPending: false };
  }
};

export const setTelemetryEnabled = (
  stellaDataDir: string,
  enabled: boolean,
  options: { accountOffPending?: boolean; mirrorAccount?: boolean } = {},
): TelemetryState => {
  const accountOffPending = !enabled && options.accountOffPending === true;
  const prefs = updateLocalPreferences(stellaDataDir, (current) =>
    options.mirrorAccount && (optInHeld(current) || (enabled && current.telemetryAccountOffPending))
      ? null
      : {
          telemetryEnabled: enabled,
          telemetryAccountOffPending: accountOffPending,
          ...(enabled && !options.mirrorAccount && optInHeld(current)
            ? { telemetryOptIn: "granted" as const, anonymousCountsEnabled: false, telemetryAccountHeld: false }
            : {}),
        },
  );
  const held = optInHeld(prefs);
  return {
    enabled: !held && prefs.telemetryEnabled,
    accountOffPending: prefs.telemetryAccountOffPending,
    held,
  };
};

export const getDictationSoundEffectsEnabled = (
  stellaDataDir: string,
): boolean => {
  return loadLocalPreferences(stellaDataDir).dictationSoundEffectsEnabled;
};

const normalizeCompanionAnchor = (
  value: unknown,
): { x: number; y: number } | null => {
  if (!value || typeof value !== "object") return null;
  const { x, y } = value as { x?: unknown; y?: unknown };
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    !Number.isFinite(x) ||
    !Number.isFinite(y)
  ) {
    return null;
  }
  return { x: Math.round(x), y: Math.round(y) };
};

export const getCompanionEnabled = (stellaDataDir: string): boolean =>
  loadLocalPreferences(stellaDataDir).companionEnabled;

export const setCompanionEnabled = (
  stellaDataDir: string,
  enabled: boolean,
): void => {
  if (loadLocalPreferences(stellaDataDir).companionEnabled === enabled) return;
  updateLocalPreferences(stellaDataDir, { companionEnabled: enabled });
};

export const getBackgroundUpkeep = (stellaDataDir: string): BackgroundUpkeepChoice | null =>
  loadLocalPreferences(stellaDataDir).backgroundUpkeep;

export const getBackgroundUpkeepOwner = (stellaDataDir: string): string | null =>
  loadLocalPreferences(stellaDataDir).backgroundUpkeepOwner;

export const setBackgroundUpkeep = (
  stellaDataDir: string,
  choice: BackgroundUpkeepChoice | null,
  options: { whenUndecided?: boolean; owner?: string | null } = {},
): BackgroundUpkeepChoice | null =>
  updateLocalPreferences(stellaDataDir, (current) => {
    const owner = options.owner === undefined ? current.backgroundUpkeepOwner : options.owner;
    if (current.backgroundUpkeep === choice && current.backgroundUpkeepOwner === owner) return null;
    if (options.whenUndecided && (current.backgroundUpkeep === "on" || current.backgroundUpkeep === "off")) return null;
    return { backgroundUpkeep: choice, backgroundUpkeepOwner: owner };
  }).backgroundUpkeep;

export const getUserAskNotifications = (stellaDataDir: string): boolean =>
  loadLocalPreferences(stellaDataDir).userAskNotifications;

export const setUserAskNotifications = (
  stellaDataDir: string,
  enabled: boolean,
): void => {
  if (loadLocalPreferences(stellaDataDir).userAskNotifications === enabled) return;
  updateLocalPreferences(stellaDataDir, { userAskNotifications: enabled });
};

export const getCompanionAnchor = (
  stellaDataDir: string,
): { x: number; y: number } | null =>
  loadLocalPreferences(stellaDataDir).companionAnchor;

export const setCompanionAnchor = (
  stellaDataDir: string,
  anchor: { x: number; y: number } | null,
): void => {
  updateLocalPreferences(stellaDataDir, {
    companionAnchor: normalizeCompanionAnchor(anchor),
  });
};

export const getReadAloudEnabled = (stellaDataDir: string): boolean => {
  return loadLocalPreferences(stellaDataDir).readAloudEnabled;
};

export const setReadAloudEnabled = (
  stellaDataDir: string,
  enabled: boolean,
): void => {
  updateLocalPreferences(stellaDataDir, { readAloudEnabled: enabled });
};

export const getPromptPresetSelections = (
  stellaDataDir: string,
): Record<string, string> =>
  normalizePromptPresetSelections(
    loadLocalPreferences(stellaDataDir).promptPresetSelections,
  );

export const getPromptPresetSelection = (
  stellaDataDir: string,
  agentId: string,
): string => getPromptPresetSelections(stellaDataDir)[agentId] ?? "default";

export const setPromptPresetSelection = (
  stellaDataDir: string,
  agentId: string,
  presetId: string,
): void => {
  updateLocalPreferences(stellaDataDir, (prefs) => {
    const selections = {
      ...normalizePromptPresetSelections(prefs.promptPresetSelections),
    };
    if (!presetId || presetId === "default") delete selections[agentId];
    else selections[agentId] = presetId;
    return { promptPresetSelections: selections };
  });
};

export const getOnboardingCompleted = (stellaDataDir: string): boolean =>
  loadLocalPreferences(stellaDataDir).onboardingCompleted;

export const setOnboardingCompleted = (
  stellaDataDir: string,
  completed: boolean,
): void => {
  updateLocalPreferences(stellaDataDir, { onboardingCompleted: completed });
};

const normalizeEngine = (value: unknown): AgentEngine => {
  return coerceAgentRuntimeEngine(value);
};

const normalizeCodexModel = (value: unknown): string => {
  if (typeof value !== "string") return DEFAULT_CODEX_MODEL;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_CODEX_MODEL;
};

const normalizeClaudeCodeModel = (value: unknown): string => {
  if (typeof value !== "string") return DEFAULT_CLAUDE_CODE_MODEL;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_CLAUDE_CODE_MODEL;
};

const normalizeReasoningEffort = (value: unknown): ReasoningEffort =>
  normalizeReasoningEffortLevel(value);

export const normalizeCodexServiceTier = (value: unknown): CodexServiceTier =>
  value === "fast" ? "fast" : DEFAULT_CODEX_SERVICE_TIER;

const normalizeAssistantPropagatedAgents = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
};

const normalizeModelPreferenceMap = (
  value: unknown,
): Record<string, string> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  const normalized: Record<string, string> = {};
  for (const [agentType, model] of Object.entries(value)) {
    const trimmedAgentType = agentType.trim();
    const trimmedModel = typeof model === "string" ? model.trim() : "";
    if (!trimmedAgentType || !trimmedModel) continue;
    if (trimmedModel === LEGACY_STELLA_DEFAULT_MODEL || isRetiredStellaModel(trimmedModel)) continue;
    if (RETIRED_MODEL_PROVIDERS.has(trimmedModel.split("/", 1)[0] ?? "")) {
      continue;
    }
    const [provider, ...modelParts] = trimmedModel.split("/");
    const modelId = modelParts.join("/");
    normalized[trimmedAgentType] =
      provider === "chatgpt" && RETIRED_OPENAI_CODEX_MODELS.has(modelId)
        ? `chatgpt/${DEFAULT_CODEX_MODEL}`
        : trimmedModel;
  }
  return normalized;
};

const normalizeReasoningEfforts = (
  value: unknown,
): Record<string, ReasoningEffort> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  const normalized: Record<string, ReasoningEffort> = {};
  for (const [agentType, effort] of Object.entries(value)) {
    const trimmedAgentType = agentType.trim();
    if (!trimmedAgentType) continue;
    normalized[trimmedAgentType] = normalizeReasoningEffort(effort);
  }
  return normalized;
};

const normalizeConcurrency = (value: unknown): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_MAX_AGENT_CONCURRENCY;
  }
  const rounded = Math.floor(parsed);
  return Math.min(MAX_AGENT_CONCURRENCY_CEILING, rounded);
};

export const normalizeImageGenerationPreferences = (
  value: unknown,
): ImageGenerationPreferences => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { provider: "stella" };
  }
  const record = value as { provider?: unknown; model?: unknown };
  const provider =
    record.provider === "openai" ||
    record.provider === "openrouter" ||
    record.provider === "fal"
      ? record.provider
      : "stella";
  const model =
    typeof record.model === "string" && record.model.trim().length > 0
      ? record.model.trim()
      : undefined;
  return provider === "stella"
    ? { provider }
    : { provider, ...(model ? { model } : {}) };
};

const normalizeRealtimeVoiceSelections = (
  value: unknown,
): RealtimeVoiceSelections | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as {
    muse?: unknown;
    gptlive?: unknown;
    openai?: unknown;
    xai?: unknown;
    stella?: unknown;
  };
  const out: RealtimeVoiceSelections = {};
  if (typeof record.muse === "string" && record.muse.trim().length > 0) {
    out.muse = record.muse.trim();
  }
  if (typeof record.gptlive === "string" && record.gptlive.trim().length > 0) {
    out.gptlive = record.gptlive.trim();
  }
  if (typeof record.openai === "string" && record.openai.trim().length > 0) {
    out.openai = record.openai.trim();
  }
  if (typeof record.xai === "string" && record.xai.trim().length > 0) {
    out.xai = record.xai.trim();
  }
  if (typeof record.stella === "string" && record.stella.trim().length > 0) {
    out.stella = record.stella.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

export const normalizeRealtimeVoicePreferences = (
  value: unknown,
): RealtimeVoicePreferences => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { provider: "stella" };
  }
  const record = value as {
    provider?: unknown;
    model?: unknown;
    voices?: unknown;
    enabled?: unknown;
    readAloudProvider?: unknown;
  };

  const provider = coerceRealtimeVoiceProvider(
    typeof record.provider === "string" ? record.provider : "",
  );
  const model =
    typeof record.model === "string" && record.model.trim().length > 0
      ? record.model.trim()
      : undefined;
  const voices = normalizeRealtimeVoiceSelections(record.voices);
  const enabled =
    typeof record.enabled === "boolean" ? record.enabled : undefined;
  const readAloudProvider =
    record.readAloudProvider === "openai"
      ? "openai"
      : record.readAloudProvider === "stella" ||
          record.readAloudProvider === "gemini"
        ? "stella"
        : undefined;

  const result: RealtimeVoicePreferences = { provider };
  if (provider !== "stella" && model) result.model = model;
  if (voices) result.voices = voices;
  if (enabled !== undefined) result.enabled = enabled;
  if (readAloudProvider) result.readAloudProvider = readAloudProvider;
  return result;
};

export const resolveRealtimeVoiceId = (
  prefs: RealtimeVoicePreferences,
  underlyingProvider: RealtimeVoiceUnderlyingProvider,
  fallback: string,
): string => {
  const stored = prefs.voices?.[underlyingProvider]?.trim();
  return stored && stored.length > 0 ? stored : fallback;
};

const CONVERSATION_AGENT_KEYS = ["orchestrator", "general"] as const;
const REASONING_SUFFIX = /^(.+):(low|medium|high|xhigh|max)$/u;

export const conversationModelPatch = (
  prefs: Pick<
    LocalModelPreferencesSnapshot,
    "modelOverrides" | "stellaConversationModelOverrides" | "reasoningEfforts" | "stellaConversationReasoningEfforts" | "agentRuntimeEngine" | "codexReasoningEffort"
  >,
  pick: string,
): Partial<LocalModelPreferencesSnapshot> => {
  const speed = splitPlanSpeed(pick.trim());
  const suffixed = REASONING_SUFFIX.exec(speed.reference);
  const reference = (suffixed?.[1] ?? speed.reference).trim();
  const effort = suffixed?.[2] as ReasoningEffort | undefined;
  const claudeCode = /^claude-code(?:\/(.+))?$/u.exec(reference);
  const chatGpt = /^(?:codex|codex-cli|chatgpt)\/(.+)$/u.exec(reference);
  const stellaOverrides = { ...prefs.stellaConversationModelOverrides };
  const stellaEfforts = { ...prefs.stellaConversationReasoningEfforts };
  if (claudeCode || chatGpt) {
    if (prefs.agentRuntimeEngine === "default") {
      for (const key of CONVERSATION_AGENT_KEYS) {
        const current = prefs.modelOverrides[key];
        if (current && !current.startsWith("chatgpt/")) stellaOverrides[key] = current;
        else delete stellaOverrides[key];
        const currentEffort = prefs.reasoningEfforts[key];
        if (currentEffort) stellaEfforts[key] = currentEffort;
      }
    }
    const efforts = { ...prefs.reasoningEfforts };
    for (const key of CONVERSATION_AGENT_KEYS) delete efforts[key];
    // Keep both the runtime route and the picker in sync so a speed change made in chat can be undone in the UI.
    if (chatGpt) {
      const codexModel = chatGpt[1]!.trim();
      const route = `chatgpt/${codexModel}`;
      const codexReasoningEffort = effort ?? prefs.codexReasoningEffort;
      return {
        agentRuntimeEngine: "codex_cli",
        codexModel,
        codexModelExplicit: true,
        codexServiceTier: speed.fastMode ? "fast" : "standard",
        codexReasoningEffort,
        reasoningEfforts: { ...efforts, orchestrator: codexReasoningEffort },
        modelOverrides: { ...prefs.modelOverrides, orchestrator: route, general: route },
        stellaConversationModelOverrides: stellaOverrides,
        stellaConversationReasoningEfforts: stellaEfforts,
      };
    }
    return {
      agentRuntimeEngine: "claude_code_local",
      claudeCodeFastMode: speed.fastMode,
      claudeCodeModel: claudeCode?.[1]?.trim() || DEFAULT_CLAUDE_CODE_MODEL,
      reasoningEfforts: efforts,
      stellaConversationModelOverrides: stellaOverrides,
      stellaConversationReasoningEfforts: stellaEfforts,
      ...(effort ? { claudeCodeReasoningEffort: effort } : {}),
    };
  }
  const model = reference;
  const overrides = { ...prefs.modelOverrides };
  const efforts = { ...prefs.reasoningEfforts };
  const stellaDefault = model.toLowerCase() === "stella";
  for (const key of CONVERSATION_AGENT_KEYS) {
    if (stellaDefault) {
      delete overrides[key];
      delete stellaOverrides[key];
    } else {
      overrides[key] = model;
      stellaOverrides[key] = model;
    }
    if (effort) {
      efforts[key] = effort;
      stellaEfforts[key] = effort;
    } else if (prefs.agentRuntimeEngine !== "default" && stellaEfforts[key]) {
      efforts[key] = stellaEfforts[key]!;
    }
  }
  return {
    agentRuntimeEngine: "default",
    modelOverrides: overrides,
    reasoningEfforts: efforts,
    stellaConversationModelOverrides: stellaOverrides,
    stellaConversationReasoningEfforts: stellaEfforts,
  };
};
