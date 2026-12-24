import { SettingsTabContent } from "../parts";
import { SettingsTabHeader } from "../AiryControls";
import { lazy, Suspense, useState } from "react";
import { useUiState } from "@/context/ui-state";
import {
  chooseChatStorage,
  useChatStorageMode,
  useOpenChatJoins,
  useSignedOutLocalMode,
} from "@/features/chat/services/chat-storage-preference";
import { useCloudMemoryPreference } from "@/features/cloud/use-cloud-memory-preference";
import { useLocalMemoryPreference } from "@/features/cloud/use-local-memory-preference";
import { useAuthBootstrapState } from "@/global/auth/BackendAuthProvider";
import { useSelfHostedServer } from "@/platform/backend/server-discovery";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { CloudAccountCards } from "../../global/cloud/CloudAccountCards";
import { CloudMemoryWipeSettings } from "../../global/cloud/CloudMemoryWipeSettings";
import { CloudMemoryReimportSettings } from "../../global/cloud/CloudMemoryReimportSettings";
import { LocalMemoryEraseSettings } from "../../global/cloud/LocalMemoryErase";
import { useT } from "@/shared/i18n";
import { platformCapabilities } from "@/platform/capabilities";
import { SettingsToggleCard } from "./settings-toggle-card";
import { CloudSyncCard } from "./CloudSyncCard";
import { TelemetrySettingsCard } from "@/global/settings/tabs/TelemetrySettingsCard";
import { AnonymousCountsSettingsCard } from "@/global/settings/tabs/AnonymousCountsSettingsCard";
import { YourDataCard } from "./YourDataCard";
import { TrashSettingsCard } from "./TrashSettingsCard";
import { ComputersCard } from "./ComputersCard";
import { ApprovalRulesCard } from "./ApprovalRulesCard";
import { UpkeepSettingsCard } from "@/features/upkeep/UpkeepSettingsCard";
import { AlwaysOnSettingsCard } from "@/features/always-on/AlwaysOnSettingsCard";

const NativePermissionSettings = lazy(() =>
  import("./NativePermissionSettings").then((module) => ({
    default: module.NativePermissionSettings,
  })),
);

const NativeLockedComputerUseCard = lazy(() =>
  import("./NativeGeneralSettings").then((module) => ({
    default: module.NativeLockedComputerUseCard,
  })),
);

export function PrivacyTab() {
  const t = useT();
  const storageMode = useChatStorageMode();
  const joinsAtSignIn = useSignedOutLocalMode();
  const openChatJoins = useOpenChatJoins();
  const selfHosted = useSelfHostedServer();
  const chatSignedOut = useAuthBootstrapState().status === "signed_out";
  const { state: uiState } = useUiState();
  const [storageError, setStorageError] = useState<string | null>(null);
  const [savingStorage, setSavingStorage] = useState(false);
  const memoryPreference = useCloudMemoryPreference();
  const session = useAuthSessionState();
  const signedOut = !session.isLoading && !session.hasSession;
  const localMemory = useLocalMemoryPreference(signedOut);
  const showLocalMemory = signedOut && localMemory.available;
  const { isCloudConversationReady, accountScope, identityRevision } =
    useCloudConversationSession();

  return (
    <SettingsTabContent>
      <SettingsTabHeader titleKey="settings.tabs.privacy" />
      {platformCapabilities.nativeSettings ? (
        <SettingsToggleCard titleKey="settings.chatStorage.title" description={t(
            // On an own server the open chat may be one from elsewhere, which signing in doesn't add. Nor does it add an older one that may be private.
            !chatSignedOut || (joinsAtSignIn && (selfHosted || !openChatJoins))
              ? "settings.chatStorage.description"
              : joinsAtSignIn
                ? "settings.chatStorage.joinsAtSignIn"
                : "settings.chatStorage.staysAfterSignIn",
          )} checked={storageMode === "cloud" || joinsAtSignIn} disabled={savingStorage || uiState.isVoiceRtcActive} error={
            storageError ??
            (uiState.isVoiceRtcActive
              ? t("settings.chatStorage.endVoice")
              : null)
          } onChange={(enabled) => {
            setSavingStorage(true);
            setStorageError(null);
            void chooseChatStorage(enabled ? "cloud" : "local", chatSignedOut)
              .catch(() => setStorageError(t("settings.chatStorage.error")))
              .finally(() => setSavingStorage(false));
          }} />
      ) : null}
      {showLocalMemory ? (
        <SettingsToggleCard titleKey="settings.memory.title" description={t("settings.memory.description")} error={localMemory.failed ? t("settings.errors.saveMemory") : null} checked={localMemory.memoryEnabled} disabled={localMemory.loading || localMemory.saving} onChange={(checked) => void localMemory.setMemoryEnabled(checked)} />
      ) : (
        <SettingsToggleCard titleKey="settings.memory.title" description={t("settings.memory.description")} error={
            memoryPreference.issue
              ? t(
                  memoryPreference.issue === "load"
                    ? "settings.errors.loadMemory"
                    : "settings.errors.saveMemory",
                )
              : null
          } checked={memoryPreference.memoryEnabled} disabled={
            memoryPreference.disabled || memoryPreference.status === "error"
          } onChange={(checked) => void memoryPreference.setMemoryEnabled(checked)} retry={
            memoryPreference.issue
              ? () => void memoryPreference.retry()
              : undefined
          } retryLabel={t("common.tryAgain")} />
      )}
      {signedOut ? <LocalMemoryEraseSettings /> : null}
      {isCloudConversationReady ? <AlwaysOnSettingsCard /> : null}
      {window.desktop?.upkeep || isCloudConversationReady ? <UpkeepSettingsCard /> : null}
      {session.hasConnectedAccount ? <ComputersCard /> : null}
      {platformCapabilities.nativeSettings ? <ApprovalRulesCard /> : null}
      {window.desktop?.cloudHome ? <CloudSyncCard /> : null}
      {window.desktop?.cloudHome && isCloudConversationReady ? (
        <CloudMemoryReimportSettings key={`memory-reimport:${accountScope}:${identityRevision}`} />
      ) : null}
      {isCloudConversationReady ? (
        <CloudMemoryWipeSettings key={`memory-wipe:${accountScope}:${identityRevision}`} />
      ) : null}
      <YourDataCard />
      <TrashSettingsCard />
      {platformCapabilities.nativeSettings ? <TelemetrySettingsCard /> : null}
      {platformCapabilities.nativeSettings ? <AnonymousCountsSettingsCard /> : null}
      <CloudAccountCards />
      {platformCapabilities.nativeSettings ? (
        <Suspense fallback={null}>
          <NativePermissionSettings />
          <NativeLockedComputerUseCard />
        </Suspense>
      ) : null}
    </SettingsTabContent>
  );
}
