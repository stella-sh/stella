// A conversation row's mark for a call going on in it: a speaker and how many are in it.

import { memo } from "react";
import type { SocialConversation } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { Icon } from "../../kit";
import { fontSize, look, radius, useTokens } from "../../theme";
import { useCall } from "./call-controller";
import { CallIcons } from "./call-icons";
import { callLook } from "./CallControls";

const COUNT = look(fontSize.xs, 650, { lh: 1.3 });

export const CallMark = memo(function CallMark({ conversation }: { conversation: SocialConversation }) {
  const t = useT();
  const tk = useTokens();
  const l = callLook(tk);
  const state = useCall();
  if (!conversation.call) return null;
  const mine = state.phase !== "idle" && state.conversationId === conversation.id;
  return (
    <row id={`call-mark-${conversation.id.replace(/[^\w-]/gu, "_")}`} h={18} px={mine ? 6 : 2} gap={3} align="center" shrink={false} radius={radius.full} fill={mine ? l.greenSoft : undefined} title={t("messages.list.callLive", { count: conversation.call.participants })}>
      <Icon icon={CallIcons.Speaker} size={12} color={l.greenText} />
      <text {...COUNT} features="'tnum' 1" color={l.greenText} nowrap>
        {String(conversation.call.participants)}
      </text>
    </row>
  );
});