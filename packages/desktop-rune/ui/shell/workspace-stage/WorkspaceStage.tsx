import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { type DisplayTabPayload, normalizeDisplayPayload } from "@stella/contracts/desktop/display-payload";
import { driveLinkTarget } from "@stella/contracts/cloud-world-paths";
import { DRIVE_TRASH_RETENTION_DAYS } from "@stella/contracts/backend/drive";
import { isViewPath } from "@stella/views/paths";
import { ViewKindMenuItem } from "../../apps/ViewKindMenuItem";
import type { ChatContext } from "@/shared/types/desktop";
import { useChatComposer } from "@/context/use-chat-runtime";
import { getComposerAppSelections } from "@/features/chat/composer-context";
import { detachedWindows } from "../../features/workspace-display/detached-windows";
import { DOCKED, fileViewer, isExclusiveStageSection, useFileViewer, useFileViewerActive, useFileViewerOpen, VIEWER_SELECTION_SURFACE, type FileViewerMode, type FileViewerRect, type ViewerSurface } from "@/features/workspace-display/file-viewer-store";
import { useViewerItem, viewerItems, type ViewerNav } from "@/features/workspace-display/viewer-items";
import { useTabStageVisible } from "@/features/workspace-display/tab-stage-visible";
import { addAgentDisplayPayload, openDisplayPayloadTab } from "@/features/workspace-display/open-payload";
import { sidebarSections, useSidebarActiveTabId, useSidebarOpenTabs, type SidebarTab } from "@/features/workspace-display/sidebar-sections";
import { displayTabs, useDisplayPanelOpen, useDisplayTabList, useHasDisplayTabs } from "@/features/workspace-display/tab-store";
import type { DisplayTab } from "@/features/workspace-display/types";
import { publicDriveLink, publicFileLink, publicPeerDriveLink } from "@/features/cloud/file-share-link";
import { deleteFromDrive } from "@/features/cloud/drive-trash";
import { canSaveDriveFile, saveDriveFileAs } from "@/features/cloud/drive-save";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { translateNow, useI18n, useT } from "@/shared/i18n";
import { fileMenu, linkMenu, type MenuBuilder, type MenuSection } from "@/platform/context-menu";
import { ViewerItemContext, ViewerSurfaceContext } from "@/shell/workspace-stage/viewer-item-context";
import { useLook } from "../../looks/seams";
import { clampFloatRect, defaultFloatRect, FLOAT_MIN_HEIGHT, FLOAT_MIN_WIDTH, reportStageFrame, stageBottom, useGeometry, useGeometryTracking, type Geometry } from "./viewer-geometry";
import { canDetachViewer, popOutViewer, reopenViewerWindows, setViewerWindowBackground } from "./viewer-windows";
import { showSibling, useViewerSiblings, type ViewerSiblingsState } from "@/shell/workspace-stage/viewer-siblings";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { useCanvasShare } from "@/features/canvas-share/canvas-share-context";
import { SharedLinksPopover, ShareTargetPopover } from "../display/canvas-tab/CanvasShareBar";
import { ViewHistoryButton, ViewUndoMenuItem } from "../../views/ViewHistory";
import { useViewerShare } from "./viewer-share";
import { ConfirmDialog, DropdownMenu, Icon, IconButton, Icons, ManualCopyField, MenuItem, MenuSeparator, RetainedSurface, withStroke, type IconData } from "../../kit";
import { look, mixOklch, useTokens, derive, type Tokens, fontSize, radius } from "../../theme";
import { useHostWindows, HostWindow } from "../../host/HostWindows";
import { TopInsetContext } from "../top-inset";
import { useWindowKeys } from "../window-keys";
import { addContextMenu } from "@/chat/context-menu";
import { SIDEBAR_SECTION_META } from "@/shell/sidebar-sections/section-meta";
import { SidebarSectionBody } from "../sidebar-sections/SidebarSectionBody";
import { DeferredDisplayContent } from "../sidebar-sections/DeferredDisplayContent";
import { ViewerStrip } from "./ViewerStrip";
import { stepViewer } from "./sibling-nav";
import { startViewerDrag, viewerTear, type HeldViewer } from "./viewer-drag";
import { minimizedTray, sectionItemId, useMinimizedTray } from "../dock/minimized-tray-store";

type ChatAppSelection = NonNullable<ChatContext["appSelections"]>[number];

export interface WorkspaceStageHandle {
  open(payload: DisplayTabPayload): void;
  update(payload: DisplayTabPayload, opts?: { tab?: boolean }): void;
  close(): void;
}

