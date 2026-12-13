import type { ReasoningEffortLevel } from "./reasoning-effort.js";

export type AgentRuntimeEngine = "default" | "claude_code_local" | "codex_cli";

export const DEFAULT_AGENT_RUNTIME_ENGINE: AgentRuntimeEngine = "default";
export const DEFAULT_CODEX_MODEL = "gpt-6.2-sol";
export type CodexServiceTier = "standard" | "fast";
export const DEFAULT_CODEX_SERVICE_TIER: CodexServiceTier = "standard";

export type SpawnReasoningEffort = ReasoningEffortLevel;

export type AgentModelReasoningEffort = "none" | ReasoningEffortLevel;

export type AgentModelConfigSnapshot = {
  engine: AgentRuntimeEngine;
  routeModel: string;
  engineModel?: string;
  reasoningEffort?: AgentModelReasoningEffort;
  executionProfile?: "spawn_override";
};

// pi persists only provider + modelId. Keep the speed choice in that key, never in the provider's wire model name.
export const splitFastMode = (reference: string): { reference: string; fastMode: boolean } =>
  reference.endsWith(":fast")
    ? { reference: reference.slice(0, -5), fastMode: true }
    : { reference, fastMode: false };

export const splitPlanSpeed = (pick: string): { reference: string; fastMode: boolean } =>
  /^(?:claude(?:-code)?|codex(?:-cli)?|chatgpt)(?:[/:]|$)/u.test(pick)
    ? splitFastMode(pick)
    : { reference: pick, fastMode: false };

export const fastModeModel = (model: string, fastMode?: boolean): string => fastMode ? model + ":fast" : model;

type CloudExecutionSelectionBase = {
  fastMode?: boolean;
  model: string;
  reasoningEffort: AgentModelReasoningEffort;
};

export type CloudExecutionSelection =
  | (CloudExecutionSelectionBase & {
      engine: "stella";
      provider: "stella";
    })
  | (CloudExecutionSelectionBase & {
      engine: "anthropic";
      provider: "anthropic";
    })
  | (CloudExecutionSelectionBase & {
      engine: "chatgpt";
      provider: "chatgpt";
    })
  | (CloudExecutionSelectionBase & {
      engine: "provider";
      provider: string;
    });

export const runsOnOwnAccountPlan = (execution: Pick<CloudExecutionSelection, "engine">): boolean =>
  execution.engine === "anthropic" || execution.engine === "chatgpt";

export type LegacyCloudExecutionSelection = Exclude<
  CloudExecutionSelection,
  { engine: "provider" }
>;

export const isLegacyCloudExecution = (
  execution: CloudExecutionSelection,
): execution is LegacyCloudExecutionSelection => execution.engine !== "provider";

export const AGENT_RUNTIME_ENGINES: readonly AgentRuntimeEngine[] = [
  "default",
  "claude_code_local",
  "codex_cli",
];

export type SpawnEngineSelection =
  | { engine: "default"; model?: never }
  | {
      engine: Exclude<AgentRuntimeEngine, "default">;
      model?: string;
    };

export const isAgentRuntimeEngine = (
  value: unknown,
): value is AgentRuntimeEngine =>
  typeof value === "string" &&
  (AGENT_RUNTIME_ENGINES as readonly string[]).includes(value);

export const coerceAgentRuntimeEngine = (value: unknown): AgentRuntimeEngine =>
  isAgentRuntimeEngine(value) ? value : DEFAULT_AGENT_RUNTIME_ENGINE;

