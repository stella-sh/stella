import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { type DisplayTabPayload, normalizeDisplayPayload } from "@stella/contracts/desktop/display-payload";
import { driveLinkTarget } from "@stella/contracts/cloud-world-paths";
import { DRIVE_TRASH_RETENTION_DAYS } from "@stella/contracts/backend/drive";
import { htmlViewBundle } from "@stella/views/html-view";
import { isViewPath } from "@stella/views/paths";
import { readIndexedViewAlias } from "../../views/view-drive-access";
import { ViewKindMenuItem } from "../../apps/ViewKindMenuItem";
import type { ChatContext } from "@/shared/types/desktop";
import { useChatComposer } from "@/context/use-chat-runtime";
import { getComposerAppSelections } from "@/features/chat/composer-context";
import { detachedWindows } from "../../features/workspace-display/detached-windows";
import { DOCKED, fileViewer, isExclusiveStageSection, useFileViewerActive, useFileViewerOpen, useFileViewerStageOpen, VIEWER_SELECTION_SURFACE, type FileViewerMode, type FileViewerRect, type ViewerSurface } from "@/features/workspace-display/file-viewer-store";
import { useViewerItem, viewerItems, type ViewerNav } from "@/features/workspace-display/viewer-items";
import { useTabStageVisible } from "@/features/workspace-display/tab-stage-visible";
import { addAgentDisplayPayload, openDisplayPayloadTab } from "@/features/workspace-display/open-payload";
import { sidebarSections, useSidebarActiveTabId, useSidebarOpenTabs, type SidebarTab } from "@/features/workspace-display/sidebar-sections";
import { displayTabs, useDisplayPanelOpen, useDisplayTabList, useHasDisplayTabs } from "@/features/workspace-display/tab-store";
import type { DisplayTab } from "@/features/workspace-display/types";
import { deleteFromDrive } from "@/features/cloud/drive-trash";
import { canSaveDriveFile, saveDriveFileAs } from "@/features/cloud/drive-save";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { translateNow, useI18n, useT } from "@/shared/i18n";
import { fileMenu, linkMenu, type MenuBuilder, type MenuSection } from "@/platform/context-menu";
import { ViewerItemContext, ViewerSurfaceContext } from "@/shell/workspace-stage/viewer-item-context";
import { useLook } from "../../looks/seams";
import { FLOAT_MIN_HEIGHT, FLOAT_MIN_WIDTH, reportStageFrame, useGeometry, useGeometryTracking, type Geometry } from "./viewer-geometry";
import { reopenViewerWindows, setViewerWindowBackground } from "./viewer-windows";
import { showSibling, useViewerSiblings, type ViewerSiblingsState } from "@/shell/workspace-stage/viewer-siblings";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { useCanvasShare } from "@/features/canvas-share/canvas-share-context";
import { SharedLinksPopover, ShareMenu, shareMenuSection, type ShareControl, type ShareTarget } from "../display/canvas-tab/CanvasShareBar";
import { useViewHistory, ViewHistoryButton, ViewUndoMenuItem } from "../../views/ViewHistory";
import { useViewerShare } from "./viewer-share";
import { ConfirmDialog, DropdownMenu, Icon, IconButton, Icons, ManualCopyField, MenuItem, MenuSeparator, RetainedSurface, withStroke, type IconData } from "../../kit";
import { useViewport } from "../../kit/viewport";
import { SIDEBAR_SECTION_META } from "../sidebar-sections/section-meta";
import { look, mixOklch, useTokens, derive, type Tokens, fontSize, radius } from "../../theme";
import { useHostWindows, HostWindow } from "../../host/HostWindows";
import { TopInsetContext } from "../top-inset";
import { useWindowKeys } from "../window-keys";
import { addContextMenu } from "@/chat/context-menu";
import { SidebarSectionBody } from "../sidebar-sections/SidebarSectionBody";
import { DeferredDisplayContent } from "../sidebar-sections/DeferredDisplayContent";
import { ViewerStrip } from "./ViewerStrip";
import { stepViewer } from "./sibling-nav";
import { viewerTear } from "./viewer-drag";
import { notEmptySpace, toggleFromEmptySpace } from "../dock/empty-space";
import { minimizedTray, sectionItemId, useMinimizedTray } from "../dock/minimized-tray-store";
import { chromeGlass, GlassSheen } from "../glass";
import { getPage, reportPage, usePageValue, type PageState } from "./page-state";
import { paneWidth, useSplit } from "./side-split";
import { SplitHandle } from "./SplitHandle";
import { ObjectFrameContext, ObjectSizeContext, useObjectSize } from "./object-size";
import { useIndexedViews, viewKindOf } from "../../apps/view-kind";
import { useCatalogLaunch } from "../catalog/catalog-launch";

type ChatAppSelection = NonNullable<ChatContext["appSelections"]>[number];

export interface WorkspaceStageHandle {
  open(payload: DisplayTabPayload): void;
  update(payload: DisplayTabPayload, opts?: { tab?: boolean }): void;
  close(): void;
}

const OBJECT_PILL_H = 40;
const OBJECT_PILL_GAP = 8;
const OBJECT_PILL_ROOM_W = 392;
const CLOSE_GAP = 8;
const OBJECT_RADIUS = 12;
const STAGE_RADIUS = 14;
const WIDE_VIEWER = 760;
const NARROW_VIEWER = 460;
const widthBand = (width: number): "narrow" | "mid" | "wide" => (width <= NARROW_VIEWER ? "narrow" : width >= WIDE_VIEWER ? "wide" : "mid");

const glyph = (name: string, d: string[]): IconData => ({
  name: `viewer/${name}`,
  view: 24,
  body: `<g fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${d.map((p) => `<path d="${p}"/>`).join("")}</g>`,
});
const MinimizeIcon = glyph("minimize", ["M4.5 14H10v5.5M4.75 19.25 10.5 13.5M19.5 10H14V4.5M19.25 4.75 13.5 10.5"]);
const PopOutIcon = glyph("pop-out", ["M10 5.25H7A2.75 2.75 0 0 0 4.25 8v9A2.75 2.75 0 0 0 7 19.75h9A2.75 2.75 0 0 0 18.75 17v-3", "M13.75 4.25h6v6M19.5 4.5l-7.25 7.25"]);
const DockIcon = glyph("dock", ["M10 5.25H7A2.75 2.75 0 0 0 4.25 8v9A2.75 2.75 0 0 0 7 19.75h9A2.75 2.75 0 0 0 18.75 17v-3", "M12.25 5.75v6h6M12.5 11.5l7.25-7.25"]);

const stageLook = (t: Tokens) =>
  derive(t, "workspace-stage", (t) => ({
    edge: t.vars["--panel-surface-border"] ?? t.c.borderBase,
    actionHover: mixOklch(t.c.foreground, 7, "transparent"),
    edgeFill: mixOklch(t.c.background, 72, "transparent"),
    divider: t.c.borderWeak,
  }));

const useDelayedHidden = (visible: boolean, ms: number) => {
  const [hidden, setHidden] = useState(!visible);
  useEffect(() => {
    if (visible) {
      setHidden(false);
      return;
    }
    const timer = setTimeout(() => setHidden(true), ms);
    return () => clearTimeout(timer);
  }, [visible, ms]);
  return hidden;
};

function TabStage({ visible, activeTab }: { visible: boolean; activeTab: SidebarTab | null }) {
  const t = useTokens();
  const l = stageLook(t);
  const hidden = useDelayedHidden(visible, 120);
  const hasDisplayTabs = useHasDisplayTabs();
  const [opened, setOpened] = useState(visible);
  if ((visible || hasDisplayTabs) && !opened) setOpened(true);

  const body = useMemo(() => (opened ? <SidebarSectionBody /> : null), [opened]);
  // A place opens like an App: beside the chat, floating over it, or filling Stella.
  const appFrame = useHybridAppFrame(useStageGeometry(), "workspace-stage");
  const rect = appFrame.rect;
  const edgeless = appFrame.full;
  const appPageKey = JSON.stringify(appFrame.page);
  useLayoutEffect(() => {
    reportPage("stage", visible ? appFrame.page : null);
    // appFrame.page is new each render; its key says when it changed.
  }, [visible, appPageKey]);
  useEffect(() => () => reportPage("stage", null), []);
  const rest = visible ? { opacity: 1, y: 0, scale: 1 } : { opacity: 0, y: 8, scale: 0.985 };

  return (
    <>
      <col
        id="workspace-stage"
        noWindowDrag
        absolute={{ left: rect.x, top: rect.y }}
        w={rect.width}
        h={rect.height}
        {...rest}
        fill={t.c.background}
        border={edgeless ? undefined : l.edge}
        shadows={edgeless ? undefined : t.shadow.overlay}
        pad={edgeless ? 0 : 1}
        radius={edgeless ? 0 : STAGE_RADIUS}
        // Lands in one step: a page inside is a native view that follows the frame's final rect (see DockedViewer).
        instant
        hidden={hidden}
        inert={!visible}
        label={visible ? undefined : ""}
        onContextMenu={notEmptySpace}
      >
        <col id="workspace-stage-body" grow={1} minH={0} minW={0} clip={edgeless ? 0 : STAGE_RADIUS - 1} pt={4}>
          <TopInsetContext.Provider value={0}>
            <RetainedSurface active={visible} grow={1}>
              {body}
            </RetainedSurface>
          </TopInsetContext.Provider>
        </col>
        {visible ? appFrame.edges : null}
      </col>
      {visible && activeTab ? <PlacePill kind={activeTab.kind} rect={rect} full={appFrame.full} onToggleFull={appFrame.toggleFull} onMove={appFrame.onMove} onClose={() => {
            if (hybridApp.full) setHybridApp({ full: false });
            minimizedTray.closeItem(sectionItemId(activeTab.kind));
          }} /> : null}
    </>
  );
}

