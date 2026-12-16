import { useCallback, useEffect, useState } from "react";
import { ANONYMOUS_COUNTS_ENABLED } from "@stella/contracts/telemetry/anonymous-counts";
import { useT } from "@/shared/i18n";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { setAccountUsageCounts } from "@/features/anonymous-counts/account-usage-counts";
import { SettingsToggleCard } from "@/settings/tabs/settings-toggle-card";

export function AnonymousCountsSettingsCard() {
  const t = useT();
  const { isCloudConversationReady } = useCloudConversationSession();
  const [available, setAvailable] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!ANONYMOUS_COUNTS_ENABLED) return;
    let cancelled = false;
    void window.desktop?.system
      ?.getAnonymousCounts?.()
      .then((state) => {
        if (cancelled) return;
        setAvailable(state.available);
        setEnabled(state.enabled);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const onChange = useCallback(
    (next: boolean) => {
      const previous = enabled;
      setEnabled(next);
      setSaving(true);
      setError(null);
      void (async () => {
        try {
          const state = await window.desktop?.system?.setAnonymousCountsEnabled?.(next);
          if (state) setEnabled(state.enabled);
          if (isCloudConversationReady) await setAccountUsageCounts(next ? "on" : "off");
        } catch {
          setEnabled(previous);
          setError(t("settings.anonymousCounts.error"));
        } finally {
          setSaving(false);
        }
      })();
    },
    [enabled, isCloudConversationReady, t],
  );

  if (!ANONYMOUS_COUNTS_ENABLED || !available) return null;
  return (
    <SettingsToggleCard
      titleKey="settings.anonymousCounts.title"
      description={t("settings.anonymousCounts.description")}
      error={error}
      checked={enabled}
      disabled={saving}
      onChange={onChange}
    />
  );
}
