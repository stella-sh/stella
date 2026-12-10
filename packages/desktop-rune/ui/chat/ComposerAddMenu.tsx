import { memo, useCallback, useId, useState, type Dispatch, type SetStateAction } from "react";
import { toggleShowStella, useShowStellaStatus } from "@/features/show-stella/use-show-stella";
import { getDesktopApi } from "@/platform/desktop/api";
import type { ChatContext } from "@/shared/types/desktop";
import { useT } from "@/shared/i18n";
import { DropdownMenu, Icons, MenuItem, withStroke } from "../kit";
import { useTokens, fontSize } from "../theme";
import { COMPOSER_INSET_ADD_SIZE, COMPOSER_OUTER_ADD_SIZE, ComposerAddButton } from "./ComposerPrimitives";
import { attachPathsToContext } from "./attach-paths";
import { rune } from "./engine";

type ComposerAddMenuProps = {
  setChatContext: Dispatch<SetStateAction<ChatContext | null>>;
  /** The chat the files go to: one on another computer takes them by path. */
  conversationId?: string | null;
  title?: string;
  allowCapture?: boolean;
  /** Standalone circular Liquid Glass + button outside to the left of the composer pill. */
  outerGlass?: boolean;
  /** Raised concentric Liquid Glass bead inside the main composer; flat button in sidebar/compact contexts. */
  insetGlass?: boolean;
  /** Only the hidden file input: desktop-ui keeps a second add menu whose button its layout hides. */
  buttonHidden?: boolean;
};

const formatShortcut = (accelerator: string): string => {
  const mac = getDesktopApi()?.platform === "darwin";
  if (!mac) return accelerator.replace(/Control/g, "Ctrl");
  const symbols: Record<string, string> = { Control: "⌃", Alt: "⌥", Shift: "⇧", Command: "⌘", CommandOrControl: "⌘" };
  const parts = accelerator.split("+");
  const order = ["Control", "Alt", "Shift", "Command", "CommandOrControl"];
  const mods = parts.filter((part) => part in symbols).sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const keys = parts.filter((part) => !(part in symbols));
  return `${mods.map((part) => symbols[part]).join("")}${keys.join("")}`;
};

/**
 * desktop-ui's visually hidden `<input type="file">` beside each add button (clipped to 1px, so
 * it shows no ring): still a Tab stop, which opens the file picker on Space or Return.
 */
function ComposerFileInput({ onPick }: { onPick: () => void }) {
  const t = useT();
  return <box role="button" label={t("app.chat.addMenu.chooseFiles")} focusable absolute={{ left: 0, top: 0 }} w={1} h={1} focusRing={{ width: 0, color: "transparent" }} onPress={onPick} />;
}

export const ComposerAddMenu = memo(function ComposerAddMenu({ setChatContext, conversationId, title, allowCapture = true, outerGlass = false, insetGlass = false, buttonHidden = false }: ComposerAddMenuProps) {
  const t = useT();
  const tokens = useTokens();
  const id = `composer-add:${useId()}`;
  const [menuOpen, setMenuOpen] = useState(false);
  const recordScreen = useShowStellaStatus();

  const attachFiles = useCallback(async () => {
    const paths = await rune().dialog.openFile({ multi: true });
    if (!paths || paths.length === 0) return;
    await attachPathsToContext(paths, setChatContext, { conversationId });
  }, [setChatContext, conversationId]);

  const capture = useCallback(async () => {
    const api = getDesktopApi();
    if (!api) return;
    try {
      await api.capture.beginRegionCapture();
    } catch (error) {
      console.warn("[composer-add-menu] capture failed:", error);
    }
  }, []);

  const fileInput = <ComposerFileInput onPick={() => void attachFiles()} />;
  if (buttonHidden) return fileInput;
  return (
    <>
      <DropdownMenu
        id={id}
        open={menuOpen}
        onOpenChange={setMenuOpen}
        side="top"
        align="start"
        sideOffset={outerGlass ? -COMPOSER_OUTER_ADD_SIZE : insetGlass ? -COMPOSER_INSET_ADD_SIZE : -32}
        replace
        minW={220}
        maxW={280}
        trigger={(trigger) => <ComposerAddButton id={trigger.id} outerGlass={outerGlass} insetGlass={insetGlass} title={title ?? t("app.chat.addMenu.add")} onPress={trigger.toggle} />}
      >
        <MenuItem icon={withStroke(Icons.stella.Paperclip, 1.75)} onSelect={() => void attachFiles()}>
          {t("app.chat.addMenu.attachFiles")}
        </MenuItem>
        {allowCapture ? (
          <MenuItem icon={withStroke(Icons.stella.Camera, 1.75)} onSelect={() => void capture()}>
            {t("app.chat.addMenu.capture")}
          </MenuItem>
        ) : null}
        {allowCapture && recordScreen?.available ? (
          <MenuItem
            icon={withStroke(Icons.stella.Record, 1.75)}
            onSelect={() => void toggleShowStella()}
            trailing={
              recordScreen.shortcut ? (
                <text pl={16} size={fontSize.sm} tracking={12 * 0.04} color={tokens.c.textWeak} shrink={false}>
                  {formatShortcut(recordScreen.shortcut)}
                </text>
              ) : undefined
            }
          >
            {t("app.chat.addMenu.showStella")}
          </MenuItem>
        ) : null}
      </DropdownMenu>
      {fileInput}
    </>
  );
});