const fileNameOf = (path: string): string => path.split(/[\\/]/).pop() || path;

const payloadPath = (payload: DisplayTabPayload | undefined): string | null => {
  if (!payload) return null;
  const record = payload as Record<string, unknown>;
  if (typeof record.filePath === "string") return record.filePath;
  if (payload.kind === "media") {
    const asset = payload.asset as Record<string, unknown>;
    if (typeof asset.filePath === "string") return asset.filePath;
    if (Array.isArray(asset.filePaths) && typeof asset.filePaths[0] === "string") return asset.filePaths[0];
  }
  if (payload.kind === "url" && typeof record.url === "string") return record.url;
  return null;
};

const localFilePath = (payload: DisplayTabPayload | undefined): string | null => (payload?.kind === "url" ? null : payloadPath(payload));

const errorText = (err: unknown, fallback: string): string => (err instanceof Error && err.message ? err.message : fallback);

type Placement = FileViewerMode | "window";

type ViewerActionOpts = { placement: Placement; onClose: () => void; onDock?: () => void };

/** What the viewer offers for an item (download, share, the More menu, delete) and the state behind it; drawn as the window's header or as the pill under the object. */
function useViewerActions(item: DisplayTab, { placement, onClose, onDock }: ViewerActionOpts) {
  const t = useT();
  const stage = placement === "stage";
  const detached = placement === "window";
  const { detail: meta, actions } = useViewerItem(item.id);
  const drivePath = item.payload?.cloudDrivePath ?? null;
  const driveOwner = item.payload?.cloudDriveOwner ?? null;
  const replySource = item.payload?.replySourcePath;
  const path = replySource ?? drivePath ?? payloadPath(item.payload);
  const filePath = drivePath ? null : localFilePath(item.payload);
  const attachment = useViewerChatAttachment(item);
  const [status, setStatus] = useState<string | null>(null);
  const [manualLink, setManualLink] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [linksOpen, setLinksOpen] = useState(false);
  const shareTarget = useViewerShare(item.id);
  const viewPath = shareTarget?.kind === "view" ? shareTarget.filePath : null;
  const canShareLinks = useCanvasShare() !== null;
  const idBase = `file-viewer-${placement === "window" ? "window" : "docked"}`;

  useEffect(() => {
    setStatus(null);
    setManualLink(null);
    setConfirmDelete(false);
    setLinksOpen(false);
  }, [item.id]);

  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(null), 2200);
    return () => clearTimeout(timer);
  }, [status]);

  const canSave = drivePath ? canSaveDriveFile() : Boolean(filePath && window.desktop?.system?.saveFileAs);

  const download = useCallback(async () => {
    if (saving) return;
    setSaving(true);
    try {
      const result = drivePath
        ? await saveDriveFileAs(drivePath, driveOwner, fileNameOf(drivePath))
        : filePath
          ? await window.desktop?.system?.saveFileAs?.(filePath, fileNameOf(filePath))
          : undefined;
      if (!result || result.canceled) return;
      setStatus(result.ok ? t("shell.display.viewer.saved") : (result.error ?? t("shell.display.viewer.saveFailed")));
    } catch (err) {
      setStatus(errorText(err, t("shell.display.viewer.saveFailed")));
    } finally {
      setSaving(false);
    }
  }, [driveOwner, drivePath, filePath, saving, t]);

  const fileShareTarget = useMemo<ShareTarget | null>(() => (Boolean(drivePath || filePath) && item.kind !== "canvas" ? { kind: "file", drivePath, driveOwner, filePath } : null), [drivePath, driveOwner, filePath, item.kind]);
  const shareMenuTarget = replySource ? null : shareTarget ?? fileShareTarget;
  const shareControl = useRef<ShareControl | null>(null);

  const copyBody = useCallback(async () => {
    if (!actions?.copy) return;
    try {
      await actions.copy();
      setStatus(t("shell.display.viewer.copied"));
    } catch (err) {
      setStatus(errorText(err, t("shell.display.viewer.copyFailed")));
    }
  }, [actions, t]);

  const copyPath = useCallback(async () => {
    if (!path) return;
    setManualLink(null);
    if (await copyTextToClipboard(path)) setStatus(item.payload?.kind === "url" ? t("shell.display.viewer.linkCopied") : t("shell.display.viewer.pathCopied"));
    else setManualLink(path);
  }, [item.payload?.kind, path, t]);

  const driveDelete = useCallback(() => (drivePath ? deleteFromDrive([drivePath]) : undefined), [drivePath]);
  const remove = replySource ? undefined : actions?.remove ?? (drivePath && !driveOwner ? driveDelete : undefined);

  const buildMenu: MenuBuilder = async () => {
    const sections: MenuSection[] = [];
    if (actions?.copy) sections.push([{ label: actions.copyLabel ?? translateNow("contextMenu.copy"), run: copyBody }]);
    if (item.payload?.kind === "url" && path) {
      sections.push(linkMenu(path).slice(1));
    } else if (filePath || drivePath) {
      sections.push(
        ...(await fileMenu(drivePath ? driveLinkTarget(drivePath) : filePath!, {
          copyLink: false,
          addToChat: attachment
            ? { label: attachment.added ? translateNow("contextMenu.removeFromChat") : translateNow("contextMenu.addToChat"), run: attachment.toggle }
            : null,
        })()),
      );
      if (drivePath && !driveOwner && remove) sections.push([{ label: translateNow("shell.display.viewer.delete"), run: () => setConfirmDelete(true) }]);
    }
    const shareSection = shareMenuTarget ? shareMenuSection(shareControl.current, translateNow) : null;
    if (shareSection) sections.push(shareSection);
    sections.push([...(detached ? [{ label: t("contextMenu.dockViewer"), run: () => onDock?.() }] : []), { label: t("contextMenu.closeViewer"), run: onClose }]);
    return sections;
  };
  useLayoutEffect(() => {
    viewerItems.setMenu(item.id, buildMenu);
  });

  return { idBase, stage, detached, meta, actions, path, filePath, drivePath, attachment, status, manualLink, saving, confirmDelete, setConfirmDelete, menuOpen, setMenuOpen, linksOpen, setLinksOpen, viewPath, canShareLinks, canSave, download, shareMenuTarget, shareControl, copyBody, copyPath, remove, driveDelete };
}

type ViewerActions = ReturnType<typeof useViewerActions>;

/** Share, then Download (or a View's history), then More: the same three wherever they are drawn. */
function ViewerActionButtons({ item, a, onDetach }: { item: DisplayTab; a: ViewerActions; onDetach: (() => void) | null }) {
  const t = useT();
  const { idBase } = a;
  return (
    <>
      {a.shareMenuTarget ? <ShareMenu key={item.id} id={`${idBase}-share`} target={a.shareMenuTarget} controlRef={a.shareControl} onAppLinks={() => a.setLinksOpen(true)} /> : null}
      {a.viewPath ? (
        <ViewHistoryButton filePath={a.viewPath} scope={idBase} renderTrigger={(p) => <IconButton noWindowDrag id={p.id} label={p.label} onPress={p.toggle} active={p.active} icon={withStroke(Icons.stella.History, 1.75)} />} />
      ) : a.canSave ? (
        <IconButton noWindowDrag id={`${idBase}-download`} label={t("shell.display.viewer.download")} onPress={() => void a.download()} busy={a.saving} icon={withStroke(Icons.stella.Download, 1.75)} />
      ) : null}
      <ViewerDialogs item={item} a={a} side="bottom" />
      <DropdownMenu
        id={`${idBase}-menu`}
        open={a.menuOpen}
        onOpenChange={a.setMenuOpen}
        align="end"
        side="bottom"
        sideOffset={6}
        trigger={(trigger) => (
          <IconButton noWindowDrag id={trigger.id} icon={withStroke(Icons.stella.MoreHorizontal, 1.75)} label={t("shell.display.viewer.more")} active={trigger.open} expanded={trigger.open} onPress={trigger.toggle} />
        )}
      >
        <ViewerMenuItems item={item} a={a} onDetach={onDetach} />
      </DropdownMenu>
    </>
  );
}

function ViewerDialogs({ item, a, side }: { item: DisplayTab; a: ViewerActions; side: "top" | "bottom" }) {
  const t = useT();
  const { idBase } = a;
  return (
    <>
      <SharedLinksPopover id={`${idBase}-shared-links`} open={a.linksOpen} onOpenChange={a.setLinksOpen} anchorTo={`${idBase}-menu-trigger`} side={side} />
      {a.remove ? <ConfirmDialog id={`${idBase}-delete-confirm`} open={a.confirmDelete} onOpenChange={a.setConfirmDelete} title={t("shell.display.viewer.deleteConfirmTitle", { name: item.title })} body={a.remove === a.driveDelete ? t("shell.display.viewer.deleteConfirmBodyDrive", { days: DRIVE_TRASH_RETENTION_DAYS }) : undefined} confirmLabel={t("shell.display.viewer.delete")} onConfirm={a.remove} /> : null}
    </>
  );
}

