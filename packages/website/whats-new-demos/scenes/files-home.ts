import { at, boxSpring, chatBubble, demo, div, EASE_IN_OUT, EASE_OUT, font, GLASS_OPEN, icon, LAYOUT, measure, panelSurface, press, text, v, type Box, type IconName } from "../kit";
import { composerBar, dockLit, dockRow } from "../kit/shell";

const WIN = { w: 640, h: 400 };

type Row = { kind: "heading"; label: string } | { kind: "row"; icon: IconName; tint?: boolean; title: string; meta?: string; id?: string };

const IDLE: Row[] = [
  { kind: "heading", label: "Recently opened" },
  { kind: "row", icon: "Globe", title: "Lisbon trip", meta: "2m ago" },
  { kind: "row", icon: "fileImage", tint: true, title: "Alfama rooftop.jpg", meta: "1h ago" },
  { kind: "row", icon: "filePdf", tint: true, title: "Flight to Lisbon.pdf", meta: "3h ago" },
  { kind: "row", icon: "FileSpreadsheet", title: "Budget", meta: "5h ago" },
  { kind: "row", icon: "fileMarkdown", tint: true, title: "Packing list.md", meta: "1d ago" },
  { kind: "heading", label: "Files" },
  { kind: "row", icon: "fileImage", tint: true, title: "Tram 28 map.png", meta: "2d ago" },
  { kind: "row", icon: "filePdf", tint: true, title: "Hotel booking.pdf", meta: "3d ago" },
  { kind: "heading", label: "Views" },
  { kind: "row", icon: "Globe", title: "Lisbon trip" },
  { kind: "row", icon: "LayoutList", title: "Reading list" },
  { kind: "row", icon: "LayoutList", title: "Weekly plan" },
];

const QUERY = "lis";
const FOUND: Row[] = [
  { kind: "heading", label: "Files" },
  { kind: "row", icon: "filePdf", tint: true, title: "Flight to Lisbon.pdf" },
  { kind: "row", icon: "fileMarkdown", tint: true, title: "Lisbon itinerary.md" },
  { kind: "heading", label: "Apps & Views" },
  { kind: "row", icon: "Globe", title: "Lisbon trip", meta: "View", id: "pick" },
  { kind: "row", icon: "FileSpreadsheet", title: "Lisbon budget", meta: "App" },
];

const SEARCH_H = 44;
const FOOT_H = 44;
const ROW_H = 32;
const HEAD_FIRST = 22;
const HEAD = 30;
const PAD = 6;

function list(rows: Row[], w: number) {
  const inner = div({ position: "absolute", left: "0", top: "0", width: w });
  const items: HTMLElement[] = [];
  const named: Record<string, HTMLElement> = {};
  let y = PAD;
  rows.forEach((r, i) => {
    if (r.kind === "heading") {
      const first = i === 0;
      const el = text(r.label.toUpperCase(), { ...at(PAD + 8, y + (first ? 4 : 12)), ...font(11, 500, 14), letterSpacing: "0.44px", color: v("text-weak") });
      inner.append(el);
      items.push(el);
      y += first ? HEAD_FIRST : HEAD;
      return;
    }
    const metaW = r.meta ? measure(r.meta, 11) + 2 : 0;
    const el = div(
      { ...at(PAD, y, w - PAD * 2, ROW_H), borderRadius: 8, display: "flex", alignItems: "center", gap: 8, padding: "0 8px", boxSizing: "border-box" },
      div({ width: 16, height: 16, flex: "none", display: "flex", alignItems: "center", justifyContent: "center", color: v("text-weak") }, icon(r.icon, 15, "currentColor", r.tint ? undefined : 1.65)),
      text(r.title, { ...font(12, 450, 15.6), color: v("text-base"), flex: "1 1 auto", minWidth: "0", overflow: "hidden", textOverflow: "ellipsis" }),
      r.meta ? text(r.meta, { ...font(11, 400, 14), color: v("text-weaker"), flex: "none", width: metaW, textAlign: "right" }) : null,
    );
    inner.append(el);
    items.push(el);
    if (r.id) named[r.id] = el;
    y += ROW_H + 1;
  });
  return { inner, items, named, h: y - 1 + PAD };
}

