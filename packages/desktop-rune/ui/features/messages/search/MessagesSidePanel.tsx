import { memo } from "react";
import type { SocialConversation } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { IconButton, Icons } from "../../../kit";
import { font, fontSize, look, radius, useTokens } from "../../../theme";
import { listLook } from "../ConversationList";
import { messagesPanel, SIDE_PANEL_W, useMessagesPanel } from "./panel-store";
import { PinsPanel } from "./PinsPanel";
import { SearchPanel } from "./SearchPanel";

const TITLE = look(fontSize.md, 600, { lh: 1.3, em: -0.01, family: font.display });

/**
 * Search or pinned messages beside the open conversation. `overlay` floats it over the timeline's right
 * side (where the conversation is full width) instead of taking its own column.
 */
export const MessagesSidePanel = memo(function MessagesSidePanel({ conversation, overlay = false, bottomInset = 0 }: { conversation: SocialConversation | null; overlay?: boolean; bottomInset?: number }) {
  const t = useT();
  const tk = useTokens();
  const panel = useMessagesPanel();
  const kind = panel.kind === "pins" && !conversation ? null : panel.kind;
  if (!kind) return null;
  const header = (
    <row w="full" h={48} pl={18} pr={8} align="center" shrink={false}>
      <text {...TITLE} color={tk.c.textStrong} grow={1} nowrap truncate>
        {kind === "search" ? t("messages.search.title") : t("messages.search.pins.title")}
      </text>
      <IconButton id="messages-side-panel-close" icon={Icons.stella.X} label={t("common.close")} title={t("common.close")} size="md" onPress={() => messagesPanel.close()} />
    </row>
  );
  const content = kind === "search" ? <SearchPanel conversation={conversation} /> : <PinsPanel conversation={conversation!} />;
  if (overlay) {
    return (
      <col
        id="messages-side-panel"
        role="complementary"
        absolute={{ top: 8, right: 12, bottom: bottomInset + 12 }}
        w={SIDE_PANEL_W}
        raise={3}
        radius={radius["2xl"]}
        fill={tk.c.overlayTop}
        border={tk.c.borderWeak}
        shadows={tk.shadow.xl}
        clip={radius["2xl"]}
        enter={{ opacity: 0, x: 16, dur: 0.2 }}
        exit={{ opacity: 0, x: 16, dur: 0.12 }}
      >
        {header}
        {content}
      </col>
    );
  }
  return (
    <col id="messages-side-panel" role="complementary" w={SIDE_PANEL_W} shrink={false} h="full" minH={0} pb={bottomInset} fill={listLook(tk).panel} borderSides={[1, 0, 0, 0]} border={tk.c.borderWeak} enter={{ opacity: 0, dur: 0.15 }}>
      {header}
      {content}
    </col>
  );
});