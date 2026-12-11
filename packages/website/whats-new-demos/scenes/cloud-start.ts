// #82: a task sent to the cloud is working about two seconds later (1.3–2.3 s measured, down from
// 25–58 s). Real time: the request goes, the reply's task card says it's starting, and 1.8 s after
// the send it's working in the cloud.
import { at, bubblePop, CHAT, chatBubble, composer, demo, div, font, icon, press, spinner, text, ticker, v } from "../kit";

const WIN = { w: 720, h: 450 };
const ASK = "Cut a 30-second teaser from my trip clips";
const SEND_AT = 650;
const STARTED_MS = 1800;

demo({
  world: WIN,
  camera: { x: 0, y: 0, w: WIN.w, h: WIN.h },
  narrowHeight: WIN.h,
  build(scene) {
    const { root, win } = scene;
    const c = composer(root);
    c.input.textContent = ASK;
    c.input.style.color = "var(--text-strong)";
    c.input.style.maxWidth = `${c.box.w - 53 - 84}px`;
    c.input.style.overflow = "hidden";
    c.input.style.textOverflow = "ellipsis";
    c.send.style.opacity = "1";

    // The chat as it rests once the reply is in: the ask, then the reply with its task card.
    const cardW = Math.min(330, CHAT.w - 40);
    const reply = div({ position: "absolute", left: CHAT.x, width: cardW + 20, boxSizing: "border-box", padding: "8px 10px 10px", borderRadius: 18, background: v("assistant"), color: v("assistant-text"), ...font(15, 400, 23), opacity: "0" });
    reply.append(text("On it, in the cloud.", { paddingLeft: 4 }));
    const status = text("Starting…", { ...font(12.5, 400, 17), color: v("text-weaker") });
    const timer = text("0.0 s", { ...font(12.5, 600, 17), fontFeatureSettings: "'tnum' 1", color: v("text-weak") });
    const spin = div({ display: "flex" }, spinner(scene.clock, 15));
    const done = div({ display: "none", color: v("primary") }, icon("Check", 15, "var(--primary)"));
    const card = div({ marginTop: 8, height: 52, borderRadius: 12, background: v("card"), boxShadow: `inset 0 0 0 1px ${v("glass-rim")}`, display: "flex", alignItems: "center", gap: 10, padding: "0 12px 0 10px" },
      div({ width: 32, height: 32, borderRadius: 9, background: "color-mix(in oklab, var(--primary) 16%, transparent)", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }, icon("Cloud", 17, "var(--primary)")),
      div({ flex: "1", minWidth: "0" }, text("Trip teaser", { ...font(13.5, 600, 18), display: "block", color: v("text-strong") }), status),
      timer, spin, done);
    reply.append(card);
    root.append(reply);
    const replyH = reply.offsetHeight;
    const replyY = c.box.y - 24 - replyH;
    reply.style.top = `${replyY}px`;
    const ask = chatBubble(root, "user", ASK, 0, 440);
    ask.el.style.top = `${replyY - 14 - ask.h}px`;
    ask.el.style.opacity = "0";
    const earlierA = chatBubble(root, "assistant", "Saturday. Clear skies, and the tram museum is open late.", 0, 420);
    earlierA.el.style.top = `${replyY - 14 - ask.h - 14 - earlierA.h}px`;
    const earlierU = chatBubble(root, "user", "Which day is best for the Lisbon trip?", 0, 420);
    earlierU.el.style.top = `${replyY - 14 - ask.h - 14 - earlierA.h - 14 - earlierU.h}px`;
    // Before the send the newest two rows aren't there yet: the earlier chat sits lower by their height.
    const drop = replyH + 14 + ask.h + 14;
    for (const b of [earlierA, earlierU]) b.el.style.translate = `0 ${drop}px`;
    void win;
    return { c, ask, reply, status, timer, spin, done, earlier: [earlierA, earlierU], drop };
  },
  async play({ clock }, r) {
    await clock.wait(SEND_AT);
    press(clock, r.c.send);
    await clock.wait(120);
    // Sent: the box empties, the message rises into the chat and the earlier rows make room.
    r.c.input.textContent = "Do anything";
    r.c.input.style.color = "var(--text-weaker)";
    r.c.send.style.opacity = "0.55";
    const lift = r.reply.offsetHeight + 14;
    r.ask.el.style.opacity = "1";
    r.ask.el.style.translate = `0 ${lift}px`;
    bubblePop(clock, r.ask.el, "user");
    for (const b of r.earlier) clock.animate(b.el, [{ translate: `0 ${r.drop}px` }, { translate: `0 ${lift}px` }], { duration: 300, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    ticker(clock, STARTED_MS, (ms) => {
      r.timer.textContent = `${(Math.min(ms, STARTED_MS) / 1000).toFixed(1)} s`;
    }, STARTED_MS);
    await clock.wait(420);
    // The reply with its task card comes in under it, and the chat settles.
    r.reply.style.opacity = "1";
    bubblePop(clock, r.reply, "assistant");
    clock.animate(r.ask.el, [{ translate: `0 ${lift}px` }, { translate: "0 0" }], { duration: 320, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    for (const b of r.earlier) clock.animate(b.el, [{ translate: `0 ${lift}px` }, { translate: "0 0" }], { duration: 320, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    await clock.wait(STARTED_MS - 420);
    // Working: 1.8 s after the send.
    r.spin.style.display = "none";
    r.done.style.display = "flex";
    r.status.textContent = "Working in the cloud";
    r.status.style.color = "var(--primary)";
    r.timer.textContent = `${(STARTED_MS / 1000).toFixed(1)} s`;
    r.timer.style.color = "var(--primary)";
    clock.animate(r.done, [{ transform: "scale(0.6)", opacity: 0 }, { transform: "scale(1)", opacity: 1 }], { duration: 220, easing: "cubic-bezier(0.34, 1.56, 0.64, 1)" });
    await clock.wait(1400);
  },
});
