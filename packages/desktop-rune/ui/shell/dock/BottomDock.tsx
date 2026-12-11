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
import { useCloudApps } from "@/features/cloud/use-cloud-apps";
import { openCloudAppPanel } from "@/features/cloud/open-cloud-app-panel";
import type { DisplayTabKind } from "@/features/workspace-display/types";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { LibraryRows } from "../../apps/LibraryRows";
import { BUILT_IN_APPS } from "../../apps/built-in-apps";
import { useEmailFeature } from "@/features/email/email-feature";
import { useT } from "@/shared/i18n";
import { openIndexedView } from "../../apps/open-indexed-view";
import { useIndexedViews, viewKindOf } from "../../apps/view-kind";
import { useViewIcon } from "../../views/ViewRenderer";
import { Button, EmptyState, Icons, PopoverHeader, type IconData } from "../../kit";
import { useViewport } from "../../kit/viewport";
import { addMenuAnchor, addMenuTriggerPress } from "../../kit/menu-switch-registry";
import { derive, look, mixOklch, useTokens, type Tokens, fontSize, radius } from "../../theme";
import { GroupIcon, Panel } from "../topbar/chrome";
import { chromeGlass, GlassSheen } from "../glass";
import { WorkList } from "../sidebar-sections/FilesSection";
import { useWindowKeys } from "../window-keys";
import { STELLA_MARK_ICON, STELLA_OPTIONS_MENU_W, StellaOptionsMenuBody } from "./StellaOptionsMenu";
import { categoryOfSection, minimizedTray, sectionItemId, useMinimizedTray, type DockCategory } from "./minimized-tray-store";

const APPS_GRID_ICON: IconData = {
  name: "dock/apps-grid",
  view: 24,
  body: `<g fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="7" height="7" rx="1.75"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.75"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.75"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.75"/></g>`,
};

/** Rail place slots: dock categories plus the Stella options menu (pet, live voice, read aloud). */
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