const STAGE_INSET = 20;
const STAGE_RADIUS = 14;
/** A stage-mode viewer is a card hanging below the glass top bar, 12px under the floating capsules (y=44 -> y=56). */
/** `@container file-viewer (min-width: 760px)`: the strip moves to the left edge and stands up. */
/** `@container file-viewer (min-width: 760px)`, against the viewer's content box (inside its 1px border). */
const WIDE_VIEWER = 760;
const NARROW_VIEWER = 460;
/** Which of the viewer's layouts a width gets: all a viewer's content reads of its width. */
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

/** The rect the stage (and a stage-mode viewer) fills, in the window. */
const stageInsets = (geo: Geometry) => ({ left: geo.left + STAGE_INSET, top: geo.topbar, right: geo.right + STAGE_INSET, bottom: stageBottom(geo) });

/** The same rect as a viewer rect. */
const stageRect = (geo: Geometry): FileViewerRect => ({
  x: geo.left + STAGE_INSET,
  y: geo.topbar,
  width: geo.viewportWidth - geo.left - geo.right - STAGE_INSET * 2,
  height: geo.viewportHeight - geo.topbar - stageBottom(geo),
});

const STAGE_SECTION_ICONS: Record<string, IconData> = {
  files: Icons.stella.Folder,
  apps: Icons.stella.AppWindowMac,
  browser: Icons.stella.Globe,
  schedule: Icons.stella.Clock,
  updates: Icons.stella.RotateCcw,
  email: Icons.stella.Mail,
  music: Icons.stella.Music,
  meetings: Icons.stella.AudioLines,
  takeover: Icons.stella.Lock,
};

/** The window behind a shown stage, up to its top, so the chat running under the glass top bar doesn't show around it. */
function StageBackdrop({ visible, geo }: { visible: boolean; geo: Geometry }) {
  const t = useTokens();
  return <box absolute={{ left: geo.left, top: geo.cover, right: geo.right, bottom: stageBottom(geo) }} fill={t.c.background} opacity={visible ? 1 : 0} motion={{ dur: visible ? 0.16 : 0.12 }} inert />;
}

function StageHeader({
  activeTab,
  stage,
  onDrag,
  onToggleMode,
}: {
  activeTab: SidebarTab | null;
  stage: boolean;
  onDrag: (d: DragEvent) => void;
  onToggleMode: () => void;
}) {
  const tk = useTokens();
  const title = activeTab ? SIDEBAR_SECTION_META[activeTab.kind]?.label ?? activeTab.kind : "Workspace";
  const icon = (activeTab && STAGE_SECTION_ICONS[activeTab.kind]) || Icons.stella.Folder;
  return (
    <row
      id="workspace-stage-header"
      h={40}
      shrink={false}
      align="center"
      gap={8}
      pl={14}
      pr={6}
      border={tk.c.borderWeak}
      borderSides={[0, 0, 1, 0]}
      cursor={stage ? undefined : "grab"}
      onDrag={onDrag}
      onDoublePress={onToggleMode}
    >
      <Icon icon={withStroke(icon, 1.65)} size={15} color={tk.c.textMuted} />
      <text {...look(fontSize.sm, 600)} color={tk.c.textStrong} nowrap truncate shrink minW={0}>
        {title}
      </text>
      <box grow={1} />
      <row gap={2} align="center" shrink={false} noWindowDrag>
        {activeTab ? (
          <IconButton noWindowDrag
            id="workspace-stage-minimize"
            label="Minimize"
            onPress={() => minimizedTray.minimizeSection(activeTab.kind, title)}
            icon={withStroke(Icons.stella.Minus, 1.85)}
          />
        ) : null}
        <IconButton noWindowDrag
          id="workspace-stage-mode"
          label={stage ? "Shrink to a floating window" : "Expand"}
          onPress={onToggleMode}
          icon={stage ? MinimizeIcon : withStroke(Icons.stella.Maximize2, 1.75)}
        />
        <IconButton noWindowDrag
          id="workspace-stage-close"
          label="Close"
          title="Close (Esc)"
          onPress={() => {
            if (activeTab) minimizedTray.closeItem(sectionItemId(activeTab.kind));
            else displayTabs.setPanelOpen(false);
          }}
          icon={withStroke(Icons.stella.X, 1.75)}
        />
      </row>
    </row>
  );
}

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

