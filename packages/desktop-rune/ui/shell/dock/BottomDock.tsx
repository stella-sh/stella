import { Surface, useLook } from "../../looks/seams";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { BrowserViewState } from "@stella/contracts/desktop/browser-view";
import type { DisplayTabPayload } from "@stella/contracts/desktop/display-payload";
import { isViewPath } from "@stella/views/paths";
import { useFileViewer } from "@/features/workspace-display/file-viewer-store";
import { useDisplayPanelOpen, useDisplayTabList } from "@/features/workspace-display/tab-store";
import { useActiveSidebarSection } from "@/features/workspace-display/sidebar-sections";
import { displaySearchStore } from "@/features/workspace-display/display-search-store";
import { useWorkFileEntries } from "@/features/workspace-display/work-files";
import { splitWorkFiles } from "@/features/workspace-display/file-kinds";
import { openDisplayPayloadTab } from "@/features/workspace-display/open-payload";
import type { DisplayTabKind } from "@/features/workspace-display/types";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { LibraryRows } from "../../apps/LibraryRows";
import { BUILT_IN_APPS } from "../../apps/built-in-apps";
import { useCatalogLaunch } from "../catalog/catalog-launch";
import { translateNow, useT } from "@/shared/i18n";
import { contextMenu } from "@/platform/context-menu";
import type { IndexedView } from "@stella/contracts/backend/view-index";
import { openIndexedView } from "../../apps/open-indexed-view";
import { hideIndexedView, setViewKind, useIndexedViews, viewKindOf } from "../../apps/view-kind";
import { useViewIcon } from "../../views/ViewRenderer";
import { Button, EmptyState, Icons, PopoverHeader, showToast, type IconData } from "../../kit";
import { useViewport } from "../../kit/viewport";
import { addMenuAnchor, addMenuTriggerPress } from "../../kit/menu-switch-registry";
import { derive, look, mixOklch, useTokens, type Tokens, fontSize, radius } from "../../theme";
import { GroupIcon, Panel } from "../topbar/chrome";
import { chromeGlass, GlassSheen } from "../glass";
import { WorkList } from "../sidebar-sections/FilesSection";
import { useWindowKeys } from "../window-keys";
import { SHELL_TOPBAR_HEIGHT } from "../metrics";
import { STELLA_MARK_ICON, STELLA_OPTIONS_MENU_W, StellaOptionsMenuBody } from "./StellaOptionsMenu";
import { categoryOfSection, minimizedTray, sectionItemId, useMinimizedTray, type DockCategory } from "./minimized-tray-store";

const APPS_GRID_ICON: IconData = {
  name: "dock/apps-grid",
  view: 24,
  body: `<g fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="7" height="7" rx="1.75"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.75"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.75"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.75"/></g>`,
};

type DockSlot = DockCategory | "stella";
type DockMenu = Exclude<DockSlot, "email">;

const DOCK_ITEMS: readonly { id: DockSlot; label: string; icon: IconData }[] = [
  { id: "files", label: "Files", icon: Icons.stella.Folder },
  { id: "apps", label: "Apps", icon: APPS_GRID_ICON },
  { id: "stella", label: "Stella", icon: STELLA_MARK_ICON },
  { id: "search", label: "Search", icon: Icons.stella.Search },
];

const SEARCH_SHORTCUTS = ["mod+k", "mod+t"];
const POP_ITEM_TEXT = look(fontSize.sm, 450, { lh: 1.3 });
const POP_META_TEXT = look(fontSize.xs, 400);

function dockLook(t: Tokens) {
  return derive(t, "bottom-dock", (t) => ({
    iconStrong: t.c.textStrong,
    hover: mixOklch(t.c.foreground, t.dark ? 7 : 5.5, "transparent"),
    open: mixOklch(t.c.foreground, t.dark ? 11 : 9, "transparent"),
    pillActive: mixOklch(t.c.foreground, t.dark ? 11.5 : 9, "transparent"),
    pillActiveHover: mixOklch(t.c.foreground, t.dark ? 14 : 11, "transparent"),
    sep: t.c.borderWeak,
  }));
}

