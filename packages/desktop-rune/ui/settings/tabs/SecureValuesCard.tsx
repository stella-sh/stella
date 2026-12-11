import { SettingsCard, SettingsCardDesc, SettingsRow } from "../parts";
import { Button, Switch, TextField, ConfirmDialog } from "../../kit";
import { useSettings } from "../settings.styles";
import { SettingsTabHeader } from "../AiryControls";
import { useCallback, useEffect, useState } from "react";
import type { UserAskStoredSecureValue } from "@stella/contracts/user-ask";
import type { SavedValuesSyncAction } from "@stella/contracts/saved-values";
import { formatJoinCode } from "@stella/contracts/saved-values-trust";
import { useSavedValuesSync } from "@/features/saved-values/use-saved-values-sync";
import { getCachedDateTimeFormat } from "@/app/usage/format";
import { useT } from "@/shared/i18n";
import { getDesktopApi } from "@/platform/desktop/api";

const ASKED_SHOWN_MS = 4_000;

const SECURE_TIME_OPTS: Intl.DateTimeFormatOptions = { timeStyle: "short" };
const SECURE_WHEN_OPTS: Intl.DateTimeFormatOptions = {
  dateStyle: "medium",
  timeStyle: "short",
};

const formatTime = (at: number) =>
  getCachedDateTimeFormat(undefined, "secure:time", SECURE_TIME_OPTS).format(at);

const formatWhen = (at: number) =>
  getCachedDateTimeFormat(undefined, "secure:when", SECURE_WHEN_OPTS).format(at);

