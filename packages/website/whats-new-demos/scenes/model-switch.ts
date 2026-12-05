import { bubblePop, chatBubble, composer, demo, div, EASE_OUT, font, icon, mark, press, text, v, type Bubble } from "../kit";

const WIN = { w: 720, h: 450 };
const ASK = "Plan my week around the Lisbon trip";
const TITLE = "Your Claude plan's Opus limit is reached until Tue 3:45\u00a0PM";
const SUB = "Your reply is paused until then.";
const REPLY = "Here's your week: pack on Monday, fly Tuesday at 9:40, and keep Wednesday for the tram museum.";

const button = (label: string, primary: boolean) =>
  div(
    { height: 28, padding: "0 12px", borderRadius: 14, display: "flex", alignItems: "center", flex: "none", position: "relative", background: primary ? v("primary") : v("assistant"), color: primary ? "#fff" : v("text-strong"), ...font(13, 500, 18) },
    text(label),
  );

demo({
  world: WIN,
  camera: { x: 0, y: 0, w: WIN.w, h: WIN.h },
  narrowHeight: WIN.h,
  build(scene) {
    const { root, marks, reduced, win } = scene;
    const narrow = win.w < 600;
    const c = composer(root);
    c.input.textContent = ASK;
    c.input.style.color = "var(--text-strong)";
    c.send.style.opacity = "1";

    const rowX = narrow ? 8 : c.box.x - 50;
    const rowW = narrow ? win.w - 16 : c.box.w + 50;
    const resume = button("Resume", false);
    const go = button("Continue with Sonnet", true);
    const close = div({ width: 28, height: 28, display: "flex", alignItems: "center", justifyContent: "center", flex: "none", color: v("text-weak") }, icon("X", 14));
    const words = div({ flex: "1 1 auto", minWidth: "0" },
      text(TITLE, { ...font(13, 600, 18.9), color: v("text-strong"), display: "block", whiteSpace: "normal" }),
      text(SUB, { ...font(12, 400, 16.2), color: v("text-weak"), display: "block", marginTop: 2 }),
    );
    const clock = div({ width: 16, height: 16, flex: "none", display: "flex", alignSelf: narrow ? "flex-start" : "center", marginTop: narrow ? 2 : 0 }, icon("Clock", 16, v("text-weak")));
    const notice = narrow
      ? div({ position: "absolute", left: rowX, width: rowW, display: "flex", flexDirection: "column", gap: 8, opacity: "0", zIndex: "6" },
          div({ display: "flex", gap: 8 }, clock, words, close),
          div({ display: "flex", gap: 8, justifyContent: "flex-end", paddingRight: 36 }, resume, go))
      : div({ position: "absolute", left: rowX, width: rowW, display: "flex", alignItems: "center", gap: 8, opacity: "0", zIndex: "6" }, clock, words, resume, go, close);
    root.append(notice);
    const noticeH = notice.offsetHeight;
    notice.style.top = `${c.box.y - 10 - noticeH}px`;

    const chat = div({ position: "absolute", inset: "0" });
    root.append(chat);
    const reply = chatBubble(chat, "assistant", REPLY, 0, 470);
    const work = div(
      { position: "absolute", left: reply.el.style.left, display: "flex", alignItems: "center", gap: 8, height: 38, padding: "0 14px 0 10px", borderRadius: 19, background: v("assistant"), color: v("assistant-text"), ...font(15, 400, 23), opacity: "0" },
      mark(marks, 20, "working", reduced).el,
      text("Thinking it through"),
    );
    chat.append(work);
    const bottom = c.box.y - 24;
    const place = (b: Bubble | { el: HTMLElement; h: number }, y: number) => ((b.el.style.top = `${y}px`), y);
    const replyY = place(reply, bottom - reply.h);
    place({ el: work, h: 38 }, replyY);
    const ask = chatBubble(chat, "user", ASK, 0, 440);
    const askY = place(ask, replyY - 14 - ask.h);
    const earlierA = chatBubble(chat, "assistant", "Café Lumen, two blocks away. It opens at 7.", 0, 420);
    const aY = place(earlierA, askY - 14 - earlierA.h);
    const earlierU = chatBubble(chat, "user", "Find me a quiet café near the office", 0, 420);
    place(earlierU, aY - 14 - earlierU.h);
    for (const el of [reply.el, ask.el]) el.style.opacity = "0";
    const pending = reply.h + 14 + ask.h + 14;
    const working = reply.h - 38;
    chat.style.transform = `translateY(${pending}px)`;
    const lift = Math.max(0, bottom - (c.box.y - 10 - noticeH - 14));
    return { c, chat, ask, work, reply, notice, go, pending, working, lift };
  },
  async play({ clock }, r) {
    const glide = (from: number, to: number, duration = 320) =>
      clock.animate(r.chat, [{ transform: `translateY(${from}px)` }, { transform: `translateY(${to}px)` }], { duration, easing: EASE_OUT });
    const restWorking = r.working;

    await clock.wait(600);
    press(clock, r.c.send);
    await clock.wait(120);
    r.c.input.textContent = "Do anything";
    r.c.input.style.color = "var(--text-weaker)";
    r.c.send.style.opacity = "0.55";
    r.ask.el.style.opacity = "1";
    glide(r.pending, restWorking);
    bubblePop(clock, r.ask.el, "user");
    await clock.wait(380);
    r.work.style.opacity = "1";
    bubblePop(clock, r.work, "assistant");
    await clock.wait(1200);

    r.notice.style.opacity = "1";
    clock.animate(r.notice, [{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], { duration: 200, easing: EASE_OUT });
    glide(restWorking, restWorking - r.lift);
    if (clock.reduced) return;
    await clock.wait(1700);

    press(clock, r.go);
    await clock.wait(160);
    clock.animate(r.notice, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(6px)" }], { duration: 180, easing: "ease-in", fill: "forwards" });
    glide(restWorking - r.lift, restWorking, 320);
    await clock.wait(900);

    clock.animate(r.work, [{ opacity: 1 }, { opacity: 0 }], { duration: 120, fill: "forwards" });
    r.reply.el.style.opacity = "1";
    glide(restWorking, 0, 300);
    bubblePop(clock, r.reply.el, "assistant");
    await clock.wait(1600);
  },
});