const defaultStageFloatRect = (geo: Geometry): FileViewerRect => {
  const availW = Math.max(FLOAT_MIN_WIDTH, geo.viewportWidth - 40);
  const availH = Math.max(FLOAT_MIN_HEIGHT, geo.floor - geo.topbar - 8);
  const width = Math.min(920, Math.round(availW * 0.72));
  const height = Math.min(660, Math.round(availH * 0.88));
  return clampFloatRect(
    {
      x: Math.round((geo.viewportWidth - width) / 2),
      y: Math.round(geo.topbar + Math.max(0, (availH - height) / 2)),
      width,
      height,
    },
    geo,
  );
};

const stageEdgeBox = (edge: ResizeEdge) => {
  switch (edge) {
    case "n":
      return { absolute: { left: 14, right: 14, top: -5 }, h: 10 };
    case "s":
      return { absolute: { left: 14, right: 14, bottom: -5 }, h: 10 };
    case "e":
      return { absolute: { top: 14, bottom: 14, right: -5 }, w: 10 };
    case "w":
      return { absolute: { top: 14, bottom: 14, left: -5 }, w: 10 };
    case "ne":
      return { absolute: { top: -4, right: -4 }, w: 16, h: 16 };
    case "nw":
      return { absolute: { top: -4, left: -4 }, w: 16, h: 16 };
    case "se":
      return { absolute: { bottom: -4, right: -4 }, w: 16, h: 16 };
    case "sw":
      return { absolute: { bottom: -4, left: -4 }, w: 16, h: 16 };
  }
};