function formatAge(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.round(diff / 60_000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  return `${days}d ago`;
}

function DockPopoverHeader({ title, actionLabel, onAction }: { title: string; actionLabel?: string; onAction?: () => void }) {
  return (
    <box w="full" pl={10} pr={4} pt={4} pb={4}>
      <PopoverHeader
        title={title}
        trailing={
          actionLabel && onAction ? (
            <Button variant="ghost" size="sm" onPress={onAction}>
              {actionLabel}
            </Button>
          ) : null
        }
      />
    </box>
  );
}

function PopoverItem({
  id,
  icon,
  tabKind,
  title,
  meta,
  active,
  onPress,
}: {
  id: string;
  icon?: IconData;
  tabKind?: DisplayTabKind;
  title: string;
  meta?: string;
  active?: boolean;
  onPress: () => void;
}) {
  const t = useTokens();
  const l = dockLook(t);
  return (
    <row
      id={id}
      role="menuitem"
      focusable
      w="full"
      h={32}
      px={8}
      gap={8}
      align="center"
      radius={radius.md}
      hover={l.hover}
      hoverGroup
      focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: radius.md }}
      onPress={onPress}
    >
      <box w={16} h={16} center shrink={false}>
        {tabKind ? (
          <DisplayTabIcon kind={tabKind} size={15} color={active ? t.c.textStrong : t.c.textWeak} />
        ) : (
          <GroupIcon icon={icon ?? Icons.stella.File} size={15} strokeWidth={1.65} color={active ? t.c.textStrong : t.c.textWeak} hoverColor={t.c.textStrong} />
        )}
      </box>
      <text {...POP_ITEM_TEXT} weight={active ? 500 : 450} color={active ? t.c.textStrong : t.c.textBase} hoverColor={t.c.textStrong} grow={1} shrink minW={0} nowrap truncate>
        {title}
      </text>
      {meta ? (
        <text {...POP_META_TEXT} color={active ? t.c.primary : t.c.textWeak} shrink={false} nowrap>
          {meta}
        </text>
      ) : null}
    </row>
  );
}

function FilesPopoverBody({ onClose }: { onClose: () => void }) {
  const entries = splitWorkFiles(useWorkFileEntries()).everyday;
  const viewer = useFileViewer();
  const { tabs: displayItems } = useDisplayTabList();
  const tray = useMinimizedTray();

  const minimizedIds = useMemo(
    () => new Set(tray.items.filter((item) => item.id !== tray.activeId).map((item) => item.id)),
    [tray.activeId, tray.items],
  );

  const rows = useMemo(() => {
    const out: { id: string; title: string; kind: DisplayTabKind; payload?: DisplayTabPayload; tabId?: string; meta: string; ts: number }[] = [];
    const seenPaths = new Set<string>();
    const pathsOf = (payload: DisplayTabPayload | undefined, filePath?: string): string[] =>
      [payload?.cloudDrivePath, filePath, payload && "filePath" in payload ? String(payload.filePath) : undefined].filter((p): p is string => !!p);

    for (const tab of displayItems) {
      if (tab.kind === "trash") continue;
      if (tab.payload?.kind === "canvas-html" && isViewPath(tab.payload.filePath)) continue;
      const isOpen = viewer.fileId === tab.id;
      const isMin = minimizedIds.has(tab.id);
      if (!isOpen && !isMin) continue;
      for (const p of pathsOf(tab.payload)) seenPaths.add(p);
      out.push({
        id: tab.id,
        title: tab.title,
        kind: tab.kind,
        tabId: tab.id,
        meta: isOpen ? "Open" : "Minimized",
        ts: Date.now() + (isOpen ? 2 : 1),
      });
    }

    for (const entry of entries) {
      if (entry.filePath && isViewPath(entry.filePath)) continue;
      const paths = pathsOf(entry.payload, entry.filePath);
      if (paths.some((p) => seenPaths.has(p)) || seenPaths.has(entry.id)) continue;
      for (const p of paths) seenPaths.add(p);
      seenPaths.add(entry.id);
      out.push({
        id: entry.id,
        title: entry.title,
        kind: entry.kind,
        payload: entry.payload,
        meta: formatAge(entry.createdAt),
        ts: entry.createdAt,
      });
    }

    return out.sort((a, b) => b.ts - a.ts).slice(0, 12);
  }, [displayItems, entries, minimizedIds, viewer.fileId]);

  return (
    <col w="full" pad={8} gap={1}>
      <DockPopoverHeader
        title="Files"
        actionLabel="Browse all"
        onAction={() => {
          onClose();
          minimizedTray.openSection("files");
        }}
      />
      {rows.length === 0 ? (
        <EmptyState id="dock-files-empty" motif="files" size="compact" title="No files yet" body="Files from Stella show up here." />
      ) : (
        <col w="full" maxH={310} scrollY gap={1}>
          {rows.map((row) => (
            <PopoverItem
              key={row.id}
              id={`dock-file-${row.id.replace(/[^\w-]/gu, "_").slice(-40)}`}
              tabKind={row.kind}
              title={row.title}
              meta={row.meta}
              active={row.meta === "Open"}
              onPress={() => {
                onClose();
                if (row.tabId) {
                  minimizedTray.openViewer(row.tabId);
                } else if (row.payload) {
                  openDisplayPayloadTab(row.payload);
                }
              }}
            />
          ))}
        </col>
      )}
    </col>
  );
}

