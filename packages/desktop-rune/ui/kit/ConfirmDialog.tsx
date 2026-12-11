import { useEffect, useState } from "react";
import { font, fontSize, look, useTokens } from "../theme";
import { useT } from "../i18n";
import { Button } from "./Button";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "./Dialog";

const ERROR_TEXT = look(fontSize.sm, font.emphasisWeight, { lh: 1.5 });

export type ConfirmDialogProps = {
  id: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** One line on what happens; leave it out when the title says it all. */
  body?: string;
  /** The destructive action's words ("Delete", "Sign out"). */
  confirmLabel: string;
  /** Runs on confirm; the dialog shows its spinner while a returned promise runs, closes when it resolves and shows the error if it throws. */
  onConfirm: () => unknown;
};

/** Stella's one confirmation for a destructive action: title, optional line, secondary Cancel and a solid red confirm. */
export function ConfirmDialog({ id, open, onOpenChange, title, body, confirmLabel, onConfirm }: ConfirmDialogProps) {
  const tk = useTokens();
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) setError(null);
  }, [open]);
  const close = () => {
    if (!busy) onOpenChange(false);
  };
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog id={id} open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())} fit label={title}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
      </DialogHeader>
      {body ? <DialogDescription>{body}</DialogDescription> : null}
      {error ? (
        <text {...ERROR_TEXT} color={tk.c.destructive} w="full" px={24} pb={12} role="alert">
          {error}
        </text>
      ) : null}
      <row w="full" justify="end" gap={8} px={24} pb={20}>
        <Button id={`${id}-cancel`} size="lg" disabled={busy} onPress={close}>
          {t("common.cancel")}
        </Button>
        <Button id={`${id}-confirm`} variant="destructive" size="lg" busy={busy} onPress={() => void confirm()}>
          {confirmLabel}
        </Button>
      </row>
    </Dialog>
  );
}