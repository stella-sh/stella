// Optional @rune/ui functions, shared by the native and portable VMs. Not host
// widgets: each returns an ordinary Rune tree, with the same event and storage
// boundaries as handwritten boxes. No hidden send, effect or network; only Play runs a timer, from its button.
function runeControls(ui, stella) {
  const { col, row, box, text, icon } = ui;
  // How drawn answers look: the reply's own ink, a small grey label by a plain larger figure, names beside marks rather
  // than inside them, neutral cards one level deep, and one blue. Green, amber and red only ever say good, watch and bad,
  // on a mark or a figure, never behind words.
  const dark = () => stella.theme.dark;
  const accent = () => dark() ? "#7ba5f7" : "#3f70d6";
  const surface = () => dark() ? "#ffffff0f" : "#ffffffa6";
  // A button's own ground, a step above a card's.
  const raised = () => dark() ? "#ffffff21" : "#ffffff";
  const track = () => dark() ? "#ffffff1a" : "#1523481a";
  // What is drawn runs as wide as the text around it, so both share their edges.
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
  // Answers to tap, or, with `selected`, a switch between states. Remembers an answer itself (per message for a reply
  // block, synced to the person's other devices), so it stays marked; pressing another moves it and calls onPick again.
  // In a reply they take the whole width: a few short ones as equal parts of a row, more or longer ones as a list.
  function Choices({ id, options, onPick, selected }) {
    let hash = 5381;
    const all = options.join("\n");
    for (let i = 0; i < all.length; i++) hash = (hash * 33 + all.charCodeAt(i)) >>> 0;
    const [picked, setPicked] = value("ui.choice." + (id != null ? String(id) : hash.toString(36)), null);
    const own = selected === undefined;
    const current = own ? picked : selected;
    const night = dark(), on = night ? "#101723" : "#ffffff", n = options.length, answered = own && options.includes(picked);
    const press = (name) => ({ key: name, label: name, role: "button", selected: current === name, onPress: () => {
      if (own && picked !== name) setPicked(name);
      onPick(name);
    } });
    if (!ui.picture) return row({ w: "full", gap: 8, wrap: true }, options.map((name) => {
      const active = current === name;
      return row({ ...press(name), center: true, radius: 18, px: 16, minH: 36, py: 7, fill: active ? accent() : surface(), borderWidth: 1, border: active ? accent() : "separator", pressScale: 0.97 }, [
        text(name, { size: 14, weight: "medium", color: active ? on : "text" }),
      ]);
    }));
    const longest = Math.max(...options.map((name) => String(name).length)), gap = own ? 8 : 2;
    // A label's room, with a check beside it once it is the answer; `tight` is without one, where the color alone says it.
    const least = Math.ceil(longest * 8.1) + (own ? 48 : 24), tight = least - (own ? 24 : 12);
    const fits = (cols, each) => each * cols + gap * (cols - 1) + (own ? 0 : 6) <= wide() + 1;
    const cols = [n, n / 2, n / 3].find((c) => (c === n || (own && c > 1 && c % 1 === 0 && longest < 16)) && fits(c, tight));
    if (cols) {
      const roomy = fits(cols, least), size = roomy ? { grow: 1, minW: least } : { grow: 1, w: 0 };
      const parts = options.map((name) => {
        const active = current === name;
        return own
          ? row({ ...press(name), ...size, minH: 44, px: roomy ? 10 : 4, gap: 6, center: true, radius: 12, pressScale: 0.98, fill: active ? accent() : raised(), hover: active ? accent() : night ? "#ffffff30" : "#f4f6fa", press: active ? accent() : night ? "#ffffff17" : "#e8ecf3", borderWidth: 1, border: active ? accent() : night ? "#ffffff14" : "#1523481f", ...(answered && !active ? { opacity: 0.5 } : {}) }, [
            ...(active && roomy ? [icon({ name: "check", size: 15, color: on })] : []), text(name, { size: 15, weight: "medium", noWrap: true, color: active ? on : "text" })])
          : row({ ...press(name), ...size, minH: 34, px: roomy ? 8 : 3, center: true, radius: 9, ...(active ? { fill: night ? "#ffffff33" : "#ffffff", shadow: "sm" } : { hover: night ? "#ffffff12" : "#ffffff80" }) }, [
            text(name, { size: 14, weight: active ? "semibold" : "medium", noWrap: true, color: active ? "text" : "text-secondary" })]);
      });
      const line = (from) => row({ key: "line" + from, w: "full", gap, ...(own ? {} : { pad: 3, radius: 12, fill: track() }) }, parts.slice(from, from + cols));
      return cols === n ? line(0) : col({ w: "full", gap }, Array.from({ length: n / cols }, (_, i) => line(i * cols)));
    }
    return col({ w: "full", radius: 14, clip: true, fill: raised(), borderWidth: 1, border: night ? "#ffffff14" : "#1523481f" }, options.flatMap((name, i) => {
      const active = current === name;
      return [...(i ? [box({ key: "rule" + i, w: "full", h: 1, fill: "separator" })] : []),
        row({ ...press(name), w: "full", minH: 46, px: 14, py: 10, gap: 12, align: "center", hover: night ? "#ffffff14" : "#1523480a", press: night ? "#ffffff0a" : "#15234814" }, [
          text(name, { size: 15, weight: active ? "semibold" : "medium", grow: 1, w: 0, minW: 0, color: active ? accent() : answered ? "text-secondary" : "text" }),
          box({ w: 18, h: 18, center: true }, active ? [icon({ name: "check", size: 17, color: accent() })] : own && !answered ? [icon({ name: "chevron-right", size: 16, color: "text-secondary" })] : []),
        ])];
    }));
  }

  function Slider({ label, value, onChange, min = 0, max = 100, step = 1, prefix = "", suffix = "", show, ticks }) {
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
        text(show ?? prefix + value + suffix, { weight: "semibold", size: 16, tabular: true }),
      ]),
      row({ w: "full", h: 34, align: "center", role: "slider", label: label + ": " + (show ?? prefix + value + suffix),
        cursor: "ew-resize", onDrag: change }, [
        row({ h: 6, w: "full", radius: 3, fill: track(), align: "center" }, [
          box({ h: 6, radius: 3, w: pc + "%", fill: accent() }),
          box({ w: 22, h: 22, ml: -22 * pc / 100, radius: 11, fill: "#ffffff", shadow: "raised", borderWidth: 1, border: "#1523481f" }),
        ]),
      ]),
      ...(ticks && ticks.length > 1 ? [row({ w: "full", justify: "between", mt: -4 }, ticks.map((said, i) => small(String(said), { key: i })))] : []),
    ]);
  }
  function Checklist({ id, items }) {
    const [saved, set] = value(id, []);
    const done = Array.isArray(saved) ? saved : [];
    return col({ w: "full" }, items.flatMap((name, i) => {
      const yes = done.indexOf(name) !== -1;
      return [...(i ? [box({ key: "rule" + i, w: "full", h: 1, fill: "separator" })] : []), row({ key: name, w: "full", minH: 42, py: 6, gap: 11, align: "center",
        label: name, selected: yes, role: "checkbox",
        onPress: () => set(yes ? done.filter((item) => item !== name) : done.concat([name])) }, [
        box({ w: 20, h: 20, radius: 6, center: true, borderWidth: 1,
          border: yes ? accent() : "control-off", fill: yes ? accent() : surface() },
          yes ? [icon({ name: "check", size: 14, color: dark() ? "#101723" : "#ffffff" })] : []),
        text(name, { size: 15, grow: 1, w: 0, minW: 0, color: yes ? "text-secondary" : "text" }),
      ])];
    }));
  }  // A few things side by side: each its name, one figure or word that stands out, and a note. Too narrow, they stack.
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
      col({ grow: 1, w: 0 }, names.flatMap((name, i) => [...(i ? [box({ key: "rule" + i, w: "full", h: 1, fill: "separator" })] : []), row({ key: name, w: "full", gap: 9, py: 5, align: "start" }, [
        box({ w: 8, h: 8, mt: 6, radius: 2, fill: hue(i) }),
        text(name, { size: 14, grow: 1, w: 0, minW: 0 }),
        text(own ? share(data[name]) : shown(data[name]), { size: 14, noWrap: true, tabular: true, weight: "medium" }),
        ...(own ? [] : [small(share(data[name]), { noWrap: true, tabular: true, minW: 34, textAlign: "end" })]),
      ])])),
    ]);
  }
  // A change over time: one line, the latest figure large at its end, the start and the extremes quieter.
  function Line({ data, prefix = "", suffix = "" }) {
    const names = Object.keys(data), all = names.map((name) => data[name]);
    if (all.length < 2 || all.some((n) => !Number.isFinite(n))) throw new Error("Line needs two or more numbers.");
    const W = Math.round(Math.min(ui.picture ? Infinity : 560, wide())), H = Math.round(Math.min(172, Math.max(124, W * 0.23))), hue = accent(), last = all.length - 1;
    const low = Math.min(...all), high = Math.max(...all);
    const x = (i) => 5 + i * (W - 12) / last, y = (n) => H - 20 - (high > low ? (n - low) / (high - low) : 0.5) * (H - 52);
    const shown = figures(all, prefix, suffix);
    const run = all.map((n, i) => (i ? "L" : "M") + x(i).toFixed(1) + " " + y(n).toFixed(1)).join(" ");
    const dot = (i, r) => "M" + (x(i) - r).toFixed(1) + " " + y(all[i]).toFixed(1) + " a" + r + " " + r + " 0 1 0 " + 2 * r + " 0 a" + r + " " + r + " 0 1 0 " + -2 * r + " 0";
    const put = (i, said, top, size, more) => { const w = said.length * size * 0.6 + 4; return text(said, { key: top + "-" + i, size, noWrap: true, tabular: true, pin: { left: Math.round(Math.min(W - w, Math.max(0, x(i) - w / 2))), top }, ...more }); };
    const marks = [last];
    for (const i of [0, all.indexOf(high), all.indexOf(low)]) if (marks.every((j) => Math.abs(x(i) - x(j)) > 64)) marks.push(i);
    const ticks = [0, last], mid = Math.round(last / 2);
    if (last > 1 && [0, last].every((j) => Math.abs(x(mid) - x(j)) > 72)) ticks.push(mid);
    return box({ w: W, h: H + 18 }, [
      ui.vector({ w: W, h: H, paths: [{ d: run + " L" + x(last).toFixed(1) + " " + (H - 6) + " L5 " + (H - 6) + " Z", fill: hue + "10" }, { d: "M0 " + (H - 5.5) + " H" + W, stroke: dark() ? "#ffffff1f" : "#1523481f", strokeWidth: 1 }, { d: run, stroke: hue, strokeWidth: 2 }, { d: dot(last, 7), fill: hue + "33" }, ...marks.map((i) => ({ d: dot(i, i === last ? 4 : 3), fill: hue }))] }),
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
  // A picture. She writes ordinary SVG; drawn-parts.ts turns its tags into ui.Svg and ui.Svg.g so any app can run them.
  // Here: how big it is, where it can be pressed or dragged, and, where the app can't paint SVG, the shapes in kidsOf colour.
  const num = (v, or = 0) => { const n = parseFloat(v); return n === n ? n : or; };
  const kidsOf = (c, out = []) => { if (Array.isArray(c)) c.forEach((k) => kidsOf(k, out)); else if (c != null && typeof c !== "boolean") out.push(c); return out; };
  // [a, b, c, d, e, f], as in SVG's matrix().
  const matrix = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
  const on = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  function moved(m, said) {
    for (const [, name, args] of String(said || "").matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
      const [a = 0, b, c = 0, d, e, f] = (args.match(/-?[\d.]+(?:e-?\d+)?/g) || []).map(Number), r = a * Math.PI / 180;
      if (name === "translate") m = matrix(m, [1, 0, 0, 1, a, b || 0]);
      else if (name === "scale") m = matrix(m, [a, 0, 0, b ?? a, 0, 0]);
      else if (name === "rotate") m = matrix(matrix(matrix(m, [1, 0, 0, 1, b || 0, c]), [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0]), [1, 0, 0, 1, -(b || 0), -c]);
      else if (name === "matrix") m = matrix(m, [a, b, c, d, e, f]);
      else if (name === "skewX") m = matrix(m, [1, 0, Math.tan(r), 1, 0, 0]);
      else if (name === "skewY") m = matrix(m, [1, Math.tan(r), 0, 1, 0, 0]);
    }
    return m;
  }
  // Path data as absolute commands of points, moved by m: [["M", x, y], ["C", x1, y1, x2, y2, x, y], …].
  const TAKES = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };
  function points(d, m) {
    const out = [], size = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1, turn = Math.atan2(m[1], m[0]) * 180 / Math.PI;
    let x = 0, y = 0, sx = 0, sy = 0;
    for (const [, letter, rest] of String(d || "").matchAll(/([a-zA-Z])([^a-zA-Z]*(?:e-?\d+[^a-zA-Z]*)*)/g)) {
      const up = letter.toUpperCase(), n = TAKES[up], rel = letter !== up;
      if (n === undefined) continue;
      // An arc's two flags may run into the number after them.
      const v = (up === "A" ? rest.replace(/^|\s+|,/g, " ").replace(/((?:\s*-?[\d.]+){3})\s*([01])\s*([01])\s*(-?[\d.]+)\s*(-?[\d.]+)/g, "$1 $2 $3 $4 $5 ") : rest).match(/-?(?:\d*\.\d+|\d+)(?:e-?\d+)?/g)?.map(Number) || [];
      if (up === "Z") { out.push(["Z"]); x = sx; y = sy; continue; }
      for (let i = 0; i + n <= v.length; i += n) {
        const a = v.slice(i, i + n), px = rel ? x : 0, py = rel ? y : 0;
        if (up === "H" || up === "V") { if (up === "H") x = a[0] + px; else y = a[0] + py; out.push(["L", ...on(m, x, y)]); continue; }
        if (up === "A") { x = a[5] + px; y = a[6] + py; out.push(["A", a[0] * size, a[1] * size, a[2] + turn, a[3], m[0] * m[3] < m[1] * m[2] ? 1 - a[4] : a[4], ...on(m, x, y)]); continue; }
        const to = [];
        for (let k = 0; k < n; k += 2) to.push(...on(m, a[k] + px, a[k + 1] + py));
        x = a[n - 2] + px; y = a[n - 1] + py;
        if (up === "M" && !i) { sx = x; sy = y; }
        out.push([up === "M" && i ? "L" : up, ...to]);
      }
    }
    return out;
  }
  const ROUND = 0.5523;
  function outline(name, a) {
    const x = num(a.x), y = num(a.y), w = num(a.width), h = num(a.height), cx = num(a.cx), cy = num(a.cy);
    if (name === "path") return a.d;
    if (name === "line") return "M" + num(a.x1) + " " + num(a.y1) + "L" + num(a.x2) + " " + num(a.y2);
    if (name === "polyline" || name === "polygon") return "M" + String(a.points || "").trim() + (name === "polygon" ? "Z" : "");
    if (name === "rect") {
      const r = Math.min(num(a.rx ?? a.ry), w / 2, h / 2);
      return r > 0 ? "M" + (x + r) + " " + y + "h" + (w - 2 * r) + "a" + [r, r, 0, 0, 1, r, r] + "v" + (h - 2 * r) + "a" + [r, r, 0, 0, 1, -r, r] + "h" + (2 * r - w) + "a" + [r, r, 0, 0, 1, -r, -r] + "v" + (2 * r - h) + "a" + [r, r, 0, 0, 1, r, -r] + "Z"
        : "M" + x + " " + y + "h" + w + "v" + h + "h" + -w + "Z";
    }
    if (name === "circle" || name === "ellipse") {
      const rx = num(a.r ?? a.rx), ry = num(a.r ?? a.ry), kx = rx * ROUND, ky = ry * ROUND;
      return rx > 0 && ry > 0 ? "M" + (cx - rx) + " " + cy + "C" + [cx - rx, cy - ky, cx - kx, cy - ry, cx, cy - ry, cx + kx, cy - ry, cx + rx, cy - ky, cx + rx, cy, cx + rx, cy + ky, cx + kx, cy + ry, cx, cy + ry, cx - kx, cy + ry, cx - rx, cy + ky, cx - rx, cy] + "Z" : "";
    }
    return "";
  }
  const ASIDE = /^(defs|clipPath|mask|filter|pattern|symbol|marker|title|desc|style|.*Gradient)$/;
  const PASSED = ["fill", "stroke", "strokeWidth", "fontSize", "fontWeight", "textAnchor", "fillOpacity", "strokeOpacity"];
  const attr = (a, name) => a[name] ?? a[name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())];
  const saidIn = (node) => node.c.map((k) => typeof k === "object" ? saidIn(k) : k).join("");
  // Every shape and line of words with where it stands: see(node, matrix, the paint it inherits, its box).
  function visit(node, m, given, see) {
    if (!node || typeof node !== "object" || !node.svg || ASIDE.test(node.svg)) return null;
    const a = node.a, has = { ...given, opacity: (given.opacity ?? 1) * num(attr(a, "opacity"), 1) };
    for (const k of PASSED) if (attr(a, k) != null) has[k] = attr(a, k);
    const at = moved(m, a.transform);
    let b = null;
    const grow = (x, y, p = 0) => { b = b ? [Math.min(b[0], x - p), Math.min(b[1], y - p), Math.max(b[2], x + p), Math.max(b[3], y + p)] : [x - p, y - p, x + p, y + p]; };
    if (node.svg === "text") {
      const size = num(has.fontSize, 13), long = saidIn(node).length * size * 0.54, x = num(a.x ?? node.c[0]?.a?.x) + num(a.dx), y = num(a.y ?? node.c[0]?.a?.y) + num(a.dy);
      const from = has.textAnchor === "middle" ? x - long / 2 : has.textAnchor === "end" ? x - long : x;
      for (const [px, py] of [[from, y - size * 0.8], [from + long, y - size * 0.8], [from, y + size * 0.25], [from + long, y + size * 0.25]]) grow(...on(at, px, py));
    } else for (const [name, ...v] of points(outline(node.svg, a), at)) {
      if (name === "A") grow(v[5], v[6]);
      else for (let i = 0; i < v.length; i += 2) grow(v[i], v[i + 1]);
    }
    if (b) see(node, at, has, b);
    else for (const k of node.c) { const inner = visit(k, at, has, see); if (inner) { grow(inner[0], inner[1]); grow(inner[2], inner[3]); } }
    return b;
  }
  const svgPart = (name) => ({ children, style, ...a } = {}) => ({ svg: name, a: { ...a, ...style }, c: kidsOf(children) });
  const UNIT = [1, 0, 0, 1, 0, 0];
  function Svg(p) {
    const { children, viewBox, onDrag, onPress, onClick, style, label, ...rest } = p;
    const given = typeof viewBox === "string" ? viewBox.trim().split(/[\s,]+/).map(Number) : viewBox || [0, 0, num(rest.width, 320), num(rest.height, 200)];
    let [x0, y0, w, h] = given;
    if (!(w > 0 && h > 0)) throw new Error('svg needs a viewBox, like "0 0 340 220"');
    const root = { svg: "g", a: { ...rest, x: undefined, y: undefined, ...style }, c: kidsOf(children) }, drags = [], presses = [];
    // Shares of the picture ("100%") as plain figures.
    (function whole(node) {
      if (!node || !node.a || /^(filter|mask|pattern|.*Gradient)$/.test(node.svg)) return;
      for (const [names, size] of [[["x", "width", "cx", "x1", "x2", "rx"], w], [["y", "height", "cy", "y1", "y2", "ry"], h], [["r"], Math.min(w, h)]])
        for (const name of names) if (/^-?[\d.]+%$/.test(node.a[name])) node.a[name] = num(node.a[name]) / 100 * size;
      node.c.forEach(whole);
    })(root);
    // Words that run a little past the edge get the room rather than a cut.
    let [l, t, r, b] = [x0, y0, x0 + w, y0 + h];
    // Colours that cover the whole picture make it a scene, which gets the corners of a card and keeps its edges.
    const corners = [[l, t], [r, t], [l, b], [r, b]].map((at) => [at, false]);
    visit(root, UNIT, {}, (node, m, has, at) => {
      if (/^(text|line|polyline)$/.test(node.svg) || has.fill === "none" || has.opacity * num(has.fillOpacity, 1) < 0.6) return;
      for (const c of corners) if (at[0] <= c[0][0] + 1 && at[2] >= c[0][0] - 1 && at[1] <= c[0][1] + 1 && at[3] >= c[0][1] - 1) c[1] = true;
    });
    const scene = corners.every((c) => c[1]);
    if (!scene) visit(root, UNIT, {}, (node, m, has, at) => { if (node.svg === "text" || (has.opacity > 0.1 && at[2] - at[0] < w && at[3] - at[1] < h)) { l = Math.min(l, at[0] - 2); t = Math.min(t, at[1] - 1); r = Math.max(r, at[2] + 2); b = Math.max(b, at[3] + 2); } });
    l = Math.max(l, x0 - w * 0.4); t = Math.max(t, y0 - h * 0.4); r = Math.min(r, x0 + w * 1.4); b = Math.min(b, y0 + h * 1.4);
    const asked = typeof rest.width === "number" || /^\d+(px)?$/.test(rest.width || "") ? num(rest.width) : 0, room = wide(), grown = (r - l) / w, w0 = w, h0 = h;
    [x0, y0, w, h] = [l, t, r - l, b - t];
    // In a reply a picture is as wide as the text around it. One too tall for that stands in the middle, on a backdrop
    // that still reaches both edges when it has one.
    let k;
    if (!ui.picture) k = Math.min(room, Math.max(24, (asked && asked !== w0 ? asked : w0 < 200 ? 280 : Math.max(w0 * 1.2, Math.min(w0 * 1.65, 460 * w0 / h0))) * grown)) / w;
    else if (asked && asked !== w0 && asked * grown < room * 0.88) k = Math.max(24, asked * grown) / w;
    else {
      k = Math.min(room / w, 520 / h, w0 < 200 ? 280 / w0 : 2.2);
      if (k * w >= room * 0.88) k = room / w;
      else if (scene) {
        const backs = [], full = room / k, from = x0 - (full - w) / 2;
        let reach = true;
        visit(root, UNIT, {}, (node, m, has, at) => {
          if (node.svg === "text" || (at[0] > x0 + 1 && at[2] < x0 + w - 1)) return;
          if ((node.svg === "rect" || (node.svg === "line" && at[1] === at[3])) && at[0] <= x0 + 1 && at[2] >= x0 + w - 1 && !m[1] && !m[2]) backs.push([node, m]);
          else reach = false;
        });
        if (reach) {
          for (const [node, m] of backs) {
            const start = (from - m[4]) / m[0], end = (from + full - m[4]) / m[0];
            Object.assign(node.a, node.svg === "rect" ? { x: start, width: end - start } : { x1: start, x2: end });
          }
          x0 = from; w = full;
        }
      }
    }
    const W = Math.round(k * w), H = Math.round(h * k);
    // Presses and drags anywhere in the picture, as boxes over it.
    const reach = (node, m) => {
      if (!node || typeof node !== "object" || !node.svg) return;
      const { a } = node, press = a.onPress || a.onClick;
      if (a.onDrag) drags.push(a.onDrag);
      if (press) { const at = visit(node, m, {}, () => {}); if (at) presses.push([press, at, String(a.label ?? a["aria-label"] ?? "")]); }
      const inner = moved(m, a.transform);
      for (const kid of node.c) reach(kid, inner);
    };
    reach(root, UNIT);
    const drag = onDrag || drags[0], press = onPress || onClick;
    const inside = (v, from, size) => Math.min(from + size, Math.max(from, v));
    const least = 12 / k;
    return box({ w: W, h: H, ...(scene ? { radius: 14, clip: true } : {}), ...(label ? { label } : {}), ...(press ? { onPress: press } : {}),
      ...(drag ? { cursor: "grab", onDrag: (e) => drag({ ...e, x: inside(x0 + e.fx * w, x0, w), y: inside(y0 + e.fy * h, y0, h) }) } : {}) }, [
      ...(ui.picture ? [ui.picture({ w: W, h: H, viewBox: [x0, y0, w, h], least, accent: accent(), art: bare(root) })] : flatPicture(root, [x0, y0, w, h], W, H, k, least)),
      ...presses.map(([fn, at, said], i) => {
        const pw = Math.max(36, (at[2] - at[0]) * k), ph = Math.max(36, (at[3] - at[1]) * k);
        return box({ key: "press" + i, w: pw, h: ph, radius: 10, role: "button", label: said || "Option " + (i + 1), onPress: fn, pin: { left: ((at[0] + at[2]) / 2 - x0) * k - pw / 2, top: ((at[1] + at[3]) / 2 - y0) * k - ph / 2 } });
      }),
    ]);
  }
  for (const name of ["g", "path", "circle", "ellipse", "line", "rect", "polygon", "polyline", "text", "tspan", "textPath", "defs", "linearGradient", "radialGradient", "stop", "clipPath", "mask", "use", "symbol", "pattern", "marker", "title", "desc", "filter", "feGaussianBlur", "feOffset", "feBlend", "feFlood", "feComposite", "feMerge", "feMergeNode", "feColorMatrix", "feDropShadow", "feTurbulence", "feDisplacementMap"]) Svg[name] = svgPart(name);
  // Plain data for the app: no functions, no nested Rune.
  const bare = (node) => typeof node !== "object" ? String(node) : { svg: node.svg, a: Object.fromEntries(Object.entries(node.a).filter(([, v]) => typeof v === "string" || typeof v === "number")), c: node.c.filter((k) => typeof k !== "object" || k.svg).map(bare) };
  const HUES = { white: "#ffffff", black: "#111111", red: "#e35d61", orange: "#e2a43f", yellow: "#f2c94c", gold: "#e0b040", green: "#3aa374", blue: "#4878db", navy: "#1f3a6e", purple: "#8d6bd6", pink: "#e58fb5", brown: "#8a5a3c", silver: "#c4c8d0" };
  function flatPicture(root, [x0, y0], W, H, k, least) {
    const byId = {}, paths = [], words = [];
    (function find(node) { if (node && node.a) { if (node.a.id) byId[node.a.id] = node; node.c.forEach(find); } })(root);
    const two = (n) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, "0");
    const paint = (said, share, words) => {
      let v = String(said ?? (words ? "currentColor" : "#808080")).trim();
      const from = /^url\([\x22\x27]?#([^\x22\x27)]+)/.exec(v);
      if (from) { const stops = byId[from[1]]?.c.filter((s) => s.svg === "stop") || []; const mid = stops[Math.floor(stops.length / 2)]; v = String(mid ? attr(mid.a, "stopColor") : "#9aa3b2"); share *= num(mid && attr(mid.a, "stopOpacity"), 1); }
      if (v === "none" || v === "transparent" || share < 0.02) return null;
      if (v === "currentColor" || v === "text") v = dark() ? "#f1f1f4" : "#1c1d22";
      const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+))?/.exec(v);
      if (rgb) { v = "#" + two(+rgb[1]) + two(+rgb[2]) + two(+rgb[3]); share *= rgb[4] ? +rgb[4] : 1; }
      v = HUES[v] || v;
      if (/^#[\da-f]{3}$/i.test(v)) v = "#" + v.slice(1).replace(/./g, "$&$&");
      if (/^#[\da-f]{8}$/i.test(v)) { share *= parseInt(v.slice(7), 16) / 255; v = v.slice(0, 7); }
      return (/^#[\da-f]{6}$/i.test(v) ? v : "#8d93a1") + (share < 0.995 ? two(share * 255) : "");
    };
    visit(root, [k, 0, 0, k, -x0 * k, -y0 * k], {}, (node, m, has, at) => {
      if (node.svg === "text") {
        const size = Math.max(12, num(has.fontSize, 13) * k), mid = has.textAnchor === "middle", end = has.textAnchor === "end";
        words.push(text(saidIn(node), { key: "said" + words.length, size, lineHeight: Math.round(size * 1.25), color: paint(has.fill, 1, true) || "text", weight: num(has.fontWeight, has.fontWeight === "bold" ? 700 : 400) >= 600 ? "semibold" : "regular", noWrap: true,
          pin: { left: mid ? (at[0] + at[2]) / 2 - 150 : end ? at[2] - 300 : at[0], top: at[1] - size * 0.1 }, ...(mid || end ? { w: 300, textAlign: mid ? "center" : "end" } : {}) }));
        return;
      }
      const d = points(outline(node.svg, node.a), m).map(([name, ...v]) => name + v.map((n) => Math.round(n * 100) / 100).join(" ")).join("");
      const fill = /^(line|polyline)$/.test(node.svg) && has.fill == null ? null : paint(has.fill, has.opacity * num(has.fillOpacity, 1)), stroke = has.stroke ? paint(has.stroke, has.opacity * num(has.strokeOpacity, 1)) : null;
      if (d && (fill || stroke) && paths.length < 128) paths.push({ d, ...(fill ? { fill } : {}), ...(stroke ? { stroke, strokeWidth: Math.max(0.5, num(has.strokeWidth, 1) * Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]))) } : {}) });
    });
    return [...(paths.length ? [ui.vector({ w: W, h: H, paths })] : []), ...words];
  }
  function Stepper({ label, value, onChange, min = 0, max = 999, step = 1, prefix = "", suffix = "" }) {
    const go = (by) => () => onChange(Math.min(max, Math.max(min, Number((value + by).toFixed(8)))));
    const end = (name, by, off) => box({ w: 36, h: 36, radius: 18, center: true, fill: surface(), borderWidth: 1, border: "separator", role: "button", label: (by > 0 ? "More " : "Fewer ") + (label || ""), pressScale: 0.94, ...(off ? { opacity: 0.4 } : { onPress: go(by) }) }, [icon({ name, size: 16 })]);
    const shown = text(prefix + value + suffix, { minW: 34, textAlign: "center", weight: "semibold", size: 18, tabular: true });
    if (!label) return row({ w: "full", align: "center", justify: "between", pad: 4, radius: 22, fill: track() }, [end("minus", -step, value <= min), shown, end("plus", step, value >= max)]);
    return row({ w: "full", align: "center", gap: 10 }, [
      text(label, { grow: 1, minW: 0, w: 0, weight: "medium" }),
      end("minus", -step, value <= min), shown, end("plus", step, value >= max),
    ]);
  }  // Moves what it holds: children is a function of how far round it is, 0 to 1. Runs only once pressed, a minute at most.
  const plays = {};
  function Play({ id, seconds = 3, loop = true, label = "Play", children }) {
    const it = plays[id || label] ??= { at: 0, timer: 0 }, draw = kidsOf(children).find((c) => typeof c === "function");
    const stop = () => { stella.clearInterval(it.timer); it.timer = 0; };
    const start = () => {
      const from = Date.now() - (it.at >= 1 ? 0 : it.at) * seconds * 1000, until = Date.now() + 60000;
      it.timer = stella.setInterval(() => {
        const gone = (Date.now() - from) / (seconds * 1000);
        it.at = loop ? gone % 1 : Math.min(1, gone);
        if ((!loop && gone >= 1) || Date.now() > until) stop();
      }, 40);
    };
    const move = ({ fx }) => { const going = it.timer; if (going) stop(); it.at = Math.min(1, Math.max(0, fx)); if (going) start(); };
    const pc = 100 * it.at, on = dark() ? "#101723" : "#ffffff";
    // The button, and beside it how far round it is, which can be dragged.
    return col({ w: "full", gap: 12 }, [
      draw(it.at),
      row({ w: "full", gap: 14, align: "center" }, [
        row({ w: 42, h: 42, center: true, radius: 21, fill: accent(), role: "button", label: it.timer ? "Pause" : label, pressScale: 0.94, onPress: () => it.timer ? stop() : start() }, [icon({ name: it.timer ? "pause" : "play", size: 18, color: on })]),
        ...(label !== "Play" && label.length < 25 ? [text(label, { size: 14, weight: "medium", noWrap: true })] : []),
        row({ grow: 1, w: 0, h: 42, align: "center", role: "slider", label: "Position", cursor: "ew-resize", onDrag: move }, [
          row({ h: 6, w: "full", radius: 3, fill: track(), align: "center" }, [
            box({ h: 6, radius: 3, w: pc + "%", fill: accent() }),
            box({ w: 16, h: 16, ml: -16 * it.at, radius: 8, fill: "#ffffff", shadow: "raised", borderWidth: 1, border: "#1523481f" }),
          ]),
        ]),
      ]),
    ]);
  }  function Table({ head, rows, total, turned }) {
    // A first row of amounts ("bread flour", "525 g") is already the first of the things, not a heading.
    const started = !head && rows[0] && rows[0].length > 1 && rows[0].every((c, i) => i ? FIGURE.test(cell(c)) && /\d/.test(cell(c)) && /[^\d\s]/.test(cell(c)) : cell(c));
    const body = head || started ? rows : rows.slice(1);
    const top = (head || (started ? [] : rows[0]) || []).map(cell);
    const lines = body.map((r) => r.map(cell));
    const n = Math.max(top.length, ...lines.map((r) => r.length));
    const number = (s) => FIGURE.test(s);
    const cols = [];
    for (let i = 0; i < n; i++) {
      const cells = lines.map((r) => r[i] || "");
      const all = [top[i] || "", ...cells];
      const wide = Math.max(...all.map((s) => s.length));
      const word = Math.max(...all.map((s) => Math.max(...s.split(/\s+/).map((part) => part.length))));
      // Figures line up on the right; so does a last column of short words, which would leave the edge ragged.
      const end = i > 0 && ((cells.some((s) => s && number(s)) && cells.every(number)) || turned || (i === n - 1 && cells.every((s) => s.length <= 10)));
      // What must stay on one line: a word, or a whole figure ("97-99%", "~18 min").
      const whole = (s, px) => Math.max(0, ...(number(s) ? [s] : s.split(/\s+/)).map((part) => part.length * px));
      const keep = Math.min(130, Math.max(whole(top[i] || "", 7), ...cells.map((s) => whole(s, number(s) ? 8.4 : 7.8))));
      cols.push({ end, keep, need: Math.max(5, Math.min(26, wide), Math.min(18, word * (end ? 1.45 : 1.2))) });
    }
    // More columns than fit without breaking words: turned on its side when that is narrower, else a line per thing.
    if (n > 2 && cols.reduce((a, c) => a + c.keep, 14 * (n - 1)) > wide()) {
      if (!turned && top.some(Boolean) && lines.length < n - 1 && lines.length < 4) return Table({ rows: Array.from({ length: n }, (_, i) => [i ? top[i] || "" : "", ...lines.map((r) => r[i] || "")]), turned: true });
      return List({ items: lines.map((r) => ({ name: r[0], note: r.slice(1).map((said, i) => [top[i + 1], said].filter(Boolean).join(" ")).filter(Boolean).join(" · ") })) });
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
      ...lines.flatMap((r, i) => [...(i || !started ? [rule("rule" + i)] : []), line(r, "row" + i, false, Boolean(total) && i === lines.length - 1)]),
    ]);
  }
  // A figure on its own: $1.50, −$98 to −$102, 895–1,188 tok/s, 3h 10m, 12%, or a dash for none.
  const FIGURE = /^(|[-–—]|[−–\-+~≈<>]*\s?[$€£¥]?\d[\d.,:]*(\s?([-–−]|to)\s?[−\-]?[$€£¥]?\d[\d.,:]*)?\s?([%×x+]|[a-zA-Z/°]{1,5}(\/[a-z]{1,3})?)?(\s?\d+\s?[a-z]{1,3})?)$/;
  function cell(value) {
    return value == null ? "" : value === true ? "yes" : value === false ? "no" : String(value);
  }
  return { value, Choices, Slider, Stepper, Play, Svg, Checklist, Cards, List, Split, Bars, Pie, Line, Flow, Table };
}