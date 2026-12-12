import { useEffect, useState } from "react";
import { useT } from "@/shared/i18n";
import { Icon, Icons } from "../../kit";
import { fixed, fontSize, look, mixOklch, radius, useTokens } from "../../theme";
import { messagesOutbox, useAttachmentUpload, useOutboxEntries } from "./outbox";

const SMALL = look(fontSize.xs, 400, { lh: 1.35 });
const SLOW_SEND_MS = 1_500;

function Action({ id, label, onPress, color }: { id: string; label: string; onPress: () => void; color: string }) {
  const tk = useTokens();
  return (
    <text id={id} role="button" focusable {...SMALL} weight={600} color={color} hoverColor={tk.c.textStrong} nowrap onPress={onPress}>
      {label}
    </text>
  );
}

/** Under a message this computer is sending: upload progress and Cancel, "Sending…" when it's slow, or "Not sent" with Retry and Delete. */
export function OutboxStatus({ conversationId, clientId }: { conversationId: string; clientId: string }) {
  const t = useT();
  const tk = useTokens();
  const entry = useOutboxEntries(conversationId).find((e) => e.clientId === clientId);
  const [slow, setSlow] = useState(false);
  const sending = entry?.state === "sending";
  useEffect(() => {
    if (!sending) return;
    setSlow(false);
    const timer = setTimeout(() => setSlow(true), SLOW_SEND_MS);
    return () => clearTimeout(timer);
  }, [sending]);
  if (!entry || entry.state === "sent") return null;
  const id = clientId.replace(/[^\w-]/gu, "_");
  if (entry.state === "failed") {
    const driveFull = entry.files.some((file) => file.failure === "driveFull");
    const tooBig = entry.files.some((f) => f.failure === "tooBig");
    return (
      <row id={`messages-outbox-${id}`} gap={6} align="center" px={4} pt={3}>
        <Icon icon={Icons.stella.AlertCircle} size={12} color={tk.c.danger} />
        <text {...SMALL} color={tk.c.danger} shrink minW={0} nowrap={!driveFull}>
          {driveFull ? t("messages.driveFull") : tooBig ? t("messages.outbox.tooBig") : t("messages.outbox.notSent")}
        </text>
        {tooBig ? null : <Action id={`messages-outbox-retry-${id}`} label={t("messages.outbox.retry")} color={tk.c.textBase} onPress={() => messagesOutbox.retry(conversationId, clientId)} />}
        <Action id={`messages-outbox-delete-${id}`} label={t("messages.outbox.delete")} color={tk.c.textWeak} onPress={() => messagesOutbox.discard(conversationId, clientId)} />
      </row>
    );
  }
  const waiting = entry.files.filter((f) => f.state !== "done");
  if (waiting.length > 0) {
    const total = entry.files.reduce((n, f) => n + f.bytes, 0);
    const sent = entry.files.reduce((n, f) => n + (f.state === "done" ? f.bytes : f.sent), 0);
    const percent = total > 0 ? Math.min(99, Math.floor((sent / total) * 100)) : 0;
    return (
      <row id={`messages-outbox-${id}`} gap={8} align="center" px={4} pt={3}>
        <text {...SMALL} color={tk.c.textWeaker} features="'tnum' 1" nowrap>
          {t("messages.outbox.uploading", { percent })}
        </text>
        <Action id={`messages-outbox-cancel-${id}`} label={t("messages.outbox.cancel")} color={tk.c.textWeak} onPress={() => messagesOutbox.cancel(conversationId, clientId)} />
      </row>
    );
  }
  if (!slow) return null;
  return (
    <row id={`messages-outbox-${id}`} px={4} pt={3}>
      <text {...SMALL} color={tk.c.textWeaker} nowrap>
        {t("messages.outbox.sending")}
      </text>
    </row>
  );
}

/** A thin bar over an attachment while it uploads, and a red edge when it couldn't. */
export function UploadBar({ conversationId, attachmentId, corner }: { conversationId: string; attachmentId: string; corner: number }) {
  const tk = useTokens();
  const upload = useAttachmentUpload(conversationId, attachmentId);
  if (!upload || upload.state === "done") return null;
  if (upload.state === "failed") return <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} radius={corner} border={tk.c.danger} inert />;
  const fraction = upload.bytes > 0 ? upload.sent / upload.bytes : 0;
  return (
    <box absolute={{ left: 10, right: 10, bottom: 8 }} h={4} radius={radius.full} fill={mixOklch(fixed.black, 35, "transparent")} inert>
      <box w={`${Math.max(3, Math.round(fraction * 100))}%`} h="full" radius={radius.full} fill={tk.c.primary} motion={{ dur: 0.18 }} />
    </box>
  );
}
