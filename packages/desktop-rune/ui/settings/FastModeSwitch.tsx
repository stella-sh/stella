import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import { supportsClaudeFastMode } from "@stella/contracts/claude-usage-limit";
import type { LocalModelPreferences } from "@stella/contracts/desktop/desktop-types";
import { useT } from "@/shared/i18n";
import { useFastModeConsent } from "./use-fast-mode-consent";
import { Switch } from "../kit";
import { font, fontSize, look, useTokens } from "../theme";

type FastModeProps = {
  id: string;
  disabled: boolean;
  selection: Pick<CloudExecutionSelection, "engine" | "model" | "fastMode">;
  onChange: (enabled: boolean) => void;
};

export function FastModeSwitch({ id, disabled, selection, onChange }: FastModeProps) {
  const t = useT();
  const { c } = useTokens();
  const claude = selection.engine === "anthropic";
  const { change, dialog } = useFastModeConsent(id, claude && !disabled && !selection.fastMode ? selection.model : null, onChange);
  if (claude ? !supportsClaudeFastMode(selection.model) : selection.engine !== "chatgpt") return null;
  const label = t("settings.agentModelPicker.fastMode");
  const toggle = disabled ? undefined : () => change(!selection.fastMode);
  return (
    <row w="full" px={4} py={2} align="center" gap={10}>
      <col grow={1} minW={0} shrink gap={1}>
        <text {...look(fontSize.sm, font.sansWeight)} color={c.foreground} onPress={toggle}>{label}</text>
        <text {...look(fontSize.xs, font.sansWeight, { lh: 1.35 })} color={c.textWeak} onPress={toggle}>
          {claude ? t("settings.agentModelPicker.fastModeClaude") : t("settings.agentModelPicker.fastModeChatGpt")}
        </text>
      </col>
      <Switch id={id} label={label} hideLabel checked={selection.fastMode === true} disabled={disabled} onCheckedChange={change} />
      {dialog}
    </row>
  );
}

export function LocalFastModeSwitch({ preferences, onPatch, ...props }: Pick<FastModeProps, "id" | "disabled"> & {
  preferences: LocalModelPreferences | null;
  onPatch: (patch: Partial<LocalModelPreferences>) => void;
}) {
  if (!preferences || preferences.agentRuntimeEngine === "default") return null;
  const claude = preferences.agentRuntimeEngine === "claude_code_local";
  return (
    <FastModeSwitch {...props}
      selection={claude
        ? { engine: "anthropic", model: preferences.claudeCodeModel, fastMode: preferences.claudeCodeFastMode }
        : { engine: "chatgpt", model: preferences.codexModel, fastMode: preferences.codexServiceTier === "fast" }}
      onChange={(enabled) => onPatch(claude
        ? { claudeCodeFastMode: enabled }
        : { codexServiceTier: enabled ? "fast" : "standard" })}
    />
  );
}