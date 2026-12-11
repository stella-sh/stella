// #71: a Drive folder linked in a reply opens in the viewer with everything in it; a photo opens
// from its row, and the header's one Download saves it. Matched to the app at 1200×750 (the folder
// view in shell/display/FolderTabContent.tsx, the viewer in shell/workspace-stage/WorkspaceStage.tsx),
// in a 720×560 window so the viewer reads at the size What's New shows it.
import TRAM from "demo-asset:lisbon-tram.webp";
import VIEW from "demo-asset:lisbon-view.webp";
import { at, chatBubble, demo, div, font, icon, photo, preloadImages, press, spinner, text, v, type IconName, type Style } from "../kit";

preloadImages(TRAM, VIEW);

/** The window: small enough that the chat, the viewer and its type read at What's New's size. */
const WIN = { w: 720, h: 560 };
/** The message box's top: its pill ends 15 above the window's bottom and is 46 tall. */
const COMPOSER_TOP = WIN.h - 15 - 46;
/**
 * The viewer floats 10 under the 56 top bar, as tall as the room above the composer allows
 * (viewer-geometry.ts), the window's width less 8 a side.
 */
const VIEWER = { y: 66, r: 14, header: 40 };
/** Header buttons: 28 square, 6 round, 2 apart; the row ends 6 in from the edge. */
const BTN = { size: 28, gap: 2, r: 6, right: 6 };
/** Folder rows: 36 tall, 8 round, 18 in from the sides, from 77 under the header. */
const ROW = { h: 36, r: 8, side: 18, top: 77 };
const ENTRIES: [IconName, string, string][] = [
  ["fileDownload", "Boarding passes.zip", "54 KB"],
  ["fileImage", "IMG_2041.jpg", "225 KB"],
  ["fileImage", "IMG_2043.jpg", "237 KB"],
  ["fileImage", "IMG_2047.jpg", "167 KB"],
  ["fileImage", "IMG_2052.jpg", "143 KB"],
  ["fileImage", "IMG_2058.jpg", "144 KB"],
  ["fileVideo", "IMG_2059.mp4", "1.3 MB"],
  ["fileImage", "IMG_2063.jpg", "161 KB"],
  ["fileImage", "IMG_2066.jpg", "173 KB"],
  ["fileImage", "IMG_2071.jpg", "246 KB"],
  ["fileImage", "IMG_2074.jpg", "179 KB"],
  ["fileImage", "IMG_2079.jpg", "198 KB"],
  ["filePdf", "Lisbon itinerary.pdf", "39 KB"],
];
const OPENED = 1;
/** The tram photo is 3:4. */
const TRAM_RATIO = 3 / 4;
const POP_OUT = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M10 5.25H7A2.75 2.75 0 0 0 4.25 8v9A2.75 2.75 0 0 0 7 19.75h9A2.75 2.75 0 0 0 18.75 17v-3"/><path d="M13.75 4.25h6v6M19.5 4.5l-7.25 7.25"/></g></svg>`;

