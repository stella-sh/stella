import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useI18n, useT } from "@/shared/i18n";
import { useReducedMotion } from "@/shared/lib/interface-preferences";
import { Icon, Icons, type IconData } from "../../kit";
import { useMenuTriggerPress } from "../../kit/menu-switch";
import { useViewport } from "../../kit/viewport";
import type { Drag } from "../../rune";
import { minimizedTray } from "../../shell/dock/minimized-tray-store";
import { SHELL_TOPBAR_HEIGHT } from "../../shell/metrics";
import { WorkList } from "../../shell/sidebar-sections/FilesSection";
import { ActivityOverview } from "../../shell/sidebar-sections/HomeSection";
import { Panel } from "../../shell/topbar/chrome";
import { useWindowKeys } from "../../shell/window-keys";
import { ACTIVITY_SCALE, ActivityScaleScope, activityMenuSize } from "../../shell/workspace/activity-rows";
import { Reveal } from "../../shell/workspace/ActivityParts";
import { look, useTokens } from "../../theme";
import { useLookText } from "../seams";
import { glideRail, useGlidingWidth } from "./glide";
import { ICONS, KeyHint, SectionHead, studioLook } from "./parts";
import { useAppRows, useFileRows, useTasksSummary, useUpcomingSchedules } from "../live";
import { AppsList, FilesList, PopoverList, ScheduleList, TasksList } from "./sections";
import { chord, clampRailWidth, NARROW_BELOW, RAIL, railCollapsed, railFolded, railMenu, railWidth, toggleRail, toggleSection, type SectionId } from "./state";
import { WORDS } from "./words";

const SEARCH_SHORTCUTS = ["mod+k", "mod+t"];
const RAIL_SHORTCUT = ["mod+b"];
const PANEL_RADIUS = 14;
const SEARCH_TEXT = look(13, 450, { lh: 1.3 });


/** Whether the rail shows as its strip: the user collapsed it, or the window is too narrow to dock it. */
export function useRailStrip(): { strip: boolean; narrow: boolean } {
  const narrow = useViewport((w) => w < NARROW_BELOW);
  const collapsed = railCollapsed.use();
  return { strip: narrow || collapsed, narrow };
}

/** The room the rail takes at the window's start edge this frame, which the top bar's own start keeps clear. */
export function useRailRoom(): number {
  const { strip } = useRailStrip();
  const width = railWidth.use();
  return useGlidingWidth(strip ? RAIL.strip : clampRailWidth(width));
}

/** The rail's column: as wide as the rail is drawn this frame, so the chat beside it follows the glide. */
function RailFrame({ children }: { children: ReactNode }) {
  const tr = useT();
  return (
    <row id="studio-dock" role="navigation" label={tr("common.appName")} w={useRailRoom()} h="full" shrink={false} instant>
      {children}
    </row>
  );
}

/** One of the strip's icons: a place of the rail when it is collapsed, opening its list beside it. */
function StripButton({ id, icon, label, active, badge, spin, onPress }: { id: string; icon: IconData; label: string; active: boolean; badge?: number; spin?: boolean; onPress: () => void }) {
  const t = useTokens();
  const l = studioLook(t);
  const { isRTL } = useI18n();
  useMenuTriggerPress(id, onPress);
  return (
    <box
      id={id}
      role="button"
      label={label}
      title={active ? undefined : label}
      titleSide={isRTL ? "left" : "right"}
      focusable
      noWindowDrag
      w={32}
      h={32}
      center
      shrink={false}
      radius={9}
      fill={active ? l.active : undefined}
      hoverFill={active ? l.active : l.hover}
      pressFill={l.press}
      hoverGroup
      focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: 9 }}
      motion={{ dur: 0.12 }}
      onPress={onPress}
    >
      <Icon icon={icon} size={16} strokeWidth={1.65} color={active || spin ? t.c.textStrong : t.c.textBase} hoverColor={t.c.textStrong} />
      {badge ? (
        <box absolute={{ top: 3, right: 3 }} minW={13} h={13} px={3} radius={6.5} center fill={t.c.textStrong} shadows={[{ spread: 1.5, color: t.c.background }]} inert>
          <text {...look(9, 700, { lh: 1 })} color={t.c.background} nowrap>
            {badge > 9 ? "9+" : String(badge)}
          </text>
        </box>
      ) : null}
    </box>
  );
}

