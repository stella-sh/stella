// The tool keeps its wire name. New replies use the same @rune/ui primitives,
// functions and version marker as saved Views, without the module boilerplate.
import { compileInlineView, isRuneViewSource, lintView } from "./compile";
import { iconProblems } from "./icons";
import { svgTags } from "@stella/contracts/drawn-parts";
import { VIEW_MODULE_EXPORTS, VIEW_REACT_EXTRAS } from "./protocol";
import { RUNE_CONTROLS, RUNE_REQUIRED_PROPS, RUNE_TAGS, runePropTypes } from "./rune-contract";

const HEADER = "// @stella/rune 1";
const CONTROL_NAMES = Object.keys(RUNE_CONTROLS);
const KNOWN = [...RUNE_TAGS, "svg", ...CONTROL_NAMES.filter((n) => n !== "Svg"), "stella", "view"];
export const INLINE_VIEW_LIMITS = "Local to this message. No fetch, model calls, external resources or files. Call stella.send(text) or stella.openUrl(url) directly on a press, never from a timer, drag or render.";
const START = "In a reply, write the JSX straight into the message: a tag that starts a line is drawn there, consts go on the lines right above it, and later parts can use them. ui (@rune/ui), view and stella are in scope. No fence, imports, React or CSS.";

const EXAMPLES: Record<string, string> = {
  col: '<col w="full" gap={6}><text size={18} weight="bold">Tonight</text><text>Dinner at 8</text></col>',
  row: '<row align="center" gap={8}><icon name="sun"/><text>18°</text><spacer/><text>Lisbon</text></row>',
  spacer: '<row w="full"><text>Subtotal</text><spacer/><text weight="semibold">$42.10</text></row>',
  box: 'const [on,set] = ui.value("more",false);\n<box pad={10} radius={8} fill="hover" label="Show answer" onPress={()=>set(!on)}><text>{on?"Paris":"Capital of France?"}</text></box>',
  text: '<text w="full" weight="medium" size={17}>All aboard</text>',
  rich: '<rich>{["Total ",{text:"$42",bold:true}]}</rich>',
  icon: '<icon name="circle-check" size={20} color="#298854"/>',
  input: 'const [name,set] = ui.value("name","");\n<input key="trip" w="full" h={40} pad={8} value={name} onInput={e=>set(e.value)} placeholder="Trip name"/>',
  vector: '<vector w={120} h={44} paths={[{d:"M1 40 L30 21 L60 27 L90 16 L119 2",stroke:"#4887ec",strokeWidth:3}]}/>',
  svg: '<svg viewBox="0 0 340 150"><defs><linearGradient id="sky" x2="0" y2="1"><stop offset="0" stopColor="#6fa8dc"/><stop offset="1" stopColor="#f6d7a7"/></linearGradient></defs><rect width="340" height="150" fill="url(#sky)"/><circle cx="250" cy="92" r="17" fill="#f7b733"/><path d="M0 112 Q90 78 180 108 T340 100 V150 H0Z" fill="#3f6f5a"/><text x="250" y="62" textAnchor="middle" fill="#fff" fontWeight="600">6:12 pm</text></svg>',
  Stepper: 'const [n,set] = ui.value("bagels",7);\n<ui.Stepper label="Bagels" min={1} value={n} onChange={set}/>',
  Play: '<ui.Play seconds={2}>{t=><svg viewBox="0 0 300 60"><path d="M20 30H280" stroke="line" strokeWidth="3"/><circle cx={20+260*t} cy="30" r="9" fill="accent"/></svg>}</ui.Play>',
  glass: '<glass w="full" blur={16} pad={10} radius={12}><text>Next stop: Kyoto</text></glass>',
  Choices: '<ui.Choices options={["Train","Car"]} onPick={x=>stella.send(x)}/>',
  Checklist: '<ui.Checklist id="pack" items={["Passport","Charger","Adapter"]}/>',
  Slider: 'const [n,set] = ui.value("tip",18);\n<col gap={10} w="full"><ui.Slider label="Tip" suffix="%" max={30} value={n} onChange={set}/><ui.Cards items={[["Total","$"+(86*(1+n/100)).toFixed(2)]]}/></col>',
  Cards: '<ui.Cards items={[["Train","$42","3h 10m"],["Flight","$88","2h 45m"]]}/>',
  List: '<ui.List items={[{name:"Passport",note:"valid to 2031",value:"ready",tone:"good"},{name:"Visa",value:"missing",tone:"bad"}]}/>',
  Split: '<ui.Split data={{Rent:900,Food:420,Travel:180}} prefix="$"/>',
  Bars: '<ui.Bars data={{North:48,South:32}} suffix=" min"/>',
  Pie: '<ui.Pie data={{Rent:900,Food:420,Travel:180}} prefix="$"/>',
  Line: '<ui.Line data={{Mon:61,Tue:58,Wed:66,Thu:72}} suffix=" kg"/>',
  Flow: '<ui.Flow steps={[["Order","in the app"],["Kitchen","about 12 min"],["Your door"]]}/>',
  Table: '<ui.Table rows={[["plan","left","resets"],["ChatGPT","89%","Dec 26"],["Gemini","27%","tonight"]]}/>',
  value: 'const [n,set] = ui.value("laps",0);\n<row py={10} label="Add lap" onPress={()=>set(n+1)}><text>Laps: {n}</text></row>',
  stella: '<box pad={10} radius={12} fill="hover" label="Book" onPress={()=>stella.send("Book it")}><text>Book it</text></box>',
  view: '<text color={view.dark?"#9bc4ff":"#215db4"}>2 days left</text>',
};