demo({
  world: WIN,
  camera: { x: 0, y: 48, w: WIN.w, h: 450 },
  focus: { y: 273 },
  narrowHeight: 450,
  build(scene) {
    const { root, mode, win } = scene;
    const dark = mode === "dark";
    const narrow = win.w < 600;
    const hoverFill = dark ? "#2b2b2d" : "#efefef";
    const rowHover = dark ? "#282728" : "#f4f3f3";

    // The chat: a reply that links the folder, with its favourite photo under it.
    // The chat's content clears the left rail (76 in), and its newest message sits 24 over the message box.
    const col = narrow ? { x: 14, w: win.w - 28, win: win.w } : { x: 76, w: win.w - 76 - 24, win: win.w };
    const tileY = COMPOSER_TOP - 24 - 130;
    const tile = photo(VIEW, { ...at(col.x, tileY, 175, 130), borderRadius: 8 });
    root.append(tile);
    const reply = chatBubble(root, "assistant", "", 0, 560, col);
    const link = text("Lisbon trip", { color: v("link"), textDecoration: "underline", textUnderlineOffset: "3px", whiteSpace: "normal" });
    reply.el.append("Done. They're all in ", link, ", with your itinerary and boarding passes. This one's my favourite:");
    const replyH = reply.el.offsetHeight;
    reply.el.style.borderRadius = replyH > 38 ? "20px" : "19px";
    reply.el.style.top = `${tileY - 10 - replyH}px`;
    const ask = chatBubble(root, "user", "Back from Lisbon! Can you put the trip photos from my phone and camera in one place?", 0, narrow ? 330 : 470, col);
    ask.el.style.top = `${tileY - 10 - replyH - 14 - ask.h}px`;
    const stamp = text("Today 8:36 PM", { position: "absolute", ...font(11, 400, 14), color: v("text-weaker") });
    root.append(stamp);
    stamp.style.left = `${(col.x + col.w / 2) - stamp.offsetWidth / 2}px`;
    stamp.style.top = `${tileY - 10 - replyH - 14 - ask.h - 24}px`;

    // The viewer: the app's background inside a 1px border and the overlay shadow.
    // Sized to the window less 8 a side (a rect the viewer keeps once resized), so it covers the chat.
    const vw = win.w - 16;
    const vh = Math.min(500, COMPOSER_TOP - 12 - 56 - 16);
    const vx = (win.w - vw) / 2;
    const cw = vw - 2;
    const frame = div({
      ...at(vx, VIEWER.y, vw, vh),
      boxSizing: "border-box",
      border: `1px solid ${v("border")}`,
      borderRadius: VIEWER.r,
      background: v("bg"),
      boxShadow: dark ? "0 0 0 0.5px rgba(0,0,0,0.5), 0 12px 36px -6px rgba(0,0,0,0.6)" : "0 0 0 0.5px rgba(0,0,0,0.06), 0 10px 30px -6px rgba(0,0,0,0.16)",
      overflow: "hidden",
      opacity: "0",
      zIndex: "5",
    } as Style);
    root.append(frame);

    // Header: type icon, title, then Share, Download, More | Minimize, Expand, (Open in new window), Close.
    const kindSlot = div({ ...at(14, 12.5, 15, 15) }, icon("Folder", 15, v("text-weak"), 1.75));
    const title = text("Lisbon trip", { ...at(37, 12), ...font(12, 600, 16), color: v("text-strong") });
    const saved = text("Saved", { ...at(0, 12.5), ...font(11, 400, 15), color: v("text-weak"), opacity: "0" });
    frame.append(kindSlot, title, saved);
    const button = (glyph: HTMLElement, x: number) => {
      const el = div({ ...at(x, 6, BTN.size, BTN.size), borderRadius: BTN.r, display: "grid", placeItems: "center", color: v("text-weak") }, glyph);
      frame.append(el);
      return el;
    };
    const pitch = BTN.size + BTN.gap;
    let x = cw - BTN.right - BTN.size;
    button(icon("X", 15, "currentColor", 1.75), x);
    if (!narrow) {
      const pop = icon("X", 15);
      pop.innerHTML = POP_OUT;
      button(pop, (x -= pitch));
    }
    button(icon("Maximize", 15, "currentColor", 1.75), (x -= pitch));
    button(icon("Minus", 15, "currentColor", 1.85), (x -= pitch));
    frame.append(div({ ...at(x - 7, 12, 1, 16), background: dark ? "#323234" : "#efefef" }));
    x -= 7 + BTN.size;
    button(icon("More", 15, "currentColor", 1.75), x);
    // The glyph sits in its own slot, so swapping it for the spinner leaves the press flash alone.
    const downloadGlyph = icon("Download", 15, "currentColor", 1.75);
    const downloadSlot = div({ position: "absolute", inset: "0", display: "grid", placeItems: "center" }, downloadGlyph);
    const download = button(downloadSlot, (x -= pitch));
    button(icon("Share", 15, "currentColor", 1.75), (x -= pitch));

    // Folder: its heading, then every entry, the whole list scrolling as one.
    const bodyH = vh - 2 - VIEWER.header;
    const folder = div({ ...at(0, VIEWER.header, cw, bodyH), overflow: "hidden" });
    folder.append(
      div({ ...at(ROW.side, 32, 18, 18) }, icon("Folder", 18, v("text-weak"), 1.75)),
      text("Lisbon trip", { ...at(ROW.side + 28, 22), ...font(15, 600, 20), letterSpacing: "-0.15px", color: v("text-strong") }),
      text("Stella Drive / Lisbon trip", { ...at(ROW.side + 28, 44), ...font(12, 400, 16), color: v("text-weak") }),
    );
    const rowW = cw - ROW.side * 2;
    const rows = ENTRIES.map(([kind, name, size], i) => {
      const fill = div({ position: "absolute", inset: "0", borderRadius: ROW.r, background: rowHover, opacity: "0" });
      const row = div(
        { ...at(ROW.side, ROW.top + i * ROW.h, rowW, ROW.h), borderRadius: ROW.r },
        fill,
        div({ ...at(8, 9, 18, 18) }, icon(kind, 18, v("text-strong"))),
        text(name, { ...at(36, 10), ...font(12, 400, 16), color: v("text-strong") }),
        text(size, { position: "absolute", right: 8, top: 10.5, ...font(11, 400, 15), fontVariantNumeric: "tabular-nums", color: v("text-weak") }),
      );
      folder.append(row);
      return { row, fill };
    });
    frame.append(folder);

    // The photo, fit into the body above the strip of everything opened from this chat.
    const viewer = div({ ...at(0, VIEWER.header, cw, bodyH), display: "none" });
    // The photo fills the body above the 64 strip, 10 in from the sides and 4 from the top.
    const area = { x: 10, y: 4, w: cw - 20, h: bodyH - 76 };
    const ph = Math.min(area.h, area.w / TRAM_RATIO);
    const pw = ph * TRAM_RATIO;
    viewer.append(photo(TRAM, { ...at(area.x + (area.w - pw) / 2, area.y + (area.h - ph) / 2, pw, ph), borderRadius: 3 }));
    const when = text("8:36 PM", { ...font(11, 400, 14), color: v("text-weak") });
    const thumb = (src: string, selected: boolean) =>
      div(
        { position: "relative", width: 44, height: 44, flex: "none", borderRadius: 8, overflow: "hidden" },
        photo(src, { width: 44, height: 44 }),
        selected ? div({ position: "absolute", inset: "0", borderRadius: 8, boxShadow: `inset 0 0 0 2px ${v("text-strong")}, inset 0 0 0 3px ${v("bg")}` }) : null,
      );
    viewer.append(div({ ...at(0, bodyH - 64, cw, 64), display: "flex", alignItems: "center", justifyContent: "center", gap: 8 }, thumb(TRAM, true), thumb(VIEW, false), when));
    frame.append(viewer);

    return { frame, link, rows, folder, viewer, kindSlot, title, saved, download, downloadSlot, downloadGlyph, hoverFill };
  },
  async play({ clock }, r) {
    await clock.wait(700);

    // The folder link is pressed; the viewer fades in over the chat with the folder listed.
    // The press settles before the viewer starts to cover the link, so the two never pull its colour both ways.
    clock.animate(r.link, [{ opacity: 1 }, { opacity: 0.55, offset: 0.4 }, { opacity: 1 }], { duration: 160, easing: "ease-out" });
    await clock.wait(170);
    clock.animate(r.frame, [{ opacity: 0 }, { opacity: 1 }], { duration: 400, easing: "cubic-bezier(0.33, 1, 0.68, 1)" });
    await clock.wait(1150);

    // Pointer over a photo's row, then it opens in the same viewer.
    const opened = r.rows[OPENED]!;
    clock.animate(opened.fill, [{ opacity: 0 }, { opacity: 1 }], { duration: 90, easing: "ease-out" });
    await clock.wait(520);
    clock.animate(opened.fill, [{ opacity: 1 }, { opacity: 0.6, offset: 0.4 }, { opacity: 1 }], { duration: 160, easing: "ease-out" });
    await clock.wait(110);
    r.folder.style.display = "none";
    r.viewer.style.display = "block";
    r.kindSlot.replaceChildren(icon("fileImage", 15, v("text-strong")));
    r.title.textContent = "IMG_2041.jpg";
    r.saved.style.left = `${37 + r.title.offsetWidth + 8}px`;
    await clock.wait(1000);

    // Download: the button lifts under the pointer, spins while it saves, and "Saved" comes up by the name.
    clock.animate(r.download, [{ background: "transparent" }, { background: r.hoverFill }], { duration: 90, easing: "ease-out" });
    await clock.wait(500);
    press(clock, r.download);
    await clock.wait(90);
    const spin = spinner(clock, 15);
    r.downloadSlot.replaceChildren(spin);
    await clock.wait(300);
    r.downloadSlot.replaceChildren(r.downloadGlyph);
    clock.animate(r.saved, [{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
    await clock.wait(400);
  },
});
