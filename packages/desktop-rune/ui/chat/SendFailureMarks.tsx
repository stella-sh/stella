import { stellaUsageLimitOf, stripStellaUsageLimitMark } from "@stella/contracts/stella-usage-limit";
import { browserAttachmentUploads, useBrowserAttachmentUploads } from "@/features/cloud/browser-chat-attachments";
import { removeNotSent, retryNotSent } from "@/features/chat/not-sent-recovery";
import { SEND_NOT_SENT, SEND_NOT_TAKEN } from "@/features/chat/pi/desktop-send-outbox";
import { PI_CHAT_UNCONFIRMED_SEND } from "@stella/contracts/pi-chat";
import { useT } from "@/shared/i18n";
import { Button } from "../kit";
import { APP_TRACKING, radius, useTokens, fontSize, fixed } from "../theme";

const MARK_SHADOW = fixed.shade(0.25);

export const isBrowserUploadId = (id: string | undefined): id is string => Boolean(id?.startsWith("upload-"));

const KNOWN_SEND_FAILURES: Record<string, string> = {
  [SEND_NOT_SENT]: "app.chat.sendFailure.notSentReason",
  [SEND_NOT_TAKEN]: "app.chat.sendFailure.runtimeNotResponding",
  [PI_CHAT_UNCONFIRMED_SEND]: "app.chat.sendFailure.unconfirmed",
};

const MARK_TEXT = { size: fontSize.sm, lineHeight: 17.4, tracking: APP_TRACKING };

export function UploadFailedMark({ uploadId, at = { left: 4, bottom: 4 } }: { uploadId: string; at?: { left: number; bottom: number } }) {
  const t = useTokens();
  const tr = useT();
  const uploads = useBrowserAttachmentUploads();
  const upload = uploads.find((entry) => entry.id === uploadId);
  if (upload?.status !== "error") return null;
  return (
    <box
      absolute={at}
      raise={1}
      w={16}
      h={16}
      center
      radius={radius.full}
      border={t.c.background}
      borderWidth={1.5}
      fill={t.c.destructive}
      shadow={[1, 3, MARK_SHADOW]}
      role="button"
      focusable
      cursor="pointer"
      title={tr("app.chat.sendFailure.uploadFailedTitle", { error: upload.error ?? tr("app.chat.sendFailure.uploadFailed") })}
      label={tr("app.chat.sendFailure.retryUpload", { name: upload.name })}
      onPress={() => browserAttachmentUploads.retry(uploadId)}
    >
      <text size={fontSize["2xs"]} weight={600} lineHeight={10} color={t.c.destructiveForeground}>
        !
      </text>
    </box>
  );
}

export function SendFailedMark({ clientMsgId, reason }: { clientMsgId: string; reason: string }) {
  const t = useTokens();
  const tr = useT();
  return (
    <row justify="end" align="center" gap={6} mt={4} title={KNOWN_SEND_FAILURES[reason] ? tr(KNOWN_SEND_FAILURES[reason]) : stripStellaUsageLimitMark(reason)}>
      {stellaUsageLimitOf(reason) ? (
        <box w={6} h={6} radius={radius.full} fill={t.c.textMuted} opacity={0.6} />
      ) : (
        <box w={14} h={14} center radius={radius.full} fill={t.c.destructive}>
          <text size={fontSize["2xs"]} weight={600} lineHeight={9} color={t.c.destructiveForeground}>
            !
          </text>
        </box>
      )}
      <text {...MARK_TEXT} color={t.c.textMuted}>
        {tr("app.chat.sendFailure.notSent")}
      </text>
      <row gap={2} align="center">
        <Button variant="ghost" size="sm" onPress={() => retryNotSent(clientMsgId)}>
          {tr("app.chat.sendFailure.retry")}
        </Button>
        <Button variant="ghost" size="sm" onPress={() => removeNotSent(clientMsgId)}>
          {tr("app.chat.sendFailure.remove")}
        </Button>
      </row>
    </row>
  );
}
