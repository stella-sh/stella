import { useState, useSyncExternalStore } from "react";
import { SOCIAL_LIMITS, SOCIAL_REPORT_REASONS, type SocialReportReason, type SocialReportTarget } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { Button, Checkbox, ConfirmDialog, Dialog, DialogCloseButton, DialogDescription, DialogHeader, DialogTitle, showToast, TextField } from "../../kit";
import { fontSize, look, radius, useTokens, mixOklch } from "../../theme";
import { socialCall } from "./social-source";
import { messagesNav } from "./messages-nav";
import { onMessagesAccountChange } from "./outbox";

type Open =
  | { kind: "delete"; conversationId: string; seq: number }
  | { kind: "block"; personId: string; name: string }
  | { kind: "report"; target: SocialReportTarget; personId?: string; name: string }
  | { kind: "leave"; conversationId: string; title: string }
  | { kind: "openFile"; name: string; ext: string; from: string; open: () => void };

let current: Open | null = null;
const listeners = new Set<() => void>();
const set = (next: Open | null) => {
  current = next;
  listeners.forEach((l) => l());
};

onMessagesAccountChange(() => set(null));

export const messageDialogs = {
  open: (target: Open) => set(target),
  close: () => set(null),
};

const useOpen = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );

/** Delete, block and report confirmations for anything in Messages. */
export function MessageDialogs() {
  const t = useT();
  const open = useOpen();
  const close = (v: boolean) => {
    if (!v) messageDialogs.close();
  };
  return (
    <>
      <ConfirmDialog
        id="messages-delete-dialog"
        open={open?.kind === "delete"}
        onOpenChange={close}
        title={t("messages.dialogs.deleteTitle")}
        body={t("messages.dialogs.deleteBody")}
        confirmLabel={t("messages.actions.delete")}
        onConfirm={async () => {
          if (open?.kind === "delete") await socialCall("social.delete", { conversationId: open.conversationId, seq: open.seq });
        }}
      />
      <ConfirmDialog
        id="messages-block-dialog"
        open={open?.kind === "block"}
        onOpenChange={close}
        title={t("messages.dialogs.blockTitle", { name: open?.kind === "block" ? open.name : "" })}
        body={t("messages.dialogs.blockBody")}
        confirmLabel={t("messages.dialogs.blockConfirm")}
        onConfirm={async () => {
          if (open?.kind === "block") await socialCall("social.block", { personId: open.personId });
        }}
      />
      <ConfirmDialog
        id="messages-leave-dialog"
        open={open?.kind === "leave"}
        onOpenChange={close}
        title={t("messages.dialogs.leaveTitle", { title: open?.kind === "leave" ? open.title : "" })}
        body={t("messages.dialogs.leaveBody")}
        confirmLabel={t("messages.dialogs.leaveConfirm")}
        onConfirm={async () => {
          if (open?.kind !== "leave") return;
          await socialCall("social.leave", { conversationId: open.conversationId });
          if (messagesNav.get().conversationId === open.conversationId) messagesNav.leaveConversation();
        }}
      />
      <ConfirmDialog
        id="messages-open-file-dialog"
        open={open?.kind === "openFile"}
        onOpenChange={close}
        title={t("messages.dialogs.openFileTitle", { name: open?.kind === "openFile" ? open.name : "" })}
        body={t("messages.dialogs.openFileBody", { ext: open?.kind === "openFile" ? open.ext : "", name: open?.kind === "openFile" ? open.from : "" })}
        confirmLabel={t("messages.dialogs.openFileConfirm")}
        onConfirm={() => {
          if (open?.kind === "openFile") open.open();
        }}
      />
      {open?.kind === "report" ? <ReportDialog key={JSON.stringify(open.target)} open={open} /> : null}
    </>
  );
}

function ReportDialog({ open }: { open: Extract<Open, { kind: "report" }> }) {
  const t = useT();
  const tk = useTokens();
  const [reason, setReason] = useState<SocialReportReason | null>(null);
  const [note, setNote] = useState("");
  const [block, setBlock] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (!reason) return;
    setBusy(true);
    setError(null);
    try {
      await socialCall("social.report", { target: open.target, reason, ...(note.trim() ? { note: note.trim() } : {}), ...(block && open.personId ? { block: true } : {}) });
      messageDialogs.close();
      showToast(t("messages.dialogs.reported"));
    } catch {
      setError(t("messages.failed"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog id="messages-report-dialog" open onOpenChange={(v) => !v && messageDialogs.close()} size="sm" fit label={t("messages.dialogs.reportTitle")}>
      <DialogHeader>
        <DialogTitle>{open.target.kind === "message" ? t("messages.dialogs.reportMessage") : open.name ? t("messages.dialogs.reportPerson", { name: open.name }) : t("messages.dialogs.reportTitle")}</DialogTitle>
        <DialogCloseButton />
      </DialogHeader>
      <DialogDescription>{t("messages.dialogs.reportBody")}</DialogDescription>
      <col w="full" px={24} pt={14} pb={20} gap={14}>
        <col w="full" gap={2}>
          {SOCIAL_REPORT_REASONS.map((r) => (
            <row
              key={r}
              id={`messages-report-${r}`}
              role="radio"
              selected={reason === r}
              focusable
              w="full"
              h={36}
              px={10}
              gap={10}
              align="center"
              radius={radius.lg}
              fill={reason === r ? mixOklch(tk.c.primary, tk.dark ? 18 : 10, "transparent") : "transparent"}
              hover={mixOklch(tk.c.foreground, tk.dark ? 8 : 5, "transparent")}
              onPress={() => setReason(r)}
            >
              <box w={16} h={16} radius={radius.full} border={reason === r ? tk.c.primary : tk.c.borderStrong} borderWidth={reason === r ? 5 : 1.5} />
              <text {...look(fontSize.base, 450)} color={tk.c.textStrong}>
                {t(`messages.reasons.${r}`)}
              </text>
            </row>
          ))}
        </col>
        <TextField id="messages-report-note" value={note} onValueChange={(v) => setNote(v.slice(0, SOCIAL_LIMITS.reportNoteMaxChars))} placeholder={t("messages.dialogs.reportNote")} multiline rows={3} />
        {open.personId ? (
          <Checkbox id="messages-report-block" checked={block} onCheckedChange={setBlock} label={t("messages.dialogs.alsoBlock", { name: open.name })} />
        ) : null}
        {error ? (
          <text {...look(fontSize.sm, 500)} color={tk.c.danger}>
            {error}
          </text>
        ) : null}
        <row w="full" gap={8} justify="end">
          <Button id="messages-report-cancel" variant="ghost" onPress={() => messageDialogs.close()}>
            {t("messages.dialogs.cancel")}
          </Button>
          <Button id="messages-report-send" variant="destructive" disabled={!reason || busy} onPress={() => void submit()}>
            {t("messages.dialogs.reportSend")}
          </Button>
        </row>
      </col>
    </Dialog>
  );
}