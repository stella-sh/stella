// `bun packages/views/scripts/check.ts <file.view.tsx>…`: checks views as the `view` tool does:
// compiles them as devices will, checks icon names and how they use the kit's props against its
// types (types/view.d.ts); for a view open on this device it then says how the file ran there, and
// for one in Stella's views folder it saves a picture of its first screen as the user sees it.
// Prints each problem as `file:line:col message` and exits 1 if there are any.
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { compileView } from "../src/compile";
import { iconProblems } from "../src/icons";
import { awaitViewStatus, liveViewHost, requestViewShot, viewKey } from "../src/files";
import { viewTypeProblems } from "../src/typecheck";
import { htmlViewProblems, isHtmlViewSource } from "../src/html-view";

const files = process.argv.slice(2).map((f) => resolve(f));
if (files.length === 0) {
  console.error("usage: bun packages/views/scripts/check.ts <file.view.tsx>...");
  process.exit(2);
}

let problems = 0;
const sources = new Map<string, string>();
for (const file of files) {
  const source = readFileSync(file, "utf8");
  sources.set(file, source);
  if (isHtmlViewSource(source)) {
    for (const problem of htmlViewProblems(source)) {
      console.log(`${file}:1:1 ${problem}`);
      problems += 1;
    }
    continue;
  }
  const compiled = compileView(source, file);
  if (!compiled.ok) {
    console.log(`${file}:${compiled.error.line ?? 1}:${compiled.error.column ?? 1} ${compiled.error.message}`);
    problems += 1;
  }
  for (const problem of iconProblems(source)) {
    console.log(`${file}:${problem.line}:1 ${problem.message}`);
    problems += 1;
  }
  for (const problem of await viewTypeProblems(source)) {
    console.log(`${file}:${problem.line}:1 ${problem.message}`);
    problems += 1;
  }
}

// A view open on this device has picked up the file by now or will in a moment: say how it ran.
// Stella runs every view in its views folder as it lands, so those are waited for and pictured.
const dataDir = process.env.STELLA_DATA_DIR?.trim() || join(homedir(), ".stella");
const viewsDir = join(dataDir, "outputs", "views") + sep;
const host = await liveViewHost(dataDir);
if (problems === 0) {
  for (const file of files) {
    const source = sources.get(file)!;
    const ours = host && file.startsWith(viewsDir);
    const status = await awaitViewStatus(file, source, ours ? 3000 : 1500, { appear: ours });
    if (!status) continue;
    if (status.problem) {
      console.log(`${file}: on screen, but ${status.problem.phase} failed: ${status.problem.message}`);
      problems += 1;
      continue;
    }
    console.log(`${file}: on screen (rendered in ${Math.round(status.renderMs ?? 0)} ms)`);
    if (!ours) continue;
    const shots = join(dataDir, "state", "view-shots");
    mkdirSync(shots, { recursive: true });
    const shot = await requestViewShot(dataDir, file, source, join(shots, `${viewKey(file)}-check.jpg`), 9000);
    if (!shot) console.log(`${file}: no picture (Stella didn't draw it in time)`);
    else if (!shot.ok) console.log(`${file}: no picture (${shot.error})`);
    else {
      if (shot.problem) {
        console.log(`${file}: on screen, but it showed an error: ${shot.problem.message}`);
        problems += 1;
      }
      const tall = shot.contentHeight !== null && shot.contentHeight > 800 ? `; the view is about ${shot.contentHeight} pt tall, the picture shows the top 800` : "";
      console.log(`${file}: picture of its first screen as the user sees it (side panel, 480 pt wide, ${shot.dark ? "dark" : "light"}${tall}): ${shot.out}\n  Look at it (Read the file) and fix anything off; don't build your own preview.`);
    }
  }
}
if (problems === 0) console.log(`ok: ${files.length} view${files.length === 1 ? "" : "s"}`);
process.exit(problems === 0 ? 0 : 1);
