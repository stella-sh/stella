// Rebuilds the stand-ins in packages/contracts/drawn-parts.ts (CONTROL_STAND_INS) from runtime/rune-controls.js: each
// control on its own, for apps whose @rune/ui is older than it. Table and Bars there are smaller ones written by hand.
//   bun scripts/gen-stand-ins.ts
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const NAMES = ["Cards", "List", "Split", "Stepper", "Play", "Svg", "Pie", "Line", "Flow"];
const PARTS = ["col", "row", "box", "text", "icon"];
const OPEN = "function runeControls(ui, stella) {";
const source = readFileSync(join(import.meta.dir, "../runtime/rune-controls.js"), "utf8");
const body = source.slice(source.indexOf(OPEN) + OPEN.length, source.lastIndexOf("  return { value,"));
const file = join(import.meta.dir, "../../contracts/drawn-parts.ts");
let out = readFileSync(file, "utf8");
const dir = mkdtempSync(join(tmpdir(), "stand-ins-"));
for (const name of NAMES) {
  // Naming Svg's inner tags is a side effect no bundler drops, so only Svg itself keeps it.
  const own = name === "Svg" ? body : body.replace(/^  for \(const name of \["g"[^\n]*\n/mu, "");
  if (name !== "Svg" && own === body) throw new Error("rune-controls.js no longer names Svg's tags in one line");
  const build = async (parts: string[]): Promise<string> => {
    const entry = join(dir, `${name}.js`);
    writeFileSync(entry, `${own.replace(`const { ${PARTS.join(", ")} } = ui;`, `const { ${parts.join(", ")} } = ui;`)}\nexport { ${name} };`);
    const built = await Bun.build({ entrypoints: [entry], minify: true, format: "esm", target: "browser" });
    if (!built.success) throw new Error(String(built.logs));
    return (await built.outputs[0]!.text()).trim();
  };
  const first = await build(PARTS);
  const bound = [...(/\{col:([\w$]+),row:([\w$]+),box:([\w$]+),text:([\w$]+),icon:([\w$]+)\}=ui/u.exec(first) ?? [])].slice(1);
  const code = await build(PARTS.filter((_, i) => first.split(new RegExp(`(?<![\\w$.])${bound[i]!.replace(/\$/gu, "\\$")}(?![\\w$:])`, "u")).length > 2));
  const end = /;?export\{([\w$]+)(?: as \w+)?\};?$/u.exec(code);
  if (!end || code.includes("`")) throw new Error(`${name}: can't be written as a stand-in`);
  const line = new RegExp(`^  ${name}: String\\.raw.*$`, "mu");
  if (!line.test(out)) throw new Error(`${name}: no stand-in to replace`);
  out = out.replace(line, () => `  ${name}: String.raw\`(()=>{${code.slice(0, end.index)};return ${end[1]}})()\`,`);
}
writeFileSync(file, out);
rmSync(dir, { recursive: true, force: true });