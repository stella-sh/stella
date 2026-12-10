import { SettingsCard, SettingsCardDesc, SettingsRow } from "../../settings/parts";
import { Button, Dialog, DialogDescription, DialogHeader, DialogTitle } from "../../kit";
import { useSettings } from "../../settings/settings.styles";
import { useCallback, useLayoutEffect, useState } from "react";
import { useT } from "@/shared/i18n";
import { useCloudMemoryReimport } from "@/features/cloud/use-cloud-memory-reimport";
import { useMemorySyncStatus } from "@/features/cloud/use-memory-sync-status";
import { LocalMemoryEraseDialog, useLocalMemoryErase } from "./LocalMemoryErase";

const issueCopyKey = (code: string | null): string => {
  if (code === "stale_epoch" || code === "owner_generation_changed") {
    return "settings.cloudMemory.reimport.issues.stale";
  }
  if (code === "active") {
    return "settings.cloudMemory.reimport.issues.active";
  }
  if (code === "not_required") {
    return "settings.cloudMemory.reimport.issues.notRequired";
  }
  if (code === "unauthorized") {
    return "settings.cloudMemory.reimport.issues.unauthorized";
  }
  if (code === "account_unavailable") {
    return "settings.cloudMemory.reimport.issues.accountUnavailable";
  }
  if (code === "idempotency_conflict" || code === "invalid_response") {
    return "settings.cloudMemory.reimport.issues.unverifiable";
  }
  return "settings.cloudMemory.reimport.issues.failed";
};


export function CloudMemoryReimportSettings() {
  const s = useSettings();
  const t = useT();
  const {
    identity,
    phase,
    status,
    issueCode,
    eligible,
    disabled,
    authorizeReimport,
    retry,
  } = useCloudMemoryReimport();
  const memorySync = useMemorySyncStatus();
  const heldHere =
    memorySync?.phase === "held" && memorySync.heldReason === "wiped";
  const [confirmation, setConfirmation] = useState<"upload" | "erase" | null>(
    null,
  );
  const { state: eraseState, erase } = useLocalMemoryErase();

  useLayoutEffect(() => {
    setConfirmation(null);
  }, [
    identity?.accountScope,
    identity?.identityRevision,
    identity?.ownerSubject,
    status?.ownerGeneration,
    status?.memoryEpoch,
    status?.importDisposition,
  ]);

  const confirmImport = useCallback(() => {
    if (disabled) return;
    setConfirmation(null);
    void authorizeReimport();
  }, [authorizeReimport, disabled]);

  const confirmErase = useCallback(() => {
    setConfirmation(null);
    erase();
  }, [erase]);

  if (!identity || !eligible || !status) return null;

  return (
    <>
      <SettingsCard>
        <text role="heading" {...s.settingsCardTitle}>{t("settings.cloudMemory.reimport.title")}</text>
        <SettingsRow>
          <col {...s.settingsRowInfo}>
            <text w="full" {...s.settingsRowLabel}>
              {t("settings.cloudMemory.reimport.uploadLabel")}
            </text>
            {phase === "error" ? (
              <SettingsCardDesc error role="alert">
                {t(issueCopyKey(issueCode))}
              </SettingsCardDesc>
            ) : null}
          </col>
          <row {...s.settingsRowControl}>
            {phase === "error" ? (
              <Button size="sm" onPress={() => void retry()}>{t("common.tryAgain")}</Button>
            ) : (
              <Button size="sm" onPress={() => setConfirmation("upload")} disabled={disabled}>{phase === "authorizing" ? t("settings.cloudMemory.reimport.allowing") : t("settings.cloudMemory.reimport.allowUpload")}</Button>
            )}
          </row>
        </SettingsRow>
        {heldHere ? (
          <SettingsRow>
            <col {...s.settingsRowInfo}>
              <text w="full" {...s.settingsRowLabel}>{t("settings.cloudMemory.thisComputer")}</text>
              <text w="full" {...s.settingsRowSublabel} role="status">
                {t("settings.cloudMemory.reimport.syncPaused")}
              </text>
              {eraseState.kind === "failed" ? (
                <SettingsCardDesc error role="alert">
                  {eraseState.error}
                </SettingsCardDesc>
              ) : null}
            </col>
            <row {...s.settingsRowControl}>
              <Button variant="danger" size="sm" onPress={() => setConfirmation("erase")} disabled={eraseState.kind === "erasing"}>{eraseState.kind === "erasing"
                  ? t("settings.cloudMemory.localErase.erasing")
                  : t("settings.cloudMemory.localErase.eraseHere")}</Button>
            </row>
          </SettingsRow>
        ) : null}
      </SettingsCard>

      <Dialog id="cloud-memory-reimport-settings" open={confirmation === "upload"} onOpenChange={(open) => {
          if (!open) setConfirmation(null);
        }} fit>
          <DialogHeader>
            <DialogTitle>{t("settings.cloudMemory.reimport.confirmTitle")}</DialogTitle>
        </DialogHeader>
          <DialogDescription>
              {t("settings.cloudMemory.reimport.confirmBody")}
            </DialogDescription>
          <row w="full" justify="end" gap={8} px={24} pb={20}>
            <Button size="lg" onPress={() => setConfirmation(null)}>{t("common.cancel")}</Button>
            <Button variant="primary" size="lg" onPress={confirmImport} disabled={disabled}>{t("settings.cloudMemory.reimport.allowUpload")}
            </Button>
          </row>
      </Dialog>

      <LocalMemoryEraseDialog
        id="cloud-memory-reimport-settings-2"
        open={confirmation === "erase"}
        description={t("settings.cloudMemory.reimport.eraseDescription", { personality: "PERSONALITY.md", memories: "memories/" })}
        onCancel={() => setConfirmation(null)}
        onErase={confirmErase}
      />
    </>
  );
}
