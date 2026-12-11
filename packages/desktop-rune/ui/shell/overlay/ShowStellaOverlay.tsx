import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ShowStellaInk, ShowStellaOverlayState } from "@stella/contracts/desktop/show-stella";
import { ShowStellaRecorder } from "../../features/show-stella/show-stella-recorder";
import { viewAtom } from "@/platform/view-state/view-state";
import { useT } from "@/shared/i18n";
import { Icon, Icons } from "../../kit";
import { systemFontFamily } from "../../theme/system-font";
import type { VectorPath } from "../../../host/rune-jsx/props";
import { useAuxWindow } from "../aux-window";
import { ShowStellaReviewCard } from "./ShowStellaReviewCard";
import { fontSize, radius, fixed, alpha } from "../../theme";

const INK_COLOR = fixed.recorder.mark;
const INK_WIDTH = 4.5;
const INK_PAD = Math.ceil(INK_WIDTH) + 4;
const INK_HOLD_MS = 1_400;
const INK_FADE_MS = 600;
const INK_COALESCE_MS = 16;
const PIN_PULSE_MS = 350;
const PIN_LABEL_MS = 1_200;
const HINT_MS = 4_000;
const HINT_FULL_TIMES = 3;

const ORIGIN_ZERO = { left: 0, top: 0 } as const;
const INK_FADE_MOTION = { dur: INK_FADE_MS / 1000, bounce: 0 } as const;
const PIN_PULSE_ENTER = { scale: 0.25, opacity: 1, dur: PIN_PULSE_MS / 1000, bounce: 0 } as const;
const PIN_LABEL_ENTER = { opacity: 1, dur: PIN_LABEL_MS / 1000, bounce: 0 } as const;
const BAR_SHADOWS = [{ x: 0, y: 6, blur: 24, color: fixed.shade(0.22) }];
const BAR_ENTER = { opacity: 0, y: -6, dur: 0.16, bounce: 0 } as const;
const HINT_MOTION = { dur: 0.32, bounce: 0 } as const;

type DrawnStroke = { id: number; points: Array<[number, number]>; done: boolean };
type DrawnPin = { id: number; number: number; x: number; y: number };

const hintsShown = viewAtom("showStella.hintsShown", 0);

const formatClock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/** Self-contained 1 Hz clock aligned to second boundaries so ticking never re-renders strokes, pins, or the bar. */
const RecordingClock = memo(function RecordingClock({ startedAtMs }: { startedAtMs: number }) {
  const [seconds, setSeconds] = useState(() => Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)));
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = () => {
      const elapsed = Math.max(0, Date.now() - startedAtMs);
      const nextSeconds = Math.floor(elapsed / 1000);
      setSeconds((prev) => (prev === nextSeconds ? prev : nextSeconds));
      const delay = Math.max(16, 1000 - (elapsed % 1000) + 8);
      timer = setTimeout(tick, delay);
    };
    tick();
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [startedAtMs]);
  return (
    <text mono size={fontSize.sm} weight={500} lineHeight={12.5} features="'tnum' 1" minW={34} color={fixed.recorder.ink}>
      {formatClock(seconds)}
    </text>
  );
});

/** desktop-ui's canvas stroke: quadratic segments through each point's midpoints, optionally shifted by (-ox, -oy). */
const strokePath = (points: Array<[number, number]>, ox = 0, oy = 0): string => {
  const len = points.length;
  if (len === 0) return "";
  const parts = new Array<string>(len + 1);
  parts[0] = `M${points[0]![0] - ox} ${points[0]![1] - oy}`;
  for (let i = 1; i < len - 1; i += 1) {
    const [x, y] = points[i]!;
    const [nx, ny] = points[i + 1]!;
    parts[i] = ` Q${x - ox} ${y - oy} ${(x + nx) / 2 - ox} ${(y + ny) / 2 - oy}`;
  }
  const last = points[len - 1]!;
  parts[len] = ` L${last[0] - ox} ${last[1] - oy}`;
  return parts.join("");
};

