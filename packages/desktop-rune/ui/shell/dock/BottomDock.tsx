import { useLook } from "../../looks/seams";
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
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
import { displayTabKindForPayload } from "@/features/workspace-display/payload-kind";
import { recentlyOpenedKeyOf, useRecentlyOpened, useThisDeviceId, type RecentlyOpenedItem } from "@/features/workspace-display/recently-opened";
import type { DisplayTabKind } from "@/features/workspace-display/types";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { LibraryRows } from "../../apps/LibraryRows";
import { BUILT_IN_APPS } from "../../apps/built-in-apps";
import { useCatalogLaunch } from "../catalog/catalog-launch";
import { translateNow, useT, useTPlural } from "@/shared/i18n";
import { contextMenu } from "@/platform/context-menu";
import type { IndexedView } from "@stella/contracts/backend/view-index";
import { openIndexedView, prefetchIndexedView } from "../../apps/open-indexed-view";
import { preloadEmailSection } from "../topbar/nav-surface-preloads";
import { deleteIndexedView, setViewKind, useIndexedViews, useRemovedViewIds, viewKindOf } from "../../apps/view-kind";
import { pinIcon, useDockPins } from "../../apps/use-dock-pins";
import { useViewIcon } from "../../views/ViewRenderer";
import { Button, EmptyState, Icons, PopoverHeader, TextField, showToast, type IconData } from "../../kit";
import { useViewport } from "../../kit/viewport";
import { addMenuAnchor, addMenuTriggerPress } from "../../kit/menu-switch-registry";
import { derive, look, mixOklch, useTokens, type Tokens, fontSize, radius } from "../../theme";
import { GroupIcon, Panel } from "../topbar/chrome";
import { WorkList } from "../sidebar-sections/FilesSection";
import { useWindowKeys } from "../window-keys";
import { SHELL_TOPBAR_HEIGHT } from "../metrics";
import { COMPOSER_DOCK_GAP, COMPOSER_DOCK_ROW_H } from "./composer-dock-metrics";
import { STELLA_MARK_ICON, STELLA_OPTIONS_MENU_W, StellaOptionsMenuBody } from "./StellaOptionsMenu";
import { composerShellMaxW } from "../../chat/Composer";
import { toggleFromEmptySpace } from "./empty-space";
import { categoryOfSection, minimizedTray, sectionItemId, useMinimizedTray, type DockCategory } from "./minimized-tray-store";
import { ChatWidthContext, usePageValue } from "../workspace-stage/page-state";

const APPS_GRID_ICON: IconData = {
  name: "dock/apps-grid",
  view: 24,
  body: `<g fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="7" height="7" rx="1.75"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.75"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.75"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.75"/></g>`,
};

type DockSlot = DockCategory | "stella";
type DockMenu = Exclude<DockSlot, "email"> | "more";

/** The places looks that draw their own (`layout.places`) get, Apps button included. */
const DOCK_ITEMS: readonly { id: DockSlot; labelKey: string; icon: IconData }[] = [
  { id: "files", labelKey: "shell.dock.files", icon: Icons.stella.Folder },
  { id: "apps", labelKey: "app.apps.tabApps", icon: APPS_GRID_ICON },
  { id: "stella", labelKey: "shell.dock.stella", icon: STELLA_MARK_ICON },
  { id: "search", labelKey: "shell.dock.search", icon: Icons.stella.Search },
];

const SEARCH_SHORTCUTS = ["mod+k", "mod+t"];
/** How many of the Recently opened the Files popover shows. */
const RECENT_ROWS = 5;
const POP_ITEM_TEXT = look(fontSize.sm, 450, { lh: 1.3 });
const POP_META_TEXT = look(fontSize.xs, 400);

function dockLook(t: Tokens) {
  return derive(t, "bottom-dock", (t) => ({
    iconStrong: t.c.textStrong,
    rest: t.c.textWeak,
    hover: mixOklch(t.c.foreground, t.dark ? 7 : 5.5, "transparent"),
    open: mixOklch(t.c.foreground, t.dark ? 11 : 9, "transparent"),
    pillActive: mixOklch(t.c.foreground, t.dark ? 11.5 : 9, "transparent"),
    pillActiveHover: mixOklch(t.c.foreground, t.dark ? 14 : 11, "transparent"),
    sep: t.c.borderWeak,
  }));
}

type DockStatus = "open" | "minimized";

const DOCK_STATUS_KEY: Record<DockStatus, string> = {
  open: "shell.dock.status.open",
  minimized: "shell.dock.status.minimized",
};

