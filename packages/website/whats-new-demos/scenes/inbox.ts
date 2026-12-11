// #66: when a task needs you, a dot lands on the Inbox circle beside the message box, and the
// circle opens into the list of what's waiting on you. Opening it marks what's there as seen, so the
// circle comes back without its dot.
import { at, boxSpring, bubblePop, chatBubble, composer, demo, div, font, foldIntoControl, GLASS_OPEN, INBOX, measure, panelSurface, press, text, v, type Box } from "../kit";

const PANEL = { w: 424, h: 104 };

demo({
  // A window narrow enough that the Inbox, the whole message box and the list it opens into all
  // fit the frame, rather than a crop through a wide window's message box.
  world: { w: 720, h: 750 },
  camera: { x: 0, y: 300, w: 720, h: 450 },
  focus: { y: 600 },
  build(scene) {
    const { root, marks, reduced, win } = scene;
    PANEL.w = Math.min(424, win.w - INBOX.x - 12);
    void marks;
    void reduced;
    const ask = chatBubble(root, "assistant", "I'll look for a table for four on Friday around 7:30 and check with you before I book.", 490, 400);
    const reply = chatBubble(root, "assistant", "Meanwhile, ask me anything else.", ask.y + ask.h + 12, 400);
    // Stella's answer is already in the chat, so the very first frame is the app, not an empty window.
    reply.el.style.opacity = "0";
    const c = composer(root);

    const title = "Book a table for Friday";
    const content = div(
      { ...at(0, 0, PANEL.w, PANEL.h), opacity: "0" },
      text("Needs you", { ...at(24, 16), ...font(12.5, 400, 18), color: v("text-weak") }),
      text("Email", { ...at(PANEL.w - 24 - measure("Email", 12.5), 16), ...font(12.5, 400, 18), color: v("text-base") }),
      div({ ...at(29, 55, 7, 7), borderRadius: 4, background: v("primary") }),
      text(title, { ...at(51, 47), ...font(14, 500, 20), color: v("text-strong") }),
      text("Two places have 7:30 open. Which one should I hold?", { ...at(51, 68), maxWidth: PANEL.w - 51 - 20, overflow: "hidden", textOverflow: "ellipsis", ...font(12.5, 400, 18), color: v("text-weak") }),
    );
    const panel = div({ ...at(0, 0, 0, 0), ...panelSurface(), display: "none", zIndex: "7" }, content);
    root.append(panel);
    return { ask, reply, c, panel, content };
  },
  async play({ clock }, r) {
    await clock.wait(500);
    bubblePop(clock, r.reply.el, "assistant");
    await clock.wait(1000);

    // The task needs an answer: the dot pops onto the Inbox circle.
    clock.animate(r.c.dot, [{ opacity: 0, transform: "scale(0.2)" }, { opacity: 1, transform: "scale(1.25)", offset: 0.55 }, { opacity: 1, transform: "scale(1)" }], { duration: 360, easing: "ease-out" });
    await clock.wait(1000);

    // Click: the circle itself opens upward into the Needs you list (252 ms glass spring).
    press(clock, r.c.inbox);
    await clock.wait(110);
    const circle: Box = { x: INBOX.x, y: INBOX.y, w: INBOX.size, h: INBOX.size, r: INBOX.size / 2 };
    const open: Box = { x: INBOX.x, y: INBOX.y + INBOX.size - PANEL.h, w: PANEL.w, h: PANEL.h, r: 20 };
    r.panel.style.display = "block";
    clock.animate(r.c.inbox, [{ opacity: 1 }, { opacity: 0 }], { duration: 60 });
    clock.animate(r.c.dot, [{ opacity: 1 }, { opacity: 0 }], { duration: 60 });
    const morph = boxSpring(circle, open, GLASS_OPEN);
    clock.animate(r.panel, morph.frames, { duration: morph.duration });
    clock.animate(r.content, [{ opacity: 0, transform: "scale(0.98)" }, { opacity: 1, transform: "none" }], { duration: 170, delay: 70, easing: "ease-out" });
    // Under reduced motion the demo holds still here, on what it's about.
    if (clock.reduced) return;
    await clock.wait(1900);

    // Closed again, the list folds back into the circle, now without its dot: you've seen it.
    await foldIntoControl(clock, r.panel, r.content, r.c.inbox, open, circle);
    await clock.wait(500);
  },
});
