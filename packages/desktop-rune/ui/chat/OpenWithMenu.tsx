import { memo, useEffect, useId, useState } from "react";
import type { ExternalOpeners } from "@stella/contracts/desktop/external-openers";
import { useT } from "@/shared/i18n";
import { showOpenPathError } from "@/features/chat/lib/open-local-path";
import { openersFor, openWith } from "@/shared/lib/open-with";
import { revealInFolder, revealLabel } from "@/shared/lib/reveal-in-folder";
import { DropdownMenu, Icon, Icons, MenuItem, MenuSeparator, withStroke } from "../kit";
import { fontSize, useTokens, radius } from "../theme";

const openWithDefault = async (filePath: string) => {
  const result = await window.desktop?.system?.openPath?.(filePath).catch(() => null);
  if (result && !result.ok && result.error) showOpenPathError(result.error);
};

export const OpenWithMenu = memo(function OpenWithMenu({ filePath }: { filePath: string }) {
  const t = useT();
  const tokens = useTokens();
  const id = `open-with:${useId()}`;
  const [open, setOpen] = useState(false);
  const [listed, setListed] = useState<{ filePath: string; openers: ExternalOpeners } | null>(null);
  const openers = listed?.filePath === filePath ? listed.openers : null;

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void openersFor(filePath).then((next) => {
      if (!cancelled) setListed({ filePath, openers: next });
    });
    return () => {
      cancelled = true;
    };
  }, [open, filePath]);

  return (
    <DropdownMenu
      id={id}
      open={open}
      onOpenChange={setOpen}
      side="top"
      align="end"
      sideOffset={6}
      trigger={(trigger) => (
        <box
          id={trigger.id}
          role="button"
          focusable
          title={t("app.chat.openWith.otherWaysTitle")}
          label={t("app.chat.openWith.otherWaysLabel")}
          pad={2}
          radius={radius.xs}
          center
          hoverGroup
          focusRing={{ color: tokens.c.ring, width: 2, offset: 0 }}
          onPress={trigger.toggle}
        >
          <box hoverColor={tokens.c.textStrong}>
            <Icon icon={withStroke(Icons.stella.ChevronDown, 2)} size={12} color={trigger.open ? tokens.c.textStrong : tokens.c.textWeak} />
          </box>
        </box>
      )}
    >
      {openers === null ? (
        <text py={6} px={12} size={fontSize.sm} color={tokens.c.textWeak}>
          {t("app.chat.openWith.loading")}
        </text>
      ) : (
        <>
          {openers.apps.map((app) => (
            <MenuItem key={app.id} onSelect={() => void openWith(filePath, app.id)}>
              {app.label}
            </MenuItem>
          ))}
          {openers.choose ? <MenuItem onSelect={() => void openWith(filePath, null)}>{t("contextMenu.openWithOther")}</MenuItem> : null}
          {openers.apps.length > 0 || openers.choose ? <MenuSeparator /> : null}
          <MenuItem onSelect={() => void openWithDefault(filePath)}>{t("contextMenu.openWithDefaultApp")}</MenuItem>
          <MenuItem onSelect={() => revealInFolder(filePath)}>{revealLabel()}</MenuItem>
        </>
      )}
    </DropdownMenu>
  );
});