import { memo, useEffect, useLayoutEffect, useMemo, useReducer, useRef, type MutableRefObject, type ReactNode } from "react";
import type { StellaCharacterShape, StellaCharacterState } from "@/ui/stella-character/rig-model";
import { MarkDirector } from "./stella-mark/director";
import type { MarkNode, MarkScene } from "./stella-mark/scene";
import type { Pose } from "./stella-mark/tracks";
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

const still = (p: Pose) => ({ x: p.x, y: p.y, scale: p.scale, rotate: p.rotate, opacity: p.opacity });

function renderNode(node: MarkNode, scene: MarkScene): ReactNode {
  switch (node.kind) {
    case "eyes": {
      const eyes = scene.eyes?.(node.motion);
      return eyes ? renderNode(eyes, scene) : null;
    }
    case "flip":
      return (
        <box key={node.key} absolute={{ left: node.x, top: node.y }} w={node.layout.clipW} h={node.layout.clipH} clip={0} enter="none" exit="none">
          <vector absolute={{ left: 0, top: 0 }} w={node.layout.w} h={node.layout.h} svg={node.svg} enter="none" exit="none" {...(node.loop ? { loop: node.loop } : still(node.still))} />
        </box>
      );
    case "image":
      return <vector key={node.key} absolute={{ left: node.x, top: node.y }} w={node.w} h={node.h} svg={node.svg} enter="none" exit="none" />;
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
          enter="none"
          exit="none"
          loop={{ kind: "rotation", period: node.period, essential: true }}
        />
      );
  }
}

/**
 * The Stella mark drawn by the engine: every state is laid out once as static drawings, compact
 * `FlipSlot` sheets, and GPU-rotated `<icon>` arcs (`RotationSlot`), so every frame runs through
 * Rune's `loop_step()` fast path with zero host commits, zero paint walk, and a single render pass.
 */
export const StellaCharacter = memo(function StellaCharacter({ size, state = "idle", shape = "star", ink = "aurora", eyeColor, glow = false, paused = false, handleRef }: StellaCharacterProps) {
  const t = useTokens();
  const px = size ?? 22;
  const eye = resolveVar(eyeColor ?? "var(--stella-mark-bg, #101014)", t.vars);
  const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  // The mark is a status indicator, like the system's spinners: it keeps moving when the system
  // asks for reduced motion (its loops are `essential`), and only Stella's own Reduce motion set
  // to On stills it.
  const reduced = useInterfacePreferences().reduceMotion === "on";
  const key = `${px}|${ink}|${glow}|${eye}|${dpr}|${reduced}`;
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const live = useRef<{ key: string; director: MarkDirector } | null>(null);
  const wanted = useRef({ state, shape, paused });
  wanted.current = { state, shape, paused };
  if (!live.current || live.current.key !== key) {
    live.current = { key, director: new MarkDirector({ size: px, ink, eye, glow, dpr }, state, shape, paused, reduced) };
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

  const scene = director.scene;
  const layers = useMemo(() => scene.layers.map((node) => renderNode(node, scene)), [scene]);
  const burst = useMemo(() => (scene.burst ? renderNode(scene.burst, scene) : null), [scene]);
  return (
    <box w={px} h={px} shrink={false} inert>
      {layers}
      {burst}
    </box>
  );
});
