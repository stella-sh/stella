import { memo, useCallback, useId, useState, type Dispatch, type SetStateAction } from "react";
import { getDesktopApi } from "@/platform/desktop/api";
import type { ChatContext } from "@/shared/types/desktop";
import { useT } from "@/shared/i18n";
import { DropdownMenu, Icons, MenuItem, withStroke } from "../kit";
import { ComposerAddButton } from "./ComposerPrimitives";
import { attachPathsToContext } from "./attach-paths";
import { liveControlBridge } from "@/features/live-control/live-control-bridge";
import { rune } from "./engine";

type ComposerAddMenuProps = {
  setChatContext: Dispatch<SetStateAction<ChatContext | null>>;
  title?: string;
  allowCapture?: boolean;
  onLiveControl?: () => void;
};

export const ComposerAddMenu = memo(function ComposerAddMenu({ setChatContext, title, allowCapture = true, onLiveControl }: ComposerAddMenuProps) {
  const t = useT();
  const id = `composer-add:${useId()}`;
  const [menuOpen, setMenuOpen] = useState(false);

  const attachFiles = useCallback(async () => {
    const paths = await rune().dialog.openFile({ multi: true });
    if (!paths || paths.length === 0) return;
    await attachPathsToContext(paths, setChatContext);
  }, [setChatContext]);

  const capture = useCallback(async () => {
    const api = getDesktopApi();
    if (!api) return;
    try {
      await api.capture.beginRegionCapture();
    } catch (error) {
      console.warn("[composer-add-menu] capture failed:", error);
    }
  }, []);

  return (
    <DropdownMenu
      id={id}
      open={menuOpen}
      onOpenChange={setMenuOpen}
      side="top"
      align="start"
      sideOffset={-32}
      replace
      minW={220}
      maxW={280}
      trigger={(trigger) => <ComposerAddButton id={trigger.id} title={title ?? t("app.chat.addMenu.add")} onPress={trigger.toggle} />}
    >
      <MenuItem icon={withStroke(Icons.stella.Paperclip, 1.75)} onSelect={() => void attachFiles()}>
        {t("app.chat.addMenu.attachFiles")}
      </MenuItem>
      {allowCapture ? (
        <MenuItem icon={withStroke(Icons.stella.Camera, 1.75)} onSelect={() => void capture()}>
          {t("app.chat.addMenu.capture")}
        </MenuItem>
      ) : null}
      {onLiveControl && liveControlBridge() ? (
        <MenuItem icon={withStroke(Icons.stella.AppWindowMac, 1.75)} onSelect={onLiveControl}>
          {t("app.chat.addMenu.liveControl")}
        </MenuItem>
      ) : null}
    </DropdownMenu>
  );
});