function formatAge(ts: number, t: ReturnType<typeof useT>, tPlural: ReturnType<typeof useTPlural>): string {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.round(diff / 60_000);
  if (mins < 1) return t("shell.dock.age.justNow");
  if (mins < 60) return tPlural("shell.dock.age.minutes", mins);
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return tPlural("shell.dock.age.hours", hrs);
  const days = Math.round(hrs / 24);
  return tPlural("shell.dock.age.days", days);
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
  onHover,
  onPress,
  onContextMenu,
}: {
  id: string;
  onContextMenu?: DockApp["onContextMenu"];
  icon?: IconData;
  tabKind?: DisplayTabKind;
  title: string;
  meta?: string;
  active?: boolean;
  onHover?: (inside: boolean) => void;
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
      onHover={onHover}
      onContextMenu={onContextMenu}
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

/** Whether a View's file is the one open in the viewer or a minimized one. */
function useViewStatusOf(): (filePath: string) => DockStatus | undefined {
  const viewer = useFileViewer();
  const tray = useMinimizedTray();
  const { tabs: displayItems } = useDisplayTabList();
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
  return useCallback(
    (filePath: string): DockStatus | undefined => (openPath === filePath ? "open" : minimizedPaths.has(filePath) ? "minimized" : undefined),
    [minimizedPaths, openPath],
  );
}

const NO_VIEWS: readonly IndexedView[] = [];

type FilesRow = { id: string; title: string; kind: DisplayTabKind; payload?: DisplayTabPayload; tabId?: string; meta: string; open: boolean; ts: number };

const SECTION_HEADING_TEXT = look(fontSize.xs, 500, { em: 0.04 });

function FilesSectionHeading({ label, first }: { label: string; first?: boolean }) {
  const t = useTokens();
  return (
    <text role="heading" {...SECTION_HEADING_TEXT} textCase="upper" px={8} pt={first ? 4 : 12} pb={4} color={t.c.textWeak}>
      {label}
    </text>
  );
}

/** One of the Recently opened: a View or App by its index entry (so it opens on any device), or the file as opened. */
function RecentRow({ item, view, status, onClose }: { item: RecentlyOpenedItem; view?: IndexedView; status?: DockStatus; onClose: () => void }) {
  const tr = useT();
  const tPlural = useTPlural();
  const icon = useViewIcon(view?.icon ?? null) ?? Icons.stella.AppWindowMac;
  const isView = view !== undefined || (item.payload.kind === "canvas-html" && isViewPath(item.payload.filePath));
  return (
    <PopoverItem
      id={`dock-recent-${item.key}`}
      icon={isView ? icon : undefined}
      tabKind={isView ? undefined : displayTabKindForPayload(item.payload)}
      title={view?.title ?? item.title}
      meta={status ? tr(DOCK_STATUS_KEY[status]) : formatAge(item.at, tr, tPlural)}
      active={status === "open"}
      onHover={view ? (inside) => { if (inside) prefetchIndexedView(view); } : undefined}
      onPress={() => {
        onClose();
        if (view) openDockView(view);
        else openDisplayPayloadTab(item.payload);
      }}
    />
  );
}

/** Opens anywhere: a View or App in the index, a Drive file, a web page, text Stella made. */
const opensAnywhere = (payload: DisplayTabPayload): boolean =>
  Boolean(payload.cloudDrivePath) || payload.kind === "url" || (payload.kind === "media" && payload.asset.kind === "text");

/**
 * Files: a search over everything (files, Views and Apps, tasks) at the top; idle, what was opened most recently on any
 * of the account's devices, then the newest files, then your Views; Browse all and the Apps and Views library below.
 */
function FilesPopoverBody({ listMaxH, onClose }: { listMaxH: number; onClose: () => void }) {
  const t = useTokens();
  const views = useIndexedViews().value ?? NO_VIEWS;
  const removedViews = useRemovedViewIds();
  const statusOf = useViewStatusOf();
  const l = dockLook(t);
  const entries = splitWorkFiles(useWorkFileEntries()).everyday;
  const viewer = useFileViewer();
  const { tabs: displayItems } = useDisplayTabList();
  const tray = useMinimizedTray();
  const recents = useRecentlyOpened();
  const thisDevice = useThisDeviceId();
  const tr = useT();
  const tPlural = useTPlural();

  const minimizedIds = useMemo(
    () => new Set(tray.items.filter((item) => item.id !== tray.activeId).map((item) => item.id)),
    [tray.activeId, tray.items],
  );

  const viewsById = useMemo(() => new Map(views.map((view) => [view.id, view])), [views]);
  const savedViews = useMemo(() => views.filter((v) => viewKindOf(v) !== "app"), [views]);

  // Open and minimized items by their Recently opened key, for the rows' status.
  const tabStatus = useMemo(() => {
    const out = new Map<string, DockStatus>();
    for (const tab of displayItems) {
      if (!tab.payload) continue;
      const key = recentlyOpenedKeyOf(tab.payload);
      if (!key) continue;
      if (viewer.fileId === tab.id) out.set(key, "open");
      else if (minimizedIds.has(tab.id) && !out.has(key)) out.set(key, "minimized");
    }
    return out;
  }, [displayItems, minimizedIds, viewer.fileId]);

  const recentRows = useMemo(() => {
    const out: { item: RecentlyOpenedItem; view?: IndexedView }[] = [];
    const seen = new Set<string>();
    for (const item of recents) {
      if (out.length >= RECENT_ROWS) break;
      // One row per item, the newest open, even for records kept under another key.
      const key = recentlyOpenedKeyOf(item.payload) ?? item.key;
      if (seen.has(key)) continue;
      seen.add(key);
      if (item.view && removedViews.has(item.view)) continue;
      const view = item.view ? viewsById.get(item.view) : undefined;
      const here = !item.device || item.device === thisDevice;
      if (!view && !here && !opensAnywhere(item.payload)) continue;
      out.push({ item, view });
    }
    return out;
  }, [recents, thisDevice, viewsById, removedViews]);

  const fileRows = useMemo(() => {
    const out: FilesRow[] = [];
    const seenPaths = new Set<string>();
    const shownKeys = new Set(recentRows.map((row) => recentlyOpenedKeyOf(row.item.payload) ?? row.item.key));
    const pathsOf = (payload: DisplayTabPayload | undefined, filePath?: string): string[] =>
      [payload?.cloudDrivePath, filePath, payload && "filePath" in payload ? String(payload.filePath) : undefined].filter((p): p is string => !!p);
    const inRecents = (payload: DisplayTabPayload | undefined) => {
      const key = payload ? recentlyOpenedKeyOf(payload) : null;
      return key !== null && shownKeys.has(key);
    };

    for (const tab of displayItems) {
      if (tab.kind === "trash") continue;
      if (tab.payload?.kind === "canvas-html" && isViewPath(tab.payload.filePath)) continue;
      const isOpen = viewer.fileId === tab.id;
      const isMin = minimizedIds.has(tab.id);
      if (!isOpen && !isMin) continue;
      for (const p of pathsOf(tab.payload)) seenPaths.add(p);
      if (inRecents(tab.payload)) continue;
      out.push({
        id: tab.id,
        title: tab.title,
        kind: tab.kind,
        tabId: tab.id,
        meta: tr(isOpen ? DOCK_STATUS_KEY.open : DOCK_STATUS_KEY.minimized),
        open: isOpen,
        ts: Date.now() + (isOpen ? 2 : 1),
      });
    }

    for (const entry of entries) {
      if (entry.filePath && isViewPath(entry.filePath)) continue;
      const paths = pathsOf(entry.payload, entry.filePath);
      if (paths.some((p) => seenPaths.has(p)) || seenPaths.has(entry.id)) continue;
      for (const p of paths) seenPaths.add(p);
      seenPaths.add(entry.id);
      if (inRecents(entry.payload)) continue;
      out.push({
        id: entry.id,
        title: entry.title,
        kind: entry.kind,
        payload: entry.payload,
        meta: formatAge(entry.createdAt, tr, tPlural),
        open: false,
        ts: entry.createdAt,
      });
    }

    return out.sort((a, b) => b.ts - a.ts).slice(0, 12);
  }, [displayItems, entries, minimizedIds, recentRows, tPlural, tr, viewer.fileId]);

  const empty = recentRows.length === 0 && fileRows.length === 0 && savedViews.length === 0;

  const idle = empty ? (
    <EmptyState id="dock-files-empty" motif="files" size="compact" title={tr("shell.dock.filesEmptyTitle")} body={tr("shell.dock.filesEmptyBody")} />
  ) : (
    <col id="dock-files-list" w="full" maxH={listMaxH} scrollY gap={1} px={6} pt={6} pb={6}>
      {recentRows.length > 0 ? (
        <>
          <FilesSectionHeading label={tr("shell.dock.recentlyOpened")} first />
          {recentRows.map(({ item, view }) => (
            <RecentRow key={item.key} item={item} view={view} status={tabStatus.get(recentlyOpenedKeyOf(item.payload) ?? item.key)} onClose={onClose} />
          ))}
        </>
      ) : null}
      {fileRows.length > 0 ? (
        <>
          <FilesSectionHeading label={tr("shell.dock.files")} first={recentRows.length === 0} />
          {fileRows.map((row) => (
            <PopoverItem
              key={row.id}
              id={`dock-file-${row.id.replace(/[^\w-]/gu, "_").slice(-40)}`}
              tabKind={row.kind}
              title={row.title}
              meta={row.meta}
              active={row.open}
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
        </>
      ) : null}
      {savedViews.length > 0 ? (
        <>
          <FilesSectionHeading label={tr("shell.dock.views")} first={recentRows.length === 0 && fileRows.length === 0} />
          <LibraryRows height={32} gap={1}>
            {savedViews.map((view) => (
              <IndexedViewPopoverRow
                key={view.id}
                view={view}
                status={statusOf(view.filePath)}
                onPick={() => {
                  onClose();
                  openDockView(view);
                }}
              />
            ))}
          </LibraryRows>
        </>
      ) : null}
    </col>
  );

  return (
    <col id="dock-files-body" w="full" grow={1} minH={0} shrink>
      <col w="full" grow={1} minH={0} shrink>
        <WorkList section="home" embedded idleContent={idle} onPick={onClose} />
      </col>
      <row id="dock-files-footer" w="full" shrink={false} h={44} px={8} align="center" justify="between" border={l.sep} borderSides={[1, 0, 0, 0]}>
        <Button
          id="dock-files-browse-all"
          variant="ghost"
          size="sm"
          onPress={() => {
            onClose();
            minimizedTray.openSection("files");
          }}
        >
          {tr("shell.dock.browseAll")}
        </Button>
        <Button
          id="dock-files-apps-and-views"
          variant="ghost"
          size="sm"
          onPress={() => {
            onClose();
            minimizedTray.openSection("apps");
          }}
        >
          {tr("app.apps.allAppsAndViews")}
        </Button>
      </row>
    </col>
  );
}
function IndexedViewPopoverRow({
  view,
  status,
  onPick,
}: {
  view: NonNullable<ReturnType<typeof useIndexedViews>["value"]>[number];
  status?: DockStatus;
  onPick: () => void;
}) {
  const tr = useT();
  const icon = useViewIcon(view.icon) ?? Icons.stella.AppWindowMac;
  return (
    <PopoverItem
      id={`dock-app-${view.id.replace(/[^\w-]/gu, "_").slice(-40)}`}
      icon={icon}
      title={view.title}
      meta={status ? tr(DOCK_STATUS_KEY[status]) : undefined}
      active={status === "open"}
      onHover={(inside) => { if (inside) prefetchIndexedView(view); }}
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

  const statusOf = (filePath: string): DockStatus | undefined =>
    openPath === filePath ? "open" : minimizedPaths.has(filePath) ? "minimized" : undefined;
  const statusLabel = (filePath: string): string | undefined => {
    const status = statusOf(filePath);
    return status ? tr(DOCK_STATUS_KEY[status]) : undefined;
  };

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
        title={tr("shell.dock.appsAndViews")}
        actionLabel={tr("shell.dock.browseAll")}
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
            meta={activeSection === app.section ? tr(DOCK_STATUS_KEY.open) : undefined}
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
            meta={statusLabel(catalog.filePath)}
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
  const tr = useT();

  return (
    <col w="full" pad={8} gap={1}>
      <DockPopoverHeader
        title={tr("shell.dock.browser")}
        actionLabel={tr(isBrowserOpen ? "shell.dock.status.active" : DOCK_STATUS_KEY.open)}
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
              title={tab.title || tab.url || tr("shell.dock.tab")}
              meta={isTabActive ? tr("shell.dock.status.active") : undefined}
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

const popoverLabelKey: Record<DockMenu, string> = {
  files: "shell.dock.files",
  apps: "app.apps.tabApps",
  browser: "shell.dock.browser",
  stella: "shell.dock.stella",
  search: "shell.dock.search",
  more: "shell.dock.allApps",
};

/** Room above a bottom anchor for a popover that opens upward, clear of the top bar. */
const popoverRoom = (h: number) => Math.max(160, h - SHELL_TOPBAR_HEIGHT - 76);
const listMaxFor = (room: number, cap: number) => Math.max(120, Math.min(cap, room - 64));

/** The menus a row of places opens, the browser state behind Browser, and ⌘K for Search. */
function useDockMenus(prefix: string, triggers: readonly DockMenu[], searchMenu: DockMenu) {
  const viewer = useFileViewer();
  const panelOpen = useDisplayPanelOpen();
  const activeSection = useActiveSidebarSection();
  const tray = useMinimizedTray();
  const [openMenu, setOpenMenu] = useState<DockMenu | null>(null);
  const lastMenu = useRef<DockMenu>("files");
  if (openMenu) lastMenu.current = openMenu;
  const [browserState, setBrowserState] = useState<BrowserViewState | null>(null);
  const latestBrowserStateRef = useRef<BrowserViewState | null>(null);
  const openMenuRef = useRef<DockMenu | null>(openMenu);
  openMenuRef.current = openMenu;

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
  }, []);

  // Files and Search open with the search field focused (Files' search is the one ⌘K lands in on the row).
  const toggleMenu = useCallback((id: DockMenu) => {
    setOpenMenu((current) => {
      const next = current === id ? null : id;
      if (next === "search" || next === "files") displaySearchStore.open();
      else displaySearchStore.close();
      return next;
    });
  }, []);

  useWindowKeys(SEARCH_SHORTCUTS, () => {
    toggleMenu(searchMenu);
  });

  const openPermanentCategory = useMemo<DockCategory | null>(() => {
    if (!panelOpen || viewer.fileId) return null;
    return categoryOfSection(activeSection);
  }, [activeSection, panelOpen, viewer.fileId]);

  const hasBrowserTabs = (browserState?.tabs?.length ?? 0) > 0;

  const handlePress = useCallback(
    (id: DockSlot | DockMenu) => {
      // Files is a place of its own (its grid of previews needs the room), like Email and Music; ⌘K still opens the search over it.
      if (id === "email" || id === "files") {
        closeMenu();
        if (tray.activeId === sectionItemId(id)) minimizedTray.minimizeSection(id);
        else minimizedTray.openSection(id);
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

  const pressRef = useRef(handlePress);
  pressRef.current = handlePress;
  useEffect(() => {
    const anchors = triggers.map((id) => addMenuAnchor(`${prefix}${id}`));
    const presses = triggers.map((id) => addMenuTriggerPress(`${prefix}${id}`, { current: () => pressRef.current(id) }));
    for (const id of triggers) globalThis.stella?.setPressOnDown?.(`${prefix}${id}`, true);
    return () => {
      anchors.forEach((off) => off());
      presses.forEach((off) => off());
      for (const id of triggers) globalThis.stella?.setPressOnDown?.(`${prefix}${id}`, false);
    };
  }, [prefix, triggers]);

  return { openMenu, shownMenu: openMenu ?? lastMenu.current, closeMenu, handlePress, openPermanentCategory, browserState, hasBrowserTabs };
}

const MenusLive = memo(function MenusLive() {
  useWorkFileEntries();
  useIndexedViews();
  return null;
});

const LOOK_PLACE_MENUS: readonly DockMenu[] = ["files", "apps", "stella", "search"];

/** Looks that draw their own places (a hotbar, a header, a phone) get them here, with the same menus. */
export const LookPlaces = memo(function LookPlaces() {
  const tr = useT();
  const lookLayout = useLook()?.layout;
  const drawPlaces = lookLayout?.places;
  const panelWay = lookLayout?.placePanels;
  const menus = useDockMenus("left-rail-btn-", LOOK_PLACE_MENUS, "search");
  const { openMenu, shownMenu, closeMenu, handlePress, openPermanentCategory, browserState, hasBrowserTabs } = menus;
  const searchW = useViewport((w) => Math.min(360, w - 24), openMenu === "search" || openMenu === "files");
  const searchMaxH = useViewport((_, h) => Math.min(440, h - 140), openMenu === "search" || openMenu === "files");
  if (!drawPlaces) return null;
  return (
    <>
      <MenusLive />
      {drawPlaces(
        DOCK_ITEMS.map((item) => {
          const label = tr(item.labelKey);
          return {
            id: item.id,
            label,
            icon: item.icon,
            open: openMenu === item.id,
            active: openPermanentCategory === item.id,
            button: {
              id: `left-rail-btn-${item.id}`,
              role: "button",
              selected: openPermanentCategory === item.id,
              label,
              focusable: true,
              noWindowDrag: true,
              cursor: "pointer",
              ...(item.id === "email" ? { onHover: (inside: boolean) => { if (inside) preloadEmailSection(); } } : {}),
              onPress: () => handlePress(item.id),
            },
          };
        }),
      )}
      <Panel
        id="left-rail-popover"
        anchor={`left-rail-btn-${shownMenu}`}
        open={openMenu !== null && (openMenu !== "browser" || hasBrowserTabs)}
        onClose={closeMenu}
        side={panelWay?.side ?? "right"}
        align={panelWay?.align ?? "start"}
        gap={panelWay?.gap ?? 16}
        w={shownMenu === "search" || shownMenu === "files" ? searchW : shownMenu === "browser" ? 290 : shownMenu === "stella" ? STELLA_OPTIONS_MENU_W : 300}
        label={tr(popoverLabelKey[shownMenu])}
      >
        <col key={shownMenu} w="full" grow={1} minH={0} shrink enter="none" exit="none">
          {shownMenu === "files" ? (
            <col w="full" maxH={searchMaxH}>
              <FilesPopoverBody listMaxH={listMaxFor(searchMaxH - 88, 380)} onClose={closeMenu} />
            </col>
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

/* ── The row under the composer ─────────────────────────────────────────── */

/** Files holds search, Recently opened, files and Views; Stella holds Record screen (Show Stella) and Stella's own switches. */
type CoreId = "files" | "stella";
const DOCK_CORE: readonly { id: CoreId; labelKey: string; icon: IconData }[] = [
  { id: "files", labelKey: "shell.dock.files", icon: Icons.stella.Folder },
  { id: "stella", labelKey: "shell.dock.stella", icon: STELLA_MARK_ICON },
];
const COMPOSER_DOCK_MENUS: readonly DockMenu[] = ["files", "stella", "more"];

/** Room between the composer's glass and the row (the composer's own 4 below its glass comes first). */
const DOCK_PT = COMPOSER_DOCK_GAP;
const DOCK_ITEM_H = COMPOSER_DOCK_ROW_H;
/** The row's edges sit this far inside the composer's glass, so its ends line up under + and Send. */
const DOCK_INSET = 8;
const DOCK_ICON = 14;
const DOCK_BARE_ICON = 15;
const LABEL_PAD_X = 10;
const LABEL_ICON_GAP = 6;
const LABEL_GAP = 4;
const LABEL_ITEM_EXTRA = LABEL_PAD_X * 2 + DOCK_ICON + LABEL_ICON_GAP;
const BARE_MIN_GAP = 20;
const BARE_MAX_GAP = 26;
const DOCK_LABEL_TEXT = look(fontSize.base, 450, { lh: 1.2, em: -0.004 });

/** Built-in Apps on the row (Meetings stays in All Apps). */
const DOCK_BUILT_IN_APPS = BUILT_IN_APPS.filter((app) => app.section === "email" || app.section === "music");

const dockKey = (raw: string) => raw.replace(/[^\w-]/gu, "_").slice(-60);

const openDockView = (view: IndexedView) => {
  openIndexedView(view).catch(() => showToast(translateNow("app.apps.viewOpenFailed")));
};

/** The whole Apps and Views library (your Views, Meetings, what's hidden): on a right-click anywhere on the row, and under each App's own moves. */
const allAppsAndViews = () => [{ label: translateNow("app.apps.allAppsAndViews"), run: () => minimizedTray.openSection("apps") }];
const dockMenu = contextMenu(() => [allAppsAndViews()]);

/** Right-click on one of your Apps: the moves Apps offers for it. */
const dockViewMenu = (view: IndexedView) =>
  contextMenu(() => [
    [
      { label: translateNow("app.apps.removeView"), run: () => void setViewKind(view, "view") },
      { label: translateNow("app.apps.deleteView"), run: () => deleteIndexedView(view) },
    ],
    allAppsAndViews(),
  ]);

type DockApp = {
  key: string;
  id: string;
  label: string;
  icon?: IconData;
  view?: IndexedView;
  active: boolean;
  onPress: () => void;
  onContextMenu: (at: { x: number; y: number }) => void;
};

const DockItem = memo(function DockItem({
  id,
  label,
  title,
  icon,
  iconName,
  showLabel,
  active,
  open,
  onPress,
  onHover,
  onContextMenu,
}: {
  id: string;
  label: string;
  title?: string;
  icon?: IconData;
  iconName?: string | null;
  showLabel: boolean;
  active: boolean;
  open?: boolean;
  onPress: () => void;
  onHover?: (inside: boolean) => void;
  onContextMenu?: (at: { x: number; y: number }) => void;
}) {
  const t = useTokens();
  const l = dockLook(t);
  const named = useViewIcon(iconName);
  const glyph = icon ?? named ?? Icons.stella.AppWindowMac;
  const lit = active || open;
  const radiusPx = showLabel ? DOCK_ITEM_H / 2 : 10;
  return (
    <row
      id={id}
      role="button"
      selected={active}
      label={label}
      title={showLabel ? undefined : (title ?? label)}
      titleSide="top"
      focusable
      noWindowDrag
      w={showLabel ? undefined : DOCK_ITEM_H}
      h={DOCK_ITEM_H}
      minH={DOCK_ITEM_H}
      px={showLabel ? LABEL_PAD_X : 0}
      gap={LABEL_ICON_GAP}
      align="center"
      justify="center"
      shrink={false}
      radius={radiusPx}
      fill={active ? l.pillActive : open ? l.open : undefined}
      hover={active ? l.pillActiveHover : open ? l.open : l.hover}
      hoverGroup
      focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: radiusPx }}
      motion={{ dur: 0.14 }}
      onPress={onPress}
      onHover={onHover}
      onContextMenu={onContextMenu}
    >
      <box w={showLabel ? DOCK_ICON : DOCK_BARE_ICON} h={showLabel ? DOCK_ICON : DOCK_BARE_ICON} center shrink={false}>
        <GroupIcon icon={glyph} size={showLabel ? DOCK_ICON : DOCK_BARE_ICON} strokeWidth={1.7} color={lit ? l.iconStrong : l.rest} hoverColor={l.iconStrong} />
      </box>
      {showLabel ? (
        <text {...DOCK_LABEL_TEXT} color={lit ? l.iconStrong : l.rest} hoverColor={l.iconStrong} shrink={false} nowrap>
          {label}
        </text>
      ) : null}
    </row>
  );
});

type DockLayout = { mode: "labels" | "icons" | "overflow"; gap: number; shownApps: number };

/**
 * Icon + name while every item fits the composer's width; bare icons once names don't fit; bare icons
 * and ⋯ (opening the rest) once even bare icons don't fit with airy room between them.
 */
function dockLayout(innerW: number, labelWs: (number | undefined)[], appCount: number): DockLayout {
  const n = DOCK_CORE.length + appCount;
  const measured = labelWs.every((w) => w !== undefined);
  const labelsW = labelWs.reduce<number>((sum, w) => sum + LABEL_ITEM_EXTRA + (w ?? 0), 0) + (n - 1) * LABEL_GAP;
  if (measured && labelsW <= innerW) return { mode: "labels", gap: LABEL_GAP, shownApps: appCount };
  if (n * DOCK_ITEM_H + (n - 1) * BARE_MIN_GAP <= innerW) {
    return { mode: "icons", gap: Math.min(BARE_MAX_GAP, Math.floor((innerW - n * DOCK_ITEM_H) / Math.max(1, n - 1))), shownApps: appCount };
  }
  const slots = Math.max(DOCK_CORE.length + 1, Math.floor((innerW + BARE_MIN_GAP) / (DOCK_ITEM_H + BARE_MIN_GAP)));
  const shownApps = Math.max(0, Math.min(appCount, slots - DOCK_CORE.length - 1));
  const shown = DOCK_CORE.length + shownApps + 1;
  return { mode: "overflow", gap: Math.max(2, Math.floor((innerW - shown * DOCK_ITEM_H) / Math.max(1, shown - 1))), shownApps };
}

function AllAppsPopoverBody({
  apps,
  views,
  statusOf,
  listMaxH,
  onClose,
}: {
  apps: DockApp[];
  views: IndexedView[];
  statusOf: (filePath: string) => DockStatus | undefined;
  listMaxH: number;
  onClose: () => void;
}) {
  const t = useTokens();
  const l = dockLook(t);
  const tr = useT();
  const [query, setQuery] = useState("");
  const q = query.trim().toLocaleLowerCase();
  const matchApps = q ? apps.filter((app) => app.label.toLocaleLowerCase().includes(q)) : apps;
  const matchViews = q ? views.filter((view) => view.title.toLocaleLowerCase().includes(q)) : views;
  const pickApp = (app: DockApp) => {
    onClose();
    app.onPress();
  };
  const pickView = (view: IndexedView) => {
    onClose();
    openDockView(view);
  };
  return (
    <col w="full" pad={8} gap={1}>
      <DockPopoverHeader
        title={tr("shell.dock.allApps")}
        actionLabel={tr("shell.dock.browseAll")}
        onAction={() => {
          onClose();
          minimizedTray.openSection("apps");
        }}
      />
      <box w="full" px={2} pb={6}>
        <TextField
          id="dock-all-apps-search"
          icon={Icons.stella.Search}
          value={query}
          placeholder={tr("shell.dock.searchApps")}
          label={tr("shell.dock.searchApps")}
          hideLabel
          autoFocus
          onValueChange={setQuery}
          onEscape={onClose}
          onSubmit={() => {
            if (matchApps[0]) pickApp(matchApps[0]);
            else if (matchViews[0]) pickView(matchViews[0]);
          }}
        />
      </box>
      <col id="dock-all-apps-list" w="full" maxH={listMaxH} scrollY gap={1}>
        {matchApps.map((app) =>
          app.view ? (
            <IndexedViewPopoverRow key={app.key} view={app.view} status={statusOf(app.view.filePath)} onPick={() => pickApp(app)} />
          ) : (
            <PopoverItem key={app.key} id={`dock-more-${app.key}`} icon={app.icon} title={app.label} meta={app.active ? tr(DOCK_STATUS_KEY.open) : undefined} active={app.active} onContextMenu={app.onContextMenu} onPress={() => pickApp(app)} />
          ),
        )}
        {matchApps.length > 0 && matchViews.length > 0 ? <box w="full" h={1} my={4} fill={l.sep} /> : null}
        {matchViews.length > 0 ? (
          <LibraryRows height={32} gap={1}>
            {matchViews.map((view) => (
              <IndexedViewPopoverRow key={view.id} view={view} status={statusOf(view.filePath)} onPick={() => pickView(view)} />
            ))}
          </LibraryRows>
        ) : null}
        {matchApps.length === 0 && matchViews.length === 0 ? (
          <box w="full" h={64} center>
            <text {...POP_ITEM_TEXT} color={t.c.textWeak}>
              {tr("shell.dock.noMatches")}
            </text>
          </box>
        ) : null}
      </col>
    </col>
  );
}

/**
 * The places and your Apps in one bare row under the composer, as wide as the composer's glass:
 * Files, then Email, Music, the App this install came with and every App you made
 * (in the order you got them). One click opens a place's menu above it, or opens an App (again minimizes it).
 * The row draws no surface: while messages are behind it the composer's glass goes under it (Composer, `dockFlags`).
 */
export const ComposerDock = memo(function ComposerDock() {
  const tr = useT();
  const viewer = useFileViewer();
  const tray = useMinimizedTray();
  const views = useIndexedViews().value;
  const catalog = useCatalogLaunch();
  const { tabs: displayItems } = useDisplayTabList();
  const lookLayout = useLook()?.layout;
  const lookChat = lookLayout?.chat;
  const { openMenu, shownMenu, closeMenu, handlePress, openPermanentCategory, hasBrowserTabs } = useDockMenus("dock-btn-", COMPOSER_DOCK_MENUS, "files");
  const covered = usePageValue((p) => p.active);
  const [measuredW, setOuterW] = useState(0);
  const besideW = useContext(ChatWidthContext);
  const useBesideW = besideW !== null && !lookLayout;
  const outerW = useBesideW ? Math.round(besideW) : measuredW;
  const [labelWs, setLabelWs] = useState<Record<string, number>>({});
  const filesW = useViewport((w) => Math.min(360, w - 24), openMenu === "files");
  const room = useViewport((_, h) => popoverRoom(h), openMenu !== null);

  const openPath = useMemo(() => {
    const active = displayItems.find((d) => d.id === viewer.fileId);
    return active?.payload?.kind === "canvas-html" ? active.payload.filePath : null;
  }, [displayItems, viewer.fileId]);
  const statusOf = useViewStatusOf();

  // Your Apps in the order you got them, so editing one never reshuffles the row.
  const userApps = useMemo(
    () => (views ?? []).filter((v) => viewKindOf(v) === "app").sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
    [views],
  );
  useEffect(() => {
    if (userApps.length === 0) return;
    const timer = setTimeout(() => {
      for (const view of userApps.slice(0, 10)) prefetchIndexedView(view);
    }, 300);
    return () => clearTimeout(timer);
  }, [userApps]);
  const savedViews = useMemo(() => (views ?? []).filter((v) => viewKindOf(v) !== "app"), [views]);

  const builtIn = useCallback(
    (app: (typeof BUILT_IN_APPS)[number]): DockApp => ({
      key: app.section,
      id: `dock-app-${app.section}`,
      label: tr(app.labelKey),
      icon: app.icon,
      active: tray.activeId === sectionItemId(app.section),
      onPress: () => {
        closeMenu();
        if (tray.activeId === sectionItemId(app.section)) minimizedTray.minimizeSection(app.section);
        else minimizedTray.openSection(app.section);
      },
      onContextMenu: dockMenu,
    }),
    [closeMenu, tr, tray.activeId],
  );

  const pins = useDockPins();
  const rowApps = useMemo<DockApp[]>(() => {
    const out: DockApp[] = DOCK_BUILT_IN_APPS.map(builtIn);
    if (catalog) {
      out.push({
        key: `catalog-${catalog.id}`,
        id: `dock-app-catalog-${dockKey(catalog.id)}`,
        label: catalog.title,
        icon: Icons.stella.AppWindowMac,
        active: openPath === catalog.filePath,
        onPress: () => {
          closeMenu();
          if (openPath === catalog.filePath) minimizedTray.minimizeViewer();
          else openDisplayPayloadTab({ kind: "canvas-html", filePath: catalog.filePath, title: catalog.title, slug: catalog.id, createdAt: Date.now() });
        },
        onContextMenu: dockMenu,
      });
    }
    for (const pin of pins) {
      const unpin = () => {
        closeMenu();
        void window.desktop?.system.removeDockPin(pin.id).catch(() => showToast(translateNow("app.apps.unpinFailed")));
      };
      out.push({
        key: `pin-${pin.id}`,
        id: `dock-pin-${pin.id}`,
        label: pin.title,
        icon: pinIcon(pin),
        active: false,
        onPress: () => {
          closeMenu();
          void window.desktop?.system.openDockPin(pin.id).catch(() => false).then(ok => {
            if (!ok) showToast(translateNow("app.apps.launchFailed"));
          });
        },
        onContextMenu: contextMenu(() => [[{ label: translateNow("app.apps.unpin"), run: unpin }], allAppsAndViews()]),
      });
    }
    for (const view of userApps) {
      out.push({
        key: view.id,
        id: `dock-app-${dockKey(view.id)}`,
        label: view.title,
        view,
        active: openPath === view.filePath,
        onPress: () => {
          closeMenu();
          if (openPath === view.filePath) minimizedTray.minimizeViewer();
          else openDockView(view);
        },
        onContextMenu: dockViewMenu(view),
      });
    }
    return out;
  }, [builtIn, catalog, closeMenu, openPath, pins, userApps]);

  const allApps = useMemo(() => [...rowApps, ...BUILT_IN_APPS.filter((app) => !DOCK_BUILT_IN_APPS.includes(app)).map(builtIn)], [builtIn, rowApps]);

  const coreLabels = DOCK_CORE.map((item) => tr(item.labelKey));
  const labels = [...coreLabels, ...rowApps.map((app) => app.label)];
  const shellW = composerShellMaxW(outerW, lookChat?.composerMaxW, lookChat?.composerPadX);
  const innerW = Math.max(0, shellW - DOCK_INSET * 2);
  const layout = dockLayout(innerW, labels.map((label) => labelWs[label]), rowApps.length);
  const showLabels = layout.mode === "labels";
  const shownApps = rowApps.slice(0, layout.shownApps);
  const hiddenActive = rowApps.slice(layout.shownApps).some((app) => app.active);

  const onOuterSize = useCallback((r: { w: number }) => {
    const w = Math.round(r.w);
    setOuterW((prev) => (prev === w ? prev : w));
  }, []);

  const moreLabel = tr("shell.dock.more");

  return (
    <col id="composer-dock-area" w="full" align="center" pt={DOCK_PT} onSize={useBesideW ? undefined : onOuterSize}>
      <MenusLive />
      {/* Each name measured once, off-screen, so the row knows whether names fit before it draws them. */}
      <row absolute={{ left: 0, top: 0 }} hidden inert>
        {labels.map((label, i) => (
          <text
            key={`${i}-${label}`}
            {...DOCK_LABEL_TEXT}
            nowrap
            shrink={false}
            onSize={(r) => {
              const w = Math.ceil(r.w);
              setLabelWs((prev) => (prev[label] === w ? prev : { ...prev, [label]: w }));
            }}
          >
            {label}
          </text>
        ))}
      </row>
      <row
        id="composer-dock"
        role="toolbar"
        label={tr("shell.dock.label")}
        w={innerW > 0 ? innerW : "full"}
        h={DOCK_ITEM_H}
        align="center"
        justify="center"
        onContextMenu={toggleFromEmptySpace}
        opacity={outerW > 0 ? 1 : 0}
      >
        <row h="full" align="center" gap={layout.gap} onContextMenu={dockMenu}>
          {DOCK_CORE.map((item, i) => {
            // With an App or a place covering the chat, the Stella spot is Home; its menu stays a right-click away (and a press once Home).
            const home = item.id === "stella" && covered;
            return (
              <DockItem
                key={item.id}
                id={`dock-btn-${item.id}`}
                label={coreLabels[i]}
                title={item.id === "files" ? tr("shell.dock.searchTitle", { label: coreLabels[i] }) : home ? tr("shell.dock.homeTitle", { label: coreLabels[i] }) : coreLabels[i]}
                icon={item.icon}
                showLabel={showLabels}
                active={openPermanentCategory === item.id}
                open={openMenu === item.id}
                onPress={() => {
                  if (!home) return handlePress(item.id);
                  closeMenu();
                  minimizedTray.minimizeActive();
                }}
                onContextMenu={item.id === "stella" ? () => handlePress("stella") : undefined}
              />
            );
          })}
          {shownApps.map((app) => (
            <DockItem
              key={app.key}
              id={app.id}
              label={app.label}
              icon={app.icon}
              iconName={app.view?.icon}
              showLabel={showLabels}
              active={app.active}
              onPress={app.onPress}
              onHover={app.view ? (inside) => { if (inside) prefetchIndexedView(app.view!); } : undefined}
              onContextMenu={app.onContextMenu}
            />
          ))}
          {layout.mode === "overflow" ? (
            <DockItem id="dock-btn-more" label={moreLabel} icon={Icons.stella.MoreHorizontal} showLabel={false} active={hiddenActive} open={openMenu === "more"} onPress={() => handlePress("more")} />
          ) : null}
        </row>
      </row>
      <Panel
        id="composer-dock-popover"
        anchor={`dock-btn-${shownMenu}`}
        open={openMenu !== null && (openMenu !== "browser" || hasBrowserTabs)}
        onClose={closeMenu}
        side="top"
        align={shownMenu === "more" ? "end" : "center"}
        gap={10}
        maxH={room}
        w={shownMenu === "files" ? filesW : shownMenu === "stella" ? STELLA_OPTIONS_MENU_W : shownMenu === "more" ? 320 : 300}
        label={tr(popoverLabelKey[shownMenu])}
      >
        {/* Keyed per menu and shown whole: a switch draws the new menu in the frame it lands, with nothing of the old one fading out over it. */}
        <col key={shownMenu} w="full" grow={1} minH={0} shrink enter="none" exit="none">
          {shownMenu === "more" ? (
            <AllAppsPopoverBody apps={allApps} views={savedViews} statusOf={statusOf} listMaxH={listMaxFor(room - 44, 340)} onClose={closeMenu} />
          ) : shownMenu === "stella" ? (
            <StellaOptionsMenuBody onClose={closeMenu} />
          ) : (
            <col w="full" maxH={room}>
              <FilesPopoverBody listMaxH={listMaxFor(room - 88, 380)} onClose={closeMenu} />
            </col>
          )}
        </col>
      </Panel>
    </col>
  );
});
