import { bubblePop, chatBubble, composer, demo, div, EASE_IN_OUT, EASE_OUT, font, press, text, v } from "../kit";

const WIN = { w: 720, h: 450 };
const ASK = "When's the cheapest month to fly to Lisbon?";
const LEAD = "October is the cheapest, about half what July costs.";
const QUESTION = "Want me to watch October fares?";
const PICK = "Watch October";
const OTHER = "Not now";
const DONE = "Watching. I'll tell you if it drops under $400.";
const FARES = [
  { month: "Jun", fare: 640 },
  { month: "Jul", fare: 780 },
  { month: "Aug", fare: 710 },
  { month: "Sep", fare: 520 },
  { month: "Oct", fare: 410 },
];
const TOP = 800;
const HOVERED = 4;
const GAP = 14;

const tint = (pct: number) => `color-mix(in srgb, ${v("text-strong")} ${pct}%, transparent)`;

function chart(width: number, height: number) {
  const left = 40;
  const bottom = 20;
  const plotTop = 6;
  const plotH = height - bottom - plotTop;
  const plotW = width - left;
  const band = plotW / FARES.length;
  const el = div({ position: "relative", width, height, flex: "none" });
  for (let tick = 0; tick <= TOP; tick += 200) {
    const y = plotTop + plotH - (tick / TOP) * plotH;
    el.append(
      div({ position: "absolute", left, top: Math.round(y), width: plotW, height: 1, background: tint(4) }),
      text(`$${tick}`, { position: "absolute", left: 0, top: y - 8, width: left - 8, textAlign: "right", ...font(11, 400, 16), color: v("text-weaker") }),
    );
  }
  const scrub = div({ position: "absolute", left: left + band * HOVERED, top: plotTop, width: band, height: plotH, background: tint(5), opacity: "0" });
  el.append(scrub);
  FARES.forEach((f, i) => {
    const h = (f.fare / TOP) * plotH;
    const w = band * 0.72;
    el.append(
      div({ position: "absolute", left: left + band * i + (band - w) / 2, top: plotTop + plotH - h, width: w, height: h, borderRadius: "2px 2px 0 0", background: v("primary") }),
      text(f.month, { position: "absolute", left: left + band * i, top: plotTop + plotH + 4, width: band, textAlign: "center", ...font(11, 400, 14), color: v("text-weaker") }),
    );
  });
  const hovered = FARES[HOVERED]!;
  const tip = div(
    { position: "absolute", right: width - (left + band * HOVERED) + 10, top: 4, padding: "6px 8px", borderRadius: 8, background: v("panel"), boxShadow: `inset 0 0 0 1px ${v("panel-rim")}, ${v("panel-shadow")}`, display: "flex", flexDirection: "column", gap: 3, opacity: "0", zIndex: "2" },
    text(hovered.month, { ...font(11, 600, 15), color: v("text-strong") }),
    div({ display: "flex", alignItems: "center", gap: 6 }, div({ width: 7, height: 7, borderRadius: 4, background: v("primary") }), text(`$${hovered.fare}.00`, { ...font(11, 500, 15), color: v("text-strong") })),
  );
  el.append(tip);
  const bar = { x: left + band * HOVERED + band / 2, y: plotTop + plotH - ((hovered.fare / TOP) * plotH) / 2 };
  return { el, scrub, tip, bar };
}

function choice(label: string) {
  const fill = div({ position: "absolute", inset: "0", borderRadius: "inherit", background: v("primary"), opacity: "0" });
  const words = text(label, { position: "relative", ...font(13, 600, 18), color: v("text-strong") });
  const el = div({ position: "relative", height: 32, padding: "0 14px", borderRadius: 16, display: "flex", alignItems: "center", flex: "none", background: tint(3) }, fill, words);
  return { el, fill, words };
}

function pointer() {
  const el = div({ position: "absolute", left: 0, top: 0, width: 18, height: 24, opacity: "0", zIndex: "8", pointerEvents: "none", filter: "drop-shadow(0 1px 1.5px rgba(0,0,0,0.35))" });
  el.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 24" width="18" height="24" aria-hidden="true"><path d="M1.5 1.5v17.2l4.3-4.1 2.9 6.8 3-1.3-2.9-6.7h6.1z" fill="#fff" stroke="#111" stroke-width="1.3" stroke-linejoin="round"/></svg>`;
  return el;
}