function IndexedViewPopoverRow({
  view,
  status,
  onPick,
}: {
  view: NonNullable<ReturnType<typeof useIndexedViews>["value"]>[number];
  status?: string;
  onPick: () => void;
}) {
  const icon = useViewIcon(view.icon) ?? Icons.stella.AppWindowMac;
  return (
    <PopoverItem
      id={`dock-app-${view.id.replace(/[^\w-]/gu, "_").slice(-40)}`}
      icon={icon}
      title={view.title}
      meta={status}
      active={status === "Open"}
      onPress={onPick}
    />
  );
}

function AppsPopoverBody({ onClose }: { onClose: () => void }) {
  const t = useTokens();
  const l = dockLook(t);
  const views = useIndexedViews().value ?? [];
  const viewer = useFileViewer();
  const { tabs: displayItems } = useDisplayTabList();
  const tray = useMinimizedTray();
  const tr = useT();
  const activeSection = useActiveSidebarSection();
  const catalog = useCatalogLaunch();

  const openPath = useMemo(() => {
    const active = displayItems.find((d) => d.id === viewer.fileId);
    return active?.payload?.kind === "canvas-html" ? active.payload.filePath : null;
  }, [displayItems, viewer.fileId]);

  const minimizedPaths = useMemo(() => {
    const set = new Set<string>();
    for (const item of tray.items) {
      if (item.kind !== "viewer" || item.id === tray.activeId) continue;
      const tab = displayItems.find((d) => d.id === item.id);
      if (tab?.payload?.kind === "canvas-html") set.add(tab.payload.filePath);
    }
    return set;
  }, [displayItems, tray.activeId, tray.items]);

  const appsList = useMemo(() => views.filter((v) => viewKindOf(v) === "app"), [views]);
  const viewsList = useMemo(() => views.filter((v) => viewKindOf(v) !== "app"), [views]);

  const statusOf = (filePath: string): string | undefined =>
    openPath === filePath ? "Open" : minimizedPaths.has(filePath) ? "Minimized" : undefined;

  const viewRows = (items: typeof views) => (
    <LibraryRows height={32} gap={1}>
      {items.map((view) => (
        <IndexedViewPopoverRow
          key={view.id}
          view={view}
          status={statusOf(view.filePath)}
          onPick={() => {
            onClose();
            void openIndexedView(view);
          }}
        />
      ))}
    </LibraryRows>
  );

  const hasAny = appsList.length > 0 || viewsList.length > 0;

  return (
    <col w="full" pad={8} gap={1}>
      <DockPopoverHeader
        title="Apps & Views"
        actionLabel="Browse all"
        onAction={() => {
          onClose();
          minimizedTray.openSection("apps");
        }}
      />
      <col w="full" maxH={320} scrollY gap={1}>
        {BUILT_IN_APPS.map((app) => (
          <PopoverItem
            key={app.section}
            id={`dock-built-in-${app.section}`}
            icon={app.icon}
            title={tr(app.labelKey)}
            meta={activeSection === app.section ? "Open" : undefined}
            active={activeSection === app.section}
            onPress={() => {
              onClose();
              minimizedTray.openSection(app.section);
            }}
          />
        ))}
        {catalog ? (
          <PopoverItem
            id={`dock-catalog-${catalog.id}`}
            icon={Icons.stella.AppWindowMac}
            title={catalog.title}
            meta={statusOf(catalog.filePath)}
            active={openPath === catalog.filePath}
            onPress={() => {
              onClose();
              openDisplayPayloadTab({ kind: "canvas-html", filePath: catalog.filePath, title: catalog.title, slug: catalog.id, createdAt: Date.now() });
            }}
          />
        ) : null}
        {hasAny ? <box w="full" h={1} my={4} fill={l.sep} /> : null}
        {viewRows(appsList)}
        {appsList.length > 0 && viewsList.length > 0 ? (
          <box w="full" h={1} my={4} fill={l.sep} />
        ) : null}
        {viewRows(viewsList)}
      </col>
    </col>
  );
}

