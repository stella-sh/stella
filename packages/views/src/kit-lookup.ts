// What a reply's ```view block can use, for Stella to look up on demand instead of carrying the docs in her prompt:
// one component's props (from the kit's own type file) with a small example, and a check of a block before it is sent.
import { inlineHtmlViewProblems, isHtmlViewSource } from "./html-view";
import { compileView, lintView } from "./compile";
import { iconProblems } from "./icons";
import { KIT_TYPES } from "./kit-texts.js";
import { VIEW_MODULE_EXPORTS, VIEW_REACT_EXTRAS } from "./protocol";
import { inlineViewModule } from "./shorthand";

export const VIEW_KIT_GROUPS: ReadonlyArray<readonly [group: string, names: readonly string[]]> = [
  ["Layout", ["Column", "Row", "Grid", "Stack", "Scroll", "Pressable", "Spacer", "Divider"]],
  ["Content", ["Text", "Markdown", "Icon", "Image", "Code", "Progress"]],
  ["Inputs", ["Button", "TextField", "Checkbox", "Switch", "Slider", "Select", "Segmented", "Tabs", "DatePicker", "Disclosure", "Modal"]],
  ["Data", ["Table", "List", "Chart", "Sparkline", "Map", "Canvas"]],
  ["Hooks", ["useState", "useStorage", "useMemo", "useFrame", "useInterval"]],
  ["Actions", ["stella"]],
];

/** What a ```view block in a reply can't do that a saved view can. */
export const INLINE_VIEW_LIMITS =
  "In a reply, a block can't fetch or ask the model, and Image, Video, Audio and Canvas images show only data: URIs; stella.send, sound, haptic and openUrl work from a press, and useStorage keeps values with that message.";