function ViewerMenuItems({ item, a, onDetach, children }: { item: DisplayTab; a: ViewerActions; onDetach: (() => void) | null; children?: ReactNode }) {
  const t = useT();
  const { idBase } = a;
  return (
    <>
      {a.attachment ? (
        <MenuItem id={`${idBase}-attach`} icon={a.attachment.added ? Icons.stella.Check : Icons.stella.MessageSquare} onSelect={a.attachment.toggle}>
          {a.attachment.added ? t("contextMenu.removeFromChat") : t("contextMenu.addToChat")}
        </MenuItem>
      ) : null}
      {onDetach ? (
        <MenuItem id={`${idBase}-detach`} icon={PopOutIcon} onSelect={onDetach}>
          {t("contextMenu.detachViewer")}
        </MenuItem>
      ) : null}
      {children}
      {a.canShareLinks ? (
        <MenuItem id={`${idBase}-links`} icon={Icons.stella.Link} onSelect={() => a.setLinksOpen(true)}>
          {t("shell.display.canvasShare.allSharedLinks")}
        </MenuItem>
      ) : null}
      {a.filePath && isViewPath(a.filePath) ? <ViewKindMenuItem filePath={a.filePath} /> : null}
      {a.viewPath ? <ViewUndoMenuItem filePath={a.viewPath} scope={idBase} /> : null}
      {(a.attachment || onDetach || a.canShareLinks) && (a.actions?.copy || a.path) ? <MenuSeparator /> : null}
      {a.actions?.copy ? (
        <MenuItem icon={Icons.stella.Copy} onSelect={() => void a.copyBody()}>
          {a.actions.copyLabel ?? t("contextMenu.copy")}
        </MenuItem>
      ) : null}
      {a.path ? (
        <MenuItem icon={Icons.stella.Link} onSelect={() => void a.copyPath()}>
          {item.payload?.kind === "url" ? t("contextMenu.copyLink") : t("contextMenu.copyPath")}
        </MenuItem>
      ) : null}
      {a.remove ? (
        <>
          <MenuSeparator />
          <MenuItem icon={Icons.stella.Trash2} destructive onSelect={() => a.setConfirmDelete(true)}>
            {t("shell.display.viewer.delete")}
          </MenuItem>
        </>
      ) : null}
    </>
  );
}

function ViewerHeader({ item, placement, narrow, onDrag, onMinimize, onDetach, onClose, onDock }: { item: DisplayTab; placement: Placement; narrow: boolean; onDrag?: (d: DragEvent) => void; onMinimize?: () => void; onDetach: (() => void) | null; onClose: () => void; onDock?: () => void }) {
  const t = useT();
  const tk = useTokens();
  const l = stageLook(tk);
  const a = useViewerActions(item, { placement, onClose, onDock });
  const { stage, detached, idBase, path, meta, status, manualLink } = a;
  const title = path ? `${item.title}\n${path}` : (item.tooltip ?? item.title);
  return (
    <row
      id={`${idBase}-header`}
      h={40}
      shrink={false}
      align="center"
      gap={8}
      pl={detached && window.desktop?.platform === "darwin" ? 78 : 14}
      pr={6}
      cursor={stage || detached ? undefined : "grab"}
      windowDrag={detached || undefined}
      onDrag={onDrag}
      onDoublePress={detached ? undefined : () => fileViewer.toggleMode()}
    >
      <DisplayTabIcon kind={item.kind} size={15} color={tk.c.textWeak} />
      <text {...look(fontSize.sm, 600)} color={tk.c.textStrong} nowrap truncate shrink minW={0} maxW={34 * 7} title={title}>
        {item.title}
      </text>
      {manualLink ? (
        <box grow={1} shrink minW={0} enter="fade">
          <ManualCopyField id={`${idBase}-manual-copy`} value={manualLink} label={t("shell.display.media.copyManually")} />
        </box>
      ) : status ? (
        <text {...look(fontSize.xs, 400)} color={tk.c.textWeak} nowrap truncate shrink minW={0} role="status" enter="fade">
          {status}
        </text>
      ) : meta ? (
        <text {...look(fontSize.xs, 400)} color={tk.c.textWeak} nowrap shrink={false}>
          {meta}
        </text>
      ) : null}
      <box grow={1} />
      <row gap={2} align="center" shrink={false} noWindowDrag>
        <ViewerActionButtons item={item} a={a} onDetach={onDetach} />
        <box w={1} h={16} mx={4} fill={l.divider} />
        {!detached && onMinimize ? (
          <IconButton noWindowDrag id={`${idBase}-minimize`} label={t("shell.windowControls.minimize")} onPress={onMinimize} icon={withStroke(Icons.stella.Minus, 1.85)} />
        ) : null}
        {detached ? (
          <IconButton noWindowDrag id={`${idBase}-dock`} label={t("contextMenu.dockViewer")} onPress={() => onDock?.()} icon={DockIcon} />
        ) : (
          <IconButton noWindowDrag
            id={`${idBase}-mode`}
            label={stage ? t("contextMenu.shrinkViewer") : t("contextMenu.expandViewer")}
            onPress={() => fileViewer.toggleMode()}
            icon={stage ? MinimizeIcon : withStroke(Icons.stella.Maximize2, 1.75)}
          />
        )}
        {!detached && onDetach && !narrow ? (
          <IconButton noWindowDrag id={`${idBase}-detach-btn`} label={t("contextMenu.detachViewer")} onPress={onDetach} icon={PopOutIcon} />
        ) : null}
        {detached && window.desktop?.platform === "darwin" ? null : (
          <IconButton noWindowDrag id={`${idBase}-close`} label={t("common.close")} title={detached ? t("common.close") : t("shell.display.viewer.closeEsc")} onPress={onClose} icon={withStroke(Icons.stella.X, 1.75)} />
        )}
      </row>
    </row>
  );
}

/** Closes whatever is open beside or over the chat: the same round button for all of it, to the left of its pill. */
function CloseCircle({ id, covered, onClose }: { id: string; covered: boolean; onClose: () => void }) {
  const t = useT();
  const tk = useTokens();
  const glass = chromeGlass(tk).controls;
  return (
    <box
      id={id}
      role="button"
      label={t("common.close")}
      title={t("shell.display.viewer.closeEsc")}
      opacity={covered ? 0 : 1}
      motion={{ dur: 0.14 }}
      inert={covered}
      focusable
      noWindowDrag
      w={OBJECT_PILL_H}
      h={OBJECT_PILL_H}
      shrink={false}
      radius={OBJECT_PILL_H / 2}
      center
      fx={glass.fx}
      fill={glass.fill}
      border={glass.border}
      shadows={glass.shadows}
      hover={mixOklch(tk.c.foreground, 10, glass.fill ?? "transparent")}
      focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: OBJECT_PILL_H / 2 }}
      onPress={onClose}
      onContextMenu={notEmptySpace}
    >
      <GlassSheen radius={OBJECT_PILL_H / 2} />
      <Icon icon={withStroke(Icons.stella.X, 2)} size={16} color={tk.c.textStrong} />
    </box>
  );
}

/** Files, Views, Apps and places share the same draggable name and close button. */
function NamePill({ id, menuId, title, icon, status, open, setOpen, onMove, onClose, children }: {
  id: string; menuId: string; title: string; icon: ReactNode; status?: string | null;
  open: boolean; setOpen: (open: boolean) => void; onMove?: (d: DragEvent) => void; onClose: () => void; children: ReactNode;
}) {
  const tk = useTokens();
  const t = useT();
  const glass = chromeGlass(tk).controls;
  const r = OBJECT_PILL_H / 2;
  const maxH = useViewport((_, h) => Math.min(520, h - 32));
  return (
    <>
      {/* The wider menu grows over the close circle. Keep its space, not a sliver of glass. */}
      <CloseCircle id={`${id}-close`} covered={open} onClose={onClose} />
      <DropdownMenu id={menuId} open={open} onOpenChange={setOpen} side="top" align="center" replace sideOffset={-OBJECT_PILL_H}
        minW={220} maxW={300} maxH={maxH} draggableTrigger={!!onMove}
        trigger={(p) => (
          <row id={p.id} role="button" label={`${title}, ${t("shell.display.viewer.more")}`} expanded={p.open} focusable noWindowDrag
            h={OBJECT_PILL_H} maxW={340} shrink minW={0} px={14} gap={8} align="center" radius={r}
            fx={glass.fx} fill={glass.fill} border={glass.border} shadows={glass.shadows} pressScale={0.97}
            focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: r }}
            onPress={p.toggle} onDrag={onMove} onContextMenu={notEmptySpace}>
            <GlassSheen radius={r} />
            {icon}
            <text {...look(fontSize.md, 600, { em: -0.015 })} color={tk.c.textStrong} shrink minW={0} truncate nowrap title={title}>{title}</text>
            {status ? <text {...look(fontSize.xs, 400)} color={tk.c.textWeak} role="status" nowrap>{status}</text> : null}
            <icon svg={'<path d="m6.5 14.75 5.5-5.5 5.5 5.5" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>'} view={24} size={14} color={tk.c.textWeak} />
          </row>
        )}>
        {children}
      </DropdownMenu>
    </>
  );
}

function FullSizeItem({ id, full, toggle }: { id: string; full?: boolean; toggle: () => void }) {
  const t = useT();
  return <MenuItem id={id} icon={full ? MinimizeIcon : Icons.stella.Maximize2} onSelect={toggle}>{t(full ? "shell.audioPlayer.exitFullScreen" : "shell.audioPlayer.fullScreen")}</MenuItem>;
}

