import { memo, useEffect, useState, useSyncExternalStore } from "react";
import { useT } from "@/shared/i18n";
import { useFileViewer } from "@/features/workspace-display/file-viewer-store";
import { closeConversationFocus, getConversationFocus, subscribeToConversationFocus, useConversationFocus } from "@/features/chat/services/conversation-focus-store";
import { FocusTimeline, rootKey, useFocusLineage, type FocusRoot } from "../../../desktop-rune/ui/chat/ConversationFocusOverlay";
import type { LegendContentStyle } from "../../../desktop-rune/ui/chat/ChatTimeline";
import { Icons, withStroke } from "../../../desktop-rune/ui/kit";
import { alpha, useTokens } from "../../../desktop-rune/ui/theme";
import { phoneBottomBarBase, usePhoneComposerReach, usePhoneSafeBottom, usePhoneSafeTop } from "../../../desktop-rune/ui/shell/phone";
import { usePhoneInsets } from "./insets";
import { usePhoneNav } from "./nav";
import { GlassCircle, rt } from "./kit";
import { useKeepAwakeWhileWatching } from "./keep-awake-watching";

// The phone's focus on one message or agent (an activity row, a reply's quote): packages/mobile's
// ReplyViewer in its FileViewerPanel. A panel floats over the chat from just under the status bar
// to just above the composer, the lineage scrolling inside it, and its footer holds the title and
// a round glass close button where a thumb rests. A tap outside it, Android's back, Escape, or
// leaving the Chat tab closes it. The composer stays usable under it, as in React Native.
//
// The desktop's overlay (desktop-rune/ui/chat/ConversationFocusOverlay) is laid inside the chat
// column, so on the phone the top bar painted over its top and the composer and tab bar over its
// close button: nothing could close it.

/** Over the top bar (41) and the full-bleed viewer (44); under the composer over a viewer (47) and the tab bar (48). */
const FOCUS_RAISE = 45;
/** Under a viewer opened from the panel (a file card in the lineage): the file shows over it, and closing the file comes back to it. */
const FOCUS_UNDER_VIEWER_RAISE = 43;
/** packages/mobile's FileViewerPanel: 8 pt from the screen's sides and from the status bar, 12 pt over the composer. */
const SIDE = 8;
const EDGE_GAP = 8;
const COMPOSER_SLACK = 12;
const MAX_W = 760;
const RADIUS = 24;
const RIM = 1;
const FOOTER_PAD = 10;
const CLOSE = 44;
/** Before the composer has laid out: its pill and the padding under it. */
const COMPOSER_FALLBACK = 58;
const CONTENT_STYLE: LegendContentStyle = { paddingTop: 14, paddingBottom: 8, paddingLeft: 14, paddingRight: 14 };
const NAME = rt(14, 500, -0.1);
const ESCAPE = ["Escape"];
const ENTER = { opacity: 0, dur: 0.16, bounce: 0 };
const EXIT = { opacity: 0, dur: 0.12, bounce: 0 };
const NOTHING = () => {};

/** packages/mobile's popoverRimColors: a hairline rim brighter at the top. */
const RIM_STOPS = {
  dark: ["rgba(255,255,255,0.36)", "rgba(255,255,255,0.16)", "rgba(255,255,255,0.07)", "rgba(255,255,255,0.05)", "rgba(255,255,255,0.05)", "rgba(255,255,255,0.07)", "rgba(255,255,255,0.14)"],
  light: ["rgba(255,255,255,1)", "rgba(0,0,0,0.05)", "rgba(0,0,0,0.07)", "rgba(0,0,0,0.07)", "rgba(0,0,0,0.08)", "rgba(0,0,0,0.10)", "rgba(0,0,0,0.13)"],
};
const rimStops = (dark: boolean): [number, string][] => {
  const colors = dark ? RIM_STOPS.dark : RIM_STOPS.light;
  return colors.map((color, i) => [i / (colors.length - 1), color]);
};