/** A dock popover's header: the kit header, with "Browse all" (or the place's own word) as its one action. */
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
  // The recent files a person opens; code, logs and the rest are a press away in Files and in search.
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
    // A file is listed once: by its path on this computer and by its Drive path, whichever it is known by.
    const seenPaths = new Set<string>();
    const pathsOf = (payload: DisplayTabPayload | undefined, filePath?: string): string[] =>
      [payload?.cloudDrivePath, filePath, payload && "filePath" in payload ? String(payload.filePath) : undefined].filter((p): p is string => !!p);

    for (const tab of displayItems) {
      if (tab.kind === "trash" || tab.kind === "app") continue;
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
  const cloudApps = useCloudApps();
  const viewer = useFileViewer();
  const { tabs: displayItems } = useDisplayTabList();
  const tray = useMinimizedTray();
  const tr = useT();
  const emailOn = useEmailFeature();
  const activeSection = useActiveSidebarSection();
  const builtIns = BUILT_IN_APPS.filter((app) => app.section !== "email" || emailOn);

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

  // Only show live window state ("Open" / "Minimized"); omit redundant "View" / "App" tags.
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

  const hasAny = appsList.length > 0 || viewsList.length > 0 || cloudApps.apps.length > 0;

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
        {builtIns.map((app) => (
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
        {hasAny ? <box w="full" h={1} my={4} fill={l.sep} /> : null}
        {viewRows(appsList)}
        {cloudApps.apps.map((app) => (
          <PopoverItem
            key={app.appId}
            id={`dock-cloud-app-${app.appId}`}
            icon={Icons.stella.AppWindowMac}
            title={app.title}
            onPress={() => {
              onClose();
              openCloudAppPanel(app);
            }}
          />
        ))}
        {(appsList.length > 0 || cloudApps.apps.length > 0) && viewsList.length > 0 ? (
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
/** Invisible proximity hitbox around the pill: entering it expands the rail. */
const RAIL_PROXIMITY = 22;
const RAIL_PAD = 6;
const RAIL_ITEM = 32;
const RAIL_GAP = 4;
const RAIL_W = RAIL_ITEM + RAIL_PAD * 2;
const RAIL_EXPANDED_W = 124;
const RAIL_RADIUS = RAIL_W / 2;
const RAIL_LABEL_TEXT = look(fontSize.base, 500, { lh: 1.3, em: -0.008 });

/** Left rail slots: the dock categories plus the Stella options menu (the Inbox lives beside the composer). */
type RailSlot = DockSlot;
type RailMenu = DockMenu;

const RAIL_ITEMS = DOCK_ITEMS;
const RAIL_H = RAIL_ITEMS.length * RAIL_ITEM + (RAIL_ITEMS.length - 1) * RAIL_GAP + RAIL_PAD * 2;
const RAIL_MENU_LABELS: Record<RailMenu, string> = { files: "Files", apps: "Apps", browser: "Browser", stella: "Stella", search: "Search" };

/**
 * The rail's proximity zone, laid under its open menu. The menu's modal makes the rail inert, so the rail hears
 * no hover while a menu is open; this stand-in tells it where the pointer is, and a press on it (the open
 * menu's own button again, or the rail around the buttons) closes the menu from the rail.
 */
const RailZoneUnderMenu = memo(function RailZoneUnderMenu({ onHover, onPress }: { onHover: (inside: boolean) => void; onPress: () => void }) {
  const top = useViewport((_, h) => Math.max(8, Math.round((h - RAIL_H) / 2)));
  const zone = {
    x: RAIL_LEFT - RAIL_PROXIMITY,
    y: top - RAIL_PROXIMITY,
    w: RAIL_EXPANDED_W + RAIL_PROXIMITY * 2,
    h: RAIL_H + RAIL_PROXIMITY * 2,
  };
  const [origin, setOrigin] = useState<{ x: number; y: number } | null>(null);
  const hover = useRef(onHover);
  hover.current = onHover;
  // An element going away says nothing about the pointer: the zone is no longer under it.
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

/** Isolates vertical viewport resize updates to the rail's outer position wrapper so resizing the window never re-renders the rail buttons, icons, or closed popovers. */
const LeftRailPosition = memo(function LeftRailPosition({
  hoverHeld,
  onHover,
  children,
}: {
  hoverHeld: boolean;
  onHover: (inside: boolean) => void;
  children: ReactNode;
}) {
  const top = useViewport((_, h) => Math.max(8, Math.round((h - RAIL_H) / 2)));
  return (
    <box
      id="left-rail-proximity"
      absolute={{ left: RAIL_LEFT - RAIL_PROXIMITY, top: top - RAIL_PROXIMITY }}
      pad={RAIL_PROXIMITY}
      // Held slim, the zone keeps its wide reach, so the pointer leaving it is a real leave wherever it was.
      w={hoverHeld ? RAIL_EXPANDED_W + RAIL_PROXIMITY * 2 : undefined}
      raise={3}
      noWindowDrag
      onHover={onHover}
    >
      {children}
    </box>
  );
});

/**
 * One floating vertical Liquid Glass rail on the window's left edge, vertically centred: `Files`, `Apps`, Stella
 * options and `Search`. The pointer entering a slim proximity zone around it widens the pill
 * in place (same height and position) to show each label; each item opens its popover to the rail's right.
 */
export const LeftGlassRail = memo(function LeftGlassRail() {
  const t = useTokens();
  const l = dockLook(t);
  const m = chromeGlass(t).controls;
  const viewer = useFileViewer();
  const panelOpen = useDisplayPanelOpen();
  const activeSection = useActiveSidebarSection();
  const tray = useMinimizedTray();
  const [openMenu, setOpenMenu] = useState<RailMenu | null>(null);
  /** The menu last open: the shared panel keeps its anchor while it closes. */
  const lastMenu = useRef<RailMenu>("files");
  if (openMenu) lastMenu.current = openMenu;
  const [near, setNear] = useState(false);
  /** Whether the pointer is over the zone while a menu is open (from `RailZoneUnderMenu`: the rail itself is inert then). */
  const nearUnderMenu = useRef(false);
  /** A press on the rail closed its menu: hover doesn't widen the rail again until the pointer leaves the zone. */
  const [hoverHeld, setHoverHeld] = useState(false);
  const [browserState, setBrowserState] = useState<BrowserViewState | null>(null);
  const latestBrowserStateRef = useRef<BrowserViewState | null>(null);
  const openMenuRef = useRef<RailMenu | null>(openMenu);
  openMenuRef.current = openMenu;
  const searchW = useViewport((w) => Math.min(360, w - 24), openMenu === "search");
  const searchMaxH = useViewport((_, h) => Math.min(440, h - 140), openMenu === "search");
  const expanded = openMenu !== null || (near && !hoverHeld);

  /** Whether the zone has said the pointer is on it since the rail closed its menu (see `closeMenuFromRail`). */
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
      // Only trigger React state updates when the browser popover is open or tab presence flips.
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
    // Under the menu the rail heard no hover: it is wherever the stand-in last saw the pointer, so it
    // neither collapses under a pointer that is still on it nor waits for the engine to say so a frame later.
    setNear(nearUnderMenu.current);
  }, []);

  const closeMenuFromRail = useCallback(() => {
    closeMenu();
    setHoverHeld(true);
    heldSeen.current = false;
  }, [closeMenu]);

  // The zone was inert under the menu, so it only says the pointer is on it once the menu is gone. If it never
  // does, the pointer had already left: no leave will come to end the hold, so end it here.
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

  // Every rail button drops the one shared panel, so each is a menu anchor the open panel can switch to.
  useEffect(() => {
    const offs = RAIL_ITEMS.map((item) => addMenuAnchor(`left-rail-btn-${item.id}`));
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

  // Rail buttons as menu triggers: pressing one while another menu is open switches in one press.
  const railPress = useRef(handlePress);
  railPress.current = handlePress;
  useEffect(() => {
    const offs = RAIL_ITEMS.map((item) => addMenuTriggerPress(`left-rail-btn-${item.id}`, { current: () => railPress.current(item.id) }));
    // Their menus open as the mouse goes down, as native menus do, not a click's hold later.
    for (const item of RAIL_ITEMS) globalThis.stella?.setPressOnDown?.(`left-rail-btn-${item.id}`, true);
    return () => {
      offs.forEach((off) => off());
      for (const item of RAIL_ITEMS) globalThis.stella?.setPressOnDown?.(`left-rail-btn-${item.id}`, false);
    };
  }, []);

  const shownMenu = openMenu ?? lastMenu.current;
  const lookLayout = useLook()?.layout;
  const drawPlaces = lookLayout?.places;
  const panelWay = lookLayout?.placePanels;

  const onZoneUnderMenuHover = useCallback((inside: boolean) => {
    nearUnderMenu.current = inside;
  }, []);

  // A look that draws the places itself gets each one with its button's props; the panels stay the app's.
  const ownPlaces = drawPlaces
    ? drawPlaces(
        RAIL_ITEMS.map((item) => ({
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
      {drawPlaces ? ownPlaces : (
      <LeftRailPosition hoverHeld={hoverHeld} onHover={onZoneHover}>
        <Surface slot="rail" as="col"
          id="left-glass-rail"
          role="toolbar"
          label="Places"
          w={expanded ? RAIL_EXPANDED_W : RAIL_W}
          h={RAIL_H}
          minH={RAIL_H}
          maxH={RAIL_H}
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
        behind={drawPlaces ? null : <RailZoneUnderMenu onHover={onZoneUnderMenuHover} onPress={closeMenuFromRail} />}
      >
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
      </Panel>
    </>
  );
});