function HistoryItem({ path, show }: { path: string; show: () => void }) {
  const t = useT();
  const { versions } = useViewHistory(path);
  return versions.length < 2 ? null : <MenuItem icon={Icons.stella.History} onSelect={show}>{t("shell.display.viewHistory.title")}</MenuItem>;
}
const ObjectChromePill = memo(function ObjectChromePill({ item, onClose, nav, full, onToggleFull, onMove }: { item: DisplayTab; onClose: () => void; nav: ViewerNav | null; full?: boolean; onToggleFull?: () => void; onMove?: (d: DragEvent) => void }) {
  const t = useT();
  const tk = useTokens();
  const [share, setShare] = useState(false);
  const [history, setHistory] = useState(false);
  const a = useViewerActions(item, { placement: "float", onClose });
  const { idBase } = a;
  const anchor = `${idBase}-menu-trigger`;
  return (
    <>
      <NamePill id="file-object" menuId={`${idBase}-menu`} title={item.title} status={a.status}
        icon={<DisplayTabIcon kind={item.kind} size={15} color={tk.c.textWeak} />}
        open={a.menuOpen} setOpen={a.setMenuOpen} onMove={onMove} onClose={onClose}>
        {nav ? (
          <>
            <MenuItem id="file-object-previous" disabled={!nav.canPrevious} onSelect={nav.previous} icon={Icons.stella.ChevronLeft}>{nav.previousLabel}</MenuItem>
            <MenuItem id="file-object-next" disabled={!nav.canNext} onSelect={nav.next} icon={Icons.stella.ChevronRight}>{nav.nextLabel}</MenuItem>
          </>
        ) : null}
        {onToggleFull ? <FullSizeItem id="file-object-fullscreen" full={full} toggle={onToggleFull} /> : null}
        <ViewerMenuItems item={item} a={a} onDetach={null}>
          {a.shareMenuTarget ? <MenuItem id={`${idBase}-share`} icon={Icons.stella.Link} onSelect={() => setShare(true)}>{t("shell.display.canvasShare.share")}</MenuItem> : null}
          {a.viewPath ? <HistoryItem path={a.viewPath} show={() => setHistory(true)} /> : a.canSave ? (
            <MenuItem id={`${idBase}-download`} icon={Icons.stella.Download} disabled={a.saving} onSelect={() => void a.download()}>{t("shell.display.viewer.download")}</MenuItem>
          ) : null}
        </ViewerMenuItems>
      </NamePill>
      {a.shareMenuTarget ? <ShareMenu id={`${idBase}-share-menu`} target={a.shareMenuTarget} controlRef={a.shareControl} anchor={{ id: anchor, open: share, setOpen: setShare }} onAppLinks={() => a.setLinksOpen(true)} /> : null}
      {a.viewPath ? <ViewHistoryButton filePath={a.viewPath} scope={idBase} anchor={{ id: anchor, open: history, setOpen: setHistory }} /> : null}
      <ViewerDialogs item={item} a={a} side="top" />
    </>
  );
});
/** Keep the controls with the object, including when it is shorter than its pane. */
function ObjectChrome({ item, rect, onClose, nav, full, onToggleFull, onMove }: { item: DisplayTab; rect: FileViewerRect; onClose: () => void; nav: ViewerNav | null; full?: boolean; onToggleFull?: () => void; onMove?: (d: DragEvent) => void }) {
  // Filling Stella, the pill is all that stays: over the App's lower edge.
  const pillTop = full ? rect.y + rect.height - OBJECT_PILL_H - 16 : rect.y + rect.height + OBJECT_PILL_GAP;
  // A small floating image can be carried right to either edge. Keep its whole control row in reach.
  const windowW = useViewport((w) => w);
  const half = OBJECT_PILL_ROOM_W / 2;
  const centre = Math.max(half + 8, Math.min(windowW - half - 8, rect.x + rect.width / 2));
  return (
    <row absolute={{ left: Math.round(centre - OBJECT_PILL_ROOM_W / 2), top: Math.round(pillTop) }} w={OBJECT_PILL_ROOM_W} h={OBJECT_PILL_H} gap={CLOSE_GAP} justify="center" motion={{ dur: 0.22 }}
      instant>
      <ObjectChromePill key={item.id} item={item} onClose={onClose} nav={nav} full={full} onToggleFull={onToggleFull} onMove={onMove} />
    </row>
  );
}
/** The pill under a place (Music, Files and the like): it has no file actions, only full screen. */
function PlacePill({ kind, rect, full, onToggleFull, onMove, onClose }: { kind: SidebarTab["kind"]; rect: FileViewerRect; full: boolean; onToggleFull: () => void; onMove?: (d: DragEvent) => void; onClose: () => void }) {
  const [open, setOpen] = useState(false);
  const tk = useTokens();
  const meta = SIDEBAR_SECTION_META[kind];
  return (
    <row absolute={{ left: Math.round(rect.x), top: Math.round(full ? rect.y + rect.height - OBJECT_PILL_H - 16 : rect.y + rect.height + OBJECT_PILL_GAP) }} w={Math.round(rect.width)} h={OBJECT_PILL_H} gap={CLOSE_GAP} justify="center">
      <NamePill id="place" menuId="place-menu" title={meta.label} icon={<Icon icon={meta.icon} size={15} color={tk.c.textWeak} />} open={open} setOpen={setOpen} onMove={onMove} onClose={onClose}>
        <FullSizeItem id="place-fullscreen" full={full} toggle={onToggleFull} />
      </NamePill>
    </row>
  );
}
function EdgeArrows({ nav, idBase }: { nav: ViewerNav | null; idBase: string }) {
  const t = useT();
  const tk = useTokens();
  const l = stageLook(tk);
  if (!nav || (!nav.canPrevious && !nav.canNext)) return null;
  const previousTip = nav.sets ? `${nav.previousLabel} (←) · ${t("shell.display.viewerStrip.previousSet")} (⇧←)` : `${nav.previousLabel} (←)`;
  const nextTip = nav.sets ? `${nav.nextLabel} (→) · ${t("shell.display.viewerStrip.nextSet")} (⇧→)` : `${nav.nextLabel} (→)`;
  const arrow = (dir: "previous" | "next", tip: string, enabled: boolean, run: () => void) => (
    <row absolute={dir === "previous" ? { left: 14 } : { right: 22 }} h="full" align="center" inert={!enabled}>
      <box
        id={`${idBase}-edge-${dir}`}
        role="button"
        label={tip}
        title={tip}
        focusable={enabled}
        w={36}
        h={36}
        radius={radius.full}
        center
        fill={l.edgeFill}
        hover={tk.c.background}
        backdropBlur={10}
        shadows={[{ x: 0, y: 0, blur: 0, spread: 1, color: tk.c.borderBase }]}
        hoverOpacity={enabled ? [0, 1] : [0, 0]}
        motion={{ dur: 0.15 }}
        onPress={enabled ? run : undefined}
      >
        <Icon icon={withStroke(dir === "previous" ? Icons.stella.ChevronLeft : Icons.stella.ChevronRight, 2)} size={18} color={tk.c.textStrong} />
      </box>
    </row>
  );
  return (
    <>
      {arrow("previous", previousTip, nav.canPrevious, nav.previous)}
      {arrow("next", nextTip, nav.canNext, nav.next)}
    </>
  );
}

const useSiblingNavFrom = (item: DisplayTab | null, siblings: ViewerSiblingsState): ViewerNav | null => {
  const t = useT();
  const { items, index, sets } = siblings;
  const grouped = sets.length > 1;
  return useMemo(() => {
    if (!item || index === -1 || items.length < 2) return null;
    const previous = items[index - 1];
    const next = items[index + 1];
    return {
      canPrevious: Boolean(previous),
      canNext: Boolean(next),
      previous: () => previous && showSibling(item.id, previous),
      next: () => next && showSibling(item.id, next),
      previousLabel: t("common.previous"),
      nextLabel: t("common.next"),
      sets: grouped,
    };
  }, [grouped, index, item, items, t]);
};

const STEP_CHORDS = ["ArrowLeft", "ArrowRight", "shift+ArrowLeft", "shift+ArrowRight"];
const STAGE_CHORDS = ["Escape", ...STEP_CHORDS];

const IMMEDIATE_KINDS: ReadonlySet<DisplayTab["kind"]> = new Set(["image", "video", "audio"]);

const itemMenu = (id: string, at: { x: number; y: number }, windowId?: string) => {
  const menu = viewerItems.menu(id);
  if (menu) addContextMenu({ ...at, window: windowId }, menu, { claims: viewerItems.get(id).actions?.copy ? ["image"] : [] });
};

const ViewerBody = memo(function ViewerBody({ item, surface, active }: { item: DisplayTab; surface: ViewerSurface; active: boolean }) {
  useLayoutEffect(() => () => viewerItems.setMenu(item.id, null), [item.id]);
  return (
    <RetainedSurface id={`file-viewer-item-${surface === DOCKED ? "docked" : "window"}-${item.id}`} active={active} layered instant>
      <ViewerSurfaceContext value={surface}>
        <ViewerItemContext value={item.id}>
          <ObjectSizeContext value={item.id}>
            <DeferredDisplayContent render={item.render} immediate={IMMEDIATE_KINDS.has(item.kind)} />
          </ObjectSizeContext>
        </ViewerItemContext>
      </ViewerSurfaceContext>
    </RetainedSurface>
  );
});

const ViewerMain = memo(function ViewerMain({ item, bodies, wide, idBase, visible = true, bare = false, arrows = true }: { item: DisplayTab | null; bodies: readonly PlacedBody[]; wide: boolean; idBase: string; visible?: boolean; bare?: boolean; arrows?: boolean }) {
  const { nav: bodyNav } = useViewerItem(item?.id ?? null);
  const siblings = useViewerSiblings(item?.id ?? "", item?.kind ?? "text");
  const siblingNav = useSiblingNavFrom(item, siblings);
  return (
    <row grow={1} minW={0} minH={0}>
      {item && wide && !bare ? <ViewerStrip item={item} vertical visible={visible} siblings={siblings} /> : null}
      <col grow={1} minW={0} minH={0}>
        <col id={`${idBase}-body`} grow={1} minW={0} minH={0} clip={0} hoverGroup>
          {bodies.map((body) => (
            <ViewerBody key={body.item.id} {...body} />
          ))}
          {arrows ? <EdgeArrows nav={bodyNav ?? siblingNav} idBase={idBase} /> : null}
        </col>
        {item && !wide && !bare ? <ViewerStrip item={item} vertical={false} visible={visible} siblings={siblings} /> : null}
      </col>
    </row>
  );
});

