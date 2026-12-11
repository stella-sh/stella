import { useEffect } from "react";
import { useDocumentVisible } from "@/shared/hooks/use-document-visible";
import { useViewport } from "../../kit/viewport";
import { useLookText, useSceneIdle, useSceneLive, useSceneTick } from "../seams";
import { ops, runFrame, settle, useTempo } from "./ops";
import { C } from "./palette";
import { WORDS } from "./words";

/** With hands off the app the console at rest barely moves, an analysis slows, and a sequence still plays in full. */
const IDLE_FPS: Record<number, number> = { 30: 30, 15: 4, 10: 1 };

/** Held still (reduced motion, or the window out of focus), the console's clocks and counters still read true: they are read this often. */
const READOUT_MS = 1000;

/** The console's ground, solid black, and its clock: every pane draws from the one frame this runs. */
export function Scene() {
  const width = useViewport((value) => value);
  const height = useViewport((_, value) => value);
  const t = useLookText(WORDS);
  const tempo = useTempo();
  const live = useSceneLive();
  const away = useSceneIdle();
  const visible = useDocumentVisible();

  useSceneTick(runFrame, { fps: tempo, idleFps: IDLE_FPS[tempo] ?? 1 });
  useEffect(() => {
    const now = performance.now();
    ops.live = live;
    ops.away = away;
    if (!live) settle(now);
    runFrame(now);
  }, [live, away, width, height, t]);

  useEffect(() => {
    if (live || !visible) return;
    const timer = setInterval(() => runFrame(performance.now()), READOUT_MS);
    return () => clearInterval(timer);
  }, [live, visible]);

  return <box id="ops-scene" absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill={C.black} />;
}
