#!/usr/bin/env bun
// One proof run of one arm: a real isolated test copy (packages/desktop-rune/scripts/session.ts) driven through the
// suites asked for, written as one JSON.
//   bun run.ts --arm '<Arm JSON>' --suites memory|timing|wake|hostswap|memory,timing (timing includes wake) --out <file.json> [--name <run>] [--hidden-long 330]
// Arm: { label, checkout, engine: "pinned" | <path>, env?: {…mode switches…} }.
// memory: signed-in idle copy (window visible 60 s, closed 60 s), then a signed-out copy (local chat) through
//   idle_visible → active workload (60-message markdown chat, 12×512² PNGs mounted then freed, 6+4 1024² image
//   previews, live View) → post_burst (settled 60 s) → hidden_60s (+ hidden_long after the GPU release).
// timing: launch (3 restarts: first content frame / UI ready / key accepted; 3 warm reopens), hot swap (10 real
//   ui/ .tsx edits → engine commit), frames at STELLA_VERIFY_HZ (10k-message chat scroll, streaming reply, popover
//   morphs, 500-row View tick). Run timing under swarm-bench (abba.ts does).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { activity, awayElsewhere, pressure, appProcs, type Arm, control, type Control, cpuByRole, cpuDelta, engineArgs, gitHead, machine, median, pct, r1, r2, readMetrics, readRun, sampleMemory, session, sleep } from "./lib";

