// Repeatable performance run of Stella on Rune, on a private display through scripts/session.ts (never the
// user's screen or ~/.stella). Every scenario drives real input (`/control/input`) and times it from the
// engine's metrics (commit generation → frame) and the host trace (STELLA_RUNE_TRACE=1, host/services/trace.ts).
//
//   bun scripts/perf.ts [--name pf] [--email <test account> | --account signed-out] [--n 5] [--only launch,scroll,...] [--out <file.json>] [--keep]
//                       [--mode production|development]
//
// Scenarios: launch (cold launch → first paint → composer mounted → chat rows → composer takes a key),
// scroll (wheel through the long chat), stream (a real reply streaming while keys are typed), viewers (image,
// PDF, HTML, markdown: tab tap → item drawn, then tab switches), detach (viewer → own window, live resize),
// settings (open, search, section switch), idle (CPU and PSS of the whole process tree).
// Times are ms; "settled" is when the app stopped committing (no commit for 300 ms).
// The UI runs in production mode (React's production build), as installed Stella does; `--mode development`
// measures what a dev session runs, which is markedly slower.

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runDirFor } from "./run-dirs";

const ROOT = path.resolve(import.meta.dir, "..");
const args = process.argv.slice(2);
const flag = (name: string, d?: string) => { const i = args.indexOf(name); return i >= 0 ? (args[i + 1] ?? "") : d; };
const RUN = flag("--name", "pf")!;
const EMAIL = flag("--email", "agent-rune-chat-mwwqr3b9@test.stella.local")!;
// `--account signed-out` times the signed-out trial (hosted model through the device's trial capability).
const ACCOUNT = flag("--account");
const N = Number(flag("--n", "5"));
const ONLY = new Set((flag("--only", "launch,scroll,stream,viewers,detach,settings,idle")!).split(","));
const OUT = flag("--out", path.join(os.tmpdir(), `rune-perf-${Date.now()}.json`))!;
const MODE = flag("--mode", "production")!;
const FIXTURES = flag("--fixtures", path.join(ROOT, "scripts/perf-fixtures"))!;
const RUN_DIR = runDirFor(RUN);

const sleep = (ms: number) => Bun.sleep(ms);
const log = (...a: unknown[]) => console.error(`[perf ${new Date().toISOString().slice(11, 23)}]`, ...a);
const r1 = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);
const pct = (v: number[], p: number) => { if (!v.length) return null; const s = [...v].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.round((s.length - 1) * p / 100))]!; };
const median = (v: (number | null)[]) => pct(v.filter((x): x is number => x != null), 50);

// ---------------------------------------------------------------- session
const session = (cmd: string[], env: Record<string, string> = {}) => {
  const r = spawnSync("bun", [path.join(ROOT, "scripts/session.ts"), ...cmd, "--name", RUN], { cwd: ROOT, encoding: "utf8", env: { ...process.env, STELLA_RUNE_TRACE: "1", STELLA_RUNE_UI_MODE: MODE, ...env } });
  if (r.status !== 0) throw new Error(`session ${cmd[0]} failed: ${r.stderr.slice(-800)}`);
  return r.stdout;
};
const run = () => JSON.parse(readFileSync(path.join(RUN_DIR, "run.json"), "utf8")) as { ctlPort: number; pids: Record<string, number>; homeDir: string };
const url = (p: string) => `http://127.0.0.1:${run().ctlPort}${p}`;
const get = async <T = any>(p: string): Promise<T> => (await fetch(url(p))).json() as Promise<T>;
const post = async <T = any>(p: string, body: unknown): Promise<T> => (await fetch(url(p), { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) })).json() as Promise<T>;
const evalHost = async (body: string) => { const r = await post<{ ok: boolean; value: any; error?: string }>("/eval", body); if (!r.ok) throw new Error(r.error); return r.value; };
const input = (events: unknown[], window?: string) => post("/control/input", { events, ...(window ? { window } : {}) });

