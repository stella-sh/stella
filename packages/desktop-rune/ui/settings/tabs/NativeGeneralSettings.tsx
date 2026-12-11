import { SettingsCard, SettingsCardDesc, SettingsCardHeader } from "../parts";
import { Button, Switch, ConfirmDialog } from "../../kit";
import { SettingsCardTitle } from "../settings-card-targets";
import { useCallback, useEffect, useState } from "react";
import { PromptPresetCard } from "../PromptPresetCard";
import {
  setDeveloperResourcePreviewsEnabled,
  useDeveloperResourcePreviewsEnabled,
} from "@/shared/lib/developer-resource-previews";
import {
  setNativeFontSmoothingEnabled,
  useNativeFontSmoothingEnabled,
} from "@/shared/lib/native-font-smoothing";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { useT } from "@/shared/i18n";
import type { LockedComputerUseStatus } from "@/shared/types/desktop";
import { STELLA_BROWSER_EXTENSION_STORE_URL } from "@stella/contracts/browser-extension";
import { getSettingsErrorMessage } from "@/global/settings/tabs/shared";
import { SettingsToggleCard } from "./settings-toggle-card";
import { MessageSoundCard } from "./MessageSoundCard";
import { AskNotificationsCard } from "./AskNotificationsCard";
import { BrowserExtensionClients } from "./BrowserExtensionClients";
import { OnboardingReplayCard } from "../../global/onboarding/chat/OnboardingReplayCard";
import { useAutoUpdate, useAutoUpdateAvailable } from "@/features/app-source/app-source-store";

const isMacAdminPromptCancelled = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return (
    message.includes("User canceled") ||
    message.includes("(-128)") ||
    message.includes("error -128")
  );
};

export function NativeDesktopGeneralSettings() {
  const t = useT();
  const platform = window.desktop?.platform;
  const autoUpdate = useAutoUpdate();
  const canAutoUpdate = useAutoUpdateAvailable();
  const developerResourcePreviewsEnabled =
    useDeveloperResourcePreviewsEnabled();
  const nativeFontSmoothingEnabled = useNativeFontSmoothingEnabled();
  const [preventComputerSleep, setPreventComputerSleep] = useState(false);
  const [preventSleepLoaded, setPreventSleepLoaded] = useState(false);
  const [isSavingPreventSleep, setIsSavingPreventSleep] = useState(false);
  const [preventSleepError, setPreventSleepError] = useState<string | null>(
    null,
  );
  const [isResettingCustomizations, setIsResettingCustomizations] =
    useState(false);
  const [resetCustomizationsStatus, setResetCustomizationsStatus] = useState<{
    kind: "done" | "none" | "error";
    message: string;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const enabled =
          await window.desktop?.system?.getPreventComputerSleep?.();
        if (!cancelled) {
          setPreventComputerSleep(enabled === true);
          setPreventSleepError(null);
        }
      } catch (error) {
        if (!cancelled) {
          setPreventSleepError(
            getSettingsErrorMessage(error, t("settings.errors.loadPower")),
          );
        }
      } finally {
        if (!cancelled) setPreventSleepLoaded(true);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [t]);

  const handlePreventSleepChange = useCallback(
    async (checked: boolean) => {
      const systemApi = window.desktop?.system;
      if (!systemApi?.setPreventComputerSleep) {
        setPreventSleepError(t("settings.errors.powerUnavailable"));
        return;
      }

      const previous = preventComputerSleep;
      setPreventComputerSleep(checked);
      setPreventSleepError(null);
      setIsSavingPreventSleep(true);
      try {
        const result = await systemApi.setPreventComputerSleep(checked);
        setPreventComputerSleep(result.enabled);
      } catch (error) {
        setPreventComputerSleep(previous);
        setPreventSleepError(
          getSettingsErrorMessage(error, t("settings.errors.savePower")),
        );
      } finally {
        setIsSavingPreventSleep(false);
      }
    },
    [preventComputerSleep, t],
  );

  const [confirmReset, setConfirmReset] = useState(false);
  const handleResetCustomizations = useCallback(async () => {
    const systemApi = window.desktop?.system;
    if (!systemApi?.resetCustomizations) {
      setResetCustomizationsStatus({
        kind: "error",
        message: t("settings.resetCustomizations.error"),
      });
      return;
    }
    setIsResettingCustomizations(true);
    setResetCustomizationsStatus(null);
    try {
      const result = await systemApi.resetCustomizations();
      if (!result.ok) {
        setResetCustomizationsStatus({
          kind: "error",
          message: result.error ?? t("settings.resetCustomizations.error"),
        });
      } else if (result.movedEntries.length === 0) {
        setResetCustomizationsStatus({
          kind: "none",
          message: t("settings.resetCustomizations.none"),
        });
      } else {
        setResetCustomizationsStatus({
          kind: "done",
          message: t("settings.resetCustomizations.done"),
        });
      }
    } catch (error) {
      setResetCustomizationsStatus({
        kind: "error",
        message: getSettingsErrorMessage(
          error,
          t("settings.resetCustomizations.error"),
        ),
      });
    } finally {
      setIsResettingCustomizations(false);
    }
  }, [t]);


  return (
    <>
      {platform === "darwin" ? (
        <SettingsToggleCard titleKey="settings.nativeFontSmoothing.title" description={t("settings.nativeFontSmoothing.description")} error={null} checked={nativeFontSmoothingEnabled} disabled={false} onChange={(checked) => setNativeFontSmoothingEnabled(checked)} />
      ) : null}
      <MessageSoundCard />
      <AskNotificationsCard />
      {canAutoUpdate ? (
        <SettingsToggleCard
          titleKey="shell.appSource.autoUpdate.label"
          description={t("shell.appSource.autoUpdate.detail")}
          error={autoUpdate.error}
          checked={autoUpdate.on}
          disabled={autoUpdate.saving}
          onChange={(checked) => autoUpdate.set(checked)}
        />
      ) : null}
      <SettingsToggleCard titleKey="settings.power.title" description={t("settings.power.description")} error={preventSleepError} checked={preventComputerSleep} disabled={!preventSleepLoaded || isSavingPreventSleep} onChange={(checked) => void handlePreventSleepChange(checked)} />
      <SettingsCard>
        <SettingsCardHeader>
          <SettingsCardTitle titleKey="settings.browserExtension.title" variant="row" />
          <Button size="sm" onPress={() => openExternalUrl(STELLA_BROWSER_EXTENSION_STORE_URL)}>{t("settings.browserExtension.action")}</Button>
        </SettingsCardHeader>
        <SettingsCardDesc>
          {t("settings.browserExtension.description")}
        </SettingsCardDesc>
        <BrowserExtensionClients />
      </SettingsCard>
      <SettingsCard>
        <SettingsCardHeader>
          <SettingsCardTitle titleKey="settings.developerPreviews.title" variant="row" />
          <Switch id="nativegeneralsettings-switch-1" checked={developerResourcePreviewsEnabled} onCheckedChange={(checked) =>
              setDeveloperResourcePreviewsEnabled(Boolean(checked))
            } label={t("settings.developerPreviews.title")} hideLabel />
        </SettingsCardHeader>
        <SettingsCardDesc>
          {t("settings.developerPreviews.description")}
        </SettingsCardDesc>
      </SettingsCard>
      <PromptPresetCard />
      <OnboardingReplayCard />
      <SettingsCard>
        <SettingsCardHeader>
          <SettingsCardTitle titleKey="settings.resetCustomizations.title" variant="row" />
          <Button size="sm" disabled={isResettingCustomizations} onPress={() => setConfirmReset(true)}>{t("settings.resetCustomizations.action")}</Button>
        </SettingsCardHeader>
        <SettingsCardDesc error={resetCustomizationsStatus?.kind === "error"}>
          {resetCustomizationsStatus?.message ??
            t("settings.resetCustomizations.description")}
        </SettingsCardDesc>
        <ConfirmDialog
          id="settings-reset-customizations"
          open={confirmReset}
          onOpenChange={setConfirmReset}
          title={t("settings.resetCustomizations.confirmTitle")}
          body={t("settings.resetCustomizations.description")}
          confirmLabel={t("settings.resetCustomizations.action")}
          onConfirm={handleResetCustomizations}
        />
      </SettingsCard>
    </>
  );
}

