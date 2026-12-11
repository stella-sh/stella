"use client";

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { prefersReducedMotion } from "./motion";
import type { Look } from "./redesigns";
import p from "./design-player.module.css";

type Redesigns = typeof import("./redesigns");

type Step = { look: string; label: string; ask: string; hold: number };

// 6 real onboarding looks (all except Sidebar/Studio) + 9 kept redesigns = 15 looks (6-for-6 swap).
const STEPS: Step[] = [
  { look: "horizon", label: "Horizon", ask: "Match the sky outside my window.", hold: 1600 },
  { look: "blockWorld", label: "Block World", ask: "Build it out of blocks.", hold: 1800 },
  { look: "sketchbook", label: "Sketchbook", ask: "Turn it into a spiral sketchbook.", hold: 1600 },
  { look: "cozyIsland", label: "Cozy Island", ask: "Make it a cozy island getaway.", hold: 1700 },
  { look: "spiritGarden", label: "Spirit Garden", ask: "Paint it like a quiet spirit garden.", hold: 1800 },
  { look: "commandCenter", label: "Command Center", ask: "Now a 90s anime command center.", hold: 1700 },
  { look: "tangerine", label: "Tangerine", ask: "Make your accent tangerine.", hold: 1200 },
  { look: "paper", label: "Warm paper", ask: "Light mode. Warm, like paper.", hold: 1200 },
  { look: "pin", label: "Always on top", ask: "Stay on top. Fade when I'm not using you.", hold: 1700 },
  { look: "pet", label: "Desktop pet", ask: "Make a little you that lives on my desktop.", hold: 2000 },
  { look: "pen", label: "Draw on screen", ask: "Give me a pen so I can draw right on you.", hold: 1400 },
  { look: "penReal", label: "Make it real", ask: "Make this real.", hold: 1300 },
  { look: "crayon", label: "Kid drawing", ask: "Make it look like my kid drew it.", hold: 1400 },
  { look: "anime", label: "90s anime", ask: "Make it a 90s anime opening.", hold: 1500 },
  { look: "platformer", label: "Platformer", ask: "Make it a platformer.", hold: 1500 },
];

const SWAP_MS = 900;
const SEND_MS = 1100;
const LEAD_MS = SEND_MS - 50;
const QUICK_LEAD_MS = 260;
const durOf = (step: Step) => LEAD_MS + SWAP_MS + step.hold;
const SKIN_T0 = 1.2;
const STILL_T = 2.6;
const DESIGN = { wide: { w: 1480, h: 900 }, tall: { w: 840, h: 1400 } } as const;
type Layout = keyof typeof DESIGN;

let modulePromise: Promise<Redesigns> | null = null;
const loadRedesigns = () => (modulePromise ??= import("./redesigns"));

function createClock() {
  let t = SKIN_T0;
  const subs = new Set<() => void>();
  return {
    get: () => t,
    set(next: number) {
      if (next === t) return;
      t = next;
      for (const fn of subs) fn();
    },
    subscribe(fn: () => void) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}
type Clock = ReturnType<typeof createClock>;

const TALL_QUERY = "(max-width: 700px), (max-aspect-ratio: 5/6)";
const subscribeTall = (fn: () => void) => {
  const q = window.matchMedia(TALL_QUERY);
  q.addEventListener("change", fn);
  return () => q.removeEventListener("change", fn);
};
const useLayout = (): Layout =>
  useSyncExternalStore(
    subscribeTall,
    () => (window.matchMedia(TALL_QUERY).matches ? "tall" : "wide"),
    () => "wide",
  );

const REDUCED_QUERY = "(prefers-reduced-motion: reduce)";
const subscribeReduced = (fn: () => void) => {
  const q = window.matchMedia(REDUCED_QUERY);
  q.addEventListener("change", fn);
  return () => q.removeEventListener("change", fn);
};
const useReducedMotion = () => useSyncExternalStore(subscribeReduced, prefersReducedMotion, () => false);

const NO_CLOCK = { subscribe: () => () => {}, get: () => 0 };

function LookLayer({ look, layout, clock, still }: { look: Look; layout: Layout; clock: Clock | null; still: number }) {
  const source = clock && look.kind === "drawn" ? clock : NO_CLOCK;
  const live = useSyncExternalStore(source.subscribe, source.get, source.get);
  if (look.kind === "fluid") {
    const { Skin } = look;
    return <Skin />;
  }
  const { w, h } = DESIGN[layout];
  const { Skin } = look;
  return (
    <div className={p.drawn} style={{ width: w, height: h }}>
      <Skin t={clock ? live : still} w={w} h={h} />
    </div>
  );
}

function Bubble({ text, leaving = false, follows = false }: { text: string; leaving?: boolean; follows?: boolean }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const span = el?.firstElementChild;
    if (!el || !span) return;
    el.style.width = "";
    const scale = el.getBoundingClientRect().width / Math.max(1, el.offsetWidth) || 1;
    const range = document.createRange();
    range.selectNodeContents(span);
    let line = 0;
    for (const rect of range.getClientRects()) line = Math.max(line, rect.width / scale);
    const cs = getComputedStyle(el);
    el.style.width = `${Math.ceil(line + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight)) + 1}px`;
  }, [text]);
  return (
    <p ref={ref} className={p.bubble} data-out={leaving ? "1" : undefined} data-follows={follows ? "1" : undefined}>
      <span>{text}</span>
    </p>
  );
}