const args = process.argv.slice(2);
const flag = (n: string, d?: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const arm: Arm = JSON.parse(flag("--arm")!);
const suites = new Set(flag("--suites", "memory")!.split(","));
const OUT = path.resolve(flag("--out")!);
process.env.PROOF_LOGS ??= path.join(path.dirname(OUT), "logs", path.basename(OUT, ".json"));
const NAME = flag("--name", "proof-run")!;
const HIDDEN_LONG = Number(flag("--hidden-long", "330"));
const IDLE_MS = Number(process.env.PROOF_IDLE_S ?? 60) * 1000;
const HZ = Number(process.env.STELLA_VERIFY_HZ ?? "120");
const FIX = path.join(import.meta.dir, "fixtures");
const log = (...a: unknown[]) => console.error(`[proof ${arm.label} ${new Date().toISOString().slice(11, 19)}]`, ...a);

const GPU_ENV: Record<string, string> = process.platform === "linux" ? {
  STELLA_VERIFY_HZ: String(HZ),
  STELLA_RUNE_WLR_RENDERER: process.env.STELLA_RUNE_WLR_RENDERER ?? "vulkan",
  STELLA_RUNE_WLR_DRM: process.env.STELLA_RUNE_WLR_DRM ?? "/dev/dri/renderD128",
  ...(existsSync("/usr/share/vulkan/icd.d/nvidia_icd.json") ? { STELLA_RUNE_VK_ICD: "/usr/share/vulkan/icd.d/nvidia_icd.json" } : {}),
} : {};
const ENV = { ...GPU_ENV, STELLA_RUNE_TRACE: "1", RUNE_IDLE_TRACE: "1" };

const result: any = { arm, label: arm.label, name: NAME, suites: [...suites], at: new Date().toISOString(), machine: machine(), head: gitHead(arm.checkout), hz: HZ, errors: [] as string[] };
const save = () => { mkdirSync(path.dirname(OUT), { recursive: true }); writeFileSync(OUT, JSON.stringify(result, null, 1)); };
let live: string | null = null;
const stopLive = () => { if (live) { session(arm, live, ["stop"], { allowFail: true, env: ENV }); live = null; } };
process.on("SIGINT", () => { stopLive(); process.exit(130); });
process.on("SIGTERM", () => { stopLive(); process.exit(143); });

const start = (name: string, account: "signed-in" | "signed-out", extra: string[] = [], keep = false) => {
  live = name;
  const out = session(arm, name, ["start", ...(account === "signed-out" ? ["--account", "signed-out"] : []), "--claude-login", "host", ...engineArgs(arm), ...(keep ? ["--keep-data"] : []), ...extra], { env: ENV });
  const j = JSON.parse(out.slice(out.indexOf("{")));
  return j;
};

const exeKinds = (c: Control) => {
  const procs = appProcs(c.rec.pids.engine!, false).filter((p) => p.role !== "jail");
  const kind = (raw: string) => { const cmd = raw.replaceAll("\\", "/"); return /runtime-aot\/worker-/.test(cmd) ? "aot" : /runtime-bytecode/.test(cmd) ? "bytecode" : /runtime\/worker\/entry/.test(cmd) ? "source" : /host\/main\.tsx/.test(cmd) ? "bun" : "other"; };
  const host = procs.find((p) => p.role === "host"), rt = procs.find((p) => p.role === "runtime");
  return { host: host ? kind(host.cmd) : "in-engine", runtime: rt ? kind(rt.cmd) : "asleep", engine: ((cmd?: string) => cmd && (cmd.match(/^"([^"]+)"/)?.[1] ?? cmd.split(" ")[0]))(procs.find((p) => p.role === "engine")?.cmd), procs: procs.map((p) => `${p.role}:${p.cmd.slice(0, 120)}`) };
};

const composer = (c: Control) => c.waitFor((e) => e.role === "textbox" && /^composer-input/.test(e.key ?? ""), 30_000);
const quiet = async (c: Control, maxS = 40) => { const t = Date.now(); for (let i = 0; i < maxS; i++) { await c.req("recStart", { label: "settle" }); await sleep(1000); const r = await c.req("recStop"); if ((r.frames ?? 0) < 4) break; } return Date.now() - t; };
const gpuMem = async (c: Control) => c.req("gpuMemory").then((g: any) => ({ texture_mb: r1(g.texture_mb), buffer_mb: r1(g.buffer_mb) })).catch(() => null);
// passive: read the processes only; the engine's gpuMemory request counts as activity and would wake a landed or frozen window.
const sample = async (c: Control, tag: string, passive = false) => { const idleS = Math.round((Date.now() - activity.at) / 1000); const s: any = sampleMemory(c.rec.pids.engine!, tag); s.idleS = idleS; s.gpu = passive ? null : await gpuMem(c); s.machine = pressure(); log(`${tag} (idle ${idleS} s): total ${s.total} MB (Pss+SwapPss)`, Object.entries(s.byRole).map(([k, v]: any) => `${k} ${v.total}`).join(", ")); return s; };

const append = (c: Control, conv: string, events: { type: string; text: string }[]) => c.evalHost(`
  const svc = main.services.localChatHistoryService; const ev = ${JSON.stringify(events)};
  for (const e of ev) svc.appendEvent({ conversationId: ${JSON.stringify(conv)}, type: e.type, payload: { text: e.text } });
  return ev.length;`);
const defaultConv = (c: Control) => c.evalHost(`return await api.localChat.getOrCreateDefaultConversationId();`) as Promise<string>;
const hasText = (c: Control, re: RegExp, ms = 20_000) => c.waitFor((e) => re.test(`${e.text ?? ""} ${e.label ?? ""}`), ms, 60);

const md = (i: number) => [
  `## Section ${i}: notes on the design`,
  "",
  `Paragraph ${i} explains **why** the *layout* holds, with \`inline code\`, a [link](https://example.com/${i}) and a footnote-like aside.`,
  "",
  "| Column | Value | Notes |", "| --- | ---: | --- |", ...Array.from({ length: 4 }, (_, k) => `| row ${k} | ${(i * 7 + k) % 97} | item ${k} of ${i} |`),
  "",
  "```ts", `export function step${i}(x: number) {`, `  return x * ${i} + ${i % 5};`, "}", "```",
  "",
  ...Array.from({ length: 4 }, (_, k) => `- point ${k + 1} of section ${i}: keep the frame budget`),
  "",
  `1. first\n2. second\n3. third (${i})`,
].join("\n");
const viewMsg = (title: string, file: string, lead: string) => `${lead}\n\n\`\`\`view title="${title}"\n${readFileSync(path.join(FIX, file), "utf8")}\n\`\`\`\n`;

// Idle on today's builds is more than one moment: Rune lands a shown window's loops after 30 s and may hold its last frame
// without the GPU 120 s later (needs the window unfocused, pointer outside); the Host VM may hibernate (STELLA_HOST_HIBERNATE);
// the Runtime worker sleeps. Every sample says which of those it actually found, from host.log and the process list.
const SETTLED_S = Number(process.env.PROOF_SETTLED_S ?? (process.platform === "win32" ? 0 : 330));
const DEEP_WAIT_S = Number(process.env.PROOF_DEEP_WAIT_S ?? 300);
const expectHibernate = () => arm.env?.STELLA_HOST_HIBERNATE === "1" || process.env.PROOF_EXPECT_HIBERNATE === "1";
const hostLog = (c: Control) => { try { return readFileSync(path.join(c.rec.runDir, "host.log"), "utf8"); } catch { return ""; } };
const hibernations = (c: Control) => { const t = hostLog(c); return { slept: (t.match(/\] VM generation \d+ hibernated/g) ?? []).length, woke: (t.match(/waking the hibernated host/g) ?? []).length }; };
const idleState = (c: Control) => {
  const t = hostLog(c);
  const window = [...t.matchAll(/rune-idle: idle \w+[^\n]*?--> (\w+)/g)].at(-1)?.[1] ?? null;
  const h = hibernations(c);
  const procs = appProcs(c.rec.pids.engine!, false);
  const held = h.slept > h.woke ? null : ([...t.matchAll(/\[hibernate\] held: [^\n]*/g)].at(-1)?.[0] ?? null);
  return { window, hostHibernated: h.slept > h.woke, hibernations: h.slept, worker: procs.some((p) => p.role === "runtime") ? "awake" : "asleep", host: procs.some((p) => p.role === "host") ? "process" : "in-engine", ...(held ? { held: held.slice(0, 200) } : {}) };
};
const swaymsg = (c: Control, ...a: string[]) => {
  const wl = path.join(c.rec.runDir, "wl");
  const sock = existsSync(wl) ? readdirSync(wl).find((f) => /^sway-ipc\..*\.sock$/.test(f)) : undefined;
  if (!sock) return false;
  const sway = path.join(os.homedir(), ".cache/stella-verify/sway/usr");
  return spawnSync(path.join(sway, "bin/swaymsg"), a, { env: { ...process.env, SWAYSOCK: path.join(wl, sock), WAYLAND_DISPLAY: path.join(wl, "wayland-1"), LD_LIBRARY_PATH: path.join(sway, "lib") }, encoding: "utf8" }).status === 0;
};
// Rune freezes and the Host hibernates only for a window that is unfocused with the pointer outside it: on Linux a second
// headless output takes focus with a dummy client and the cursor moves there. macOS/Windows: the operator makes another
// app frontmost and moves the pointer away through PROOF_AWAY_CMD (see the platform brief).
const swayTree = (c: Control) => {
  const wl = path.join(c.rec.runDir, "wl");
  const sock = existsSync(wl) ? readdirSync(wl).find((f) => /^sway-ipc\..*\.sock$/.test(f)) : undefined;
  if (!sock) return null;
  const sway = path.join(os.homedir(), ".cache/stella-verify/sway/usr");
  const r = spawnSync(path.join(sway, "bin/swaymsg"), ["-r", "-t", "get_tree"], { env: { ...process.env, SWAYSOCK: path.join(wl, sock), LD_LIBRARY_PATH: path.join(sway, "lib") }, encoding: "utf8" });
  const out: any[] = [];
  const walk = (n: any, output: string) => { const o = n.type === "output" ? n.name : output; if ((n.type === "con" || n.type === "floating_con") && (n.app_id || n.name) && !(n.nodes?.length)) out.push({ output: o, app: n.app_id ?? n.window_properties?.class, name: n.name, rect: n.rect, focused: n.focused, visible: n.visible }); for (const k of [...(n.nodes ?? []), ...(n.floating_nodes ?? [])]) walk(k, o); };
  try { walk(JSON.parse(r.stdout), ""); } catch { return r.stderr; }
  return out;
};
const awayReady = new Set<string>();
const swayGet = (c: Control, type: string): any => {
  const wl = path.join(c.rec.runDir, "wl");
  const sock = existsSync(wl) ? readdirSync(wl).find((f) => /^sway-ipc\..*\.sock$/.test(f)) : undefined;
  if (!sock) return null;
  const sway = path.join(os.homedir(), ".cache/stella-verify/sway/usr");
  const r = spawnSync(path.join(sway, "bin/swaymsg"), ["-r", "-t", type], { env: { ...process.env, SWAYSOCK: path.join(wl, sock), LD_LIBRARY_PATH: path.join(sway, "lib") }, encoding: "utf8" });
  try { return JSON.parse(r.stdout); } catch { return null; }
};
// Away = keyboard focus on a terminal on a second output and the pointer parked in the middle of that output, so
// Stella's window gets real leave events. Taps and keys from the test control reach Stella without the compositor's
// focus or pointer moving, so it is handed both first.
// A test-control tap moves the window's own pointer in and never out (only a real pointer leaving the surface does), so
// every away ends with the control's own leave.
const away = async (c: Control) => {
  const ok = await awayOs(c);
  await c.input([{ type: "leave" }]).catch(() => undefined);
  return ok;
};
const awayOs = async (c: Control) => {
  if (process.platform !== "linux") return awayElsewhere();
  const stellaOut = () => (swayGet(c, "get_outputs") ?? []).find((o: any) => o.name === "HEADLESS-1") ?? (swayGet(c, "get_outputs") ?? [])[0];
  const otherOut = () => (swayGet(c, "get_outputs") ?? []).find((o: any) => o.active && o.name !== stellaOut()?.name);
  if (!awayReady.has(c.rec.runDir)) {
    if (!otherOut()) swaymsg(c, "create_output");
    swaymsg(c, "exec", "foot -a proof-away sleep 100000");
    for (let t = Date.now(); Date.now() - t < 10_000 && !JSON.stringify(swayGet(c, "get_tree") ?? {}).includes('"proof-away"'); ) await sleep(200);
    awayReady.add(c.rec.runDir);
  }
  const home = stellaOut(), there = otherOut();
  if (!home || !there) { log(`away: outputs ${JSON.stringify((swayGet(c, "get_outputs") ?? []).map((o: any) => o.name))}`); return false; }
  swaymsg(c, '[app_id="proof-away"]', "move", "container", "to", "output", there.name);
  const mid = (o: any) => [String(Math.round(o.rect.x + o.rect.width / 2)), String(Math.round(o.rect.y + o.rect.height / 2))];
  swaymsg(c, "focus", "output", home.name);
  swaymsg(c, "seat", "-", "cursor", "set", ...mid(home));
  await sleep(300);
  const ok = swaymsg(c, '[app_id="proof-away"]', "focus");
  swaymsg(c, "seat", "-", "cursor", "set", ...mid(there));
  activity.at = Date.now();
  return ok;
};
const stateSample = async (c: Control, tag: string) => { const s = await sample(c, tag, true); s.state = idleState(c); log(`${tag} state ${JSON.stringify(s.state)}`); return s; };
const bootPeak = async (c: Control, ms = 25_000) => { let peak: any = null; const t = Date.now(); while (Date.now() - t < ms) { const s: any = sampleMemory(c.rec.pids.engine!, "boot"); if (!peak || s.total > peak.total) { peak = s; peak.atMs = Date.now() - t; } await sleep(1000); } return peak; };
// Visible idle at 60 s, settled (after land + freeze), then deep idle (+60 / +300 s after the Host VM hibernated) where the arm hibernates.
const hibernation: { wait_s?: number; after_away_s?: number } = {};
const idlePhases = async (c: Control, prefix: string, phases: any) => {
  const tAway = Date.now();
  const awayOk = await away(c);
  const h0 = hibernations(c);
  let tHib: number | null = null;
  const wait = async (until: number) => { while (Date.now() < until) { if (tHib === null && hibernations(c).slept > h0.slept) tHib = Date.now(); await sleep(Math.min(1000, Math.max(0, until - Date.now()))); } };
  const stamp = (x: any) => { if (tHib !== null) x.sinceHibernateS = Math.round((Date.now() - tHib) / 1000); x.sinceAwayS = Math.round((Date.now() - tAway) / 1000); return x; };
  await wait(tAway + IDLE_MS);
  phases.idle_visible = stamp(await stateSample(c, `${prefix}idle_visible`));
  phases.idle_visible.away = awayOk;
  if (SETTLED_S > IDLE_MS / 1000) { await wait(tAway + SETTLED_S * 1000); phases.idle_settled = stamp(await stateSample(c, `${prefix}idle_settled`)); }
  if (!expectHibernate() && tHib === null) return;
  const t = Date.now();
  while (tHib === null && Date.now() - t < DEEP_WAIT_S * 1000) await wait(Date.now() + 1000);
  hibernation.wait_s = Math.round((Date.now() - t) / 1000);
  if (tHib === null || !idleState(c).hostHibernated) { log(`${prefix}no hibernation within ${DEEP_WAIT_S} s`, (hostLog(c).match(/\[hibernate\] held: [^\n]*/g) ?? []).at(-1) ?? ""); return; }
  hibernation.after_away_s = Math.round((tHib - tAway) / 1000);
  await wait(Math.max(Date.now(), tHib + 60_000));
  phases.deep_60s = stamp(await stateSample(c, `${prefix}deep_60s`));
  await wait(Math.max(Date.now(), tHib + 300_000));
  phases.deep_300s = stamp(await stateSample(c, `${prefix}deep_300s`));
};
async function idleSignedIn() {
  const name = `${NAME}-si`;
  start(name, "signed-in");
  const c = control(name);
  // macOS/Windows: unfocus right after the copy is up, before Rune's landing mark (~20 s), so its one freeze attempt never meets an attended window.
  if (process.platform !== "linux") await away(c);
  try {
    const phases: any = { boot_peak: await bootPeak(c) };
    await composer(c);
    const settledMs = await quiet(c);
    const signedIn = !(await c.waitFor((e) => e.key === "shell-topbar-account-signin", 3000));
    if (!signedIn) log("the signed-in copy shows Sign in");
    await idlePhases(c, "signed_in_", phases);
    const tHide = Date.now();
    await c.evalHost(`windows.all()[0].close(); return true;`);
    await sleep(IDLE_MS - (Date.now() - tHide));
    phases.hidden_60s = await stateSample(c, "signed_in_hidden_60s");
    result.memory_signed_in = { settledMs, signedIn, exe: exeKinds(c), phases, hibernation, ...(signedIn ? {} : { incomplete: ["signed out"] }) };
  } finally { stopLive(); }
}
async function memory() {
  const name = `${NAME}-mo`;
  start(name, "signed-out");
  const c = control(name);
  // macOS/Windows: unfocus right after the copy is up, before Rune's landing mark (~20 s), so its one freeze attempt never meets an attended window.
  if (process.platform !== "linux") await away(c);
  const fixDir = path.join(c.rec.dataDir, "proof-fixtures");
  mkdirSync(fixDir, { recursive: true });
  for (const f of ["blob", "preview"]) for (let i = 1; i <= (f === "blob" ? 12 : 10); i++) { const n = `${f}-${String(i).padStart(2, "0")}.png`; writeFileSync(path.join(fixDir, n), readFileSync(path.join(FIX, n))); }
  const jailed = await c.evalHost(`return main.state.stellaDataDirPath.replace(/[\\\\/]+$/, "") + "/proof-fixtures";`) as string;
  const phases: any = {};
  const marks: any = {};
  try {
    await composer(c);
    marks.exe = exeKinds(c);
    marks.settledMs = await quiet(c);
    await away(c);
    await sleep(IDLE_MS);
    phases.idle_visible = await stateSample(c, "idle_visible");

    const active: any[] = [];
    const t0 = Date.now();
    const chat = await defaultConv(c);
    const ev: { type: string; text: string }[] = [];
    for (let i = 0; i < 30; i++) { ev.push({ type: "user_message", text: `Question ${i}: how does part ${i} of the layout work?` }); ev.push({ type: "assistant_message", text: md(i) }); }
    await append(c, chat, ev);
    marks.chat60 = !!(await hasText(c, /Section 29/));
    const scroll = (await c.find((e) => /^chat-scroll/.test(e.key ?? "")))?.key;
    if (scroll) { await c.req("scrollTo", { target: scroll, y: 0, spring: 0 }); await sleep(800); await c.req("scrollTo", { target: scroll, y: "end", spring: 0 }); await sleep(800); }
    active.push(await sample(c, "active_chat60"));

    const link = (f: string) => `- [${f}](<${jailed}/${f}>)`;
    const nm = (p: string, i: number) => `${p}-${String(i).padStart(2, "0")}.png`;
    const countLabel = async (re: RegExp) => (await c.elements()).filter((e) => re.test(e.label ?? "")).length;
    await append(c, chat, [{ type: "user_message", text: "Show me the twelve tiles." }, { type: "assistant_message", text: ["Here they are:", "", ...Array.from({ length: 12 }, (_, i) => link(nm("blob", i + 1)))].join("\n") }]);
    if (scroll) await c.req("scrollTo", { target: scroll, y: "end", spring: 0 });
    for (let i = 0; i < 100 && (await countLabel(/^Open Blob/)) < 8; i++) await sleep(100);
    marks.blobs = await countLabel(/^Open Blob/);
    await sleep(2500);
    active.push(await sample(c, "active_blobs12"));
    if (scroll) { await c.req("scrollTo", { target: scroll, y: 0, spring: 0 }); await sleep(2500); }
    marks.blobsAfterFree = await countLabel(/^Open Blob/);
    active.push(await sample(c, "active_blobs_freed"));
    if (scroll) { await c.req("scrollTo", { target: scroll, y: "end", spring: 0 }); await sleep(800); }

    const previews = async (from: number, n: number) => {
      const cards = () => countLabel(/^Open Preview/);
      const had = await cards();
      await append(c, chat, [{ type: "assistant_message", text: ["Previews:", "", ...Array.from({ length: n }, (_, i) => link(nm("preview", from + i)))].join("\n") }]);
      if (scroll) await c.req("scrollTo", { target: scroll, y: "end", spring: 0 });
      for (let i = 0; i < 100 && (await cards()) < had + n; i++) await sleep(100);
      // Tiles still move while the list settles after the scroll (seen on macOS at 60 Hz): read them from a settled layout.
      await sleep(1500);
      const last = (await c.elements()).filter((e) => /^Open Preview/.test(e.label ?? "")).sort((x, y) => x.rect[1] - y.rect[1] || x.rect[0] - y.rect[0]).at(-1);
      if (!last) return 0;
      await c.tap(last);
      const key = (k: number) => `media-image-${jailed}/${nm("preview", from + k)}`.replaceAll("\\", "/");
      const is = (k: number) => (e: { key: string | null }) => e.key?.replaceAll("\\", "/") === key(k);
      // If the viewer still opened on another image of the message, step it forward to the last one.
      await c.waitFor((e) => /^media-image-/.test(e.key ?? ""), 5000);
      for (let t = 0; t < n + 2 && !(await c.find(is(n - 1))); t++) {
        const next = await c.find((e) => e.key === "file-viewer-docked-edge-next");
        if (!next) break;
        await c.tap(next);
        await c.waitFor(is(n - 1), 1500);
      }
      let opened = 0;
      for (let k = n - 1; k >= 0; k--) {
        // A "previous" tap while the slide is still settling can be dropped (seen on macOS at 60 Hz), which left
        // every later wait one image behind: tap again until this image is on screen.
        let shown = k === n - 1 ? await c.waitFor(is(k), 5000) : await c.find(is(k));
        for (let t = 0; k < n - 1 && !shown && t < 3; t++) {
          const prev = await c.waitFor((e) => e.key === "file-viewer-docked-edge-previous", 5000);
          if (prev) await c.tap(prev);
          shown = await c.waitFor(is(k), 2500);
        }
        if (shown) opened++;
        await sleep(600);
      }
      return opened;
    };
    const closeViewer = async () => { for (let i = 0; i < 6; i++) { const x = await c.find((e) => e.key === "file-viewer-docked-close"); if (!x) break; await c.tap(x); await sleep(500); } };
    marks.preview6 = await previews(1, 6);
    await sleep(1500);
    active.push(await sample(c, "active_preview6"));
    await closeViewer();
    marks.preview4 = await previews(7, 4);
    await sleep(1500);
    active.push(await sample(c, "active_preview10"));
    await closeViewer();

    await append(c, chat, [{ type: "user_message", text: "Show the live list." }, { type: "assistant_message", text: viewMsg("Live list", "tick60.view.tsx", "Here is the live list:") }]);
    if (scroll) await c.req("scrollTo", { target: scroll, y: "end", spring: 0 });
    marks.viewInline = !!(await hasText(c, /^Live \d+/, 30_000));
    await sleep(5000);
    active.push(await sample(c, "active_view"));
    marks.activeMs = Date.now() - t0;
    phases.active_samples = active;
    phases.active = active.reduce((x, y) => (y.total > x.total ? y : x));

    if (scroll) { await c.req("scrollTo", { target: scroll, y: 0, spring: 0 }); await sleep(800); }
    await quiet(c);
    await away(c);
    await sleep(IDLE_MS);
    phases.post_burst = await stateSample(c, "post_burst");

    const tHide = Date.now();
    await c.evalHost(`windows.all()[0].close(); return true;`);
    await sleep(IDLE_MS - (Date.now() - tHide));
    phases.hidden_60s = await stateSample(c, "hidden_60s");
    if (HIDDEN_LONG > 60) { await sleep(HIDDEN_LONG * 1000 - (Date.now() - tHide)); phases[`hidden_${HIDDEN_LONG}s`] = await stateSample(c, `hidden_${HIDDEN_LONG}s`); }
    const tShow = await c.evalHost(`const t = Date.now(); main.state.windowManager.showWindow(); return t;`);
    marks.reopenedRows = !!(await hasText(c, /Section \d+/, 10_000));
    marks.reopenMs = Date.now() - tShow;
    const incomplete = [...(result.memory_signed_in?.incomplete ?? []), !marks.chat60 && "chat60", !(marks.blobs >= 8) && "blobs", marks.preview6 !== 6 && "preview6", marks.preview4 !== 4 && "preview4", !marks.viewInline && "viewInline", !marks.reopenedRows && "reopen", ...[...Object.entries(phases), ...Object.entries(result.memory_signed_in?.phases ?? {}).map(([k, v]) => [`si_${k}`, v])].flatMap(([k, v]: [string, any]) => (Array.isArray(v) ? v : [v]).some((x: any) => !(x?.total > 0)) ? [`${k} 0 MB`] : [])].filter(Boolean);
    result.memory = { exe: marks.exe, marks, phases, ...(incomplete.length ? { incomplete } : {}) };
  } finally { stopLive(); }
}
// ------------------------------------------------------------------ timing
// A gap this long means nothing asked for a frame (idle between animations), not a missed vsync.
const IDLE_GAP_MS = 50;
const recFrames = (rec: any, hz: number) => {
  const list: number[][] = Array.isArray(rec?.frame_list) ? rec.frame_list : [];
  const all = list.slice(1).map((f, i) => f[0]! - list[i]![0]!);
  const period = 1000 / hz;
  const gaps = all.filter((g) => g < IDLE_GAP_MS);
  const missed = gaps.reduce((s, g) => s + Math.max(0, Math.round(g / period) - 1), 0);
  const cadence = period * Math.max(1, Math.round((pct(gaps, 50) ?? period) / period));
  const dropped = gaps.reduce((s, g) => s + Math.max(0, Math.round(g / cadence) - 1), 0);
  const cpu = list.map((f) => (f[1] ?? 0) + (f[2] ?? 0));
  return { idle_gaps: all.length - gaps.length, frames: rec?.frames ?? list.length, fps: r1(rec?.fps), interval_p50: r2(pct(gaps, 50)), interval_p95: r2(pct(gaps, 95)), interval_max: r2(pct(gaps, 100)), missed_vsyncs: missed, cadence_ms: r2(cadence), dropped, frame_cpu_p50: r2(pct(cpu, 50)), frame_cpu_p95: r2(pct(cpu, 95)), frame_cpu_max: r2(pct(cpu, 100)), process_cpu_ms: r1(rec?.process_cpu_ms) };
};
const BENCH = process.platform !== "win32" && !process.env.SWARM_BENCH_LEASE && !!Bun.which("swarm-bench");
const BENCH_RUN = BENCH && ((h) => /swarm-bench run\b/.test(h.stdout.toString() + h.stderr.toString()))(Bun.spawnSync(["swarm-bench", "--help"])) ? ["run", "--"] : ["--"];
let benchDepth = 0;
const bench = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
  if (!BENCH || benchDepth) return fn();
  const t0 = Date.now();
  // swarm-bench takes `run --` on macOS and `--` on Linux, and on macOS feeds its own Python through stdin, so the held
  // command waits for a release file (and gives the slot back if this process dies).
  const release = path.join(os.tmpdir(), `proof-bench-${process.pid}-${Date.now()}`);
  const holder = Bun.spawn(["swarm-bench", ...BENCH_RUN, "sh", "-c", 'echo held; while [ ! -e "$1" ] && kill -0 "$2" 2>/dev/null; do sleep 0.1; done; rm -f "$1"', `proof ${NAME} ${label}`, release, String(process.pid)], { stdout: "pipe", stderr: "ignore" });
  const reader = holder.stdout.getReader();
  for (let got = ""; !got.includes("held"); ) { const { value, done } = await reader.read(); if (done) throw new Error("swarm-bench ended before granting the slot"); got += new TextDecoder().decode(value); }
  if (Date.now() - t0 > 2000) log(`${label}: waited ${Math.round((Date.now() - t0) / 1000)} s for swarm-bench`);
  benchDepth++;
  const load1 = os.loadavg()[0];
  try { return await fn(); } finally { benchDepth--; (result.benchLoads ??= []).push({ label, load1: r2(load1), load1After: r2(os.loadavg()[0]) }); writeFileSync(release, ""); await holder.exited; }
};
const recorded = async (c: Control, label: string, during: () => Promise<unknown>) => bench(label, async () => {
  const before = cpuByRole(c.rec.pids.engine!);
  const t0 = Date.now();
  await c.req("recStart", { label });
  let extra: unknown;
  try { extra = await during(); } catch (e) { extra = { error: String(e) }; }
  const rec = await c.req("recStop", { frames: true });
  const cpu = cpuDelta(before, cpuByRole(c.rec.pids.engine!), Date.now() - t0);
  const out = { ...recFrames(rec, HZ), cpu_pct: cpu, ms: Date.now() - t0, ...(extra && typeof extra === "object" ? { extra } : {}) };
  log(`${label}: ${out.frames} frames p50 ${out.interval_p50} p95 ${out.interval_p95} max ${out.interval_max} missed ${out.missed_vsyncs} cpu p95 ${out.frame_cpu_p95}`);
  return out;
});

async function launch(name: string) {
  const runs: any[] = [];
  for (let i = 0; i < 3; i++) {
    await bench(`launch ${i + 1}`, async () => {
    const graph = graphStatus(control(name));
    if (graph?.misses) log(`launch ${i + 1}: boot graph misses`, graph.lines.join("; "));
    const before = readMetrics(name).length;
    const tCmd = Date.now();
    session(arm, name, ["restart"], { env: ENV });
    const c = control(name);
    let fcf: any;
    for (let k = 0; k < 400 && !fcf; k++) { fcf = readMetrics(name).slice(before).find((m) => m.metric === "first_content_frame"); if (!fcf) await sleep(25); }
    const box = await composer(c);
    const spawnAt = fcf ? fcf.at - fcf.since_spawn_ms : NaN;
    const tr: any[] = ((await c.get("/trace").catch(() => ({ rows: [] }))) as any).rows ?? [];
    const ms = readMetrics(name).slice(before);
    const frameOfGen = (gen?: number) => gen == null ? undefined : ms.find((m) => (m.metric === "commit" || m.metric === "hot_swap") && m.gen >= gen)?.frame_at;
    const mountGen = (re: string) => tr.find((r) => r[0] === "mount" && r[1] === re)?.[4];
    let keyAt: number | undefined;
    if (box) {
      await c.tap(box);
      for (let k = 0; k < 120 && keyAt == null; k++) { await c.input([{ type: "type", text: "x" }]); await sleep(25); keyAt = readMetrics(name).slice(before).find((m) => m.event === "input")?.frame_at; }
      await c.input([{ type: "key", name: "a", ctrl: true }, { type: "key", name: "Backspace" }]);
    }
    const ui = frameOfGen(mountGen("^composer-input:"));
    runs.push({ graph, firstContentFrame: r1(fcf?.since_spawn_ms), uiReady: ui ? r1(ui - spawnAt) : null, keyAccepted: keyAt ? r1(keyAt - spawnAt) : null, startCommandMs: Date.now() - tCmd });
    log(`launch ${i + 1}`, JSON.stringify(runs.at(-1)));
    });
    await quiet(control(name), 20);
  }
  const c = control(name);
  const warm: any[] = [];
  for (let i = 0; i < 3; i++) {
    await c.evalHost(`windows.all()[0].close(); return true;`);
    await sleep(5000);
    const { rec, tShow } = await bench(`reopen ${i + 1}`, async () => {
      await c.req("recStart", { label: "reopen" });
      const tShow = await c.evalHost(`const t = Date.now(); main.state.windowManager.showWindow(); return t;`);
      await sleep(1500);
      return { rec: await c.req("recStop", { frames: true }), tShow };
    });
    const first = rec?.frame_list?.[0]?.[0];
    warm.push({ firstFrame: first ? r1(first - tShow) : null, frames: rec?.frames });
    await sleep(1500);
  }
  const keys = ["firstContentFrame", "uiReady", "keyAccepted"];
  result.launch = { cold: { median: Object.fromEntries(keys.map((k) => [k, r1(median(runs.map((r) => r[k])))])), runs }, warm: { median: { firstFrame: r1(median(warm.map((w) => w.firstFrame))) }, runs: warm } };
}

async function hotswap(name: string, n = 10) {
  const c = control(name);
  const file = path.join(arm.checkout, "packages/desktop-rune/ui/features/welcome/StarterChips.tsx");
  const base = readFileSync(file, "utf8");
  const st = statSync(file);
  const anchor = "                {label}\n";
  if (!base.includes(anchor)) { result.hotswap = { error: "anchor not found" }; return; }
  await c.waitFor((e) => /^starter-chip-/.test(e.key ?? ""), 15_000);
  const rows: any[] = [];
  try {
    for (let i = 0; i < n; i++) {
      await bench(`hotswap ${i}`, async () => {
      const mark = `hs${Date.now() % 100000}x${i}`;
      const before = readMetrics(name).length;
      const wrote = Date.now();
      writeFileSync(file, base.replace(anchor, `${anchor}                {" ${mark}"}\n`));
      const el = await c.waitFor((e) => `${e.text ?? ""}${e.label ?? ""}`.includes(mark), 15_000, 5);
      const seenAt = Date.now();
      await sleep(300);
      const m = readMetrics(name).slice(before).find((x) => x.metric === "hot_swap");
      rows.push({ i, elementMs: el ? seenAt - wrote : null, frameMs: m ? r1(m.frame_at - wrote) : null, swapT0ToFrame: r1(m?.t0_to_frame_ms) });
      log(`swap ${i}`, JSON.stringify(rows.at(-1)));
      });
      await sleep(700);
    }
  } finally {
    writeFileSync(file, base);
    utimesSync(file, st.atime, st.mtime);
  }
  const steady = rows.slice(1);
  result.hotswap = { first: rows[0], median: { elementMs: r1(median(steady.map((r) => r.elementMs))), frameMs: r1(median(steady.map((r) => r.frameMs))) }, p90: { elementMs: r1(pct(steady.map((r) => r.elementMs).filter((x) => x != null), 90)) }, runs: rows };
}

async function frames(name: string) {
  const c = control(name);
  const out: any = {};
  const conv = await defaultConv(c);
  const t0 = Date.now();
  for (let b = 0; b < 20; b++) {
    const ev: { type: string; text: string }[] = [];
    for (let i = 0; i < 250; i++) { const k = b * 250 + i; ev.push({ type: "user_message", text: `Message ${k * 2}: a short question about item ${k}?` }); ev.push({ type: "assistant_message", text: k % 5 === 0 ? md(k) : `Answer ${k * 2 + 1}: item ${k} is **fine**, see \`step${k}\` and the list:\n\n- one\n- two` }); }
    await append(c, conv, ev);
  }
  out.seed10kMs = Date.now() - t0;
  out.seeded = !!(await hasText(c, /Answer 9999/, 60_000));
  await quiet(c);
  const scroll = (await c.find((e) => /^chat-scroll/.test(e.key ?? "")))?.key;
  if (scroll) {
    for (const k of [1, 2]) {
      await c.req("scrollTo", { target: scroll, y: "end", spring: 0 }); await sleep(800);
      out[`scroll10k_${k}`] = await recorded(c, `scroll10k_${k}`, async () => { await c.req("scrollRun", { target: scroll, speed: 2400, dur: 3.5 }); await sleep(4000); });
    }
    await c.req("scrollTo", { target: scroll, y: "end", spring: 0 }); await sleep(800);
  }
  for (const [nm, keys] of [["models", ["work-models-button"]], ["account", ["shell-settings-menu-trigger", "shell-topbar-account-settings-trigger"]]] as const) {
    const el = await c.find((e) => (keys as readonly string[]).includes(e.key ?? ""));
    if (!el) { out[`${nm}_open`] = { skipped: `no ${keys.join("/")}` }; continue; }
    out[`${nm}_open`] = await recorded(c, `${nm}_open`, async () => { await c.tap(el); await sleep(1200); });
    out[`${nm}_close`] = await recorded(c, `${nm}_close`, async () => { await c.input([{ type: "key", name: "Escape" }]); await sleep(1200); });
    await sleep(500);
  }
  await append(c, conv, [{ type: "user_message", text: "Show the tick view." }, { type: "assistant_message", text: viewMsg("Tick 500", "tick500.view.tsx", "Here it is:") }]);
  if (scroll) await c.req("scrollTo", { target: scroll, y: "end", spring: 0 });
  const card = await hasText(c, /^Tick \d+ /, 30_000);
  if (card) {
    await sleep(2500);
    if (scroll) await c.req("scrollTo", { target: scroll, y: "end", spring: 0 });
    await sleep(1500);
    out.view_tick = await recorded(c, "view_tick", async () => { await sleep(4000); return { surface: "inline card" }; });
  } else out.view_tick = { error: "no Tick card" };
  const box = await composer(c);
  if (box) {
    await c.tap(box);
    await c.input([{ type: "paste", text: "Write a detailed markdown guide (about 700 words) to brewing pour-over coffee: an intro paragraph, a table of 6 grind sizes, three fenced code blocks of pseudo-code timers, bulleted tips and a numbered recipe. Answer directly in the chat, with no tools and no files." }]);
    await sleep(300);
    const mdRows = async () => (await c.elements()).filter((e) => /^md:assistant/.test(e.key ?? "")).map((e) => e.key);
    const had = new Set(await mdRows());
    await bench("stream", async () => {
    const ts = Date.now();
    await c.input([{ type: "key", name: "Enter" }]);
    let began = 0;
    while (!began && Date.now() - ts < 120_000) { await sleep(100); if ((await mdRows()).some((k) => !had.has(k))) began = Date.now(); }
    out.reply_wait_ms = began ? began - ts : null;
    if (began) out.stream = await recorded(c, "stream", async () => {
      let last = -1, quietSince = Date.now();
      while (Date.now() - began < 30_000) {
        await sleep(200);
        const n = (await c.elements()).reduce((s, e) => s + (e.text ?? "").length + e.rect[3], 0);
        if (n !== last) { last = n; quietSince = Date.now(); }
        if (Date.now() - quietSince > 3000) break;
      }
      return { renderMs: Date.now() - began - 3000 };
    });
    else out.stream = { error: "no reply row" };
    });
  }
  result.frames = out;
}
const vmArm = () => !!arm.env?.STELLA_JS_HOST && arm.env.STELLA_JS_HOST !== "bun";
// Boot-graph snapshots must hit or launch numbers include a rebuild (seen in jailed copies before c39c4db8a5).
const graphStatus = (c: Control) => {
  if (!vmArm()) return null;
  const exe = exeKinds(c).engine;
  if (!exe) return null;
  const r = spawnSync(exe, ["--graph-status", path.join(arm.checkout, "packages/desktop-rune")], { env: { ...process.env, ...arm.env }, encoding: "utf8", timeout: 60_000 });
  const lines = `${r.stdout ?? ""}`.trim().split("\n").filter(Boolean);
  return { lines, misses: lines.filter((l) => /: miss/.test(l)).length, exit: r.status };
};
async function hostSwap(name: string, n = 5) {
  if (!vmArm()) return;
  const port = [...readFileSync(path.join(readRun(name).runDir, "host.log"), "utf8").matchAll(/\[ui\] bench control on 127\.0\.0\.1:(\d+)/g)].at(-1)?.[1];
  if (!port) { result.hostSwap = { error: "no bench control port in host.log" }; return; }
  const res: any = await bench("host_swap", async () => (await fetch(`http://127.0.0.1:${port}/host-swap?n=${n}&reason=proof`, { signal: AbortSignal.timeout(300_000) })).json());
  const ms = (res?.results ?? []).filter((x: any) => x.ok).map((x: any) => x.swapMs);
  result.hostSwap = { median: { swapMs: r1(median(ms)) }, runs: res?.results };
  log("host swap", JSON.stringify(result.hostSwap.median));
}
// Wake: a stand-in copy left alone until its Runtime worker sleeps (and its Host VM hibernates where the arm does), then
// one message: send -> reply drawn, worker back, and the UI's takeover of its windows (host.log).
async function wakeSuite(cycles = Number(process.env.PROOF_WAKE_CYCLES ?? 2)) {
  const name = `${NAME}-wk`;
  const script = path.join(path.dirname(OUT), `stand-in-wake-${NAME}.json`);
  writeFileSync(script, JSON.stringify({ rules: [{ when: "proof wake", steps: [{ text: "Proof wake reply." }] }], fallback: "ok" }));
  live = name;
  session(arm, name, ["start", "--ai", "stand-in", "--stand-in", script, ...engineArgs(arm)], { env: ENV });
  const c = control(name);
  // macOS/Windows: unfocus right after the copy is up, before Rune's landing mark (~20 s), so its one freeze attempt never meets an attended window.
  if (process.platform !== "linux") await away(c);
  const rows: any[] = [];
  try {
    const box = await composer(c);
    await quiet(c);
    for (let i = 0; i < cycles; i++) {
      await away(c);
      if (process.env.PROOF_DEBUG_TREE) log(`cycle ${i + 1} after away: ${JSON.stringify(swayTree(c))} outputs ${JSON.stringify((swayGet(c, "get_outputs") ?? []).map((o: any) => ({ n: o.name, r: o.rect, f: o.focused })))} seats ${JSON.stringify((swayGet(c, "get_seats") ?? []).map((x: any) => x.focus))}`);
      const t = Date.now();
      const h0 = hibernations(c).slept;
      const done = () => { const st = idleState(c); return st.worker === "asleep" && (!expectHibernate() || hibernations(c).slept > h0 && st.hostHibernated); };
      while (!done() && Date.now() - t < DEEP_WAIT_S * 1000 + 120_000) await sleep(1000);
      const before = idleState(c);
      const logAt = hostLog(c).length;
      const row: any = await bench(`wake ${i + 1}`, async () => {
        const t0 = Date.now();
        if (box) await c.tap(box);
        await c.input([{ type: "paste", text: `proof wake ${i + 1}` }, { type: "key", name: "Enter" }]);
        let workerBackMs: number | null = null, replyMs: number | null = null;
        while (Date.now() - t0 < 60_000 && replyMs == null) {
          if (workerBackMs == null && idleState(c).worker === "awake") workerBackMs = Date.now() - t0;
          if ((await c.elements().catch(() => [])).filter((e) => /Proof wake reply/.test(`${e.text ?? ""} ${e.label ?? ""}`)).length > i) replyMs = Date.now() - t0;
          else await sleep(25);
        }
        const seg = hostLog(c).slice(logAt);
        return { before, waitedS: Math.round((t0 - t) / 1000), replyMs, workerBackMs, takeoverMs: Number(/took over its windows (\d+) ms/.exec(seg)?.[1]) || null, woke: /waking the hibernated host \(([^)]*)\)/.exec(seg)?.[1] ?? null };
      });
      rows.push(row);
      if (process.env.PROOF_DEBUG_TREE) log(`wake ${i + 1} after reply: ${JSON.stringify(swayTree(c))}`);
      log(`wake ${i + 1}`, JSON.stringify(row));
      await sleep(3000);
    }
  } finally { stopLive(); }
  result.wake = { runs: rows, median: { replyMs: r1(median(rows.map((r) => r.replyMs))), workerBackMs: r1(median(rows.map((r) => r.workerBackMs))), takeoverMs: r1(median(rows.map((r) => r.takeoverMs))) } };
}

