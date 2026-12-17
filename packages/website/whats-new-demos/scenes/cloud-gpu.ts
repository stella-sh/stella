import VIEW from "demo-asset:lisbon-view.webp";
import { TRACE_SLOT_MS } from "@stella/contracts/backend/activity";
import { flowPhase, inkPaths, sceneOf, seedOf } from "../../../desktop-rune/ui/shell/workspace/ink-paths";
import { STATUS_GLYPHS } from "../../../desktop-rune/ui/shell/workspace/status-glyphs";
import { at, bubblePop, chatBubble, demo, div, font, icon, panelSurface, photo, preloadImages, text, v } from "../kit";
import { composerBar } from "../kit/shell";

preloadImages(VIEW);
const WIN = { w: 560, h: 350 };
const steps = ["Renting a cloud GPU", "Upscaling on the cloud GPU", "Saving the photo to Drive", "Shutting down the cloud GPU"];
const activity = sceneOf({ acts: [1, 2, 1, 0, 1, 3, 2, 1, 2, 1, 2, 4, 6, 3, 1, 2], at: 16 * TRACE_SLOT_MS }, "work", 16, TRACE_SLOT_MS);

demo({
  world: WIN,
  camera: { x: 0, y: 0, ...WIN },
  narrowHeight: WIN.h,
  build({ root, win, reduced, clock }) {
    // One task in the open list, using the workspace's own status glyphs and activity ink.
    const w = Math.min(424, win.w - 24);
    const glyph = div({ ...at(22, 20, 15, 15), color: v("text-strong") });
    const status = (state: "working" | "done") => {
      glyph.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15">${STATUS_GLYPHS[state].body}</svg>`;
    };
    status("working");
    const line = text(steps[0]!, { ...at(47, 38), ...font(12, 400, 17), color: v("text-weak") });
    const ink = div({ ...at(w - 150, 21, 100, 30), color: v("text-strong") });
    const draw = (ms: number) => {
      const paths = inkPaths(activity, { ink: "currentColor", dim: 1, seed: seedOf("photo"), w: 100, h: 30, phase: flowPhase(ms) });
      ink.innerHTML = `<svg width="100" height="30">${paths.map(p => `<path d="${p.d}" fill="${p.fill}" fill-opacity="${p.opacity}"/>`).join("")}</svg>`;
    };
    draw(0);
    root.append(div({ ...at((win.w - w) / 2, 10, w, 73), ...panelSurface(), borderRadius: 20 }, glyph,
      text("Upscale Lisbon photo", { ...at(48, 18), ...font(14, 400, 19), color: v("text-base") }), line, ink,
      div(at(w - 35, 18), icon("ChevronDown", 14, v("text-weaker")))));

    const col = { x: 22, w: win.w - 44 };
    root.append(photo(VIEW, { ...at(win.w - 176, 101, 154, 80), borderRadius: 10 }));
    chatBubble(root, "user", "Make this sharp enough for a poster", 187, 360, col);
    const reply = chatBubble(root, "assistant", "", 239, 360, col);
    reply.el.append(text("Lisbon.png", { color: v("link"), textDecoration: "underline", textUnderlineOffset: "3px" }), " is ready in Drive.");
    reply.el.style.opacity = "0";
    const dots = [0, 1, 2].map(() => div({ width: 5, height: 5, borderRadius: 3, background: v("text-weak") }));
    const working = div({ ...at(col.x, 239, 52, 38), display: "flex", alignItems: "center", justifyContent: "center", gap: 4, background: v("assistant"), borderRadius: 19 }, ...dots);
    root.append(working);
    composerBar(root, { x: 14, y: 291, w: win.w - 28 });
    if (!reduced) {
      dots.forEach((dot, i) => clock.animate(dot, [{ opacity: 0.45 }, { opacity: 1, transform: "translateY(-3px)", offset: 0.25 }, { opacity: 0.45, transform: "none", offset: 0.5 }, { opacity: 0.45 }], { duration: 950, delay: i * 130, iterations: Infinity }));
    }
    return { glyph, status, line, working, reply, draw };
  },
  async play({ clock }, r) {
    if (!clock.reduced) {
      const spin = clock.animate(r.glyph, [{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }], { duration: 715, iterations: Infinity });
      let last = 0;
      clock.frames(6100, ms => {
        if (ms - last < 40) return;
        r.draw(ms);
        last = ms;
      });
      for (const [i, label] of steps.entries()) {
        r.line.textContent = label;
        if (i) clock.animate(r.line, [{ opacity: 0, transform: "translateY(3px)" }, { opacity: 1, transform: "none" }], { duration: 220, easing: "ease-out" });
        await clock.wait(i === 1 ? 1900 : 1400);
      }
      spin.cancel();
    }
    r.status("done");
    r.line.textContent = "Cloud GPU shut down";
    r.working.remove();
    r.reply.el.style.opacity = "1";
    bubblePop(clock, r.reply.el, "assistant");
  },
});