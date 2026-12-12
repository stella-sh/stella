// The call bar: while I'm in a call whose conversation isn't on screen, a compact bar above the
// composer with the call's name, how long it has run, who is speaking, and the main controls.

import { memo, useCallback, useState } from "react";
import type { SocialConversation } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { Icon } from "../../kit";
import { fontSize, look, radius, useTokens } from "../../theme";
import { chromeGlass, GlassSheen } from "../../shell/glass";
import { COMPOSER_NARROW_W, composerShellMaxW } from "../../chat/Composer";
import { messagesNav } from "../messages/messages-nav";
import { handleBesideName, nameInText } from "../messages/person-name";
import { useSocialInbox } from "../messages/social-source";
import type { SocialCall } from "@stella/contracts/backend/social-calls";
import { useCall, useCallSpeaking } from "./call-controller";
import { CallIcons } from "./call-icons";
import { formatDuration, useNow } from "./call-ui";
import { callLook, DeafenButton, LeaveButton, MuteButton, ScreenButton } from "./CallControls";
import { FaceStack } from "./CallStage";
import { RecordButton } from "./ScreenRecord";
import { useCallsAvailable } from "./calls-available";

/** The bar's faces with rings on whoever speaks (their own store: the bar doesn't redraw with the level). */
function SpeakingFaces({ call }: { call: SocialCall }) {
  return <FaceStack call={call} max={4} size={22} speaking={useCallSpeaking()} />;
}

const TITLE = look(fontSize.sm, 600, { lh: 1.3 });
const SMALL = look(fontSize.xs, 500, { lh: 1.3 });
const BAR_H = 48;
const BAR_ENTER = { opacity: 0, y: 8, dur: 0.24 } as const;
const BAR_EXIT = { opacity: 0, y: 8, dur: 0.18 } as const;

/** A conversation by id from the inbox: direct conversations and groups, and every team's channels. */
export function useInboxConversation(conversationId: string | null): SocialConversation | undefined {
  const inbox = useSocialInbox();
  if (!conversationId || !inbox) return undefined;
  return inbox.conversations.find((c) => c.id === conversationId) ?? inbox.communities.flatMap((team) => team.channels).find((c) => c.id === conversationId);
}

const CallBarHere = memo(function CallBarHere({ onScreen }: { onScreen: string | null }) {
  const t = useT();
  const tk = useTokens();
  const l = callLook(tk);
  const g = chromeGlass(tk).controls;
  const state = useCall();
  const conversation = useInboxConversation(state.conversationId);
  const now = useNow(state.phase !== "idle");
  if (state.phase === "idle" || !state.conversationId || state.conversationId === onScreen) return null;
  const call = state.call;
  const others = call?.participants.filter((p) => p.personId !== state.me).map((p) => nameInText(call.people[p.personId], t("messages.someone"))) ?? [];
  const title = conversation ? (conversation.kind === "channel" ? `#${conversation.title}` : conversation.title) : others.length > 0 ? others.join(", ") : t("calls.call");
  const guard = conversation?.kind === "dm" ? handleBesideName(conversation.peer ?? undefined) : null;
  const status =
    state.phase === "joining"
      ? t("calls.connecting")
      : state.phase === "reconnecting"
        ? t("calls.reconnecting")
        : (call?.participants.length ?? 0) <= 1 && (call?.ringing.length ?? 0) > 0
          ? t("calls.ringing")
          : formatDuration(now - (call?.startedAt ?? now));
  const live = state.phase === "connected";
  const conversationId = state.conversationId;
  return (
    <ComposerWidth>
      <row id="call-bar" w="full" h={BAR_H} mb={8} pl={6} pr={6} gap={8} align="center" radius={radius.full} fx={g.fx} fill={g.fill} border={g.border} shadows={g.shadows}>
        <GlassSheen radius={BAR_H / 2} />
        <row id="call-bar-open" role="button" label={t("calls.openConversation", { title })} title={t("calls.openConversation", { title })} focusable grow={1} shrink minW={0} h={36} pl={2} pr={10} gap={9} align="center" radius={radius.full} hover={l.controlHover} onPress={() => messagesNav.select(conversationId)}>
          <box w={32} h={32} center radius={radius.full} fill={live ? l.green : l.control} shrink={false} motion={{ dur: 0.2 }}>
            <Icon icon={conversation?.kind === "channel" ? CallIcons.Speaker : CallIcons.Phone} size={15} color={live ? l.onGreen : tk.c.textWeak} />
          </box>
          <col grow={1} shrink minW={0}>
            <row gap={5} align="center" minW={0}>
              <text {...TITLE} color={tk.c.textStrong} nowrap truncate shrink minW={0}>
                {title}
              </text>
              {guard ? (
                <text {...SMALL} color={tk.c.textWeak} nowrap shrink={false}>
                  {guard}
                </text>
              ) : null}
            </row>
            <text {...SMALL} features="'tnum' 1" color={live ? l.greenText : tk.c.textWeak} nowrap truncate>
              {status}
            </text>
          </col>
          {call && call.participants.length > 0 ? <SpeakingFaces call={call} /> : null}
        </row>
        <MuteButton size={36} />
        <DeafenButton size={36} />
        <ScreenButton size={36} />
        <RecordButton size={36} />
        <LeaveButton size={36} />
      </row>
    </ComposerWidth>
  );
});

/** Holds the bar to the composer's own width, so it lines up with the glass it sits on. */
function ComposerWidth({ children }: { children: React.ReactNode }) {
  const [columnW, setColumnW] = useState(0);
  const onLayout = useCallback((r: { w: number }) => setColumnW(r.w), []);
  const width = columnW <= 0 ? undefined : columnW < COMPOSER_NARROW_W ? columnW - 16 : composerShellMaxW(columnW);
  return (
    <col w="full" align="center" onLayout={onLayout} enter={BAR_ENTER} exit={BAR_EXIT}>
      <col w={width ?? "full"}>{children}</col>
    </col>
  );
}
/** Nothing where the server has no calls. */
export const CallBar = memo(function CallBar(props: React.ComponentProps<typeof CallBarHere>) {
  return useCallsAvailable() ? <CallBarHere {...props} /> : null;
});