// Examples are written as a reply's block: bare JSX, consts and hooks first, then the markup.
const EXAMPLES: Record<string, string> = {
  Column: `<Column gap={4}>\n  <Text variant="heading">Tonight</Text>\n  <Text color="muted">Pasta at 8, then the late film.</Text>\n</Column>`,
  Row: `<Row gap={8} align="center">\n  <Icon name="sun" color="warning" />\n  <Text>18° and clear</Text>\n  <Spacer />\n  <Text color="muted">Lisbon</Text>\n</Row>`,
  Grid: `<Grid columns={3} gap={12}>\n  {[["Steps", "8,214"], ["Sleep", "7h 10m"], ["Water", "6 of 8"]].map(([label, value]) => (\n    <Column key={label} gap={2}>\n      <Text variant="caption" color="muted">{label}</Text>\n      <Text variant="title">{value}</Text>\n    </Column>\n  ))}\n</Grid>`,
  Stack: `<Stack height={64}>\n  <Column height="full" background="subtle" radius="md" />\n  <Column height="full" padding={12} justify="center">\n    <Text weight="semibold">Layers: the first child is at the back</Text>\n  </Column>\n</Stack>`,
  Scroll: `<Scroll horizontal>\n  <Row gap={8}>\n    {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => <Button key={d} variant="secondary">{d}</Button>)}\n  </Row>\n</Scroll>`,
  Pressable: `const [shown, setShown] = useState(false);\n<Pressable onPress={() => setShown(!shown)} padding={10} radius="md" hoverBackground="subtle">\n  <Text weight="medium">{shown ? "Paris: the capital since 987" : "Tap for the answer"}</Text>\n</Pressable>`,
  Spacer: `<Row>\n  <Text>Subtotal</Text>\n  <Spacer />\n  <Text weight="semibold">$42.10</Text>\n</Row>`,
  Divider: `<Column gap={8}>\n  <Text>Flights booked</Text>\n  <Divider />\n  <Text color="muted">Hotel still open</Text>\n</Column>`,
  Text: `<Text>\n  Your total is <Text weight="bold">$42.10</Text>, due <Text color="danger">Friday</Text>. <Text href="https://example.com/bill">See the bill</Text>\n</Text>`,
  Markdown: `<Markdown>{"**1.** Preheat the oven to 200 °C.\\n\\n**2.** Roast the squash for 25 minutes.\\n\\n**3.** Blend with the stock."}</Markdown>`,
  Icon: `<Row gap={6} align="center">\n  <Icon name="circle-check" color="success" />\n  <Text>Booked for Saturday</Text>\n</Row>`,
  Image: `// In a reply only a data: URI shows; a saved view can show https images too.\n<Image src="data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 4 3'><rect width='4' height='3' fill='%233493d9'/></svg>" aspect={4 / 3} radius="md" width={160} />`,
  Code: `<Code language="bash">{"git rebase -i HEAD~3"}</Code>`,
  Progress: `<Column gap={4}>\n  <Text variant="caption" color="muted">Budget used: 72%</Text>\n  <Progress value={0.72} />\n</Column>`,
  Button: `const [pick, setPick] = useStorage("pick", "");\n<Row gap={8} wrap>\n  {["Train", "Car"].map((o) => (\n    <Button key={o} variant={pick === o ? "primary" : "secondary"} onPress={() => { setPick(o); stella.send(o); }}>{o}</Button>\n  ))}\n</Row>`,
  TextField: `const [name, setName] = useState("");\n<Row gap={8} align="end">\n  <TextField label="Name for the trip" value={name} onChange={setName} onSubmit={() => stella.send(name)} />\n  <Button variant="primary" onPress={() => stella.send(name)}>Use it</Button>\n</Row>`,
  Checkbox: `const [done, setDone] = useStorage("done", {} as Record<string, boolean>);\n<Column gap={6}>\n  {["Passport", "Charger", "Adapter"].map((item) => (\n    <Checkbox key={item} label={item} checked={!!done[item]} onChange={(on) => setDone({ ...done, [item]: on })} />\n  ))}\n</Column>`,
  Switch: `const [metric, setMetric] = useState(true);\n<Column gap={6}>\n  <Switch label="Metric" checked={metric} onChange={setMetric} />\n  <Text variant="title">{metric ? "5 km" : "3.1 mi"}</Text>\n</Column>`,
  Slider: "const [tip, setTip] = useState(18);\nconst bill = 86;\n<Column gap={6}>\n  <Slider label={`Tip ${tip}%`} value={tip} onChange={setTip} min={0} max={30} step={1} />\n  <Text variant=\"title\">${(bill * (1 + tip / 100)).toFixed(2)}</Text>\n</Column>",
  Select: `const [city, setCity] = useState("Porto");\n<Select label="Leaving from" value={city} onChange={setCity} options={["Lisbon", "Porto", "Faro"]} />`,
  Segmented: `const [unit, setUnit] = useState("°C");\n<Column gap={6}>\n  <Segmented value={unit} onChange={setUnit} options={["°C", "°F"]} />\n  <Text variant="title">{unit === "°C" ? "21°" : "70°"}</Text>\n</Column>`,
  Tabs: `const days = { "Day 1": "Alfama, Time Out Market, sunset at Graça", "Day 2": "Sintra by train, back for dinner" };\nconst [tab, setTab] = useState("Day 1");\n<Column gap={8}>\n  <Tabs value={tab} onChange={setTab} tabs={Object.keys(days)} />\n  <Text>{days[tab as keyof typeof days]}</Text>\n</Column>`,
  DatePicker: `const [day, setDay] = useState("2026-12-12");\n<Column gap={8}>\n  <DatePicker value={day} onChange={setDay} min="2026-12-09" inline />\n  <Button variant="primary" onPress={() => stella.send("Book it for " + day)}>Pick this day</Button>\n</Column>`,
  Disclosure: `<Disclosure title="Why the second option is cheaper">\n  <Text>It skips the airport transfer and the bag fee.</Text>\n</Disclosure>`,
  Modal: `const [open, setOpen] = useState(false);\n<Column>\n  <Button onPress={() => setOpen(true)}>Full recipe</Button>\n  <Modal open={open} onClose={() => setOpen(false)} title="Squash soup">\n    <Markdown>{"Roast, blend, season. Serves 4."}</Markdown>\n  </Modal>\n</Column>`,
  Table: `<Table\n  columns={[\n    { key: "plan", title: "Plan" },\n    { key: "price", title: "Per month", format: "currency", align: "right" },\n    { key: "seats", title: "Seats", align: "right" },\n  ]}\n  rows={[\n    { plan: "Starter", price: 12, seats: 1 },\n    { plan: "Team", price: 39, seats: 5 },\n  ]}\n/>`,
  List: `const items = ["Call the bank", "Return the parcel", "Book the dentist"];\n<List items={items} dividers renderItem={(t) => <Text>{t}</Text>} />`,
  Chart: `<Chart\n  type="line"\n  x="month"\n  y={["you", "average"]}\n  format="currency"\n  data={[\n    { month: "Jul", you: 410, average: 380 },\n    { month: "Aug", you: 520, average: 390 },\n    { month: "Sep", you: 360, average: 385 },\n  ]}\n  height={160}\n/>`,
  Sparkline: `<Row gap={12} align="center">\n  <Text>AAPL</Text>\n  <Sparkline data={[188, 191, 187, 194, 199, 197, 203]} type="area" />\n  <Text weight="semibold" color="success">+8%</Text>\n</Row>`,
  Map: `<Map\n  height={220}\n  markers={[\n    { id: "a", lat: 38.7071, lng: -9.1360, label: "Time Out Market" },\n    { id: "b", lat: 38.7139, lng: -9.1334, label: "Miradouro de São Pedro" },\n  ]}\n/>`,
  Canvas: `const share = 0.64;\n<Canvas width={120} height={120} draw={(g) => {\n  g.circle(60, 60, 50, { stroke: "border", width: 10 });\n  g.path(\`M60 10 A50 50 0 \${share > 0.5 ? 1 : 0} 1 \${60 + 50 * Math.sin(share * 2 * Math.PI)} \${60 - 50 * Math.cos(share * 2 * Math.PI)}\`, { stroke: "accent", width: 10, cap: "round" });\n  g.text(Math.round(share * 100) + "%", 60, 66, { size: 18, weight: 700, align: "center" });\n}} />`,
  useState: `const [count, setCount] = useState(0);\n<Button onPress={() => setCount(count + 1)}>{"Tapped " + count + " times"}</Button>`,
  useStorage: `// Kept with this message across restarts and devices.\nconst [votes, setVotes] = useStorage("votes", 0);\n<Button icon="thumbs-up" onPress={() => setVotes(votes + 1)}>{String(votes)}</Button>`,
  useMemo: `const prices = [12, 39, 99];\nconst total = useMemo(() => prices.reduce((a, b) => a + b, 0), []);\n<Text variant="title">{"$" + total}</Text>`,
  useFrame: `const [t, setT] = useState(0);\nuseFrame((dt) => setT((v) => v + dt));\n<Text variant="title">{(4 - (t % 4)).toFixed(1)}s</Text>`,
  useInterval: `const [left, setLeft] = useState(25 * 60);\nuseInterval(() => setLeft((s) => Math.max(0, s - 1)), left > 0 ? 1000 : null);\n<Text variant="display">{Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}</Text>`,
  stella: `// From a press only: send posts the text as the user's reply; sound and haptic give feedback; openUrl opens a link.\n<Row gap={8}>\n  <Button variant="primary" onPress={() => { stella.sound("success"); stella.send("Yes, book it"); }}>Book it</Button>\n  <Button variant="ghost" onPress={() => stella.openUrl("https://www.cp.pt")}>Timetable</Button>\n</Row>`,
};

