// #82: opening a View, before and after, slowed down ten times. Both reply cards are pressed at once;
// #82's View is drawn after 24 ms (240 ms here), the old one after 250 ms (2.5 s here). Each side
// counts its real milliseconds while it waits.
import { at, demo, div, font, icon, press, text, ticker, v, type Clock, type Style } from "../kit";

const WIN = { w: 720, h: 450 };
const SLOW = 10;
const SIDES = [
  { label: "Before", ms: 250 },
  { label: "Stella #82", ms: 24 },
] as const;
const PRESS_AT = 700;
const BARS = [42, 66, 38, 88, 58, 74];

type Pane = { card: HTMLDivElement; panel: HTMLDivElement; skeleton: HTMLDivElement; shimmer: HTMLDivElement; content: HTMLDivElement; count: HTMLSpanElement; ms: number };

function pane(root: HTMLElement, box: { x: number; y: number; w: number; h: number }, side: (typeof SIDES)[number], accent: boolean, compact: boolean): Pane {
  const head = div({ ...at(box.x, box.y, box.w, 22), display: "flex", justifyContent: "space-between", alignItems: "baseline" },
    text(side.label, { ...font(13, 600, 18), color: accent ? v("primary") : v("text-weak") }));
  const count = text("0 ms", { ...font(13, 600, 18), fontFeatureSettings: "'tnum' 1", color: v("text-weak") });
  head.append(count);
  const cardW = Math.round(box.w * 0.42);
  const top = box.y + 34;
  const reply = div({ ...at(box.x, top, cardW), boxSizing: "border-box", padding: "8px 10px 10px", borderRadius: 16, background: v("assistant"), color: v("assistant-text"), ...font(13.5, 400, 20) }, text("Here it is.", {}));
  const card = div({ marginTop: 8, height: 44, borderRadius: 11, background: v("card"), boxShadow: `inset 0 0 0 1px ${v("glass-rim")}`, display: "flex", alignItems: "center", gap: 8, padding: "0 10px", position: "relative", overflow: "hidden" },
    icon("AppWindowMac", 15, v("text-base")),
    div({}, text("Trip budget", { ...font(12.5, 600, 16), display: "block", color: v("text-strong") }), text("View", { ...font(11, 400, 14), display: "block", color: v("text-weaker") })));
  reply.append(card);
  const px = box.x + cardW + 12;
  const panelBox = { x: px, y: top, w: box.x + box.w - px, h: box.h - 34 };
  const panel = div({ ...at(panelBox.x, panelBox.y, panelBox.w, panelBox.h), borderRadius: 14, background: v("panel"), boxShadow: `inset 0 0 0 1px ${v("panel-rim")}, ${v("panel-shadow")}`, overflow: "hidden", opacity: "0", transformOrigin: "0 50%" });
  const bone = (w: number | string, h: number, mt = 8): Style => ({ width: w, height: h, marginTop: mt, borderRadius: 6, background: v("hover") });
  const skeleton = div({ position: "absolute", inset: "0", padding: 14 }, div(bone(90, 12, 0)), div(bone(120, 22)), div(bone("100%", compact ? 40 : 70, 12)), ...(compact ? [] : [div(bone("100%", 10, 12)), div(bone("100%", 10))]));
  const shimmer = div({ position: "absolute", top: "0", bottom: "0", left: "-80px", width: 80, background: `linear-gradient(90deg, transparent, ${v("hover")}, transparent)` });
  skeleton.append(shimmer);
  const bars = div({ display: "flex", alignItems: "flex-end", gap: 5, height: compact ? 40 : 70, marginTop: 10 }, ...BARS.map((b, i) => div({ flex: "1", height: `${b}%`, borderRadius: 3, background: i === 3 ? v("primary") : v("border") })));
  const rows = compact ? [] : [["Stay", "$1,320"], ["Flights", "$860"]].map(([a, b]) => div({ display: "flex", justifyContent: "space-between", ...font(11.5, 500, 22), borderTop: `1px solid ${v("border")}`, marginTop: 6 }, text(a!, { color: v("text-weak") }), text(b!, { color: v("text-strong") })));
  const content = div({ position: "absolute", inset: "0", padding: 14, opacity: "0" },
    text("Trip budget", { ...font(12.5, 600, 16), display: "block", color: v("text-strong") }),
    text("$2,480", { ...font(22, 700, 28), display: "block", color: v("text-strong"), marginTop: 2 }),
    bars, ...rows);
  panel.append(skeleton, content);
  root.append(head, reply, panel);
  return { card, panel, skeleton, shimmer, content, count, ms: side.ms };
}

function open(clock: Clock, p: Pane) {
  clock.animate(p.panel, [{ opacity: 0, transform: "scale(0.97)" }, { opacity: 1, transform: "scale(1)" }], { duration: 140, easing: "ease-out" });
}
function load(clock: Clock, p: Pane) {
  clock.animate(p.skeleton, [{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: "ease-out" });
  clock.animate(p.content, [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "translateY(0)" }], { duration: 160, easing: "ease-out" });
}

demo({
  world: WIN,
  camera: { x: 0, y: 0, w: WIN.w, h: WIN.h },
  narrowHeight: WIN.h,
  build(scene) {
    const { root, win } = scene;
    const narrow = win.w < 600;
    const caption = text("Opening a View, slowed down 10×", { ...at(0, narrow ? 14 : 56), width: win.w, textAlign: "center", ...font(13, 500, 18), color: v("text-weaker") });
    root.append(caption);
    const panes = narrow
      ? SIDES.map((s, i) => pane(root, { x: 18, y: 44 + i * 200, w: win.w - 36, h: 180 }, s, i === 1, true))
      : SIDES.map((s, i) => pane(root, { x: 32 + i * 344, y: 104, w: 312, h: 290 }, s, i === 1, false));
    return { panes };
  },
  async play({ clock }, r) {
    await clock.wait(PRESS_AT);
    for (const p of r.panes) { press(clock, p.card); open(clock, p); }
    if (!clock.reduced) for (const p of r.panes) clock.animate(p.shimmer, [{ transform: "translateX(0)" }, { transform: "translateX(520px)" }], { duration: 900, iterations: Infinity, easing: "linear" });
    const total = SIDES[0].ms * SLOW;
    ticker(clock, total, (ms) => {
      for (const p of r.panes) {
        const done = ms >= p.ms * SLOW;
        p.count.textContent = `${done ? p.ms : Math.floor(ms / SLOW)} ms`;
        p.count.style.color = done && p.ms < 100 ? "var(--primary)" : "var(--text-weak)";
      }
    }, total);
    const [before, after] = r.panes as [Pane, Pane];
    await clock.wait(after.ms * SLOW);
    load(clock, after);
    await clock.wait((before.ms - after.ms) * SLOW);
    load(clock, before);
    await clock.wait(1200);
  },
});