function BrowserPopoverBody({ browserState, onClose }: { browserState: BrowserViewState | null; onClose: () => void }) {
  const panelOpen = useDisplayPanelOpen();
  const activeSection = useActiveSidebarSection();
  const isBrowserOpen = panelOpen && activeSection === "browser";
  const tabs = browserState?.tabs ?? [];

  return (
    <col w="full" pad={8} gap={1}>
      <DockPopoverHeader
        title="Browser"
        actionLabel={isBrowserOpen ? "Active" : "Open"}
        onAction={() => {
          onClose();
          minimizedTray.openSection("browser");
        }}
      />
      <col w="full" maxH={260} scrollY gap={1}>
        {tabs.map((tab) => {
          const isTabActive = browserState?.activeTabId === tab.id;
          return (
            <PopoverItem
              key={tab.id}
              id={`dock-browser-tab-${tab.id}`}
              icon={Icons.stella.Globe}
              title={tab.title || tab.url || "Tab"}
              meta={isTabActive ? "Active" : undefined}
              active={isTabActive && isBrowserOpen}
              onPress={() => {
                onClose();
                void window.desktop?.browserView?.selectTab?.({ tabId: tab.id, ownerId: tab.ownerId, activate: true });
                minimizedTray.openSection("browser");
              }}
            />
          );
        })}
      </col>
    </col>
  );
}

const RAIL_LEFT = 16;
const RAIL_PROXIMITY = 22;
const RAIL_PAD = 6;
const RAIL_ITEM = 32;
const RAIL_GAP = 4;
const RAIL_W = RAIL_ITEM + RAIL_PAD * 2;
const RAIL_EXPANDED_W = 124;
/** Wider while Apps sit on the rail, so their names have room. */
const RAIL_EXPANDED_APPS_W = 184;
const RAIL_RADIUS = RAIL_W / 2;
/** What a tall rail keeps clear at the window's top (the top bar's controls) and, to stay centred, its bottom. */
const RAIL_MARGIN = SHELL_TOPBAR_HEIGHT + 8;
/** The hairline between the places and the Apps, with its room above and below. */
const RAIL_DIVIDER_H = 7;
const RAIL_LABEL_TEXT = look(fontSize.base, 500, { lh: 1.3, em: -0.008 });

type RailSlot = DockSlot;
type RailMenu = DockMenu;

/**
 * The rail's own places. Every App sits on the rail itself, under them, so the rail has no Apps button;
 * looks that draw their own places (`layout.places`) still get Apps from DOCK_ITEMS.
 */
const RAIL_ITEMS = DOCK_ITEMS.filter((item) => item.id !== "apps");
const RAIL_PLACES_H = RAIL_ITEMS.length * RAIL_ITEM + (RAIL_ITEMS.length - 1) * RAIL_GAP;
const RAIL_MENU_LABELS: Record<RailMenu, string> = { files: "Files", apps: "Apps", browser: "Browser", stella: "Stella", search: "Search" };

/**
 * How tall the Apps list is in a window `viewportH` tall: all of it when it fits, else what fits (it
 * scrolls), and 0 (not shown) when not even one App fits under the places.
 */
const railAppsListH = (viewportH: number, count: number): number => {
  if (count === 0) return 0;
  const whole = count * RAIL_ITEM + (count - 1) * RAIL_GAP;
  const room = viewportH - RAIL_MARGIN * 2 - RAIL_PAD * 2 - RAIL_PLACES_H - RAIL_GAP * 2 - RAIL_DIVIDER_H;
  return room < RAIL_ITEM ? 0 : Math.min(whole, room);
};

const railHeight = (appsListH: number): number =>
  RAIL_PAD * 2 + RAIL_PLACES_H + (appsListH > 0 ? RAIL_GAP * 2 + RAIL_DIVIDER_H + appsListH : 0);

const railTop = (viewportH: number, railH: number): number => Math.max(8, Math.round((viewportH - railH) / 2));

const RailZoneUnderMenu = memo(function RailZoneUnderMenu({
  railH,
  expandedW,
  onHover,
  onPress,
}: {
  railH: number;
  expandedW: number;
  onHover: (inside: boolean) => void;
  onPress: () => void;
}) {
  const top = useViewport((_, h) => railTop(h, railH));
  const zone = {
    x: RAIL_LEFT - RAIL_PROXIMITY,
    y: top - RAIL_PROXIMITY,
    w: expandedW + RAIL_PROXIMITY * 2,
    h: railH + RAIL_PROXIMITY * 2,
  };
  const [origin, setOrigin] = useState<{ x: number; y: number } | null>(null);
  const hover = useRef(onHover);
  hover.current = onHover;
  useEffect(() => () => hover.current(false), []);
  return (
    <>
      <box
        absolute={{ left: 0, top: 0 }}
        w={0}
        h={0}
        inert
        onLayout={(r) => setOrigin((o) => (o && Math.abs(o.x - r.x) < 0.5 && Math.abs(o.y - r.y) < 0.5 ? o : { x: r.x, y: r.y }))}
      />
      {origin ? (
        <box
          id="left-rail-zone-under-menu"
          absolute={{ left: zone.x - origin.x, top: zone.y - origin.y }}
          w={zone.w}
          h={zone.h}
          noWindowDrag
          pressOnDown
          onHover={onHover}
          onPress={onPress}
        />
      ) : null}
    </>
  );
});