demo({
  world: WIN,
  camera: { x: 0, y: 0, w: WIN.w, h: WIN.h },
  narrowHeight: WIN.h,
  build(scene) {
    const { root, win, mode } = scene;
    const cw = Math.min(600, win.w - 24);
    const comp = composerBar(root, { x: (win.w - cw) / 2, y: win.h - 53 - 46, w: cw });
    const dock = dockRow(root, [
      { label: "Files", icon: "Folder" },
      { label: "Stella", icon: "stella" },
      { label: "Email", icon: "Mail" },
      { label: "Music", icon: "Music" },
      { label: "Budget", icon: "FileSpreadsheet" },
    ], win.w / 2, comp.box.y + comp.box.h + 10);
    const files = dock[0]!;
    const lit = div({ position: "absolute", inset: "0", borderRadius: "inherit", background: dockLit(mode), opacity: "0" });
    files.el.prepend(lit);
    files.el.style.isolation = "isolate";
    lit.style.zIndex = "-1";

    const ask = chatBubble(root, "user", "Plan Saturday in Lisbon", 40, 420);
    chatBubble(root, "assistant", "Alfama in the morning, then tram 28 up to the castle.", ask.y + ask.h + 14, 300);

    const W = Math.min(360, win.w - 16);
    const fcx = files.box.x + files.box.w / 2;
    const px = Math.max(8, Math.min(win.w - 8 - W, fcx - W / 2));
    const bottom = comp.box.y + comp.box.h;
    const idle = list(IDLE, W);
    const found = list(FOUND, W);
    const listH = Math.min(idle.h, bottom - 16 - SEARCH_H - FOOT_H);
    const H = SEARCH_H + listH + FOOT_H;
    const foundH = SEARCH_H + found.h + FOOT_H;

    const caret = div({ ...at(0, 14, 1.5, 16), background: v("text-strong"), opacity: "0" });
    const placeholder = text("Search anything", { ...at(0, 0), ...font(13, 400, 16), color: v("text-weaker") });
    const typed = text("", { ...at(0, 0), ...font(13, 400, 16), color: v("text-strong") });
    const field = div({ position: "relative", flex: "1 1 auto", height: 16 }, placeholder, typed);
    caret.style.top = "0";
    field.append(caret);
    const search = div(
      { ...at(0, 0, W, SEARCH_H), display: "flex", alignItems: "center", gap: 8, padding: "0 14px", boxSizing: "border-box", borderBottom: `1px solid ${v("border")}`, color: v("text-weak") },
      icon("Search", 15, "currentColor", 1.75),
      field,
    );
    const clip = div({ ...at(0, SEARCH_H, W, listH), overflow: "hidden" }, idle.inner);
    const foundClip = div({ ...at(0, SEARCH_H, W, found.h), overflow: "hidden", opacity: "0" }, found.inner);
    const button = (label: string) => text(label, { ...font(13, 500, 16), color: v("text-base"), padding: "6px 13px" });
    const foot = div(
      { position: "absolute", left: "0", bottom: "0", width: W, height: FOOT_H, display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 8px", boxSizing: "border-box", borderTop: `1px solid ${v("border")}` },
      button("Browse all"),
      button("All Apps and Views"),
    );
    const content = div({ position: "absolute", inset: "0", opacity: "0" }, search, clip, foundClip, foot);
    const panel = div({ ...at(px, bottom - H, W, H), ...panelSurface(), background: mode === "light" ? "#ffffff" : "#232326", borderRadius: 16, display: "none", zIndex: "6" }, content);
    root.append(panel);

    const open: Box = { x: px, y: bottom - H, w: W, h: H, r: 16 };
    const shrunk: Box = { x: px, y: bottom - foundH, w: W, h: foundH, r: 16 };
    const from: Box = { ...files.box, r: files.box.h / 2 };
    return { files, lit, panel, content, idle, found, clip, foundClip, listH, open, shrunk, from, caret, placeholder, typed, foot, H, foundH, search };
  },
  async play({ clock }, r) {
    await clock.wait(420);
    press(clock, r.files.el);
    clock.animate(r.lit, [{ opacity: 0 }, { opacity: 1 }], { duration: 140, easing: "ease-out" });
    r.files.el.style.color = "var(--text-strong)";
    await clock.wait(90);

    r.panel.style.display = "block";
    const morph = boxSpring(r.from, r.open, GLASS_OPEN);
    clock.animate(r.panel, morph.frames, { duration: morph.duration });
    clock.animate(r.content, [{ opacity: 0, transform: "scale(0.985)" }, { opacity: 1, transform: "none" }], { duration: 180, delay: 30, easing: "ease-out" });
    const stagger = [r.search, ...r.idle.items, r.foot];
    stagger.forEach((el, i) => clock.animate(el, [{ opacity: 0, transform: "translateY(5px)" }, { opacity: 1, transform: "none" }], { duration: 240, delay: 70 + Math.min(i, 9) * 26, easing: EASE_OUT }));
    clock.animate(r.caret, [{ opacity: 1 }, { opacity: 1, offset: 0.5 }, { opacity: 0, offset: 0.5 }, { opacity: 0 }], { duration: 1060, delay: 300, iterations: Infinity, easing: "linear" });
    if (clock.reduced) return;
    await clock.wait(1750);

    const scroll = r.idle.h - r.listH;
    clock.animate(r.idle.inner, [{ transform: "translateY(0)" }, { transform: `translateY(${-scroll}px)` }], { duration: 900, easing: EASE_IN_OUT });
    await clock.wait(1500);

    r.placeholder.style.opacity = "0";
    for (let i = 1; i <= QUERY.length; i++) {
      r.typed.textContent = QUERY.slice(0, i);
      r.caret.style.left = `${measure(QUERY.slice(0, i), 13) + 1}px`;
      await clock.wait(115);
    }
    await clock.wait(60);
    clock.animate(r.clip, [{ opacity: 1 }, { opacity: 0 }], { duration: 120, easing: "ease-in" });
    clock.animate(r.foundClip, [{ opacity: 0 }, { opacity: 1 }], { duration: 200, delay: 60, easing: "ease-out" });
    r.found.items.forEach((el, i) => clock.animate(el, [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 220, delay: 60 + i * 24, easing: EASE_OUT }));
    const fit = boxSpring(r.open, r.shrunk, LAYOUT);
    clock.animate(r.panel, fit.frames, { duration: fit.duration });
    await clock.wait(700);

    const pick = r.found.named.pick!;
    const hover = document.createElement("div");
    Object.assign(hover.style, { position: "absolute", inset: "0", borderRadius: "8px", background: "var(--hover)", zIndex: "-1" });
    pick.style.isolation = "isolate";
    pick.prepend(hover);
    clock.animate(hover, [{ opacity: 0 }, { opacity: 1 }], { duration: 140, easing: "ease-out" });
    (pick.children[2] as HTMLElement).style.color = "var(--text-strong)";
    await clock.wait(500);
  },
});