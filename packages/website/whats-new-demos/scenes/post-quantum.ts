import SHIELD from "demo-asset:post-quantum.webp";
import { at, demo, div, photo, preloadImages } from "../kit";

preloadImages(SHIELD);

const RATIO = 9 / 16;

demo({
  world: { w: 1200, h: 675 },
  camera: { x: 0, y: 0, w: 1200, h: 675 },
  narrowHeight: 236,
  build(scene) {
    const { root, win } = scene;
    const pad = win.w < 600 ? 0 : 24;
    const w = win.w - pad * 2;
    const h = Math.round(w * RATIO);
    const y = Math.max(0, Math.round((win.h - h) / 2));
    const card = div({ ...at(pad, y, w, h), borderRadius: pad ? 18 : 10, overflow: "hidden", background: "#ffffff" });
    const image = photo(SHIELD, { width: "100%", height: "100%" }, "contain");
    card.append(image);
    root.append(card);
    return { card };
  },
  async play({ clock }) {
    if (clock.reduced) return;
    await clock.wait(4000);
  },
});