const NOTES: Record<string, string> = {
  Image: "In a reply only data: URIs show.",
  Video: "In a reply only data: URIs play, so link a video instead.",
  Audio: "In a reply only data: URIs play, so link the audio instead.",
  Canvas: "Images drawn with g.image show only data: URIs in a reply.",
  Map: "Also importable as MapView.",
  useStorage: "In a reply its values are kept with that message.",
  stella: "In a reply: send, sound, haptic and openUrl, each from a press; no fetch, ask, files or location.",
};

// Types a component's declaration names, shown with it so its props read completely.
const SHARED_TYPES = ["BoxProps", "TextStyle", "Option", "TableColumn", "MapProps", "MapMarker", "Graphics", "Paint", "TextPaint", "PointerEvent", "ChartType", "Sound", "SoundName", "SoundNote"];

// What `stella` offers a reply's block; the rest of it (fetch, ask, files, location…) is refused there.
const INLINE_STELLA = new Set(["send", "sound", "haptic", "openUrl"]);

function inlineStella(decl: string): string {
  const out = ["const stella: {"];
  let comment: string[] = [];
  let keep = false;
  for (const line of decl.split("\n").slice(1, -1)) {
    if (/^ {2}\/\*\*/u.test(line) || (/^ {3}\*/u.test(line) && comment.length)) {
      comment.push(line);
      continue;
    }
    const member = /^ {2}([A-Za-z]\w*)\s*[(:<]/u.exec(line);
    if (member) {
      keep = INLINE_STELLA.has(member[1]!);
      if (keep) out.push(...comment, line);
      comment = [];
      continue;
    }
    if (keep && /^ {4}/u.test(line)) out.push(line);
  }
  out.push("};");
  return out.join("\n");
}

let kitLines: string[] | null = null;
const lines = (): string[] => (kitLines ??= KIT_TYPES.split("\n"));

const TOP = /^ {2}(?:export\s|\/\*\*|\/\/|declare\s)/u;

function declarationOf(name: string): string | null {
  const all = lines();
  const head = new RegExp(`^ {2}export\\s+(?:declare\\s+)?(?:const|function|type|interface)\\s+${name.replace(/\$/gu, "\\$")}\\b`, "u");
  const at = all.findIndex((line) => head.test(line));
  if (at < 0) return null;
  let start = at;
  while (start > 0 && /^ {2}(?:\/\*\*| \*|\/\/)/u.test(all[start - 1]!)) start--;
  let end = at + 1;
  while (end < all.length && !TOP.test(all[end]!) && !/^\}/u.test(all[end]!) && all[end]!.trim() !== "") end++;
  return all
    .slice(start, end)
    .map((line) => line.replace(/^ {2}/u, ""))
    .join("\n");
}

