import { forwardRef, memo, useEffect, useImperativeHandle, useMemo, useState, type ReactNode } from "react";
import { type DisplayTabPayload, normalizeDisplayPayload } from "@stella/contracts/desktop/display-payload";
import { isViewPath } from "@stella/views/paths";
import { DOCKED, fileViewer, useFileViewer } from "@/features/workspace-display/file-viewer-store";
import { viewerItems } from "@/features/workspace-display/viewer-items";
import { addAgentDisplayPayload, openDisplayPayloadTab } from "@/features/workspace-display/open-payload";
import { displayTabs, useDisplayTabList } from "@/features/workspace-display/tab-store";
import type { DisplayTab } from "@/features/workspace-display/types";
import { useGeometryTracking } from "../../../../../../desktop-rune/ui/shell/workspace-stage/viewer-geometry";
import { addContextMenu } from "../../../../../../desktop-rune/ui/platform/context-menu/context-menu";
import { PhoneFullscreenViewer, type PhoneViewerPlacedBody } from "../../../../../../desktop-rune/ui/shell/workspace-stage/PhoneFullscreenViewer";
import { useMediaDock } from "../../../../../../desktop-rune/ui/shell/display/media-tab/media-dock";

// Phone stand-in for `desktop-rune/ui/shell/workspace-stage/WorkspaceStage.tsx`.
// The phone renders its own tabs in `PhoneChrome` and opens files/Views exclusively in
// `PhoneFullscreenViewer`, so desktop's `TabStage`, `SidebarSectionBody`, `WorkspaceSections`,
// `EmailWorkspace`, detached windows and release history stay out of the mobile bundle.

export interface WorkspaceStageHandle {
  open(payload: DisplayTabPayload): void;
  update(payload: DisplayTabPayload, opts?: { tab?: boolean }): void;
  close(): void;
}

const NO_IDS: readonly string[] = [];
const MAX_WARM_VIEWERS = 8;
const MAX_WARM_FRAMES = 3;
const MAX_WARM_PDFS = 3;
const MAX_WARM_MEDIA = 2;

const isStellaView = (tab: DisplayTab): boolean => tab.payload?.kind === "canvas-html" && isViewPath(tab.payload.filePath);

const warmBucketOf = (tab: DisplayTab): "skip" | "frame" | "pdf" | "media" | "light" => {
  if (isStellaView(tab)) return "skip";
  switch (tab.kind) {
    case "app":
    case "trash":
      return "skip";
    case "canvas":
    case "url":
      return "frame";
    case "pdf":
      return "pdf";
    case "video":
    case "audio":
      return "media";
    default:
      return "light";
  }
};

const sameIdList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((id, index) => id === b[index]);

const trimWarmPool = (recent: readonly string[], tabOf: (id: string) => DisplayTab | null): readonly string[] => {
  const kept: string[] = [];
  let warmCount = 0;
  let frames = 0;
  let pdfs = 0;
  let media = 0;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const id = recent[i]!;
    const tab = tabOf(id);
    if (!tab) continue;
    const bucket = warmBucketOf(tab);
    if (bucket === "skip" || warmCount >= MAX_WARM_VIEWERS) continue;
    if (bucket === "frame" && frames >= MAX_WARM_FRAMES) continue;
    if (bucket === "pdf" && pdfs >= MAX_WARM_PDFS) continue;
    if (bucket === "media" && media >= MAX_WARM_MEDIA) continue;
    kept.push(id);
    warmCount += 1;
    if (bucket === "frame") frames += 1;
    else if (bucket === "pdf") pdfs += 1;
    else if (bucket === "media") media += 1;
  }
  kept.reverse();
  return kept;
};

const useKeptIds = (fileId: string | null, tabs: readonly DisplayTab[]): readonly string[] => {
  const [recent, setRecent] = useState(NO_IDS);
  const tabById = useMemo(() => new Map(tabs.map((tab) => [tab.id, tab] as const)), [tabs]);
  let next = recent.filter((id) => tabById.has(id));
  if (fileId && tabById.has(fileId)) next = [...next.filter((id) => id !== fileId), fileId];
  const trimmed = trimWarmPool(next, (id) => tabById.get(id) ?? null);
  if (!sameIdList(trimmed, recent)) setRecent(trimmed);
  return trimmed;
};

const itemMenu = (id: string, at: { x: number; y: number }) => {
  const menu = viewerItems.menu(id);
  if (menu) addContextMenu(at, menu, { claims: viewerItems.get(id).actions?.copy ? ["image"] : [] });
};

export const WorkspaceStage = memo(
  forwardRef<WorkspaceStageHandle, { children?: ReactNode }>(function WorkspaceStage(_props, ref) {
    const { fileId } = useFileViewer();
    const { tabs } = useDisplayTabList();
    const warm = useKeptIds(fileId, tabs);
    // A sound or video playing on in the mini player plays in its (hidden) body: it stays mounted
    // whatever else opens meanwhile, until it's stopped or opened again.
    const dockedId = useMediaDock().clip?.fileId ?? null;
    const kept = dockedId && dockedId !== fileId && !warm.includes(dockedId) && tabs.some((tab) => tab.id === dockedId) ? [...warm, dockedId] : warm;
    const itemOf = (id: string) => tabs.find((tab) => tab.id === id) ?? null;
    const item = fileId ? itemOf(fileId) : null;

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
      if (fileId && !item) fileViewer.close();
    }, [fileId, item]);

    useGeometryTracking(Boolean(fileId));

    const bodies: PhoneViewerPlacedBody[] = [];
    const dockedIds = fileId ? [...kept.filter((id) => id !== fileId), fileId] : kept;
    for (const id of dockedIds) {
      const shown = itemOf(id);
      if (!shown) continue;
      bodies.push({ item: shown, surface: DOCKED, active: id === fileId });
    }
    bodies.sort((a, b) => a.item.ord - b.item.ord);
    if (bodies.length === 0) return null;
    return <PhoneFullscreenViewer item={item} bodies={bodies} onContextMenu={(id, at) => itemMenu(id, at)} />;
  }),
);