type El = { key: string | null; role: string; label: string | null; text: string | null; rect: [number, number, number, number]; inert: boolean; exiting: boolean };
const elements = (window?: string) => get<El[]>(`/control/elements${window ? `?window=${encodeURIComponent(window)}` : ""}`);
const find = async (pred: (e: El) => boolean, window?: string) => (await elements(window)).find((e) => !e.exiting && pred(e));
const waitFor = async (pred: (e: El) => boolean, ms = 10_000, window?: string) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const e = await find(pred, window).catch(() => undefined); if (e) return e; await sleep(25); }
  throw new Error(`timed out waiting for element`);
};
const centre = (e: El) => ({ x: e.rect[0] + e.rect[2] / 2, y: e.rect[1] + e.rect[3] / 2 });

// ---------------------------------------------------------------- metrics + trace
type Metric = Record<string, any>;
let metricsOffset = 0;
const readMetrics = (): Metric[] => {
  const f = path.join(RUN_DIR, "metrics.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
};
const markMetrics = () => { metricsOffset = readMetrics().length; };
const newMetrics = () => readMetrics().slice(metricsOffset);
const commits = (ms: Metric[]) => ms.filter((m) => m.metric === "commit" || m.metric === "hot_swap");
const frameOfGen = (ms: Metric[], gen: number) => commits(ms).find((m) => m.gen >= gen)?.frame_at as number | undefined;

type Row = [string, string, number, number, (number | string)?, (number | string)?];
const traceReset = (watch?: string[]) => get(`/trace?reset=1${watch ? `&watch=${encodeURIComponent(watch.join(","))}` : ""}`);
const traceRows = async () => ((await get<{ rows: Row[] }>("/trace")).rows ?? []);
/** First-mount commit generation of a watched pattern. */
const mountGen = (rows: Row[], name: string) => rows.find((r) => r[0] === "mount" && r[1] === name)?.[4] as number | undefined;

/** Waits until no commit has reached the screen for `quietMs`; returns the last commit's frame time. */
const settle = async (quietMs = 300, maxMs = 15_000) => {
  const start = Date.now();
  let last = Date.now();
  let lastFrame: number | undefined;
  let seen = commits(newMetrics()).length;
  while (Date.now() - start < maxMs) {
    await sleep(50);
    const c = commits(newMetrics());
    if (c.length !== seen) { seen = c.length; last = Date.now(); lastFrame = c.at(-1)?.frame_at; }
    if (Date.now() - last >= quietMs) break;
  }
  return lastFrame ?? commits(newMetrics()).at(-1)?.frame_at;
};

/** React work in a trace: commits, ops, bytes, long tasks (≥16.7 ms) and task duration percentiles. */
const traceStats = (rows: Row[], from = 0, to = Infinity) => {
  const inWin = rows.filter((r) => r[2] >= from && r[2] <= to);
  const tasks = inWin.filter((r) => r[0] === "task").map((r) => r[3]);
  const cms = inWin.filter((r) => r[0] === "commit");
  const events = inWin.filter((r) => r[0] === "event").map((r) => r[3]);
  return {
    commits: cms.length,
    commitMsP50: r1(pct(cms.map((r) => r[3]), 50)), commitMsP95: r1(pct(cms.map((r) => r[3]), 95)),
    ops: cms.reduce((a, r) => a + Number(r[4] ?? 0), 0), kb: r1(cms.reduce((a, r) => a + Number(r[5] ?? 0), 0) / 1024),
    reactTasks: tasks.length, reactMsTotal: r1(tasks.reduce((a, b) => a + b, 0)),
    taskMsP50: r1(pct(tasks, 50)), taskMsP95: r1(pct(tasks, 95)), taskMsMax: r1(pct(tasks, 100)),
    longTasks: tasks.filter((t) => t >= 16.7).length,
    eventMsP95: r1(pct(events, 95)), hostEvents: events.length,
    eventsByName: Object.fromEntries([...inWin.filter((r) => r[0] === "event").reduce((m, r) => m.set(r[1], (m.get(r[1]) ?? 0) + 1), new Map<string, number>())]),
  };
};

// ---------------------------------------------------------------- /proc
const children = (pid: number): number[] => {
  const out: number[] = [];
  try { for (const t of readdirSync(`/proc/${pid}/task`)) out.push(...readFileSync(`/proc/${pid}/task/${t}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number)); } catch {}
  return out;
};
const tree = (pid: number): number[] => [pid, ...children(pid).flatMap(tree)];
const cmdline = (pid: number) => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " "); } catch { return ""; } };
const role = (pid: number) => {
  const c = cmdline(pid);
  if (c.includes("runtime/worker/entry") || c.includes("runtime-bytecode")) return "runtime";
  if (c.includes("stella-engine")) return "engine";
  if (/WebKit(Web|Network|GPU)Process/.test(c)) return "webview";
  if (c.includes("ui-build-child")) return "ui-builder";
  if (path.basename(c.split(" ")[0] ?? "") === "bun") return "host";
  return "other";
};
const ticks = (pid: number) => { try { const s = readFileSync(`/proc/${pid}/stat`, "utf8"); const f = s.slice(s.lastIndexOf(")") + 2).split(" "); return Number(f[11]) + Number(f[12]); } catch { return 0; } };
const pss = (pid: number) => { try { return Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"))?.[1] ?? 0) / 1024; } catch { return 0; } };
const procs = () => tree(run().pids.engine!).map((pid) => ({ pid, role: role(pid) }));
const byRole = (f: (pid: number) => number) => {
  const out: Record<string, number> = {};
  for (const p of procs()) out[p.role] = (out[p.role] ?? 0) + f(p.pid);
  return out;
};
const cpuOver = async (ms: number, during?: () => Promise<unknown>) => {
  const before = new Map(procs().map((p) => [p.pid, ticks(p.pid)]));
  const t0 = performance.now();
  await Promise.all([during?.(), sleep(ms)]);
  const el = performance.now() - t0;
  const out: Record<string, number> = {};
  for (const p of procs()) out[p.role] = (out[p.role] ?? 0) + (ticks(p.pid) - (before.get(p.pid) ?? 0)) * 10;
  const total = Object.values(out).reduce((a, b) => a + b, 0);
  return { totalPct: r1(total / el * 100), byRole: Object.fromEntries(Object.entries(out).map(([k, v]) => [k, r1(v / el * 100)])) };
};
const memory = () => { const m = byRole(pss); return { totalPssMB: r1(Object.values(m).reduce((a, b) => a + b, 0)), byRole: Object.fromEntries(Object.entries(m).map(([k, v]) => [k, r1(v)])) }; };

// ---------------------------------------------------------------- scenarios
const results: Record<string, any> = { at: new Date().toISOString(), run: RUN, mode: MODE, n: N, git: spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim(), load: os.loadavg() };

const start = (fresh: boolean) => {
  if (existsSync(path.join(RUN_DIR, "run.json"))) session(["stop", ...(fresh ? [] : ["--keep-data"])]);
  // A start rewrites metrics.jsonl: read it from the first line this launch wrote.
  metricsOffset = Infinity;
  const at = Date.now();
  session(["start", ...(ACCOUNT === "signed-out" ? ["--account", "signed-out"] : ["--email", EMAIL]), ...(fresh ? [] : ["--keep-data"])], { W: "1400", H: "940" });
  const all = readMetrics();
  const first = all.findIndex((m) => Number(m.at ?? m.frame_at ?? 0) >= at);
  metricsOffset = first < 0 ? all.length : first;
};

/** Taps a composer and types one key repeatedly until the UI answers with an `input` commit; its frame time. */
const firstKey = async () => {
  const box = await waitFor((e) => e.role === "textbox" && /^composer-input/.test(e.key ?? ""), 20_000);
  await input([{ type: "tap", ...centre(box) }]);
  for (let i = 0; i < 200; i++) {
    await input([{ type: "type", text: "x" }]);
    await sleep(25);
    const c = commits(newMetrics()).find((m) => m.event === "input");
    if (c) { await input([{ type: "key", name: "a", cmd: true }, { type: "key", name: "Backspace" }]); return c.frame_at as number; }
  }
  return undefined;
};

async function launch() {
  log("launch: warm-up start (fresh data), then settle so the boot bundles are current");
  start(true);
  await settle(1000, 30_000);
  await sleep(14_000);
  const rows: Record<string, number | null>[] = [];
  for (let i = 0; i < N; i++) {
    start(false);
    const t0 = Number(/STELLA_RUNE_T0=?'?(\d+)/.exec(readFileSync(path.join(RUN_DIR, "host.log"), "utf8"))?.[1] ?? NaN);
    let fcf: Metric | undefined;
    for (let k = 0; k < 400 && !fcf; k++) { fcf = newMetrics().find((m) => m.metric === "first_content_frame"); if (!fcf) await sleep(25); }
    const typed = await firstKey();
    const settled = await settle(500, 20_000);
    const tr = await traceRows();
    const ms = newMetrics();
    const spawnAt = (fcf?.at ?? NaN) - (fcf?.since_spawn_ms ?? NaN);
    const at = (gen?: number) => (gen == null ? null : r1((frameOfGen(ms, gen) ?? NaN) - spawnAt));
    const row = {
      firstPaint: r1(fcf?.since_spawn_ms), sinceMain: r1(fcf?.since_main_ms),
      composerMounted: at(mountGen(tr, "^composer-input:")), chatRows: at(mountGen(tr, "^chat-row:")),
      typeable: r1((typed ?? NaN) - spawnAt), settled: r1((settled ?? NaN) - spawnAt),
      bootCommits: tr.filter((r) => r[0] === "commit").length, bootLongTasks: tr.filter((r) => r[0] === "task" && r[3] >= 16.7).length,
      bootReactMs: r1(tr.filter((r) => r[0] === "task").reduce((a, r) => a + r[3], 0)),
    };
    void t0;
    log(`launch ${i + 1}`, JSON.stringify(row));
    rows.push(row);
  }
  const keys = Object.keys(rows[0] ?? {});
  results.launch = { median: Object.fromEntries(keys.map((k) => [k, r1(median(rows.map((r) => r[k] ?? null)))])), runs: rows };
}

const chatScroll = async () => (await find((e) => /^chat-scroll/.test(e.key ?? "")))?.key;

async function scroll() {
  const key = await chatScroll();
  if (!key) throw new Error("no chat scroll");
  const out: any[] = [];
  for (let i = 0; i < Math.min(N, 3); i++) {
    await post("/control/request", { cmd: "scrollTo", target: key, y: "end", spring: 0 });
    await settle(400);
    await traceReset();
    const t0 = Date.now();
    await get("/recstart?label=scroll");
    const cpu = cpuOver(4200, async () => { await post("/control/request", { cmd: "scrollRun", target: key, speed: 2400, dur: 3.5 }); });
    const c = await cpu;
    const f = await get("/recstop");
    const tr = await traceRows();
    out.push({ fps: r1(f.fps), p50: r1(f.interval_p50_ms), p95: r1(f.interval_p95_ms), p99: r1(f.interval_p99_ms), max: r1(f.interval_max_ms), janks: f.over_8_3ms, frameCpuP95: r1(f.frame_cpu_p95_ms), cpu: c, react: traceStats(tr, t0) });
    log(`scroll ${i + 1}`, JSON.stringify(out.at(-1)));
  }
  results.scroll = { median: summarize(out, ["fps", "p50", "p95", "p99", "max", "janks", "frameCpuP95"]), reactMedian: summarize(out.map((o) => o.react), ["commits", "commitMsP95", "taskMsP95", "longTasks", "reactMsTotal", "hostEvents"]), runs: out };
}

/** Medians of `keys` (dotted paths such as `fromRelease.ready`) over `rows`. */
function summarize(rows: any[], keys: string[]) { return Object.fromEntries(keys.map((k) => [k, r1(median(rows.map((r) => k.split(".").reduce((v, part) => v?.[part], r) ?? null)))])); }
const OPENED = ["pressFrame", "ready", "settled", "fromRelease.ready", "fromRelease.settled"];

const PROMPT = "Write a detailed markdown guide (about 700 words) to brewing pour-over coffee: an intro paragraph, a table of 6 grind sizes, three fenced code blocks of pseudo-code timers, bulleted tips and a numbered recipe. Answer directly; don't use tools or start agents.";

async function stream() {
  const box = await waitFor((e) => e.role === "textbox" && /^composer-input/.test(e.key ?? ""));
  const key = await chatScroll();
  if (key) { await post("/control/request", { cmd: "scrollTo", target: key, y: "end", spring: 0 }); await settle(300); }
  await input([{ type: "tap", ...centre(box) }]);
  await input([{ type: "paste", text: PROMPT }]);
  await sleep(200);
  await traceReset(["^chat-row:", "^md:assistant-"]);
  markMetrics();
  const t0 = Date.now();
  await input([{ type: "key", name: "Enter" }]);
  await get("/recstart?label=stream");
  // Type into the composer while the reply streams, as a user drafting the next message does.
  const typing: number[] = [];
  let firstDelta: number | undefined;
  const typer = (async () => {
    await sleep(1500);
    for (let i = 0; i < 40; i++) {
      await input([{ type: "type", text: "abcdefghij"[i % 10]! }]);
      await sleep(150);
    }
  })();
  // The stream ends when React stops committing for 4 s (after at least one assistant row grew).
  // The model can take over 10 s to its first text, so quiet before the reply mounts doesn't count.
  let lastCount = 0; let quietSince = Date.now(); const end = t0 + 120_000;
  while (Date.now() < end) {
    await sleep(250);
    const rows = await traceRows();
    const n = rows.filter((r) => r[0] === "commit").length;
    if (n !== lastCount) { lastCount = n; quietSince = Date.now(); }
    const replied = rows.some((r) => r[0] === "mount" && r[1] === "^md:assistant-");
    if (replied && Date.now() - t0 > 8000 && Date.now() - quietSince > 4000) break;
  }
  await typer;
  const f = await get("/recstop");
  const tr = await traceRows();
  const work = await get<{ renderCount?: number; updateCalls?: number; updateChanged?: number; renders?: Record<string, number> }>("/trace?renders=6");
  const ms = newMetrics();
  for (const m of commits(ms)) if (m.event === "input" && m.input_to_frame_ms != null) typing.push(m.input_to_frame_ms);
  const mountAt = (name: string) => { const m = tr.find((r) => r[0] === "mount" && r[1] === name); return m ? (frameOfGen(ms, Number(m[4])) ?? m[2]) - t0 : undefined; };
  const userRow = mountAt("^chat-row:");
  firstDelta = mountAt("^md:assistant-");
  await input([{ type: "key", name: "a", cmd: true }, { type: "key", name: "Backspace" }]);
  results.stream = {
    durationMs: Date.now() - t0, userRowMs: r1(userRow), firstReplyTextMs: r1(firstDelta),
    typingDuringStream: { n: typing.length, p50: r1(pct(typing, 50)), p95: r1(pct(typing, 95)), max: r1(pct(typing, 100)) },
    frames: { fps: r1(f.fps), p95: r1(f.interval_p95_ms), max: r1(f.interval_max_ms), frameCpuP95: r1(f.frame_cpu_p95_ms), frames: f.frames },
    react: traceStats(tr),
    // Component renders and host prop updates (calls, and how many changed anything) over the reply.
    work: { renders: work.renderCount, updateCalls: work.updateCalls, updateChanged: work.updateChanged, top: work.renders },
  };
  log("stream", JSON.stringify(results.stream));
}

const REPLY_PROMPTS = ["Reply with just the word: ready", "Reply with just the word: again", "Reply with just the word: done"];

/** Short sends, timed from Enter to frames on screen: own message drawn, working indicator drawn, reply drawn. */
async function reply() {
  const out: Record<string, number | null>[] = [];
  for (let i = 0; i < N; i++) {
    const box = await waitFor((e) => e.role === "textbox" && /^composer-input/.test(e.key ?? ""));
    await input([{ type: "tap", ...centre(box) }]);
    await input([{ type: "paste", text: `${REPLY_PROMPTS[i % REPLY_PROMPTS.length]} (${i + 1})` }]);
    await sleep(300);
    await traceReset(["^chat-row:chat-timeline:working-indicator", "^md:assistant-", "^chat-row:(?!chat-timeline)"]);
    markMetrics();
    const t0 = Date.now();
    await input([{ type: "key", name: "Enter" }]);
    const end = t0 + 180_000;
    let tr: Row[] = [];
    while (Date.now() < end) {
      await sleep(50);
      tr = await traceRows();
      if (tr.some((r) => r[0] === "mount" && r[1] === "^md:assistant-")) break;
    }
    const ms = newMetrics();
    const mountAt = (name: string) => { const m = tr.find((r) => r[0] === "mount" && r[1] === name); return m ? r1((frameOfGen(ms, Number(m[4])) ?? m[2]) - t0) : null; };
    out.push({ ownMessage: mountAt("^chat-row:(?!chat-timeline)"), working: mountAt("^chat-row:chat-timeline:working-indicator"), reply: mountAt("^md:assistant-") });
    log(`reply ${i + 1}`, JSON.stringify(out.at(-1)));
    await settle(1500, 20_000);
    await sleep(2000);
  }
  results.reply = { median: summarize(out, ["ownMessage", "working", "reply"]), runs: out };
}

const FIXTURE_PAYLOADS = (dir: string) => ({
  image: { kind: "media", asset: { kind: "image", filePaths: [`${dir}/img.png`] }, createdAt: Date.now() },
  pdf: { kind: "pdf", filePath: `${dir}/doc.pdf`, title: "doc.pdf" },
  html: { kind: "canvas-html", filePath: `${dir}/page.html`, title: "page.html", createdAt: Date.now() },
  markdown: { kind: "markdown", filePath: `${dir}/notes.md`, title: "notes.md", createdAt: Date.now() },
});
const send = (payload: unknown) => evalHost(`const p=${JSON.stringify(payload)}; const ws = electron.BrowserWindow.getAllWindows(); if (typeof events !== "undefined") events.displayUpdate.broadcast(ws, p); else for (const w of ws) w.webContents.send("display:update", p); return 1`);
const tabTargets = async () => (await elements()).filter((e) => /^topbar-tab-tab-.*-target$/.test(e.key ?? ""));

/** Taps `el`; how long until the first commit after it and the watched mount reach the screen, and until the app settles. */
const timeTap = async (el: El, watch?: string, window?: string) => {
  await traceReset(watch ? [watch] : []);
  markMetrics();
  const t0 = Date.now();
  await input([{ type: "tap", ...centre(el) }], window);
  let gen: number | undefined;
  const settling = settle();
  let done = false;
  void settling.then(() => { done = true; });
  for (let k = 0; k < 400 && watch && gen == null && !done; k++) { gen = mountGen(await traceRows(), watch); if (gen == null) await sleep(20); }
  if (watch && gen == null) gen = mountGen(await traceRows(), watch);
  const settled = await settling;
  const ms = newMetrics();
  const press = commits(ms).find((m) => m.event === "press");
  const tr = await traceRows();
  // A scripted tap holds the pointer down 80 ms and the app acts on release: `ready` and `settled` count from
  // the request, `fromRelease` from when the release reached the engine (what a person waits for).
  const releasedAt = press ? Number(press.frame_at) - Number(press.input_to_frame_ms) : NaN;
  const readyAt = gen != null ? (frameOfGen(ms, gen) ?? NaN) : NaN;
  return {
    pressFrame: r1(press?.input_to_frame_ms), ready: gen != null ? r1(readyAt - t0) : null, settled: r1((settled ?? NaN) - t0),
    fromRelease: { ready: gen != null ? r1(readyAt - releasedAt) : null, settled: r1((settled ?? NaN) - releasedAt) },
    react: traceStats(tr),
  };
};

async function viewers() {
  const dir = path.join(run().homeDir, ".stella/outputs/perf");
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(FIXTURES)) copyFileSync(path.join(FIXTURES, f), path.join(dir, f));
  const out: Record<string, any> = {};
  const tabOf: Record<string, string> = {};
  const close = async () => { const x = await find((e) => e.key === "file-viewer-docked-close"); return x ? timeTap(x) : null; };
  // Each kind: its tab opens the docked viewer (first time, then reopened after closing it).
  for (const [kind, payload] of Object.entries(FIXTURE_PAYLOADS(dir))) {
    const before = new Set((await tabTargets()).map((e) => e.key));
    await send(payload);
    let tab: El | undefined;
    for (let k = 0; k < 100 && !tab; k++) { tab = (await tabTargets()).find((e) => !before.has(e.key)); if (!tab) await sleep(30); }
    if (!tab) { out[kind] = { error: "no tab" }; continue; }
    tabOf[kind] = tab.key!;
    await settle();
    const runs: any[] = [];
    for (let i = 0; i < Math.min(N, 3); i++) {
      const t = (await find((e) => e.key === tabOf[kind]))!;
      const open = await timeTap(t, "^file-viewer-item-");
      const closed = await close();
      runs.push({ open, close: closed && { pressFrame: closed.pressFrame, settled: closed.settled } });
    }
    out[kind] = { firstOpen: runs[0].open, reopen: summarize(runs.slice(1).map((r) => r.open), OPENED), close: summarize(runs.map((r) => r.close), ["pressFrame", "settled", "fromRelease.settled"]), runs };
    log(`viewer ${kind}`, JSON.stringify({ first: { pressFrame: runs[0].open.pressFrame, ready: runs[0].open.ready, settled: runs[0].open.settled }, reopen: out[kind].reopen, close: out[kind].close }));
  }
  // Tab switches between open viewers, and the docked viewer expanding to the stage and back.
  const kinds = Object.keys(tabOf);
  if (kinds.length > 1) {
    await timeTap((await find((e) => e.key === tabOf[kinds[0]!]))!);
    const switches: any[] = [];
    for (let i = 1; i <= kinds.length * 2; i++) {
      const k = kinds[i % kinds.length]!;
      const r = await timeTap((await find((e) => e.key === tabOf[k]))!, "^file-viewer-item-");
      switches.push({ to: k, pressFrame: r.pressFrame, ready: r.ready, settled: r.settled });
    }
    const expand = await find((e) => e.key === "file-viewer-docked-mode");
    const stage = expand ? await timeTap(expand) : null;
    const dock = stage ? await timeTap((await find((e) => e.key === "file-viewer-docked-mode"))!).catch(() => null) : null;
    await close();
    out.tabSwitch = { ...summarize(switches, OPENED), runs: switches };
    out.expand = stage && { pressFrame: stage.pressFrame, settled: stage.settled, back: dock && { pressFrame: dock.pressFrame, settled: dock.settled } };
    log("viewer tab switch", JSON.stringify({ tabSwitch: summarize(switches, ["pressFrame", "ready", "settled"]), expand: out.expand }));
  }
  results.viewers = out;
}

async function detach() {
  const tabs = await tabTargets();
  if (!tabs.length) { results.detach = { error: "no viewer tab (run viewers first)" }; return; }
  await input([{ type: "tap", ...centre(tabs[0]!) }]);
  await settle();
  const btn = await waitFor((e) => e.key === "file-viewer-docked-detach");
  const winIds = () => evalHost(`return electron.BrowserWindow.getAllWindows().map((w) => w.id)`) as Promise<number[]>;
  const before = new Set(await winIds());
  const open = await timeTap(btn, "^file-viewer-");
  const id = (await winIds()).find((k) => !before.has(k));
  const out: any = { open, window: id };
  if (id != null) {
    const w = `electron.BrowserWindow.getAllWindows().find((w) => w.id === ${id})`;
    await settle();
    const b0 = await evalHost(`return ${w}.getBounds()`).catch(() => null);
    if (b0) {
      await get("/recstart?label=resize");
      markMetrics();
      const t = Date.now();
      const cpu = await cpuOver(3000, async () => {
        for (let i = 0; Date.now() - t < 3000; i++) {
          const dw = Math.round(Math.sin(i / 12) * 220);
          await evalHost(`${w}.setBounds({ x: ${b0.x}, y: ${b0.y}, width: ${b0.width + dw}, height: ${b0.height - Math.round(dw / 2)} }); return 1`);
          await sleep(16);
        }
      });
      const f = await get("/recstop");
      const resizeCommits = commits(newMetrics()).length;
      await evalHost(`${w}.setBounds(${JSON.stringify(b0)}); return 1`);
      out.resize = { fps: r1(f.fps), p50: r1(f.interval_p50_ms), p95: r1(f.interval_p95_ms), max: r1(f.interval_max_ms), frameCpuP95: r1(f.frame_cpu_p95_ms), commits: resizeCommits, cpu };
    }
    await evalHost(`${w}.close(); return 1`).catch(() => null);
    await settle();
  }
  results.detach = out;
  log("detach", JSON.stringify(out));
}

async function settings() {
  const runs: any[] = [];
  for (let i = 0; i < Math.min(N, 3); i++) {
    const btn = await waitFor((e) => e.key === "shell-settings-menu-trigger");
    const menu = await timeTap(btn, "^settings-menu-");
    const item = await waitFor((e) => e.key === "settings-menu-settings", 5000).catch(() => undefined);
    const open = item ? await timeTap(item, "^settings-search-input") : null;
    const search = await find((e) => e.key === "settings-search-input");
    let searchRun: any = null;
    if (search) {
      await input([{ type: "tap", ...centre(search) }]);
      await settle();
      await traceReset();
      markMetrics();
      const t0 = Date.now();
      await input([{ type: "type", text: "theme" }]);
      const settled = await settle();
      const typed = commits(newMetrics()).filter((m) => m.event === "input").map((m) => m.input_to_frame_ms);
      searchRun = { keyP95: r1(pct(typed, 95)), settled: r1((settled ?? NaN) - t0), react: traceStats(await traceRows()) };
      await input([{ type: "key", name: "a", cmd: true }, { type: "key", name: "Backspace" }]);
      await settle();
    }
    const sections = (await elements()).filter((e) => /^settings-tab-/.test(e.key ?? ""));
    const switches: any[] = [];
    for (const s of sections.slice(1, 5)) switches.push(await timeTap(s));
    runs.push({ menu: { pressFrame: menu.pressFrame, ready: menu.ready, settled: menu.settled, fromRelease: menu.fromRelease }, open, search: searchRun, switch: summarize(switches, ["pressFrame", "settled"]), switchRuns: switches.map((s) => s.settled) });
    await input([{ type: "key", name: "Escape" }]);
    await settle();
    log(`settings ${i + 1}`, JSON.stringify({ open: open && { pressFrame: open.pressFrame, ready: open.ready, settled: open.settled }, search: searchRun && { keyP95: searchRun.keyP95, settled: searchRun.settled }, switch: runs.at(-1).switch }));
  }
  results.settings = {
    menu: summarize(runs.map((r) => r.menu), OPENED),
    open: summarize(runs.map((r) => r.open), OPENED),
    search: summarize(runs.map((r) => r.search), ["keyP95", "settled"]),
    sectionSwitch: summarize(runs.map((r) => r.switch), ["pressFrame", "settled"]),
    runs,
  };
}

async function idle() {
  await settle(1000, 20_000);
  await sleep(5000);
  const cpu = await cpuOver(20_000);
  results.idle = { cpu, memory: memory() };
  log("idle", JSON.stringify(results.idle));
}

// ---------------------------------------------------------------- main
try {
  if (ONLY.has("launch")) await launch();
  else start(!existsSync(path.join(RUN_DIR, "data")));
  if (!ONLY.has("launch")) { await settle(1000, 30_000); await sleep(3000); }
  for (const [name, fn] of [["idle", idle], ["scroll", scroll], ["viewers", viewers], ["detach", detach], ["settings", settings], ["stream", stream], ["reply", reply]] as const) {
    if (!ONLY.has(name)) continue;
    try { await fn(); } catch (error) { results[name] = { error: String(error) }; log(`${name} failed`, error); }
  }
} finally {
  writeFileSync(OUT, JSON.stringify(results, null, 1));
  log(`wrote ${OUT}`);
  if (!args.includes("--keep")) session(["stop"]);
}