const strokeBounds = (points: Array<[number, number]>, maxW: number, maxH: number) => {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < points.length; i += 1) {
    const [x, y] = points[i]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const left = Math.max(0, Math.floor(minX - INK_PAD));
  const top = Math.max(0, Math.floor(minY - INK_PAD));
  const right = Math.min(Math.max(1, maxW), Math.ceil(maxX + INK_PAD));
  const bottom = Math.min(Math.max(1, maxH), Math.ceil(maxY + INK_PAD));
  return { left, top, w: Math.max(1, right - left), h: Math.max(1, bottom - top) };
};

const Stroke = memo(function Stroke({
  stroke,
  width,
  height,
  onGone,
}: {
  stroke: DrawnStroke;
  width: number;
  height: number;
  onGone: (id: number) => void;
}) {
  const [fading, setFading] = useState(false);
  useEffect(() => {
    if (!stroke.done) return;
    const fade = setTimeout(() => setFading(true), INK_HOLD_MS);
    const gone = setTimeout(() => onGone(stroke.id), INK_HOLD_MS + INK_FADE_MS);
    return () => {
      clearTimeout(fade);
      clearTimeout(gone);
    };
  }, [stroke.done, stroke.id, onGone]);

  // While actively drawing, keep stable full-screen geometry without `cache` so the engine's
  // `redraw_vector` fast path updates the live shape in place without rebuilding the tree.
  // Once finished, switch to a tight padded bounding box with `cache` so Rune rasterizes the
  // stroke once into a small GPU tile and fades a single quad instead of full-screen triangles.
  const geometry = useMemo(() => {
    if (!stroke.done || stroke.points.length === 0) {
      const paths: VectorPath[] = [{ d: strokePath(stroke.points), stroke: INK_COLOR, strokeWidth: INK_WIDTH, cap: "round" }];
      return {
        absolute: ORIGIN_ZERO,
        w: width,
        h: height,
        viewBox: [width, height] as [number, number],
        paths,
        cache: false,
      };
    }
    const box = strokeBounds(stroke.points, width, height);
    const paths: VectorPath[] = [{ d: strokePath(stroke.points, box.left, box.top), stroke: INK_COLOR, strokeWidth: INK_WIDTH, cap: "round" }];
    return {
      absolute: { left: box.left, top: box.top },
      w: box.w,
      h: box.h,
      viewBox: [box.w, box.h] as [number, number],
      paths,
      cache: true,
    };
  }, [stroke.points, stroke.done, width, height]);

  return (
    <vector
      absolute={geometry.absolute}
      w={geometry.w}
      h={geometry.h}
      viewBox={geometry.viewBox}
      paths={geometry.paths}
      cache={geometry.cache}
      inert
      opacity={fading ? 0 : 1}
      motion={fading ? INK_FADE_MOTION : undefined}
    />
  );
});

const Pin = memo(function Pin({ pin, onGone }: { pin: DrawnPin; onGone: (id: number) => void }) {
  const family = useMemo(() => systemFontFamily(), []);
  useEffect(() => {
    const gone = setTimeout(() => onGone(pin.id), PIN_LABEL_MS);
    return () => clearTimeout(gone);
  }, [pin.id, onGone]);
  return (
    <>
      <box absolute={{ left: pin.x - 24, top: pin.y - 24 }} w={48} h={48} radius={radius.full} border={INK_COLOR} borderWidth={2} inert opacity={0} enter={PIN_PULSE_ENTER} />
      <box absolute={{ left: pin.x + 5, top: pin.y - 23 }} w={18} h={18} radius={radius.full} center fill={INK_COLOR} inert opacity={0} enter={PIN_LABEL_ENTER}>
        <text family={family} size={fontSize.xs} weight={600} lineHeight={11} color={fixed.white}>
          {String(pin.number)}
        </text>
      </box>
    </>
  );
});