/** The field-shaped row that opens Search, with its shortcut. */
function SearchRow({ active, onPress }: { active: boolean; onPress: () => void }) {
  const t = useTokens();
  const tr = useT();
  const l = studioLook(t);
  useMenuTriggerPress("studio-search", onPress);
  return (
    <row
      id="studio-search"
      role="button"
      label={tr("mobile.activityHub.tabs.search")}
      focusable
      noWindowDrag
      w="full"
      h={32}
      pl={9}
      pr={9}
      gap={8}
      align="center"
      shrink={false}
      radius={9}
      fill={active ? l.fieldHover : l.field}
      hoverFill={l.fieldHover}
      pressFill={l.press}
      hoverGroup
      focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: 9 }}
      motion={{ dur: 0.12 }}
      onPress={onPress}
    >
      <Icon icon={Icons.stella.Search} size={14} strokeWidth={1.8} color={t.c.textWeak} hoverColor={t.c.textBase} />
      <text {...SEARCH_TEXT} color={t.c.textWeak} hoverColor={t.c.textBase} grow={1} shrink minW={0} nowrap truncate>
        {tr("mobile.activityHub.tabs.search")}
      </text>
      <KeyHint>{chord("K")}</KeyHint>
    </row>
  );
}

/** A section of the rail: its heading and, unfolded, its rows. */
function Section({
  id,
  label,
  count,
  countWhen = "always",
  busy,
  action,
  children,
}: {
  id: SectionId;
  label: string;
  count?: number;
  /** "folded": the rows already say how many (the task list's own rows), so the heading counts only while they are folded away. */
  countWhen?: "always" | "folded";
  busy?: boolean;
  action?: { label: string; onPress: () => void };
  children: ReactNode;
}) {
  const open = !railFolded.use().includes(id);
  const toggle = useCallback(() => toggleSection(id), [id]);
  return (
    <col id={`studio-section-${id}`} w="full" shrink={false}>
      <SectionHead id={id} label={label} count={countWhen === "folded" && open ? undefined : count} open={open} busy={busy} onToggle={toggle} action={action} />
      <Reveal open={open}>
        <col w="full" pb={2}>
          {children}
        </col>
      </Reveal>
    </col>
  );
}

/**
 * Studio's rail: the places of the app docked beside the chat as live lists (tasks at work, Apps,
 * files, what is scheduled) with Search over them. It drags wider and narrower from its edge,
 * collapses to a strip of icons whose lists open beside it, and keeps to that strip in a narrow
 * window. Its heading (the Stella mark and the collapse control) is drawn by the top bar, which
 * lies over the rail's first row.
 */
