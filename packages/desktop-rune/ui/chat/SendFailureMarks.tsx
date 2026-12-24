import { useEffect, useState, useSyncExternalStore } from "react";
import { stellaUsageLimitOf, stripStellaUsageLimitMark } from "@stella/contracts/stella-usage-limit";
import { useT } from "@/shared/i18n";
import { browserAttachmentUploads, useBrowserAttachmentUploads } from "@/features/cloud/browser-chat-attachments";
import { removeNotSent, retryNotSent } from "@/features/chat/not-sent-recovery";
import { SEND_NOT_SENT, SEND_NOT_TAKEN } from "@/features/chat/pi/desktop-send-outbox";
import { PI_CHAT_UNCONFIRMED_SEND } from "@stella/contracts/pi-chat";
import { ACCOUNT_SUSPENDED_MESSAGE, NETWORK_SUSPENDED_MESSAGE } from "@stella/contracts/suspension";
import { Button } from "../kit";
import { APP_TRACKING, radius, useTokens, fontSize, fixed } from "../theme";

const MARK_SHADOW = fixed.shade(0.25);

export const isBrowserUploadId = (id: string | undefined): id is string => Boolean(id?.startsWith("upload-"));

const KNOWN_SEND_FAILURES: Record<string, string> = {
  [SEND_NOT_SENT]: "app.chat.sendFailure.notSentReason",
  [SEND_NOT_TAKEN]: "app.chat.sendFailure.runtimeNotResponding",
  [PI_CHAT_UNCONFIRMED_SEND]: "app.chat.sendFailure.unconfirmed",
};

/** Refusals that sending again can't change: the mark says why in place of "Not sent", and offers no Retry. */
const REFUSED_FOR_GOOD: Record<string, string> = {
  [ACCOUNT_SUSPENDED_MESSAGE]: "cloudPlacement.errors.ownerSuspended",
  [NETWORK_SUSPENDED_MESSAGE]: "app.chat.sendFailure.networkUnavailable",
};

const MARK_TEXT = { size: fontSize.sm, lineHeight: 17.4, tracking: APP_TRACKING };

export function UploadFailedMark({ uploadId, at = { left: 4, bottom: 4 } }: { uploadId: string; at?: { left: number; bottom: number } }) {
  const t = useTokens();
  const tr = useT();
  const uploads = useBrowserAttachmentUploads();
  const upload = uploads.find((entry) => entry.id === uploadId);
  if (upload?.status !== "error") return null;
  const refused = upload.error ? REFUSED_FOR_GOOD[upload.error] : undefined;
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
      {...(refused
        ? { title: tr(refused), label: tr(refused) }
        : {
            role: "button" as const,
            focusable: true,
            cursor: "pointer" as const,
            title: tr("app.chat.sendFailure.uploadFailedTitle", { error: upload.error ?? tr("app.chat.sendFailure.uploadFailed") }),
            label: tr("app.chat.sendFailure.retryUpload", { name: upload.name }),
            onPress: () => browserAttachmentUploads.retry(uploadId),
          })}
    >
      <text size={fontSize["2xs"]} weight={600} lineHeight={10} color={t.c.destructiveForeground}>
        !
      </text>
    </box>
  );
}

/** A send usually is taken within a second: only one still waiting after this says so. */
const PENDING_MARK_DELAY_MS = 2_500;

const subscribeOnline = (listener: () => void) => {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
};
const isOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;

/** Under a message sent here that Stella hasn't taken yet: it is still being sent, or waits for the network. */
export function SendPendingMark() {
  const t = useTokens();
  const tr = useT();
  const online = useSyncExternalStore(subscribeOnline, isOnline, isOnline);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), PENDING_MARK_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  if (!shown) return null;
  return (
    <row justify="end" align="center" gap={6} mt={4} role="status">
      <text {...MARK_TEXT} color={t.c.textMuted}>
        {online ? tr("global.sessionPaused.sending") : tr("app.chat.activityPill.offline")}
      </text>
    </row>
  );
}

export function SendFailedMark({ clientMsgId, reason }: { clientMsgId: string; reason: string }) {
  const t = useTokens();
  const tr = useT();
  const refused = REFUSED_FOR_GOOD[reason];
  return (
    <row justify="end" align="center" gap={6} mt={4} title={refused ? undefined : KNOWN_SEND_FAILURES[reason] ? tr(KNOWN_SEND_FAILURES[reason]) : stripStellaUsageLimitMark(reason)}>
      {stellaUsageLimitOf(reason) ? (
        <box w={6} h={6} radius={radius.full} fill={t.c.textMuted} opacity={0.6} />
      ) : (
        <box w={14} h={14} shrink={false} center radius={radius.full} fill={t.c.destructive}>
          <text size={fontSize["2xs"]} weight={600} lineHeight={9} color={t.c.destructiveForeground}>
            !
          </text>
        </box>
      )}
      <text {...MARK_TEXT} color={t.c.textMuted}>
        {tr(refused ?? "app.chat.sendFailure.notSent")}
      </text>
      <row gap={2} align="center" shrink={false}>
        {refused ? null : (
          <Button variant="ghost" size="sm" onPress={() => retryNotSent(clientMsgId)}>
            {tr("app.chat.sendFailure.retry")}
          </Button>
        )}
        <Button variant="ghost" size="sm" onPress={() => removeNotSent(clientMsgId)}>
          {tr("app.chat.sendFailure.remove")}
        </Button>
      </row>
    </row>
  );
}