const NOTES: Record<string, string> = {
  Choices: "Fills the width: a few short options side by side, more or longer ones as a list. The pressed option stays marked (saved with the message, on every device); pressing another moves it. onPick receives the pressed option; a reply is sent only if you explicitly call stella.send. Pass selected to own the mark yourself.",
  Checklist: "Checked labels are saved with the message. Use unique items and one stable id per list.",
  Cards: "One to four things side by side, stacked when narrow. An item is [name, value, note, tone] or {name,value,note,tone,icon}; the value stands out. tone (good, warn, bad) colours the value.",
  List: "Things down the page with hairlines between. Same items as Cards; the value sits at the right edge.",
  Split: "One whole and its parts, as a single bar with each figure and share under it. tones={{Late:\"bad\"}} when the parts are good, warn or bad.",
  Bars: "Horizontal comparison. Map labels to non-negative numbers, e.g. minutes, in display order. mark names the one bar to keep blue; a % fills its share of 100.",
  Pie: "Shares of one whole, largest first; the percentages are worked out.",
  Line: "A change over time, in order. The lowest, highest and latest figures are written on the line.",
  Flow: "What leads to what. A step is its name or [name, detail]; side by side when they fit, else top to bottom. Times as names make a schedule. at (a name or index) is the step things have got to. For branches, loops or nesting compose boxes.",
  Table: "Comparison or figures. The first row is the header (or pass head separately). Figures line up on the right, columns size to their words, long words wrap. total marks the last row as a sum.",
  Slider: "Drag to change a number. Defaults: min 0, max 100, step 1; prefix and suffix go around the number; show replaces it with your own words (a date); ticks are labels spread under the track. Never send from onChange.",
  value: "A saved value and setter for a unique id; read during render. Not a React hook.",
  stella: "stella.storage.get(key), .set(key,value), .remove(key), .clear(); stella.theme.dark, stella.viewport.width; stella.send(text), .openUrl(url), .sound(name) and .haptic() from a press.",
  view: "view.dark is a boolean. Prefer natural height, no page background. Labels inherit the message theme.",
  text: "Use only strings and numbers inside text. Use rich for styled runs.",
  rich: 'Each item is a string, number or {text,color?,size?,bold?,weight?,italic?,mono?,underline?,strike?}.',
  vector: 'RunePath = {d:string, fill?:string, stroke?:string, strokeWidth?:number}; use SVG path data, not an SVG document.',
  icon: "Exact Lucide names, kebab case.",
  svg: 'Ordinary SVG: shapes, paths, gradients, clipPath, mask, transforms, filters (feDropShadow, feGaussianBlur), text. Needs viewBox; it takes the width it is given. Sizes in viewBox units; words 13 or more. Colours: any hex, or currentColor, text-secondary, separator, accent, which follow light and dark. onPress on any shape or g; onDrag={e=>…} on the svg gives e.x, e.y in viewBox units. No images, links, style sheets or animate: move things with state, or ui.Play.',
  Stepper: "Minus and plus around a count.",
  Play: "A button that runs its drawing: children is a function of t, 0 to 1, over seconds. loop={false} plays once.",
};

export function viewKitIndex(): string {
  return [START, `Rune tags: ${RUNE_TAGS.join(", ")}. And <svg> with ordinary SVG inside, for a picture.`, `Optional Rune functions: ${CONTROL_NAMES.filter((n) => n !== "Svg").map((n) => "ui." + n).join(", ")}.`,
    "Compose your own layouts and interactions with the tags. Use ui.value(id, initial) for a saved [value, setValue].",
    INLINE_VIEW_LIMITS, 'Pass name for props and an example, e.g. view_kit({name:"Slider"}).'].join("\n");
}