type ResizeEdge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
const RESIZE_EDGES: ResizeEdge[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
type DragEvent = { phase: string; dx: number; dy: number; x: number; y: number };

const edgeBox = (edge: ResizeEdge) => {
  switch (edge) {
    case "n":
      return { absolute: { left: 12, right: 12, top: -3 }, h: 8 };
    case "s":
      return { absolute: { left: 12, right: 12, bottom: -3 }, h: 8 };
    case "e":
      return { absolute: { top: 12, bottom: 12, right: -3 }, w: 8 };
    case "w":
      return { absolute: { top: 12, bottom: 12, left: -3 }, w: 8 };
    case "ne":
      return { absolute: { top: 0, right: 0 }, w: 14, h: 14 };
    case "nw":
      return { absolute: { top: 0, left: 0 }, w: 14, h: 14 };
    case "se":
      return { absolute: { bottom: 0, right: 0 }, w: 14, h: 14 };
    case "sw":
      return { absolute: { bottom: 0, left: 0 }, w: 14, h: 14 };
  }
};

const resized = (edge: ResizeEdge, start: FileViewerRect, dx: number, dy: number): FileViewerRect => {
  let { x, y, width, height } = start;
  if (edge.includes("e")) width = start.width + dx;
  if (edge.includes("s")) height = start.height + dy;
  if (edge.includes("w")) {
    width = Math.max(FLOAT_MIN_WIDTH, start.width - dx);
    x = start.x + (start.width - width);
  }
  if (edge.includes("n")) {
    height = Math.max(FLOAT_MIN_HEIGHT, start.height - dy);
    y = start.y + (start.height - height);
  }
  return { x, y, width, height };
};

/** The stage's own size, measured: what Apps, places and objects are laid out in (window globals can disagree in a preview). */
let stageBox: { w: number; h: number } | null = null;
const stageBoxListeners = new Set<() => void>();
const noteStageBox = (r: { w: number; h: number }) => {
  if (stageBox && Math.round(stageBox.w) === Math.round(r.w) && Math.round(stageBox.h) === Math.round(r.h)) return;
  stageBox = { w: r.w, h: r.h };
  for (const listener of stageBoxListeners) listener();
};
/** `pane`: beside the chat, 0 when things open over it. `pull`: how far a drag has pushed it off to the right, at its minimum width. */
type StageGeometry = Geometry & { pane: number; pull: number; paneTop: number };
const useStageGeometry = (): StageGeometry => {
  const geo = useGeometry();
  // A look with its own full-width header still owns the band above both columns.
  const paneTop = useLook()?.layout?.topBar ? geo.topbar + 4 : HYBRID_INSET;
  const box = useSyncExternalStore(
    (listener) => {
      stageBoxListeners.add(listener);
      return () => stageBoxListeners.delete(listener);
    },
    () => stageBox,
    () => null,
  );
  const { chatW, pull } = useSplit();
  return useMemo(() => {
    const placed = box && box.w > 0 && box.h > 0 ? { ...geo, viewportWidth: box.w, viewportHeight: box.h, floor: Math.min(geo.floor, box.h) } : geo;
    const pane = paneWidth(placed.viewportWidth, chatW);
    return { ...placed, pane, paneTop, pull: pane > 0 ? pull : 0 };
  }, [box, chatW, geo, paneTop, pull]);
};

/** What the pane takes of the window's right. The chat ends here: read from the split itself, so both sides move in one commit. */
export const useSidePane = (): { width: number; chatW: number | null } => {
  const geo = useStageGeometry();
  const beside = usePageValue((p) => p.sidePane > 0);
  const width = beside ? paneShown(geo) : 0;
  return { width, chatW: width > 0 ? geo.viewportWidth - width : null };
};

/** What shows of the pane around whatever is open in it (above and below it, beside it, around its pill): empty space, like the chat's. */
function PaneGround() {
  const geo = useStageGeometry();
  const beside = usePageValue((p) => p.sidePane > 0);
  if (!beside || geo.pane === 0) return null;
  return <box id="side-pane-ground" enter="none" exit="none" instant absolute={{ left: geo.viewportWidth - geo.pane + geo.pull, top: 0, right: 0, bottom: 0 }} onContextMenu={toggleFromEmptySpace} />;
}

/** The edge of whatever is beside the chat: the one place its width is set, the same for Apps, places, files and Views. */
function StageSplit() {
  const geo = useStageGeometry();
  const beside = usePageValue((p) => p.sidePane > 0);
  if (!beside || geo.pane === 0) return null;
  const frame = hybridFrame(geo, true);
  return <SplitHandle windowW={geo.viewportWidth} edge={frame.x - 3} top={frame.y} height={frame.height} />;
}

const StageMeasure = () => <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} inert a11yHidden onLayout={noteStageBox} />;

/** Whether a viewer item is one of the account's Apps (its index entry says so, or it is the App this install came with). */
function useAppTabTest(): (tab: DisplayTab | null) => boolean {
  const views = useIndexedViews().value;
  const catalog = useCatalogLaunch();
  const apps = useMemo(() => new Set((views ?? []).filter((v) => viewKindOf(v) === "app").map((v) => v.filePath)), [views]);
  return useCallback(
    (tab: DisplayTab | null) => {
      if (!tab || tab.payload?.kind !== "canvas-html") return false;
      const path = tab.payload.filePath;
      return apps.has(path) || (catalog ? catalog.filePath === path : false);
    },
    [apps, catalog],
  );
}

const PILL_ROOM = OBJECT_PILL_GAP + OBJECT_PILL_H + 6;
const MEDIA_FRAMELESS: ReadonlySet<DisplayTab["kind"]> = new Set(["image", "video"]);

/* Apps, places, files and Views: beside the chat while the window has room for both, else over it. */
const HYBRID_INSET = 16;

/** What the pane takes from the chat. Pushed all the way out it still counts as open, so its edge stays in the hand. */
const paneShown = (geo: StageGeometry): number => (geo.pane > 0 ? Math.max(1, geo.pane - geo.pull) : 0);

/** frame for an App, a place or a View: that pane, or everything above the composer. `pill` keeps room under it for the action pill. */
const hybridFrame = (geo: StageGeometry, pill: boolean): FileViewerRect => {
  const { pane } = geo;
  const room = pill ? PILL_ROOM : 0;
  if (pane > 0) {
    const y = geo.paneTop;
    return { x: geo.viewportWidth - pane + 4 + geo.pull, y, width: pane - 4 - 24, height: Math.round(geo.viewportHeight - y - (pill ? OBJECT_PILL_H + 2 * OBJECT_PILL_GAP : HYBRID_INSET)) };
  }
  return { x: HYBRID_INSET, y: HYBRID_INSET, width: geo.viewportWidth - HYBRID_INSET * 2, height: Math.round(geo.floor - HYBRID_INSET - room) };
};

/* Narrow window: an App floats over the chat at the size the user last dragged it to, or fills Stella. */
type HybridAppState = { rect: FileViewerRect | null; full: boolean };
let hybridApp: HybridAppState = { rect: null, full: false };
const hybridAppListeners = new Set<() => void>();
const setHybridApp = (next: Partial<HybridAppState>) => {
  hybridApp = { ...hybridApp, ...next };
  for (const listener of hybridAppListeners) listener();
};
const subscribeHybridApp = (listener: () => void) => {
  hybridAppListeners.add(listener);
  return () => hybridAppListeners.delete(listener);
};
const readHybridApp = () => hybridApp;

/** A dragged size kept inside what the window allows now (and never below a usable App). */
const clampInto = (r: FileViewerRect, b: FileViewerRect, minW = FLOAT_MIN_WIDTH, minH = FLOAT_MIN_HEIGHT): FileViewerRect => {
  const width = Math.round(Math.min(Math.max(r.width, minW), b.width));
  const height = Math.round(Math.min(Math.max(r.height, minH), b.height));
  return { x: Math.round(Math.min(Math.max(r.x, b.x), b.x + b.width - width)), y: Math.round(Math.min(Math.max(r.y, b.y), b.y + b.height - height)), width, height };
};

const MOVE_SLOP = 4;
/** A pill drag starts only once the pointer has really moved, so a click on one of its controls never nudges the object. */
function useSlopDrag(handler: (d: DragEvent) => void): (d: DragEvent) => void {
  const armed = useRef<boolean | null>(null);
  return (d: DragEvent) => {
    const ended = d.phase === "end" || d.phase === "cancel";
    if (d.phase === "start") {
      armed.current = false;
      return;
    }
    if (armed.current === null) return;
    if (!armed.current) {
      if (ended || Math.hypot(d.dx, d.dy) < MOVE_SLOP) {
        if (ended) armed.current = null;
        return;
      }
      armed.current = true;
      handler({ ...d, phase: "start" });
    }
    handler(d);
    if (ended) armed.current = null;
  };
}

type HybridAppFrame = {
  rect: FileViewerRect;
  full: boolean;
  /** Beside the chat (0 = over it, or full). */
  pane: number;
  /** Over the chat, where it can be dragged smaller. */
  floating: boolean;
  dragging: boolean;
  toggleFull: () => void;
  edges: ReactNode;
  /** Dragging the pill moves the frame (and the pill with it) while it floats over the chat. */
  onMove?: (d: DragEvent) => void;
  /** What the window should do while it shows. */
  page: Partial<PageState>;
};

const toggleHybridAppFull = () => setHybridApp({ full: !hybridApp.full });

