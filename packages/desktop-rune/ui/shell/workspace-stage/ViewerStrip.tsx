import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useDriveLocalCopy } from "@/features/cloud/DriveLocalCopy";
import type { FileEntry } from "@/features/workspace-display/files-index";
import type { DisplayTab } from "@/features/workspace-display/types";
import { formatTimestampHeader } from "@/features/chat/lib/message-time-labels";
import { translateNow, useLocale, useT } from "@/shared/i18n";
import { driveLinkTarget } from "@stella/contracts/cloud-world-paths";
import { fileMenu } from "@/platform/context-menu";
import { showSibling, useViewerSiblings, type StripEntry, type StripSet, type ViewerSiblingsState } from "@/shell/workspace-stage/viewer-siblings";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { Icon, Icons } from "../../kit";
import { mixOklch, derive, useTokens, type Tokens, fixed, radius as radiusScale, fontSize } from "../../theme";
import { addContextMenu } from "@/chat/context-menu";
import { registerSiblingNav } from "./sibling-nav";
import { FLUSH_SET_GAP, FlushSheetEdge, FlushTileMarks, flushCorners, flushRadius, shortWhen, type Corners } from "./flush-cuts";
import { useViewIcon } from "../../views/ViewRenderer";
import { deferStripThumbnails, pngAspect, useDriveStripThumbnail, useLocalThumbnailRevision, useStripThumbnail } from "./strip-thumbnails";

const stripLook = (t: Tokens) =>
  derive(t, "viewer-strip", (t) => ({
    item: mixOklch(t.c.foreground, 6, "transparent"),
    empty: mixOklch(t.c.foreground, 8, "transparent"),
  }));

export type ThumbSource = { kind: "image" | "video" | "pdf"; filePath: string; drivePath: string | null; peer?: boolean };

/** What a file's still is made from (a picture, a video's frame, a PDF's first page), or null when it has none. Files' grid uses it too. */
export const thumbSourceOf = (entry: Pick<FileEntry, "payload">): ThumbSource | null => {
  const payload = entry.payload;
  const drivePath = payload.cloudDrivePath ?? null;
  const peer = Boolean(payload.cloudDriveOwner);
  if (payload.kind === "media" && payload.asset.kind === "image" && payload.asset.filePaths[0]) return { kind: "image", filePath: payload.asset.filePaths[0], drivePath, peer };
  if (payload.kind === "media" && payload.asset.kind === "video") return { kind: "video", filePath: payload.asset.filePath, drivePath, peer };
  if (payload.kind === "pdf") return { kind: "pdf", filePath: payload.filePath, drivePath, peer };
  return null;
};

const extensionOf = (entry: FileEntry): string | null => {
  const payload = entry.payload as Record<string, unknown>;
  const path = typeof payload.filePath === "string" ? payload.filePath : entry.title;
  const match = /\.([a-z0-9]{1,5})$/i.exec(path);
  return match ? match[1]!.toUpperCase() : null;
};

const itemId = (entry: FileEntry) => `viewer-strip-item-${entry.id}`;

function ThumbImage({ url, revision }: { url: string | null; revision?: string }) {
  const l = stripLook(useTokens());
  return url ? <image src={url} localThumbnailRevision={revision} fit="cover" w="full" h="full" /> : <box w="full" h="full" fill={l.empty} />;
}

function LocalPhotoThumb({ path }: { path: string }) {
  const revision = useLocalThumbnailRevision(path);
  return <ThumbImage url={revision === undefined ? null : path} revision={revision ?? undefined} />;
}

export function Thumb({ source, visible }: { source: ThumbSource; visible: boolean }) {
  // A Drive file this computer holds whole is drawn from its Drive folder (no download, and offline too).
  const copy = useDriveLocalCopy(source.peer ? null : source.drivePath);
  const here = copy?.state === "here" ? copy.path : null;
  const fromDisk = !source.drivePath || here !== null;
  const filePath = here ?? source.filePath;
  const local = useStripThumbnail(source.kind, filePath, fromDisk);
  const drive = useDriveStripThumbnail(source.kind, source.drivePath ?? "", !fromDisk && copy !== undefined);
  if (fromDisk && source.kind === "image" && /\.(?:jpe?g|png)$/i.test(filePath)) {
    return visible ? <LocalPhotoThumb key={filePath} path={filePath} /> : <ThumbImage url={null} />;
  }
  return <ThumbImage url={fromDisk ? local : drive} />;
}