demo({
  world: WIN,
  camera: { x: 0, y: 0, w: WIN.w, h: WIN.h },
  narrowHeight: WIN.h,
  build(scene) {
    const { root, win } = scene;
    const narrow = win.w < 600;
    const c = composer(root);
    const fade = "linear-gradient(to bottom, transparent 0, #000 32px)";
    const chat = div({ position: "absolute", inset: "0" });
    root.append(div({ position: "absolute", inset: "0", maskImage: fade, webkitMaskImage: fade } as never, chat));
    const col = { x: narrow ? 16 : 56, w: narrow ? win.w - 32 : win.w - 112, win: win.w };

    const replyW = Math.min(narrow ? col.w - 16 : 470, col.w - 24);
    const graph = chart(replyW - 28, narrow ? 118 : 128);
    const pick = choice(PICK);
    const other = choice(OTHER);
    const reply = div(
      { position: "absolute", left: col.x, width: replyW, boxSizing: "border-box", padding: "9px 14px 12px", borderRadius: 20, background: v("assistant"), color: v("assistant-text"), display: "flex", flexDirection: "column", transformOrigin: "0% 100%" },
      text(LEAD, { ...font(15, 400, 23), whiteSpace: "normal", textWrap: "balance" } as never),
      div({ marginTop: 10 }, graph.el),
      text(QUESTION, { ...font(15, 400, 23), whiteSpace: "normal", marginTop: 12 }),
      div({ display: "flex", gap: 8, marginTop: 10 }, pick.el, other.el),
    );
    chat.append(reply);
    const replyH = reply.offsetHeight;

    const bottom = c.box.y - 24;
    const sent = chatBubble(chat, "user", PICK, 0, 300, col);
    const done = chatBubble(chat, "assistant", DONE, 0, narrow ? col.w - 40 : 460, col);
    const ask = chatBubble(chat, "user", ASK, 0, narrow ? col.w - 48 : 440, col);
    const doneY = bottom - done.h;
    const sentY = doneY - GAP - sent.h;
    const replyY = sentY - GAP - replyH;
    const askY = replyY - GAP - ask.h;
    const place = (el: HTMLElement, y: number) => (el.style.top = `${y}px`);
    place(done.el, doneY);
    place(sent.el, sentY);
    place(reply, replyY);
    place(ask.el, askY);
    for (const b of [sent, done]) b.el.style.opacity = "0";
    const before = sent.h + GAP + done.h + GAP;
    chat.style.transform = `translateY(${before}px)`;

    const cursor = pointer();
    root.append(cursor);
    const origin = (el: HTMLElement) => {
      let x = 0, y = 0;
      for (let n: HTMLElement | null = el; n && n !== chat; n = n.offsetParent as HTMLElement | null) { x += n.offsetLeft; y += n.offsetTop; }
      return { x, y: y + before };
    };
    const g = origin(graph.el);
    const p = origin(pick.el);
    const barAt = { x: g.x + graph.bar.x, y: g.y + graph.bar.y };
    const pickAt = { x: p.x + pick.el.offsetWidth * 0.55, y: p.y + 18 };
    const rest = { x: Math.min(win.w - 40, barAt.x + 70), y: Math.min(c.box.y - 30, barAt.y + 150) };
    cursor.style.transform = `translate(${rest.x}px, ${rest.y}px)`;
    return { chat, graph, pick, sent, done, cursor, before, sentH: sent.h + GAP, barAt, pickAt, rest };
  },
  async play({ clock }, r) {
    const glide = (from: number, to: number, duration = 340) =>
      clock.animate(r.chat, [{ transform: `translateY(${from}px)` }, { transform: `translateY(${to}px)` }], { duration, easing: EASE_OUT });
    const move = (from: { x: number; y: number }, to: { x: number; y: number }, duration: number) =>
      clock.animate(r.cursor, [{ transform: `translate(${from.x}px, ${from.y}px)` }, { transform: `translate(${to.x}px, ${to.y}px)` }], { duration, easing: EASE_IN_OUT });
    const show = (el: HTMLElement, on: boolean, duration = 140) =>
      clock.animate(el, [{ opacity: on ? 0 : 1 }, { opacity: on ? 1 : 0 }], { duration, easing: "ease-out" });

    if (!clock.reduced) {
      await clock.wait(500);
      show(r.cursor, true, 160);
      move(r.rest, r.barAt, 620);
      await clock.wait(560);
      show(r.graph.scrub, true, 90);
      show(r.graph.tip, true, 120);
      clock.animate(r.graph.tip, [{ transform: "translateY(3px)" }, { transform: "none" }], { duration: 160, easing: EASE_OUT });
      await clock.wait(1000);
      move(r.barAt, r.pickAt, 560);
      await clock.wait(130);
      show(r.graph.scrub, false, 120);
      show(r.graph.tip, false, 120);
      await clock.wait(480);
    }
    press(clock, r.pick.el);
    show(r.pick.fill, true, 160);
    clock.animate(r.pick.words, [{ color: "var(--text-strong)" }, { color: "#fff" }], { duration: 160, easing: "ease-out" });
    await clock.wait(220);
    r.sent.el.style.opacity = "1";
    glide(r.before, r.before - r.sentH);
    bubblePop(clock, r.sent.el, "user");
    await clock.wait(700);
    show(r.cursor, false, 200);
    r.done.el.style.opacity = "1";
    glide(r.before - r.sentH, 0);
    bubblePop(clock, r.done.el, "assistant");
    await clock.wait(1000);
  },
});