function TabStage({ visible, activeTab }: { visible: boolean; activeTab: SidebarTab | null }) {
  const t = useTokens();
  const l = stageLook(t);
  const geo = useGeometry();
  const hidden = useDelayedHidden(visible, 120);
  const hasDisplayTabs = useHasDisplayTabs();
  const [opened, setOpened] = useState(visible);
  if ((visible || hasDisplayTabs) && !opened) setOpened(true);

  const [mode, setMode] = useState<FileViewerMode>("float");
  const [savedRect, setSavedRect] = useState<FileViewerRect | null>(null);
  const [live, setLive] = useState<FileViewerRect | null>(null);
  const resizeGesture = useRef<{ start: FileViewerRect; stage: boolean } | null>(null);
  const moveGesture = useRef<FileViewerRect | null>(null);
  const stage = mode === "stage";
  const floatRect = useMemo(() => clampFloatRect(savedRect ?? defaultStageFloatRect(geo), geo), [geo, savedRect]);
  const shown = live ?? floatRect;

  const toggleMode = useCallback(() => {
    setMode((m) => (m === "stage" ? "float" : "stage"));
  }, []);

  const onHeaderDrag = useCallback(
    (d: DragEvent) => {
      if (stage) return;
      if (d.phase === "start") {
        moveGesture.current = floatRect;
        setLive(floatRect);
        return;
      }
      const start = moveGesture.current;
      if (!start) return;
      const next = clampFloatRect({ ...start, x: start.x + d.dx, y: start.y + d.dy }, geo);
      if (d.phase === "end" || d.phase === "cancel") {
        moveGesture.current = null;
        setLive(null);
        setSavedRect(next);
        return;
      }
      setLive(next);
    },
    [floatRect, geo, stage],
  );

  const onResize = (edge: ResizeEdge) => (d: DragEvent) => {
    if (d.phase === "start") {
      const start = stage ? clampFloatRect(stageRect(geo), geo) : floatRect;
      resizeGesture.current = { start, stage };
      setLive(start);
      return;
    }
    const g = resizeGesture.current;
    if (!g) return;
    const ended = d.phase === "end" || d.phase === "cancel";
    if (g.stage && !ended) {
      if (Math.hypot(d.dx, d.dy) < RESIZE_SLOP) return;
      g.stage = false;
      setMode("float");
      setSavedRect(g.start);
    }
    const next = clampFloatRect(resized(edge, g.start, d.dx, d.dy), geo);
    if (ended) {
      resizeGesture.current = null;
      setLive(null);
      if (!g.stage) setSavedRect(next);
      return;
    }
    setLive(next);
  };

  const body = useMemo(() => (opened ? <SidebarSectionBody /> : null), [opened]);
  const rest = visible ? { opacity: 1, y: 0, scale: 1 } : { opacity: 0, y: 8, scale: 0.985 };
  const frame = stage
    ? { absolute: stageInsets(geo), ...rest }
    : { absolute: { left: shown.x, top: shown.y }, w: shown.width, h: shown.height, ...rest };

  return (
    <>
      {visible && stage ? <StageBackdrop visible geo={geo} /> : null}
      <col
        id="workspace-stage"
        {...frame}
        fill={t.c.background}
        border={l.edge}
        shadows={stage ? undefined : t.shadow.overlay}
        pad={1}
        radius={STAGE_RADIUS}
        motion={{ dur: visible ? 0.18 : 0.12 }}
        instant={Boolean(live) || !visible}
        hidden={hidden}
        inert={!visible}
        label={visible ? undefined : ""}
      >
        <col id="workspace-stage-body" grow={1} minH={0} minW={0} clip={STAGE_RADIUS - 1}>
          <StageHeader activeTab={activeTab} stage={stage} onDrag={onHeaderDrag} onToggleMode={toggleMode} />
          <TopInsetContext.Provider value={0}>
            <RetainedSurface active={visible} grow={1}>
              {body}
            </RetainedSurface>
          </TopInsetContext.Provider>
        </col>
        {RESIZE_EDGES.map((edge) => (
          <box
            key={edge}
            id={`workspace-stage-resize-${edge}`}
            {...stageEdgeBox(edge)}
            cursor={edge === "n" || edge === "s" ? "nsResize" : edge === "e" || edge === "w" ? "ewResize" : edge === "ne" || edge === "sw" ? "neswResize" : "nwseResize"}
            onDrag={onResize(edge)}
          />
        ))}
      </col>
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

const readFileBlob = async (path: string): Promise<Blob | null> => {
  const read = await window.desktop?.display?.readFile?.(path, { conversationId: null });
  if (!read || read.missing) return null;
  const bytes = read.bytes;
  const part = bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes);
  return new Blob([part], { type: read.mimeType || "application/octet-stream" });
};

const errorText = (err: unknown, fallback: string): string => (err instanceof Error && err.message ? err.message : fallback);

type Placement = FileViewerMode | "window";

function ViewerHeader({ item, placement, narrow, onDrag, onMinimize, onDetach, onClose, onDock }: { item: DisplayTab; placement: Placement; narrow: boolean; onDrag?: (d: DragEvent) => void; onMinimize?: () => void; onDetach: (() => void) | null; onClose: () => void; onDock?: () => void }) {
  const t = useT();
  const tk = useTokens();
  const l = stageLook(tk);
  const stage = placement === "stage";
  const detached = placement === "window";
  const { detail: meta, actions } = useViewerItem(item.id);
  const drivePath = item.payload?.cloudDrivePath ?? null;
  const driveOwner = item.payload?.cloudDriveOwner ?? null;
  const path = drivePath ?? payloadPath(item.payload);
  const filePath = drivePath ? null : localFilePath(item.payload);
  const attachment = useViewerChatAttachment(item);
  const [status, setStatus] = useState<string | null>(null);
  const [manualLink, setManualLink] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [linksOpen, setLinksOpen] = useState(false);
  const shareTarget = useViewerShare(item.id);
  const viewPath = shareTarget?.kind === "view" ? shareTarget.filePath : null;
  const canShareLinks = useCanvasShare() !== null;
  const idBase = `file-viewer-${placement === "window" ? "window" : "docked"}`;

  useEffect(() => {
    setStatus(null);
    setManualLink(null);
    setConfirmDelete(false);
    setShareOpen(false);
    setLinksOpen(false);
  }, [item.id]);

  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(null), 2200);
    return () => clearTimeout(timer);
  }, [status]);

  // A Drive file is downloaded from the Drive to where the user picks; a computer file is copied there.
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
      setStatus(result.ok ? "Saved" : (result.error ?? "Couldn't save"));
    } catch (err) {
      setStatus(errorText(err, "Couldn't save"));
    } finally {
      setSaving(false);
    }
  }, [driveOwner, drivePath, filePath, saving]);

  const canShare = Boolean(drivePath || filePath) && item.kind !== "canvas";
  const share = useCallback(() => {
    if (sharing) return;
    // A paired computer's Drive file is shared from its own bytes: the same path in this account's Drive is another file.
    const link = drivePath
      ? driveOwner
        ? publicPeerDriveLink(drivePath, driveOwner)
        : publicDriveLink(drivePath)
      : filePath
        ? publicFileLink(filePath, null).catch(async () => publicFileLink(filePath, await readFileBlob(filePath)))
        : null;
    if (!link) return;
    setSharing(true);
    setManualLink(null);
    const copied = copyTextToClipboard(link);
    void (async () => {
      try {
        const url = await link;
        if (await copied) setStatus("Public link copied");
        else setManualLink(url);
      } catch (err) {
        setStatus(errorText(err, "Couldn't share"));
      } finally {
        setSharing(false);
      }
    })();
  }, [driveOwner, drivePath, filePath, sharing]);

  const copyBody = useCallback(async () => {
    if (!actions?.copy) return;
    try {
      await actions.copy();
      setStatus("Copied");
    } catch (err) {
      setStatus(errorText(err, "Couldn't copy"));
    }
  }, [actions]);

  const copyPath = useCallback(async () => {
    if (!path) return;
    setManualLink(null);
    if (await copyTextToClipboard(path)) setStatus(item.payload?.kind === "url" ? "Link copied" : "Path copied");
    else setManualLink(path);
  }, [item.payload?.kind, path]);

  // A file in the account's own Drive deletes to Recently deleted (with Undo); a paired computer's Drive is only read here.
  const driveDelete = useCallback(() => (drivePath ? deleteFromDrive([drivePath]) : undefined), [drivePath]);
  const remove = actions?.remove ?? (drivePath && !driveOwner ? driveDelete : undefined);

  const buildMenu: MenuBuilder = async () => {
    const sections: MenuSection[] = [];
    if (actions?.copy) sections.push([{ label: actions.copyLabel ?? translateNow("contextMenu.copy"), run: copyBody }]);
    if (item.payload?.kind === "url" && path) {
      sections.push(linkMenu(path).slice(1));
    } else if (filePath || drivePath) {
      sections.push(
        ...(await fileMenu(drivePath ? driveLinkTarget(drivePath) : filePath!, {
          addToChat: attachment
            ? { label: attachment.added ? translateNow("contextMenu.removeFromChat") : translateNow("contextMenu.addToChat"), run: attachment.toggle }
            : null,
        })()),
      );
      sections.push([{ label: translateNow("contextMenu.copyPublicLink"), run: share }]);
      // Same deletion as the ⋯ menu's Delete: it asks first.
      if (drivePath && !driveOwner && remove) sections.push([{ label: translateNow("shell.display.viewer.delete"), run: () => setConfirmDelete(true) }]);
    }
    sections.push([
      ...(detached
        ? [{ label: t("contextMenu.dockViewer"), run: () => onDock?.() }]
        : [
            { label: stage ? t("contextMenu.shrinkViewer") : t("contextMenu.expandViewer"), run: () => fileViewer.toggleMode() },
            ...(onDetach ? [{ label: t("contextMenu.detachViewer"), run: onDetach }] : []),
          ]),
      { label: t("contextMenu.closeViewer"), run: onClose },
    ]);
    return sections;
  };
  useLayoutEffect(() => {
    viewerItems.setMenu(item.id, buildMenu);
  });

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
          <ManualCopyField id={`${idBase}-manual-copy`} value={manualLink} label="Couldn't copy. Select this and copy it." />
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
        {shareTarget ? (
          <ShareTargetPopover
            id={`${idBase}-share`}
            target={shareTarget}
            open={shareOpen}
            onOpenChange={setShareOpen}
            renderTrigger={(p) => <IconButton noWindowDrag id={p.id} label={p.label} onPress={p.toggle} active={p.open} icon={withStroke(Icons.stella.Share, 1.75)} />}
          />
        ) : canShare ? (
          <IconButton noWindowDrag id={`${idBase}-share`} label="Share · copy a public link anyone can open" onPress={share} busy={sharing} icon={withStroke(Icons.stella.Share, 1.75)} />
        ) : null}
        {viewPath ? (
          <ViewHistoryButton filePath={viewPath} scope={idBase} renderTrigger={(p) => <IconButton noWindowDrag id={p.id} label={p.label} onPress={p.toggle} active={p.active} icon={withStroke(Icons.stella.History, 1.75)} />} />
        ) : canSave ? (
          <IconButton noWindowDrag id={`${idBase}-download`} label="Download" onPress={() => void download()} busy={saving} icon={withStroke(Icons.stella.Download, 1.75)} />
        ) : null}
        <SharedLinksPopover
          id={`${idBase}-shared-links`}
          open={linksOpen}
          onOpenChange={setLinksOpen}
          renderTrigger={(p) => (
            <box id={p.id}>
              <DropdownMenu
                id={`${idBase}-menu`}
                open={menuOpen}
                onOpenChange={(open) => {
                  setMenuOpen(open);
                }}
                align="end"
                sideOffset={6}
                trigger={(trigger) => (
                  <IconButton noWindowDrag id={trigger.id} icon={withStroke(Icons.stella.MoreHorizontal, 1.75)} label="More" active={trigger.open} expanded={trigger.open} onPress={trigger.toggle} />
                )}
              >
                {attachment ? (
                  <MenuItem id={`${idBase}-attach`} icon={attachment.added ? Icons.stella.Check : Icons.stella.Plus} onSelect={attachment.toggle}>
                    {attachment.added ? t("contextMenu.removeFromChat") : t("contextMenu.addToChat")}
                  </MenuItem>
                ) : null}
                {onDetach ? (
                  <MenuItem id={`${idBase}-detach`} icon={PopOutIcon} onSelect={onDetach}>
                    {t("contextMenu.detachViewer")}
                  </MenuItem>
                ) : null}
                {canShareLinks ? (
                  <MenuItem id={`${idBase}-links`} icon={Icons.stella.Link} onSelect={() => setLinksOpen(true)}>
                    {t("shell.display.canvasShare.sharedLinks")}
                  </MenuItem>
                ) : null}
                {filePath && isViewPath(filePath) ? <ViewKindMenuItem filePath={filePath} /> : null}
                {viewPath ? <ViewUndoMenuItem filePath={viewPath} scope={idBase} /> : null}
                {(attachment || onDetach || canShareLinks) && (actions?.copy || path) ? <MenuSeparator /> : null}
                {actions?.copy ? (
                  <MenuItem icon={Icons.stella.Copy} onSelect={() => void copyBody()}>
                    {actions.copyLabel ?? "Copy"}
                  </MenuItem>
                ) : null}
                {path ? (
                  <MenuItem icon={Icons.stella.Link} onSelect={() => void copyPath()}>
                    {item.payload?.kind === "url" ? "Copy link" : "Copy path"}
                  </MenuItem>
                ) : null}
                {remove ? (
                  <>
                    <MenuSeparator />
                    <MenuItem icon={Icons.stella.Trash2} destructive onSelect={() => setConfirmDelete(true)}>
                      {t("shell.display.viewer.delete")}
                    </MenuItem>
                  </>
                ) : null}
              </DropdownMenu>
            </box>
          )}
        />
        {remove ? <ConfirmDialog id={`${idBase}-delete-confirm`} open={confirmDelete} onOpenChange={setConfirmDelete} title={t("shell.display.viewer.deleteConfirmTitle", { name: item.title })} body={remove === driveDelete ? t("shell.display.viewer.deleteConfirmBodyDrive", { days: DRIVE_TRASH_RETENTION_DAYS }) : undefined} confirmLabel={t("shell.display.viewer.delete")} onConfirm={remove} /> : null}
        <box w={1} h={16} mx={4} fill={l.divider} />
        {!detached && onMinimize ? (
          <IconButton noWindowDrag id={`${idBase}-minimize`} label="Minimize" onPress={onMinimize} icon={withStroke(Icons.stella.Minus, 1.85)} />
        ) : null}
        {detached ? (
          <IconButton noWindowDrag id={`${idBase}-dock`} label={t("contextMenu.dockViewer")} onPress={() => onDock?.()} icon={DockIcon} />
        ) : (
          <IconButton noWindowDrag
            id={`${idBase}-mode`}
            label={stage ? "Shrink to a floating viewer" : "Expand"}
            onPress={() => fileViewer.toggleMode()}
            icon={stage ? MinimizeIcon : withStroke(Icons.stella.Maximize2, 1.75)}
          />
        )}
        {!detached && onDetach && !narrow ? (
          <IconButton noWindowDrag id={`${idBase}-detach-btn`} label={t("contextMenu.detachViewer")} onPress={onDetach} icon={PopOutIcon} />
        ) : null}
        {detached && window.desktop?.platform === "darwin" ? null : (
          <IconButton noWindowDrag id={`${idBase}-close`} label="Close" title={detached ? "Close" : "Close (Esc)"} onPress={onClose} icon={withStroke(Icons.stella.X, 1.75)} />
        )}
      </row>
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
      previousLabel: "Previous",
      nextLabel: "Next",
      sets: grouped,
    };
  }, [grouped, index, item, items]);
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
    // The header already names the new file: never fade the previous file over its body.
    <RetainedSurface id={`file-viewer-item-${surface === DOCKED ? "docked" : "window"}-${item.id}`} active={active} layered instant>
      <ViewerSurfaceContext value={surface}>
        <ViewerItemContext value={item.id}>
          <DeferredDisplayContent render={item.render} immediate={IMMEDIATE_KINDS.has(item.kind)} />
        </ViewerItemContext>
      </ViewerSurfaceContext>
    </RetainedSurface>
  );
});

