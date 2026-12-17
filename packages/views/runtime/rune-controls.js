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
  function Bars({ data, suffix = "", color }) {
    const names = Object.keys(data);
    const top = names.reduce((n, name) => Math.max(n, data[name]), 0);
    return col({ w: "full", gap: 12 }, names.map((name) => {
      const n = data[name];
      if (!(typeof n === "number" && n >= 0 && Number.isFinite(n))) throw new Error("Bars needs non-negative numbers.");
      return row({ key: name, w: "full", gap: 10, minH: 20, align: "center" }, [
        text(name, { w: "22%", size: 14 }),
        row({ grow: 1, w: 0, h: 9, radius: 5, fill: surface() }, [
          box({ w: (top ? n / top * 100 : 0) + "%", h: 9, radius: 5, fill: color || accent() }),
        ]),
        text(n + suffix, { w: "22%", textAlign: "end", weight: "medium", tabular: true, size: 14 }),
      ]);
    }));
  }
  return { value, Choices, Slider, Checklist, Bars };
}