const kitNames = (): string[] => VIEW_KIT_GROUPS.flatMap(([, names]) => names);
const knownNames = new Set<string>([...VIEW_MODULE_EXPORTS, ...VIEW_REACT_EXTRAS, "Video", "Audio", "MapView", "moveItem"]);

function suggest(name: string): string[] {
  const lower = name.toLowerCase();
  const pool = [...new Set([...kitNames(), "Video", "Audio", "MapView", "useEffect", "useRef", "useTheme", "useViewport", "useKey", "moveItem"])];
  return pool.filter((n) => n.toLowerCase().includes(lower) || lower.includes(n.toLowerCase())).slice(0, 5);
}

/** The short index: every name a reply's block can use, by kind. */
export function viewKitIndex(): string {
  return [
    ...VIEW_KIT_GROUPS.map(([group, names]) => `${group}: ${names.join(", ")}`),
    "Also: Video, Audio, useEffect, useRef, useTheme, useViewport, useKey, memo, moveItem.",
    INLINE_VIEW_LIMITS,
    'Pass a name for its props and an example: view_kit({ name: "Table" }).',
  ].join("\n");
}

/** One kit name's declaration (props, with the shared types it uses) and a small example in a reply's block form. */
export function viewKitEntry(rawName: string): { ok: true; text: string } | { ok: false; error: string } {
  const name = rawName.trim().replace(/^<|\/?>$/gu, "").replace(/^stella\..*/u, "stella");
  const member = INLINE_STELLA.has(name) || /^(?:fetch|ask|location|pickFile|share|notify)$/u.test(name);
  const found = member ? "stella" : name ? (knownNames.has(name) ? name : kitNames().find((n) => n.toLowerCase() === name.toLowerCase()) ?? null) : null;
  const whole = found ? declarationOf(found) : null;
  const decl = whole && found === "stella" ? inlineStella(whole) : whole;
  if (!found || !decl) {
    const close = suggest(name);
    return { ok: false, error: `The kit has no "${rawName}".${close.length ? ` Did you mean ${close.join(", ")}?` : ""}\n\n${viewKitIndex()}` };
  }
  const extra: string[] = [];
  const seen = new Set([found]);
  const pull = (text: string, depth: number) => {
    if (depth > 1) return;
    for (const type of SHARED_TYPES) {
      if (seen.has(type) || !new RegExp(`\\b${type}\\b`, "u").test(text)) continue;
      seen.add(type);
      const shared = declarationOf(type);
      if (!shared) continue;
      extra.push(shared);
      pull(shared, depth + 1);
    }
  };
  pull(decl, 0);
  const example = EXAMPLES[found];
  const note = NOTES[found];
  return {
    ok: true,
    text: [
      `${found}${note ? ` (${note})` : ""}`,
      "```ts",
      [decl, ...extra].join("\n\n"),
      "```",
      ...(example ? ["Example, as a reply's ```view block:", "```view", example, "```"] : []),
    ].join("\n"),
  };
}

