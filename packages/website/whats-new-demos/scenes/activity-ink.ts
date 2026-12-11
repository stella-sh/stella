import { TRACE_SLOT_MS, type TaskTrace } from "@stella/contracts/backend/activity";
import { blend, inkPaths, LAND_MS, sceneOf, seedOf, type InkScene, type InkState } from "../../../desktop-rune/ui/shell/workspace/ink-paths";
import { STATUS_GLYPHS } from "../../../desktop-rune/ui/shell/workspace/status-glyphs";
import { at, boxSpring, BUBBLE, chatBubble, composer, demo, div, font, GLASS_OPEN, icon, LAYOUT, measure, panelSurface, press, text, topBar, v, WINDOW, type Box, type Clock } from "../kit";

const MENU = { w: 424, padTop: 11, padBottom: 12, row: 50, gap: 2, r: 20, px: 14 };
const ROW = { px: 7, py: 7, iconBox: 18, gap: 9, chevron: 28, inkH: 30 };
const SLOTS_SHOWN = 16;
const WIN = { w: 500, h: 420 };
const TRACE_SLOTS = 36;

type Step = { line?: string; wait?: boolean };
type Task = { id: string; title: string; start: number; acts: (slot: number) => number; steps: Record<number, Step> };

const noise = (slot: number, salt: number) => {
  const x = Math.sin(slot * 12.9898 + salt * 78.233) * 43758.5453;
  return x - Math.floor(x);
};
const steady = (slot: number, salt: number, base = 1) => base + (noise(slot, salt) > 0.55 ? 1 : 0);

const TASKS: Task[] = [
  {
    id: "lisbon",
    title: "Plan the Lisbon trip",
    start: -32,
    acts: (s) => (s >= 3 && s <= 6 ? [8, 12, 11, 6][s - 3]! : s >= -9 && s <= -4 ? 0 : steady(s, 1)),
    steps: { 0: { line: "Comparing hotels near Alfama" }, 3: { line: "Checking every tram line at once" }, 7: { line: "Building the day-by-day plan" } },
  },
  {
    id: "downloads",
    title: "Tidy my Downloads",
    start: -34,
    acts: (s) => steady(s, 2, 2),
    steps: { 0: { line: "Sorting files by project" }, 5: { line: "Moving 214 photos into Pictures" } },
  },
  {
    id: "report",
    title: "Draft the quarterly report",
    start: -28,
    acts: (s) => (s > 7 ? 0 : s >= -12 && s <= -7 ? 0 : steady(s, 3)),
    steps: { 0: { line: "Reading last quarter's numbers" }, 8: { line: "Asked which chart style you'd like", wait: true } },
  },
];

const stepAt = (task: Task, slot: number): Step => {
  let out: Step = {};
  for (const [k, step] of Object.entries(task.steps)) if (Number(k) <= slot) out = { ...out, ...step };
  return out;
};

const inkAt = (task: Task, slot: number): InkScene => {
  const from = Math.max(task.start, slot - TRACE_SLOTS + 1);
  const acts: number[] = [];
  for (let s = from; s <= slot; s += 1) acts.push(task.acts(s));
  const firstBusy = acts.findIndex((count) => count > 0);
  const trace: TaskTrace = { acts: firstBusy < 0 ? [] : acts.slice(firstBusy), at: slot * TRACE_SLOT_MS };
  const state: InkState = stepAt(task, slot).wait ? "wait" : "work";
  return sceneOf(trace, state, slot, task.start * TRACE_SLOT_MS);
};

