import { antigravityModelLevels } from "@stella/contracts/engine-model-catalog";
import {
  REASONING_EFFORT_LEVELS,
  type ReasoningEffortLevel,
} from "@stella/contracts/reasoning-effort";

export type ReasoningEffortOptionId = ReasoningEffortLevel;

export type ReasoningEffortOption = {
  id: ReasoningEffortOptionId;
  labelKey: string;
};

export const REASONING_EFFORT_OPTIONS: readonly ReasoningEffortOption[] = [
  { id: "low", labelKey: "settings.reasoningEffort.low" },
  { id: "medium", labelKey: "settings.reasoningEffort.medium" },
  { id: "high", labelKey: "settings.reasoningEffort.high" },
  { id: "xhigh", labelKey: "settings.reasoningEffort.xhigh" },
  { id: "max", labelKey: "settings.reasoningEffort.max" },
];

export function listReasoningEffortOptions(
  levels?: readonly ReasoningEffortLevel[],
): readonly ReasoningEffortOption[] {
  return levels
    ? REASONING_EFFORT_OPTIONS.filter((option) => levels.includes(option.id))
    : REASONING_EFFORT_OPTIONS;
}

const ANTIGRAVITY_PREFIX = "antigravity/";
const CHATGPT_PREFIX = "chatgpt/";

export function reasoningLevelsForModel(args: {
  engine: "default" | "codex_cli" | "claude_code_local";
  modelId: string;
  models: readonly { id: string; reasoningLevels?: readonly ReasoningEffortLevel[] }[];
  antigravityModels?: readonly string[];
}): readonly ReasoningEffortLevel[] | undefined {
  // Claude Code sends each of the five levels to every Claude model as it is.
  if (args.engine === "claude_code_local") return REASONING_EFFORT_LEVELS;
  const id =
    args.engine === "codex_cli" && !args.modelId.startsWith(CHATGPT_PREFIX)
      ? `${CHATGPT_PREFIX}${args.modelId}`
      : args.modelId;
  if (id.startsWith("opencode-cli/")) return [];
  if (id.startsWith(ANTIGRAVITY_PREFIX)) {
    return antigravityModelLevels(args.antigravityModels, id.slice(ANTIGRAVITY_PREFIX.length));
  }
  return args.models.find((model) => model.id === id)?.reasoningLevels;
}
