// #61: models you run on your own computer (Ollama, LM Studio) show up in the model picker by themselves.
import { at, chatBubble, composer, demo, div, EASE_OUT, font, panelSurface, icon, press, text, topBar, v, WINDOW, type IconName } from "../kit";

// The whole window, small enough that the picker fits the frame: the app sizes it min(380, 92% of
// the width) × min(475, 80% of the height), and its list scrolls inside above "Show in composer".
// 720 wide keeps the app's 560px What's New frame on the wide window (narrow starts below 518).
const WIN = { w: 720, h: 450 };
const PICKER = { w: 380, h: Math.min(475, Math.round(WIN.h * 0.8)) };
const QUERY = "llama";

function section(name: IconName, label: string, open: boolean) {
  const chev = icon("ChevronDown", 12, v("text-weaker"));
  if (open) chev.style.transform = "rotate(180deg)";
  return div(
    { position: "relative", height: 40, display: "flex", alignItems: "center", gap: 8, padding: "0 18px 0 26px" },
    icon(name, 12),
    text(label, { ...font(11.5, 600, 16), letterSpacing: "0.05em", textTransform: "uppercase", color: v("text-weak"), flex: "1" }),
    chev,
  );
}
const item = (label: string) => div({ height: 31, margin: "0 8px", display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 22px 0 30px", ...font(13, 500, 18), color: v("text-strong"), position: "relative", borderRadius: 8 }, text(label));

demo({
  world: WIN,
  camera: { x: 0, y: 0, w: WIN.w, h: WIN.h },
  focus: { y: 225 },
  // Keep the top capsules and bottom composer wholly in frame, including square phones.
  narrowHeight: WIN.h,
  build(scene) {
    const { root, marks, reduced } = scene;
    // The chat it's in, there from the first frame.
    const ask = chatBubble(root, "user", "Turn my notes from today's call into a short email to the team", 196, 420);
    chatBubble(root, "assistant", "Here's a draft you can send. I kept it to three short paragraphs.", ask.y + ask.h + 14, 420);
    composer(root);
    const bar = topBar(root, marks, reduced, "right");
    const { ai, badge } = bar;
    const right = WINDOW.w - 16 - 32 - 9 - 151 + 58;

    const row = (name: IconName, label: string, checked: boolean) =>
      div({ height: 31, display: "flex", alignItems: "center", gap: 13, padding: "0 22px", ...font(13, 400, 18), color: v("text-base") }, icon(name, 14), text(label, { flex: "1" }), checked ? icon("Check", 14, v("text-strong")) : null);
    const seg = div(
      { margin: "8px 12px 0", height: 28, borderRadius: 10, background: v("hover"), display: "flex", padding: "1px" },
      div({ flex: "1", borderRadius: 9, display: "flex", alignItems: "center", justifyContent: "center", background: v("bg"), boxShadow: `inset 0 0 0 1px ${v("border")}`, ...font(12.5, 500), color: v("text-strong") }, text("Assistant")),
      div({ flex: "1", display: "flex", alignItems: "center", justifyContent: "center", ...font(12.5, 500), color: v("text-base") }, text("Image")),
    );
    const typed = text("", { ...font(12.5, 400, 17), color: v("text-strong") });
    const placeholder = text("Search models…", { ...font(12.5, 400, 17), color: v("text-weaker"), position: "absolute", left: "31px", top: "3.5px" });
    const caret = div({ width: 1, height: 14, background: v("text-strong"), marginLeft: "-7px" });
    const search = div(
      { margin: "24px 14px 0 26px", display: "flex", alignItems: "center", gap: 12 },
      div({ flex: "1", height: 24, borderRadius: 12, background: v("hover"), display: "flex", alignItems: "center", gap: 8, padding: "0 11px", position: "relative" }, icon("Search", 12, v("text-weak")), typed, caret, placeholder),
      icon("Refresh", 13, v("text-weak")),
    );
    // The full list, and what's left once you type: Ollama's llama3.2 under Local.
    const all = div({ paddingTop: "10px" }, section("stellaMark", "Stella", true), item("GPT-6.1 Terra"), item("Muse Ember"), section("claude", "Claude Code", false), section("openai", "ChatGPT", false), section("gemini", "Gemini", false), section("Box", "Local", false));
    const pick = item("llama3.2:3b");
    const check = icon("Check", 14, v("text-strong"));
    check.style.opacity = "0";
    pick.append(check);
    const found = div({ paddingTop: "10px", position: "absolute", left: "0", right: "0", top: "0", opacity: "0" }, section("Box", "Local", true), pick, item("qwen3:8b"));
    const list = div({ position: "relative" }, all, found);
    // Show in composer, with its switch off (kit/Switch: 28×16, the thumb at the left).
    const toggle = div(
      { position: "relative", width: 28, height: 16, borderRadius: 6, background: v("hover"), boxShadow: `inset 0 0 0 1px ${v("border")}`, flex: "none" },
      div({ ...at(0, 0, 16, 16), borderRadius: 4, background: v("bg"), boxShadow: `inset 0 0 0 1px ${v("border")}, 0 1px 2px rgba(0,0,0,0.12)` }),
    );
    const footer = div({ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 8, padding: "8px 22px 14px", flex: "none" }, text("Show in composer", { ...font(12, 400, 20), color: v("text-weak") }), toggle);
    const body = div(
      { flex: "1 1 auto", minHeight: 0, overflow: "hidden" },
      text("Where Stella works", { display: "block", padding: "18px 22px 6px", ...font(11.5, 500, 16), color: v("text-weak") }),
      row("Monitor", "This computer", true),
      row("Cloud", "Cloud", false),
      div({ height: 1, margin: "8px 12px 0", background: v("border"), opacity: "0.6" }),
      seg,
      search,
      list,
    );
    const picker = div(
      { ...at(Math.max(8, right - PICKER.w), 49, Math.min(PICKER.w, WINDOW.w - 16), PICKER.h), borderRadius: 18, ...panelSurface(), opacity: "0", transformOrigin: "85% 0", zIndex: "8", display: "flex", flexDirection: "column" },
      body,
      footer,
    );
    root.append(picker);
    // Once you pick a local model, the AI button's corner shows it (a local model has no brand: the box).
    const localBadge = div({ position: "absolute", inset: "0", display: "flex", color: v("text-base"), opacity: "0" }, icon("Box", 9));
    badge.append(localBadge);
    const stellaBadge = badge.firstElementChild as HTMLElement;
    return { ai, picker, typed, caret, placeholder, all, found, pick, check, stellaBadge, localBadge };
  },
  async play({ clock, reduced }, r) {
    await clock.wait(500);
    press(clock, r.ai);
    await clock.wait(120);
    clock.animate(r.picker, [{ opacity: 0, transform: "scale(0.96) translateY(-6px)" }, { opacity: 1, transform: "none" }], { duration: 240, easing: EASE_OUT });
    await clock.wait(900);

    // Search: Ollama's models were found on their own.
    r.placeholder.style.opacity = "0";
    for (let i = 1; i <= QUERY.length; i++) {
      r.typed.textContent = QUERY.slice(0, i);
      if (!reduced) await clock.wait(75);
    }
    clock.animate(r.all, [{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: "ease-in" });
    clock.animate(r.found, [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 220, delay: 100, easing: EASE_OUT });
    await clock.wait(1100);

    // Pick it: Stella now chats with the model running on this computer.
    r.pick.style.background = v("hover");
    press(clock, r.pick);
    clock.animate(r.check, [{ opacity: 0, transform: "scale(0.6)" }, { opacity: 1, transform: "none" }], { duration: 220, delay: 80, easing: EASE_OUT });
    clock.animate(r.stellaBadge, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(0.6)" }], { duration: 160, delay: 120, easing: "ease-in" });
    clock.animate(r.localBadge, [{ opacity: 0, transform: "scale(0.6)" }, { opacity: 1, transform: "none" }], { duration: 220, delay: 260, easing: EASE_OUT });
    // Under reduced motion the demo holds still here, on the pick.
    if (reduced) return;
    await clock.wait(900);

    // Picked: the picker closes the way it opened, back to the conversation, now on the local model.
    clock.animate(r.picker, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(0.96) translateY(-6px)" }], { duration: 180, easing: "ease-in" });
    await clock.wait(700);
  },
});
