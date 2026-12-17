import { SettingsCard, SettingsCardDesc, SettingsRow } from "../../settings/parts";
import { Button, Dialog, DialogDescription, DialogHeader, DialogTitle, TextField } from "../../kit";
import { useSettings } from "../../settings/settings.styles";
import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { useT } from "@/shared/i18n";
import type { MemoryWipeJob } from "@stella/contracts/backend/home";
import { useCloudMemoryWipe } from "@/features/cloud/use-cloud-memory-wipe";

const CONFIRM_WORD = "ERASE";

const stageCopyKey = (job: MemoryWipeJob): string => {
  if (job.stage === "sweeping") {
    return "settings.cloudMemory.wipe.stages.sweeping";
  }
  if (job.stage === "metadata") {
    return "settings.cloudMemory.wipe.stages.metadata";
  }
  if (job.stage === "releasing") {
    return "settings.cloudMemory.wipe.stages.releasing";
  }
  return "settings.cloudMemory.wipe.stages.completed";
};

const issueCopyKey = (code: string | null): string => {
  if (code === "stale_epoch" || code === "owner_generation_changed") {
    return "settings.cloudMemory.wipe.issues.stale";
  }
  if (code === "active") {
    return "settings.cloudMemory.wipe.issues.active";
  }
  if (code === "unauthorized") {
    return "settings.cloudMemory.wipe.issues.unauthorized";
  }
  if (code === "account_unavailable") {
    return "settings.cloudMemory.wipe.issues.accountUnavailable";
  }
  if (code === "idempotency_conflict" || code === "invalid_response") {
    return "settings.cloudMemory.wipe.issues.unverifiable";
  }
  return "settings.cloudMemory.wipe.issues.failed";
};


