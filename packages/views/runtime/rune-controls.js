// Optional @rune/ui functions, shared by the native and portable VMs. Not host
// widgets: each returns an ordinary Rune tree, with the same event and storage
// boundaries as handwritten boxes. No hidden send, effect, timers or network.
function runeControls(ui, stella) {
  const { col, row, box, text, icon } = ui;
  // How drawn answers look: the reply's own ink, a small grey label by a plain larger figure, names beside marks rather
  // than inside them, neutral cards one level deep, and one blue. Green, amber and red only ever say good, watch and bad,
  // on a mark or a figure, never behind words.
  const dark = () => stella.theme.dark;
  const accent = () => dark() ? "#7ba5f7" : "#3f70d6";
  const surface = () => dark() ? "#ffffff0f" : "#ffffffa6";
  const track = () => dark() ? "#ffffff1a" : "#1523481a";
  const wide = () => Math.max(200, stella.viewport.width || 280);
  const TONES = { good: ["#23824f", "#5fcb92"], warn: ["#a5650a", "#e8b25c"], bad: ["#cb3a3f", "#ff8078"] };
  const toned = (tone) => { const pair = Object.hasOwn(TONES, tone || "") ? TONES[tone] : null; return pair ? pair[dark() ? 1 : 0] : null; };
  const MARKS = { good: "#3aa374", warn: "#e2a43f", bad: "#e35d61" };
  // Shades of the one blue, strongest first, then grey: the order carries, not a palette.
  const shade = (i, n) => { const all = dark() ? ["#8db1fa", "#5f88dc", "#40619f", "#32466c"] : ["#2f5fc6", "#6c95e8", "#a3bdf0", "#c5d3f0"]; return n > 1 && i >= Math.min(n, 5) - 1 && n > 3 ? track() : all[Math.min(i, 3)]; };
  const small = (said, more) => text(said, { size: 13, color: "text-secondary", ...more });
  const longest = (said) => Math.max(0, ...String(said).split(/\s+/).map((word) => word.length));
  // 1234.5 as "1,234.5"; money keeps its cents when any figure beside it has some.
  const figures = (all, prefix, suffix) => {
    const sign = /^\s?[$€£¥]$/.test(suffix), before = sign ? suffix.trim() : prefix, after = sign ? "" : suffix;
    const cents = /[$€£¥]$/.test(before) && all.some((n) => Math.round(n * 100) % 100 !== 0);
    return (n) => (n < 0 ? "−" : "") + before + (cents ? Math.abs(n).toFixed(2) : String(Math.round(Math.abs(n) * 100) / 100)).replace(/\B(?=(\d{3})+(?!\d))(?<!\.\d*)/g, ",") + after;
  };
  // [name, value, note] or the same by name, with an icon and a tone.
  const entry = (raw) => { const it = Array.isArray(raw) ? { name: raw[0], value: raw[1], note: raw[2], tone: raw[3] } : raw && typeof raw === "object" ? raw : { name: raw }; return { ...it, name: cell(it.name), value: cell(it.value), note: cell(it.note) }; };  function value(id, initial) {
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
        text(name, { size: 14, weight: "medium", color: active ? (dark() ? "#101723" : "#ffffff") : "text" }),
      ]);
    }));
  }
  function Slider({ label, value, onChange, min = 0, max = 100, step = 1, prefix = "", suffix = "" }) {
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
        text(prefix + value + suffix, { weight: "semibold", size: 16, tabular: true }),
      ]),
      row({ w: "full", h: 34, align: "center", role: "slider", label: label + ": " + prefix + value + suffix,
        cursor: "ew-resize", onDrag: change }, [
        row({ h: 6, w: "full", radius: 3, fill: track(), align: "center" }, [
          box({ h: 6, radius: 3, w: pc + "%", fill: accent() }),
          box({ w: 22, h: 22, ml: -22 * pc / 100, radius: 11, fill: "#ffffff", shadow: "raised", borderWidth: 1, border: "#1523481f" }),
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
          yes ? [icon({ name: "check", size: 14, color: dark() ? "#101723" : "#ffffff" })] : []),
        text(name, { size: 15, grow: 1, minW: 0, color: yes ? "text-secondary" : "text" }),
      ]);
    }));
  }
  // A few things side by side: each its name, one figure or word that stands out, and a note. Too narrow, they stack.
  function Cards({ items }) {
    const all = items.map(entry), n = all.length;
    const fits = (cols, size) => { const room = (wide() - 8 * (cols - 1)) / cols - 28; return all.every((it) => longest(it.name) * 7.2 + (it.icon ? 20 : 0) <= room && longest(it.note) * 7.2 <= room && (size > 17 ? it.value.length : longest(it.value)) * size * 0.6 <= room); };
    const cols = [n, ...(n === 4 ? [2] : [])].find((c) => c <= 4 && fits(c, 17));
    if (!cols) return List({ items });
    const size = fits(cols, 24) && all.every((it) => it.value.length <= 12) ? 24 : fits(cols, 20) && all.every((it) => it.value.length <= 14) ? 20 : all.every((it) => it.value.length <= 18) ? 17 : 15;
    const card = (it, i) => col({ key: i, grow: 1, w: 0, minW: 0, px: 14, py: 12, gap: 3, radius: 14, fill: surface(), borderWidth: 1, border: "separator" }, [
      row({ gap: 6, align: "center" }, [...(it.icon ? [icon({ name: it.icon, size: 14, color: toned(it.tone) || "text-secondary" })] : []), small(it.name, { grow: 1, w: 0, minW: 0 })]),
      ...(it.value ? [text(it.value, { size, weight: "semibold", tabular: true, color: toned(it.tone) || "text" })] : []),
      ...(it.note ? [small(it.note)] : []),
    ]);
    const lines = [];
    for (let i = 0; i < n; i += cols) lines.push(row({ key: "line" + i, w: "full", gap: 8, align: "stretch" }, all.slice(i, i + cols).map((it, j) => card(it, i + j))));
    return col({ w: "full", gap: 8 }, lines);
  }
  // Things down the page: a name with its note under it, and what to know about each at the right edge.
  function List({ items }) {
    return col({ w: "full" }, items.map(entry).flatMap((it, i) => {
      const aside = it.value && it.value.length * 8 <= wide() * 0.42;
      const said = (more) => text(it.value, { size: 14, weight: "medium", tabular: true, color: toned(it.tone) || "text", ...more });
      return [
        ...(i ? [box({ key: "rule" + i, w: "full", h: 1, fill: "separator" })] : []),
        row({ key: i, w: "full", gap: 12, pt: i ? 9 : 2, pb: i < items.length - 1 ? 9 : 2, align: "center" }, [
          ...(it.icon ? [icon({ name: it.icon, size: 18, color: toned(it.tone) || "text-secondary" })] : []),
          col({ grow: 1, w: 0, minW: 0, gap: 1 }, [text(it.name, { size: 15, weight: "medium" }), ...(it.value && !aside ? [said()] : []), ...(it.note ? [small(it.note)] : [])]),
          ...(aside ? [said({ noWrap: true, textAlign: "end" })] : []),
        ]),
      ];
    }));
  }
  // One whole and its parts: a single bar to scale, and under it each part's name, figure and share.
  function Split({ data, prefix = "", suffix = "", tones = {} }) {
    const names = Object.keys(data), all = names.map((name) => data[name]), total = all.reduce((sum, n) => sum + n, 0), n = names.length;
    if (!(total > 0) || all.some((part) => !(part >= 0))) throw new Error("Split needs non-negative numbers that add up to more than 0.");
    const some = names.some((name) => toned(tones[name]));
    const hue = (i) => some ? (Object.hasOwn(MARKS, tones[names[i]] || "") ? MARKS[tones[names[i]]] : dark() ? "#ffffff40" : "#15234840") : shade(i, n);
    const shown = figures(all, prefix, suffix), own = suffix.trim() === "%" || (!prefix && !suffix && Math.abs(total - 100) < 1);
    const share = (part) => { const pc = part / total * 100; return pc > 0 && pc < 1 ? "<1%" : Math.round(pc) + "%"; };
    const room = (wide() - 12 * (n - 1)) / n;
    const across = n <= 4 && names.every((name, i) => name.length * 7.2 + 14 <= room && shown(all[i]).length * 12 + (own ? 0 : 36) <= room);
    const swatch = (i, more) => box({ w: 8, h: 8, radius: 2, fill: hue(i), ...more });
    return col({ w: "full", gap: across ? 10 : 6 }, [
      row({ w: "full", h: 12, gap: 2 }, names.flatMap((name, i) => all[i] > 0 ? [box({ key: name, grow: all[i] / total, w: 0, minW: 3, h: 12, radius: 3, fill: hue(i) })] : [])),
      across ? row({ w: "full", gap: 12 }, names.map((name, i) => col({ key: name, grow: 1, w: 0, minW: 0 }, [
        row({ gap: 6, align: "center" }, [swatch(i), small(name, { noWrap: true })]),
        row({ gap: 6, align: "end" }, [text(shown(all[i]), { size: 20, weight: "semibold", tabular: true, noWrap: true }), ...(own ? [] : [small(share(all[i]), { noWrap: true, tabular: true, pb: 2 })])]),
      ]))) : col({ w: "full" }, names.map((name, i) => row({ key: name, w: "full", gap: 9, py: 4, align: "start" }, [
        swatch(i, { mt: 7 }), text(name, { size: 15, grow: 1, w: 0, minW: 0 }),
        text(shown(all[i]), { size: 15, weight: "medium", noWrap: true, tabular: true }),
        ...(own ? [] : [small(share(all[i]), { noWrap: true, tabular: true, minW: 34, textAlign: "end", mt: 2 })]),
      ]))),
    ]);
  }
  // Amounts to compare. Short names sit beside their bars and the figure at the bar's end; long ones go above. A
  // percentage fills its share of 100. `mark` keeps one bar blue and the rest grey.
  function Bars({ data, prefix = "", suffix = "", color, mark }) {
    const names = Object.keys(data), all = names.map((name) => data[name]);
    if (all.some((n) => !(typeof n === "number" && n >= 0 && Number.isFinite(n)))) throw new Error("Bars needs non-negative numbers.");
    const shown = figures(all, prefix, suffix), share = /^\s?%/.test(suffix) && all.every((n) => n <= 100);
    const top = share ? 100 : Math.max(0, ...all), of = (n) => top ? n / top : 0;
    const label = Math.max(0, ...names.map((name) => name.length)) * 7.6 + 2;
    const hue = (name) => mark != null && mark !== name ? (dark() ? "#ffffff38" : "#15234838") : color || accent();
    const bar = (name, h) => box({ grow: of(data[name]), w: 0, minW: data[name] > 0 ? 3 : 0, h, radius: 3, fill: hue(name) });
    const said = Math.ceil(Math.max(0, ...all.map((n) => shown(n).length)) * 8);
    const figure = (name, more) => text(shown(data[name]), { ...more, size: 14, weight: mark === name || mark == null ? "medium" : "regular", noWrap: true, tabular: true });
    if (label <= Math.min(132, wide() * 0.34)) return col({ w: "full", gap: 10 }, names.map((name) => row({ key: name, w: "full", gap: 10, align: "center" }, [
      text(name, { w: Math.ceil(label), size: 14, noWrap: true }),
      ...(share ? [row({ grow: 1, w: 0, h: 10, radius: 3, clip: true, fill: track() }, [bar(name, 10), box({ grow: 1 - of(data[name]), w: 0 })]), figure(name, { minW: said, textAlign: "end" })]
        : [row({ grow: 1, w: 0, gap: 8, align: "center" }, [bar(name, 12), figure(name), box({ grow: 1 - of(data[name]), w: 0 })])]),
    ])));
    return col({ w: "full", gap: 13 }, names.map((name) => col({ key: name, w: "full", gap: 6 }, [
      row({ w: "full", gap: 12, align: "end" }, [text(name, { size: 14, grow: 1, w: 0, minW: 0 }), figure(name)]),
      row({ w: "full", h: 8, radius: 3, clip: true, fill: track() }, [bar(name, 8), box({ grow: 1 - of(data[name]), w: 0 })]),
    ])));
  }
  // What each part is of the whole, as a ring.
  function Pie({ data, prefix = "", suffix = "" }) {
    const names = Object.keys(data), all = names.map((name) => data[name]), total = all.reduce((sum, n) => sum + n, 0);
    if (!(total > 0) || all.some((n) => !(n >= 0))) throw new Error("Pie needs non-negative numbers that add up to more than 0.");
    const shown = figures(all, prefix, suffix), hue = (i) => shade(i, names.length);
    const share = (n) => { const pc = n / total * 100; return pc > 0 && pc < 1 ? "<1%" : Math.round(pc) + "%"; };
    const own = suffix.trim() === "%" || (!prefix && !suffix && Math.abs(total - 100) < 1);
    const spot = (turn, r) => (50 + r * Math.sin(turn * 2 * Math.PI)).toFixed(2) + " " + (50 - r * Math.cos(turn * 2 * Math.PI)).toFixed(2);
    let at = 0;
    const paths = names.flatMap((name, i) => {
      const from = at, part = data[name] / total;
      at += part;
      const cut = Math.min(0.004, part / 4), a = part > 0.995 ? 0 : from + cut, b = part > 0.995 ? 0.9999 : from + part - cut, big = b - a > 0.5 ? 1 : 0;
      return part > 0 ? [{ d: "M" + spot(a, 50) + " A50 50 0 " + big + " 1 " + spot(b, 50) + " L" + spot(b, 36) + " A36 36 0 " + big + " 0 " + spot(a, 36) + " Z", fill: hue(i) }] : [];
    });
    return row({ w: "full", gap: 20, align: "center" }, [
      box({ w: 100, h: 100 }, [ui.vector({ w: 100, h: 100, paths })]),
      col({ grow: 1, w: 0, maxW: 320, gap: 6 }, names.map((name, i) => row({ key: name, w: "full", gap: 9, align: "start" }, [
        box({ w: 8, h: 8, mt: 6, radius: 2, fill: hue(i) }),
        text(name, { size: 14, grow: 1, w: 0, minW: 0 }),
        text(own ? share(data[name]) : shown(data[name]), { size: 14, noWrap: true, tabular: true, weight: "medium" }),
        ...(own ? [] : [small(share(data[name]), { noWrap: true, tabular: true, minW: 34, textAlign: "end" })]),
      ]))),
    ]);
  }
  // A change over time: one line, the latest figure large at its end, the start and the extremes quieter.
  function Line({ data, prefix = "", suffix = "" }) {
    const names = Object.keys(data), all = names.map((name) => data[name]);
    if (all.length < 2 || all.some((n) => !Number.isFinite(n))) throw new Error("Line needs two or more numbers.");
    const W = Math.round(Math.min(560, wide())), H = 124, hue = accent(), last = all.length - 1;
    const low = Math.min(...all), high = Math.max(...all);
    const x = (i) => 5 + i * (W - 12) / last, y = (n) => 104 - (high > low ? (n - low) / (high - low) : 0.5) * 72;
    const shown = figures(all, prefix, suffix);
    const run = all.map((n, i) => (i ? "L" : "M") + x(i).toFixed(1) + " " + y(n).toFixed(1)).join(" ");
    const dot = (i, r) => "M" + (x(i) - r).toFixed(1) + " " + y(all[i]).toFixed(1) + " a" + r + " " + r + " 0 1 0 " + 2 * r + " 0 a" + r + " " + r + " 0 1 0 " + -2 * r + " 0";
    const put = (i, said, top, size, more) => { const w = said.length * size * 0.6 + 4; return text(said, { key: top + "-" + i, size, noWrap: true, tabular: true, pin: { left: Math.round(Math.min(W - w, Math.max(0, x(i) - w / 2))), top }, ...more }); };
    const marks = [last];
    for (const i of [0, all.indexOf(high), all.indexOf(low)]) if (marks.every((j) => Math.abs(x(i) - x(j)) > 64)) marks.push(i);
    const ticks = [0, last], mid = Math.round(last / 2);
    if (last > 1 && [0, last].every((j) => Math.abs(x(mid) - x(j)) > 72)) ticks.push(mid);
    return box({ w: W, h: H + 18 }, [
      ui.vector({ w: W, h: H, paths: [{ d: run + " L" + x(last).toFixed(1) + " 118 L5 118 Z", fill: hue + "10" }, { d: "M0 118.5 H" + W, stroke: dark() ? "#ffffff1f" : "#1523481f", strokeWidth: 1 }, { d: run, stroke: hue, strokeWidth: 2 }, { d: dot(last, 7), fill: hue + "33" }, ...marks.map((i) => ({ d: dot(i, i === last ? 4 : 3), fill: hue }))] }),
      ...marks.map((i) => i === last ? put(i, shown(all[i]), Math.round(y(all[i])) - 30, 16, { weight: "semibold" }) : put(i, shown(all[i]), Math.round(y(all[i])) - 23, 13, { color: "text-secondary" })),
      ...ticks.map((i) => put(i, names[i], H, 12, { color: "text-secondary" })),
    ]);
  }
  // What leads to what, or happens when: across when the steps fit side by side, else down. A step is its name, or
  // [name, detail]; times as names stand in their own column. `at` is the step things have got to.
  function Flow({ steps, at }) {
    const all = steps.map((step) => { const [name, ...more] = (Array.isArray(step) ? step : [step]).filter((s) => s != null && s !== "").map(String); return [name || "", more.join(" · ")]; }), last = all.length - 1;
    if (last < 1) throw new Error("Flow needs two or more steps.");
    const now = typeof at === "string" ? all.findIndex(([name]) => name === at) : typeof at === "number" ? at : -1;
    const timed = all.every(([name, detail]) => detail && name.length <= 9 && /\d/.test(name));
    const ink = dark() ? "#101723" : "#ffffff";
    const node = (i) => timed
      ? box({ w: 9, h: 9, m: 0, mt: 6, radius: 5, fill: i === now || now < 0 ? accent() : track() })
      : box({ w: 22, h: 22, radius: 11, center: true, fill: i === now ? accent() : i < now ? track() : surface(), borderWidth: 1, border: i === now ? accent() : "separator" }, [
        i < now ? icon({ name: "check", size: 13, color: "text-secondary" }) : text(i + 1, { size: 12, weight: "semibold", tabular: true, color: i === now ? ink : "text-secondary" })]);
    const room = (wide() - 10 * last) / all.length;
    const across = !timed && all.length < 5 && all.every(([name, detail]) => longest(name) * 8 <= room && longest(detail) * 7.2 <= room && name.length * 8 <= room * 2 && detail.length * 7 <= room * 2);
    if (across) return row({ w: "full", gap: 10, align: "start" }, all.map(([name, detail], i) => col({ key: i, grow: 1, w: 0, minW: 0, gap: 7 }, [
      row({ w: "full", gap: 10, align: "center" }, [node(i), box({ grow: 1, w: 0, h: 1, fill: i < last ? "control-off" : "#00000000" })]),
      col({ w: "full", gap: 1 }, [text(name, { size: 14, weight: "medium" }), ...(detail ? [small(detail)] : [])]),
    ])));
    const times = timed ? Math.max(...all.map(([name]) => name.length)) * 8.4 + 2 : 0;
    return col({ w: "full" }, all.map(([name, detail], i) => row({ key: i, w: "full", gap: 12, align: "stretch" }, [
      ...(timed ? [text(name, { w: Math.ceil(times), size: 14, noWrap: true, tabular: true, textAlign: "end", color: "text-secondary" })] : []),
      col({ w: timed ? 9 : 22, align: "center", gap: timed ? 3 : 4 }, [node(i), ...(i < last ? [box({ w: 1, grow: 1, minH: 6, fill: "control-off", mb: timed ? -3 : 4 })] : [])]),
      col({ grow: 1, w: 0, minW: 0, gap: 1, pb: i < last ? 14 : 0 }, timed ? [text(detail, { size: 15, weight: i === now ? "semibold" : "regular" })] : [text(name, { size: 15, weight: "medium" }), ...(detail ? [small(detail)] : [])]),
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
  }  return { value, Choices, Slider, Checklist, Cards, List, Split, Bars, Pie, Line, Flow, Table };
}