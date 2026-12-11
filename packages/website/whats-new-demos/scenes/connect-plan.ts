// 11-30: when a job needs a stronger AI, Stella puts the connect buttons right in the chat. One tap
// signs in, and the same request carries on with that plan.
import { at, bubblePop, CHAT, chatBubble, composer, demo, div, EASE_OUT, font, icon, press, spinner, text, v, type IconName, type Style } from "../kit";

const WIN = { w: 640, h: 460 };
/** ComposerNotice's connect-plan frame: 13 + 38 (title) + 10 + 40 (buttons) + 10 + 17 + 10 + 17 + 13, and its border. */
const NOTICE_H = 170;
/** Where the frame's top edge sits in the window; the chat fades out under it as it scrolls (chat-column-edges). */
const TOP_EDGE = 60;

/** A plan button: 10pt corners, the border, the brand at `iconSize` and its name at 13/600. */
function choice(brand: IconName | Node, label: string, h: number, iconSize: number, style: Style = {}) {
  return div(
    { display: "flex", alignItems: "center", justifyContent: "center", gap: 8, height: h, padding: "0 12px", flex: "1 1 0", minWidth: 0, borderRadius: 10, boxShadow: `inset 0 0 0 1px ${v("border")}`, background: v("choice-fill"), position: "relative", ...style },
    typeof brand === "string" ? icon(brand, iconSize) : brand,
    text(label, { ...font(13, 600), color: v("text-strong") }),
  );
}