export function SecureValuesCard() {
  const s = useSettings();
  const t = useT();
  const [values, setValues] = useState<readonly UserAskStoredSecureValue[]>(
    [],
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; label: string } | null>(
    null,
  );
  const { status: sync, act, setEnabled } = useSavedValuesSync();

  const load = useCallback(async () => {
    const bridge = getDesktopApi()?.userAsk;
    if (!bridge?.secureValuesList) return;
    try {
      setValues(await bridge.secureValuesList());
    } catch {
      setError(t("settings.secureValues.errors.load"));
    }
  }, [t]);

  // Synced logins can arrive while this is open (this device just joined, or
  // another device saved one), so the list follows the sync's state.
  const syncedAt = sync?.lastSyncedAt;
  const standing = sync?.standing;
  useEffect(() => {
    void load();
  }, [load, syncedAt, standing]);

  const toggleSync = useCallback(
    async (enabled: boolean) => {
      setBusy("sync");
      try {
        await setEnabled(enabled);
      } finally {
        setBusy(null);
      }
    },
    [setEnabled],
  );

  const [justAsked, setJustAsked] = useState(false);
  useEffect(() => {
    if (!justAsked) return;
    const timer = window.setTimeout(() => setJustAsked(false), ASKED_SHOWN_MS);
    return () => window.clearTimeout(timer);
  }, [justAsked]);

  const askedAt = sync?.waiting?.askedAt;
  useEffect(() => {
    if (askedAt) setError(null);
  }, [askedAt]);

  const syncAction = useCallback(
    async (key: string, action: SavedValuesSyncAction) => {
      setBusy(key);
      setError(null);
      try {
        const result = await act(action);
        if (!result.ok) setError(t("settings.secureValues.errors.devices"));
        else if (action.action === "askAgain") setJustAsked(true);
      } finally {
        setBusy(null);
      }
    },
    [act, t],
  );

  const remove = useCallback(
    async (payload: { id?: string; all?: boolean }) => {
      const bridge = getDesktopApi()?.userAsk;
      if (!bridge?.secureValuesDelete) return;
      setBusy(payload.all ? "all" : (payload.id ?? null));
      setError(null);
      try {
        await bridge.secureValuesDelete(payload);
        await load();
      } catch {
        setError(t("settings.secureValues.errors.delete"));
      } finally {
        setBusy(null);
      }
    },
    [load, t],
  );

  const [confirmRemove, setConfirmRemove] = useState<{ id?: string; all?: boolean; label?: string } | null>(null);

  const rename = useCallback(
    async () => {
      const bridge = getDesktopApi()?.userAsk;
      if (!bridge?.secureValuesRename || !renaming) return;
      const label = renaming.label.trim();
      if (!label) return;
      setBusy(renaming.id);
      setError(null);
      try {
        const result = await bridge.secureValuesRename({
          id: renaming.id,
          label,
        });
        if (result?.ok === false) {
          setError(t("settings.secureValues.errors.rename"));
          return;
        }
        setRenaming(null);
        await load();
      } catch {
        setError(t("settings.secureValues.errors.rename"));
      } finally {
        setBusy(null);
      }
    },
    [load, renaming, t],
  );

  return (
    <>
    <SettingsTabHeader titleKey="settings.secureValues.title" cardKey="settings.secureValues.title" />
    <SettingsCard>
      <SettingsCardDesc>
        {t("settings.secureValues.description")}
      </SettingsCardDesc>
      {sync ? (
        <SettingsRow>
          <col {...s.settingsRowInfo}>
            <text w="full" {...s.settingsRowLabel}>
              {t("settings.secureValues.sync")}
            </text>
            <text w="full" {...s.settingsRowSublabel}>
              {t("settings.secureValues.syncHint")}
            </text>
          </col>
          <row {...s.settingsRowControl}>
            <Switch id="settings-saved-values-sync" checked={sync.enabled} disabled={busy === "sync"} label={t("settings.secureValues.sync")} hideLabel onCheckedChange={(next) => void toggleSync(next)} />
          </row>
        </SettingsRow>
      ) : null}
      {sync?.active ? (
        <SyncDevices sync={sync} busy={busy} justAsked={justAsked} onAction={syncAction} />
      ) : null}
      {values.length === 0 ? (
        <SettingsCardDesc>{t("settings.secureValues.empty")}</SettingsCardDesc>
      ) : null}
      {values.map((value) => {
        const editing = renaming?.id === value.id;
        const details = [
          value.account,
          value.fieldLabels.join(", "),
          t("settings.secureValues.saved", {
            saved: formatWhen(value.updatedAt),
          }),
          value.lastUsedAt
            ? t("settings.secureValues.lastUsed", {
                used: formatWhen(value.lastUsedAt),
              })
            : t("settings.secureValues.neverUsed"),
        ].filter(Boolean);
        return (
          <SettingsRow key={value.id}>
            <col {...s.settingsRowInfo}>
              {editing ? (
                <TextField id={`saved-value-rename-${value.id}`} label={t("settings.secureValues.renameLabel")} hideLabel value={renaming.label} maxLength={120} autoFocus disabled={busy !== null} onValueChange={(next) => setRenaming({ id: value.id, label: next })} onSubmit={() => void rename()} onEscape={() => setRenaming(null)} />
              ) : (
                <text w="full" {...s.settingsRowLabel}>{value.label}</text>
              )}
              <text w="full" {...s.settingsRowSublabel}>
                {details.join(" · ")}
              </text>
            </col>
            <row {...s.settingsRowControl}>
              {editing ? (
                <>
                  <Button size="sm" disabled={busy !== null} onPress={() => setRenaming(null)}>{t("settings.secureValues.renameCancel")}</Button>
                  <Button size="sm" disabled={busy !== null || !renaming.label.trim()} onPress={() => void rename()}>{t("settings.secureValues.renameSave")}</Button>
                </>
              ) : (
                <>
                  <Button size="sm" disabled={busy !== null} onPress={() =>
                      setRenaming({ id: value.id, label: value.label })
                    }>{t("settings.secureValues.rename")}</Button>
                  <Button variant="danger" size="sm" disabled={busy !== null} onPress={() => setConfirmRemove({ id: value.id, label: value.label })}>{t("settings.secureValues.delete")}</Button>
                </>
              )}
            </row>
          </SettingsRow>
        );
      })}
      {values.length > 1 ? (
        <SettingsRow>
          <col {...s.settingsRowInfo} />
          <row {...s.settingsRowControl}>
            <Button variant="danger" size="sm" disabled={busy !== null} onPress={() => setConfirmRemove({ all: true })}>{t("settings.secureValues.deleteAll")}</Button>
          </row>
        </SettingsRow>
      ) : null}
      {error ? (
        <SettingsCardDesc error role="alert">
          {error}
        </SettingsCardDesc>
      ) : null}
      <ConfirmDialog
        id="settings-saved-value-delete"
        open={confirmRemove !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmRemove(null);
        }}
        title={confirmRemove?.all ? t("settings.secureValues.confirmDeleteAllTitle") : t("settings.secureValues.confirmDeleteTitle", { label: confirmRemove?.label ?? "" })}
        body={t("settings.secureValues.confirmDeleteBody")}
        confirmLabel={confirmRemove?.all ? t("settings.secureValues.deleteAll") : t("settings.secureValues.delete")}
        onConfirm={() => (confirmRemove ? remove(confirmRemove.all ? { all: true } : { id: confirmRemove.id }) : undefined)}
      />
    </SettingsCard>
    </>
  );
}

