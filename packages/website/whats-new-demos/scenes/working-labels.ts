import { bubblePop, chatBubble, demo, div, EASE_OUT, font, mark, measure, press, text, v, type Bubble } from "../kit";
import { composerBar, dockRow } from "../kit/shell";
import type { StellaCharacterState } from "../../../desktop-rune/ui/ui/stella-character/rig-model";

const WIN = { w: 560, h: 350 };
const ASK = "Move my Alfama hotel to Friday";
const STEPS: { label: string; pose: StellaCharacterState }[] = [
  { label: "Checking my notes", pose: "reading" },
  { label: "Checking your Drive", pose: "searching" },
  { label: "Starting a task", pose: "working" },
  { label: "Filing that away", pose: "writing" },
];
const REPLY = "On it. A task is moving your stay to Friday, and I'll tell you when the hotel confirms.";
const STEP_MS = 1150;
const LABEL = { size: 15, weight: 500 };
const PAD_L = 10;
const PAD_R = 14;
const GAP = 8;
const MARK = 24;

demo({
  world: WIN,
  camera: { x: 0, y: 0, w: WIN.w, h: WIN.h },
  narrowHeight: WIN.h,
  build(scene) {
    const { root, marks, reduced, win } = scene;
    const cw = Math.min(520, win.w - 24);
    const comp = composerBar(root, { x: (win.w - cw) / 2, y: win.h - 53 - 46, w: cw });
    dockRow(root, [
      { label: "Files", icon: "Folder" },
      { label: "Stella", icon: "stella" },
      { label: "Email", icon: "Mail" },
      { label: "Music", icon: "Music" },
    ], win.w / 2, comp.box.y + comp.box.h + 10);
    comp.input.textContent = ASK;
    comp.input.style.color = "var(--text-strong)";
    comp.send.style.opacity = "1";

    const chat = div({ position: "absolute", inset: "0" });
    root.append(chat);
    const bottom = comp.box.y - 22;
    const place = (b: { el: HTMLElement; h: number }, y: number) => ((b.el.style.top = `${y}px`), y);

    const reply = chatBubble(chat, "assistant", REPLY, 0, 430);
    const replyY = place(reply, bottom - reply.h);

    const m = mark(marks, MARK, "reading", reduced);
    const labels = STEPS.map((s) => text(s.label, { position: "absolute", left: "0", top: "0", ...font(LABEL.size, LABEL.weight, 23), color: v("assistant-text"), opacity: "0" }));
    const shine = STEPS.map((s) => text(s.label, { position: "absolute", left: "0", top: "0", ...font(LABEL.size, LABEL.weight, 23), color: v("text-weaker"), opacity: "0" }));
    const slot = div({ position: "relative", height: 23, flex: "1 1 auto" }, ...labels, ...shine);
    const widths = STEPS.map((s) => PAD_L + MARK + GAP + measure(s.label, LABEL.size, LABEL.weight) + PAD_R);
    const work = div(
      { position: "absolute", left: reply.el.style.left, height: 38, width: widths[0], boxSizing: "border-box", display: "flex", alignItems: "center", gap: GAP, padding: `0 ${PAD_R}px 0 ${PAD_L}px`, borderRadius: 19, background: v("assistant"), overflow: "hidden", opacity: "0" },
      div({ width: MARK, height: 23, display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }, m.el),
      slot,
    );
    chat.append(work);
    place({ el: work, h: 38 }, replyY);

    const ask = chatBubble(chat, "user", ASK, 0, 420);
    const askY = place(ask, replyY - 14 - ask.h);
    const a0 = chatBubble(chat, "assistant", "December 14 to 18. Your flight leaves at 9:40.", 0, 420);
    const a0Y = place(a0, askY - 14 - a0.h);
    const u0 = chatBubble(chat, "user", "When's my Lisbon trip?", 0, 420);
    place(u0, a0Y - 14 - u0.h);
    for (const el of [reply.el, ask.el]) el.style.opacity = "0";
    const pending = reply.h + 14 + ask.h + 14;
    const working = reply.h - 38;
    chat.style.transform = `translateY(${pending}px)`;
    return { comp, chat, ask, reply, work, labels, shine, widths, mark: m.handle, pending, working };
  },
  async play({ clock }, r) {
    const glide = (from: number, to: number, duration = 320) =>
      clock.animate(r.chat, [{ transform: `translateY(${from}px)` }, { transform: `translateY(${to}px)` }], { duration, easing: EASE_OUT });
    const sweep = (i: number) => {
      const el = r.shine[i]!;
      const w = r.widths[i]! - PAD_L - MARK - GAP - PAD_R;
      const win = w * 0.44;
      el.style.opacity = "1";
      clock.animate(el, [
        { clipPath: `inset(-4px ${w + 6}px -4px ${-win - 6}px)` },
        { clipPath: `inset(-4px ${-win - 6}px -4px ${w + 6}px)` },
      ], { duration: 1300, easing: "cubic-bezier(0.45, 0, 0.55, 1)", fill: "forwards" });
    };
    const show = (i: number, first: boolean) => {
      const el = r.labels[i]!;
      el.style.opacity = "1";
      if (!first) clock.animate(el, [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 240, easing: "ease-out" });
      if (!clock.reduced) sweep(i);
    };
    const hide = (i: number) => {
      clock.animate(r.labels[i]!, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(-4px)" }], { duration: 200, easing: "ease-in", fill: "forwards" });
      clock.animate(r.shine[i]!, [{ opacity: 1 }, { opacity: 0 }], { duration: 100, fill: "forwards" });
    };

    await clock.wait(450);
    press(clock, r.comp.send);
    await clock.wait(110);
    r.comp.input.textContent = "Do anything";
    r.comp.input.style.color = "var(--text-weaker)";
    r.comp.send.style.opacity = "0.55";
    r.ask.el.style.opacity = "1";
    glide(r.pending, r.working);
    bubblePop(clock, r.ask.el, "user");
    await clock.wait(300);
    r.work.style.opacity = "1";
    show(0, true);
    bubblePop(clock, r.work, "assistant");
    if (clock.reduced) return;
    await clock.wait(STEP_MS);

    for (let i = 1; i < STEPS.length; i++) {
      hide(i - 1);
      show(i, false);
      r.mark.setState(STEPS[i]!.pose);
      clock.animate(r.work, [{ width: `${r.widths[i - 1]}px` }, { width: `${r.widths[i]}px` }], { duration: 280, delay: r.widths[i]! < r.widths[i - 1]! ? 140 : 0, easing: EASE_OUT });
      await clock.wait(STEP_MS);
    }

    clock.animate(r.work, [{ opacity: 1 }, { opacity: 0 }], { duration: 90, fill: "forwards" });
    r.reply.el.style.opacity = "1";
    glide(r.working, 0, 300);
    bubblePop(clock, r.reply.el, "assistant");
    r.mark.setState("happy");
    await clock.wait(900);
  },
});