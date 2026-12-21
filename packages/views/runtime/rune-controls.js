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
  // A comparison that looks right with only rows: the first row is the header (or pass head), figures line up on the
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
      const keep = Math.min(130, Math.max(whole(top[i] || "", 7), ...cells.map((s) => whole(s, 8.4))));
      cols.push({ end, keep, need: Math.max(5, Math.min(26, wide), Math.min(18, word * (end ? 1.45 : 1.2))) });
    }
    const sum = cols.reduce((a, c) => a + c.need, 0);
    // On a phone a reply is about 280 wide; more columns than fit there share it out.
    const fit = Math.min(1, (276 - 14 * (n - 1)) / cols.reduce((a, c) => a + c.keep, 0));
    const line = (cells, key, head, last) => row({ key, w: "full", gap: 14, py: head ? 0 : 7, pb: 7, align: "start" }, cols.map((c, i) =>
      text(cells[i] || "", { key: i, w: 0, grow: c.need / sum, minW: Math.floor(c.keep * fit), noWrap: fit === 1 && !head && number(cells[i] || "") && (cells[i] || "").length * 8.4 <= c.keep, size: head ? 13 : 15, tabular: true,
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
  }  return { value, Choices, Slider, Checklist, Bars, Table };
}