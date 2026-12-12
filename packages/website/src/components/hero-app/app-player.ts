import type { RefObject } from "react";
import type { StellaMarkHandle } from "@/components/landing/stella-character";
import type { AppBeat } from "./script";

/**
 * Plays a script on the replica with the #103 app's own motion values:
 * bubble-pop.ts (360 ms spring, rise 14, from 0.84, fade 120 ms on replies only),
 * InlineWorkingIndicator (300 ms show delay, 320 ms enter from y 4 / 0.96),
 * SwapText (240 ms, ±4), TextShimmer (44% window, sweep/rest from the text length),
 * reply-handoff (the reply takes the indicator's place), and the timeline's follow to the end.
 * `loop` (the home hero) fades out and starts over; otherwise it plays once and stays on its end.
 */

export type AppParts = {
  frame: HTMLElement;
  scroller: HTMLElement;
  stack: HTMLElement;
  rows: HTMLElement[];
  indicatorRow: HTMLElement;
  indicator: HTMLElement;
  status: HTMLElement;
  shell: HTMLElement;
  field: HTMLElement;
  fieldText: HTMLElement;
  caret: HTMLElement;
  placeholder: HTMLElement;
  send: HTMLElement;
  topBubble: HTMLElement;
  taskWide: HTMLElement;
  taskNarrow: HTMLElement;
  taskLabel(count: number): string;
  mark: RefObject<StellaMarkHandle | null>;
  topMark: RefObject<StellaMarkHandle | null>;
  caption?: HTMLElement | null;
  classes: { statusLayer: string; shine: string; paused: string };
};

export type PlayerState = "playing" | "paused" | "done";

export type AppPlayer = {
  setVisible(visible: boolean): void;
  pause(): void;
  resume(): void;
  destroy(): void;
};

// bubble-pop.ts
const BUBBLE_POP_MS = 360;
const POP_FADE_MS = 120;
const POP_RISE = 14;
const POP_FROM_SCALE = 0.84;
const POP_SPRING = [0, 0.069, 0.222, 0.403, 0.577, 0.725, 0.841, 0.924, 0.979, 1.012, 1.029, 1.034, 1.033, 1.028, 1.022, 1.016, 1.011, 1.006, 1];
// InlineWorkingIndicator.tsx / working-indicator-state.ts
const INDICATOR_SHOW_DELAY_MS = 300;
const INDICATOR_ENTER_MS = 320;
// SwapText.tsx
const SWAP_MS = 240;
// TextShimmer.tsx
const SHIMMER_WINDOW = 0.44;
// glide.ts CHAT_GLIDE (0.32 s): the list settles on its end in about this long.
const FOLLOW_TAU_MS = 75;

const PACE = {
  lead: 1100,
  typeMin: 34,
  typeMax: 96,
  holdBeforeSend: 420,
  /** A short turn: the mark alone (the "Thinking" label only comes at 3.5 s). */
  quickTurn: 2300,
  thinkBeforeTool: 850,
  statusMs: 2100,
  taskStatusMs: 1800,
  /** A reply, then the indicator back for the task it starts. */
  beforeTask: 650,
  fade: 420,
  end: 400,
};

const springAt = (t: number) => {
  const x = Math.min(1, Math.max(0, t)) * (POP_SPRING.length - 1);
  const i = Math.min(POP_SPRING.length - 2, Math.floor(x));
  return POP_SPRING[i]! + (POP_SPRING[i + 1]! - POP_SPRING[i]!) * (x - i);
};

const popEaseOut = (t: number) => {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const bx = (u: number) => 3 * (1 - u) * u * u * 0.58 + u * u * u;
  const by = (u: number) => 3 * (1 - u) * (1 - u) * u + 3 * (1 - u) * u * u + u * u * u;
  let lo = 0;
  let hi = 1;
  for (let k = 0; k < 30; k += 1) {
    const mid = (lo + hi) / 2;
    if (bx(mid) < t) lo = mid;
    else hi = mid;
  }
  return by((lo + hi) / 2);
};

const popFrames = (fade: boolean): Keyframe[] => {
  const frames: Keyframe[] = [];
  for (let ms = 0; ms <= BUBBLE_POP_MS; ms += 10) {
    const p = springAt(ms / BUBBLE_POP_MS);
    frames.push({
      offset: ms / BUBBLE_POP_MS,
      opacity: fade ? popEaseOut(ms / POP_FADE_MS) : 1,
      transform: `translateY(${(POP_RISE * (1 - p)).toFixed(3)}px) scale(${(POP_FROM_SCALE + (1 - POP_FROM_SCALE) * p).toFixed(4)})`,
    });
  }
  return frames;
};

