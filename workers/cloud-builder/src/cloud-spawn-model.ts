import { supportsClaudeFastMode } from "@stella/contracts/claude-usage-limit";
import { DEFAULT_CODEX_MODEL, splitPlanSpeed, type CloudExecutionSelection } from "@stella/contracts/agent-engine";
import { computerOnlyInCloudMessage, computerOnlyProviderOf, isAccountProviderId } from "@stella/contracts/backend/providers";
import {
  DEFAULT_REASONING_EFFORT,
  normalizeReasoningEffortLevel,
  type ReasoningEffortLevel,
} from "@stella/contracts/reasoning-effort";

const CLOUD_SPAWN_MODEL =
  /^(?:claude(?:-code)?(?:\/(?:[A-Za-z0-9][A-Za-z0-9._-]{0,191}|[A-Za-z0-9][A-Za-z0-9._-]{0,187}\[1m\]))?|codex(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,191})?|stella\/[A-Za-z0-9._:/-]{1,185})(?::(?:low|medium|high|xhigh|max))?$/;

const parseSpeed = (pick: string) => {
  const { reference, fastMode } = splitPlanSpeed(pick);
  return { reference: reference.replace(/^(?:chatgpt|codex-cli)(?=[/:]|$)/u, "codex"), fastMode };
};

export const isValidCloudSpawnModel = (model: string): boolean =>
  CLOUD_SPAWN_MODEL.test(parseSpeed(model).reference);

export const CLOUD_SPAWN_MODEL_HELP =
  'Cloud spawn model must be "claude[/model]" (or "claude-code[/model]"), "codex[/model]" (or "chatgpt[/model]"), a canonical "stella/..." model, or "<provider>/<model>" for a key saved to the account, optionally followed by :low, :medium, :high, :xhigh, or :max. For Claude or Codex, append :fast last to ask for fast mode.';

export const DEFAULT_CLOUD_ANTHROPIC_EXECUTION: CloudExecutionSelection = {
  engine: "anthropic",
  provider: "anthropic",
  model: "claude-sonnet-4-6",
  reasoningEffort: DEFAULT_REASONING_EFFORT,
};

export const DEFAULT_CLOUD_CODEX_EXECUTION: CloudExecutionSelection = {
  engine: "chatgpt",
  provider: "chatgpt",
  model: DEFAULT_CODEX_MODEL,
  reasoningEffort: DEFAULT_REASONING_EFFORT,
};

type SpawnEffort = ReasoningEffortLevel;

const inheritedEffort = (
  inherited: CloudExecutionSelection,
): ReasoningEffortLevel =>
  normalizeReasoningEffortLevel(inherited.reasoningEffort);

// A new agent may inherit the model and effort, never the caller's speed.
export const defaultAgentExecution = (inherited: CloudExecutionSelection): CloudExecutionSelection => {
  if (!inherited.fastMode) return inherited;
  const standard = { ...inherited };
  delete standard.fastMode;
  return standard;
};

export const resolveCloudSpawnExecution = (
  model: string | undefined,
  inherited: CloudExecutionSelection,
): CloudExecutionSelection => {
  const { reference: trimmed, fastMode } = parseSpeed(model?.trim() ?? "");
  if (!trimmed || trimmed === "default") return defaultAgentExecution(inherited);
  const speed = fastMode ? { fastMode: true } : {};
  const computerOnly = computerOnlyProviderOf(trimmed);
  if (computerOnly) throw new Error(computerOnlyInCloudMessage(computerOnly));
  const accountRoute = /^([a-z0-9-]+)\/(.+?)(?::(low|medium|high|xhigh|max))?$/.exec(trimmed);
  if (accountRoute && isAccountProviderId(accountRoute[1])) {
    return {
      engine: "provider",
      provider: accountRoute[1],
      model: accountRoute[2]!,
      reasoningEffort:
        (accountRoute[3] as SpawnEffort | undefined) ?? inheritedEffort(inherited),
    };
  }
  if (!CLOUD_SPAWN_MODEL.test(trimmed)) throw new Error(CLOUD_SPAWN_MODEL_HELP);
  const effortMatch = /:(low|medium|high|xhigh|max)$/.exec(trimmed);
  const reasoningEffort: CloudExecutionSelection["reasoningEffort"] =
    (effortMatch?.[1] as SpawnEffort | undefined) ?? inheritedEffort(inherited);
  const route = (
    effortMatch ? trimmed.slice(0, -effortMatch[0].length) : trimmed
  ).replace(/^claude-code(?=\/|$)/, "claude");
  if (fastMode && (route === "claude" || route.startsWith("claude/")) && !supportsClaudeFastMode(route.slice("claude/".length))) {
    throw new Error("Claude fast mode requires Opus or Fable. Choose one explicitly or omit :fast.");
  }
  if (route === "claude") {
    return { ...DEFAULT_CLOUD_ANTHROPIC_EXECUTION, ...speed, reasoningEffort };
  }
  if (route.startsWith("claude/")) {
    return {
      ...DEFAULT_CLOUD_ANTHROPIC_EXECUTION,
      ...speed,
      model: route.slice("claude/".length),
      reasoningEffort,
    };
  }
  if (route === "codex") {
    return { ...DEFAULT_CLOUD_CODEX_EXECUTION, ...speed, reasoningEffort };
  }
  if (route.startsWith("codex/")) {
    return {
      ...DEFAULT_CLOUD_CODEX_EXECUTION,
      ...speed,
      model: route.slice("codex/".length),
      reasoningEffort,
    };
  }
  return {
    engine: "stella",
    provider: "stella",
    model: route,
    reasoningEffort,
  };
};
