import { SettingsCard, SettingsCardDesc, SettingsCardHeader } from "../parts";
import { Button, Switch } from "../../kit";
import { SettingsCardTitle } from "../settings-card-targets";
import { useT } from "@/shared/i18n";

export function SettingsToggleCard({
  titleKey,
  description,
  error,
  checked,
  disabled,
  onChange,
  retry,
  retryLabel,
}: {
  titleKey: string;
  description: string;
  error: string | null;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
  retry?: () => void;
  retryLabel?: string;
}) {
  const t = useT();
  return (
    <SettingsCard>
      <SettingsCardHeader>
        <SettingsCardTitle titleKey={titleKey} variant="row" />
        <Switch id={`settings-toggle-${titleKey.replace(/[^a-zA-Z0-9]/g, "-")}`} label={t(titleKey)} checked={checked} disabled={disabled} onCheckedChange={(next) => onChange(Boolean(next))} hideLabel />
      </SettingsCardHeader>
      <SettingsCardDesc>{description}</SettingsCardDesc>
      {error ? (
        <>
          <SettingsCardDesc error role="alert">
            {error}
          </SettingsCardDesc>
          {retry && retryLabel ? (
            <Button size="sm" onPress={retry}>{retryLabel}</Button>
          ) : null}
        </>
      ) : null}
    </SettingsCard>
  );
}
