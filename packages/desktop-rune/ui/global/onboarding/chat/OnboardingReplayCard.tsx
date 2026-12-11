import { SettingsCard, SettingsCardDesc, SettingsCardHeader } from "../../../settings/parts";
import { Button } from "../../../kit";
import { SettingsCardTitle } from "../../../settings/settings-card-targets";
import { useCallback } from "react";
import { useT } from "@/shared/i18n";
import { useOnboardingState } from "@/global/onboarding/use-onboarding-state";
import { clearOnboardingChatProgress } from "@/global/onboarding/chat/onboarding-chat-flow";
import { clearPendingHandoff } from "@/global/onboarding/chat/pending-handoff";
import { useSelfHostedServer } from "@/platform/backend/server-discovery";

export function OnboardingReplayCard() {
  const t = useT();
  const { reset } = useOnboardingState();
  const selfHosted = useSelfHostedServer();

  const handleReplay = useCallback(() => {
    clearOnboardingChatProgress();
    clearPendingHandoff();
    reset();
  }, [reset]);

  if (!selfHosted) return null;
  return (
    <SettingsCard>
      <SettingsCardHeader>
        <SettingsCardTitle titleKey="settings.onboardingReplay.title" variant="row" />
        <Button size="sm" onPress={handleReplay}>{t("settings.onboardingReplay.action")}</Button>
      </SettingsCardHeader>
      <SettingsCardDesc>
        {t("settings.onboardingReplay.description")}
      </SettingsCardDesc>
    </SettingsCard>
  );
}
