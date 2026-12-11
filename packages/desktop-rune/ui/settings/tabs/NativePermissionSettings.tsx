import { SettingsCard, SettingsCardDesc, SettingsRow } from "../parts";
import { Button, ConfirmDialog } from "../../kit";
import { useSettings } from "../settings.styles";
import { SettingsCardTitle } from "../settings-card-targets";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  useDesktopPermissions,
  type DesktopPermissionStatus,
} from "@/global/permissions/use-desktop-permissions";
import { requestBrowserMicrophoneAccess } from "@/global/permissions/microphone-permission";
import { useT } from "@/shared/i18n";
import { getSettingsErrorMessage } from "@/global/settings/tabs/shared";

const MAC_PERMISSION_INITIAL_STATUS: DesktopPermissionStatus = {
  accessibility: false,
  screen: false,
  microphone: false,
  microphoneStatus: "unknown",
};
const SETTINGS_PERMISSION_RESTART_KINDS = ["screen"] as const;

type PermissionKind = "accessibility" | "screen" | "microphone";

export function NativePermissionSettings() {
  if (window.desktop?.platform !== "darwin") return null;
  return <MacPermissionSettings />;
}

function MacPermissionSettings() {
  const s = useSettings();
  const t = useT();
  const formatPermissionLoadError = useCallback(
    (error: unknown) =>
      getSettingsErrorMessage(error, t("settings.errors.loadPermissions")),
    [t],
  );
  const screenSettingsOpenedRef = useRef(false);
  const screenRestartPendingRef = useRef(false);
  const normalizePermissionStatus = useCallback(
    (result: DesktopPermissionStatus): DesktopPermissionStatus => ({
      ...result,
      screen: result.screen || screenRestartPendingRef.current,
    }),
    [],
  );

  const {
    status: permissionStatus,
    loaded: permissionsLoaded,
    error: permissionsError,
    setError: setPermissionsError,
    activeAction: activePermissionAction,
    restartRecommended: screenRestartRecommended,
    isRestarting: isRestartingAfterPermissions,
    refresh: refreshPermissions,
    requestWithSettingsFallback,
    restart: restartAfterPermissionChange,
  } = useDesktopPermissions({
    enabled: true,
    pollMs: 1500,
    initialStatus: MAC_PERMISSION_INITIAL_STATUS,
    restartKinds: SETTINGS_PERMISSION_RESTART_KINDS,
    normalizeStatus: normalizePermissionStatus,
    errorMessage: formatPermissionLoadError,
  });

  useEffect(() => {
    const markScreenPendingAfterSettingsReturn = () => {
      if (
        !screenSettingsOpenedRef.current ||
        screenRestartPendingRef.current ||
        document.visibilityState === "hidden"
      ) {
        return;
      }
      void refreshPermissions().then((latestStatus) => {
        if (!screenSettingsOpenedRef.current || latestStatus.screen) {
          screenSettingsOpenedRef.current = false;
          return;
        }
        screenRestartPendingRef.current = true;
        screenSettingsOpenedRef.current = false;
        void refreshPermissions();
      });
    };

    window.addEventListener("focus", markScreenPendingAfterSettingsReturn);
    document.addEventListener(
      "visibilitychange",
      markScreenPendingAfterSettingsReturn,
    );
    return () => {
      window.removeEventListener("focus", markScreenPendingAfterSettingsReturn);
      document.removeEventListener(
        "visibilitychange",
        markScreenPendingAfterSettingsReturn,
      );
    };
  }, [refreshPermissions]);

  const prevPermissionStatusRef = useRef(permissionStatus);
  useEffect(() => {
    const prev = prevPermissionStatusRef.current;
    const newlyGranted =
      (!prev.accessibility && permissionStatus.accessibility) ||
      (!prev.screen && permissionStatus.screen) ||
      (!prev.microphone && permissionStatus.microphone);
    prevPermissionStatusRef.current = permissionStatus;
    if (newlyGranted) {
      setPermissionsError(null);
    }
  }, [permissionStatus, setPermissionsError]);

  const [requestingMicrophonePermission, setRequestingMicrophonePermission] =
    useState(false);
  const microphoneBusyRef = useRef(false);
  const microphoneCooldownTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (microphoneCooldownTimerRef.current !== null) {
        window.clearTimeout(microphoneCooldownTimerRef.current);
      }
    },
    [],
  );

  const requestMicrophonePermission = useCallback(async () => {
    if (microphoneBusyRef.current) return;
    microphoneBusyRef.current = true;
    setRequestingMicrophonePermission(true);
    try {
      const latestStatus = await refreshPermissions();
      if (latestStatus.microphone) return;

      if (latestStatus.microphoneStatus === "denied") {
        await window.desktop?.system.openPermissionSettings?.("microphone");
        throw new Error(t("settings.errors.microphoneDeniedReopen"));
      }

      await requestBrowserMicrophoneAccess();

      const nextStatus = await refreshPermissions();
      if (!nextStatus.microphone) {
        throw new Error(t("settings.errors.microphoneStillOff"));
      }
    } finally {
      if (microphoneCooldownTimerRef.current !== null) {
        window.clearTimeout(microphoneCooldownTimerRef.current);
      }
      microphoneCooldownTimerRef.current = window.setTimeout(() => {
        microphoneBusyRef.current = false;
        microphoneCooldownTimerRef.current = null;
        setRequestingMicrophonePermission(false);
      }, 2000);
    }
  }, [refreshPermissions, t]);

  const handlePermissionEnable = useCallback(
    async (kind: PermissionKind) => {
      setPermissionsError(null);
      try {
        if (kind === "microphone") {
          await requestMicrophonePermission();
        } else if (kind === "screen") {
          const nextStatus = await requestWithSettingsFallback("screen");
          if (!nextStatus.screen) {
            screenSettingsOpenedRef.current = true;
          }
        } else {
          await requestWithSettingsFallback(kind);
        }
      } catch (error) {
        setPermissionsError(
          getSettingsErrorMessage(
            error,
            t("settings.errors.savePermission", { kind }),
          ),
        );
      }
    },
    [
      requestMicrophonePermission,
      requestWithSettingsFallback,
      setPermissionsError,
      t,
    ],
  );

  const handlePermissionRestart = useCallback(async () => {
    setPermissionsError(null);
    try {
      await restartAfterPermissionChange();
    } catch (error) {
      setPermissionsError(
        getSettingsErrorMessage(error, t("settings.errors.restart")),
      );
    }
  }, [restartAfterPermissionChange, setPermissionsError, t]);

  const [resettingPermission, setResettingPermission] =
    useState<PermissionKind | null>(null);
  // The reset waiting on its confirmation; kept (closed) after Cancel so the dialog's words don't blank while it fades.
  const [pendingReset, setPendingReset] = useState<{ kind: PermissionKind; open: boolean } | null>(null);

  // Runs only from the confirmation. Resetting Accessibility quits Stella (main quits once macOS has forgotten it).
  const handlePermissionReset = useCallback(
    async (kind: PermissionKind) => {
      const reset = window.desktop?.system.resetPermission;
      if (!reset) return;
      setPermissionsError(null);
      setResettingPermission(kind);
      try {
        const result = await reset(kind);
        if (!result?.ok) {
          setPermissionsError(
            t("settings.errors.resetPermissionMaybeReopen", { kind }),
          );
        }
      } catch (error) {
        setPermissionsError(
          getSettingsErrorMessage(
            error,
            t("settings.errors.resetPermission", { kind }),
          ),
        );
      } finally {
        setResettingPermission(null);
      }
    },
    [setPermissionsError, t],
  );

  const permissionStatusLabel = useCallback(
    (granted: boolean, opening: boolean) =>
      granted
        ? t("settings.permissions.granted")
        : opening
          ? t("settings.permissions.opening")
          : t("settings.permissions.enable"),
    [t],
  );

  return (
    <SettingsCard>
      <SettingsCardTitle titleKey="settings.permissions.title" />
      {permissionsError ? (
        <SettingsCardDesc error role="alert">
          {permissionsError}
        </SettingsCardDesc>
      ) : null}
      <SettingsRow>
        <col {...s.settingsRowInfo}>
          <text w="full" {...s.settingsRowLabel}>
            {t("settings.permissions.accessibility.label")}
          </text>
          <text w="full" {...s.settingsRowSublabel}>
            {t("settings.permissions.accessibility.description")}
          </text>
        </col>
        <row {...s.settingsRowControl}>
          <Button size="sm" disabled={
              !permissionsLoaded ||
              permissionStatus.accessibility ||
              activePermissionAction === "accessibility"
            } onPress={() => void handlePermissionEnable("accessibility")}>{permissionStatusLabel(
              permissionStatus.accessibility,
              activePermissionAction === "accessibility",
            )}</Button>
          <PermissionResetButton disabled={
              !permissionsLoaded || resettingPermission === "accessibility"
            } onClick={() => setPendingReset({ kind: "accessibility", open: true })} label={t("settings.permissions.reset")} />
        </row>
      </SettingsRow>
      <SettingsRow>
        <col {...s.settingsRowInfo}>
          <text w="full" {...s.settingsRowLabel}>
            {t("settings.permissions.screen.label")}
          </text>
          <text w="full" {...s.settingsRowSublabel}>
            {t("settings.permissions.screen.description")}
          </text>
        </col>
        <row {...s.settingsRowControl}>
          <Button size="sm" disabled={
              !permissionsLoaded ||
              permissionStatus.screen ||
              activePermissionAction === "screen"
            } onPress={() => void handlePermissionEnable("screen")}>{permissionStatusLabel(
              permissionStatus.screen,
              activePermissionAction === "screen",
            )}</Button>
          <PermissionResetButton disabled={!permissionsLoaded || resettingPermission === "screen"} onClick={() => setPendingReset({ kind: "screen", open: true })} label={t("settings.permissions.reset")} />
        </row>
      </SettingsRow>
      <SettingsRow>
        <col {...s.settingsRowInfo}>
          <text w="full" {...s.settingsRowLabel}>
            {t("settings.permissions.microphone.label")}
          </text>
          <text w="full" {...s.settingsRowSublabel}>
            {t("settings.permissions.microphone.description")}
          </text>
        </col>
        <row {...s.settingsRowControl}>
          <Button size="sm" disabled={
              !permissionsLoaded ||
              permissionStatus.microphone ||
              requestingMicrophonePermission
            } onPress={() => void handlePermissionEnable("microphone")}>{permissionStatusLabel(
              permissionStatus.microphone,
              requestingMicrophonePermission,
            )}</Button>
          <PermissionResetButton disabled={
              !permissionsLoaded || resettingPermission === "microphone"
            } onClick={() => setPendingReset({ kind: "microphone", open: true })} label={t("settings.permissions.reset")} />
        </row>
      </SettingsRow>
      {screenRestartRecommended ? (
        <SettingsRow>
          <col {...s.settingsRowInfo}>
            <text w="full" {...s.settingsRowLabel}>
              {t("settings.permissions.restart.label")}
            </text>
            <text w="full" {...s.settingsRowSublabel}>
              {t("settings.permissions.restart.description")}
            </text>
          </col>
          <row {...s.settingsRowControl}>
            <Button variant="danger" size="sm" disabled={isRestartingAfterPermissions} onPress={() => void handlePermissionRestart()}>{isRestartingAfterPermissions
                ? t("settings.permissions.restart.closing")
                : t("settings.permissions.restart.action")}</Button>
          </row>
        </SettingsRow>
      ) : null}
      {pendingReset ? (
        <ConfirmDialog id="settings-permission-reset-confirm" open={pendingReset.open} onOpenChange={(open) => setPendingReset((current) => (current ? { ...current, open } : null))} title={t(`settings.permissions.resetConfirm.${pendingReset.kind}Title`)} body={t(`settings.permissions.resetConfirm.${pendingReset.kind}Body`)} confirmLabel={pendingReset.kind === "accessibility" ? t("settings.permissions.resetConfirm.resetAndRestart") : t("settings.permissions.reset")} onConfirm={() => handlePermissionReset(pendingReset.kind)} />
      ) : null}
    </SettingsCard>
  );
}

function PermissionResetButton({
  disabled,
  onClick,
  label,
}: {
  disabled: boolean;
  onClick: () => void;
  label: string;
}) {
  return (
    <Button variant="danger" size="sm" disabled={disabled} onPress={onClick} label={label} title={label}>
      {label}
    </Button>
  );
}