const ViewerMain = memo(function ViewerMain({ item, bodies, wide, idBase, visible = true }: { item: DisplayTab | null; bodies: readonly PlacedBody[]; wide: boolean; idBase: string; visible?: boolean }) {
  const { nav: bodyNav } = useViewerItem(item?.id ?? null);
  const siblings = useViewerSiblings(item?.id ?? "", item?.kind ?? "text");
  const siblingNav = useSiblingNavFrom(item, siblings);
  // Both layouts keep the body at the same place in the tree: crossing the wide breakpoint while
  // resizing must not remount the bodies and their native webviews.
  return (
    <row grow={1} minW={0} minH={0}>
      {item && wide ? <ViewerStrip item={item} vertical visible={visible} siblings={siblings} /> : null}
      <col grow={1} minW={0} minH={0}>
        <col id={`${idBase}-body`} grow={1} minW={0} minH={0} clip={0} hoverGroup>
          {bodies.map((body) => (
            <ViewerBody key={body.item.id} {...body} />
          ))}
          <EdgeArrows nav={bodyNav ?? siblingNav} idBase={idBase} />
        </col>
        {item && !wide ? <ViewerStrip item={item} vertical={false} visible={visible} siblings={siblings} /> : null}
      </col>
    </row>
  );
});

type ResizeEdge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
/** How far a resize must move before an expanded viewer floats. */
const RESIZE_SLOP = 3;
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

