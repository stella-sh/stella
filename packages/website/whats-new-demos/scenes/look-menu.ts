// #70: a new chat offers to change how Stella looks. The starter opens a menu of concrete changes
// the moment you press it, and picking one sends that request.
import { at, boxSpring, bubblePop, chatBubble, composer, demo, div, EASE_OUT, font, GLASS_OPEN, icon, measure, panelSurface, springSamples, text, topBar, v, type Box, type IconName, type Style } from "../kit";

// The whole window, small enough that the empty chat, its starters and the menu fit the frame.
const WIN = { w: 720, h: 450 };
/** StarterChips: 34pt pills, 13/17 at 500, 14pt icons at 1.75, 8 apart; 48pt in from the sides (8 when narrow). */
const CHIP_H = 34;
/** The menu (Menu.tsx): 7pt in, 33pt rows (8 + 17 + 8), 22pt corners, 8 above its trigger, at least 220 wide. */
const MENU = { pad: 7, row: 33, r: 22, gap: 8, minW: 220 };
const CHOICES: [IconName, string][] = [
  ["FileText", "Warm paper"],
  ["Code", "Retro terminal"],
  ["Sparkles", "Sunset tangerine"],
  ["Clock", "Live clock in top bar"],
];
const PROMPT = "Give Stella a warm paper look right now: change the interface to a soft cream paper background, dark espresso text, warm terracotta accents on buttons and chat bubbles, and subtle paper-toned surfaces.";

const mixed = (name: Parameters<typeof v>[0], pct: number) => `color-mix(in oklab, ${v(name)} ${pct}%, transparent)`;

function chip(name: IconName, label: string, chevron = false) {
  const lead = icon(name, 14, v("text-weak"), 1.75);
  const words = text(label, { ...font(13, 500, 17), color: v("text-base") });
  const chev = chevron ? div({ width: 14, height: 14, display: "grid", placeItems: "center" }, icon("ChevronDown", 13, v("text-weaker"), 1.75)) : null;
  const el = div(
    { height: CHIP_H, boxSizing: "border-box", padding: chevron ? "0 11px 0 13px" : "0 13px", display: "flex", alignItems: "center", gap: 7, borderRadius: CHIP_H / 2, flex: "none", position: "relative", background: mixed("text-strong", 4), boxShadow: `inset 0 0 0 1px ${mixed("border", 80)}` },
    lead,
    words,
    chev,
  );
  return { el, lead, words, chev };
}

