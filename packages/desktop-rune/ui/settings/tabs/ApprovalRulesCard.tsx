import { useCallback, useEffect, useState } from "react";
import type { ApprovalRule } from "@stella/contracts/action-cards";
import { IconButton, Icons } from "../../kit";
import { SettingsCard, SettingsCardDesc, SettingsRow } from "../parts";
import { useSettings } from "../settings.styles";
import { SettingsCardTitle } from "../settings-card-targets";
import { getCachedDateTimeFormat } from "@/app/usage/format";
import { getDesktopApi } from "@/platform/desktop/api";
import { useT, useTPlural } from "@/shared/i18n";

const WHEN_OPTS: Intl.DateTimeFormatOptions = { dateStyle: "medium" };

const formatWhen = (at: number) => getCachedDateTimeFormat(undefined, "approval-rules:when", WHEN_OPTS).format(at);

export function ApprovalRulesCard() {
  const s = useSettings();
  const t = useT();
  const tPlural = useTPlural();
  const [rules, setRules] = useState<readonly ApprovalRule[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const bridge = getDesktopApi()?.userAsk;
    if (!bridge?.approvalRulesList) return;
    try {
      setRules(await bridge.approvalRulesList());
    } catch {
      setError(t("settings.approvalRules.errors.load"));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = useCallback(
    async (id: string) => {
      const bridge = getDesktopApi()?.userAsk;
      if (!bridge?.approvalRulesRemove) return;
      setBusy(id);
      setError(null);
      try {
        await bridge.approvalRulesRemove({ id });
        await load();
      } catch {
        setError(t("settings.approvalRules.errors.remove"));
      } finally {
        setBusy(null);
      }
    },
    [load, t],
  );

  if (!getDesktopApi()?.userAsk?.approvalRulesList || rules === null) return null;

  return (
    <SettingsCard>
      <SettingsCardTitle titleKey="settings.approvalRules.title" />
      <SettingsCardDesc>{t("settings.approvalRules.description")}</SettingsCardDesc>
      {rules.length === 0 ? <SettingsCardDesc>{t("settings.approvalRules.empty")}</SettingsCardDesc> : null}
      {rules.map((rule) => {
        const details = [
          rule.app,
          rule.account && rule.account !== rule.app ? rule.account : null,
          rule.uses && rule.lastUsedAt
            ? tPlural("settings.approvalRules.used", rule.uses, { when: formatWhen(rule.lastUsedAt) })
            : t("settings.approvalRules.notUsed"),
        ].filter(Boolean);
        return (
          <SettingsRow key={rule.id}>
            <col {...s.settingsRowInfo}>
              <text w="full" {...s.settingsRowLabel}>{rule.label}</text>
              <text w="full" {...s.settingsRowSublabel}>{details.join(" · ")}</text>
            </col>
            <row {...s.settingsRowControl}>
              <IconButton id={`settings-approval-rule-remove-${rule.id}`} icon={Icons.stella.X} size="sm" label={t("settings.approvalRules.remove", { rule: rule.label })} busy={busy === rule.id} disabled={busy !== null} onPress={() => void remove(rule.id)} />
            </row>
          </SettingsRow>
        );
      })}
      {error ? (
        <SettingsCardDesc error role="alert">
          {error}
        </SettingsCardDesc>
      ) : null}
    </SettingsCard>
  );
}