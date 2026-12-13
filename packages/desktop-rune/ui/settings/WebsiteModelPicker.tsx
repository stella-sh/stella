import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import { FastModeSwitch } from "./FastModeSwitch";
import { font, fontSize, look, useTokens } from "../theme";
import { useAgentModelPicker } from "./AgentModelPicker.styles";
import { useState, useSyncExternalStore } from "react";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import {
  cloudEnginesApi,
  useCloudEngines,
} from "@/features/cloud/cloud-engines-api";
import {
  getCloudExecutionSelectionSnapshot,
  publishCloudExecutionSelection,
  subscribeCloudExecutionSelection,
} from "@/features/cloud/cloud-execution-store";
import { useModelCatalog } from "@/global/settings/hooks/use-model-catalog";
import { ProviderModelPanel } from "./ProviderModelPanel";
import { getStellaResolvedModelName } from "@/global/settings/lib/model-catalog";
import { useT } from "@/shared/i18n";
import {
  normalizeReasoningEffortLevel,
  type ReasoningEffortLevel,
} from "@stella/contracts/reasoning-effort";

export function WebsiteModelPicker({
  active = true,
  onSelected,
}: {
  active?: boolean;
  onSelected?: () => void;
  className?: string;
}) {
  const s = useAgentModelPicker();
  const t = useT();
  const tk = useTokens();
  const { isAuthenticated } = useAuthState();
  const connections = useCloudEngines(isAuthenticated);
  const localExecution = useSyncExternalStore(
    subscribeCloudExecutionSelection,
    getCloudExecutionSelectionSnapshot,
    () => null,
  );
  const execution = localExecution ?? connections?.selection ?? connections?.execution;
  const { groups, models, refresh, refreshing, error: catalogError } = useModelCatalog();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = execution?.engine === "stella" ? execution.model : "";
  const selected = models.find((model) => model.id === current);
  const reasoningEffort = normalizeReasoningEffortLevel(execution?.reasoningEffort);

  const save = async (next: CloudExecutionSelection) => {
    if (pending || !isAuthenticated || !next.model) return;
    setPending(true);
    setError(null);
    try {
      await cloudEnginesApi.setExecution(next);
      publishCloudExecutionSelection(next);
      if (next.engine === "stella") onSelected?.();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setPending(false);
    }
  };

  const select = (model: string, effort: ReasoningEffortLevel = reasoningEffort) =>
    save({ engine: "stella", provider: "stella", model, reasoningEffort: effort });

  return (
    <col {...s.agentModelPicker}>
      {execution ? <FastModeSwitch id="website-model-fast-mode" selection={execution}
        disabled={!active || !isAuthenticated || !connections || pending}
        onChange={(fastMode) => void save({ ...execution, fastMode })} /> : null}
      <ProviderModelPanel value={current} defaultLabel="Stella" currentLabel={selected ? getStellaResolvedModelName(selected) : execution?.model ?? "Stella"} groups={groups} visibleProviders={["stella"]} disabled={!active || !isAuthenticated || !connections || pending} ariaLabel={t("settings.agentModelPicker.assistantPickerAriaLabel")} onSelect={(model) => void select(model)} reasoningEffort={reasoningEffort} onSelectReasoning={(model, effort) => void select(model, effort)} hideDefaultRow hideSelectedTitle onRefresh={() => void refresh()} catalogError={catalogError} refreshing={refreshing} />
      {error ? <text w="full" role="alert" {...look(fontSize.sm, font.emphasisWeight, { lh: 1.5 })} color={tk.c.destructive}>{error}</text> : null}
    </col>
  );
}