export function viewKitEntry(rawName: string): { ok: true; text: string } | { ok: false; error: string } {
  const wanted = rawName.trim().replace(/^<|\s*\/?>$/gu, "").replace(/^ui\./u, "").replace(/^stella\..*/u, "stella").toLowerCase();
  const found = KNOWN.find((key) => key.toLowerCase() === wanted);
  if (!found) return { ok: false, error: `No Rune entry for "${rawName}".\n${viewKitIndex()}` };
  const lines = [START];
  if (RUNE_TAGS.includes(found)) {
    const props = Object.entries(runePropTypes(found)).map(([key, type]) => `${key}${RUNE_REQUIRED_PROPS[found]?.includes(key) ? "" : "?"}: ${type}`);
    lines.push(`<${found}> props: ${props.join("; ")}.`, 'RuneSize: number, "full" or a percentage. RunePoint: {x?:number, y?:number}. Colors: #rrggbb or #rrggbbaa.');
  } else if (CONTROL_NAMES.includes(found)) lines.push(`ui.${found}${RUNE_CONTROLS[found as keyof typeof RUNE_CONTROLS]}`);
  if (NOTES[found]) lines.push(NOTES[found]!);
  lines.push(INLINE_VIEW_LIMITS, EXAMPLES[found]!);
  return { ok: true, text: lines.join("\n") };
}

// A compatibility check for a previously written block, never the authoring index.
const knownNames = new Set<string>([...VIEW_MODULE_EXPORTS, ...VIEW_REACT_EXTRAS, "Video", "Audio", "MapView", "moveItem"]);
export type InlineViewCheck = {
  /** What keeps the block from drawing at all. */
  problems: string[];
  /** Problems found by the optional type checker. */
  warnings: string[];
};

const TAG_RE = /<([A-Z][\w$]*)(?=[\s/>.])/gu;
const DECLARED_RE = /\b(?:function\s+|class\s+|(?:const|let|var)\s+)([A-Z][\w$]*)|import\s*\{([^}]*)\}|import\s+([A-Z][\w$]*)\s+from/gu;

function unknownTags(source: string, rune: boolean): string[] {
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
    if (!declared.has(tag) && (rune || (!knownNames.has(tag) && tag !== "React"))) unknown.add(tag);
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

/** Same shorthand and compiler as the chat. An explicit authoring check requires Rune;
 * the automatic reply guard can also inspect an older block without changing it. */
export async function checkInlineView(source: string, options: { props?: boolean } = {}): Promise<InlineViewCheck> {
  // A part as it's written in a reply has no header of its own.
  if (options.props) source = svgTags(isRuneViewSource(source) ? source : `${HEADER}\n${source}`);
  const rune = isRuneViewSource(source);
  const problems: string[] = [];
  const compiled = compileInlineView(source, "reply.view.tsx");
  if (!compiled.ok) {
    const { line, column, message } = compiled.error;
    problems.push(`line ${line ?? "?"}${column ? `:${column}` : ""}: ${message}${lineOf(source, line)}`);
    return { problems, warnings: [] };
  }
  const module = compiled.view.source;
  for (const p of [...lintView(module), ...iconProblems(module)]) problems.push(`line ${p.line ?? "?"}: ${p.message}${lineOf(source, p.line)}`);
  for (const call of bareStellaCalls(module)) problems.push(`${call}() is stella.${call}(): call it as that, or the press fails.`);
  for (const tag of unknownTags(module, rune)) problems.push(`<${tag}> is not defined. Use Rune's lowercase tags or ${CONTROL_NAMES.filter((name) => name !== "value").map((name) => "ui." + name).join(", ")}.`);
  if (rune) {
    for (const match of source.matchAll(/<ui\.([A-Za-z]\w*)\b/gu)) {
      if (match[1] === "Svg") continue;
      if (!CONTROL_NAMES.includes(match[1]!) || match[1] === "value") problems.push(`Unknown Rune component <ui.${match[1]}>.`);
    }
  }
  let warnings: string[] = [];
  if (options.props) {
    const { viewTypeProblems } = await import("./typecheck");
    warnings = (await viewTypeProblems(module, { inline: true })).map((p) => `line ${p.line}: ${p.message}${lineOf(source, p.line)}`);
  }
  return { problems, warnings };
}
