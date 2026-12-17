import TRAM from "demo-asset:lisbon-tram.webp";
import { at, demo, div, font, icon, photo, preloadImages, text, v, type Style } from "../kit";

preloadImages(TRAM);
const WIN = { w: 600, h: 375 };
const row: Style = { display: "flex", alignItems: "center", gap: 6 };

// Keep the tab and address bar outside the comparison: only the page changed.
function chrome(w: number) {
  const arrow = (back: boolean) => div({ display: "flex", transform: `rotate(${back ? -90 : 90}deg)` }, icon("ArrowUp", 15, v(back ? "text-base" : "text-weaker")));
  return div({ ...at(0, 0, w, 68), background: v("card"), color: v("text-base") },
    div({ ...at(6, 5, 154, 27), ...row, padding: "0 8px", boxSizing: "border-box", background: v("bg"), border: `1px solid ${v("border")}`, borderRadius: "7px 7px 0 0" },
      icon("Globe", 13), text("Lisbon on foot", font(12, 500)), div({ display: "flex", marginLeft: "auto" }, icon("X", 12))),
    div(at(169, 11), icon("Plus", 15)),
    div({ ...at(12, 32, w - 20, 36), ...row, gap: 14 }, arrow(true), arrow(false), icon("Refresh", 14),
      div({ ...row, flex: "1", height: 25, borderRadius: 8, border: `1px solid ${v("border")}`, padding: "0 9px", background: v("choice-fill") },
        icon("Globe", 13, v("text-weak")), text("https://example.org/guides/lisbon", font(12, 400)))));
}

function guide(w: number) {
  const split = Math.round(w * 0.5);
  const pad = w < 500 ? 18 : 28;
  const size = w < 500 ? 49 : 66;
  const sun = div(at(pad, 24, 32, 32));
  for (let i = 0; i < 16; i++) {
    sun.append(div({ ...at(15, 0, 2, 9), background: "#db5228", transformOrigin: "1px 16px", transform: `rotate(${i * 22.5}deg)` }));
  }
  return div({ ...at(0, 0, w, 307), background: "#fff5df", color: "#183831" },
    sun, text("CITY WALKS", { ...at(pad + 42, 32), ...font(11, 800, 16), letterSpacing: "1.6px" }),
    text("Lisbon", { ...at(pad - 3, 77), ...font(size, 800, size + 4), letterSpacing: "-0.065em" }),
    text("on foot", { ...at(pad - 3, 77 + size), ...font(size, 500, size + 4), letterSpacing: "-0.065em" }),
    div({ ...at(pad, 239, split - 2 * pad, 1), background: "#183831" }),
    text("Alfama", { ...at(pad, 255), ...font(15, 700, 20) }),
    text("3.2 km", { position: "absolute", right: w - split + pad, top: 255, ...font(14, 500, 20) }),
    photo(TRAM, at(split, 0, w - split, 307)));
}

demo({
  world: WIN,
  camera: { x: 0, y: 0, ...WIN },
  narrowHeight: WIN.h,
  build({ root, win, reduced }) {
    const { w } = win;
    const page = guide(w);
    const viewport = div({ ...at(0, 68, w, 307), overflow: "hidden" }, page);
    root.append(chrome(w), viewport);
    if (reduced) return null;
    const soft = page.cloneNode(true) as HTMLElement;
    soft.style.filter = "blur(1.45px)";
    const mask = div(at(0, 0, w, 307), soft);
    const edge = div({ ...at(-2, 0, 2, 307), background: "white", boxShadow: "0 0 6px #0005" });
    viewport.append(mask, edge);
    return { mask, edge, w };
  },
  async play({ clock }, refs) {
    if (!refs) return;
    await clock.wait(900);
    // Drive both from one sample so the rule stays on the cut even on slow frames.
    const duration = 3900;
    clock.frames(duration, ms => {
      const t = ms / duration;
      const x = (refs.w + 2) * t * t * (3 - 2 * t);
      refs.mask.style.clipPath = `inset(0 0 0 ${x}px)`;
      refs.edge.style.transform = `translateX(${x}px)`;
    });
    await clock.wait(duration);
  },
});