// PROOF_TIMING_PARTS=launch,hotswap,hostswap,frames,wake (default all) runs only those timing parts; a shortened run records which.
const TIMING_PARTS = process.env.PROOF_TIMING_PARTS?.trim() ? new Set(process.env.PROOF_TIMING_PARTS.split(",").map((s) => s.trim())) : null;
const part = (p: string) => !TIMING_PARTS || TIMING_PARTS.has(p);
async function hostSwapOnly() {
  const name = `${NAME}-hs`;
  start(name, "signed-out");
  try {
    const c = control(name);
    await composer(c);
    result.timing_exe = exeKinds(c);
    await quiet(c);
    await sleep(5000);
    try { await hostSwap(name); } catch (e) { result.errors.push(`host swap: ${e}`); log("host swap failed", e); }
  } finally { stopLive(); }
}
async function timing() {
  if (TIMING_PARTS) result.timing_parts = [...TIMING_PARTS];
  const name = `${NAME}-tm`;
  start(name, "signed-out");
  try {
    const c = control(name);
    await composer(c);
    result.timing_exe = exeKinds(c);
    await quiet(c);
    await sleep(5000);
    if (part("launch")) try { await launch(name); } catch (e) { result.errors.push(`launch: ${e}`); log("launch failed", e); }
    if (part("hotswap")) try { await hotswap(name); } catch (e) { result.errors.push(`hotswap: ${e}`); log("hotswap failed", e); }
    if (part("hostswap")) try { await hostSwap(name); } catch (e) { result.errors.push(`host swap: ${e}`); log("host swap failed", e); }
    if (part("frames")) try { await frames(name); } catch (e) { result.errors.push(`frames: ${e}`); log("frames failed", e); }
  } finally { stopLive(); }
}

