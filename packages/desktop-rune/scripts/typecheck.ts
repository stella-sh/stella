// tsc over the desktop app (host, main, ui, web), then main's JavaScript checked against the typed
// platform and services (tsconfig.main-js.json). That second project is loose (no strict null
// checks), which would misreport the strict TypeScript it imports, so only its .js diagnostics
// count there; the first project checks the TypeScript strictly.

import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const tsc = path.resolve(ROOT, "../../node_modules/typescript-7/bin/tsc");
const run = (project: string) =>
  Bun.spawnSync(["node", tsc, "-p", path.join(ROOT, project), "--noEmit", "--pretty", "false"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });

let failed = false;
const ts = run("tsconfig.json");
process.stdout.write(ts.stdout);
process.stderr.write(ts.stderr);
if (ts.exitCode !== 0) failed = true;

// A diagnostic starts a line with "<file>(<line>,<col>): error"; its continuation lines are indented.
const js = run("tsconfig.main-js.json");
let keep = false;
const kept: string[] = [];
for (const line of js.stdout.toString().split("\n")) {
  const start = /^(\S[^(]*)\(\d+,\d+\): error /.exec(line);
  if (start) keep = start[1]!.endsWith(".js");
  if (keep && line) kept.push(line);
}
if (kept.length) {
  console.log(kept.join("\n"));
  failed = true;
}
if (js.exitCode !== 0 && !js.stdout.length) {
  process.stderr.write(js.stderr);
  failed = true;
}
process.exit(failed ? 1 : 0);