export function NativeLockedComputerUseCard() {
  const t = useT();
  const platform = window.desktop?.platform;
  const [lockedComputerUseStatus, setLockedComputerUseStatus] =
    useState<LockedComputerUseStatus | null>(null);
  const [lockedComputerUseLoaded, setLockedComputerUseLoaded] = useState(false);
  const [isSavingLockedComputerUse, setIsSavingLockedComputerUse] =
    useState(false);
  const [lockedComputerUseError, setLockedComputerUseError] = useState<
    string | null
  >(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const status =
          await window.desktop?.system?.getLockedComputerUseStatus?.();
        if (!cancelled) {
          setLockedComputerUseStatus(status ?? null);
          setLockedComputerUseError(
            status && !status.ok ? status.message : null,
          );
        }
      } catch (error) {
        if (!cancelled) {
          setLockedComputerUseError(
            getSettingsErrorMessage(
              error,
              t("settings.errors.loadLockedComputerUse"),
            ),
          );
        }
      } finally {
        if (!cancelled) setLockedComputerUseLoaded(true);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [t]);

  const handleLockedComputerUseChange = useCallback(
    async (checked: boolean) => {
      const systemApi = window.desktop?.system;
      if (!systemApi?.setLockedComputerUseEnabled) {
        setLockedComputerUseError(
          t("settings.errors.lockedComputerUseUnavailable"),
        );
        return;
      }

      const previous = lockedComputerUseStatus;
      if (previous) {
        setLockedComputerUseStatus({ ...previous, enabled: checked });
      }
      setLockedComputerUseError(null);
      setIsSavingLockedComputerUse(true);
      try {
        const result = await systemApi.setLockedComputerUseEnabled(checked);
        setLockedComputerUseStatus(result);
        setLockedComputerUseError(
          result.ok
            ? null
            : result.message || t("settings.errors.saveLockedComputerUse"),
        );
      } catch (error) {
        setLockedComputerUseStatus(previous);
        if (isMacAdminPromptCancelled(error)) {
          setLockedComputerUseError(null);
          return;
        }
        setLockedComputerUseError(
          getSettingsErrorMessage(
            error,
            t("settings.errors.saveLockedComputerUse"),
          ),
        );
      } finally {
        setIsSavingLockedComputerUse(false);
      }
    },
    [lockedComputerUseStatus, t],
  );

  return (
    <SettingsToggleCard titleKey="settings.lockedComputerUse.title" description={
        platform === "darwin"
          ? t("settings.lockedComputerUse.description")
          : t("settings.lockedComputerUse.unsupported")
      } error={lockedComputerUseError} checked={lockedComputerUseStatus?.enabled === true} disabled={
        platform !== "darwin" ||
        !lockedComputerUseLoaded ||
        isSavingLockedComputerUse
      } onChange={(checked) => void handleLockedComputerUseChange(checked)} />
  );
}