const shimmer = (clock: Clock, el: HTMLElement) => {
  el.style.backgroundImage = `linear-gradient(90deg, ${v("text-base")} 0%, ${v("text-base")} 38%, ${v("text-weaker")} 50%, ${v("text-base")} 62%, ${v("text-base")} 100%)`;
  el.style.backgroundSize = "260% 100%";
  el.style.backgroundClip = "text";
  (el.style as unknown as Record<string, string>).webkitBackgroundClip = "text";
  el.style.color = "transparent";
  return clock.animate(el, [{ backgroundPosition: "100% 0" }, { backgroundPosition: "0% 0", offset: 0.36 }, { backgroundPosition: "0% 0" }], { duration: 4700, iterations: Infinity, easing: "linear" });
};

const glyph = (body: string, size: number, color: string) => {
  const span = div({ width: size, height: size, display: "inline-flex", color, flex: "none" });
  span.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">${body}</svg>`;
  return span;
};

demo({
  world: WIN,
  camera: { x: (WIN.w - 472) / 2, y: 0, w: 472, h: 295 },
  focus: { y: WIN.h / 2 },
  narrowHeight: WIN.h,
  narrowBelow: 560,
  build(scene) {
    const { root, marks, reduced, win, clock } = scene;
    const menuW = Math.min(MENU.w, win.w - 16);
    const bar = topBar(root, marks, reduced);
    composer(root);
    const col = { x: Math.max(12, (win.w - 400) / 2), w: Math.min(400, win.w - 24) };
    chatBubble(root, "assistant", "On it: three tasks, side by side.", 222, 400, col);

    const inkW = Math.round(Math.min(112, Math.max(80, menuW * 0.25)) / 4) * 4;
    const rowW = menuW - MENU.px * 2;
    const inkX = rowW - ROW.chevron - 4 - inkW;
    const rows = TASKS.map((task, i) => {
      const first = stepAt(task, 0);
      const spin = glyph(STATUS_GLYPHS.working.body, 15, v("text-strong"));
      const wait = glyph(STATUS_GLYPHS.waiting.body, 15, v("text-base"));
      wait.style.display = "none";
      if (!reduced) clock.animate(spin, [{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }], { duration: 1000 / 1.4, iterations: Infinity, easing: "linear" });
      const title = text(task.title, { ...font(14, 400, 18.9), color: v("text-base"), display: "inline-block", minWidth: 0, flex: "0 1 auto", overflow: "hidden", textOverflow: "ellipsis" });
      const meta = text("Waiting", { ...font(12, 400, 16.8), color: v("text-weak"), display: "none", marginLeft: 9, flex: "none" });
      const line = text(first.line ?? "", { ...font(12, 400, 16.8), color: v("text-weak"), display: "block", overflow: "hidden", textOverflow: "ellipsis", maxWidth: inkX - 8 - 33 });
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("width", String(inkW));
      svg.setAttribute("height", String(ROW.inkH));
      svg.setAttribute("viewBox", `0 0 ${inkW} ${ROW.inkH}`);
      svg.style.cssText = `position:absolute;left:${inkX}px;top:${(MENU.row - ROW.inkH) / 2}px;color:var(--text-strong);overflow:visible`;
      const el = div(
        { ...at(MENU.px, MENU.padTop + i * (MENU.row + MENU.gap), rowW, MENU.row) },
        div({ ...at(ROW.px, ROW.py, ROW.iconBox, 19), display: "flex", alignItems: "center", justifyContent: "center" }, spin, wait),
        div({ ...at(34, ROW.py), maxWidth: inkX - 8 - 34, display: "flex", alignItems: "baseline", whiteSpace: "nowrap" }, title, meta),
        div({ ...at(33, ROW.py + 20) }, line),
        svg,
        div({ ...at(rowW - ROW.chevron, 2, ROW.chevron, ROW.chevron), display: "flex", alignItems: "center", justifyContent: "center" }, icon("ChevronDown", 14, v("text-weaker"))),
      );
      return { task, el, spin, wait, title, meta, line, svg, shown: "", seed: seedOf(task.id), shimmer: null as Animation | null };
    });
    const menuH = MENU.padTop + TASKS.length * MENU.row + (TASKS.length - 1) * MENU.gap + MENU.padBottom;
    const content = div({ ...at(0, 0, menuW, menuH), opacity: "0" }, ...rows.map((r) => r.el));
    const panel = div({ ...at(0, 0, 0, 0), ...panelSurface(), display: "none", zIndex: "6" }, content);
    root.append(panel);
    return { bar, rows, panel, content, menuW, menuH, inkW };
  },
  async play({ clock }, r) {
    const draw = (slot: number, p: number) => {
      for (const row of r.rows) {
        const to = inkAt(row.task, slot);
        const scene = p >= 1 ? to : blend(inkAt(row.task, slot - 1), to, p);
        const paths = inkPaths(scene, { ink: "currentColor", dim: 1, seed: row.seed, w: r.inkW, h: ROW.inkH });
        const markup = paths.map((path) => `<path d="${path.d}" fill="${path.fill}" fill-opacity="${path.opacity}"/>`).join("");
        if (markup !== row.shown) row.svg.innerHTML = row.shown = markup;
      }
    };
    const status = (slot: number) => {
      for (const row of r.rows) {
        const step = stepAt(row.task, slot);
        if (step.line && row.line.textContent !== step.line) {
          row.line.textContent = step.line;
          if (slot > 0) clock.animate(row.line, [{ opacity: 0, transform: "translateY(3px)" }, { opacity: 1, transform: "none" }], { duration: 220, easing: "ease-out" });
        }
        const waiting = Boolean(step.wait);
        if (waiting !== (row.wait.style.display !== "none")) {
          row.wait.style.display = waiting ? "inline-flex" : "none";
          row.spin.style.display = waiting ? "none" : "inline-flex";
          row.meta.style.display = waiting ? "inline" : "none";
          if (waiting) {
            row.shimmer?.cancel();
            row.title.style.backgroundImage = "none";
            row.title.style.color = "var(--text-base)";
            if (slot > 0) clock.animate(row.meta, [{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
          }
        }
      }
    };

    const bubble = r.bar.bubble;
    const label = "3 tasks in progress";
    bubble.label.textContent = label;
    bubble.label.style.opacity = "1";
    bubble.mark.setState("working");
    const wide = 9 + BUBBLE.mark + 8 + measure(label, 13, 500) + 15;
    const pill: Box = { x: WINDOW.w / 2 - wide / 2, y: BUBBLE.y, w: wide, h: BUBBLE.size, r: BUBBLE.size / 2 };
    const grown = boxSpring(pill, pill, LAYOUT);
    clock.animate(bubble.el, grown.frames, { duration: 1 });
    status(0);
    draw(0, 1);
    if (!clock.reduced) for (const row of r.rows) row.shimmer = shimmer(clock, row.title);

    await clock.wait(650);
    press(clock, bubble.el);
    await clock.wait(110);
    const open: Box = { x: WINDOW.w / 2 - r.menuW / 2, y: BUBBLE.y, w: r.menuW, h: r.menuH, r: MENU.r };
    r.panel.style.display = "block";
    clock.animate(bubble.el, [{ opacity: 1 }, { opacity: 0 }], { duration: 60 });
    const morph = boxSpring(pill, open, GLASS_OPEN);
    clock.animate(r.panel, morph.frames, { duration: morph.duration });
    clock.animate(r.content, [{ opacity: 0, transform: "scale(0.98)" }, { opacity: 1, transform: "none" }], { duration: 170, delay: 70, easing: "ease-out" });
    if (clock.reduced) {
      status(SLOTS_SHOWN);
      draw(SLOTS_SHOWN, 1);
      return;
    }
    await clock.wait(500);

    for (let slot = 1; slot <= SLOTS_SHOWN; slot += 1) {
      status(slot);
      const at = slot;
      clock.frames(LAND_MS, (ms) => draw(at, ms / LAND_MS));
      await clock.wait(LAND_MS);
    }
    await clock.wait(600);
  },
});