function DockedViewer({ item: docked, carried, bodies, hiddenForExclusiveTab }: { item: DisplayTab | null; carried: DisplayTab | null; bodies: readonly PlacedBody[]; hiddenForExclusiveTab: boolean }) {
  const item = docked ?? carried;
  // A closed viewer keeps its last item's header and strip laid out, so its warm webview reopens
  // at the rect it closed at instead of jumping when they come back.
  const last = useRef(item);
  if (item) last.current = item;
  const framed = item ?? last.current;
  const t = useTokens();
  const l = stageLook(t);
  const { mode, rect } = useFileViewer();
  const geo = useGeometry();
  const stage = mode === "stage";
  const lookRect = t.look?.layout?.viewerRect;
  const floatRect = useMemo(() => clampFloatRect(rect ?? lookRect?.(geo) ?? defaultFloatRect(geo), geo), [geo, rect, lookRect]);
  const [live, setLive] = useState<FileViewerRect | null>(null);
  const [held, setHeld] = useState<HeldViewer | null>(null);
  const gesture = useRef<{ start: FileViewerRect; stage: boolean } | null>(null);
  const carry = useRef<ReturnType<typeof startViewerDrag> | null>(null);
  const hidden = !item || (!stage && hiddenForExclusiveTab) || !docked;
  const detachable = canDetachViewer();
  const shown = live ?? floatRect;
  const width = stage ? geo.viewportWidth - STAGE_INSET * 2 : shown.width;

  useEffect(() => {
    setViewerWindowBackground(t.c.background);
  }, [t.c.background]);

  const onHeaderDrag = (d: DragEvent) => {
    if (stage || !item) return;
    if (d.phase === "start") {
      carry.current = startViewerDrag(item.id, floatRect, { x: d.x, y: d.y }, detachable, setHeld);
      return;
    }
    const drag = carry.current;
    if (!drag) return;
    if (d.phase === "end" || d.phase === "cancel") {
      carry.current = null;
      drag.end();
      setHeld(null);
      return;
    }
    setHeld(drag.move({ x: d.x, y: d.y }));
  };

  const onResize = (edge: ResizeEdge) => (d: DragEvent) => {
    if (d.phase === "start") {
      // An expanded viewer resizes from the size it fills, floating once the drag moves.
      const start = stage ? clampFloatRect(stageRect(geo), geo) : floatRect;
      gesture.current = { start, stage };
      setLive(start);
      return;
    }
    const g = gesture.current;
    if (!g) return;
    const ended = d.phase === "end" || d.phase === "cancel";
    if (g.stage && !ended) {
      // A click or a twitch on the edge leaves an expanded viewer as it is.
      if (Math.hypot(d.dx, d.dy) < RESIZE_SLOP) return;
      g.stage = false;
      fileViewer.floatAt(g.start);
    }
    const next = clampFloatRect(resized(edge, g.start, d.dx, d.dy), geo);
    if (ended) {
      gesture.current = null;
      setLive(null);
      if (!g.stage) fileViewer.setRect(next);
      return;
    }
    setLive(next);
  };

  const opened = useRef(false);
  const opening = Boolean(item) && !opened.current;
  useEffect(() => {
    opened.current = Boolean(item);
  });
  const rest = item ? { opacity: 1, y: 0, scale: 1 } : { opacity: 0, y: 8, scale: 0.985 };
  const frame = stage
    ? { absolute: stageInsets(geo), ...rest }
    : held
      ? { absolute: { left: held.rect.x, top: held.rect.y }, w: held.rect.width, h: held.rect.height, x: held.dx, y: held.dy, scale: held.scale, origin: [held.grab.x / held.rect.width, held.grab.y / held.rect.height] as [number, number] }
      : { absolute: { left: shown.x, top: shown.y }, w: shown.width, h: shown.height, ...rest };

  return (
    <>
      {stage && item && !hidden ? <StageBackdrop visible geo={geo} /> : null}
      <col
        id="file-viewer-docked"
        role="dialog"
        label={item?.title}
        {...frame}
        fill={t.c.background}
        border={l.edge}
        shadows={stage ? undefined : t.shadow.overlay}
        pad={1}
        radius={STAGE_RADIUS}
        hidden={hidden}
        inert={hidden}
        motion={{ dur: opening ? 0.18 : 0.26 }}
        instant={Boolean(held || live) || !item}
        onContextMenu={item ? (at) => itemMenu(item.id, at) : undefined}
      >
        <col grow={1} minH={0} minW={0} clip={STAGE_RADIUS - 1}>
          {framed ? (
            <ViewerHeader
              item={framed}
              placement={mode}
              narrow={width <= NARROW_VIEWER}
              onDrag={onHeaderDrag}
              onMinimize={() => minimizedTray.minimizeViewer(framed.id)}
              onDetach={detachable ? () => void popOutViewer(framed.id, floatRect) : null}
              onClose={() => minimizedTray.closeItem(framed.id)}
            />
          ) : null}
          <ViewerMain item={framed} bodies={bodies} wide={width - 2 >= WIDE_VIEWER} idBase="file-viewer-docked" visible={!hidden} />
        </col>
        {RESIZE_EDGES.map((edge) => <box key={edge} id={`file-viewer-resize-${edge}`} {...edgeBox(edge)} cursor={edge === "n" || edge === "s" ? "nsResize" : edge === "e" || edge === "w" ? "ewResize" : edge === "ne" || edge === "sw" ? "neswResize" : "nwseResize"} onDrag={onResize(edge)} />)}
      </col>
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

/** The detached viewer's content. Its window's snapshot changes on every step of a live resize; the
 *  content reads its width from its own layout, so it renders only when the item or bodies change. */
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
const MAX_WARM_FRAMES = 3;
const MAX_WARM_PDFS = 1;
const MAX_WARM_IMAGES = 2;
const PREVIEW_CLOSE_GRACE_MS = 1_500;
const MAX_WARM_MEDIA = 2;

/** A Stella View is a running program, not a page to keep warm: a closed one lets go (its host keeps the run a minute, so reopening is still instant) instead of running hidden for good, and a local App's helper stops with it. A minimized one keeps running. */
const isStellaView = (tab: DisplayTab): boolean => tab.payload?.kind === "canvas-html" && isViewPath(tab.payload.filePath);

const warmBucketOf = (tab: DisplayTab): "skip" | "frame" | "pdf" | "image" | "media" | "light" => {
  if (isStellaView(tab)) return "skip";
  switch (tab.kind) {
    case "app":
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
  let frames = 0;
  let pdfs = 0;
  let images = 0;
  let media = 0;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const id = recent[i]!;
    const tab = tabOf(id);
    if (!tab) continue;
    // Minimized items stay mounted while parked in the tray so restoring is instant.
    if (trayIds.has(id)) {
      kept.push(id);
      continue;
    }
    // A Stella View runs while it is open or minimized, not while it is only listed in a section.
    if (isStellaView(tab)) continue;
    // Once the viewer has been closed past the grace period, release all non-minimized previews
    // so closed PDFs, Office WebViews, CSV tables, diffs and images free memory cleanly.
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

/** Minimized items plus a bounded pool of recently viewed items (while browsing or within close grace) stay mounted, suspended in DOCKED, so sibling switches and quick reopens are instant while closed previews release memory. */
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
        {hasDocked ? <DockedViewer item={item} carried={carried} bodies={dockedBodies} hiddenForExclusiveTab={hiddenForExclusiveTab} /> : null}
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
    const exclusiveTabShown = tabStageVisible && isExclusiveStageSection(activeTab?.kind);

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
      if (tabStageVisible && activeTab?.unread) sidebarSections.activateTab(activeTab.id);
    }, [activeTab, tabStageVisible]);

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
        <TabStage visible={tabStageVisible} activeTab={activeTab} />
        <Viewers hiddenForExclusiveTab={exclusiveTabShown} />
      </>
    );
  }),
);

