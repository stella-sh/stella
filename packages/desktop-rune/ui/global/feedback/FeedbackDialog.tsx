import { Button, Checkbox, showToast, Dialog, DialogCloseButton, DialogHeader, DialogTitle, TextField } from "../../kit";
import { useAccountDialogs } from "./account-dialogs.styles";
import { useCallback, useState } from "react";
import {
  FEEDBACK_CONTACT_MAX_CHARS,
  FEEDBACK_MAX_CHARS,
} from "@stella/contracts/backend/preferences";
import { useCurrentUser } from "@/global/auth/hooks/use-current-user";
import { backendClient } from "@/platform/backend/backend-client";
import { useT } from "@/shared/i18n";
import { readFeedbackClientInfo } from "@/shell/sidebar/feedback-client-info";

interface FeedbackDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmitted?: () => void;
}

export const FEEDBACK_MAX_LENGTH = FEEDBACK_MAX_CHARS;

interface FeedbackFormProps {
  onCancel: () => void;
  onSubmitted?: () => void;
}

const FeedbackForm = ({ onCancel, onSubmitted }: FeedbackFormProps) => {
  const s = useAccountDialogs();
  const t = useT();
  const { user, hasConnectedAccount } = useCurrentUser();
  const accountEmail = hasConnectedAccount ? user?.email : undefined;
  const [text, setText] = useState("");
  const [contact, setContact] = useState("");
  const [anonymous, setAnonymous] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const sendAnonymously = Boolean(accountEmail) && anonymous;

  const handleSubmit = useCallback(async () => {
    const trimmed = text.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      const info = await readFeedbackClientInfo();
      const trimmedContact = accountEmail ? "" : contact.trim();
      await backendClient.call("feedback.submit", {
        message: trimmed,
        platform: info.platform,
        ...(info.appVersion ? { appVersion: info.appVersion } : {}),
        ...(trimmedContact ? { contact: trimmedContact } : {}),
        ...(sendAnonymously ? { anonymous: true } : {}),
      });
      onCancel();
      onSubmitted?.();
      showToast({
        title: t("shell.sidebar.feedback.toasts.sentTitle"),
        description: t("shell.sidebar.feedback.toasts.sentDescription"),
      });
    } catch (error) {
      const description =
        error instanceof Error ? error.message : t("chat.tryAgainHint");
      showToast({
        title: t("shell.sidebar.feedback.toasts.failedTitle"),
        description,
        variant: "error",
      });
    } finally {
      setSubmitting(false);
    }
  }, [text, contact, accountEmail, sendAnonymously, submitting, onCancel, onSubmitted, t]);

  // Both lines share one box, sized by the longer, so the checkbox swaps the words without moving the dialog.
  const namedLine = t("shell.sidebar.feedback.description");
  const anonymousLine = t("shell.sidebar.feedback.descriptionAnonymous");
  const [tallLine, shortLine] = namedLine.length >= anonymousLine.length ? [namedLine, anonymousLine] : [anonymousLine, namedLine];
  const describedLine = sendAnonymously ? anonymousLine : namedLine;

  return (
    <>
      {accountEmail ? (
        <box w="full">
          <text w="full" {...s.sidebarFeedbackDescription} hidden={describedLine !== tallLine}>
            {tallLine}
          </text>
          <text absolute={{ left: 0, top: 0, right: 0 }} {...s.sidebarFeedbackDescription} hidden={describedLine === tallLine}>
            {shortLine}
          </text>
        </box>
      ) : (
        <text w="full" {...s.sidebarFeedbackDescription}>
          {t("shell.sidebar.feedback.descriptionSignedOut")}
        </text>
      )}
      <col w="full" {...s.sidebarFeedbackBody}>
        <TextField id="feedback-text" multiline hideLabel label={t("shell.sidebar.feedback.fieldLabel")} placeholder={t("shell.sidebar.feedback.placeholder")} rows={5} maxLength={FEEDBACK_MAX_LENGTH} value={text} onValueChange={setText} autoFocus disabled={submitting} />
        <row w="full" {...s.sidebarFeedbackFooter}>
          {accountEmail ? (
            <Checkbox id="feedback-anonymous" checked={anonymous} onCheckedChange={setAnonymous} label={t("shell.sidebar.feedback.anonymous")} disabled={submitting} />
          ) : null}
          <text grow={1} {...s.sidebarFeedbackCharacterCount}>
            {`${text.length.toLocaleString()} / ${FEEDBACK_MAX_LENGTH.toLocaleString()}`}
          </text>
        </row>
        {accountEmail ? null : (
          <col w="full" {...s.sidebarFeedbackContact}>
            <TextField id="feedback-contact" label={t("shell.sidebar.feedback.contactLabel")} placeholder={t("shell.sidebar.feedback.contactPlaceholder")} maxLength={FEEDBACK_CONTACT_MAX_CHARS} value={contact} onValueChange={setContact} inputMode="email" autofill="email" spellcheck={false} disabled={submitting} />
          </col>
        )}
      </col>
      <row {...s.sidebarConfirmActions}>
        <Button size="lg" onPress={onCancel} disabled={submitting}>{t("common.cancel")}</Button>
        <Button variant="primary" size="lg" onPress={() => {
            void handleSubmit();
          }} disabled={submitting || text.trim().length === 0}>{submitting
            ? t("shell.sidebar.feedback.sending")
            : t("shell.sidebar.feedback.send")}</Button>
      </row>
    </>
  );
};

export const FeedbackDialog = ({
  open,
  onOpenChange,
  onSubmitted,
}: FeedbackDialogProps) => {
  const t = useT();
  const handleClose = useCallback(() => onOpenChange(false), [onOpenChange]);

  return (
    <Dialog id="feedback-dialog" open={open} onOpenChange={onOpenChange} fit>
        <DialogHeader>
          <DialogTitle>{t("shell.sidebar.feedback.title")}</DialogTitle>
          <DialogCloseButton />
        </DialogHeader>
        <FeedbackForm onCancel={handleClose} onSubmitted={onSubmitted} />
    </Dialog>
  );
};
