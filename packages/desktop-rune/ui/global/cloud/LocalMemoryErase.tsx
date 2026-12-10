import { SettingsCard, SettingsCardDesc, SettingsRow } from "../../settings/parts";
import { Button, Dialog, DialogDescription, DialogHeader, DialogTitle, showToast } from "../../kit";
import { useSettings } from "../../settings/settings.styles";
import { useCallback, useState } from "react";
import { useT } from "@/shared/i18n";

export type LocalMemoryEraseState = { kind: "idle" } | { kind: "erasing" } | { kind: "failed"; error: string };

export function useLocalMemoryErase() {
  const [state, setState] = useState<LocalMemoryEraseState>({ kind: "idle" });
  const erase = useCallback(() => {
    const api = window.desktop?.memorySync;
    if (!api) return;
    setState({ kind: "erasing" });
    void api
      .eraseLocal()
      .then((result) => {
        setState(result.ok ? { kind: "idle" } : { kind: "failed", error: result.error });
        if (result.ok) showToast("Memory erased on this computer");
      })
      .catch((error: unknown) =>
        setState({ kind: "failed", error: error instanceof Error ? error.message : String(error) }),
      );
  }, []);
  return { state, erase, available: Boolean(window.desktop?.memorySync) };
}

export function LocalMemoryEraseDialog({
  id,
  open,
  description,
  onCancel,
  onErase,
}: {
  id: string;
  open: boolean;
  description: string;
  onCancel: () => void;
  onErase: () => void;
}) {
  const t = useT();
  return (
    <Dialog id={id} open={open} onOpenChange={(next) => {
        if (!next) onCancel();
      }} fit>
      <DialogHeader>
        <DialogTitle>Erase this computer's Memory?</DialogTitle>
      </DialogHeader>
      <DialogDescription>{description}</DialogDescription>
      <row w="full" justify="end" gap={8} px={24} pb={20}>
        <Button size="lg" onPress={onCancel}>{t("common.cancel")}</Button>
        <Button variant="destructive" size="lg" onPress={onErase}>Erase</Button>
      </row>
    </Dialog>
  );
}

/** Signed out: this computer's Memory is all there is, so it is erased here. */
export function LocalMemoryEraseSettings() {
  const s = useSettings();
  const { state, erase, available } = useLocalMemoryErase();
  const [confirming, setConfirming] = useState(false);
  if (!available) return null;
  return (
    <>
      <SettingsCard>
        <text role="heading" {...s.settingsCardTitle}>Erase Memory</text>
        <SettingsRow>
          <col {...s.settingsRowInfo}>
            <text w="full" {...s.settingsRowLabel}>This computer</text>
            {state.kind === "failed" ? (
              <SettingsCardDesc error role="alert">
                {state.error}
              </SettingsCardDesc>
            ) : null}
          </col>
          <row {...s.settingsRowControl}>
            <Button variant="danger" size="sm" onPress={() => setConfirming(true)} disabled={state.kind === "erasing"}>{state.kind === "erasing" ? "Erasing…" : "Erase on this computer"}</Button>
          </row>
        </SettingsRow>
      </SettingsCard>
      <LocalMemoryEraseDialog
        id="local-memory-erase-settings"
        open={confirming}
        description="Deletes PERSONALITY.md, everything under memories/ and Memory's backups in this computer's Stella folder. This cannot be undone."
        onCancel={() => setConfirming(false)}
        onErase={() => {
          setConfirming(false);
          erase();
        }}
      />
    </>
  );
}