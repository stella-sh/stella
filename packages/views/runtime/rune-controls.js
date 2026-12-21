// Optional @rune/ui functions, shared by the native and portable VMs. Not host
// widgets: each returns an ordinary Rune tree, with the same event and storage
// boundaries as handwritten boxes. No hidden send, effect, timers or network.
function runeControls(ui, stella) {
  const { col, row, box, text, icon } = ui;
  const accent = () => stella.theme.dark ? "#87b4ff" : "#245ecd";
  const surface = () => stella.theme.dark ? "#ffffff12" : "#1523480d";
  function value(id, initial) {
    const stored = stella.storage.get(id);
    return [stored == null ? initial : stored, (next) => stella.storage.set(id, next)];
  }
  // Remembers the pick itself (per message for a reply block, synced to the person's other devices) unless the author
  // passes `selected`, so a tapped option stays marked. Pressing another option moves the mark and calls onPick again.
  function Choices({ id, options, onPick, selected }) {
    let hash = 5381;
    const all = options.join("\n");
    for (let i = 0; i < all.length; i++) hash = (hash * 33 + all.charCodeAt(i)) >>> 0;
    const [picked, setPicked] = value("ui.choice." + (id != null ? String(id) : hash.toString(36)), null);
    const own = selected === undefined;
    const current = own ? picked : selected;
    return row({ w: "full", gap: 8, wrap: true }, options.map((name) => {
      const active = current === name;
      return row({ key: name, center: true, radius: 18, px: 16, minH: 36, py: 7,
        label: name, role: "button", selected: active, fill: active ? accent() : surface(),
        borderWidth: 1, border: active ? accent() : "separator", pressScale: 0.97,
        onPress: () => {
          if (own && picked !== name) setPicked(name);
          onPick(name);
        } }, [
        text(name, { size: 14, weight: "medium", color: active ? (stella.theme.dark ? "#101723" : "#ffffff") : "text" }),
      ]);
    }));
  }
  function Slider({ label, value, onChange, min = 0, max = 100, step = 1 }) {
    if (!(max > min && step > 0)) throw new Error("Slider needs max > min and step > 0.");
    const clamp = (n) => Math.min(max, Math.max(min, n));
    const pc = 100 * (clamp(value) - min) / (max - min);
    const change = ({ fx }) => {
      const next = clamp(Number((min + Math.round(fx * (max - min) / step) * step).toFixed(8)));
      if (next !== value) onChange(next);
    };
    // Equal inset on both sides keeps the thumb inside at either endpoint.
    return col({ w: "full", gap: 2 }, [
      row({ w: "full", align: "center", gap: 12 }, [
        text(label, { size: 14, grow: 1, minW: 0 }),
        text(value, { weight: "semibold", size: 15, tabular: true, color: accent() }),
      ]),
      row({ w: "full", h: 34, align: "center", role: "slider", label: label + ": " + value,
        cursor: "ew-resize", onDrag: change }, [
        row({ h: 5, w: "full", radius: 3, fill: "control-off", align: "center" }, [
          box({ h: 5, radius: 3, w: pc + "%", fill: accent() }),
          box({ w: 16, h: 16, ml: -16 * pc / 100, radius: 8, fill: accent() }),
        ]),
      ]),
    ]);
  }
  function Checklist({ id, items }) {
    const [saved, set] = value(id, []);
    const done = Array.isArray(saved) ? saved : [];
    return col({ w: "full" }, items.map((name) => {
      const yes = done.indexOf(name) !== -1;
      return row({ key: name, w: "full", minH: 36, py: 5, gap: 10, align: "center",
        label: name, selected: yes, role: "checkbox", radius: 6, hover: "hover",
        onPress: () => set(yes ? done.filter((item) => item !== name) : done.concat([name])) }, [
        box({ w: 19, h: 19, radius: 6, center: true, borderWidth: 1,
          border: yes ? accent() : "control-off", fill: yes ? accent() : surface() },
          yes ? [icon({ name: "check", size: 14, color: stella.theme.dark ? "#101723" : "#ffffff" })] : []),
        text(name, { size: 15, grow: 1, minW: 0, color: yes ? "text-secondary" : "text" }),
      ]);
    }));
  }
  function Bars({ data, prefix = "", suffix = "", color }) {
    // A currency sign belongs in front however it was passed, and a computed share never shows its long tail.
    const sign = /^\s?[$€£¥]$/.test(suffix);
    const money = sign || /[$€£¥]$/.test(prefix);
    const cents = money && Object.keys(data).some((name) => Math.round(data[name] * 100) % 100 !== 0);
    const shown = (n) => (sign ? suffix.trim() : prefix) + (cents ? n.toFixed(2) : String(Math.round(n * 100) / 100)).replace(/\B(?=(\d{3})+(?!\d))(?<!\.\d*)/g, ",") + (sign ? "" : suffix);
    const names = Object.keys(data);
    const top = names.reduce((n, name) => Math.max(n, data[name]), 0);
    // Room for the longest word of a label, so none splits.
    const word = Math.min(128, Math.max(0, ...names.map((name) => Math.max(...name.split(/[\s-]+/).map((part) => part.length * 7.6)))));
    return col({ w: "full", gap: 12 }, names.map((name) => {
      const n = data[name];
      if (!(typeof n === "number" && n >= 0 && Number.isFinite(n))) throw new Error("Bars needs non-negative numbers.");
      return row({ key: name, w: "full", gap: 10, minH: 20, align: "center" }, [
        text(name, { w: "22%", minW: Math.ceil(word), size: 14 }),
        row({ grow: 1, w: 0, h: 9, radius: 5, fill: surface() }, [
          box({ w: (top ? n / top * 100 : 0) + "%", h: 9, radius: 5, fill: color || accent() }),
        ]),
        text(shown(n), { w: "22%", noWrap: true, textAlign: "end", weight: "medium", tabular: true, size: 14 }),
      ]);
    }));
  }
  // What each part is of the whole: a ring to scale, with every share named beside it.
  function Pie({ data, prefix = "", suffix = "" }) {
    const names = Object.keys(data), total = names.reduce((sum, name) => sum + data[name], 0);
    if (!(total > 0) || names.some((name) => !(data[name] >= 0))) throw new Error("Pie needs non-negative numbers that add up to more than 0.");
    const hues = ["#4878db", "#e0913a", "#3f9b6c", "#a867c9", "#d75d5d", "#3ba3b5", "#8a93a3"];
    const money = /[$€£¥]$/.test(prefix) && names.some((name) => Math.round(data[name] * 100) % 100 !== 0);
    const shown = (n) => prefix + (money ? n.toFixed(2) : String(Math.round(n * 100) / 100)).replace(/\B(?=(\d{3})+(?!\d))(?<!\.\d*)/g, ",") + suffix;
    const share = (n) => { const pc = n / total * 100; return pc > 0 && pc < 1 ? "<1%" : Math.round(pc) + "%"; };
    const own = suffix.trim() === "%" || (!prefix && !suffix && Math.abs(total - 100) < 1);
    const spot = (turn, r) => (56 + r * Math.sin(turn * 2 * Math.PI)).toFixed(2) + " " + (56 - r * Math.cos(turn * 2 * Math.PI)).toFixed(2);
    let at = 0;
    const paths = names.flatMap((name, i) => {
      const from = at, part = data[name] / total;
      at += part;
      const cut = Math.min(0.004, part / 4), a = part > 0.995 ? 0 : from + cut, b = part > 0.995 ? 0.9999 : from + part - cut, big = b - a > 0.5 ? 1 : 0;
      return part > 0 ? [{ d: "M" + spot(a, 54) + " A54 54 0 " + big + " 1 " + spot(b, 54) + " L" + spot(b, 32) + " A32 32 0 " + big + " 0 " + spot(a, 32) + " Z", fill: hues[Math.min(i, 6)] }] : [];
    });
    return row({ w: "full", gap: 18, align: "center" }, [
      box({ w: 112, h: 112 }, [ui.vector({ w: 112, h: 112, paths })]),
      col({ grow: 1, w: 0, maxW: 320, gap: 7 }, names.map((name, i) => row({ key: name, w: "full", gap: 8, align: "start" }, [
        box({ w: 9, h: 9, mt: 5, radius: 3, fill: hues[Math.min(i, 6)] }),
        text(name, { size: 14, grow: 1, w: 0, minW: 0 }),
        ...(own ? [] : [text(shown(data[name]), { size: 14, noWrap: true, tabular: true, color: "text-secondary" })]),
        text(share(data[name]), { size: 14, noWrap: true, tabular: true, weight: "medium", minW: 34, textAlign: "end" }),
      ]))),
    ]);
  }
  // A change over time: one line, with the lowest, highest and latest figures written on it.
  function Line({ data, prefix = "", suffix = "" }) {
    const names = Object.keys(data), all = names.map((name) => data[name]);
    if (all.length < 2 || all.some((n) => !Number.isFinite(n))) throw new Error("Line needs two or more numbers.");
    const W = Math.round(Math.min(560, Math.max(200, stella.viewport.width || 280))), H = 104, hue = "#4878db";
    const low = Math.min(...all), high = Math.max(...all), last = all.length - 1;
    const x = (i) => 6 + i * (W - 12) / last, y = (n) => 82 - (high > low ? (n - low) / (high - low) : 0.5) * 56;
    const money = /[$€£¥]$/.test(prefix) && all.some((n) => Math.round(n * 100) % 100 !== 0);
    const shown = (n) => (n < 0 ? "−" : "") + prefix + (money ? Math.abs(n).toFixed(2) : String(Math.round(Math.abs(n) * 100) / 100)).replace(/\B(?=(\d{3})+(?!\d))(?<!\.\d*)/g, ",") + suffix;
    const run = all.map((n, i) => (i ? "L" : "M") + x(i).toFixed(1) + " " + y(n).toFixed(1)).join(" ");
    const dot = (i) => "M" + (x(i) - 3.5).toFixed(1) + " " + y(all[i]).toFixed(1) + " a3.5 3.5 0 1 0 7 0 a3.5 3.5 0 1 0 -7 0";
    const put = (i, said, top, more) => { const wide = said.length * 7.6 + 4; return text(said, { key: top + "-" + i, noWrap: true, tabular: true, pin: { left: Math.round(Math.min(W - wide, Math.max(0, x(i) - wide / 2))), top }, ...more }); };
    const marks = [last];
    for (const i of [all.indexOf(high), all.indexOf(low), 0]) if (marks.every((j) => Math.abs(x(i) - x(j)) > 56)) marks.push(i);
    const ticks = [0, last];
    const mid = Math.round(last / 2);
    if (last > 1 && [0, last].every((j) => Math.abs(x(mid) - x(j)) > 64)) ticks.push(mid);
    return box({ w: W, h: H + 16 }, [
      ui.vector({ w: W, h: H, paths: [{ d: run + " L" + x(last).toFixed(1) + " 98 L6 98 Z", fill: hue + "1f" }, { d: run, stroke: hue, strokeWidth: 2.5 }, ...marks.map((i) => ({ d: dot(i), fill: hue }))] }),
      ...marks.map((i) => put(i, shown(all[i]), Math.round(y(all[i])) - 24, { size: 13, weight: "medium" })),
      ...ticks.map((i) => put(i, names[i], H, { size: 12, color: "text-secondary" })),
    ]);
  }
  // What leads to what: across when the steps fit side by side, down when they don't. A step is its name, or [name, detail].
  function Flow({ steps }) {
    const all = steps.map((step) => { const [name, ...more] = (Array.isArray(step) ? step : [step]).filter((s) => s != null && s !== "").map(String); return [name || "", more.join(" · ")]; });
    if (all.length < 2) throw new Error("Flow needs two or more steps.");
    const room = (stella.viewport.width || 280) / all.length - 26;
    const words = (s) => Math.max(...s.split(/\s+/).map((word) => word.length));
    const across = all.length < 6 && all.every(([name, detail = ""]) => words(name) * 8 + 20 <= room && words(detail) * 7 + 20 <= room && name.length * 8 <= room * 2 && detail.length * 7 <= room * 4);
    const said = ([name, detail], size) => [text(name, { size, weight: "medium" }), ...(detail ? [text(detail, { size: 13, color: "text-secondary" })] : [])];
    if (across) return row({ w: "full", gap: 6, align: "stretch" }, all.flatMap((step, i) => [
      ...(i ? [col({ key: "to" + i, justify: "center" }, [icon({ name: "arrow-right", size: 14, color: "text-secondary" })])] : []),
      col({ key: "step" + i, grow: 1, w: 0, minW: 0, px: 10, py: 9, gap: 2, radius: 10, fill: surface() }, said(step, 14)),
    ]));
    return col({ w: "full" }, all.map((step, i) => row({ key: i, w: "full", gap: 12, align: "stretch" }, [
      col({ w: 10, align: "center" }, [
        box({ w: 2, h: 5, fill: i ? "control-off" : "#00000000" }),
        box({ w: 10, h: 10, radius: 5, fill: accent() }),
        ...(i < all.length - 1 ? [box({ w: 2, grow: 1, fill: "control-off" })] : []),
      ]),
      col({ grow: 1, w: 0, minW: 0, gap: 1, pb: i < all.length - 1 ? 12 : 0 }, said(step, 15)),
    ])));
  }  // A comparison that looks right with only rows: the first row is the header (or pass head), figures line up on the
  // right, long words wrap, and columns take the width their words need at any size down to a phone bubble.
  function Table({ head, rows, total }) {
    const body = head ? rows : rows.slice(1);
    const top = (head || rows[0] || []).map(cell);
    const lines = body.map((r) => r.map(cell));
    const n = Math.max(top.length, ...lines.map((r) => r.length));
    const number = (s) => FIGURE.test(s);
    const cols = [];
    for (let i = 0; i < n; i++) {
      const cells = lines.map((r) => r[i] || "");
      const all = [top[i] || "", ...cells];
      const wide = Math.max(...all.map((s) => s.length));
      const word = Math.max(...all.map((s) => Math.max(...s.split(/\s+/).map((part) => part.length))));
      const end = i > 0 && cells.some((s) => s && number(s)) && cells.every(number);
      // What must stay on one line: a word, or a whole figure ("97-99%", "~18 min").
      const whole = (s, px) => Math.max(0, ...(number(s) ? [s] : s.split(/\s+/)).map((part) => part.length * px));
      const keep = Math.min(130, Math.max(whole(top[i] || "", 7), ...cells.map((s) => whole(s, number(s) ? 8.4 : 7.8))));
      cols.push({ end, keep, need: Math.max(5, Math.min(26, wide), Math.min(18, word * (end ? 1.45 : 1.2))) });
    }
    const sum = cols.reduce((a, c) => a + c.need, 0);
    // On a phone a reply is about 280 wide; more columns than fit there share it out.
    const fit = Math.min(1, (276 - 14 * (n - 1)) / cols.reduce((a, c) => a + c.keep, 0));
    const line = (cells, key, head, last) => row({ key, w: "full", gap: 14, py: head ? 0 : 7, pb: 7, align: "start" }, cols.map((c, i) =>
      text(cells[i] || "", { key: i, w: 0, grow: c.need / sum, minW: Math.floor(c.keep * fit), noWrap: fit === 1 && !head && number(cells[i] || "") && (cells[i] || "").length * 8.4 <= c.keep, size: head ? 13 : fit === 1 ? 15 : 14, tabular: true,
        textAlign: c.end ? "end" : "start", weight: last ? "semibold" : head ? "regular" : i === 0 ? "medium" : "regular",
        color: head ? "text-secondary" : "text" })));
    const rule = (key) => box({ key, w: "full", h: 1, fill: "separator" });
    return col({ w: "full" }, [
      ...(top.some(Boolean) ? [line(top, "head", true, false)] : []),
      ...lines.flatMap((r, i) => [rule("rule" + i), line(r, "row" + i, false, Boolean(total) && i === lines.length - 1)]),
    ]);
  }
  // A figure on its own: $1.50, −$98 to −$102, 895–1,188 tok/s, 3h 10m, 12%, or a dash for none.
  const FIGURE = /^(|[-–—]|[−–\-+~≈<>]*\s?[$€£¥]?\d[\d.,:]*(\s?([-–−]|to)\s?[−\-]?[$€£¥]?\d[\d.,:]*)?\s?([%×x+]|[a-zA-Z/°]{1,5}(\/[a-z]{1,3})?)?(\s?\d+\s?[a-z]{1,3})?)$/;
  function cell(value) {
    return value == null ? "" : value === true ? "yes" : value === false ? "no" : String(value);
  }  return { value, Choices, Slider, Checklist, Bars, Pie, Line, Flow, Table };
}