/** Isolated ink layer: subscribes directly to ink updates and coalesces live stroke frames so drawing never re-renders the recording bar. */
const InkLayer = memo(function InkLayer({
  width,
  height,
  onCatch,
}: {
  width: number;
  height: number;
  onCatch: (on: boolean) => void;
}) {
  const { api } = useAuxWindow();
  const [strokes, setStrokes] = useState<Map<number, DrawnStroke>>(() => new Map());
  const [pins, setPins] = useState<Map<number, DrawnPin>>(() => new Map());
  const pendingLiveRef = useRef<Map<number, DrawnStroke>>(new Map());
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastFlushAtRef = useRef(0);
  const onCatchRef = useRef(onCatch);
  onCatchRef.current = onCatch;

  const flushPendingLive = useCallback(() => {
    if (flushTimerRef.current) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    const pending = pendingLiveRef.current;
    if (pending.size === 0) return;
    const batch = Array.from(pending.values());
    pending.clear();
    lastFlushAtRef.current = performance.now();
    setStrokes((prev) => {
      const next = new Map(prev);
      for (const stroke of batch) next.set(stroke.id, stroke);
      return next;
    });
  }, []);

  useEffect(() => {
    const show = api?.showStella;
    if (!show) return;
    return show.onInk((ink: ShowStellaInk) => {
      switch (ink.kind) {
        case "catch":
          onCatchRef.current(ink.on);
          break;
        case "stroke": {
          const entry: DrawnStroke = { id: ink.id, points: ink.points, done: ink.done };
          if (ink.done) {
            pendingLiveRef.current.delete(ink.id);
            setStrokes((prev) => new Map(prev).set(ink.id, entry));
            break;
          }
          pendingLiveRef.current.set(ink.id, entry);
          const now = performance.now();
          if (!flushTimerRef.current && now - lastFlushAtRef.current >= INK_COALESCE_MS) {
            flushPendingLive();
          } else if (!flushTimerRef.current) {
            const wait = Math.max(1, Math.ceil(INK_COALESCE_MS - (now - lastFlushAtRef.current)));
            flushTimerRef.current = setTimeout(flushPendingLive, wait);
          }
          break;
        }
        case "pin":
          setPins((prev) => new Map(prev).set(ink.id, { id: ink.id, number: ink.number, x: ink.x, y: ink.y }));
          break;
        case "undo":
          pendingLiveRef.current.delete(ink.id);
          setStrokes((prev) => {
            if (!prev.has(ink.id)) return prev;
            const next = new Map(prev);
            next.delete(ink.id);
            return next;
          });
          setPins((prev) => {
            if (!prev.has(ink.id)) return prev;
            const next = new Map(prev);
            next.delete(ink.id);
            return next;
          });
          break;
        case "clear":
          pendingLiveRef.current.clear();
          if (flushTimerRef.current) {
            clearTimeout(flushTimerRef.current);
            flushTimerRef.current = null;
          }
          setStrokes((prev) => (prev.size === 0 ? prev : new Map()));
          setPins((prev) => (prev.size === 0 ? prev : new Map()));
          break;
        case "click":
          break;
      }
    });
  }, [api, flushPendingLive]);

  useEffect(() => {
    return () => {
      if (flushTimerRef.current) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
    };
  }, []);

  const strokeGone = useCallback((id: number) => {
    setStrokes((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
  }, []);
  const pinGone = useCallback((id: number) => {
    setPins((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
  }, []);

  if (strokes.size === 0 && pins.size === 0) return null;
  return (
    <>
      {[...strokes.values()].map((stroke) => (
        <Stroke key={stroke.id} stroke={stroke} width={width} height={height} onGone={strokeGone} />
      ))}
      {[...pins.values()].map((pin) => (
        <Pin key={pin.id} pin={pin} onGone={pinGone} />
      ))}
    </>
  );
});

export const ShowStellaOverlay = memo(function ShowStellaOverlay() {
  const t = useT();
  const { api, snapshot } = useAuxWindow();
  const family = useMemo(() => systemFontFamily(), []);
  const barText = useMemo(() => ({ family, size: fontSize.sm, weight: 500, lineHeight: 12.5 }), [family]);
  const [state, setState] = useState<ShowStellaOverlayState>({ phase: "idle" });
  const [hintVisible, setHintVisible] = useState(false);
  const recorder = useRef<{ id: string; recorder: ShowStellaRecorder } | null>(null);
  const stoppingRecorder = useRef<{ id: string; recorder: ShowStellaRecorder } | null>(null);
  const interactive = useRef(false);
  const hoveringBar = useRef(false);
  const hoveringCard = useRef(false);
  const [catching, setCatching] = useState(false);
  const catchingRef = useRef(false);
  const doneRect = useRef<{ x: number; y: number; w: number; h: number } | null>(null);
  const recording = state.phase === "recording";

  const handleCatch = useCallback((on: boolean) => {
    if (catchingRef.current === on) return;
    catchingRef.current = on;
    setCatching(on);
  }, []);

  useEffect(() => {
    const show = api?.showStella;
    if (!show) return;
    const stopRecorder = async (captureId: string) => {
      const current = recorder.current;
      if (!current || current.id !== captureId) {
        await show.recorderStopped({ captureId, wav: null, videoMimeType: null, error: "not recording" });
        return;
      }
      recorder.current = null;
      stoppingRecorder.current = current;
      const result = await current.recorder
        .stop()
        .catch((error: unknown) => ({ captureId, wav: null, videoMimeType: null, error: (error as Error)?.message ?? "stop failed" }))
        .finally(() => {
          if (stoppingRecorder.current === current) stoppingRecorder.current = null;
        });
      await show.recorderStopped(result);
    };
    const abortActiveRecorders = () => {
      const active = recorder.current;
      if (active) {
        recorder.current = null;
        void active.recorder.stop({ discard: true }).catch(() => undefined);
      }
      const stopping = stoppingRecorder.current;
      if (stopping) {
        void stopping.recorder.stop({ discard: true }).catch(() => undefined);
      }
    };
    const cleanups = [
      show.onOverlayState((next) => {
        setState(next);
        if (next.phase === "idle") {
          abortActiveRecorders();
          return;
        }
        if (next.phase !== "recording" || recorder.current?.id === next.captureId) return;
        abortActiveRecorders();
        const instance = new ShowStellaRecorder(next.recorder, show);
        recorder.current = { id: next.captureId, recorder: instance };
        instance.begin().catch((error: unknown) => {
          if (recorder.current?.recorder === instance) recorder.current = null;
          void instance.stop({ discard: true });
          show.recorderFailed({ captureId: next.captureId, message: (error as Error)?.message ?? "The screen couldn't be recorded." });
        });
      }),
      show.onStopRecorder(({ captureId }) => void stopRecorder(captureId)),
    ];
    return () => {
      cleanups.forEach((cleanup) => cleanup?.());
      abortActiveRecorders();
    };
  }, [api]);

  const captureId = state.phase === "recording" ? state.captureId : null;
  const nativeControls = state.phase === "recording" && state.nativeControls;

  const report = useCallback(() => {
    if (!captureId) return;
    const rect = nativeControls ? doneRect.current : null;
    api?.showStella?.overlayInfo({
      captureId,
      done: rect ? { x: rect.x + snapshot.bounds.x, y: rect.y + snapshot.bounds.y, width: rect.w, height: rect.h } : null,
      strings: {
        title: t("app.chat.contextChips.showCapture.title", { duration: "{duration}" }),
        preparing: t("app.chat.contextChips.showCapture.preparing"),
        failed: t("app.chat.contextChips.showCapture.failed"),
        note: t("features.showStella.review.note"),
        send: t("features.showStella.review.send"),
        open: t("features.showStella.review.open"),
        discard: t("features.showStella.review.discard"),
      },
    });
  }, [api, captureId, nativeControls, snapshot.bounds.x, snapshot.bounds.y, t]);

  useEffect(() => {
    if (!captureId) return;
    const frame = setTimeout(report, 16);
    const settled = setTimeout(report, 450);
    return () => {
      clearTimeout(frame);
      clearTimeout(settled);
    };
  }, [captureId, hintVisible, report]);

  useEffect(() => {
    if (!captureId) return;
    const seen = hintsShown.get();
    hintsShown.set(seen + 1);
    setHintVisible(true);
    const timer = setTimeout(() => setHintVisible(false), seen < HINT_FULL_TIMES ? HINT_MS : HINT_MS / 2);
    return () => clearTimeout(timer);
  }, [captureId]);

  const syncInteractive = useCallback(() => {
    const next = hoveringBar.current || hoveringCard.current || catchingRef.current;
    if (interactive.current === next) return;
    interactive.current = next;
    api?.overlay?.setInteractive(next);
  }, [api]);

  useEffect(() => {
    syncInteractive();
  }, [catching, syncInteractive]);

  useEffect(() => {
    if (recording) return;
    hoveringBar.current = false;
    catchingRef.current = false;
    setCatching(false);
    if (state.phase !== "review") hoveringCard.current = false;
    syncInteractive();
  }, [recording, state.phase, syncInteractive]);

  if (state.phase === "idle") return null;
  if (state.phase === "review") {
    return (
      <ShowStellaReviewCard
        key={state.captureId}
        state={state}
        onHover={(hovered) => {
          hoveringCard.current = hovered;
          syncInteractive();
        }}
      />
    );
  }
  // macOS keeps the overlay below the menu bar, so the display's top edge can
  // sit above the window; keep the edge and bar where they can be seen.
  const display =
    state.phase === "recording"
      ? (() => {
          const top = Math.max(state.display.y, 0);
          return { ...state.display, y: top, height: state.display.height - (top - state.display.y) };
        })()
      : null;
  const shift = process.platform === "darwin" ? "⇧" : "Shift";
  const { width, height } = snapshot.bounds;

  return (
    <>
      {display && catching ? <box absolute={{ left: display.x, top: display.y }} w={display.width} h={display.height} fill={fixed.shade(0.004)} cursor="crosshair" /> : null}
      {display ? <box absolute={{ left: display.x, top: display.y }} w={display.width} h={display.height} border={alpha(fixed.recorder.red, 0.6)} borderWidth={2} inert /> : null}
      <InkLayer width={width} height={height} onCatch={handleCatch} />
      {display && state.phase === "recording" ? (
        <row absolute={{ left: display.x, top: display.y + 14 }} w={display.width} justify="center">
          <row
            align="center"
            gap={12}
            h={34}
            pl={14}
            pr={4}
            radius={radius.lg}
            fill={alpha(fixed.recorder.panel, 0.94)}
            shadows={BAR_SHADOWS}
            inert={nativeControls}
            enter={BAR_ENTER}
            onHover={(inside) => {
              if (nativeControls && inside) return;
              hoveringBar.current = inside;
              syncInteractive();
            }}
          >
            <box mr={-6}>
              <Icon icon={Icons.stella.Record} size={14} strokeWidth={1.75} color={fixed.recorder.red} />
            </box>
            <RecordingClock startedAtMs={state.startedAtMs} />
            <box maxW={hintVisible ? 420 : 0} ml={hintVisible ? 0 : -12} opacity={hintVisible ? 1 : 0} clip={0} motion={HINT_MOTION}>
              <text {...barText} color={fixed.recorder.muted} nowrap>
                {state.inkAvailable ? t("features.showStella.hint", { shift }) : t("features.showStella.hintNoInk")}
              </text>
            </box>
            <box
              role="button"
              h={26}
              px={11}
              gap={7}
              center
              radius={radius.sm}
              fill={fixed.recorder.ink}
              hoverFill={fixed.white}
              cursor="pointer"
              onLayout={(r) => {
                doneRect.current = { x: r.x, y: r.y, w: r.w, h: r.h };
              }}
              onPress={() => {
                hoveringBar.current = false;
                syncInteractive();
                api?.showStella?.done();
              }}
            >
              <box w={8} h={8} radius={radius.xs} fill={fixed.recorder.red} />
              <text family={family} size={fontSize.sm} weight={600} lineHeight={12.5} color={fixed.recorder.panel}>
                {t("features.showStella.done")}
              </text>
            </box>
          </row>
        </row>
      ) : null}
    </>
  );
});