export function CloudMemoryWipeSettings() {
  const s = useSettings();
  const t = useT();
  const {
    identity,
    phase,
    status,
    issueCode,
    disabled,
    startWipe,
    refresh,
    retry,
  } = useCloudMemoryWipe();
  const identityKey = identity
    ? `${identity.accountScope}:${identity.identityRevision}:${identity.ownerSubject}`
    : null;
  const [confirmationStep, setConfirmationStep] = useState<0 | 1 | 2>(0);
  const [confirmationText, setConfirmationText] = useState("");

  useLayoutEffect(() => {
    setConfirmationStep(0);
    setConfirmationText("");
  }, [identityKey]);

  const closeConfirmation = useCallback(() => {
    setConfirmationStep(0);
    setConfirmationText("");
  }, []);

  const confirmWipe = useCallback(() => {
    if (confirmationText !== CONFIRM_WORD || disabled) return;
    closeConfirmation();
    void startWipe();
  }, [closeConfirmation, confirmationText, disabled, startWipe]);

  const progress = useMemo(() => {
    const job = status?.job;
    if (!job) return null;
    return t("settings.cloudMemory.wipe.progress", {
      objects: job.objectsDeleted.toLocaleString(),
      rows: job.rowsDeleted.toLocaleString(),
    });
  }, [status?.job, t]);

  if (!identity) return null;

  const activeJob = status?.state === "wiping" ? status.job : null;
  const completedJob =
    status?.state === "open" && status.job?.stage === "completed"
      ? status.job
      : null;

  return (
    <>
      <SettingsCard>
        <text role="heading" {...s.settingsCardTitle}>{t("settings.cloudMemory.wipe.title")}</text>

        {phase === "loading" ? (
          <text w="full" {...s.settingsRowSublabel} role="status">
            {t("common.loading")}
          </text>
        ) : null}

        {activeJob ? (
          <SettingsRow>
            <col {...s.settingsRowInfo}>
              <text w="full" {...s.settingsRowLabel} role="status">
                {t("settings.cloudMemory.wipe.erasing")}
              </text>
              <text w="full" {...s.settingsRowSublabel}>
                {t(stageCopyKey(activeJob))}
              </text>
              <text w="full" {...s.settingsRowSublabel}>{progress}</text>
              {activeJob.lastErrorCode ? (
                <text w="full" {...s.settingsRowSublabel} role="status">
                  {t("settings.cloudMemory.wipe.retrying")}
                </text>
              ) : null}
            </col>
            <row {...s.settingsRowControl}>
              <Button size="sm" onPress={() => void refresh()}>{t("settings.cloudMemory.wipe.refreshStatus")}
              </Button>
            </row>
          </SettingsRow>
        ) : null}

        {completedJob ? (
          <SettingsRow>
            <col {...s.settingsRowInfo}>
              <text w="full" {...s.settingsRowLabel} role="status">
                {t("settings.cloudMemory.wipe.completed")}
              </text>
              <text w="full" {...s.settingsRowSublabel}>{progress}</text>
            </col>
          </SettingsRow>
        ) : null}

        {phase === "error" ? (
          <SettingsRow>
            <col {...s.settingsRowInfo}>
              <SettingsCardDesc error role="alert">
                {t(issueCopyKey(issueCode))}
              </SettingsCardDesc>
            </col>
            <row {...s.settingsRowControl}>
              <Button size="sm" onPress={() => void retry()}>{t("common.tryAgain")}</Button>
            </row>
          </SettingsRow>
        ) : null}

        <SettingsRow>
          <col {...s.settingsRowInfo}>
            <text w="full" {...s.settingsRowSublabel}>
              {t("settings.cloudMemory.wipe.cannotUndo")}
            </text>
          </col>
          <row {...s.settingsRowControl}>
            <Button variant="danger" size="sm" onPress={() => setConfirmationStep(1)} disabled={disabled}>{phase === "starting" ? t("settings.cloudMemory.wipe.starting") : t("settings.cloudMemory.wipe.erase")}</Button>
          </row>
        </SettingsRow>
      </SettingsCard>

      <Dialog id="cloud-memory-wipe-settings" open={confirmationStep === 1} onOpenChange={(open) => {
          if (!open) closeConfirmation();
        }} fit>
          <DialogHeader>
            <DialogTitle>{t("settings.cloudMemory.wipe.confirmTitle")}</DialogTitle>
        </DialogHeader>
          <DialogDescription>
              {t("settings.cloudMemory.wipe.confirmBody")}
            </DialogDescription>
          <row w="full" justify="end" gap={8} px={24} pb={20}>
            <Button size="lg" onPress={closeConfirmation}>{t("common.cancel")}</Button>
            <Button variant="destructive" size="lg" onPress={() => setConfirmationStep(2)}>{t("common.continue")}</Button>
          </row>
      </Dialog>

      <Dialog id="cloud-memory-wipe-settings-2" open={confirmationStep === 2} onOpenChange={(open) => {
          if (!open) closeConfirmation();
        }} fit>
          <DialogHeader>
            <DialogTitle>{t("settings.cloudMemory.wipe.finalTitle")}</DialogTitle>
        </DialogHeader>
          <DialogDescription>
              {t("settings.cloudMemory.wipe.finalBody", { word: CONFIRM_WORD })}
            </DialogDescription>
          <TextField id="cloud-memory-wipe-confirm" label={t("settings.cloudMemory.wipe.typeToConfirm", { word: CONFIRM_WORD })} value={confirmationText} onValueChange={setConfirmationText} spellcheck={false} autocorrect={false} autocapitalize="characters" />
          <row w="full" justify="end" gap={8} px={24} pb={20}>
            <Button size="lg" onPress={closeConfirmation}>{t("common.cancel")}</Button>
            <Button variant="destructive" size="lg" onPress={confirmWipe} disabled={confirmationText !== CONFIRM_WORD || disabled}>{t("settings.cloudMemory.wipe.erasePermanently")}
            </Button>
          </row>
      </Dialog>
    </>
  );
}