export const Dock = memo(function Dock() {
  const t = useTokens();
  const tr = useT();
  const words = useLookText(WORDS);
  const l = studioLook(t);
  const { isRTL } = useI18n();
  const { strip, narrow } = useRailStrip();
  const width = clampRailWidth(railWidth.use());
  const [dragging, setDragging] = useState(false);
  const menu = railMenu.use();
  const grab = useRef(width);
  const reducedMotion = useReducedMotion();
  const target = strip ? RAIL.strip : width;
  const settled = useRef<boolean | null>(null);
  useLayoutEffect(() => {
    glideRail(target, settled.current !== null && settled.current !== strip && !reducedMotion);
    settled.current = strip;
  }, [reducedMotion, strip, target]);

  const tasks = useTasksSummary();
  const apps = useAppRows();
  const files = useFileRows();
  const jobs = useUpcomingSchedules();

  const closeMenu = useCallback(() => railMenu.set(null), []);
  const toggleMenu = railMenu.toggle;
  const toggleSearch = useCallback(() => railMenu.toggle("search"), []);
  useEffect(() => closeMenu, [closeMenu]);

  useWindowKeys(SEARCH_SHORTCUTS, toggleSearch);
  useWindowKeys(RAIL_SHORTCUT, () => {
    if (narrow) return false;
    closeMenu();
    toggleRail();
  });

  const onResize = useCallback(
    (d: Drag) => {
      if (d.phase === "start") {
        grab.current = clampRailWidth(railWidth.get());
        setDragging(true);
        return;
      }
      const dx = isRTL ? -d.dx : d.dx;
      // Dragged well past its narrowest, the rail folds to its strip, as a split view's pane does.
      if (d.phase === "end") {
        setDragging(false);
        if (grab.current + dx < RAIL.min - 72) railCollapsed.set(true);
        return;
      }
      railWidth.set(clampRailWidth(grab.current + dx));
    },
    [isRTL],
  );

  const searchW = useViewport((w) => Math.min(380, w - 24), menu === "search");
  const searchMaxH = useViewport((_, h) => Math.min(460, h - 120), menu === "search");
  const tasksW = useViewport((w, h) => activityMenuSize(ACTIVITY_SCALE.desktop, w - RAIL.strip, h).w, menu === "tasks");
  const tasksMaxH = useViewport((w, h) => activityMenuSize(ACTIVITY_SCALE.desktop, w, h).maxH, menu === "tasks");

  const openAll = (section: "apps" | "files" | "schedule") => () => {
    closeMenu();
    minimizedTray.openSection(section);
  };
  const showAll = tr("schedule.notice.group.showAll");
  const appsLabel = tr("shell.sidebar.nav.apps");
  const filesLabel = tr("shell.display.homeLauncher.files.label");
  const scheduleLabel = tr("global.schedule.dialogTitle");
  const searchLabel = tr("mobile.activityHub.tabs.search");

  const away = isRTL ? ("left" as const) : ("right" as const);
  const stripPanel = (id: SectionId) => ({
    id: `studio-pop-${id}`,
    anchor: `studio-strip-${id}`,
    open: strip && menu === id,
    onClose: closeMenu,
    side: away,
    align: "start" as const,
    gap: 12,
    radius: PANEL_RADIUS,
  });

  return (
    <>
      <RailFrame>
        <col
          id="studio-rail"
          grow={1}
          minW={0}
          ml={isRTL ? 0 : RAIL.inset}
          mr={isRTL ? RAIL.inset : 0}
          my={RAIL.inset}
          radius={PANEL_RADIUS}
          clip={PANEL_RADIUS}
          fx={l.panel.fx}
          fill={l.panel.fill}
          border={l.panel.border}
          shadows={l.panel.shadows}
        >
          <box w="full" h={SHELL_TOPBAR_HEIGHT - RAIL.inset} shrink={false} />
          {strip ? (
            <col key="strip" w={RAIL.strip - RAIL.inset - 2} grow={1} minH={0} align="center" gap={4} pb={8} enter={{ opacity: 0, dur: 0.2 }} exit={{ opacity: 0, dur: 0.1 }}>
              <StripButton id="studio-strip-search" icon={Icons.stella.Search} label={`${searchLabel} (${chord("K")})`} active={menu === "search"} onPress={toggleSearch} />
              <box w={20} h={1} my={4} fill={l.rule} shrink={false} />
              <StripButton id="studio-strip-tasks" icon={ICONS.tasks} label={words.tasks} active={menu === "tasks"} badge={tasks.running} spin={tasks.running > 0} onPress={() => toggleMenu("tasks")} />
              <StripButton id="studio-strip-apps" icon={ICONS.apps} label={appsLabel} active={menu === "apps"} onPress={() => toggleMenu("apps")} />
              <StripButton id="studio-strip-files" icon={Icons.stella.Folder} label={filesLabel} active={menu === "files"} onPress={() => toggleMenu("files")} />
              <StripButton id="studio-strip-schedule" icon={Icons.stella.Clock} label={scheduleLabel} active={menu === "schedule"} onPress={() => toggleMenu("schedule")} />
              <box grow={1} minH={8} />
              {narrow ? null : <StripButton id="studio-strip-expand" icon={ICONS.rail} label={`${words.expand} (${chord("B")})`} active={false} onPress={toggleRail} />}
            </col>
          ) : (
            <col key="full" w={width - RAIL.inset - 2} grow={1} minH={0} shrink={false} enter={{ opacity: 0, dur: 0.24 }} exit={{ opacity: 0, dur: 0.1 }}>
              <col w="full" px={8} pb={8} shrink={false}>
                <SearchRow active={menu === "search"} onPress={toggleSearch} />
              </col>
              <col id="studio-rail-scroll" w="full" grow={1} minH={0} scrollY scrollFade={{ top: { size: 12, linear: true }, bottom: { size: 24, linear: true } }} px={8} pb={12} gap={10}>
                <Section id="tasks" label={words.tasks} count={tasks.running} countWhen="folded" busy={tasks.running > 0}>
                  <TasksList any={tasks.any} />
                </Section>
                <Section id="apps" label={appsLabel} count={apps.length} action={{ label: showAll, onPress: openAll("apps") }}>
                  <AppsList rows={apps} place="rail" />
                </Section>
                <Section id="files" label={filesLabel} count={files.length} action={{ label: showAll, onPress: openAll("files") }}>
                  <FilesList rows={files} place="rail" />
                </Section>
                <Section id="schedule" label={scheduleLabel} count={jobs.length} action={{ label: showAll, onPress: openAll("schedule") }}>
                  <ScheduleList jobs={jobs} place="rail" />
                </Section>
              </col>
            </col>
          )}
        </col>
        {strip ? null : (
          <box
            id="studio-rail-resize"
            role="separator"
            label={words.resize}
            title={words.resize}
            absolute={isRTL ? { top: RAIL.inset + PANEL_RADIUS, bottom: RAIL.inset + PANEL_RADIUS, left: -6 } : { top: RAIL.inset + PANEL_RADIUS, bottom: RAIL.inset + PANEL_RADIUS, right: -6 }}
            w={12}
            center
            raise
            noWindowDrag
            cursor="ewResize"
            hoverGroup
            onDrag={onResize}
            onDoublePress={() => railWidth.set(RAIL.initial)}
          >
            <box w={3} h={40} radius={1.5} fill={l.grip} hoverOpacity={dragging ? undefined : [0, 1]} opacity={dragging ? 1 : undefined} motion={{ dur: 0.14 }} inert />
          </box>
        )}
      </RailFrame>

      <Panel id="studio-pop-search" anchor={strip ? "studio-strip-search" : "studio-search"} open={menu === "search"} onClose={closeMenu} side={strip ? away : "bottom"} align="start" gap={strip ? 12 : 6} w={searchW} radius={PANEL_RADIUS} label={searchLabel}>
        <col id="studio-search-body" w="full" maxH={searchMaxH}>
          <WorkList section="home" embedded onPick={closeMenu} />
        </col>
      </Panel>
      <Panel {...stripPanel("tasks")} w={tasksW} maxH={tasksMaxH} label={words.tasks}>
        <col w="full" maxH={tasksMaxH} shrink minH={0} clip={0}>
          <>
            <ActivityScaleScope scale={ACTIVITY_SCALE.desktop}>
              <ActivityOverview onNavigate={closeMenu} focus="progress" />
            </ActivityScaleScope>
          </>
        </col>
      </Panel>
      <Panel {...stripPanel("apps")} w={300} label={appsLabel}>
        <PopoverList title={appsLabel} action={{ label: showAll, onPress: openAll("apps") }}>
          <AppsList rows={apps} place="popover" onNavigate={closeMenu} />
        </PopoverList>
      </Panel>
      <Panel {...stripPanel("files")} w={300} label={filesLabel}>
        <PopoverList title={filesLabel} action={{ label: showAll, onPress: openAll("files") }}>
          <FilesList rows={files} place="popover" onNavigate={closeMenu} />
        </PopoverList>
      </Panel>
      <Panel {...stripPanel("schedule")} w={300} label={scheduleLabel}>
        <PopoverList title={scheduleLabel} action={{ label: showAll, onPress: openAll("schedule") }}>
          <ScheduleList jobs={jobs} place="popover" onNavigate={closeMenu} />
        </PopoverList>
      </Panel>
    </>
  );
});
