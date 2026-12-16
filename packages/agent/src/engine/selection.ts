import { fastModeModel, splitFastMode } from "@stella/contracts/agent-engine";
import type { ModelRef } from "@earendil-works/pi-durable";

export const CLAUDE_CODE_PROVIDER_ID = "claude-code";
export const CLAUDE_CODE_ENGINE_EXTENSION = "claude-code-engine";

export const ANTIGRAVITY_CLI_PROVIDER_ID = "antigravity";
export const ANTIGRAVITY_CLI_ENGINE_EXTENSION = "antigravity-cli-engine";

export const OPENCODE_CLI_PROVIDER_ID = "opencode-cli";
export const OPENCODE_CLI_ENGINE_EXTENSION = "opencode-cli-engine";

export const CLI_ENGINE_EXTENSIONS: ReadonlySet<string> = new Set([CLAUDE_CODE_ENGINE_EXTENSION, ANTIGRAVITY_CLI_ENGINE_EXTENSION, OPENCODE_CLI_ENGINE_EXTENSION]);

export const onClaudeCode = (model: ModelRef | undefined): boolean => model?.provider === CLAUDE_CODE_PROVIDER_ID;
export const onAntigravityCli = (model: ModelRef | undefined): boolean => model?.provider === ANTIGRAVITY_CLI_PROVIDER_ID;
export const onCliEngine = (model: ModelRef | undefined): boolean => onClaudeCode(model) || onAntigravityCli(model) || model?.provider === OPENCODE_CLI_PROVIDER_ID;

export const standardSpeed = (model: ModelRef): ModelRef => {
  if (!onClaudeCode(model) && model.provider !== "chatgpt") return model;
  const { reference, fastMode } = splitFastMode(model.modelId);
  return fastMode ? { ...model, modelId: reference } : model;
};

export const sameBaseModel = (before: ModelRef | undefined, after: ModelRef): boolean =>
  before?.provider === after.provider && standardSpeed(before).modelId === standardSpeed(after).modelId;

export const cliEnginePick = (model: ModelRef, thinkingLevel?: string): string => {
  const effort = model.provider !== OPENCODE_CLI_PROVIDER_ID && thinkingLevel && thinkingLevel !== "off" && thinkingLevel !== "minimal" ? `:${thinkingLevel}` : "";
  const { reference: modelId, fastMode } = onClaudeCode(model) ? splitFastMode(model.modelId.trim()) : { reference: model.modelId.trim(), fastMode: false };
  return fastModeModel(`${model.provider}${modelId && modelId !== "default" ? `/${modelId}` : ""}${effort}`, fastMode);
};

export const engineExtensionChange = (model: ModelRef | undefined): { add?: { name: string }[] } =>
  onClaudeCode(model)
    ? { add: [{ name: CLAUDE_CODE_ENGINE_EXTENSION }] }
    : onAntigravityCli(model)
      ? { add: [{ name: ANTIGRAVITY_CLI_ENGINE_EXTENSION }] }
      : model?.provider === OPENCODE_CLI_PROVIDER_ID
        ? { add: [{ name: OPENCODE_CLI_ENGINE_EXTENSION }] }
        : {};