demo({
  world: WIN,
  camera: { x: 0, y: 60, w: 640, h: 400 },
  focus: { y: 260 },
  build(scene) {
    const { root, clock } = scene;
    // The chat's top edge fades rather than cuts, so the request reads as scrolling up when the notice makes room.
    const fade = `linear-gradient(to bottom, transparent ${TOP_EDGE}px, #000 ${TOP_EDGE + 44}px)`;
    const viewport = div({ position: "absolute", inset: "0", maskImage: fade, webkitMaskImage: fade } as Style);
    const chat = div({ position: "absolute", inset: "0" });
    viewport.append(chat);
    root.append(viewport);
    const ask = chatBubble(chat, "user", "Research the five best budget laptops under $700 and write me a one-page comparison", 92, 440);
    const reply = chatBubble(chat, "assistant", "This one needs a stronger AI. Connect your plan below and I'll carry on with it.", ask.y + ask.h + 14, 470);
    const gpt = choice("openai", "ChatGPT", 38, 17);
    const choicesY = reply.y + reply.h + 10;
    const choices = div({ ...at(CHAT.x, choicesY, Math.min(420, CHAT.w), 38), display: "flex", gap: 8 }, gpt, choice("claude", "Claude", 38, 17), choice("gemini", "Gemini", 38, 17));
    chat.append(choices);
    // The newly sent row rises above the glass, not behind the scrolling chat mask.
    const again = chatBubble(root, "user", "I connected ChatGPT. Go ahead.", choicesY, 440);
    again.el.style.zIndex = "7";
    const onIt = chatBubble(chat, "assistant", "Thanks. I'm comparing current prices now and will put the best five on one page.", again.y + again.h + 12, 470);
    // The request is already in the chat, so the very first frame is the app, not an empty window.
    for (const el of [reply.el, choices, again.el, onIt.el]) el.style.opacity = "0";

    const c = composer(root);
    // Keep all four plan names inside their controls. The narrow notice spans the
    // available row rather than inheriting the inset reserved for the Inbox button.
    const compact = scene.win.w < 480;
    const NOTICE = { x: compact ? 8 : c.box.x + 8, w: compact ? scene.win.w - 16 : c.box.w - 16, h: NOTICE_H, y: c.box.y - 10 - NOTICE_H };
    // The chat scrolls up just enough to keep the buttons above the notice.
    const shift = Math.max(0, choicesY + 38 + 14 - NOTICE.y);

    // ConnectPlanNotice: a 34pt Plug tile, the title and line, the plan buttons with ChatGPT's sign-in
    // running (the others wait at 55%), Stella's own on blue, then the waiting line and the other ways.
    const tile = div({ ...at(15, 15, 34, 34), borderRadius: 10, background: v("hover"), boxShadow: `inset 0 0 0 1px ${v("border")}`, display: "flex", alignItems: "center", justifyContent: "center", color: v("text-weak") }, icon("Plug", 16));
    const waiting: Style = { opacity: 0.55 };
    const buttons = div(
      { ...at(15, 61, NOTICE.w - 15 - 13, 40), display: "flex", gap: 8 },
      choice(spinner(clock, 16, v("primary")), "ChatGPT", 40, 18),
      choice("claude", "Claude", 40, 18, waiting),
      choice("gemini", "Gemini", 40, 18, waiting),
      div({ display: "flex", alignItems: "center", justifyContent: "center", gap: 8, height: 40, padding: "0 12px", flex: "1 1 0", minWidth: 0, borderRadius: 10, background: v("primary") }, icon("stellaMark", 18), text("Stella", { ...font(13, 600), color: "#fff" })),
    );
    const fine = { ...font(12, 400, 17), color: v("text-weak") };
    const notice = div(
      { ...at(NOTICE.x, NOTICE.y, NOTICE.w, NOTICE.h), borderRadius: 14, background: v("card"), boxShadow: `inset 0 0 0 1px ${v("border")}`, opacity: "0", zIndex: "6" },
      tile,
      text("Connect your AI plan", { ...at(61, 13), ...font(13, 600, 19), color: v("text-strong") }),
      text("Stella runs free on it.", { ...at(61, 34), ...font(12.5, 400, 17), color: v("text-weak") }),
      div({ ...at(NOTICE.w - 33, 9, 24, 24), display: "flex", alignItems: "center", justifyContent: "center", color: v("text-weak") }, icon("X", 14)),
      buttons,
      div({ ...at(15, 111), display: "flex", gap: 4 }, text("Finish signing in in your browser.", fine), text("Cancel", { ...fine, color: v("primary") })),
      text("Use an API key or a local model", { ...at(15, 138), ...fine }),
    );
    root.append(notice);
    return { chat, ask, reply, choices, gpt, again, onIt, notice, c, shift };
  },
  async play({ clock }, r) {
    const fadeIn = (el: HTMLElement, delay = 0) =>
      clock.animate(el, [{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], { duration: 300, delay, easing: EASE_OUT });

    await clock.wait(500);
    bubblePop(clock, r.reply.el, "assistant");
    fadeIn(r.choices, 260);
    await clock.wait(1100);

    // Tap ChatGPT: its sign-in starts in the notice over the message box, and the chat makes room.
    press(clock, r.gpt);
    await clock.wait(140);
    // The chat scrolls up first; the notice comes in (from 6pt below, 200 ms, no bounce) once the
    // buttons are clear of where it lands, so the two never overlap.
    clock.animate(r.chat, [{ transform: "none" }, { transform: `translateY(${-r.shift}px)` }], { duration: 320, easing: EASE_OUT });
    clock.animate(r.notice, [{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], { duration: 200, delay: 200, easing: EASE_OUT });
    // A still demo should show the connection feature, not a generic chat after it.
    if (clock.reduced) return;
    await clock.wait(1700);

    // Signed in: the notice goes, and the request carries on with ChatGPT.
    clock.animate(r.notice, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(6px)" }], { duration: 180, easing: "ease-in" });
    clock.animate(r.chat, [{ transform: `translateY(${-r.shift}px)` }, { transform: "none" }], { duration: 320, delay: 120, easing: EASE_OUT });
    clock.animate(r.choices, [{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: "ease-in" });
    await clock.wait(300);
    bubblePop(clock, r.again.el, "user", r.c.box.y + (r.c.box.h - r.again.h) / 2 - r.again.y);
    await clock.wait(700);
    bubblePop(clock, r.onIt.el, "assistant");
    await clock.wait(500);
  },
});
