import { Button, Canvas, Column, Icon, List, Pressable, Row, Scroll, Segmented, Select, Text, TextField, stella, useMemo, useState, useStorage, useViewport, type Graphics } from "@stella/view";

// Family Tree Chart: opens a GEDCOM file (from Ancestry, MyHeritage, FamilySearch, Gramps, RootsMagic…),
// draws the ancestors or descendants of a chosen person, and saves the chart as a PDF to print or an SVG.
// Everything happens in the App: nothing is uploaded and no account is needed.

type Person = { id: string; name: string; given: string; surname: string; sex: string; birth: string; death: string; famc: string[]; fams: string[] };
type Family = { id: string; husb?: string; wife?: string; chil: string[] };
type Tree = { people: Map<string, Person>; fams: Map<string, Family>; source: string };
type Box = { x: number; y: number; p: Person | null; spouse?: Person | null; gen: number };
type Link = [number, number, number, number];

const BOX_W = 190, BOX_H = 50, GAP_X = 36, GAP_Y = 14, MARGIN = 24;

// ───────── reading ─────────
function utf8(b: Uint8Array): string {
  let s = "", i = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
  if (b[0] === 0xff && b[1] === 0xfe) { for (i = 2; i + 1 < b.length; i += 2) s += String.fromCharCode(b[i]! | (b[i + 1]! << 8)); return s; }
  while (i < b.length) {
    const c = b[i]!;
    if (c < 0x80) { s += String.fromCharCode(c); i++; }
    else if (c >= 0xc0 && c < 0xe0 && (b[i + 1]! & 0xc0) === 0x80) { s += String.fromCharCode(((c & 31) << 6) | (b[i + 1]! & 63)); i += 2; }
    else if (c >= 0xe0 && c < 0xf0 && (b[i + 1]! & 0xc0) === 0x80) { s += String.fromCharCode(((c & 15) << 12) | ((b[i + 1]! & 63) << 6) | (b[i + 2]! & 63)); i += 3; }
    else if (c >= 0xf0 && (b[i + 1]! & 0xc0) === 0x80) { const cp = ((c & 7) << 18) | ((b[i + 1]! & 63) << 12) | ((b[i + 2]! & 63) << 6) | (b[i + 3]! & 63); s += String.fromCodePoint(cp); i += 4; }
    else { s += String.fromCharCode(c); i++; } // ANSI files: Latin-1 is the closest guess
  }
  return s;
}

