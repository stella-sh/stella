import { memo, useCallback, useState, type ReactNode } from "react";
import { useAppSourceState, versionOffer } from "@/features/app-source/app-source-store";
import { whatsNewDialog } from "@/features/whats-new/whats-new-store";
import { Button, IconButton, Icons, PopoverHeader } from "../../kit";
import { useViewport } from "../../kit/viewport";
import { useMenuTriggerPress } from "../../kit/menu-switch";
import { useT } from "@/shared/i18n";
import { useTokens } from "../../theme";
import { Panel } from "./chrome";
import { UpdatesSection } from "../sidebar-sections/UpdatesSection";
import { ScheduleSection } from "../sidebar-sections/ScheduleSection";
import { minimizedTray } from "../dock/minimized-tray-store";

const PanelHead = ({ id, title, trailing }: { id: string; title: string; trailing?: ReactNode }) => (
  <box w="full" pt={10} px={14} pb={8} shrink={false}>
    <PopoverHeader id={id} title={title} trailing={trailing} />
  </box>
);

export const TopBarUpdatesControl = memo(function TopBarUpdatesControl({
  align = "start",
}: {
  align?: "start" | "end";
}) {
  const tk = useTokens();
  const t = useT();
  const state = useAppSourceState();
  const [open, setOpen] = useState(false);
  const hasOffer = Boolean(state && versionOffer(state));
  const panelW = useViewport((w) => Math.min(368, w - 24), open);
  const panelMaxH = useViewport((_, h) => Math.min(460, h - 84), open);
  const toggle = useCallback(() => setOpen((v) => !v), []);
  const close = useCallback(() => setOpen(false), []);
  useMenuTriggerPress("topbar-updates-button", toggle);

  return (
    <>
      <IconButton
        id="topbar-updates-button"
        slot="topbar.button"
        about={{ id: "topbar-updates-button" }}
        icon={Icons.stella.RotateCcw}
        label={t("shell.sections.updates")}
        titleSide="bottom"
        noWindowDrag
        active={open}
        dot={hasOffer ? tk.c.primary : undefined}
        onPress={toggle}
      />
      <Panel
        id="topbar-updates-panel"
        anchor="topbar-updates-button"
        open={open}
        onClose={close}
        side="bottom"
        align={align}
        w={panelW}
        maxH={panelMaxH}
        label={t("shell.sections.updates")}
      >
        <PanelHead
          id="topbar-updates-head"
          title={t("shell.sections.updates")}
          trailing={
            !state || state.recent.length === 0 ? (
              <Button
                id="topbar-updates-whats-new"
                variant="ghost"
                size="sm"
                onPress={() => {
                  setOpen(false);
                  whatsNewDialog.open();
                }}
              >
                {t("shell.topbar.whatsNew")}
              </Button>
            ) : null
          }
        />
        <box w="full" h={1} fill={tk.c.borderWeak} shrink={false} />
        <col w="full" minH={160} maxH={panelMaxH - 44} grow={1} clip={0}>
          <UpdatesSection compact />
        </col>
      </Panel>
    </>
  );
});

export const TopBarScheduleControl = memo(function TopBarScheduleControl({
  align = "start",
}: {
  align?: "start" | "end";
}) {
  const tk = useTokens();
  const t = useT();
  const [open, setOpen] = useState(false);
  const panelW = useViewport((w) => Math.min(392, w - 24), open);
  const panelMaxH = useViewport((_, h) => Math.min(480, h - 84), open);
  const toggle = useCallback(() => setOpen((v) => !v), []);
  const close = useCallback(() => setOpen(false), []);
  useMenuTriggerPress("topbar-schedule-button", toggle);

  return (
    <>
      <IconButton
        id="topbar-schedule-button"
        slot="topbar.button"
        about={{ id: "topbar-schedule-button" }}
        icon={Icons.stella.Clock}
        label={t("shell.sections.schedule")}
        titleSide="bottom"
        noWindowDrag
        active={open}
        onPress={toggle}
      />
      <Panel
        id="topbar-schedule-panel"
        anchor="topbar-schedule-button"
        open={open}
        onClose={close}
        side="bottom"
        align={align}
        w={panelW}
        maxH={panelMaxH}
        label={t("shell.sections.schedule")}
      >
        <PanelHead
          id="topbar-schedule-head"
          title={t("shell.sections.schedule")}
          trailing={
            <IconButton
              id="topbar-schedule-expand"
              icon={Icons.stella.Maximize2}
              label={t("shell.topbar.openFullSchedule")}
              size="sm"
              onPress={() => {
                setOpen(false);
                minimizedTray.openSection("schedule");
              }}
            />
          }
        />
        <box w="full" h={1} fill={tk.c.borderWeak} shrink={false} />
        <col w="full" minH={180} maxH={panelMaxH - 44} grow={1} clip={0}>
          <ScheduleSection active={open} compact />
        </col>
      </Panel>
    </>
  );
});