export function PageThumb({ source, size }: { source: ThumbSource; size: number }) {
  const local = useStripThumbnail(source.kind, source.filePath, !source.drivePath);
  const drive = useDriveStripThumbnail(source.kind, source.drivePath ?? "", Boolean(source.drivePath));
  const url = source.drivePath ? drive : local;
  if (!url) return null;
  const aspect = pngAspect(url);
  return (
    <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill={fixed.page.light} clip={0}>
      {aspect && aspect > 1 ? <image src={url} w={size} h={size * aspect} /> : <image src={url} fit="cover" w="full" h="full" />}
    </box>
  );
}

const NEAR_ITEMS = 16;
const STRIP_WINDOW_THRESHOLD = 96;
const STRIP_OVERSCAN_TILES = 14;
const STRIP_HYSTERESIS_TILES = 3;
const STRIP_SHEET_SLICE_THRESHOLD = 48;

function ViewTileFace({ entry, current, vertical }: { entry: StripEntry; current: boolean; vertical: boolean }) {
  const t = useTokens();
  const icon = useViewIcon(entry.icon ?? null) ?? Icons.stella.AppWindowMac;
  return (
    <col w="full" minW={0} align="center" justify="center" gap={3} px={6}>
      <Icon icon={icon} size={16} strokeWidth={1.7} color={current ? t.c.textStrong : t.c.textWeak} />
      <text w="full" textAlign="center" size={fontSize["2xs"]} weight={500} lineHeight={12} color={current ? t.c.textStrong : t.c.textWeak} maxLines={vertical ? 2 : 1} truncate>
        {entry.title}
      </text>
    </col>
  );
}

const StripItem = memo(function StripItem({ entry, current, fromId, tooltip, w, h, near, corners, cut, vertical, visible }: { entry: StripEntry; current: boolean; fromId: string; tooltip: string; w: number; h: number; near: boolean; corners: Corners; cut: boolean; vertical: boolean; visible: boolean }) {
  const t = useTokens();
  const l = stripLook(t);
  const labeled = entry.group !== "file";
  const source = labeled ? null : thumbSourceOf(entry);
  const drivePath = entry.payload.cloudDrivePath ?? null;
  const ext = labeled || (source && source.kind !== "pdf") ? null : extensionOf(entry);
  return (
    <box
      id={itemId(entry)}
      role="button"
      label={entry.title}
      title={tooltip}
      selected={current}
      focusable
      w={w}
      h={h}
      shrink={false}
      center
      fill={l.item}
      clip={0}
      opacity={current ? 1 : 0.88}
      hoverFill={l.item}
      focusRing={{ width: 2, offset: -2, color: t.c.ring, radius: radiusScale.xs }}
      motion={{ dur: 0.12 }}
      onPress={current ? undefined : () => showSibling(fromId, entry)}
      onContextMenu={(at) => addContextMenu(at, async () => {
        const open = () => showSibling(fromId, entry);
        const path = drivePath ? driveLinkTarget(drivePath) : (source?.filePath ?? entry.filePath);
        if (!path) return [[{ label: translateNow("contextMenu.open"), run: open }]];
        return await fileMenu(path, { open, image: source?.kind === "image" })();
      }, { claims: ["image"] })}
    >
      {labeled ? (
        <ViewTileFace entry={entry} current={current} vertical={vertical} />
      ) : source && source.kind !== "pdf" ? (
        near ? <Thumb source={source} visible={visible} /> : <box w="full" h="full" fill={l.empty} />
      ) : (
        <col align="center" gap={2}>
          <DisplayTabIcon kind={entry.kind} size={16} color={t.c.textWeak} />
          {ext ? (
            <text size={fontSize["2xs"]} weight={600} tracking={0.34} lineHeight={fontSize["2xs"]} color={t.c.textWeak}>
              {ext}
            </text>
          ) : null}
        </col>
      )}
      {source?.kind === "pdf" && near ? <PageThumb source={source} size={w} /> : null}
      {source?.kind === "video" ? (
        <box absolute={{ right: 3, bottom: 3 }} w={15} h={15} radius={radiusScale.full} center fill={fixed.shade(0.55)}>
          <Icon icon={Icons.stella.Play} size={9} color={fixed.white} />
        </box>
      ) : null}
      <FlushTileMarks t={t} current={current} corners={corners} cut={cut} vertical={vertical} />
    </box>
  );
});

