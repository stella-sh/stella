import { memo, useCallback, useState } from "react";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { useUiState } from "@/context/ui-state";
import { useDocumentVisible } from "@/shared/hooks/use-document-visible";
import { useI18n, useT } from "@/shared/i18n";
import { Icon, Icons } from "../../kit";
import { useMenuTriggerPress } from "../../kit/menu-switch";
import { StellaCharacter } from "../../kit/StellaCharacter";
import { STELLA_OPTIONS_MENU_W, StellaOptionsMenuBody } from "../../shell/dock/StellaOptionsMenu";
import { Panel } from "../../shell/topbar/chrome";
import { useActivity } from "../../shell/workspace/ActivityParts";
import { look, useTokens } from "../../theme";
import { useLookText } from "../seams";
import type { TopBarParts } from "../types";
import { useRailRoom, useRailStrip } from "./Dock";
import { ICONS, studioLook } from "./parts";
import { chord, clampRailWidth, RAIL, railWidth, toggleRail } from "./state";
import { WORDS } from "./words";

const NAME_TEXT = look(13.5, 600, { lh: 1.3, em: -0.01 });

/**
 * The rail's heading, drawn in the top bar's row over the rail's first line: the Stella mark (it
 * shows Stella at work or speaking, and opens Stella's options) and the control that collapses
 * the rail.
 */
const RailHeading = memo(function RailHeading() {
  const t = useTokens();
  const tr = useT();
  const words = useLookText(WORDS);
  const l = studioLook(t);
  const room = useRailRoom();
  const width = clampRailWidth(railWidth.use());
  const { strip } = useRailStrip();
  const { isRTL } = useI18n();
  const lead = strip ? 8 : 6;
  const { state } = useUiState();
  const chat = useChatRuntime();
  const running = useActivity(state.conversationId, chat.conversation.tasks).workingEntries.length;
  const windowVisible = useDocumentVisible();
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const toggle = useCallback(() => setOpen((value) => !value), []);
  useMenuTriggerPress("studio-stella", toggle);
  const mark = state.isVoiceRtcActive ? "speaking" : running > 0 ? "working" : "idle";
  const name = tr("common.appName");

  return (
    <row id="studio-rail-heading" w={room} h="full" shrink={false} pl={isRTL ? 0 : RAIL.inset} pr={isRTL ? RAIL.inset : 0} align="center" clip={0} instant>
      <row w={(strip ? RAIL.strip : width) - RAIL.inset} h="full" shrink={false} pt={RAIL.inset} pl={isRTL ? 8 : lead} pr={isRTL ? lead : 8} align="center" justify="between" gap={4}>
        <row
          id="studio-stella"
          role="button"
          label={name}
          title={strip && !open ? name : undefined}
          titleSide={isRTL ? "left" : "right"}
          focusable
          noWindowDrag
          h={32}
          minW={32}
          pl={strip ? 6 : 8}
          pr={strip ? 6 : 8}
          gap={8}
          align="center"
          shrink={false}
          radius={9}
          fill={open ? l.active : undefined}
          hoverFill={open ? l.active : l.hover}
          pressFill={l.press}
          hoverGroup
          focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: 9 }}
          motion={{ dur: 0.12 }}
          onPress={toggle}
        >
          <box w={20} h={20} center shrink={false}>
            <StellaCharacter size={20} state={mark} eyeColor={t.c.surfaceBase} paused={!windowVisible} />
          </box>
          {strip ? null : (
            <>
              <text {...NAME_TEXT} color={t.c.textStrong} nowrap>
                {name}
              </text>
              <box rotate={open ? Math.PI : 0} motion={{ dur: 0.2, bounce: 0 }} ml={-3}>
                <Icon icon={Icons.stella.ChevronDown} size={12} strokeWidth={1.9} color={l.count} hoverColor={t.c.textBase} />
              </box>
            </>
          )}
        </row>
        {strip ? null : (
          <box
            id="studio-rail-toggle"
            role="button"
            label={words.collapse}
            title={`${words.collapse} (${chord("B")})`}
            titleSide="bottom"
            focusable
            noWindowDrag
            w={28}
            h={28}
            center
            shrink={false}
            radius={8}
            hoverFill={l.hover}
            pressFill={l.press}
            hoverGroup
            focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: 8 }}
            motion={{ dur: 0.12 }}
            onPress={toggleRail}
          >
            <Icon icon={ICONS.rail} size={16} color={t.c.textWeak} hoverColor={t.c.textStrong} />
          </box>
        )}
      </row>
      <Panel id="studio-stella-menu" anchor="studio-stella" open={open} onClose={close} side={strip ? (isRTL ? "left" : "right") : "bottom"} align="start" gap={strip ? 12 : 6} w={STELLA_OPTIONS_MENU_W} radius={14} label={name}>
        <StellaOptionsMenuBody />
      </Panel>
    </row>
  );
});

/** Studio's top bar: the rail's heading over the rail, then the bar's own groups at the two ends of the chat's column. The centre's activity bubble is the rail's Tasks. */
export function StudioTopBar({ start, end }: TopBarParts) {
  const { isRTL } = useI18n();
  return (
    <row w="full" h="full" align="center" windowDrag>
      <RailHeading />
      <row grow={1} minW={0} h="full" align="center" justify="between" pl={isRTL ? 16 : 14} pr={isRTL ? 14 : 16} gap={8} windowDrag>
        {start}
        {end}
      </row>
    </row>
  );
}