const RailMenusLive = memo(function RailMenusLive() {
  useWorkFileEntries();
  useIndexedViews();
  return null;
});

const LeftRailPosition = memo(function LeftRailPosition({
  railH,
  expandedW,
  hoverHeld,
  onHover,
  children,
}: {
  railH: number;
  expandedW: number;
  hoverHeld: boolean;
  onHover: (inside: boolean) => void;
  children: ReactNode;
}) {
  const top = useViewport((_, h) => railTop(h, railH));
  return (
    <box
      id="left-rail-proximity"
      absolute={{ left: RAIL_LEFT - RAIL_PROXIMITY, top: top - RAIL_PROXIMITY }}
      pad={RAIL_PROXIMITY}
      w={hoverHeld ? expandedW + RAIL_PROXIMITY * 2 : undefined}
      raise={3}
      noWindowDrag
      onHover={onHover}
    >
      {children}
    </box>
  );
});

/** One App on the rail: its icon, and its name while the rail is open wide. */
const RailAppButton = memo(function RailAppButton({
  id,
  label,
  icon,
  iconName,
  active,
  expanded,
  onPress,
  onContextMenu,
}: {
  id: string;
  label: string;
  icon?: IconData;
  iconName?: string | null;
  active: boolean;
  expanded: boolean;
  onPress: () => void;
  onContextMenu?: (at: { x: number; y: number }) => void;
}) {
  const t = useTokens();
  const l = dockLook(t);
  const named = useViewIcon(iconName);
  const glyph = icon ?? named ?? Icons.stella.AppWindowMac;
  return (
    <row
      id={id}
      role="button"
      selected={active}
      label={label}
      title={expanded ? undefined : label}
      titleSide="right"
      focusable
      noWindowDrag
      w="full"
      h={RAIL_ITEM}
      minH={RAIL_ITEM}
      pl={8}
      pr={10}
      gap={10}
      align="center"
      shrink={false}
      radius={RAIL_ITEM / 2}
      fill={active ? l.pillActive : undefined}
      hover={active ? l.pillActiveHover : l.hover}
      hoverGroup
      focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: RAIL_ITEM / 2 }}
      motion={{ dur: 0.14 }}
      onPress={onPress}
      onContextMenu={onContextMenu}
    >
      <box w={16} h={16} center shrink={false}>
        <GroupIcon icon={glyph} size={16} strokeWidth={1.65} color={active ? l.iconStrong : t.c.textBase} hoverColor={l.iconStrong} />
      </box>
      <text
        {...RAIL_LABEL_TEXT}
        color={active ? l.iconStrong : t.c.textBase}
        hoverColor={l.iconStrong}
        opacity={expanded ? 1 : 0}
        motion={{ dur: 0.22 }}
        grow={1}
        shrink
        minW={0}
        nowrap
        truncate
      >
        {label}
      </text>
    </row>
  );
});

const railKey = (raw: string) => raw.replace(/[^\w-]/gu, "_").slice(-60);

const openRailView = (view: IndexedView) => {
  openIndexedView(view).catch(() => showToast(translateNow("app.apps.viewOpenFailed")));
};

/**
 * The whole Apps and Views library (your Views, Meetings, what's hidden), which the rail has no button
 * for: on a right-click anywhere on the rail, and under each App's own moves.
 */
const allAppsAndViews = () => [{ label: translateNow("app.apps.allAppsAndViews"), run: () => minimizedTray.openSection("apps") }];
const railMenu = contextMenu(() => [allAppsAndViews()]);

/** Right-click on one of your Apps: the moves Apps offers for it. */
const railViewMenu = (view: IndexedView) =>
  contextMenu(() => [
    [
      { label: translateNow("app.apps.removeView"), run: () => void setViewKind(view, "view") },
      { label: translateNow("app.apps.hideView"), run: () => hideIndexedView(view) },
    ],
    allAppsAndViews(),
  ]);

/** Built-in Apps on the rail (Meetings stays in Apps). */
const RAIL_BUILT_IN_APPS = BUILT_IN_APPS.filter((app) => app.section === "email" || app.section === "music");