const setJumpTarget = (items: readonly StripEntry[], sets: readonly StripSet[], set: StripSet | null, index: number, backwards: boolean): StripEntry | null => {
  if (!set) return null;
  if (backwards && index !== set.start) return items[set.start] ?? null;
  const at = sets.indexOf(set);
  const neighbour = sets[backwards ? at - 1 : at + 1];
  return neighbour ? (items[neighbour.start] ?? null) : null;
};

function ViewerStripInner({ item, vertical, visible, siblings }: { item: DisplayTab; vertical: boolean; visible: boolean; siblings: ViewerSiblingsState }) {
  const t = useT();
  const tk = useTokens();
  const locale = useLocale();
  const { group, items, index, sets, set } = siblings;
  const show = index !== -1 && items.length > 1;
  const grouped = sets.length > 1;
  const labeled = group !== "file";
  const tileW = labeled ? (vertical ? 76 : 104) : vertical ? 52 : 44;
  const tileH = vertical ? 52 : 44;
  const size = vertical ? tileH : tileW;
  const cross = vertical ? tileW : tileH;

  useLayoutEffect(() => {
    deferStripThumbnails();
  }, [item.id]);

  const nav = useMemo(() => {
    if (!show) return null;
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
  }, [grouped, index, item.id, items, show, t]);

  useEffect(
    () =>
      registerSiblingNav(item.id, nav, {
        jump: (backwards) => {
          const target = setJumpTarget(items, sets, set, index, backwards);
          if (!target) return false;
          showSibling(item.id, target);
          return true;
        },
      }),
    [index, item.id, items, nav, set, sets],
  );

  const virtualized = show && items.length > STRIP_WINDOW_THRESHOLD;

  const setLayout = useMemo(() => {
    const starts = new Array<number>(sets.length);
    const ends = new Array<number>(sets.length);
    let cursor = 0;
    for (let i = 0; i < sets.length; i += 1) {
      const run = sets[i]!;
      starts[i] = cursor;
      cursor += (run.end - run.start) * size;
      ends[i] = cursor;
      if (i + 1 < sets.length) cursor += FLUSH_SET_GAP;
    }
    return { starts, ends, totalPx: cursor };
  }, [sets, size]);

  const itemOffsetPx = useCallback(
    (itemIdx: number): number => {
      if (sets.length === 0) return 0;
      let lo = 0;
      let hi = sets.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const run = sets[mid]!;
        if (itemIdx < run.start) hi = mid - 1;
        else if (itemIdx >= run.end) lo = mid + 1;
        else return setLayout.starts[mid]! + (itemIdx - run.start) * size;
      }
      return 0;
    },
    [setLayout.starts, sets, size],
  );

  const [scrollWindow, setScrollWindow] = useState(() => ({
    offset: Math.max(0, itemOffsetPx(Math.max(0, index)) - 240),
    viewport: 600,
  }));

  const onListScroll = useCallback(
    (pos: { x: number; y: number; viewport: [number, number] }) => {
      if (!virtualized) return;
      const nextOffset = Math.max(0, vertical ? pos.y : pos.x);
      const nextViewport = Math.max(200, (vertical ? pos.viewport[1] : pos.viewport[0]) || 600);
      const step = size * STRIP_HYSTERESIS_TILES;
      setScrollWindow((prev) =>
        Math.abs(nextOffset - prev.offset) < step && Math.abs(nextViewport - prev.viewport) < size
          ? prev
          : { offset: nextOffset, viewport: nextViewport },
      );
    },
    [size, vertical, virtualized],
  );

  const currentTile = show ? itemId(items[index]!) : null;
  const revealKey = currentTile ? `${currentTile}:${vertical ? "v" : "h"}` : null;
  const revealedKeyRef = useRef<string | null>(null);

  const windowSlice = useMemo(() => {
    if (!show || sets.length === 0) {
      return {
        firstSet: 0,
        lastSet: -1,
        leadPx: 0,
        trailPx: 0,
        viewMin: 0,
        viewMax: 0,
        visibleCenterIdx: Math.max(0, index),
        currentMounted: false,
      };
    }
    if (!virtualized) {
      return {
        firstSet: 0,
        lastSet: sets.length - 1,
        leadPx: 0,
        trailPx: 0,
        viewMin: 0,
        viewMax: setLayout.totalPx,
        visibleCenterIdx: index,
        currentMounted: true,
      };
    }
    const overscan = size * STRIP_OVERSCAN_TILES;
    const clampedOffset = Math.min(scrollWindow.offset, Math.max(0, setLayout.totalPx - scrollWindow.viewport));
    const viewMin = Math.max(0, clampedOffset - overscan);
    const viewMax = clampedOffset + scrollWindow.viewport + overscan;

    let lo = 0;
    let hi = sets.length - 1;
    let firstSet = sets.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (setLayout.ends[mid]! > viewMin) {
        firstSet = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    lo = firstSet;
    hi = sets.length - 1;
    let lastSet = firstSet;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (setLayout.starts[mid]! < viewMax) {
        lastSet = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    const leadPx = firstSet > 0 ? Math.max(0, setLayout.starts[firstSet]! - FLUSH_SET_GAP) : 0;
    const trailPx = lastSet < sets.length - 1 ? Math.max(0, setLayout.totalPx - setLayout.ends[lastSet]! - FLUSH_SET_GAP) : 0;

    const centerPx = clampedOffset + scrollWindow.viewport * 0.5;
    let cLo = firstSet;
    let cHi = lastSet;
    let centerSet = firstSet;
    while (cLo <= cHi) {
      const mid = (cLo + cHi) >>> 1;
      if (setLayout.starts[mid]! <= centerPx) {
        centerSet = mid;
        cLo = mid + 1;
      } else {
        cHi = mid - 1;
      }
    }
    const cRun = sets[centerSet]!;
    const cOffset = Math.max(0, Math.min(cRun.end - cRun.start - 1, Math.floor((centerPx - setLayout.starts[centerSet]!) / size)));
    const visibleCenterIdx = cRun.start + cOffset;

    const currentPx = itemOffsetPx(index);
    const currentMounted = currentPx + size >= viewMin && currentPx <= viewMax;

    return { firstSet, lastSet, leadPx, trailPx, viewMin, viewMax, visibleCenterIdx, currentMounted };
  }, [index, itemOffsetPx, scrollWindow.offset, scrollWindow.viewport, setLayout, sets, show, size, virtualized]);

  useEffect(() => {
    if (!revealKey || !currentTile || revealedKeyRef.current === revealKey) return;
    if (virtualized && !windowSlice.currentMounted) {
      const targetPx = itemOffsetPx(index);
      const nextOffset = Math.max(0, targetPx - Math.floor(scrollWindow.viewport / 2));
      setScrollWindow((prev) => (Math.abs(prev.offset - nextOffset) < 1 ? prev : { ...prev, offset: nextOffset }));
      return;
    }
    revealedKeyRef.current = revealKey;
    void stella.engine.scroll.intoView(currentTile).catch(() => {});
  }, [currentTile, index, itemOffsetPx, revealKey, scrollWindow.viewport, virtualized, windowSlice.currentMounted]);

  if (!show) return null;

  const tooltipFor = (entry: StripEntry, run: StripSet, at: number) => {
    if (group === "app") return entry.title;
    const count = run.end - run.start;
    const parts = [
      run.from === "user" ? t("shell.display.viewerStrip.fromYou") : run.from === "stella" ? t("shell.display.viewerStrip.fromStella") : null,
      formatTimestampHeader(run.at, locale),
      count > 1 ? t("shell.display.viewerStrip.position", { index: at - run.start + 1, count }) : null,
    ].filter(Boolean);
    return grouped || count > 1 ? `${entry.title}\n${parts.join(" · ")}` : entry.title;
  };

  const radius = flushRadius(Math.min(tileW, tileH));
  const caption = grouped && set ? shortWhen(set.at, locale) : null;
  const Outer = vertical ? "col" : "row";
  const List = vertical ? "col" : "row";
  const Sheet = vertical ? "col" : "row";
  return (
    <Outer
      id="viewer-strip"
      role="navigation"
      label={group === "app" ? t("app.apps.tabApps") : group === "view" ? t("app.apps.viewsHeading") : t("shell.display.viewerStrip.everythingInChat")}
      justify="center"
      align="center"
      gap={vertical ? 4 : 6}
      shrink={false}
      minW={0}
      minH={0}
      pt={vertical ? 10 : 2}
      pr={vertical ? 2 : 10}
      pb={vertical ? 10 : 8}
      pl={10}
    >
      <List
        id="viewer-strip-list"
        role="list"
        align="center"
        gap={FLUSH_SET_GAP}
        minW={0}
        minH={0}
        maxW={vertical ? undefined : "100%"}
        maxH={vertical ? "100%" : undefined}
        pad={5}
        scrollX={!vertical}
        scrollY={vertical}
        onScroll={virtualized ? onListScroll : undefined}
        instant
      >
        {windowSlice.leadPx > 0 ? (
          <box shrink={false} w={vertical ? cross : windowSlice.leadPx} h={vertical ? windowSlice.leadPx : cross} inert />
        ) : null}
        {sets.slice(windowSlice.firstSet, windowSlice.lastSet + 1).map((run, relSetIdx) => {
          const setIdx = windowSlice.firstSet + relSetIdx;
          const count = run.end - run.start;
          const setStartPx = setLayout.starts[setIdx]!;
          let localStart = 0;
          let localEnd = count;
          if (virtualized && count > STRIP_SHEET_SLICE_THRESHOLD) {
            localStart = Math.max(0, Math.min(count, Math.floor((windowSlice.viewMin - setStartPx) / size)));
            localEnd = Math.max(localStart, Math.min(count, Math.ceil((windowSlice.viewMax - setStartPx) / size)));
          }
          const innerLeadPx = localStart * size;
          const innerTrailPx = (count - localEnd) * size;
          return (
            <Sheet key={run.key} role="group" label={shortWhen(run.at, locale)} shrink={false} radius={radius} clip={radius}>
              {innerLeadPx > 0 ? (
                <box shrink={false} w={vertical ? cross : innerLeadPx} h={vertical ? innerLeadPx : cross} inert />
              ) : null}
              {items.slice(run.start + localStart, run.start + localEnd).map((entry, sliceOffset) => {
                const offset = localStart + sliceOffset;
                const itemIdx = run.start + offset;
                const isNear =
                  Math.abs(itemIdx - index) <= NEAR_ITEMS ||
                  Math.abs(itemIdx - windowSlice.visibleCenterIdx) <= NEAR_ITEMS;
                return (
                  <StripItem
                    key={entry.id}
                    entry={entry}
                    current={entry.id === item.id}
                    fromId={item.id}
                    tooltip={tooltipFor(entry, run, itemIdx)}
                    w={tileW}
                    h={tileH}
                    near={isNear}
                    corners={flushCorners(radius, offset, count, vertical)}
                    cut={offset > 0}
                    vertical={vertical}
                    visible={visible}
                  />
                );
              })}
              {innerTrailPx > 0 ? (
                <box shrink={false} w={vertical ? cross : innerTrailPx} h={vertical ? innerTrailPx : cross} inert />
              ) : null}
              <FlushSheetEdge t={tk} radius={radius} />
            </Sheet>
          );
        })}
        {windowSlice.trailPx > 0 ? (
          <box shrink={false} w={vertical ? cross : windowSlice.trailPx} h={vertical ? windowSlice.trailPx : cross} inert />
        ) : null}
      </List>
      {caption ? (
        <row id="viewer-strip-when" shrink={false} minW={vertical ? undefined : 52} justify={vertical ? "center" : "start"} inert>
          <text size={fontSize["2xs"]} weight={500} lineHeight={12} color={tk.c.textWeak} nowrap>
            {caption}
          </text>
        </row>
      ) : null}
    </Outer>
  );
}

function ViewerStripStandalone({ item, vertical, visible }: { item: DisplayTab; vertical: boolean; visible: boolean }) {
  const siblings = useViewerSiblings(item.id, item.kind);
  return <ViewerStripInner item={item} vertical={vertical} visible={visible} siblings={siblings} />;
}

export const ViewerStrip = memo(function ViewerStrip({ item, vertical, visible, siblings }: { item: DisplayTab; vertical: boolean; visible: boolean; siblings?: ViewerSiblingsState }) {
  if (siblings) {
    return <ViewerStripInner item={item} vertical={vertical} visible={visible} siblings={siblings} />;
  }
  return <ViewerStripStandalone item={item} vertical={vertical} visible={visible} />;
});
