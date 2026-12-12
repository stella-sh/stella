// The call button in a conversation's header: starts the call (ringing the others in direct and
// group conversations), joins one going on, and shows when I'm in it.

import { memo } from "react";
import type { SocialConversation } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { Icon, IconButton } from "../../kit";
import { fontSize, look, radius, useTokens } from "../../theme";
import { calls, canHostCalls, useCall } from "./call-controller";
import { CallIcons } from "./call-icons";
import { callLook } from "./CallControls";
import { useCallsAvailable } from "./calls-available";

const LABEL = look(fontSize.sm, 600, { lh: 1.3 });

const CallHeaderButtonHere = memo(function CallHeaderButtonHere({ conversation }: { conversation: SocialConversation }) {
  const t = useT();
  const tk = useTokens();
  const l = callLook(tk);
  const state = useCall();
  const inThis = state.phase !== "idle" && state.conversationId === conversation.id;
  const channel = conversation.kind === "channel";
  if (inThis) {
    return (
      <row id="messages-header-call" role="status" label={t("calls.inCallTitle")} title={t("calls.inCallTitle")} h={28} pl={9} pr={11} gap={6} align="center" radius={radius.full} fill={l.greenSoft} shrink={false}>
        <Icon icon={channel ? CallIcons.Speaker : CallIcons.Phone} size={14} color={l.greenText} />
        <text {...LABEL} color={l.greenText} nowrap>
          {t("calls.inCall")}
        </text>
      </row>
    );
  }
  if (!canHostCalls()) {
    if (!conversation.call) return null;
    const going = channel ? t("calls.voiceGoingOn") : t("calls.goingOn");
    return (
      <row id="messages-header-call" role="status" label={going} title={t("calls.joinFromComputer")} h={28} pl={9} pr={11} gap={6} align="center" radius={radius.full} fill={l.greenSoft} shrink={false}>
        <Icon icon={channel ? CallIcons.Speaker : CallIcons.Phone} size={14} color={l.greenText} />
        <text {...LABEL} color={l.greenText} nowrap>
          {going}
        </text>
        <text {...LABEL} weight={500} features="'tnum' 1" color={l.greenText} nowrap>
          {String(conversation.call.participants)}
        </text>
      </row>
    );
  }
  const live = conversation.call;
  if (live) {
    const label = channel ? t("calls.joinVoice") : t("calls.join");
    return (
      <row id="messages-header-call" role="button" label={label} title={label} focusable h={28} pl={9} pr={11} gap={6} align="center" radius={radius.full} fill={l.green} hover={l.greenHover} pressScale={0.96} focusRing={{ width: 2, offset: 2, color: tk.c.ring }} shrink={false} onPress={() => void calls.join(conversation.id, { expectedCallId: live.callId ?? null })}>
        <Icon icon={channel ? CallIcons.Speaker : CallIcons.Phone} size={14} color={l.onGreen} />
        <text {...LABEL} color={l.onGreen} nowrap>
          {label}
        </text>
        <text {...LABEL} weight={500} features="'tnum' 1" color={l.onGreenWeak} nowrap>
          {String(live.participants)}
        </text>
      </row>
    );
  }
  const label = channel ? t("calls.joinVoice") : t("calls.start");
  return <IconButton id="messages-header-call" icon={channel ? CallIcons.Speaker : CallIcons.Phone} label={label} title={label} size="md" onPress={() => void calls.join(conversation.id, { ring: !channel })} />;
});
/** Nothing where the server has no calls. */
export const CallHeaderButton = memo(function CallHeaderButton(props: React.ComponentProps<typeof CallHeaderButtonHere>) {
  return useCallsAvailable() ? <CallHeaderButtonHere {...props} /> : null;
});