function SyncDevices({
  sync,
  busy,
  justAsked,
  onAction,
}: {
  sync: NonNullable<ReturnType<typeof useSavedValuesSync>["status"]>;
  busy: string | null;
  justAsked: boolean;
  onAction: (key: string, action: SavedValuesSyncAction) => Promise<void>;
}) {
  const s = useSettings();
  const t = useT();
  const [confirmDevice, setConfirmDevice] = useState<{ deviceId: string; name: string } | null>(null);
  const standing = sync.standing;
  const waiting = sync.waiting;
  const askAgain = {
    action: "askAgain" as const,
    button: t(justAsked ? "settings.secureValues.askedNow" : "settings.secureValues.askAgain"),
  };
  const askNames = waiting?.approvers?.join(" / ") || t("global.savedValuesDevices.otherDevice");
  const state =
    standing === "problem"
      ? { label: t("settings.secureValues.problem"), action: "startOver" as const, button: t("settings.secureValues.startOver") }
      : standing === "waiting" && waiting?.removed
        ? { label: t("settings.secureValues.removedHere"), ...askAgain }
        : standing === "waiting" && waiting?.declined
          ? { label: t("settings.secureValues.declined"), ...askAgain }
          : standing === "waiting" && (waiting?.skipped || waiting?.idle)
            ? sync.records > 0
              ? {
                  label: t("settings.secureValues.onOtherDevices", { names: askNames }),
                  sub: t("settings.secureValues.useHereHint"),
                  action: "askAgain" as const,
                  button: t(justAsked ? "settings.secureValues.askedNow" : "settings.secureValues.useHere"),
                }
              : {
                  label: t("settings.secureValues.notSyncingWith", { names: askNames }),
                  action: "askAgain" as const,
                  button: t(justAsked ? "settings.secureValues.askedNow" : "settings.secureValues.syncHere"),
                }
          : standing === "waiting" && waiting?.confirmed
            ? { label: t("settings.secureValues.waitingFor", { name: waiting.approver || t("global.savedValuesDevices.otherDevice") }) }
            : standing === "waiting" && waiting?.code
              ? {
                  label: t("global.savedValuesDevices.getTitle"),
                  sub: `${t("global.savedValuesDevices.matchTitle", {
                    name: waiting.approver || t("global.savedValuesDevices.otherDevice"),
                  })}: ${formatJoinCode(waiting.code)}`,
                  action: "confirm" as const,
                  button: t("global.savedValuesDevices.matches"),
                }
              : standing === "waiting"
                ? {
                    label: t("global.savedValuesDevices.getTitle"),
                    sub: waiting?.askFailed
                      ? t("settings.secureValues.askFailed")
                      : waiting?.askedAt
                        ? t("settings.secureValues.asked", { time: formatTime(waiting.askedAt), names: askNames })
                        : t("global.savedValuesDevices.getBody", { names: askNames }),
                    ...askAgain,
                  }
                : null;
  return (
    <>
      {state ? (
        <SettingsRow>
          <col {...s.settingsRowInfo}>
            <text w="full" {...s.settingsRowLabel}>{state.label}</text>
            {"sub" in state && state.sub ? <text w="full" {...s.settingsRowSublabel}>{state.sub}</text> : null}
          </col>
          {"action" in state && state.action ? (
            <row {...s.settingsRowControl}>
              <Button size="sm" disabled={busy !== null || (justAsked && state.action === "askAgain")} onPress={() => void onAction("standing", { action: state.action })}>{state.button}</Button>
            </row>
          ) : null}
        </SettingsRow>
      ) : null}
      {standing === "member" && sync.devices.length > 0 ? (
        <>
          <text w="full" {...s.settingsSubhead}>{t("settings.secureValues.devices")}</text>
          {sync.devices.map((device) => {
            const sameName = sync.devices.some((other) => other !== device && other.name === device.name);
            const details = [
              device.thisDevice ? t("settings.secureValues.thisComputer") : null,
              !device.thisDevice && device.quiet ? t("settings.secureValues.quiet") : null,
              sameName ? t("settings.secureValues.added", { added: formatWhen(device.addedAt) }) : null,
            ].filter(Boolean);
            return (
            <SettingsRow key={device.deviceId}>
              <col {...s.settingsRowInfo}>
                <text w="full" {...s.settingsRowLabel}>{device.name}</text>
                {details.length > 0 ? <text w="full" {...s.settingsRowSublabel}>{details.join(" · ")}</text> : null}
              </col>
              {device.thisDevice ? null : (
                <row {...s.settingsRowControl}>
                  <Button variant="danger" size="sm" disabled={busy !== null} onPress={() => setConfirmDevice({ deviceId: device.deviceId, name: device.name })}>{t("settings.secureValues.removeDevice")}</Button>
                </row>
              )}
            </SettingsRow>
            );
          })}
        </>
      ) : null}
      {sync.releases.length > 0 ? (
        <>
          <text w="full" {...s.settingsSubhead}>{t("settings.secureValues.cloudUses")}</text>
          {sync.releases.slice(0, 5).map((entry) => (
            <SettingsRow key={`${entry.at}:${entry.label}`}>
              <col {...s.settingsRowInfo}>
                <text w="full" {...s.settingsRowLabel}>{entry.label}</text>
                <text w="full" {...s.settingsRowSublabel}>
                  {[entry.taskName, formatWhen(entry.at), entry.refused ? t("settings.secureValues.refused") : null]
                    .filter(Boolean)
                    .join(" · ")}
                </text>
              </col>
            </SettingsRow>
          ))}
        </>
      ) : null}
      <ConfirmDialog
        id="settings-saved-values-device-remove"
        open={confirmDevice !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDevice(null);
        }}
        title={t("settings.secureValues.confirmRemoveDeviceTitle", { name: confirmDevice?.name ?? "" })}
        body={t("settings.secureValues.confirmRemoveDeviceBody")}
        confirmLabel={t("settings.secureValues.removeDevice")}
        onConfirm={() => (confirmDevice ? onAction(`device:${confirmDevice.deviceId}`, { action: "remove", deviceId: confirmDevice.deviceId }) : undefined)}
      />
    </>
  );
}
