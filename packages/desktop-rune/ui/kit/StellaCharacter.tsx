import { memo, useEffect, useLayoutEffect, useMemo, useReducer, useRef, type MutableRefObject, type ReactNode } from "react";
import type { StellaCharacterShape, StellaCharacterState } from "@/ui/stella-character/rig-model";
import { MarkDirector } from "./stella-mark/director";
import type { MarkNode, MarkScene } from "./stella-mark/scene";
import { STATUS_STEP_MS, steppedLoop, type Pose } from "./stella-mark/tracks";
import type { Loop } from "../../host/rune-jsx/props";
import { onPhone } from "../shell/phone";
import { useTokens } from "../theme";
import { useInterfacePreferences } from "@/shared/lib/interface-preferences";

export type StellaCharacterProps = {
  size: number | null;
  state?: StellaCharacterState;
  shape?: StellaCharacterShape;
  ink?: "aurora" | "vivid";
  eyeColor?: string;
  glow?: boolean;
  paused?: boolean;
  followPointer?: boolean;
  handleRef?: MutableRefObject<StellaMarkHandle | null>;
};

export type StellaMarkHandle = {
  readonly state: StellaCharacterState;
  setState(state: StellaCharacterState): void;
  readonly shape: StellaCharacterShape;
  setShape(shape: StellaCharacterShape): void;
  setGaze(p: { x: number; y: number } | null): void;
  sparkle(count?: number): void;
  pause(): void;
  resume(): void;
};

const resolveVar = (value: string, vars: Record<string, string>) =>
  value.includes("var(")
    ? value.replace(/var\((--[\w-]+)(?:,\s*([^)]+))?\)/g, (_m, name: string, fallback?: string) => vars[name] ?? fallback?.trim() ?? "#000")
    : value;

/**
 * The phone draws its status marks on the beat its shimmering labels and spinners step on (20 a
 * second) rather than at the display's rate: a mark that turns over a running task is on screen
 * for as long as anything runs (hours), and each of its frames is a frame of the whole app's.
 */
const PHONE_MARK_FPS = 1000 / STATUS_STEP_MS;

/**
 * The phone's working marks (top pill, chat indicator) sit in a box with this opacity: just under
 * 1, it draws the mark as a layer of its own and looks the same. The 1.2.0 binary's Rune redraws
 * small damaged regions (a stepping mark) through subtargets that keep the image atlas pages
 * there were when they last bound, so a sprite sheet placed on a page added later drew blank
 * there and the mark blinked; a layer binds the pages it draws. Rune aa2af4ebd fixes the
 * subtargets: remove this once 1.2.0 is no longer served.
 */
export const PHONE_MARK_LAYER_OPACITY = 0.999;

const spins = new Map<string, Loop | null>();
/** A spinner's turn in steps of `stepMs`, all on the same beat. */
function steppedSpin(period: number, stepMs: number): Loop | null {
  const key = `${period}|${stepMs}`;
  let loop = spins.get(key);
  if (loop === undefined) {
    const n = Math.max(2, Math.round((period * 1000) / stepMs));
    loop = steppedLoop(Array.from({ length: n }, (_, k) => ({ rotate: (k / n) * Math.PI * 2 })), stepMs, { repeat: true, origin: [0.5, 0.5] });
    spins.set(key, loop);
  }
  return loop;
}

const still = (p: Pose) => ({ x: p.x, y: p.y, scale: p.scale, rotate: p.rotate, opacity: p.opacity });

type Drawable = Exclude<MarkNode, { kind: "eyes" }>;

/** The scene's elements bottom to top, its eyes resolved to the drawing they show. */
function drawables(scene: MarkScene): Drawable[] {
  const out: Drawable[] = [];
  const add = (node: MarkNode | null) => {
    if (!node) return;
    if (node.kind === "eyes") add(scene.eyes?.(node.motion) ?? null);
    else out.push(node);
  };
  scene.layers.forEach(add);
  add(scene.burst);
  return out;
}

/** Sprite sheets and stills are rasterized by the engine, big ones off its UI thread; a spinning icon draws at once. */
const rasterized = (node: Drawable) => node.kind !== "spinIcon";

const ENGINE_TELLS_DRAWN =
  typeof process !== "undefined" && (process.env?.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/u).includes("vector-drawn");

/** How long a scene change may keep the drawing before it up while its own rasters are still on their way. */
const HOLD_MAX_MS = 400;

function renderNode(node: Drawable, hidden: boolean, onDrawn: (() => void) | undefined): ReactNode {
  switch (node.kind) {
    case "flip":
      return (
        <box key={node.key} absolute={{ left: node.x, top: node.y }} w={node.layout.clipW} h={node.layout.clipH} clip={0} hidden={hidden} enter="none" exit="none">
          <vector absolute={{ left: 0, top: 0 }} w={node.layout.w} h={node.layout.h} svg={node.svg} onDrawn={onDrawn} enter="none" exit="none" {...(node.loop ? { loop: node.loop } : still(node.still))} />
        </box>
      );
    case "image":
      return <vector key={node.key} absolute={{ left: node.x, top: node.y }} w={node.w} h={node.h} svg={node.svg} hidden={hidden} onDrawn={onDrawn} enter="none" exit="none" />;
    case "spinIcon":
      return (
        <icon
          key={node.key}
          absolute={{ left: 0, top: 0 }}
          name={node.name}
          svg={node.svg}
          view={node.view}
          size={node.size}
          color={node.color}
          opacity={node.opacity}
          hidden={hidden}
          enter="none"
          exit="none"
          loop={(node.stepMs ? steppedSpin(node.period, node.stepMs) : null) ?? { kind: "rotation", period: node.period, essential: true }}
        />
      );
  }
}