function parse(text: string, source: string): Tree {
  const people = new Map<string, Person>();
  const fams = new Map<string, Family>();
  let cur: Person | Family | null = null;
  let kind = "";
  let event = "";
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const m = raw.match(/^\s*(\d+)\s+(@[^@]+@\s+)?(\S+)\s?(.*)$/);
    if (!m) continue;
    const level = Number(m[1]);
    const xref = m[2]?.trim();
    const tag = m[3]!.toUpperCase();
    const val = (m[4] ?? "").trim();
    if (level === 0) {
      event = "";
      if (tag === "INDI" && xref) { cur = { id: xref, name: "", given: "", surname: "", sex: "", birth: "", death: "", famc: [], fams: [] }; kind = "I"; people.set(xref, cur as Person); }
      else if (tag === "FAM" && xref) { cur = { id: xref, chil: [] }; kind = "F"; fams.set(xref, cur as Family); }
      else { cur = null; kind = ""; }
      continue;
    }
    if (!cur) continue;
    if (kind === "I") {
      const p = cur as Person;
      if (level === 1) event = tag;
      if (level === 1 && tag === "NAME" && !p.name) {
        const sur = val.match(/\/([^/]*)\//)?.[1]?.trim() ?? "";
        p.surname = sur;
        p.given = val.replace(/\/[^/]*\//, " ").replace(/\s+/g, " ").trim();
        p.name = [p.given, sur].filter(Boolean).join(" ") || "Unknown";
      } else if (level === 2 && event === "NAME" && tag === "GIVN" && !p.given) p.given = val;
      else if (level === 2 && event === "NAME" && tag === "SURN" && !p.surname) p.surname = val;
      else if (level === 1 && tag === "SEX") p.sex = val.toUpperCase();
      else if (level === 1 && tag === "FAMC") p.famc.push(val);
      else if (level === 1 && tag === "FAMS") p.fams.push(val);
      else if (level === 2 && tag === "DATE" && (event === "BIRT" || event === "CHR" || event === "BAPM") && !p.birth) p.birth = val;
      else if (level === 2 && tag === "DATE" && (event === "DEAT" || event === "BURI") && !p.death) p.death = val;
    } else if (kind === "F" && level === 1) {
      const f = cur as Family;
      if (tag === "HUSB") f.husb = val;
      else if (tag === "WIFE") f.wife = val;
      else if (tag === "CHIL") f.chil.push(val);
    }
  }
  // links written only on one side
  for (const f of fams.values()) {
    for (const id of [f.husb, f.wife]) { const p = id ? people.get(id) : null; if (p && !p.fams.includes(f.id)) p.fams.push(f.id); }
    for (const id of f.chil) { const p = people.get(id); if (p && !p.famc.includes(f.id)) p.famc.push(f.id); }
  }
  for (const p of people.values()) if (!p.name) p.name = [p.given, p.surname].filter(Boolean).join(" ") || "Unknown";
  return { people, fams, source };
}

const year = (d: string) => d.match(/\b(\d{3,4})\b(?!.*\b\d{3,4}\b)/)?.[1] ?? "";
const life = (p: Person) => (p.birth || p.death ? `${year(p.birth) || "?"}–${year(p.death) || (p.death ? "?" : "")}` : "");
const MONTHS: Record<string, string> = { JAN: "Jan", FEB: "Feb", MAR: "Mar", APR: "Apr", MAY: "May", JUN: "Jun", JUL: "Jul", AUG: "Aug", SEP: "Sep", OCT: "Oct", NOV: "Nov", DEC: "Dec" };
const QUALIFIERS: Record<string, string> = { ABT: "about", EST: "about", CAL: "about", BEF: "before", AFT: "after", FROM: "from", TO: "to", INT: "" };
// GEDCOM dates read as written ("12 DEC 1940", "ABT 1900", "BET 1900 AND 1910") become "12 Dec 1940", "about 1900", "1900–1910".
const niceDate = (d: string) => {
  const t = d.trim().replace(/\s+/g, " ");
  const bet = /^BET (.+) AND (.+)$/i.exec(t);
  if (bet) return `${niceDate(bet[1]!)}–${niceDate(bet[2]!)}`;
  return t.split(" ").map((w) => MONTHS[w.toUpperCase()] ?? (w.toUpperCase() in QUALIFIERS ? QUALIFIERS[w.toUpperCase()] : w)).filter(Boolean).join(" ");
};
const lifeLong = (p: Person) => [p.birth && `b. ${niceDate(p.birth)}`, p.death && `d. ${niceDate(p.death)}`].filter(Boolean).join("  ");
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

// ───────── laying out ─────────
function ancestors(t: Tree, root: Person, gens: number) {
  const boxes: Box[] = [];
  const links: Link[] = [];
  const rows = 2 ** (gens - 1);
  const height = rows * (BOX_H + GAP_Y) - GAP_Y;
  const place = (p: Person | null, gen: number, slot: number): number => {
    const span = 2 ** (gens - 1 - gen);
    const y = MARGIN + slot * span * (BOX_H + GAP_Y) + (span * (BOX_H + GAP_Y) - GAP_Y - BOX_H) / 2;
    const x = MARGIN + gen * (BOX_W + GAP_X);
    const i = boxes.push({ x, y, p, gen }) - 1;
    if (p && gen < gens - 1) {
      const fam = p.famc.map((id) => t.fams.get(id)).find(Boolean);
      const dad = fam?.husb ? t.people.get(fam.husb) ?? null : null;
      const mum = fam?.wife ? t.people.get(fam.wife) ?? null : null;
      if (dad || mum) {
        const a = place(dad, gen + 1, slot * 2);
        const b = place(mum, gen + 1, slot * 2 + 1);
        for (const j of [a, b]) if (boxes[j]!.p) links.push([x + BOX_W, y + BOX_H / 2, boxes[j]!.x, boxes[j]!.y + BOX_H / 2]);
      }
    }
    return i;
  };
  place(root, 0, 0);
  return { boxes: boxes.filter((b) => b.p), links, width: MARGIN * 2 + gens * BOX_W + (gens - 1) * GAP_X, height: height + MARGIN * 2 };
}

function descendants(t: Tree, root: Person, gens: number) {
  const boxes: Box[] = [];
  const links: Link[] = [];
  const W = BOX_W + 16, H = BOX_H + 44;
  const kids = (p: Person) => p.fams.flatMap((id) => t.fams.get(id)?.chil ?? []).map((id) => t.people.get(id)).filter((c): c is Person => !!c);
  const spouseOf = (p: Person) => {
    const f = p.fams.map((id) => t.fams.get(id)).find(Boolean);
    const id = f ? (f.husb === p.id ? f.wife : f.husb) : undefined;
    return id ? t.people.get(id) ?? null : null;
  };
  const seen = new Set<string>();
  const width = (p: Person, gen: number): number => (gen >= gens - 1 || seen.has(p.id) ? 1 : Math.max(1, kids(p).reduce((s, c) => s + width(c, gen + 1), 0)));
  const place = (p: Person, gen: number, left: number): number => {
    seen.add(p.id);
    const span = width(p, gen);
    const x = MARGIN + left * W + (span * W - 16 - BOX_W) / 2;
    const y = MARGIN + gen * H;
    const i = boxes.push({ x, y, p, spouse: spouseOf(p), gen }) - 1;
    if (gen < gens - 1) {
      let at = left;
      for (const c of kids(p)) {
        if (seen.has(c.id)) continue;
        const w = width(c, gen + 1);
        const j = place(c, gen + 1, at);
        links.push([x + BOX_W / 2, y + BOX_H, boxes[j]!.x + BOX_W / 2, boxes[j]!.y]);
        at += w;
      }
    }
    return i;
  };
  const total = width(root, 0);
  seen.clear();
  place(root, 0, 0);
  const depth = Math.max(...boxes.map((b) => b.gen)) + 1;
  return { boxes, links, width: MARGIN * 2 + total * W - 16, height: MARGIN * 2 + depth * H - 44 };
}

type Layout = ReturnType<typeof ancestors>;
const lineOf = (l: Link, down: boolean): string => {
  const [x1, y1, x2, y2] = l;
  if (down) { const my = (y1 + y2) / 2; return `M${x1} ${y1} L${x1} ${my} L${x2} ${my} L${x2} ${y2}`; }
  const mx = (x1 + x2) / 2;
  return `M${x1} ${y1} L${mx} ${y1} L${mx} ${y2} L${x2} ${y2}`;
};

// ───────── saving ─────────
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function toSvg(l: Layout, down: boolean, title: string): string {
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${l.width}" height="${l.height + 30}" viewBox="0 0 ${l.width} ${l.height + 30}" font-family="Helvetica, Arial, sans-serif">`, `<rect width="100%" height="100%" fill="#fff"/>`, `<text x="${MARGIN}" y="${l.height + 18}" font-size="10" fill="#666">${esc(title)}</text>`];
  for (const k of l.links) out.push(`<path d="${lineOf(k, down)}" fill="none" stroke="#9aa3b2" stroke-width="1"/>`);
  for (const b of l.boxes) {
    const p = b.p!;
    out.push(`<rect x="${b.x}" y="${b.y}" width="${BOX_W}" height="${BOX_H}" rx="6" fill="#fff" stroke="${p.sex === "F" ? "#be57a4" : p.sex === "M" ? "#4878db" : "#9aa3b2"}"/>`);
    out.push(`<text x="${b.x + 10}" y="${b.y + 20}" font-size="12" font-weight="bold" fill="#0f1728">${esc(clip(p.name, 28))}</text>`);
    out.push(`<text x="${b.x + 10}" y="${b.y + 37}" font-size="10" fill="#5d687a">${esc(clip([life(p), b.spouse ? `m. ${b.spouse.name}` : ""].filter(Boolean).join("  ·  "), 36))}</text>`);
  }
  out.push("</svg>");
  return out.join("\n");
}

/** A one-page vector PDF in the standard Helvetica fonts (Latin letters; others show as “?”). */
function toPdf(l: Layout, down: boolean, title: string): Uint8Array {
  const W = l.width, H = l.height + 30;
  const tx = (s: string) => {
    let o = "";
    for (const ch of s) {
      const c = ch.codePointAt(0)!;
      const code = c === 0x2013 ? 0x96 : c === 0x2026 ? 0x85 : c === 0xb7 ? 0xb7 : c < 256 ? c : 63;
      o += code === 40 || code === 41 || code === 92 ? "\\" + String.fromCharCode(code) : code < 32 || code > 126 ? "\\" + code.toString(8).padStart(3, "0") : String.fromCharCode(code);
    }
    return o;
  };
  const Y = (y: number) => (H - y).toFixed(1);
  const ops: string[] = ["0.604 0.639 0.698 RG 1 w"];
  for (const k of l.links) {
    const d = lineOf(k, down).match(/[ML][^ML]+/g)!;
    ops.push(d.map((seg) => { const [x, y] = seg.slice(1).trim().split(" ").map(Number); return `${x!.toFixed(1)} ${Y(y!)} ${seg[0] === "M" ? "m" : "l"}`; }).join(" ") + " S");
  }
  for (const b of l.boxes) {
    const p = b.p!;
    ops.push(p.sex === "F" ? "0.745 0.341 0.643 RG" : p.sex === "M" ? "0.282 0.471 0.859 RG" : "0.604 0.639 0.698 RG");
    ops.push(`${b.x} ${Y(b.y + BOX_H)} ${BOX_W} ${BOX_H} re S`);
    ops.push(`BT /F2 11 Tf 0.059 0.090 0.157 rg ${b.x + 10} ${Y(b.y + 20)} Td (${tx(clip(p.name, 28))}) Tj ET`);
    ops.push(`BT /F1 9 Tf 0.365 0.408 0.478 rg ${b.x + 10} ${Y(b.y + 37)} Td (${tx(clip([life(p), b.spouse ? `m. ${b.spouse.name}` : ""].filter(Boolean).join("  ·  "), 38))}) Tj ET`);
  }
  ops.push(`BT /F1 9 Tf 0.4 0.4 0.4 rg ${MARGIN} 12 Td (${tx(title)}) Tj ET`);
  const content = ops.join("\n");
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const bytes = new Uint8Array(pdf.length);
  for (let i = 0; i < pdf.length; i++) bytes[i] = pdf.charCodeAt(i) & 255;
  return bytes;
}

// ───────── the App ─────────
export default function FamilyTreeChart() {
  const vp = useViewport();
  const wide = vp.width >= 1000;
  const roomy = vp.width >= 760;
  const pad = roomy ? 24 : 16;
  const [tree, setTree] = useState<Tree | null>(null);
  const [rootId, setRootId] = useStorage<string>("root", "");
  const [mode, setMode] = useStorage<string>("mode", "ancestors");
  const [gens, setGens] = useStorage<string>("gens", "4");
  const [query, setQuery] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [zoom, setZoom] = useState(1);

  const open = async () => {
    setError("");
    setNote("");
    try {
      const f = await stella.pickFile({ accept: [".ged", ".gedcom", "text/plain"] });
      if (!f) return;
      setBusy("Reading the family file…");
      const text = f.text ?? utf8(await f.bytes());
      if (!/^\s*0\s+HEAD/m.test(text.slice(0, 2000))) throw new Error(`${f.name} isn’t a GEDCOM file. Export one from your family tree site or program (it ends in .ged).`);
      const t = parse(text, f.name);
      if (!t.people.size) throw new Error("This GEDCOM file has no people in it.");
      setTree(t);
      if (!t.people.has(rootId)) {
        // start from someone in the youngest generation who has parents recorded
        const withParents = [...t.people.values()].filter((p) => p.famc.length);
        const youngest = withParents.sort((a, b) => Number(year(b.birth) || 0) - Number(year(a.birth) || 0))[0] ?? [...t.people.values()][0]!;
        setRootId(youngest.id);
      }
    } catch (e) {
      setError((e as Error)?.message ?? String(e));
    }
    setBusy("");
  };

  const root = tree?.people.get(rootId) ?? null;
  const layout = useMemo(() => (tree && root ? (mode === "ancestors" ? ancestors(tree, root, Number(gens)) : descendants(tree, root, Number(gens))) : null), [tree, root, mode, gens]);
  const matches = useMemo(() => {
    if (!tree) return [] as Person[];
    const q = query.trim().toLowerCase();
    const all = [...tree.people.values()];
    return (q ? all.filter((p) => p.name.toLowerCase().includes(q)) : all).sort((a, b) => a.surname.localeCompare(b.surname) || a.given.localeCompare(b.given)).slice(0, 400);
  }, [tree, query]);

  const title = root ? `${mode === "ancestors" ? "Ancestors" : "Descendants"} of ${root.name}` : "";
  const save = async (kind: "pdf" | "svg") => {
    if (!layout || !root) return;
    try {
      const name = `${title.replace(/[\\/:*?"<>|]/g, "")}.${kind}`;
      const where = kind === "pdf" ? await stella.saveFile(name, toPdf(layout, mode !== "ancestors", title), { type: "application/pdf" }) : await stella.saveFile(name, toSvg(layout, mode !== "ancestors", title), { type: "image/svg+xml" });
      if (where) setNote(`Saved ${where}`);
    } catch (e) {
      setError((e as Error)?.message ?? String(e));
    }
  };

  if (!tree) {
    return (
      <Column height={vp.height} align="center" justify="center" padding={24}>
        <Column gap={20} maxWidth={520} width="full">
          <Column gap={8}>
            <Text variant="title">Draw your family tree</Text>
            <Text color="muted">Open a GEDCOM file and pick a person. You get a chart of their ancestors or descendants to print or share, as a PDF or SVG.</Text>
          </Column>
          <Row><Button variant="primary" size="large" icon="git-fork" onPress={open} disabled={!!busy}>{busy ? "Reading…" : "Open a GEDCOM file"}</Button></Row>
          {error ? <Text color="danger">{error}</Text> : null}
          <Column gap={10}>
            {[["git-fork", "Ancestry, MyHeritage, FamilySearch, Geni, Gramps and RootsMagic all export GEDCOM (.ged)"], ["shield-check", "Your family file stays on this computer"]].map(([icon, text]) => (
              <Row key={icon} gap={10} align="center"><Icon name={icon!} size={16} color="muted" /><Text color="muted">{text}</Text></Row>
            ))}
          </Column>
        </Column>
      </Column>
    );
  }

  const chooser = (
    <Column gap={8} width={wide ? 240 : "full"} height={wide ? "full" : undefined} grow={!wide}>
      <TextField value={query} onChange={setQuery} placeholder={`Search ${tree.people.size.toLocaleString()} people`} />
      <List
        grow
        items={matches}
        itemKey={(p) => p.id}
        estimatedItemHeight={44}
        renderItem={(p) => (
          <Pressable onPress={() => { setRootId(p.id); setChoosing(false); }} hoverBackground="subtle" radius="sm" padding={[6, 8]} background={p.id === rootId ? "subtle" : undefined} cursor="pointer">
            <Column gap={0}>
              <Text weight={p.id === rootId ? 600 : 500} lines={1}>{p.name}</Text>
              <Text color="muted" size="sm" lines={1}>{lifeLong(p) || " "}</Text>
            </Column>
          </Pressable>
        )}
      />
    </Column>
  );

  // Fit the chart to the space it has, but never so small the names can't be read (it scrolls instead).
  const fit = layout ? Math.min((vp.width - (wide ? 256 : 0) - pad * 2 - 20) / layout.width, (vp.height - 150) / layout.height) : 1;
  const k = layout ? zoom * Math.min(1.4, Math.max(0.8, fit)) : 1;
  const chart = layout ? (
    <Scroll grow horizontal={false}>
      <Scroll horizontal>
        <Canvas
          width={Math.max(1, Math.round(layout.width * k))}
          height={Math.max(1, Math.round((layout.height) * k))}
          draw={(g: Graphics) => {
            const s = (v: number) => v * k;
            for (const l of layout.links) g.path(lineOf(l.map(s) as Link, mode !== "ancestors"), { stroke: "border", width: 1.2 });
            for (const b of layout.boxes) {
              const p = b.p!;
              g.rect(s(b.x), s(b.y), s(BOX_W), s(BOX_H), { fill: "surface", stroke: p.sex === "F" ? "#be57a4" : p.sex === "M" ? "#4878db" : "border", width: 1.4, radius: s(7) });
              g.text(clip(p.name, 26), s(b.x + 10), s(b.y + 20), { color: "text", size: s(12), weight: 600 });
              g.text(clip([life(p), b.spouse ? `m. ${b.spouse.name}` : ""].filter(Boolean).join("  ·  "), 34), s(b.x + 10), s(b.y + 37), { color: "muted", size: s(10) });
            }
          }}
        />
      </Scroll>
    </Scroll>
  ) : null;

  return (
    <Column height={vp.height} padding={[pad - 6, pad, pad - 6, pad]} gap={12}>
      <Row gap={10} align="center" wrap>
        <Column grow gap={0}>
          <Text variant="heading" lines={1}>{title}</Text>
          <Text color="muted" size="sm" lines={1}>{`${tree.source} · ${tree.people.size.toLocaleString()} people · ${(layout?.boxes.length ?? 0) > 1 ? `${layout!.boxes.length.toLocaleString()} on the chart` : mode === "ancestors" ? "no parents in this file" : "no children in this file"}`}</Text>
        </Column>
        {!wide ? <Button size="small" icon="users" onPress={() => setChoosing(!choosing)}>{choosing ? "Show chart" : "Choose person"}</Button> : null}
        <Button size="small" variant="ghost" icon="folder-open" onPress={open}>Open another</Button>
      </Row>
      <Row gap={8} align="center" wrap>
        <Segmented value={mode} onChange={setMode} options={[{ value: "ancestors", label: "Ancestors" }, { value: "descendants", label: "Descendants" }]} />
        <Select value={gens} onChange={setGens} options={["2", "3", "4", "5", "6"].map((v) => ({ value: v, label: `${v} generations` }))} width={150} />
        <Button size="small" variant="ghost" icon="zoom-out" label="" tooltip="Smaller" onPress={() => setZoom((z) => Math.max(0.4, z / 1.25))} />
        <Button size="small" variant="ghost" icon="zoom-in" label="" tooltip="Bigger" onPress={() => setZoom((z) => Math.min(3, z * 1.25))} />
        <Row grow />
        <Button size="small" variant="primary" icon="save" onPress={() => save("pdf")}>Save PDF</Button>
        <Button size="small" onPress={() => save("svg")}>Save SVG</Button>
      </Row>
      {error ? <Text color="danger">{error}</Text> : null}
      {note ? <Text color="muted" size="sm">{note}</Text> : null}
      {wide ? (
        <Row grow gap={16} align="stretch">{chooser}<Column grow radius="md" border padding={8}>{chart}</Column></Row>
      ) : choosing ? chooser : <Column grow radius="md" border padding={6}>{chart}</Column>}
    </Column>
  );
}