/** App frame (Apps and places share it): beside the chat, floating over it, or filling Stella. */
function useHybridAppFrame(geo: StageGeometry, idBase: string): HybridAppFrame {
  const state = useSyncExternalStore(subscribeHybridApp, readHybridApp, readHybridApp);
  const [live, setLive] = useState<FileViewerRect | null>(null);
  const gesture = useRef<FileViewerRect | null>(null);
  const full = state.full;
  const pane = full ? 0 : geo.pane;
  const bounds = hybridFrame(geo, true);
  const floating = !full && pane === 0;
  const rect: FileViewerRect = full
    ? { x: 0, y: 0, width: Math.round(geo.viewportWidth), height: Math.round(geo.viewportHeight) }
    : !floating
      ? bounds
      : (live ?? (state.rect ? clampInto(state.rect, bounds) : bounds));
  const onResize = (edge: ResizeEdge) => (d: DragEvent) => {
    if (d.phase === "start") {
      gesture.current = rect;
      setLive(rect);
      return;
    }
    const start = gesture.current;
    if (!start) return;
    const next = clampInto(resized(edge, start, d.dx, d.dy), bounds);
    if (d.phase === "end" || d.phase === "cancel") {
      gesture.current = null;
      setLive(null);
      setHybridApp({ rect: next });
      return;
    }
    setLive(next);
  };
  const onMove = useSlopDrag((d: DragEvent) => {
    if (d.phase === "start") {
      gesture.current = rect;
      setLive(rect);
      return;
    }
    const start = gesture.current;
    if (!start) return;
    const next = clampInto({ ...start, x: start.x + d.dx, y: start.y + d.dy }, bounds, 0, 0);
    if (d.phase === "end" || d.phase === "cancel") {
      gesture.current = null;
      setLive(null);
      setHybridApp({ rect: next });
      return;
    }
    setLive(next);
  });
  const edges = floating
    ? RESIZE_EDGES.map((edge) => (
        <box key={edge} id={`${idBase}-resize-${edge}`} {...edgeBox(edge)} cursor={edge === "n" || edge === "s" ? "nsResize" : edge === "e" || edge === "w" ? "ewResize" : edge === "ne" || edge === "sw" ? "neswResize" : "nwseResize"} onDrag={onResize(edge)} />
      ))
    : null;
  return {
    rect,
    full,
    pane,
    floating,
    dragging: live !== null,
    toggleFull: toggleHybridAppFull,
    edges,
    onMove: floating ? onMove : undefined,
    page: full
      ? { active: true, app: true }
      : floating
        ? { active: true, app: true, overlay: true, clearTop: rect.y >= geo.topbar }
        : { active: false, app: true, sidePane: paneShown(geo) },
  };
}

/* Narrow window: where each file or View was dragged or sized to (until Stella restarts). */
const hybridObjects = new Map<string, FileViewerRect>();
let hybridObjectsRev = 0;
const hybridObjectListeners = new Set<() => void>();
const setHybridObject = (id: string, rect: FileViewerRect) => {
  hybridObjects.set(id, rect);
  hybridObjectsRev += 1;
  for (const listener of hybridObjectListeners) listener();
};
const subscribeHybridObjects = (listener: () => void) => {
  hybridObjectListeners.add(listener);
  return () => hybridObjectListeners.delete(listener);
};
const readHybridObjectsRev = () => hybridObjectsRev;

const OBJECT_MIN = 120;

/** A picture or video keeps its shape: the side the edge moves leads, the other follows, inside the bounds. */
const withAspect = (r: FileViewerRect, start: FileViewerRect, edge: ResizeEdge | null, aspect: number, b: FileViewerRect): FileViewerRect => {
  let width = r.width;
  let height = r.height;
  if (edge === "n" || edge === "s") width = height * aspect;
  else height = width / aspect;
  const down = Math.min(1, b.width / width, b.height / height);
  width *= down;
  height *= down;
  const up = Math.max(1, OBJECT_MIN / width, OBJECT_MIN / height);
  if (width * up <= b.width && height * up <= b.height) {
    width *= up;
    height *= up;
  }
  const x = edge?.includes("w") ? start.x + start.width - width : edge === "n" || edge === "s" ? start.x + (start.width - width) / 2 : start.x;
  const y = edge?.includes("n") ? start.y + start.height - height : start.y;
  return clampInto({ x, y, width, height }, b, 0, 0);
};

/** Where a file or View may be moved and sized over the chat: below the top bar, above the pill's room. */
const hybridObjectBounds = (geo: Geometry): FileViewerRect => {
  const y = geo.topbar + 10;
  return { x: 24, y, width: geo.viewportWidth - 48, height: Math.round(geo.floor - y - PILL_ROOM) };
};

type HybridObjectFrame = { rect: FileViewerRect; edges: ReactNode; onMove?: (d: DragEvent) => void };

/** file or View over the chat: frameless, at the size and place the user gave it (edges, corners, the pill). */
function useHybridObjectFrame(geo: Geometry, item: DisplayTab | null, base: FileViewerRect, aspect: number | null, enabled: boolean, idBase: string): HybridObjectFrame {
  useSyncExternalStore(subscribeHybridObjects, readHybridObjectsRev, readHybridObjectsRev);
  const [live, setLive] = useState<FileViewerRect | null>(null);
  const gesture = useRef<FileViewerRect | null>(null);
  const bounds = hybridObjectBounds(geo);
  const stored = item ? hybridObjects.get(item.id) : undefined;
  const fitted = stored ? (aspect ? withAspect(stored, stored, null, aspect, bounds) : clampInto(stored, bounds, OBJECT_MIN, OBJECT_MIN)) : base;
  const rect = enabled ? (live ?? fitted) : base;
  const id = item?.id ?? null;
  const gestureOf = (step: (start: FileViewerRect, d: DragEvent) => FileViewerRect) => (d: DragEvent) => {
    if (d.phase === "start") {
      gesture.current = rect;
      setLive(rect);
      return;
    }
    const start = gesture.current;
    if (!start) return;
    const next = step(start, d);
    if (d.phase === "end" || d.phase === "cancel") {
      gesture.current = null;
      setLive(null);
      if (id) setHybridObject(id, next);
      return;
    }
    setLive(next);
  };
  const onResize = (edge: ResizeEdge) =>
    gestureOf((start, d) => {
      const next = resized(edge, start, d.dx, d.dy);
      return aspect ? withAspect(next, start, edge, aspect, bounds) : clampInto(next, bounds, OBJECT_MIN, OBJECT_MIN);
    });
  const onMove = useSlopDrag(gestureOf((start, d) => clampInto({ ...start, x: start.x + d.dx, y: start.y + d.dy }, bounds, 0, 0)));
  const edges = enabled
    ? RESIZE_EDGES.map((edge) => (
        <box key={edge} id={`${idBase}-resize-${edge}`} {...edgeBox(edge)} cursor={edge === "n" || edge === "s" ? "nsResize" : edge === "e" || edge === "w" ? "ewResize" : edge === "ne" || edge === "sw" ? "neswResize" : "nwseResize"} onDrag={onResize(edge)} />
      ))
    : null;
  return { rect, edges, onMove: enabled ? onMove : undefined };
}

/** Where a file or View may sit: the pane beside the chat, or over the chat a little wider than the composer. */
const objectArea = (geo: StageGeometry): FileViewerRect => {
  if (geo.pane > 0) return hybridFrame(geo, true);
  const top = geo.topbar + 10;
  // Between the window less its margins and the composer's width and a little.
  const wide = geo.viewportWidth - 56;
  const near = Math.min(geo.viewportWidth - 48, (geo.composer?.width ?? 760) + 80);
  const width = Math.round((wide + near) / 2);
  const centre = geo.composer ? geo.composer.left + geo.composer.width / 2 : geo.viewportWidth / 2;
  const x = Math.round(Math.min(Math.max(centre - width / 2, 24), geo.viewportWidth - 24 - width));
  return { x, y: top, width, height: geo.floor - top - PILL_ROOM };
};

/** The object's own rectangle: a picture or video at its shape, a sound as a strip, anything else as a page. */
const objectRect = (area: FileViewerRect, kind: DisplayTab["kind"], natural: { w: number; h: number } | null, fill = false): FileViewerRect => {
  let w: number;
  let h: number;
  if (fill) {
    w = area.width;
    h = area.height;
  } else if (kind === "image" || kind === "video") {
    const n = natural ?? (kind === "video" ? { w: 1600, h: 900 } : { w: 1200, h: 900 });
    const scale = Math.min(area.width / n.w, area.height / n.h, kind === "image" && natural ? Math.max(1, 240 / Math.min(n.w, n.h)) : 1);
    w = n.w * scale;
    h = n.h * scale;
  } else if (kind === "audio") {
    w = Math.min(area.width, 560);
    h = Math.min(area.height, 132);
  } else {
    w = Math.min(area.width, 880);
    h = area.height;
  }
  return { x: Math.round(area.x + (area.width - w) / 2), y: Math.round(area.y + (area.height - h) / 2), width: Math.round(w), height: Math.round(h) };
};

