import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { radius, useTokens, fixed } from "../../theme";
import { Icons, Notice } from "../../kit";
import type { SurfacePointer } from "../../../host/rune-jsx/props";
import { useWindowKeys } from "../window-keys";
import { useAuxWindow } from "../aux-window";

type Point = { x: number; y: number };
type Bounds = { x: number; y: number; width: number; height: number };

type PreparedRegionCaptureResult = {
  screenshot: { dataUrl: string; width: number; height: number } | null;
  window: { app: string; title: string; bounds: Bounds } | null;
};

type VacuumState = { clickPoint: Point; bounds: Bounds; thumbnail: string; result: PreparedRegionCaptureResult };

const MIN_SELECTION_SIZE = 6;
const HOVER_PREVIEW_DEBOUNCE_MS = 100;
const HOVER_PREVIEW_MOVE_THRESHOLD_PX = 6;
const DRAG_COALESCE_MS = 16;
const VACUUM_MS = 650;
const DIM = fixed.shade(0.12);
const FULL_INSET = { left: 0, top: 0, right: 0, bottom: 0 } as const;
const HINT_INSET = { left: 16, top: 16 } as const;
const VACUUM_MOTION = { dur: VACUUM_MS / 1000, bounce: 0 } as const;

const InstructionBanner = memo(function InstructionBanner() {
  const tokens = useTokens();
  return (
    <box absolute={HINT_INSET} w={540} pt={2} pb={2} pl={12} pr={12} radius={radius.lg} border={tokens.c.border} fill={tokens.c.card} shadows={tokens.shadow.overlay} inert>
      <Notice id="region-capture-hint" icon={Icons.stella.Crop} size="sm">
        Click to capture window - drag to capture region - Right-click or Esc to cancel
      </Notice>
    </box>
  );
});

const SelectionMask = memo(function SelectionMask({ selection }: { selection: Bounds }) {
  return (
    <>
      <box absolute={{ left: 0, top: 0, right: 0 }} h={selection.y} fill={DIM} inert />
      <box absolute={{ left: 0, top: selection.y + selection.height, right: 0, bottom: 0 }} fill={DIM} inert />
      <box absolute={{ left: 0, top: selection.y }} w={selection.x} h={selection.height} fill={DIM} inert />
      <box absolute={{ left: selection.x + selection.width, top: selection.y, right: 0 }} h={selection.height} fill={DIM} inert />
      <box absolute={{ left: selection.x, top: selection.y }} w={selection.width} h={selection.height} border={fixed.light(0.7)} borderWidth={1} inert />
    </>
  );
});

/**
 * desktop-ui's WebGL vortex as Rune motion: the capture shrinks into the point that was clicked
 * (or the selection's centre) and fades, over the same 650 ms.
 */
function Vacuum({ vacuum, onDone }: { vacuum: VacuumState; onDone: () => void }) {
  const [collapsed, setCollapsed] = useState(false);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    const frame = setTimeout(() => setCollapsed(true), 16);
    const finish = setTimeout(() => done.current(), VACUUM_MS);
    return () => {
      clearTimeout(frame);
      clearTimeout(finish);
    };
  }, []);
  const { bounds, clickPoint } = vacuum;
  const origin: [number, number] = [(clickPoint.x - bounds.x) / bounds.width, (clickPoint.y - bounds.y) / bounds.height];
  return (
    <image
      src={vacuum.thumbnail}
      absolute={{ left: bounds.x, top: bounds.y }}
      w={bounds.width}
      h={bounds.height}
      fit="stretch"
      inert
      origin={origin}
      scale={collapsed ? 0.02 : 1}
      rotate={collapsed ? (14 * Math.PI) / 180 : 0}
      opacity={collapsed ? 0 : 1}
      motion={VACUUM_MOTION}
    />
  );
}

