import type { StellaMarkHandle } from "../../../desktop-rune/ui/ui/stella-character/rig";
import { createClock, type Clock } from "./motion";
import { applyTheme, type Mode } from "./theme";
import { div, imagesReady, setWindow, type Marks } from "./ui";

export * from "./motion";
export * from "./ui";
export { v } from "./theme";
export type { IconName } from "./icons";

export type Camera = { x: number; y: number; w: number; h: number };

export type Scene = {
  root: HTMLDivElement;
  clock: Clock;
  marks: Marks;
  reduced: boolean;
  mode: Mode;
  win: { w: number; h: number };
};

export type DemoSpec<R> = {
  world?: { w: number; h: number };
  camera: Camera;
  focus?: { y: number };
  narrowHeight?: number;
  narrowBelow?: number;
  build(scene: Scene): R;
  play(scene: Scene, refs: R): Promise<void>;
};

const HOLD_MS = 2200;
const MIN_SCALE = 0.72;
const NARROW_W = 420;

export function demo<R>(spec: DemoSpec<R>) {
  const params = new URLSearchParams(location.search);
  const mode: Mode = params.get("theme") === "light" ? "light" : "dark";
  const motion = params.get("motion");
  const reduced = motion === "reduce" || (motion !== "full" && matchMedia("(prefers-reduced-motion: reduce)").matches);
  applyTheme(mode);
  document.documentElement.dataset.camera = JSON.stringify(spec.camera);
  const narrowBelow = spec.narrowBelow ?? spec.camera.w * MIN_SCALE;
  document.documentElement.dataset.narrowBelow = String(narrowBelow);

  const wide = spec.world ?? { w: 1200, h: 750 };
  const layout = () => {
    const vw = window.innerWidth;
    const narrow = vw < narrowBelow;
    return { narrow, w: narrow ? NARROW_W : wide.w, h: wide.h };
  };
  let world = layout();
  const stage = div({ position: "absolute", left: "0", top: "0", transformOrigin: "0 0", overflow: "hidden" });
  (document.body ?? document.documentElement).append(stage);

  const fit = () => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const cam = spec.camera;
    const scale = world.narrow ? Math.min(vw / world.w, vh / (spec.narrowHeight ?? NARROW_W)) : Math.max(Math.min(vw / cam.w, vh / cam.h), MIN_SCALE);
    const cx = world.narrow ? world.w / 2 : cam.x + cam.w / 2;
    const cy = (world.narrow || vh / scale < cam.h) && spec.focus ? spec.focus.y : cam.y + cam.h / 2;
    const offset = (center: number, view: number, size: number) => view >= size * scale ? (view - size * scale) / 2 : Math.min(0, Math.max(view - size * scale, view / 2 - center * scale));
    stage.style.width = `${world.w}px`;
    stage.style.height = `${world.h}px`;
    stage.style.transform = `translate(${offset(cx, vw, world.w)}px, ${offset(cy, vh, world.h)}px) scale(${scale})`;
  };

  let inView = !("IntersectionObserver" in window);
  let revealed = params.get("play") !== "on-show";
  const running = () => revealed && inView && document.visibilityState === "visible";
  let active: ReturnType<typeof build> | undefined;
  let outgoing: ReturnType<typeof build> | undefined;
  const sync = () => {
    active?.scene.clock.sync();
    for (const m of active?.scene.marks.all ?? []) {
      if (running() && !reduced) m.resume(); else m.pause();
    }
  };
  if ("IntersectionObserver" in window) {
    new IntersectionObserver(([entry]) => { inView = !!entry?.isIntersecting; sync(); }).observe(document.documentElement);
  }
  document.addEventListener("visibilitychange", sync);

  function build() {
    setWindow(world.w, world.h);
    const all: StellaMarkHandle[] = [];
    const marks: Marks = { all, add: (m) => (all.push(m), m) };
    const clock = createClock(reduced, running);
    const root = div({ position: "absolute", inset: "0", background: "var(--bg)", isolation: "isolate", zIndex: "0" });
    stage.append(root);
    const scene: Scene = { root, clock, marks, reduced, mode, win: world };
    const refs = spec.build(scene);
    return { scene, refs, dispose() { root.remove(); clock.cancel(); all.forEach((m) => m.destroy()); } };
  }

  let requestedReady = false;
  const announce = () => window.parent.postMessage({ stellaDemo: "ready" }, "*");
  addEventListener("message", (e) => {
    const message = (e.data as { stellaDemo?: unknown } | null)?.stellaDemo;
    if (message === "prepare") {
      // Loading a document does not mean WebKit has committed a composited frame yet.
      // Keep the scene parked until the host has displayed that frame over its poster.
      requestAnimationFrame(() => requestAnimationFrame(() => window.parent.postMessage({ stellaDemo: "painted" }, "*")));
      return;
    }
    if (message === "show") { revealed = true; sync(); return; }
    if (message !== "ping") return;
    requestedReady = true;
    if (document.documentElement.dataset.demoReady) announce();
  });

  const play = async (transition = false) => {
    for (;;) {
      const current = build();
      active = current;
      sync();
      const { scene, refs } = current;
      const { clock } = scene;
      if (transition) {
        const fade = clock.animate(scene.root, [{ opacity: 0 }, { opacity: 1 }], { duration: 420, easing: "ease-in-out" });
        await clock.wait(440);
        if (active !== current) return;
        outgoing?.dispose();
        outgoing = undefined;
        // Drop the finished fade so the run draws as the first one does: a fade held at full opacity keeps
        // the scene on its own layer, and its text shifts a fraction of a pixel when that layer goes.
        fade.cancel();
      }
      const playing = spec.play(scene, refs);
      if (reduced) await playing;
      if (active !== current) return;
      if (!document.documentElement.dataset.demoReady) {
        document.documentElement.dataset.demoReady = "1";
        if (requestedReady) announce();
      }
      if (reduced) {
        scene.marks.all.forEach((m) => m.pause());
        document.documentElement.dataset.done = "1";
        return;
      }
      await playing;
      await clock.wait(HOLD_MS);
      if (active !== current) return;
      scene.marks.all.forEach((m) => m.pause());
      outgoing = current;
      transition = true;
    }
  };
  const resize = () => {
    const next = layout();
    const rebuild = next.w !== world.w || next.narrow !== world.narrow;
    world = next;
    fit();
    if (active && rebuild) {
      active.dispose(); outgoing?.dispose(); outgoing = undefined;
      void play();
    }
  };
  resize();
  addEventListener("resize", resize);
  const pictures = imagesReady();
  if (document.fonts.check("400 15px Manrope") && !pictures) void play();
  else void Promise.all([document.fonts.load("400 15px Manrope").catch(() => undefined), pictures]).then(() => play());
}
