import { SettingsCard, SettingsCardDesc, SettingsRow } from "../../settings/parts";
import { Button, Dialog, DialogDescription, DialogHeader, DialogTitle } from "../../kit";
import { useSettings } from "../../settings/settings.styles";
import { useCallback, useLayoutEffect, useState } from "react";
import { useT } from "@/shared/i18n";
import { useCloudMemoryReimport } from "@/features/cloud/use-cloud-memory-reimport";
import { useMemorySyncStatus } from "@/features/cloud/use-memory-sync-status";

const issueCopy = (code: string | null): string => {
  if (code === "stale_epoch" || code === "owner_generation_changed") {
    return "Your account or Memory epoch changed. Reload the authoritative status before trying again.";
  }
  if (code === "active") {
    return "A cloud Memory wipe is active. Memory can't be uploaded until it finishes.";
  }
  if (code === "not_required") {
    return "This Memory epoch no longer requires upload authorization. Reload its authoritative status.";
  }
  if (code === "unauthorized") {
    return "The signed-in cloud session changed. Reconnect before uploading Memory.";
  }
  if (code === "account_unavailable") {
    return "Cloud data for this account is temporarily unavailable.";
  }
  if (code === "idempotency_conflict" || code === "invalid_response") {
    return "Stella could not verify this authorization safely. Reload status before starting a new attempt.";
  }
  return "Stella could not verify the cloud Memory upload authorization.";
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
  const [eraseState, setEraseState] = useState<
    { kind: "idle" } | { kind: "erasing" } | { kind: "failed"; error: string }
  >({ kind: "idle" });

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
    const api = window.desktop?.memorySync;
    if (!api) return;
    setEraseState({ kind: "erasing" });
    void api
      .eraseLocal()
      .then((result) =>
        setEraseState(
          result.ok ? { kind: "idle" } : { kind: "failed", error: result.error },
        ),
      )
      .catch((error: unknown) =>
        setEraseState({
          kind: "failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
  }, []);

  if (!identity || !eligible || !status) return null;

  return (
    <>
      <SettingsCard>
        <text role="heading" {...s.settingsCardTitle}>Memory from before the erase</text>
        <SettingsRow>
          <col {...s.settingsRowInfo}>
            <text w="full" {...s.settingsRowLabel}>
              Upload Memory kept on computers
            </text>
            {phase === "error" ? (
              <SettingsCardDesc error role="alert">
                {issueCopy(issueCode)}
              </SettingsCardDesc>
            ) : null}
          </col>
          <row {...s.settingsRowControl}>
            {phase === "error" ? (
              <Button size="sm" onPress={() => void retry()}>{t("common.tryAgain")}</Button>
            ) : (
              <Button size="sm" onPress={() => setConfirmation("upload")} disabled={disabled}>{phase === "authorizing" ? "Allowing…" : "Allow upload"}</Button>
            )}
          </row>
        </SettingsRow>
        {heldHere ? (
          <SettingsRow>
            <col {...s.settingsRowInfo}>
              <text w="full" {...s.settingsRowLabel}>This computer</text>
              <text w="full" {...s.settingsRowSublabel} role="status">
                Sync paused. Erase to start from the cloud's Memory.
              </text>
              {eraseState.kind === "failed" ? (
                <SettingsCardDesc error role="alert">
                  {eraseState.error}
                </SettingsCardDesc>
              ) : null}
            </col>
            <row {...s.settingsRowControl}>
              <Button variant="danger" size="sm" onPress={() => setConfirmation("erase")} disabled={eraseState.kind === "erasing"}>{eraseState.kind === "erasing"
                  ? "Erasing…"
                  : "Erase on this computer"}</Button>
            </row>
          </SettingsRow>
        ) : null}
      </SettingsCard>

      <Dialog id="cloud-memory-reimport-settings" open={confirmation === "upload"} onOpenChange={(open) => {
          if (!open) setConfirmation(null);
        }} fit>
          <DialogHeader>
            <DialogTitle>Allow Memory upload for this account?</DialogTitle>
        </DialogHeader>
          <DialogDescription>
              Every computer signed in to this account that kept Memory from
              before the erase merges it into the cloud's new Memory. This
              computer starts right away. What was erased from the cloud stays
              erased. Skills are unaffected.
            </DialogDescription>
          <row w="full" justify="end" gap={8} px={24} pb={20}>
            <Button size="lg" onPress={() => setConfirmation(null)}>{t("common.cancel")}</Button>
            <Button variant="primary" size="lg" onPress={confirmImport} disabled={disabled}>Allow upload
            </Button>
          </row>
      </Dialog>

      <Dialog id="cloud-memory-reimport-settings-2" open={confirmation === "erase"} onOpenChange={(open) => {
          if (!open) setConfirmation(null);
        }} fit>
          <DialogHeader>
            <DialogTitle>Erase this computer's Memory?</DialogTitle>
        </DialogHeader>
          <DialogDescription>
              Deletes PERSONALITY.md and the Markdown files
              under memories/ in this computer's Stella folder, then syncs with
              the cloud's Memory. Other computers keep theirs. This cannot be
              undone.
            </DialogDescription>
          <row w="full" justify="end" gap={8} px={24} pb={20}>
            <Button size="lg" onPress={() => setConfirmation(null)}>{t("common.cancel")}</Button>
            <Button variant="destructive" size="lg" onPress={confirmErase}>Erase
            </Button>
          </row>
      </Dialog>
    </>
  );
}