export const RegionCapture = memo(function RegionCapture() {
  const { api, snapshot } = useAuxWindow();
  const captureApi = api?.capture;
  const overlayApi = api?.overlay;
  const [startPoint, setStartPoint] = useState<Point | null>(null);
  const [currentPoint, setCurrentPoint] = useState<Point | null>(null);
  const [vacuum, setVacuum] = useState<VacuumState | null>(null);
  const [isPreparingCapture, setIsPreparingCapture] = useState(false);
  const [dimSuppressedAfterVacuum, setDimSuppressedAfterVacuum] = useState(false);
  const hoverPointRef = useRef<Point | null>(null);
  const lastProbedPointRef = useRef<Point | null>(null);
  const lastProbeAtRef = useRef(0);
  const hoverPreviewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragFrameTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDragPointRef = useRef<Point | null>(null);
  const lastDragCommitAtRef = useRef(0);
  const releaseGenRef = useRef(0);
  const startRef = useRef<Point | null>(null);
  const currentRef = useRef<Point | null>(null);
  const vacuumRef = useRef<VacuumState | null>(null);
  const preparingRef = useRef(false);
  startRef.current = startPoint;
  currentRef.current = currentPoint;
  vacuumRef.current = vacuum;
  preparingRef.current = isPreparingCapture;

  const selection = useMemo(
    () =>
      startPoint && currentPoint
        ? { x: Math.min(startPoint.x, currentPoint.x), y: Math.min(startPoint.y, currentPoint.y), width: Math.abs(startPoint.x - currentPoint.x), height: Math.abs(startPoint.y - currentPoint.y) }
        : null,
    [startPoint, currentPoint],
  );

  const cancelPendingDragFrame = useCallback(() => {
    if (dragFrameTimerRef.current) {
      clearTimeout(dragFrameTimerRef.current);
      dragFrameTimerRef.current = null;
    }
    pendingDragPointRef.current = null;
  }, []);

  const clearSelection = useCallback(() => {
    cancelPendingDragFrame();
    startRef.current = null;
    currentRef.current = null;
    setStartPoint(null);
    setCurrentPoint(null);
    setDimSuppressedAfterVacuum(false);
  }, [cancelPendingDragFrame]);

  const clearWindowPreview = useCallback(() => {
    if (hoverPreviewTimerRef.current) {
      clearTimeout(hoverPreviewTimerRef.current);
      hoverPreviewTimerRef.current = null;
    }
    hoverPointRef.current = null;
    lastProbedPointRef.current = null;
    overlayApi?.hideWindowHighlight?.();
  }, [overlayApi]);

  useEffect(() => {
    return () => {
      releaseGenRef.current += 1;
      if (hoverPreviewTimerRef.current) {
        clearTimeout(hoverPreviewTimerRef.current);
        hoverPreviewTimerRef.current = null;
      }
      if (dragFrameTimerRef.current) {
        clearTimeout(dragFrameTimerRef.current);
        dragFrameTimerRef.current = null;
      }
    };
  }, []);

  const probeLatestHoverPoint = useCallback(() => {
    const latest = hoverPointRef.current;
    if (!latest) return;
    const prev = lastProbedPointRef.current;
    if (prev && Math.abs(prev.x - latest.x) + Math.abs(prev.y - latest.y) < HOVER_PREVIEW_MOVE_THRESHOLD_PX) return;
    lastProbedPointRef.current = latest;
    lastProbeAtRef.current = performance.now();
    overlayApi?.previewWindowHighlightAtPoint?.(latest);
  }, [overlayApi]);

  const previewWindowAtPoint = useCallback(
    (point: Point) => {
      hoverPointRef.current = point;
      if (hoverPreviewTimerRef.current) return;
      if (performance.now() - lastProbeAtRef.current >= HOVER_PREVIEW_DEBOUNCE_MS) probeLatestHoverPoint();
      hoverPreviewTimerRef.current = setTimeout(() => {
        hoverPreviewTimerRef.current = null;
        probeLatestHoverPoint();
      }, HOVER_PREVIEW_DEBOUNCE_MS);
    },
    [probeLatestHoverPoint],
  );

  const cancel = useCallback(() => {
    releaseGenRef.current += 1;
    setIsPreparingCapture(false);
    captureApi?.cancelRegion?.();
    clearWindowPreview();
    clearSelection();
  }, [captureApi, clearSelection, clearWindowPreview]);

  useWindowKeys(["escape"], cancel, true, snapshot.id);

  const finishVacuum = useCallback(() => {
    setVacuum((current) => {
      if (current) captureApi?.commitPreparedRegionCapture?.(current.result);
      return null;
    });
    setDimSuppressedAfterVacuum(true);
    setIsPreparingCapture(false);
  }, [captureApi]);

  const release = useCallback(
    async (at: Point) => {
      const start = startRef.current;
      if (!start) return;
      const gen = ++releaseGenRef.current;
      cancelPendingDragFrame();
      clearWindowPreview();
      const endPoint = at;
      const resolvedSelection = { x: Math.min(start.x, endPoint.x), y: Math.min(start.y, endPoint.y), width: Math.abs(start.x - endPoint.x), height: Math.abs(start.y - endPoint.y) };
      if (resolvedSelection.width < MIN_SELECTION_SIZE || resolvedSelection.height < MIN_SELECTION_SIZE) {
        setIsPreparingCapture(true);
        clearSelection();
        const getWindowCapture = captureApi?.getWindowCapture;
        if (!getWindowCapture) {
          captureApi?.submitRegionClick?.(endPoint);
          return;
        }
        const capture = await getWindowCapture(endPoint);
        if (releaseGenRef.current !== gen) return;
        if (capture) {
          setIsPreparingCapture(false);
          setVacuum({ clickPoint: endPoint, ...capture });
        } else {
          captureApi?.submitRegionClick?.(endPoint);
        }
        return;
      }
      const centerPoint = { x: resolvedSelection.x + Math.round(resolvedSelection.width / 2), y: resolvedSelection.y + Math.round(resolvedSelection.height / 2) };
      setIsPreparingCapture(true);
      clearSelection();
      const prepareRegionSelection = captureApi?.prepareRegionSelection;
      if (prepareRegionSelection) {
        const result = await prepareRegionSelection(resolvedSelection);
        if (releaseGenRef.current !== gen) return;
        if (result?.screenshot) {
          setIsPreparingCapture(false);
          setVacuum({ clickPoint: centerPoint, bounds: resolvedSelection, thumbnail: result.screenshot.dataUrl, result });
          return;
        }
      }
      if (releaseGenRef.current !== gen) return;
      captureApi?.submitRegionSelection?.(resolvedSelection);
    },
    [cancelPendingDragFrame, captureApi, clearSelection, clearWindowPreview],
  );

  const scheduleDragPoint = useCallback((point: Point) => {
    const prev = pendingDragPointRef.current ?? currentRef.current;
    if (prev && prev.x === point.x && prev.y === point.y) return;
    pendingDragPointRef.current = point;
    const now = performance.now();
    if (!dragFrameTimerRef.current && now - lastDragCommitAtRef.current >= DRAG_COALESCE_MS) {
      lastDragCommitAtRef.current = now;
      pendingDragPointRef.current = null;
      currentRef.current = point;
      setCurrentPoint(point);
      return;
    }
    if (dragFrameTimerRef.current) return;
    const wait = Math.max(1, Math.ceil(DRAG_COALESCE_MS - (now - lastDragCommitAtRef.current)));
    dragFrameTimerRef.current = setTimeout(() => {
      dragFrameTimerRef.current = null;
      const latest = pendingDragPointRef.current;
      pendingDragPointRef.current = null;
      if (!latest || !startRef.current) return;
      lastDragCommitAtRef.current = performance.now();
      currentRef.current = latest;
      setCurrentPoint((previous) => (previous && previous.x === latest.x && previous.y === latest.y ? previous : latest));
    }, wait);
  }, []);

  const onPointer = useCallback(
    (e: SurfacePointer) => {
      const point = { x: e.x, y: e.y };
      if (e.kind === "down") {
        if (e.button === "right") {
          cancel();
          return;
        }
        if (e.button !== "left") return;
        releaseGenRef.current += 1;
        cancelPendingDragFrame();
        setIsPreparingCapture(false);
        clearWindowPreview();
        lastDragCommitAtRef.current = performance.now();
        startRef.current = point;
        currentRef.current = point;
        setStartPoint(point);
        setCurrentPoint(point);
        return;
      }
      if (e.kind === "move") {
        if (!startRef.current) {
          if (!vacuumRef.current && !preparingRef.current) previewWindowAtPoint(point);
          return;
        }
        scheduleDragPoint(point);
        return;
      }
      if (e.kind === "up" && e.button === "left") void release(point);
    },
    [cancel, cancelPendingDragFrame, clearWindowPreview, previewWindowAtPoint, release, scheduleDragPoint],
  );

  return (
    <box absolute={FULL_INSET} cursor="crosshair">
      <surface absolute={FULL_INSET} fill={fixed.shade(0.01)} cursor="crosshair" focusable autoFocus onPointer={onPointer} />
      {!selection && !vacuum && !isPreparingCapture && !dimSuppressedAfterVacuum ? <box absolute={FULL_INSET} fill={DIM} inert /> : null}
      {selection ? <SelectionMask selection={selection} /> : null}
      {vacuum ? <Vacuum key={vacuum.thumbnail} vacuum={vacuum} onDone={finishVacuum} /> : null}
      <InstructionBanner />
    </box>
  );
});
