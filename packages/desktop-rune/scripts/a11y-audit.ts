// The accessibility check of Stella's main screens: opens each in a test copy (session.ts, on the stand-in AI, no
// account) and runs Rune's own audit on what is laid out (`a11y.audit` over the engine's inspect socket). Fails on
// any issue `a11y-baseline.json` doesn't name with its reason.
//
//   bun scripts/a11y-audit.ts [--engine pinned|build|<path>] [--contrast] [--shots <dir>]
//
// --contrast also lists text below WCAG AA contrast; that list never fails the check (a colour is a design choice).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { connect } from "node:net";
import path from "node:path";
import { SCREENS } from "./a11y-screens";

type Issue = { key?: string | null; role: string; rule: string; detail: string };
/** `key`: how the element's key starts (a generated one ends in a number that moves). `detail`: part of the finding. */
type Baseline = Array<{ rule: string; key?: string; detail?: string; reason: string }>;

const HERE = import.meta.dir;
const argv = process.argv.slice(2);
const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const contrast = argv.includes("--contrast");
const shots = flag("--shots");
const engine = flag("--engine");
if (process.platform === "win32") {
  console.error("a11y-audit: run it on macOS or Linux (session.ts drives the copy through a Unix socket here).");
  process.exit(2);
}

const name = `a11y-${process.pid}`;
const env: NodeJS.ProcessEnv = { ...process.env, STELLA_RUNE_RUN: name };
const session = (...args: string[]): string => {
  const r = spawnSync(process.execPath, [path.join(HERE, "session.ts"), ...args], { env, encoding: "utf8", timeout: 180_000 });
  if (r.status !== 0) throw new Error(`session ${args.slice(0, 3).join(" ")}: ${(r.stderr || r.stdout).trim().split("\n").slice(-4).join("\n")}`);
  return r.stdout;
};
/** In the run's own folder: the copy's jail closes the temp folder to it on macOS, and shows it another on Linux. */
const socket = path.join(session("dir").trim(), "a11y.sock");
env.RUNE_INSPECT_SOCKET = socket;

const rpc = (method: string, params: object): Promise<any> =>
  new Promise((resolve, reject) => {
    const client = connect(socket);
    let text = "";
    const timer = setTimeout(() => { client.destroy(); reject(new Error(`${method}: no answer in 20 s`)); }, 20_000);
    client.on("connect", () => client.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`));
    client.on("data", (chunk) => {
      text += chunk;
      const line = text.split("\n").slice(0, -1).map((l) => JSON.parse(l)).find((l) => l.id === 1);
      if (!line) return;
      clearTimeout(timer);
      client.end();
      if (line.error) reject(new Error(`${method}: ${line.error.message}`));
      else resolve(line.result);
    });
    client.on("error", (error) => { clearTimeout(timer); reject(error); });
  });


const baseline: Baseline = await Bun.file(path.join(HERE, "a11y-baseline.json")).json();
const used = new Set<Baseline[number]>();
const known = (issue: Issue) => {
  const hit = baseline.find((b) => b.rule === issue.rule && (b.key === undefined || (issue.key?.startsWith(b.key) ?? false)) && (b.detail === undefined || issue.detail.includes(b.detail)));
  if (hit) used.add(hit);
  return hit !== undefined;
};

if (shots) mkdirSync(shots, { recursive: true });
const found: Array<{ screen: string; issue: Issue }> = [];
const pale: Array<{ screen: string; issue: Issue }> = [];
const unopened: string[] = [];
try {
  session("start", "--account", "stand-in", ...(engine ? ["--engine", engine] : []));
  if (!existsSync(socket)) throw new Error("this engine has no inspect socket: use --engine build, or a newer pinned engine");
  for (const screen of SCREENS) {
    try {
      for (const step of screen.steps) session(...step);
    } catch (error) {
      unopened.push(`${screen.name}: ${error instanceof Error ? error.message : String(error)}`);
      console.log(`${screen.name}: didn't open`);
      continue;
    }
    session("settle", "--timeout", "8000");
    if (shots) session("shot", path.join(shots, `${screen.name}.png`));
    const { issues } = (await rpc("a11y.audit", { contrast })) as { issues: Issue[] };
    for (const issue of issues) (issue.rule === "low-text-contrast" ? pale : found).push({ screen: screen.name, issue });
    console.log(`${screen.name}: ${issues.filter((i) => i.rule !== "low-text-contrast").length} issues`);
  }
} finally {
  try { session("stop"); } catch (error) { console.error(String(error)); }
}

const seen = new Set<string>();
const fresh = found.filter(({ issue }) => {
  const id = `${issue.rule}|${issue.key}|${issue.detail}`;
  if (known(issue) || seen.has(id)) return false;
  seen.add(id);
  return true;
});
for (const entry of baseline) if (!used.has(entry)) console.log(`baseline no longer needed: ${entry.rule} ${entry.key ?? entry.detail ?? ""}`);
if (contrast) {
  const lines = new Set(pale.map(({ screen, issue }) => `${screen}: ${issue.key ?? ""} ${issue.detail}`));
  console.log(`\nText under WCAG AA contrast (${lines.size}, for a designer):\n${[...lines].join("\n")}`);
}
if (unopened.length > 0) console.error(`\nScreens that didn't open (the UI moved? fix a11y-screens.ts):\n  ${unopened.join("\n  ")}`);
if (fresh.length === 0) {
  console.log(`\nNo new accessibility issues on ${SCREENS.length} screens.`);
} else {
  console.error(`\n${fresh.length} new accessibility issues (name or fix them; baseline only a deliberate design choice, with its reason):`);
  for (const { screen, issue } of fresh) console.error(`  ${screen}: ${issue.rule} ${issue.role} ${issue.key ?? ""}: ${issue.detail}`);
}
process.exit(fresh.length > 0 || unopened.length > 0 ? 1 : 0);
