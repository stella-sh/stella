import { useState } from "react";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { setEmotesEnabled } from "@/features/emotes/emotes-store";
import { useT } from "@/shared/i18n";
import { SettingsToggleCard } from "./settings-toggle-card";

/** Emotes: Stella writes and reacts with 7TV and BetterTTV emotes instead of emoji. An account setting. */
export function EmotesSettingsCard() {
  const t = useT();
  const { isCloudConversationReady } = useCloudConversationSession();
  const prefs = useBackendValue("preferences.get", isCloudConversationReady ? {} : "skip");
  const saved = prefs?.emotesEnabled;
  const [pending, setPending] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!isCloudConversationReady || prefs?.emotesAvailable !== true) return null;
  const change = (next: boolean) => {
    setPending(next);
    setError(null);
    setEmotesEnabled(next);
    void backendClient
      .call("preferences.set", { emotesEnabled: next })
      .catch(() => {
        setEmotesEnabled(saved === true);
        setError(t("settings.emotes.error"));
      })
      .finally(() => setPending(null));
  };
  return (
    <SettingsToggleCard
      titleKey="settings.emotes.title"
      description={t("settings.emotes.description")}
      error={error}
      checked={pending ?? saved === true}
      disabled={saved === undefined}
      onChange={change}
    />
  );
}