export const LeftGlassRail = memo(function LeftGlassRail() {
  const t = useTokens();
  const l = dockLook(t);
  const m = chromeGlass(t).controls;
  const viewer = useFileViewer();
  const panelOpen = useDisplayPanelOpen();
  const activeSection = useActiveSidebarSection();
  const tray = useMinimizedTray();
  const tr = useT();
  const views = useIndexedViews().value;
  const catalog = useCatalogLaunch();
  const { tabs: displayItems } = useDisplayTabList();
  const [openMenu, setOpenMenu] = useState<RailMenu | null>(null);
  const lastMenu = useRef<RailMenu>("files");
  if (openMenu) lastMenu.current = openMenu;
  const [near, setNear] = useState(false);
  const nearUnderMenu = useRef(false);
  const [hoverHeld, setHoverHeld] = useState(false);
  const [browserState, setBrowserState] = useState<BrowserViewState | null>(null);
  const latestBrowserStateRef = useRef<BrowserViewState | null>(null);
  const openMenuRef = useRef<RailMenu | null>(openMenu);
  openMenuRef.current = openMenu;
  const searchW = useViewport((w) => Math.min(360, w - 24), openMenu === "search");
  const searchMaxH = useViewport((_, h) => Math.min(440, h - 140), openMenu === "search");
  const expanded = openMenu !== null || (near && !hoverHeld);

  const openPath = useMemo(() => {
    const active = displayItems.find((d) => d.id === viewer.fileId);
    return active?.payload?.kind === "canvas-html" ? active.payload.filePath : null;
  }, [displayItems, viewer.fileId]);

  // Your Apps in the order you got them, so editing one never reshuffles the rail.
  const userApps = useMemo(
    () => (views ?? []).filter((v) => viewKindOf(v) === "app").sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
    [views],
  );
  const railAppCount = RAIL_BUILT_IN_APPS.length + (catalog ? 1 : 0) + userApps.length;
  const appsListH = useViewport((_, h) => railAppsListH(h, railAppCount));
  const appsListWhole = railAppCount * RAIL_ITEM + (railAppCount - 1) * RAIL_GAP;
  const railH = railHeight(appsListH);
  const expandedW = appsListH > 0 ? RAIL_EXPANDED_APPS_W : RAIL_EXPANDED_W;

  const heldSeen = useRef(false);
  const onZoneHover = useCallback((inside: boolean) => {
    setNear(inside);
    if (inside) heldSeen.current = true;
    else setHoverHeld(false);
  }, []);

  useEffect(() => {
    const api = window.desktop?.browserView;
    if (!api) return;
    let live = true;
    const apply = (next: BrowserViewState | null) => {
      if (!live || !next) return;
      const prevHadTabs = (latestBrowserStateRef.current?.tabs?.length ?? 0) > 0;
      const nextHasTabs = (next.tabs?.length ?? 0) > 0;
      latestBrowserStateRef.current = next;
      if (openMenuRef.current === "browser" || prevHadTabs !== nextHasTabs) {
        setBrowserState(next);
      }
    };
    void api
      .getState()
      .then((res) => apply(res as BrowserViewState | null))
      .catch(() => undefined);
    const unsub = api.onState?.((next) => apply(next as BrowserViewState | null));
    return () => {
      live = false;
      unsub?.();
    };
  }, []);

  useEffect(() => {
    if (openMenu === "browser" && latestBrowserStateRef.current) {
      setBrowserState(latestBrowserStateRef.current);
    }
  }, [openMenu]);

  const closeMenu = useCallback(() => {
    setOpenMenu(null);
    displaySearchStore.close();
    setNear(nearUnderMenu.current);
  }, []);

  const closeMenuFromRail = useCallback(() => {
    closeMenu();
    setHoverHeld(true);
    heldSeen.current = false;
  }, [closeMenu]);

  useEffect(() => {
    if (!hoverHeld) return;
    const check = setTimeout(() => {
      if (!heldSeen.current) {
        setHoverHeld(false);
        setNear(false);
      }
    }, 250);
    return () => clearTimeout(check);
  }, [hoverHeld]);

  const toggleMenu = useCallback((id: RailMenu) => {
    setOpenMenu((current) => {
      const next = current === id ? null : id;
      if (next === "search") displaySearchStore.open();
      else displaySearchStore.close();
      return next;
    });
  }, []);

  useEffect(() => {
    const offs = DOCK_ITEMS.map((item) => addMenuAnchor(`left-rail-btn-${item.id}`));
    return () => offs.forEach((off) => off());
  }, []);

  useWindowKeys(SEARCH_SHORTCUTS, () => {
    toggleMenu("search");
  });

  const openPermanentCategory = useMemo<DockCategory | null>(() => {
    if (!panelOpen || viewer.fileId) return null;
    return categoryOfSection(activeSection);
  }, [activeSection, panelOpen, viewer.fileId]);

  const hasBrowserTabs = (browserState?.tabs?.length ?? 0) > 0;

  const handlePress = useCallback(
    (id: RailSlot) => {
      if (id === "email") {
        closeMenu();
        if (tray.activeId === sectionItemId("email")) minimizedTray.minimizeSection("email");
        else minimizedTray.openSection("email");
        return;
      }
      if (id === "browser" && !hasBrowserTabs) {
        closeMenu();
        if (tray.activeId === sectionItemId("browser")) minimizedTray.minimizeSection("browser");
        else minimizedTray.openSection("browser");
        return;
      }
      toggleMenu(id);
    },
    [closeMenu, hasBrowserTabs, toggleMenu, tray.activeId],
  );

  const railPress = useRef(handlePress);
  railPress.current = handlePress;
  useEffect(() => {
    const offs = DOCK_ITEMS.map((item) => addMenuTriggerPress(`left-rail-btn-${item.id}`, { current: () => railPress.current(item.id) }));
    for (const item of DOCK_ITEMS) globalThis.stella?.setPressOnDown?.(`left-rail-btn-${item.id}`, true);
    return () => {
      offs.forEach((off) => off());
      for (const item of DOCK_ITEMS) globalThis.stella?.setPressOnDown?.(`left-rail-btn-${item.id}`, false);
    };
  }, []);

  const shownMenu = openMenu ?? lastMenu.current;
  const lookLayout = useLook()?.layout;
  const drawPlaces = lookLayout?.places;
  const panelWay = lookLayout?.placePanels;

  const onZoneUnderMenuHover = useCallback((inside: boolean) => {
    nearUnderMenu.current = inside;
  }, []);

  const ownPlaces = drawPlaces
    ? drawPlaces(
        DOCK_ITEMS.map((item) => ({
          id: item.id,
          label: item.label,
          icon: item.icon,
          open: openMenu === item.id,
          active: openPermanentCategory === item.id,
          button: {
            id: `left-rail-btn-${item.id}`,
            role: "button",
            selected: openPermanentCategory === item.id,
            label: item.label,
            focusable: true,
            noWindowDrag: true,
            cursor: "pointer",
            onPress: () => handlePress(item.id),
          },
        })),
      )
    : null;

  return (
    <>
      <RailMenusLive />
      {drawPlaces ? ownPlaces : (
      <LeftRailPosition railH={railH} expandedW={expandedW} hoverHeld={hoverHeld} onHover={onZoneHover}>
        <Surface slot="rail" as="col"
          id="left-glass-rail"
          role="toolbar"
          label="Places"
          w={expanded ? expandedW : RAIL_W}
          h={railH}
          minH={railH}
          maxH={railH}
          onContextMenu={railMenu}
          pad={RAIL_PAD}
          gap={RAIL_GAP}
          radius={RAIL_RADIUS}
          clip={RAIL_RADIUS}
          fx={m.fx}
          fill={m.fill}
          border={m.border}
          shadows={m.shadows}
          motion={{ dur: 0.32, bounce: 0.08 }}
        >
          <GlassSheen radius={RAIL_RADIUS} />
          {RAIL_ITEMS.map((item) => {
            const sectionActive = openPermanentCategory === item.id;
            const menuActive = openMenu === item.id;
            const highlighted = sectionActive || menuActive;
            return (
              <row
                key={item.id}
                id={`left-rail-btn-${item.id}`}
                role="button"
                selected={sectionActive}
                label={item.label}
                title={expanded ? undefined : item.id === "search" ? "Search (⌘K)" : item.label}
                titleSide="right"
                focusable
                noWindowDrag
                w="full"
                h={RAIL_ITEM}
                minH={RAIL_ITEM}
                pl={8}
                gap={10}
                align="center"
                shrink={false}
                radius={RAIL_ITEM / 2}
                fill={sectionActive ? l.pillActive : menuActive ? l.open : undefined}
                hover={sectionActive ? l.pillActiveHover : menuActive ? l.open : l.hover}
                hoverGroup
                focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: RAIL_ITEM / 2 }}
                motion={{ dur: 0.14 }}
                onPress={() => handlePress(item.id)}
              >
                <box w={16} h={16} center shrink={false}>
                  <GroupIcon icon={item.icon} size={16} strokeWidth={1.65} color={highlighted ? l.iconStrong : t.c.textBase} hoverColor={l.iconStrong} />
                </box>
                <text
                  {...RAIL_LABEL_TEXT}
                  color={highlighted ? l.iconStrong : t.c.textBase}
                  hoverColor={l.iconStrong}
                  opacity={expanded ? 1 : 0}
                  motion={{ dur: 0.22 }}
                  shrink={false}
                  nowrap
                >
                  {item.label}
                </text>
              </row>
            );
          })}
          {appsListH > 0 ? (
            <>
              <box id="left-rail-apps-divider" w="full" h={RAIL_DIVIDER_H} px={8} shrink={false} justify="center">
                <box w="full" h={1} fill={l.sep} />
              </box>
              <col
                id="left-rail-apps"
                role="group"
                label={tr("app.apps.tabApps")}
                w="full"
                h={appsListH}
                minH={appsListH}
                shrink={false}
                gap={RAIL_GAP}
                scrollY={appsListH < appsListWhole}
              >
                {RAIL_BUILT_IN_APPS.map((app) => (
                  <RailAppButton
                    key={app.section}
                    id={`left-rail-app-${app.section}`}
                    label={tr(app.labelKey)}
                    icon={app.icon}
                    active={tray.activeId === sectionItemId(app.section)}
                    expanded={expanded}
                    onContextMenu={railMenu}
                    onPress={() => {
                      closeMenu();
                      if (tray.activeId === sectionItemId(app.section)) minimizedTray.minimizeSection(app.section);
                      else minimizedTray.openSection(app.section);
                    }}
                  />
                ))}
                {catalog ? (
                  <RailAppButton
                    id={`left-rail-app-catalog-${catalog.id}`}
                    label={catalog.title}
                    icon={Icons.stella.AppWindowMac}
                    active={openPath === catalog.filePath}
                    expanded={expanded}
                    onContextMenu={railMenu}
                    onPress={() => {
                      closeMenu();
                      if (openPath === catalog.filePath) minimizedTray.minimizeViewer();
                      else openDisplayPayloadTab({ kind: "canvas-html", filePath: catalog.filePath, title: catalog.title, slug: catalog.id, createdAt: Date.now() });
                    }}
                  />
                ) : null}
                {userApps.map((view) => (
                  <RailAppButton
                    key={view.id}
                    id={`left-rail-app-${railKey(view.id)}`}
                    label={view.title}
                    iconName={view.icon}
                    active={openPath === view.filePath}
                    expanded={expanded}
                    onPress={() => {
                      closeMenu();
                      if (openPath === view.filePath) minimizedTray.minimizeViewer();
                      else openRailView(view);
                    }}
                    onContextMenu={railViewMenu(view)}
                  />
                ))}
              </col>
            </>
          ) : null}
        </Surface>
      </LeftRailPosition>
      )}

      {/* One glass for every rail menu: pressing another rail button while one is open swaps what it shows and
          moves it to that button, instead of shrinking one glass back while another grows out. */}
      <Panel
        id="left-rail-popover"
        anchor={`left-rail-btn-${shownMenu}`}
        open={openMenu !== null && (openMenu !== "browser" || hasBrowserTabs)}
        onClose={closeMenu}
        side={panelWay?.side ?? "right"}
        align={panelWay?.align ?? "start"}
        gap={panelWay?.gap ?? RAIL_PAD + 10}
        w={shownMenu === "search" ? searchW : shownMenu === "browser" ? 290 : shownMenu === "stella" ? STELLA_OPTIONS_MENU_W : 300}
        label={RAIL_MENU_LABELS[shownMenu]}
        behind={drawPlaces ? null : <RailZoneUnderMenu railH={railH} expandedW={expandedW} onHover={onZoneUnderMenuHover} onPress={closeMenuFromRail} />}
      >
        {/* Keyed per menu and shown whole: a switch draws the new menu in the frame it lands, with nothing of the old one fading out over it. */}
        <col key={shownMenu} w="full" grow={1} minH={0} shrink enter="none" exit="none">
        {shownMenu === "files" ? (
          <FilesPopoverBody onClose={closeMenu} />
        ) : shownMenu === "apps" ? (
          <AppsPopoverBody onClose={closeMenu} />
        ) : shownMenu === "browser" ? (
          <BrowserPopoverBody browserState={browserState} onClose={closeMenu} />
        ) : shownMenu === "stella" ? (
          <StellaOptionsMenuBody />
        ) : (
          <col id="left-rail-search-body" w="full" maxH={searchMaxH}>
            <WorkList section="home" embedded onPick={closeMenu} />
          </col>
        )}
        </col>
      </Panel>
    </>
  );
});