function DockedViewer({ item: docked, carried, bodies }: { item: DisplayTab | null; carried: DisplayTab | null; bodies: readonly PlacedBody[] }) {
  const item = docked ?? carried;
  const last = useRef(item);
  if (item) last.current = item;
  const framed = item ?? last.current;
  const t = useTokens();
  const l = stageLook(t);
  const isApp = useAppTabTest();
  // An App opens like a place (useHybridAppFrame); a file or a View is the object itself, with its pill under it.
  const appOpen = framed ? isApp(framed) : false;
  const hidden = !item || !docked;
  const natural = useObjectSize(framed?.id ?? null);
  const sgeo = useStageGeometry();
  const area = objectArea(sgeo);
  // A View is a page of its own: it takes the whole room the object may have.
  const objRect = framed ? objectRect(area, framed.kind, natural, isStellaView(framed)) : area;
  const pane = paneShown(sgeo);
  // Over the chat a file or View can be moved (by its pill) and sized (by its edges); beside it, it stays put.
  const objectFloats = pane === 0 && !appOpen && !hidden;
  const shape = framed && (framed.kind === "image" || framed.kind === "video") && natural && natural.h > 0 ? natural.w / natural.h : null;
  const objFrame = useHybridObjectFrame(sgeo, framed, objRect, shape, objectFloats, "file-viewer-docked");
  const appFrame = useHybridAppFrame(sgeo, "file-viewer-docked");
  const appPageKey = JSON.stringify(appFrame.page);
  const siblings = useViewerSiblings(framed?.id ?? "", framed?.kind ?? "text");
  const siblingNav = useSiblingNavFrom(framed, siblings);
  const { nav: bodyNav } = useViewerItem(framed?.id ?? null);

  useEffect(() => {
    setViewerWindowBackground(t.c.background);
  }, [t.c.background]);

  useLayoutEffect(() => {
    if (hidden) {
      reportPage("viewer", null);
      return;
    }
    // Beside the chat while there is room (the chat keeps its width); otherwise an App takes the window above the composer.
    reportPage("viewer", appOpen ? appFrame.page : { active: false, sidePane: pane, app: false });
    // appFrame.page is new each render; its key says when it changed.
  }, [hidden, appOpen, pane, appPageKey]);
  useEffect(() => () => reportPage("viewer", null), []);

  const framedId = framed?.id ?? null;
  const close = useCallback(() => {
    if (!framedId) return;
    if (hybridApp.full) setHybridApp({ full: false });
    minimizedTray.closeItem(framedId);
  }, [framedId]);
  const frameless = framed ? MEDIA_FRAMELESS.has(framed.kind) : false;
  const rect = appOpen ? appFrame.rect : objFrame.rect;
  // An App keeps a window's edge (no strip, no title bar), so it reads as placed, not cut off; filling Stella it has none.
  const edgeless = appOpen && appFrame.full;
  return (
    <>
      <col
        id="file-viewer-docked"
        noWindowDrag
        role="dialog"
        label={item?.title}
        absolute={{ left: rect.x, top: rect.y }}
        w={rect.width}
        h={rect.height}
        opacity={item ? 1 : 0}
        fill={frameless ? undefined : t.c.background}
        border={edgeless || frameless ? undefined : l.edge}
        shadows={edgeless ? undefined : t.shadow.overlay}
        radius={edgeless ? 0 : OBJECT_RADIUS}
        hidden={hidden}
        inert={hidden}
        // The frame lands in one step: an App's page is a native view that follows the frame's final rect, so a frame
        // still springing to it would leave the page at its old size, spilling over the composer for a moment.
        instant
        onContextMenu={item ? (at) => itemMenu(item.id, at) : undefined}
      >
        <col grow={1} minH={0} minW={0} clip={edgeless ? 0 : OBJECT_RADIUS}>
          <ObjectFrameContext value={frameless}>
            <ViewerMain item={framed} bodies={bodies} wide={false} idBase="file-viewer-docked" visible={!hidden} bare arrows={false} />
          </ObjectFrameContext>
        </col>
        {appOpen && !hidden ? appFrame.edges : null}
        {objectFloats ? objFrame.edges : null}
      </col>
      {!hidden && framed ? (
        <ObjectChrome
          item={framed}
          rect={rect}
          onClose={close}
          nav={appOpen ? null : (bodyNav ?? siblingNav)}
          full={appOpen ? appFrame.full : undefined}
          onToggleFull={appOpen ? appFrame.toggleFull : undefined}
          onMove={appOpen ? appFrame.onMove : objFrame.onMove}
        />
      ) : null}
    </>
  );
}
function DetachedViewerFrame({ name, item, bodies }: { name: string; item: DisplayTab; bodies: readonly PlacedBody[] }) {
  const t = useTokens();
  const windows = useHostWindows();
  const snapshot = windows.find((w) => w.frameName === name);
  if (!snapshot) return null;
  return stella.windowPortal(
    <HostWindow window={{ ...snapshot, title: item.title }} chrome={{ titlebar: 40, trafficLights: window.desktop?.platform === "darwin" ? [13, 13] : undefined, dark: t.dark }}>
      <DetachedViewerBody name={name} item={item} bodies={bodies} engineId={snapshot.engineId} />
    </HostWindow>,
    name,
  );
}

const DetachedViewerBody = memo(function DetachedViewerBody({ name, item, bodies, engineId }: { name: string; item: DisplayTab; bodies: readonly PlacedBody[]; engineId: string }) {
  const t = useTokens();
  const [band, setBand] = useState(() => widthBand(stella.host?.windows.snapshot().find((w) => w.frameName === name)?.bounds.width ?? 800));
  const dock = () => {
    window.desktop?.window?.show?.();
    flushSync(() => fileViewer.dock(name));
  };
  return (
    <col
      id="file-viewer-window"
      role="dialog"
      label={item.title}
      w="full"
      h="full"
      fill={t.c.background}
      keys={STEP_CHORDS}
      onKey={(k) => stepViewer(k.chord, item.id)}
      onSize={(r) => setBand(widthBand(r.w))}
      onContextMenu={(at) => itemMenu(item.id, at, engineId)}
    >
      <ViewerHeader item={item} placement="window" narrow={band === "narrow"} onDetach={null} onClose={() => fileViewer.closeDetached(name)} onDock={dock} />
      <ViewerMain item={item} bodies={bodies} wide={band === "wide"} idBase="file-viewer-window" />
    </col>
  );
});

type PlacedBody = { item: DisplayTab; surface: ViewerSurface; active: boolean };

const NO_IDS: readonly string[] = [];

const MAX_WARM_VIEWERS = 8;
const MAX_WARM_STELLA_APPS = 6;
const MAX_WARM_FRAMES = 3;
const MAX_WARM_PDFS = 1;
const MAX_WARM_IMAGES = 2;
const PREVIEW_CLOSE_GRACE_MS = 1_500;
const MAX_WARM_MEDIA = 2;

const isStellaView = (tab: DisplayTab): boolean => tab.payload?.kind === "canvas-html" && isViewPath(tab.payload.filePath);

const isWarmableStellaView = (tab: DisplayTab): boolean => {
  if (!isStellaView(tab) || tab.payload?.kind !== "canvas-html") return false;
  const rawPath = tab.payload.filePath;
  const resolvedPath = readIndexedViewAlias(rawPath)?.filePath ?? rawPath;
  const snapshot = globalThis.stella.views?.snapshot(resolvedPath) ?? globalThis.stella.views?.snapshot(rawPath) ?? null;
  if (!snapshot || snapshot.status === "failed") return false;
  if (snapshot.game !== undefined || snapshot.runeGameBundle !== undefined) return false;
  if (typeof snapshot.html === "string" && htmlViewBundle(snapshot.html) !== null) return false;
  return true;
};

const warmBucketOf = (tab: DisplayTab): "skip" | "stella-app" | "frame" | "pdf" | "image" | "media" | "light" => {
  if (isStellaView(tab)) return isWarmableStellaView(tab) ? "stella-app" : "skip";
  switch (tab.kind) {
    case "trash":
      return "skip";
    case "canvas":
    case "url":
    case "office-document":
    case "office-spreadsheet":
    case "office-slides":
      return "frame";
    case "pdf":
      return "pdf";
    case "image":
      return "image";
    case "video":
    case "audio":
      return "media";
    default:
      return "light";
  }
};

const sameIdList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((id, index) => id === b[index]);

const sameBodiesList = (a: readonly PlacedBody[] | undefined, b: readonly PlacedBody[]): boolean =>
  Boolean(
    a &&
      a.length === b.length &&
      a.every((entry, i) => entry.item === b[i]!.item && entry.surface === b[i]!.surface && entry.active === b[i]!.active),
  );

const trimWarmPool = (recent: readonly string[], keepPreviewsWarm: boolean, trayIds: ReadonlySet<string>, tabOf: (id: string) => DisplayTab | null): readonly string[] => {
  const kept: string[] = [];
  let warmCount = 0;
  let stellaApps = 0;
  let frames = 0;
  let pdfs = 0;
  let images = 0;
  let media = 0;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const id = recent[i]!;
    const tab = tabOf(id);
    if (!tab) continue;
    if (trayIds.has(id)) {
      kept.push(id);
      continue;
    }
    if (isStellaView(tab)) {
      if (isWarmableStellaView(tab) && stellaApps < MAX_WARM_STELLA_APPS) {
        kept.push(id);
        stellaApps += 1;
      }
      continue;
    }
    if (!keepPreviewsWarm) continue;
    const bucket = warmBucketOf(tab);
    if (bucket === "skip" || warmCount >= MAX_WARM_VIEWERS) continue;
    if (bucket === "frame" && frames >= MAX_WARM_FRAMES) continue;
    if (bucket === "pdf" && pdfs >= MAX_WARM_PDFS) continue;
    if (bucket === "image" && images >= MAX_WARM_IMAGES) continue;
    if (bucket === "media" && media >= MAX_WARM_MEDIA) continue;
    kept.push(id);
    warmCount += 1;
    if (bucket === "frame") frames += 1;
    else if (bucket === "pdf") pdfs += 1;
    else if (bucket === "image") images += 1;
    else if (bucket === "media") media += 1;
  }
  kept.reverse();
  return kept;
};