/**
 * The mark swaps whole drawings (a transition strip, then the steady loop, new eyes), each a new element whose sprite
 * sheet the engine rasterizes off its UI thread, so a swap done in one commit showed no mark at all for a few frames.
 * With an engine that says when a drawing is in (`vector-drawn`), the new elements mount hidden under the ones on
 * screen and take over in one commit once every one of them is drawn. Elements both scenes share stay as they are.
 */
function useDrawnSwap(scene: MarkScene): ReactNode[] {
  const wanted = useMemo(() => drawables(scene), [scene]);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const shown = useRef<Drawable[]>([]);
  const drawn = useRef(new Set<string>());
  const handlers = useRef(new Map<string, () => void>());
  const heldSince = useRef<number | null>(null);
  const onDrawn = (key: string) => {
    let handler = handlers.current.get(key);
    if (!handler) {
      handler = () => {
        if (drawn.current.has(key)) return;
        drawn.current.add(key);
        redraw();
      };
      handlers.current.set(key, handler);
    }
    return handler;
  };
  const shownKeys = new Set(shown.current.map((node) => node.key));
  const pending = ENGINE_TELLS_DRAWN ? wanted.filter((node) => rasterized(node) && !shownKeys.has(node.key) && !drawn.current.has(node.key)) : [];
  const front = pending.length ? shown.current : wanted;
  const frontKeys = pending.length ? shownKeys : new Set(wanted.map((node) => node.key));

  useLayoutEffect(() => {
    shown.current = front;
    const live = new Set([...frontKeys, ...wanted.map((node) => node.key)]);
    for (const key of drawn.current) if (!live.has(key)) drawn.current.delete(key);
    for (const key of handlers.current.keys()) if (!live.has(key)) handlers.current.delete(key);
  });

  const holding = pending.length > 0;
  useEffect(() => {
    if (!holding) {
      heldSince.current = null;
      return;
    }
    heldSince.current ??= performance.now();
    const timer = setTimeout(() => {
      for (const node of wanted) drawn.current.add(node.key);
      redraw();
    }, Math.max(0, heldSince.current + HOLD_MAX_MS - performance.now()));
    return () => clearTimeout(timer);
  }, [holding, wanted]);

  const listen = (key: string) => (ENGINE_TELLS_DRAWN ? onDrawn(key) : undefined);
  const out = front.map((node) => renderNode(node, false, listen(node.key)));
  if (holding) for (const node of wanted) if (!frontKeys.has(node.key)) out.push(renderNode(node, true, listen(node.key)));
  return out;
}

export const StellaCharacter = memo(function StellaCharacter({ size, state = "idle", shape = "star", ink = "aurora", eyeColor, glow = false, paused = false, handleRef }: StellaCharacterProps) {
  const t = useTokens();
  const px = size ?? 22;
  const eye = resolveVar(eyeColor ?? "var(--stella-mark-bg, #101014)", t.vars);
  const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  const reduced = useInterfacePreferences().reduceMotion === "on";
  const key = `${px}|${ink}|${glow}|${eye}|${dpr}|${reduced}`;
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const live = useRef<{ key: string; director: MarkDirector } | null>(null);
  const wanted = useRef({ state, shape, paused });
  wanted.current = { state, shape, paused };
  if (!live.current || live.current.key !== key) {
    live.current = { key, director: new MarkDirector({ size: px, ink, eye, glow, dpr, ...(onPhone() ? { maxFps: PHONE_MARK_FPS } : {}) }, state, shape, paused, reduced) };
  }
  const director = live.current.director;

  useLayoutEffect(() => {
    director.start(bump);
    const w = wanted.current;
    director.setState(w.state);
    director.setShape(w.shape);
    if (w.paused) director.pause();
    else director.resume();
    return () => director.dispose();
  }, [director]);

  useEffect(() => {
    director.setState(state);
  }, [director, state]);

  useEffect(() => {
    director.setShape(shape);
  }, [director, shape]);

  useEffect(() => {
    if (paused) director.pause();
    else director.resume();
  }, [director, paused]);

  useEffect(() => {
    if (!handleRef) return;
    const handle: StellaMarkHandle = {
      get state() {
        return director.state;
      },
      setState: (s) => director.setState(s),
      get shape() {
        return director.shape;
      },
      setShape: (s) => director.setShape(s),
      setGaze: () => {},
      sparkle: (n) => director.sparkle(n),
      pause: () => director.pause(),
      resume: () => director.resume(),
    };
    handleRef.current = handle;
    return () => {
      if (handleRef.current === handle) handleRef.current = null;
    };
  }, [director, handleRef]);

  const drawings = useDrawnSwap(director.scene);
  return (
    <box w={px} h={px} shrink={false} inert instant>
      {drawings}
    </box>
  );
});
