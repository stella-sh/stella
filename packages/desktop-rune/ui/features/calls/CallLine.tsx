// A call in a conversation's timeline, as one line: "Call · 1:40" once it ended, "Missed call" or "No answer"
// when nobody picked up, and "Ada started a call" with Join while it goes on.

import { memo } from "react";
import type { SocialConversation, SocialMessage, SocialPerson } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { Icon } from "../../kit";
import { fontSize, look, radius, useTokens } from "../../theme";
import { calls, canHostCalls, useCall } from "./call-controller";
import { CallIcons } from "./call-icons";
import { formatDuration } from "./call-ui";
import { callLook } from "./CallControls";
import { nameInText } from "../messages/person-name";
import { useCallsAvailable } from "./calls-available";

const TEXT = look(fontSize.xs, 500, { lh: 1.35 });
const JOIN = look(fontSize.xs, 600, { lh: 1.3 });

export const CallLine = memo(function CallLine({ id, started, ended, people, meId, conversation }: { id: string; started: SocialMessage | null; ended: SocialMessage | null; people: Record<string, SocialPerson>; meId: string | undefined; conversation: SocialConversation | null }) {
  const t = useT();
  const tk = useTokens();
  const l = callLook(tk);
  const state = useCall();
  const available = useCallsAvailable();
  const startedBy = started?.system?.event === "call_started" ? started.system.actorId : undefined;
  const byMe = startedBy !== undefined && startedBy === meId;
  const durationMs = ended?.system?.event === "call_ended" ? ended.system.durationMs : 0;
  let text: string;
  let color = tk.c.textWeaker;
  let glyph = CallIcons.Phone;
  let glyphColor = tk.c.textWeaker;
  if (ended && durationMs > 0) {
    text = t("calls.timeline.call", { duration: formatDuration(durationMs) });
    glyphColor = l.greenText;
  } else if (ended) {
    text = byMe ? t("calls.timeline.noAnswer") : t("calls.timeline.missed");
    glyph = CallIcons.PhoneOff;
    if (!byMe) {
      color = l.red;
      glyphColor = l.red;
    }
  } else {
    const name = nameInText(startedBy ? people[startedBy] : undefined, t("messages.someone"));
    text = byMe ? t("messages.system.youCallStarted") : t("messages.system.callStarted", { name });
    glyphColor = l.greenText;
  }
  const live = available && !ended && conversation && !(state.phase !== "idle" && state.conversationId === conversation.id) ? conversation.call : null;
  return (
    <row id={id} w="full" justify="center" align="center" gap={6} py={6}>
      <Icon icon={glyph} size={12} color={glyphColor} />
      <text {...TEXT} features="'tnum' 1" color={color} textAlign="center">
        {text}
      </text>
      {live && conversation && !canHostCalls() ? (
        <text {...TEXT} color={tk.c.textWeaker} nowrap>
          {`· ${t("calls.joinFromComputer")}`}
        </text>
      ) : null}
      {live && conversation && canHostCalls() ? (
        <row id={`call-line-join-${conversation.id.replace(/[^\w-]/gu, "_")}`} role="button" label={t("calls.join")} focusable h={22} px={10} center radius={radius.full} fill={l.green} hover={l.greenHover} pressScale={0.96} focusRing={{ width: 2, offset: 2, color: tk.c.ring }} onPress={() => void calls.join(conversation.id, { expectedCallId: live.callId ?? null })}>
          <text {...JOIN} color={l.onGreen} nowrap>
            {t("calls.join")}
          </text>
        </row>
      ) : null}
    </row>
  );
});
