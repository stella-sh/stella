import { useState } from "react";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useT } from "@/shared/i18n";
import { ConfirmDialog } from "../kit/ConfirmDialog";

// Desktop, mini, web and phone share the same acknowledgement within a Stella account on this device.
export function useFastModeConsent(id: string, claudeModel: string | null, onChange: (enabled: boolean) => void) {
  const t = useT();
  const { cacheScope } = useAuthSessionState();
  const key = `stella:claude-fast-pricing:v1:${cacheScope}`;
  const target = claudeModel ? `${key}:${claudeModel}` : null;
  const [pending, setPending] = useState<string | null>(null);
  const change = (enabled: boolean) => {
    if (enabled && target) {
      let accepted = false;
      try {
        accepted = localStorage.getItem(key) === "yes";
      } catch {
        // Without persistent storage, always ask before enabling paid usage.
      }
      if (!accepted) {
        setPending(target);
        return;
      }
    }
    onChange(enabled);
  };
  const dialog = pending && pending === target ? (
    <ConfirmDialog
      id={`${id}-pricing`}
      open
      onOpenChange={(open) => { if (!open) setPending(null); }}
      title={t("settings.agentModelPicker.fastModeClaudeTitle")}
      body={t("settings.agentModelPicker.fastModeClaudeBody")}
      confirmLabel={t("settings.agentModelPicker.fastModeTurnOn")}
      onConfirm={() => {
        try {
          localStorage.setItem(key, "yes");
        } catch {
          // Consent still applies to this activation.
        }
        onChange(true);
      }}
    />
  ) : null;
  return { change, dialog };
}