type Layer = { id: number; look: number; still: number };

type View = {
  step: number;
  prevStep: number | null;
  shown: Layer;
  leaving: Layer | null;
  pending: Layer | null;
  nextId: number;
};

const IDLE: View = { step: -1, prevStep: null, shown: { id: 0, look: -1, still: STILL_T }, leaving: null, pending: null, nextId: 1 };
const PREMOUNT_MS = 220;

export function DesignPlayer() {
  const rootRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const fillRef = useRef<HTMLSpanElement>(null);
  const [mod, setMod] = useState<Redesigns | null>(null);
  const [visible, setVisible] = useState(false);
  // Start static at rest on Standard Stella (blue message bubbles), never auto-morphing on load.
  const [touring, setTouring] = useState(false);
  const [view, setView] = useState<View>(IDLE);
  const [clock] = useState(createClock);
  const layout = useLayout();
  const layoutRef = useRef(layout);
  useLayoutEffect(() => {
    layoutRef.current = layout;
  });
  const reduced = useReducedMotion();

  const viewRef = useRef(view);
  useLayoutEffect(() => {
    viewRef.current = view;
  });
  const timeRef = useRef({ elapsed: 0, lookStart: 0, total: 0, swapping: true, premounted: true, leadMs: LEAD_MS });
  const readyRef = useRef(new Set<string>());

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    let started = false;
    let cancelIdle = () => {};
    const start = () => {
      if (started) return;
      started = true;
      cancelIdle();
      void loadRedesigns().then(setMod);
    };
    const fetchLooks = () => {
      if (started) return;
      if (typeof window.requestIdleCallback === "function") {
        const id = window.requestIdleCallback(start, { timeout: 1500 });
        cancelIdle = () => window.cancelIdleCallback(id);
      } else {
        const id = window.setTimeout(start, 200);
        cancelIdle = () => window.clearTimeout(id);
      }
    };
    const near = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        near.disconnect();
        if (document.readyState === "complete") fetchLooks();
        else window.addEventListener("load", fetchLooks, { once: true });
      },
      { rootMargin: "150% 0px 150% 0px" },
    );
    const seen = new IntersectionObserver(
      ([entry]) => {
        const on = entry?.isIntersecting ?? false;
        if (on) start();
        setVisible(on);
      },
      { threshold: 0.2 },
    );
    near.observe(el);
    seen.observe(el);
    return () => {
      near.disconnect();
      seen.disconnect();
      window.removeEventListener("load", fetchLooks);
      cancelIdle();
    };
  }, []);

  const prepare = (i: number) => {
    if (!mod || i < 0) return;
    const step = STEPS[(i + STEPS.length) % STEPS.length]!;
    if (readyRef.current.has(step.look)) return;
    const look = mod.LOOKS[step.look];
    if (!look) return;
    const { w, h } = DESIGN[layoutRef.current];
    const warmed = new Promise<void>((resolve) => {
      if (look.kind !== "drawn" || !look.warm) return resolve();
      const warm = look.warm;
      const run = () => {
        warm(w, h);
        resolve();
      };
      if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(run, { timeout: 800 });
      else window.setTimeout(run, 0);
    });
    void Promise.all([mod.loadFonts(look.fonts), warmed]).then(() => readyRef.current.add(step.look));
  };

  useEffect(() => {
    if (!mod) return;
    void mod.loadFonts(mod.START.fonts);
    for (let i = 0; i < 6; i++) prepare(i);
  }, [mod]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const fit = () => {
      const fw = frame.clientWidth;
      const fh = frame.clientHeight;
      const { w } = DESIGN[layout];
      const k = fw / w;
      const sink = parseFloat(getComputedStyle(frame).getPropertyValue("--bubble-sink")) || 0;
      const inset = Math.min(56, Math.max(14, fw * 0.045));
      const chatRight = layout === "wide" ? (w - 760 * 1.22) / 2 : 50;
      const composerTop = (layout === "wide" ? 112 : 130) * k;
      frame.style.setProperty("--k", String(k));
      frame.style.setProperty("--send-x", `${-Math.max(0, chatRight * k - inset).toFixed(1)}px`);
      frame.style.setProperty("--send-y", `${(fh - sink - composerTop).toFixed(1)}px`);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(frame);
    return () => ro.disconnect();
  }, [layout]);

  const say = (i: number, leadMs = LEAD_MS) => {
    const v = viewRef.current;
    const step = (i + STEPS.length) % STEPS.length;
    timeRef.current.elapsed = 0;
    timeRef.current.swapping = false;
    timeRef.current.premounted = false;
    timeRef.current.leadMs = leadMs;
    prepare(step);
    prepare(step + 1);
    setView({ ...v, step, prevStep: v.step >= 0 && v.step !== step ? v.step : null, leaving: null, pending: null });
  };

  const resetStandard = () => {
    const v = viewRef.current;
    setTouring(false);
    if (v.shown.look === -1 && v.step === -1) return;
    timeRef.current.elapsed = 0;
    timeRef.current.swapping = true;
    timeRef.current.premounted = true;
    const leaving = { ...v.shown, still: clock.get() };
    setView({
      step: -1,
      prevStep: v.step >= 0 ? v.step : null,
      shown: { id: v.nextId, look: -1, still: STILL_T },
      leaving,
      pending: null,
      nextId: v.nextId + 1,
    });
  };

  const swap = () => {
    const v = viewRef.current;
    const time = timeRef.current;
    time.swapping = true;
    const leaving = { ...v.shown, still: clock.get() };
    time.lookStart = time.total;
    clock.set(SKIN_T0);
    const pending = v.pending?.look === v.step ? v.pending : null;
    setView({
      ...v,
      prevStep: null,
      shown: pending ?? { id: v.nextId, look: v.step, still: SKIN_T0 },
      leaving,
      pending: null,
      nextId: pending ? v.nextId : v.nextId + 1,
    });
  };

  const premount = () => {
    const v = viewRef.current;
    timeRef.current.premounted = true;
    setView({ ...v, pending: { id: v.nextId, look: v.step, still: SKIN_T0 }, nextId: v.nextId + 1 });
  };

  const needsClock = visible && !reduced && (touring || view.step >= 0);

  useEffect(() => {
    if (!mod || !needsClock) return;
    const time = timeRef.current;
    if (touring && viewRef.current.step < 0) say(0, LEAD_MS);
    const fps = window.matchMedia("(pointer: coarse)").matches ? 30 : 60;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      const dt = Math.min(100, now - last);
      last = now;
      const v = viewRef.current;
      time.total += dt;
      if (v.step >= 0) {
        const step = STEPS[v.step]!;
        const lead = time.leadMs;
        time.elapsed += dt;
        const ready = readyRef.current.has(step.look);
        if (!time.premounted && !time.swapping && ready && time.elapsed >= Math.max(0, lead - PREMOUNT_MS)) premount();
        if (!time.swapping && time.elapsed >= lead) {
          if (ready) swap();
          else time.elapsed = lead;
        }
        if (touring && time.elapsed >= durOf(step)) {
          say(v.step + 1, LEAD_MS);
        }
        const fill = fillRef.current;
        if (fill && touring) fill.style.transform = `scaleX(${Math.min(1, time.elapsed / durOf(step)).toFixed(4)})`;
      }
      const skinT = SKIN_T0 + (time.total - time.lookStart) / 1000;
      clock.set(Math.round(skinT * fps) / fps);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [mod, needsClock, touring]); // eslint-disable-line react-hooks/exhaustive-deps

  const go = (i: number) => {
    if (!mod) {
      void loadRedesigns().then((loaded) => {
        setMod(loaded);
      });
    }
    const v = viewRef.current;
    if (i === v.shown.look && v.step === i) return;
    setTouring(false);
    if (reduced) {
      readyRef.current.add(STEPS[i]!.look);
      prepare(i);
      setView({ step: i, prevStep: null, shown: { id: v.nextId, look: i, still: STILL_T }, leaving: v.shown, pending: null, nextId: v.nextId + 1 });
      return;
    }
    say(i, QUICK_LEAD_MS);
  };

  const toggleTour = () => {
    if (reduced) return;
    setTouring((t) => {
      const next = !t;
      if (next && viewRef.current.step < 0) say(0, LEAD_MS);
      return next;
    });
  };

  const lookAt = (i: number): Look | null => (mod ? (i < 0 ? mod.START : mod.LOOKS[STEPS[i]!.look] ?? mod.START) : null);
  const live = visible && !reduced;
  const layers = [
    view.pending && { layer: view.pending, role: "pending" },
    { layer: view.shown, role: view.leaving ? "enter" : "shown" },
    view.leaving && { layer: view.leaving, role: "leaving" },
  ]
    .filter((x): x is { layer: Layer; role: string } => Boolean(x))
    .sort((a, b) => a.layer.id - b.layer.id);

  return (
    <div
      ref={rootRef}
      className={p.player}
      data-layout={layout}
      style={{ ["--send" as string]: `${SEND_MS}ms`, ["--swap" as string]: `${SWAP_MS}ms` }}
      data-paused={!touring && view.step < 0 ? "1" : "0"}
    >
      <div ref={frameRef} className={p.frame} aria-hidden="true">
        {layers.map(({ layer, role }) => {
          const look = lookAt(layer.look);
          const focused = role === "shown" || role === "enter";
          return (
            <div key={layer.id} className={p.look} data-role={role} data-live={live && focused ? "1" : "0"}>
              {look ? <LookLayer look={look} layout={layout} clock={focused && needsClock ? clock : null} still={layer.still} /> : null}
            </div>
          );
        })}
        <div className={p.asks}>
          {view.prevStep !== null ? (
            <Bubble key={`a${view.prevStep}-out`} text={STEPS[view.prevStep]!.ask} leaving />
          ) : null}
          {view.step >= 0 ? (
            <Bubble key={`a${view.step}`} text={STEPS[view.step]!.ask} follows={view.prevStep !== null} />
          ) : null}
        </div>
      </div>

      <div className={p.controls}>
        <div className={p.picker} role="tablist" aria-label="Stella looks">
          <button
            type="button"
            role="tab"
            aria-selected={view.step === -1}
            className={p.chip}
            data-active={view.step === -1 ? "1" : "0"}
            onClick={resetStandard}
          >
            Standard
          </button>
          {STEPS.map((step, i) => {
            const active = i === view.step;
            return (
              <button
                key={step.look}
                type="button"
                role="tab"
                aria-selected={active}
                className={p.chip}
                data-active={active ? "1" : "0"}
                onClick={() => go(i)}
              >
                <span>{step.label}</span>
                {active && touring && !reduced ? <span ref={fillRef} className={p.chipFill} aria-hidden="true" /> : null}
              </button>
            );
          })}
          {reduced ? null : (
            <button
              type="button"
              className={p.tour}
              onClick={toggleTour}
              aria-pressed={touring}
              aria-label={touring ? "Pause look tour" : "Play look tour"}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                {touring ? <path d="M5 3.5v9M11 3.5v9" /> : <path d="M5 3.5v9l7.5-4.5z" />}
              </svg>
              <span>{touring ? "Pause" : "Play tour"}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