const subscribeFocusOpen = (listener: () => void) => subscribeToConversationFocus(listener);
const readFocusOpen = () => getConversationFocus() !== null;
/** Whether a focus is open: the drawers hold still under it and the top bar steps out from behind it. */
export const usePhoneFocusOpen = () => useSyncExternalStore(subscribeFocusOpen, readFocusOpen, readFocusOpen);

export const PhoneConversationFocus = memo(function PhoneConversationFocus({ conversationId }: { conversationId: string | null | undefined }) {
  const focus = useConversationFocus(conversationId);
  const { tab, drawer } = usePhoneNav();
  const away = tab !== "chat" || drawer !== null;
  useEffect(() => {
    if (focus && away) closeConversationFocus();
  }, [away, focus]);
  if (!focus || !conversationId || away) return null;
  return <FocusPanel key={rootKey(focus.root)} conversationId={conversationId} root={focus.root} title={focus.title} />;
});

function FocusPanel({ conversationId, root, title }: { conversationId: string; root: FocusRoot; title?: string }) {
  const t = useT();
  const tk = useTokens();
  const focus = useFocusLineage(conversationId, root, title);
  useKeepAwakeWhileWatching(root, focus.lineage);
  const safeTop = usePhoneSafeTop();
  const barBase = phoneBottomBarBase(usePhoneSafeBottom());
  const reach = usePhoneComposerReach();
  const keyboard = usePhoneInsets().keyboard;
  // The composer's top over the window's bottom: it sits on the tab bar, or rides the keyboard.
  const composerTop = Math.max(keyboard, barBase) + (reach > 0 ? reach : COMPOSER_FALLBACK);
  // A file that was already open when the panel came up stays under it; one opened after (from
  // the panel's own file cards) goes over it.
  const fileId = useFileViewer().fileId;
  const [fileAtOpen] = useState(fileId);
  const underViewer = fileId !== null && fileId !== fileAtOpen;

  return (
    // The tap-outside catcher: the whole window above the composer (the top bar included), so the
    // composer and the tab bar under it stay in reach.
    <col
      id="conversation-focus"
      fixed
      absolute={{ left: 0, top: 0, right: 0, bottom: composerTop }}
      raise={underViewer ? FOCUS_UNDER_VIEWER_RAISE : FOCUS_RAISE}
      pt={safeTop + EDGE_GAP}
      pb={COMPOSER_SLACK}
      px={SIDE}
      align="center"
      layout={0.25}
      enter={ENTER}
      exit={EXIT}
      keys={ESCAPE}
      onKey={closeConversationFocus}
      onPress={closeConversationFocus}
    >
      <col
        id="conversation-focus-panel"
        role="dialog"
        label={t("app.chat.focus.ariaLabel", { title: focus.heading })}
        w="full"
        maxW={MAX_W}
        grow={1}
        minH={0}
        pad={RIM}
        radius={RADIUS}
        gradient={{ angle: 180, stops: rimStops(tk.dark) }}
        shadows={[{ y: 8, blur: 36, color: alpha("#000000", 0.18) }]}
        onPress={NOTHING}
      >
        <col grow={1} minH={0} radius={RADIUS - RIM} clip={RADIUS - RIM} fill={tk.c.background} align="stretch">
          <col grow={1} minH={0} align="stretch">
            <FocusTimeline conversationId={conversationId} focus={focus} contentStyle={CONTENT_STYLE} />
          </col>
          <row id="conversation-focus-footer" align="center" gap={8} minH={CLOSE + FOOTER_PAD * 2} pl={16} pr={FOOTER_PAD} py={FOOTER_PAD} shrink={false}>
            <text {...NAME} color={tk.c.textStrong} maxLines={1} grow={1} shrink minW={0}>
              {focus.heading}
            </text>
            <GlassCircle id="conversation-focus-close" icon={withStroke(Icons.stella.X, 2.1)} iconSize={18} label={t("app.chat.focus.close")} onPress={closeConversationFocus} />
          </row>
        </col>
      </col>
    </col>
  );
}