/** A seeded random, so every loop types at the same human-uneven pace. */
const seeded = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};

export function playApp(parts: AppParts, beats: AppBeat[], options: { loop: boolean; visible: boolean; onState?: (state: PlayerState) => void }): AppPlayer {
  const p = parts;
  type Action = { at: number; run: () => void };
  const actions: Action[] = [];
  const animations = new Set<Animation>();
  let clock = 0;
  let last = 0;
  let next = 0;
  let raf = 0;
  let visible = options.visible;
  let paused = false;
  let done = false;
  let destroyed = false;
  let following = false;
  let shimmerStop: (() => void) | null = null;

  const at = (time: number, run: () => void) => actions.push({ at: time, run });
  const animate = (el: Element, frames: Keyframe[], opts: KeyframeAnimationOptions) => {
    const a = el.animate(frames, opts);
    animations.add(a);
    if (paused || !visible) a.pause();
    const drop = () => animations.delete(a);
    a.finished.then(drop, drop);
    return a;
  };

  // ── composer ──
  // ChatColumn's end clearance: the composer stack's height + its 10 from the bottom − the 12 it overlaps.
  const clearance = () => {
    p.scroller.style.setProperty("--clear", `${p.stack.offsetHeight - 2}px`);
    following = true;
  };
  // The shell resizes on CHAT_GLIDE (0.32 s, no bounce).
  const glide = (change: () => void) => {
    const from = p.shell.offsetHeight;
    change();
    const to = p.shell.offsetHeight;
    // The clearance follows the shell's settled size (read before the glide pins its height to `from`).
    clearance();
    if (from !== to) animate(p.shell, [{ height: `${from}px` }, { height: `${to}px` }], { duration: 320, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
  };
  let expanded = false;
  const setField = (text: string, focused: boolean) => {
    p.fieldText.textContent = text;
    p.caret.hidden = !focused;
    p.placeholder.hidden = text.length > 0;
    if (text) p.send.setAttribute("data-on", "");
    else p.send.removeAttribute("data-on");
    if (!text) {
      if (expanded) glide(() => p.shell.removeAttribute("data-expanded"));
      expanded = false;
      return;
    }
    // Composer.tsx expands the pill a little before the line would wrap (PILL_EXPAND_EARLY = 28).
    const room = p.field.clientWidth - 8;
    if (!expanded && p.fieldText.offsetWidth > room - 28) {
      expanded = true;
      glide(() => p.shell.setAttribute("data-expanded", ""));
    }
  };

  // ── rows ──
  const showRow = (row: HTMLElement) => {
    row.hidden = false;
    const bubble = row.firstElementChild as HTMLElement | null;
    if (!bubble) return;
    const user = row.dataset.kind === "user";
    // bubble-pop origins: the user's bubble grows from its end corner, Stella's from its start corner.
    const rtl = getComputedStyle(row).direction === "rtl";
    bubble.style.transformOrigin = (user !== rtl ? "100%" : "0%") + " 100%";
    animate(bubble, popFrames(!user), { duration: BUBBLE_POP_MS, easing: "linear" });
    row.querySelectorAll("[data-preview]").forEach((preview, i) => {
      animate(preview, [{ opacity: 0, transform: "translateY(9px) scale(.97)" }, { opacity: 1, transform: "none" }], {
        delay: 160 + i * 85, duration: 380, easing: "cubic-bezier(.22,1,.36,1)", fill: "backwards",
      });
    });
    following = true;
  };

  // ── working indicator ──
  let statusText = "";
  const shimmer = (layer: HTMLElement, text: string) => {
    shimmerStop?.();
    const shine = document.createElement("span");
    shine.className = p.classes.shine;
    shine.setAttribute("aria-hidden", "true");
    shine.textContent = text;
    layer.append(shine);
    const duration = Math.max(1400, Math.min(4000, text.length * 95));
    const sweep = Math.min(2200, Math.max(1400, duration * 0.85));
    const rest = Math.max(3000, duration * 1.5);
    // The window travels from one window-width before the text to its end; with a 44% wide
    // background, position p% puts its left edge at p × 56% of the line.
    const from = (-SHIMMER_WINDOW / (1 - SHIMMER_WINDOW)) * 100;
    const to = (1 / (1 - SHIMMER_WINDOW)) * 100;
    const total = sweep + rest;
    const a = animate(
      shine,
      [
        { backgroundPosition: `${from}% 0`, easing: "cubic-bezier(0.45, 0, 0.55, 1)" },
        { backgroundPosition: `${to}% 0`, offset: sweep / total },
        { backgroundPosition: `${to}% 0` },
      ],
      { duration: total, iterations: Infinity },
    );
    shimmerStop = () => {
      a.cancel();
      shine.remove();
      shimmerStop = null;
    };
  };

  const setStatus = (text: string) => {
    if (text === statusText) return;
    const host = p.status;
    const first = !statusText;
    statusText = text;
    if (!text) {
      shimmerStop?.();
      host.innerHTML = "";
      host.hidden = true;
      return;
    }
    host.hidden = false;
    const old = host.querySelector<HTMLElement>("[data-layer]:not([data-out])");
    if (old) {
      old.setAttribute("data-out", "");
      old.querySelector(`.${p.classes.shine}`)?.remove();
      animate(old, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(-4px)" }], { duration: SWAP_MS, easing: "ease-out", fill: "forwards" }).finished.then(
        () => old.remove(),
        () => old.remove(),
      );
    }
    const layer = document.createElement("span");
    layer.className = p.classes.statusLayer;
    layer.setAttribute("data-layer", "");
    layer.textContent = text;
    host.append(layer);
    if (!first) animate(layer, [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: SWAP_MS, easing: "ease-out" });
    shimmer(layer, text);
  };

  const indicator = (state: "vacated" | "reserved" | "shown") => {
    p.indicatorRow.dataset.state = state;
    p.indicator.hidden = state !== "shown";
    if (state === "shown") {
      animate(p.indicator, [{ opacity: 0, transform: "translateY(4px) scale(0.96)" }, { opacity: 1, transform: "none" }], {
        duration: INDICATOR_ENTER_MS,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      });
      p.mark.current?.setState("thinking");
      following = true;
    }
    if (state === "reserved") following = true;
    if (state === "vacated") setStatus("");
  };

  // ── the top bar's Stella bubble: a running task widens it to the mark + "1 task in progress" ──
  let runningTasks = 0;
  const task = (count: number) => {
    if (runningTasks === count) return;
    runningTasks = count;
    const on = count > 0;
    const from = p.topBubble.offsetWidth;
    p.taskWide.textContent = p.taskLabel(count);
    p.taskNarrow.textContent = String(count);
    p.topBubble.toggleAttribute("data-running", on);
    const to = p.topBubble.offsetWidth;
    animate(p.topBubble, [{ width: `${from}px` }, { width: `${to}px` }], { duration: 320, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    p.topMark.current?.setState(on ? "working" : "idle");
  };

  // ── captions over the window ──
  const setCaption = (text: string) => {
    const host = p.caption;
    if (!host) return;
    const old = host.firstElementChild as HTMLElement | null;
    if (old?.textContent === text) return;
    if (old) {
      animate(old, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(-6px)" }], { duration: SWAP_MS, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }).finished.then(
        () => old.remove(),
        () => old.remove(),
      );
    }
    const line = document.createElement("span");
    line.textContent = text;
    host.append(line);
    animate(line, [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], { duration: 420, delay: old ? 120 : 0, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "backwards" });
  };

  // ── reset: the opening state (the welcome message alone) ──
  const reset = () => {
    p.frame.removeAttribute("data-armed");
    for (const row of p.rows) row.hidden = true;
    indicator("vacated");
    setField("", false);
    task(0);
    if (p.caption) p.caption.innerHTML = "";
    clearance();
    p.scroller.scrollTop = 0;
    following = false;
  };

  // ── script ──
  const rand = seeded(1031);
  let t = beats[0]?.type === "show" ? 0 : PACE.lead;
  let lastType: AppBeat["type"] | null = null;
  for (const beat of beats) {
    if (beat.type === "caption") {
      const text = beat.text;
      at(Math.max(0, t - 200), () => setCaption(text));
      continue;
    }
    if (beat.type === "send") {
      const row = p.rows[beat.row]!;
      const text = row.dataset.text ?? "";
      at(t - 260, () => setField("", true));
      for (let k = 0; k < text.length; k += 1) {
        const slice = text.slice(0, k + 1);
        at(t, () => setField(slice, true));
        const ch = text[k]!;
        t += beat.typeMs ? beat.typeMs / text.length : PACE.typeMin + rand() * (PACE.typeMax - PACE.typeMin) + (ch === " " ? 22 : 0) + (ch === "," ? 140 : 0);
      }
      t += beat.typeMs ? 220 : PACE.holdBeforeSend;
      at(t, () => {
        setField("", false);
        showRow(row);
        indicator("reserved");
        if (beat.running) task(beat.running);
      });
      t += INDICATOR_SHOW_DELAY_MS;
      at(t, () => indicator("shown"));
    } else if (beat.type === "work") {
      if (lastType !== "send") {
        t += PACE.beforeTask;
        at(t, () => indicator("reserved"));
        t += INDICATOR_SHOW_DELAY_MS;
        at(t, () => indicator("shown"));
      }
      if (beat.task) at(t, () => task(1));
      if (!beat.steps.length) t += beat.duration ?? PACE.quickTurn;
      else {
        t += PACE.thinkBeforeTool;
        for (const step of beat.steps) {
          at(t, () => {
            setStatus(step.status);
            p.mark.current?.setState(step.pose);
          });
          t += beat.task ? PACE.taskStatusMs : PACE.statusMs;
        }
      }
    } else {
      const row = p.rows[beat.row]!;
      at(t, () => {
        indicator("vacated");
        task(beat.running ?? 0);
        showRow(row);
      });
      t += beat.read;
    }
    lastType = beat.type;
  }
  const endAt = options.loop ? t + PACE.fade + 80 : t + PACE.end;
  if (options.loop) {
    const fadeAt = t;
    at(fadeAt, () => {
      animate(p.scroller, [{ opacity: 1 }, { opacity: 0 }], { duration: PACE.fade, easing: "ease-in", fill: "forwards" });
    });
  }
  actions.sort((a, b) => a.at - b.at);

  const restart = () => {
    for (const a of animations) a.cancel();
    animations.clear();
    clock = 0;
    next = 0;
    reset();
    for (const effect of p.scroller.getAnimations()) effect.cancel();
    animate(p.scroller, [{ opacity: 0 }, { opacity: 1 }], { duration: 300, easing: "ease-out" });
  };

  const running = () => visible && !paused && !done;
  const frame = (now: number) => {
    if (destroyed) return;
    const dt = last ? Math.min(64, now - last) : 0;
    last = now;
    if (running()) {
      clock += dt;
      while (next < actions.length && actions[next]!.at <= clock) actions[next++]!.run();
      if (clock >= endAt) {
        if (options.loop) restart();
        else {
          done = true;
          options.onState?.("done");
        }
      }
    }
    if (following && visible && !paused) {
      const el = p.scroller;
      const end = el.scrollHeight - el.clientHeight;
      const gap = end - el.scrollTop;
      if (gap > 0.5) el.scrollTop += gap * (1 - Math.exp(-dt / FOLLOW_TAU_MS));
      else if (gap > 0) el.scrollTop = end;
    }
    raf = requestAnimationFrame(frame);
  };

  const hold = () => {
    const on = !visible || paused;
    p.frame.classList.toggle(p.classes.paused, on);
    for (const a of animations) {
      if (on) a.pause();
      else a.play();
    }
    if (on) {
      p.mark.current?.pause();
      p.topMark.current?.pause();
    } else {
      p.mark.current?.resume();
      p.topMark.current?.resume();
    }
  };

  reset();
  hold();
  raf = requestAnimationFrame(frame);
  options.onState?.("playing");

  return {
    setVisible(v: boolean) {
      if (v === visible) return;
      visible = v;
      last = 0;
      hold();
    },
    pause() {
      if (paused || done) return;
      paused = true;
      hold();
      options.onState?.("paused");
    },
    resume() {
      if (!paused) return;
      paused = false;
      last = 0;
      hold();
      options.onState?.("playing");
    },
    destroy() {
      destroyed = true;
      cancelAnimationFrame(raf);
      shimmerStop?.();
      for (const a of animations) a.cancel();
      paused = false;
      visible = true;
      hold();
    },
  };
}