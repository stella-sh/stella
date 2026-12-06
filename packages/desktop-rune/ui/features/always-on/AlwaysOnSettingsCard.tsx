import { useState } from "react";
import { Switch } from "@/kit";
import { useT } from "@/shared/i18n";
import { SettingsCard, SettingsCardDesc, SettingsCardHeader } from "@/settings/parts";
import { SettingsCardTitle } from "@/settings/settings-card-targets";
import { useAlwaysOn, useAlwaysOnPlansText } from "./use-always-on";

const TITLE_KEY = "settings.alwaysOn.title";

export function AlwaysOnSettingsCard() {
  const t = useT();
  const { status, answer } = useAlwaysOn();
  const plansText = useAlwaysOnPlansText(status);
  const [pending, setPending] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!status) return null;
  const change = (next: boolean) => {
    setPending(next);
    setError(null);
    void answer(next ? "on" : "off")
      .catch(() => setError(t("settings.alwaysOn.error")))
      .finally(() => setPending(null));
  };
  return (
    <SettingsCard data-testid="always-on-settings-card">
      <SettingsCardHeader>
        <SettingsCardTitle titleKey={TITLE_KEY} variant="row" />
        <Switch
          id="settings-toggle-always-on"
          label={t(TITLE_KEY)}
          checked={pending ?? status.choice === "on"}
          disabled={pending !== null || (!status.eligible && status.choice !== "on")}
          onCheckedChange={(next) => change(Boolean(next))}
          hideLabel
        />
      </SettingsCardHeader>
      <SettingsCardDesc>
        {status.eligible ? [t("settings.alwaysOn.description"), plansText].filter(Boolean).join(" ") : t("settings.alwaysOn.gated")}
      </SettingsCardDesc>
      {error ? (
        <SettingsCardDesc error role="alert">
          {error}
        </SettingsCardDesc>
      ) : null}
    </SettingsCard>
  );
}