const useKeptIds = (fileId: string | null, detached: readonly { name: string; fileId: string }[], tabById: ReadonlyMap<string, DisplayTab>): readonly string[] => {
  const [recent, setRecent] = useState(NO_IDS);
  const browsing = fileId !== null;
  const [previewGrace, setPreviewGrace] = useState(browsing);
  useEffect(() => {
    if (browsing) {
      setPreviewGrace(true);
      return;
    }
    if (!previewGrace) return;
    const timer = setTimeout(() => setPreviewGrace(false), PREVIEW_CLOSE_GRACE_MS);
    return () => clearTimeout(timer);
  }, [browsing, previewGrace]);
  const prevDetachedRef = useRef<readonly string[]>(NO_IDS);
  const { items: trayItems } = useMinimizedTray();
  const trayIds = useMemo(() => new Set(trayItems.filter((entry) => entry.kind === "viewer").map((entry) => entry.id)), [trayItems]);
  const detachedIds = useMemo(() => new Set(detached.map((viewer) => viewer.fileId)), [detached]);
  const closedDetached = new Set<string>();
  for (const prevId of prevDetachedRef.current) {
    if (!detachedIds.has(prevId) && prevId !== fileId) closedDetached.add(prevId);
  }
  prevDetachedRef.current = detached.map((viewer) => viewer.fileId);
  let next = recent.filter((id) => tabById.has(id) && !closedDetached.has(id));
  if (fileId && tabById.has(fileId)) next = [...next.filter((id) => id !== fileId), fileId];
  const trimmed = trimWarmPool(next, browsing || previewGrace, trayIds, (id) => tabById.get(id) ?? null);
  if (!sameIdList(trimmed, recent)) setRecent(trimmed);
  return trimmed;
};

function Viewers({ hiddenForExclusiveTab }: { hiddenForExclusiveTab: boolean }) {
  const { fileId, mode, detached } = useFileViewerActive();
  const { tabs } = useDisplayTabList();
  const tearing = useSyncExternalStore(viewerTear.subscribe, viewerTear.get);
  const tabById = useMemo(() => new Map(tabs.map((tab) => [tab.id, tab] as const)), [tabs]);
  const kept = useKeptIds(fileId ?? tearing, detached, tabById);
  const item = fileId ? (tabById.get(fileId) ?? null) : null;
  const dockedVisible = Boolean(item) && (mode === "stage" || !hiddenForExclusiveTab);

  useEffect(() => {
    void reopenViewerWindows();
  }, []);

  useEffect(() => {
    if (fileId && !item) fileViewer.close();
    for (const viewer of detached) {
      if (!tabById.has(viewer.fileId)) fileViewer.closeDetached(viewer.name);
    }
  }, [detached, fileId, item, tabById]);

  const prevBodiesRef = useRef(new Map<ViewerSurface, readonly PlacedBody[]>());
  const { dockedBodies, detachedBodiesByName } = useMemo(() => {
    const detachedItemIds = new Set<string>();
    const nextDetachedByName = new Map<string, readonly PlacedBody[]>();
    for (const viewer of detached) {
      const shown = tabById.get(viewer.fileId);
      if (!shown) continue;
      detachedItemIds.add(shown.id);
      const list: PlacedBody[] = [{ item: shown, surface: viewer.name, active: true }];
      const prev = prevBodiesRef.current.get(viewer.name);
      nextDetachedByName.set(viewer.name, sameBodiesList(prev, list) ? prev! : list);
    }
    const rawDocked: PlacedBody[] = [];
    const seenDocked = new Set<string>();
    const pushDocked = (id: string) => {
      if (seenDocked.has(id) || detachedItemIds.has(id)) return;
      const shown = tabById.get(id);
      if (!shown) return;
      seenDocked.add(id);
      rawDocked.push({ item: shown, surface: DOCKED, active: id === fileId && dockedVisible });
    };
    for (const id of kept) pushDocked(id);
    if (fileId) pushDocked(fileId);
    rawDocked.sort((a, b) => a.item.ord - b.item.ord);
    const prevDocked = prevBodiesRef.current.get(DOCKED);
    const stableDocked = sameBodiesList(prevDocked, rawDocked) ? prevDocked! : rawDocked;

    const nextCache = new Map<ViewerSurface, readonly PlacedBody[]>();
    nextCache.set(DOCKED, stableDocked);
    for (const [name, list] of nextDetachedByName) nextCache.set(name, list);
    prevBodiesRef.current = nextCache;
    return { dockedBodies: stableDocked, detachedBodiesByName: nextDetachedByName };
  }, [detached, dockedVisible, fileId, kept, tabById]);

  const carried = tearing && !item ? (tabById.get(tearing) ?? null) : null;
  const hasDocked = dockedBodies.length > 0 || Boolean(carried);

  return (
    <>
        {hasDocked ? <DockedViewer item={dockedVisible ? item : null} carried={carried} bodies={dockedBodies} /> : null}
        {detached.map(({ name, fileId: id }) => {
          const shown = tabById.get(id);
          const winBodies = detachedBodiesByName.get(name);
          return shown && winBodies && detachedWindows.has(name) ? (
            <ViewerSurfaceContext key={name} value={name}>
              <DetachedViewerFrame name={name} item={shown} bodies={winBodies} />
            </ViewerSurfaceContext>
          ) : null;
        })}
    </>
  );
}

const withViewerSelection = (prev: ChatContext | null, itemId: string, selection: ChatAppSelection | null): ChatContext | null => {
  const current = getComposerAppSelections(prev);
  const others = current.filter((entry) => entry.surface !== VIEWER_SELECTION_SURFACE || entry.anchor?.path !== itemId);
  return { ...(prev ?? { window: null }), appSelection: null, appSelections: selection ? [...others, selection] : others };
};

function useViewerChatAttachment(item: DisplayTab): { added: boolean; toggle: () => void } | null {
  const composer = useChatComposer();
  const { detail } = useViewerItem(item.id);
  const setChatContext = composer.setChatContext;
  const added = getComposerAppSelections(composer.chatContext).some((entry) => entry.surface === VIEWER_SELECTION_SURFACE && entry.anchor?.path === item.id);
  const toggle = useCallback(() => {
    if (added) {
      setChatContext((prev) => withViewerSelection(prev, item.id, null));
      return;
    }
    const label = detail ? `${item.title} · ${detail}` : item.title;
    const path = payloadPath(item.payload);
    setChatContext((prev) =>
      withViewerSelection(prev, item.id, {
        label,
        snapshot: [`The user attached this from Stella's viewer: ${label}.`, path ? `Location: ${path}` : null].filter(Boolean).join("\n"),
        bounds: { x: 0, y: 0, width: 0, height: 0 },
        surface: VIEWER_SELECTION_SURFACE,
        anchor: { kind: VIEWER_SELECTION_SURFACE, path: item.id },
      }),
    );
    composer.requestFocus?.();
  }, [added, composer, detail, item, setChatContext]);
  return { added, toggle };
}


export const WorkspaceStage = memo(
  forwardRef<WorkspaceStageHandle, { children?: ReactNode }>(function WorkspaceStage(_props, ref) {
    const panelOpen = useDisplayPanelOpen();
    const sidebarTabs = useSidebarOpenTabs();
    const activeTabId = useSidebarActiveTabId();
    const activeTab = sidebarTabs.find((tab) => tab.id === activeTabId) ?? null;
    const tabStageVisible = useTabStageVisible();
    const viewerOpen = useFileViewerOpen();
    const viewerStageOpen = useFileViewerStageOpen();
    const exclusiveTabShown = tabStageVisible && isExclusiveStageSection(activeTab?.kind);
    const stageVisible = tabStageVisible && (!viewerOpen || (exclusiveTabShown && !viewerStageOpen));

    useImperativeHandle(
      ref,
      () => ({
        open(rawPayload) {
          const next = normalizeDisplayPayload(rawPayload);
          if (next) openDisplayPayloadTab(next);
        },
        update(rawPayload, opts) {
          const next = normalizeDisplayPayload(rawPayload);
          if (next) addAgentDisplayPayload(next, { tab: opts?.tab ?? true });
        },
        close() {
          fileViewer.close();
          displayTabs.setPanelOpen(false);
        },
      }),
      [],
    );

    useEffect(() => {
      if (panelOpen && !activeTab) displayTabs.setPanelOpen(false);
    }, [activeTab, panelOpen]);

    useEffect(() => {
      if (stageVisible && activeTab?.unread) sidebarSections.activateTab(activeTab.id);
    }, [activeTab, stageVisible]);

    useGeometryTracking(tabStageVisible || viewerOpen);
    const viewerFrame = useLook()?.layout?.viewerFrame;
    const { isRTL } = useI18n();
    useLayoutEffect(() => {
      reportStageFrame(viewerFrame, isRTL);
      return () => reportStageFrame(undefined, false);
    }, [viewerFrame, isRTL]);

    useWindowKeys(STAGE_CHORDS, (e) => {
      const viewerState = fileViewer.getSnapshot();
      if (e.chord === "Escape") {
        if (hybridApp.full) {
          setHybridApp({ full: false });
          return;
        }
        if (getPage().app) {
          minimizedTray.minimizeActive();
          return;
        }
        if (viewerState.fileId) {
          minimizedTray.closeItem(viewerState.fileId);
          return;
        }
        if (!displayTabs.getLayoutSnapshot().panelOpen) return false;
        const openSection = sidebarSections.getActiveTab();
        if (openSection) minimizedTray.closeItem(sectionItemId(openSection.kind));
        else displayTabs.setPanelOpen(false);
        return;
      }
      if (!viewerState.fileId) return false;
      return stepViewer(e.chord, viewerState.fileId);
    });

    return (
      <>
        <StageMeasure />
        <PaneGround />
        <TabStage visible={stageVisible} activeTab={activeTab} />
        <Viewers hiddenForExclusiveTab={exclusiveTabShown} />
        <StageSplit />
      </>
    );
  }),
);

