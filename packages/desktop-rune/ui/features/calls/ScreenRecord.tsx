// The Record control beside Share (call bar and stage) and the mark beside someone who is recording their share.

import { useEffect } from "react";
import { useT } from "@/shared/i18n";
import type { IconData } from "../../kit";
import { Icon } from "../../kit";
import { fontSize, look, radius, useTokens } from "../../theme";
import { useSocialInbox } from "../messages/social-source";
import { useCall } from "./call-controller";
import { formatDuration, useNow } from "./call-ui";
import { callLook, ControlButton } from "./CallControls";
import { listenForRecordings, startRecording, stopRecording, useScreenRecord } from "./screen-record";

const RecordIcon: IconData = { name: "calls/record", view: 24, body: `<circle cx="12" cy="12" r="8.25" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="4" fill="currentColor"/>` };
const StopIcon: IconData = { name: "calls/record-stop", view: 24, body: `<rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor"/>` };
const TIME = look(fontSize.sm, 600, { lh: 1.2 });

export function RecordButton({ size = 40 }: { size?: number }) {
  const t = useT();
  const tk = useTokens();
  const l = callLook(tk);
  const record = useScreenRecord();
  const call = useCall();
  const inbox = useSocialInbox();
  const conversation = call.conversationId ? (inbox?.conversations.find((c) => c.id === call.conversationId) ?? inbox?.communities.flatMap((team) => team.channels).find((c) => c.id === call.conversationId)) : undefined;
  const now = useNow(record.phase === "recording");
  if (!record.capable && record.phase === "idle") return null;
  if (record.phase === "idle") {
    const title = conversation ? (conversation.kind === "channel" ? `#${conversation.title}` : conversation.title) : t("calls.call");
    return <ControlButton id="call-record" icon={RecordIcon} label={t("calls.record.start")} size={size} onPress={() => startRecording(`${t("calls.call")} - ${title}`)} />;
  }
  const label = t("calls.record.stop");
  return (
    <row id="call-record-stop" role="button" label={label} title={label} focusable h={size} pl={12} pr={14} gap={8} align="center" shrink={false} radius={radius.full} fill={l.off} hover={l.offHover} motion={{ dur: 0.16 }} onPress={stopRecording}>
      <Icon icon={StopIcon} size={14} color={l.red} />
      <text {...TIME} color={l.red} nowrap>
        {record.phase === "recording" && record.since ? formatDuration(now - record.since) : t("calls.record.recording")}
      </text>
    </row>
  );
}

/** A red dot beside a person who is saving their own screen share (you included). */
export function RecordingMark({ me, recording, name }: { me: boolean; recording: boolean; name: string }) {
  const t = useT();
  const tk = useTokens();
  const l = callLook(tk);
  const mine = useScreenRecord().phase === "recording";
  if (!(me ? mine : recording)) return null;
  const label = me ? t("calls.record.markMe") : t("calls.record.mark", { name });
  return <box id={me ? "call-recording-mark-me" : "call-recording-mark"} label={label} title={label} w={9} h={9} radius={radius.full} fill={l.red} shrink={false} />;
}

/** Mounted once in CallRuntime. */
export function ScreenRecordRuntime() {
  useEffect(() => listenForRecordings(), []);
  return null;
}