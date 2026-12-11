import { memo, useCallback, useId, useState, type Dispatch, type SetStateAction } from "react";
import { useT } from "@/shared/i18n";
import type { ChatContext } from "@/shared/types/desktop";
import { Icon, Icons, withStroke, type IconData } from "../../../desktop-rune/ui/kit";
import { alpha, useTokens } from "../../../desktop-rune/ui/theme";
import { GlassSheen } from "../../../desktop-rune/ui/shell/glass";
import { Panel } from "../../../desktop-rune/ui/shell/topbar/chrome";
import { attachPathsToContext } from "../../../desktop-rune/ui/chat/attach-paths";
import { PHONE_BUTTON, PHONE_HIT_PAD } from "../../../desktop-rune/ui/chat/ComposerPrimitives";
import { currentBrowserAttachmentOwner } from "@/features/cloud/browser-chat-attachments";
import { rune } from "../../../desktop-rune/ui/chat/engine";
import { glyph } from "./icons";
import { phoneGlass, rt, useRn } from "./kit";

// The composer's + as Messages' on iOS 26: a glass button that opens, in its own place, into one
// large glass panel over the chat, which stays sharp behind it as under the desktop's popovers. Its
// rows are a monochrome line icon, in the app's own icon style, and a large label: packages/mobile's
// AddContextSheet's (Camera, Photos, Files). A pick or a tap outside closes the panel back into the
// button.

/** The composer's other controls' size (mic, send, the dictation bar's). */
const BUTTON = PHONE_BUTTON;
const PANEL_W = 264;
const RADIUS = 30;
const ROW_H = 60;
const ICON_SLOT = 28;
const ICON_SIZE = 22;
const LABEL = rt(20, 500, -0.3);

type Source = "camera" | "photos" | "files";
type Row = { source: Source; label: string; icon: IconData };

export const PhoneAddMenu = memo(function PhoneAddMenu({
  setChatContext,
  conversationId,
  title,
}: {
  setChatContext: Dispatch<SetStateAction<ChatContext | null>>;
  conversationId?: string | null;
  title: string;
}) {
  const t = useT();
  const tk = useTokens();
  const c = useRn();
  const m = phoneGlass(tk);
  const id = `composer-add:${useId()}`;
  const [open, setOpen] = useState(false);

  const attach = useCallback(
    async (source: Source) => {
      // The chat this is picked for is the one open now: switching chats while the picker is up
      // doesn't move the picks into the other chat.
      const owner = currentBrowserAttachmentOwner();
      const paths = await rune().dialog.openFile({ multi: source !== "camera", source });
      if (paths?.length) await attachPathsToContext(paths, setChatContext, { conversationId, owner });
    },
    [setChatContext, conversationId],
  );
  const pick = (source: Source) => {
    setOpen(false);
    void attach(source);
  };

  const rows: Row[] = [
    { source: "camera", label: t("chat.attachments.camera"), icon: Icons.stella.Camera },
    { source: "photos", label: t("chat.attachments.photos"), icon: Icons.stella.Image },
    { source: "files", label: t("chat.attachments.files"), icon: Icons.stella.Folder },
  ];

  return (
    <>
      {/* Pressed anywhere over 46 pt (PHONE_HIT_PAD past the drawn circle), which the panel still anchors to. */}
      <box role="button" label={title} focusable shrink={false} pad={PHONE_HIT_PAD} mx={-PHONE_HIT_PAD} my={-PHONE_HIT_PAD} pressScale={0.92} onPress={() => setOpen((o) => !o)}>
        <box id={id} w={BUTTON} h={BUTTON} radius={BUTTON / 2} center fx={m.fx} fill={m.fill} border={m.border}>
          <GlassSheen radius={BUTTON / 2} />
          <Icon icon={glyph("plus")} size={20} color={c.text} />
        </box>
      </box>
      <Panel id="phone-add-panel" anchor={id} open={open} onClose={() => setOpen(false)} side="top" align="start" gap={-BUTTON} w={PANEL_W} radius={RADIUS} label={t("chat.attachments.sheetTitle")}>
        <col w="full" py={10} px={8}>
          {rows.map((row) => (
            <row
              key={row.source}
              id={`phone-add-${row.source}`}
              role="button"
              label={row.label}
              focusable
              h={ROW_H}
              px={16}
              gap={14}
              align="center"
              radius={ROW_H / 2}
              pressScale={0.97}
              pressFill={alpha(c.text, 0.08)}
              onPress={() => pick(row.source)}
            >
              <box w={ICON_SLOT} h={ICON_SLOT} center shrink={false}>
                <Icon icon={withStroke(row.icon, 1.75)} size={ICON_SIZE} color={c.text} />
              </box>
              <text {...LABEL} color={c.text} maxLines={1} grow={1} shrink minW={0}>
                {row.label}
              </text>
            </row>
          ))}
        </col>
      </Panel>
    </>
  );
});
