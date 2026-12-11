import { memo, useEffect, useRef, useState } from "react";
import { TRACE_SLOT_MS, type TaskTrace } from "@stella/contracts/backend/activity";
import type { HostElement } from "../../../host/reconciler";
import { useDocumentVisible } from "@/shared/hooks/use-document-visible";
import { useWindowFocus } from "@/shared/hooks/use-window-focus";
import { useReducedMotion } from "@/shared/lib/interface-preferences";
import { useRetainedSurfaceActive, useSurfaceCovered } from "../../kit";
import { useTokens } from "../../theme";
import { blend, inkPaths, LAND_MS, MIN_DRAW_MS, sceneOf, seedOf, type InkLook, type InkScene, type InkState } from "./ink-paths";

const useNowSlot = (live: boolean): number => {
  const [slot, setSlot] = useState(() => Math.floor(Date.now() / TRACE_SLOT_MS));
  useEffect(() => {
    if (!live) return;
    let timer: number;
    const arm = () => {
      const now = Date.now();
      setSlot(Math.floor(now / TRACE_SLOT_MS));
      timer = window.setTimeout(arm, TRACE_SLOT_MS - (now % TRACE_SLOT_MS) + 20);
    };
    arm();
    return () => window.clearTimeout(timer);
  }, [live]);
  return slot;
};

export const TaskInk = memo(function TaskInk({
  trace,
  state,
  id,
  startedAtMs,
  w,
  h,
}: {
  trace: TaskTrace;
  state: InkState;
  id: string;
  startedAtMs?: number | null;
  w: number;
  h: number;
}) {
  const t = useTokens();
  const nowSlot = useNowSlot(state !== "paused");
  const reducedMotion = useReducedMotion();
  const documentVisible = useDocumentVisible();
  const surfaceActive = useRetainedSurfaceActive();
  const covered = useSurfaceCovered();
  const focused = useWindowFocus();
  const animate = documentVisible && surfaceActive && !covered && focused && !reducedMotion;
  const target = sceneOf(trace, state, nowSlot, startedAtMs);
  const look: InkLook = { ink: t.c.textStrong, dim: state === "paused" ? 0.6 : 1, seed: seedOf(id), w, h };
  const targetKey = `${Math.floor(trace.at / TRACE_SLOT_MS)}|${trace.acts.join(",")}|${target.firstSlot}|${target.waitFrom}|${target.now}`;
  const lookKey = `${look.ink}|${look.dim}|${look.seed}|${w}|${h}`;
  const vector = useRef<HostElement | null>(null);
  const shown = useRef<{ scene: InkScene; key: string; look: string } | null>(null);
  const [initialPaths] = useState(() => {
    shown.current = { scene: target, key: targetKey, look: lookKey };
    return inkPaths(target, look);
  });
  const latest = useRef({ target, look });
  latest.current = { target, look };

  useEffect(() => {
    const { target: to, look: drawLook } = latest.current;
    const held = shown.current;
    if (held && held.key === targetKey && held.look === lookKey) return;
    const draw = (scene: InkScene, key: string) => {
      shown.current = { scene, key, look: lookKey };
      vector.current?.set({ paths: inkPaths(scene, drawLook) });
    };
    if (!animate || !held || held.key === targetKey) {
      draw(to, targetKey);
      return;
    }
    const from = held.scene;
    const start = performance.now();
    let drawn = 0;
    let frame = 0;
    const tick = () => {
      const now = performance.now();
      const progress = (now - start) / LAND_MS;
      if (progress >= 1) {
        draw(to, targetKey);
        return;
      }
      if (now - drawn >= MIN_DRAW_MS) {
        drawn = now;
        draw(blend(from, to, progress), "");
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [targetKey, lookKey, animate]);

  return <vector ref={vector} w={w} h={h} viewBox={[w, h]} cache inert shrink={false} paths={initialPaths} />;
});