demo({
  world: WIN,
  camera: { x: 0, y: 0, w: WIN.w, h: WIN.h },
  focus: { y: 225 },
  narrowHeight: WIN.h,
  build(scene) {
    const { root, marks, reduced, win } = scene;
    topBar(root, marks, reduced, "right");
    const c = composer(root);
    const narrow = win.w < 600;
    const side = narrow ? 8 : 48;

    const empty = text("Start a conversation", { ...at(0, 0), ...font(14, 400, 20), color: v("text-weaker") });
    root.append(empty);

    // The starters, wrapping as the app's row does, centred over the message box.
    const tidy = chip("FolderOpen", "Tidy my Downloads");
    const slow = chip("Monitor", "What's slowing my computer?");
    const look = chip("Palette", "Change how Stella looks", true);
    // The glass grows out from under the starter, so it never covers it.
    look.el.style.zIndex = "9";
    const chips = div({ ...at(side, 0), width: win.w - side * 2, display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 8 }, tidy.el, slow.el, look.el);
    root.append(chips);
    const chipsBottom = c.box.y - 4 - 10;
    chips.style.top = `${chipsBottom - chips.offsetHeight}px`;

    // The empty chat's line, in the middle of the room the chat has.
    const roomTop = 56;
    empty.style.left = `${(win.w - empty.offsetWidth) / 2}px`;
    empty.style.top = `${(roomTop + parseFloat(chips.style.top)) / 2 - 10}px`;

    // The menu: a glass panel growing out of the starter, above it, centred on it.
    const trigger: Box = { x: side + look.el.offsetLeft, y: parseFloat(chips.style.top) + look.el.offsetTop, w: look.el.offsetWidth, h: CHIP_H, r: CHIP_H / 2 };
    const rows = CHOICES.map(([name, label]) =>
      div(
        { height: MENU.row, boxSizing: "border-box", padding: "0 12px", display: "flex", alignItems: "center", gap: 10, borderRadius: MENU.r - MENU.pad, position: "relative" },
        div({ width: 16, height: 16, display: "grid", placeItems: "center", flex: "none" }, icon(name, 16, v("text-weak"), 1.75)),
        text(label, { ...font(13, 500, 17), color: v("text-base") }),
      ),
    );
    const menuW = Math.max(MENU.minW, Math.ceil(Math.max(...CHOICES.map(([, l]) => measure(l, 13, 500))) + 12 + 16 + 10 + 12 + MENU.pad * 2));
    const menuH = MENU.pad * 2 + MENU.row * CHOICES.length;
    const open: Box = { x: Math.min(win.w - 8 - menuW, Math.max(8, trigger.x + trigger.w / 2 - menuW / 2)), y: trigger.y - MENU.gap - menuH, w: menuW, h: menuH, r: MENU.r };
    const hover = div({ ...at(MENU.pad, MENU.pad, menuW - MENU.pad * 2, MENU.row), borderRadius: MENU.r - MENU.pad, background: mixed("text-strong", scene.mode === "dark" ? 12 : 8), opacity: "0" });
    const content = div({ ...at(0, 0, menuW, menuH), opacity: "0" }, hover, div({ ...at(MENU.pad, MENU.pad, menuW - MENU.pad * 2, menuH - MENU.pad * 2) }, ...rows));
    const menu = div({ ...at(0, 0, 0, 0), ...panelSurface(), borderRadius: MENU.r, display: "none", zIndex: "8" } as Style, content);
    root.append(menu);

    // What the pick sends, and Stella's first answer, where a new chat puts them.
    // The chat keeps its newest message 24 over the message box, so the reply lifts the request.
    const answer = chatBubble(root, "assistant", "Going warm paper: cream background, espresso text, and terracotta accents coming up.", 0, 470);
    answer.el.style.top = `${c.box.y - 24 - answer.h}px`;
    const sent = chatBubble(root, "user", PROMPT, 0, 560);
    const shift = answer.h + 14;
    sent.el.style.top = `${c.box.y - 24 - sent.h}px`;
    for (const el of [sent.el, answer.el]) el.style.opacity = "0";
    return { c, empty, chips, look, menu, shift, content, hover, rows, trigger, open, sent, answer };
  },
  async play({ clock }, r) {
    const strong = v("text-strong");
    await clock.wait(700);

    // The pointer comes to the starter: its fill and edge lift.
    const rest = [{ background: mixed("text-strong", 4), boxShadow: `inset 0 0 0 1px ${mixed("border", 80)}` }, { color: v("text-base") }, { color: v("text-weak") }];
    const shown = [{ background: mixed("text-strong", 9), boxShadow: `inset 0 0 0 1px ${v("text-weaker")}` }, { color: strong }, { color: strong }];
    const lift = (from: Keyframe[], to: Keyframe[], dur: number) =>
      [r.look.el, r.look.words, r.look.lead].forEach((el, i) => clock.animate(el, [from[i]!, to[i]!], { duration: dur, easing: "ease-out" }));
    lift(rest, shown, 120);
    await clock.wait(500);

    // Press: the menu opens as the button goes down, growing out of it on the glass spring.
    clock.animate(r.look.el, [{ transform: "scale(1)" }, { transform: "scale(0.97)", offset: 0.4 }, { transform: "scale(1)" }], { duration: 200, easing: "ease-out", composite: "add" });
    clock.animate(r.look.chev!, [{ transform: "rotate(0deg)" }, { transform: "rotate(180deg)" }], { duration: 160, easing: EASE_OUT });
    r.menu.style.display = "block";
    const morph = boxSpring(r.trigger, r.open, GLASS_OPEN);
    clock.animate(r.menu, morph.frames, { duration: morph.duration });
    // It fades in as it grows (the app's glass morph), so it's never an empty shell over the starter.
    clock.animate(r.menu, [{ opacity: 0 }, { opacity: 1 }], { duration: 90, easing: "linear" });
    clock.animate(r.content, [{ opacity: 0, transform: "scale(0.98)" }, { opacity: 1, transform: "none" }], { duration: 150, delay: 30, easing: "ease-out" });
    if (clock.reduced) return;
    await clock.wait(650);

    // Down to Warm paper.
    clock.animate(r.hover, [{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: "ease-out" });
    const first = r.rows[0]!;
    clock.animate(first.lastElementChild!, [{ color: v("text-base") }, { color: strong }], { duration: 120, easing: "ease-out" });
    clock.animate(first.firstElementChild!.firstElementChild!, [{ color: v("text-weak") }, { color: strong }], { duration: 120, easing: "ease-out" });
    await clock.wait(600);

    // Pick it: the menu closes as the request is sent, in the same frame (Menu.tsx closes on
    // select; a new chat's first message has no entrance), and the starters fade with the empty chat.
    r.menu.style.display = "none";
    r.sent.el.style.opacity = "1";
    clock.animate(r.chips, [{ opacity: 1 }, { opacity: 0 }], { duration: 150, easing: "ease-out" });
    clock.animate(r.empty, [{ opacity: 1 }, { opacity: 0 }], { duration: 150, easing: "ease-out" });
    await clock.wait(900);
    const glide = springSamples(320, 0);
    clock.animate(r.sent.el, glide.offsets.map((offset, i) => ({ offset, transform: `translateY(${-r.shift * glide.values[i]!}px)` })), { duration: glide.total });
    bubblePop(clock, r.answer.el, "assistant");
    await clock.wait(500);
  },
});