export type InlineViewCheck = {
  /** What keeps the block from drawing at all. */
  problems: string[];
  /** Props the kit ignores, so it won't look as written. */
  warnings: string[];
};

const TAG_RE = /<([A-Z][\w$]*)(?=[\s/>.])/gu;
const DECLARED_RE = /\b(?:function\s+|class\s+|(?:const|let|var)\s+)([A-Z][\w$]*)|import\s*\{([^}]*)\}|import\s+([A-Z][\w$]*)\s+from/gu;

function unknownTags(source: string): string[] {
  const declared = new Set<string>();
  for (const m of source.matchAll(DECLARED_RE)) {
    if (m[1]) declared.add(m[1]);
    if (m[3]) declared.add(m[3]);
    for (const part of (m[2] ?? "").split(",")) {
      const local = part.trim().split(/\s+as\s+/u).pop()?.trim();
      if (local) declared.add(local);
    }
  }
  const unknown = new Set<string>();
  for (const m of source.matchAll(TAG_RE)) {
    const tag = m[1]!;
    if (!knownNames.has(tag) && !declared.has(tag) && tag !== "React") unknown.add(tag);
  }
  return [...unknown];
}

function bareStellaCalls(source: string): string[] {
  const found = new Set<string>();
  for (const m of source.matchAll(/(?<![\w$.])(send|sound|haptic|openUrl)\s*\(/gu)) {
    const name = m[1]!;
    if (!new RegExp(`\\b(?:function\\s+|(?:const|let|var)\\s+)${name}\\b|\\{[^}]*\\b${name}\\b[^}]*\\}\\s*=\\s*stella\\b`, "u").test(source)) found.add(name);
  }
  return [...found];
}

const lineOf = (source: string, line: number | undefined): string => {
  const code = line ? source.split("\n")[line - 1]?.trim() : "";
  return code ? `\n    ${line} | ${code.length > 140 ? `${code.slice(0, 140)}…` : code}` : "";
};

/**
 * Checks a reply's ```view block the way the chat compiles it: what would keep it from drawing (a compile error, a name
 * the kit doesn't have, an import from elsewhere, a wrong icon) and, with `props`, the props the kit would ignore.
 */
export async function checkInlineView(source: string, options: { props?: boolean } = {}): Promise<InlineViewCheck> {
  // A whole HTML document is drawn as a page (natively, or in the WebView), not compiled: it has the page checks.
  if (isHtmlViewSource(source)) return { problems: inlineHtmlViewProblems(source), warnings: [] };
  const module = inlineViewModule(source);
  const problems: string[] = [];
  const compiled = compileView(module, "reply.view.tsx");
  if (!compiled.ok) {
    const { line, column, message } = compiled.error;
    problems.push(`line ${line ?? "?"}${column ? `:${column}` : ""}: ${message}${lineOf(source, line)}`);
    return { problems, warnings: [] };
  }
  for (const p of [...lintView(module), ...iconProblems(module)]) problems.push(`line ${p.line ?? "?"}: ${p.message}${lineOf(source, p.line)}`);
  for (const call of bareStellaCalls(module)) problems.push(`${call}() is stella.${call}(): call it as that, or the press fails.`);
  for (const tag of unknownTags(module)) {
    const close = suggest(tag);
    problems.push(`<${tag}> isn't in the kit${close.length ? ` (did you mean ${close.join(" or ")}?)` : ""}, so the block would fail when it draws.`);
  }
  let warnings: string[] = [];
  if (options.props) {
    const { viewTypeProblems } = await import("./typecheck");
    warnings = (await viewTypeProblems(module)).map((p) => `line ${p.line}: ${p.message}${lineOf(source, p.line)}`);
  }
  return { problems, warnings };
}