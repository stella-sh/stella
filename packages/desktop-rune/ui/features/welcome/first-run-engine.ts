import { uiState } from "@/platform/ui-state";
import { fetchLocalModelPreferences } from "@/features/chat/connect-plan/use-connect-plan-pill";
import { switchEngine } from "@/global/settings/lib/switch-engine";

export const ENGINE_DEFAULT_DECIDED_KEY = "stella-onboarding-engine-default-decided";

const onStellaModels = (engine: string | undefined, orchestrator: string | undefined): boolean =>
  (!engine || engine === "default") && (!orchestrator || orchestrator.startsWith("stella/"));

/** A new install whose computer already has Claude Code signed in starts on it, once; everyone else starts on Starter AI. */
export const chooseFirstRunEngine = async (): Promise<void> => {
  if (uiState.getItem(ENGINE_DEFAULT_DECIDED_KEY)) return;
  uiState.setItem(ENGINE_DEFAULT_DECIDED_KEY, "1");
  const list = window.desktop?.system?.listClaudeLocalAccounts;
  if (!list) return;
  const [preferences, claude] = await Promise.all([fetchLocalModelPreferences(true), list().catch(() => null)]);
  if (!claude?.cliInstalled || !claude.configs.some((config) => config.loggedIn)) return;
  if (!onStellaModels(preferences?.agentRuntimeEngine, preferences?.modelOverrides?.orchestrator)) return;
  await switchEngine("claude_code_local");
};
