// A conversation row's mark for a call going on in it: a speaker and how many are in it.

import { memo } from "react";
import type { SocialConversation } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { Icon } from "../../kit";
import { fontSize, look, radius, useTokens } from "../../theme";
import { useCall } from "./call-controller";
import { CallIcons } from "./call-icons";
import { callLook } from "./CallControls";
import { useCallsAvailable } from "./calls-available";

const COUNT = look(fontSize.xs, 650, { lh: 1.3 });
const RAIL_MARK = 16;

const CallMarkHere = memo(function CallMarkHere({ conversation }: { conversation: SocialConversation }) {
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
/** The collapsed sidebar's mark on a picture: a green speaker at its lower left (presence sits lower right) while a call goes on in any of these conversations, ringed when I'm in it. */
const CallRailMarkHere = memo(function CallRailMarkHere({ conversations }: { conversations: SocialConversation[] }) {
  const t = useT();
  const tk = useTokens();
  const l = callLook(tk);
  const state = useCall();
  const live = conversations.filter((c) => c.call);
  if (live.length === 0) return null;
  const mine = state.phase !== "idle" && live.some((c) => c.id === state.conversationId);
  const count = live.reduce((sum, c) => sum + (c.call?.participants ?? 0), 0);
  return (
    <box absolute={{ left: 1, bottom: 1 }} w={RAIL_MARK} h={RAIL_MARK} center radius={radius.full} fill={l.green} border={mine ? l.greenText : tk.c.background} borderWidth={2} title={t("messages.list.callLive", { count })}>
      <Icon icon={CallIcons.Speaker} size={9} color={l.onGreen} />
    </box>
  );
});

/** Nothing where the server has no calls. */
export const CallMark = memo(function CallMark(props: React.ComponentProps<typeof CallMarkHere>) {
  return useCallsAvailable() ? <CallMarkHere {...props} /> : null;
});

/** Nothing where the server has no calls. */
export const CallRailMark = memo(function CallRailMark(props: React.ComponentProps<typeof CallRailMarkHere>) {
  return useCallsAvailable() ? <CallRailMarkHere {...props} /> : null;
});