try {
  if (suites.has("memory")) {
    try { await idleSignedIn(); } catch (e) { result.errors.push(`signed-in idle: ${e}`); log("signed-in idle failed", e); result.memory_signed_in = { ...result.memory_signed_in, incomplete: ["signed-in step failed"] }; }
    save();
    try { await memory(); } catch (e) { result.errors.push(`memory: ${e}`); log("memory failed", e); }
    if (!result.memory || result.errors.some((x: string) => x.startsWith("memory:"))) result.memory = { ...result.memory, incomplete: [...(result.memory?.incomplete ?? []), ...(result.memory_signed_in?.incomplete ?? []), "memory step failed"] };
    else if (result.memory_signed_in?.incomplete && !result.memory.incomplete) result.memory.incomplete = result.memory_signed_in.incomplete;
    save();
  }
  if (suites.has("timing")) { await timing(); save(); }
  if (suites.has("hostswap")) { await hostSwapOnly(); save(); }
  if (suites.has("wake") || (suites.has("timing") && expectHibernate() && part("wake"))) { try { await wakeSuite(); } catch (e) { result.errors.push(`wake: ${e}`); log("wake failed", e); } save(); }
} finally {
  stopLive();
  result.finishedAt = new Date().toISOString();
  save();
  log(`wrote ${OUT}`);
}