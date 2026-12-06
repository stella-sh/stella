#!/usr/bin/env bun
// Parity walk: the same user-visible steps on any arm, each recorded pass/fail with a screenshot, so the end state
// can be gated against the baseline step for step.
//   bun parity.ts --arm '<Arm JSON>' --out <dir> [--name <run>] [--only a,b]
// Copies (one at a time):
// - stand-in AI (scripted, spends nothing, signed out, stand-in microphone playing fixtures/speech.wav): UI self-mod hot
//   swap, a UI component that throws (contained, back after the fix), chat turn, attachment, View inline + panel (real
//   `view` tool), the View as an app, a View in its own window, the models popover, every Settings pane, Files, Apps,
//   Music, Email, Schedule, dictation, a WebView (What's new demo), the phone-pairing dialog, restart with state kept, and
//   a JS host fatal (Hermes: heap exhaustion in the VM; Bun: the Host process killed) with the window and Runtime worker kept;
// - signed-out + this computer's Claude Code on Haiku: one real local turn, streamed;
// - signed-in dev test account: signed in, one real cloud turn on Stella's own model, Email and pairing signed in.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { stagedUpdate } from "./staged";
import { appProcs, awayElsewhere, type Arm, control, type Control, engineArgs, gitHead, machine, readRun, runDir, session, sleep } from "./lib";

const args = process.argv.slice(2);
const flag = (n: string, d?: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const arm: Arm = JSON.parse(flag("--arm")!);
const OUT = path.resolve(flag("--out")!);
process.env.PROOF_LOGS ??= path.join(OUT, "logs");
const NAME = flag("--name", `parity${(BigInt(Bun.hash(path.join(OUT, arm.label))) % 46656n).toString(36).padStart(3, "0")}`)!;
const ONLY = flag("--only") ? new Set(flag("--only")!.split(",")) : null;
// --hibernate a,b: before each named step, wait (up to 4 min) until the copy's host VM hibernated (STELLA_HOST_HIBERNATE in the
// arm's env), so the step runs on a woken generation.
const HIBERNATE = flag("--hibernate") ? new Set(flag("--hibernate")!.split(",")) : arm.env?.STELLA_HOST_HIBERNATE === "1" || process.env.PROOF_EXPECT_HIBERNATE === "1" ? new Set(["chat_stand_in", "settings", "dormant_input"]) : null;
const FIX = path.join(import.meta.dir, "fixtures");
const SHOTS = path.join(OUT, "shots");
mkdirSync(SHOTS, { recursive: true });
const GPU_ENV: Record<string, string> = process.platform === "linux" ? { STELLA_RUNE_WLR_RENDERER: "vulkan", STELLA_RUNE_WLR_DRM: "/dev/dri/renderD128", STELLA_RUNE_VK_ICD: "/usr/share/vulkan/icd.d/nvidia_icd.json" } : {};
const log = (...a: unknown[]) => console.error(`[parity ${arm.label} ${new Date().toISOString().slice(11, 19)}]`, ...a);
const result: any = { arm, label: arm.label, at: new Date().toISOString(), machine: machine(), head: gitHead(arm.checkout), steps: [] as any[] };
const save = () => writeFileSync(path.join(OUT, `parity-${arm.label}.json`), JSON.stringify(result, null, 1));
let live: string | null = null;
const stopLive = () => { if (live) { session(arm, live, ["stop"], { allowFail: true, env: GPU_ENV }); live = null; } };
process.on("SIGINT", () => { stopLive(); process.exit(130); });
process.on("SIGTERM", () => { stopLive(); process.exit(143); });

const shot = (name: string, file: string) => { const f = path.join(SHOTS, `${arm.label}-${file}.png`); session(arm, name, ["settle", "--timeout", "3000"], { allowFail: true, env: GPU_ENV }); session(arm, name, ["shot", f], { allowFail: true, env: GPU_ENV }); return f; };
const awayReady = new Set<string>();
const leaveWindow = async (name: string) => {
  if (process.platform !== "linux") { awayElsewhere(); return; }
  const wl = path.join(runDir(name), "wl");
  const sock = existsSync(wl) ? readdirSync(wl).find((f) => /^sway-ipc\..*\.sock$/.test(f)) : undefined;
  if (!sock) return;
  const sb = path.join(process.env.HOME ?? "", ".cache/stella-verify/sway/usr");
  const env = { ...process.env, SWAYSOCK: path.join(wl, sock), WAYLAND_DISPLAY: path.join(wl, "wayland-1"), LD_LIBRARY_PATH: path.join(sb, "lib") };
  const m = (...a: string[]) => spawnSync(path.join(sb, "bin/swaymsg"), a, { env });
  if (!awayReady.has(name)) {
    m("create_output");
    m("exec", "foot -a parity-away sleep 100000");
    awayReady.add(name);
    await sleep(1500);
  }
  m("focus", "output", "HEADLESS-2");
  m('[app_id="parity-away"]', "focus");
  m("seat", "-", "cursor", "set", "2500", "500");
  const port = (() => { try { return readRun(name).ctlPort; } catch { return undefined; } })();
  if (port) await fetch(`http://127.0.0.1:${port}/control/input`, { method: "POST", body: JSON.stringify({ events: [{ type: "move", x: -50, y: -50 }] }) }).catch(() => undefined);
};
const hibernateBefore = async (id: string, name: string) => {
  if (!HIBERNATE?.has(id)) return;
  await leaveWindow(name);
  const file = path.join(runDir(name), "host.log");
  const text = () => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
  const count = () => (text().match(/\] VM generation \d+ hibernated/g) ?? []).length;
  const want = count() + 1, t0 = Date.now();
  while (count() < want && Date.now() - t0 < 240_000) await sleep(1000);
  const ok = count() >= want;
  const held = ok ? null : (text().match(/\[hibernate\] held: [^\n]*/g) ?? []).at(-1) ?? null;
  (result.hibernations ??= []).push({ before: id, ok, waited_s: Math.round((Date.now() - t0) / 1000), held });
  log(`${ok ? "hibernated" : "did not hibernate"} before ${id} (${Math.round((Date.now() - t0) / 1000)} s${held ? `, ${held}` : ""})`);
  save();
};
const skip = (why: string) => ({ skip: why });
const step = async (id: string, name: string, fn: () => Promise<string | boolean | undefined | { skip: string }>) => {
  if (ONLY && !ONLY.has(id)) return;
  await hibernateBefore(id, name);
  const t0 = Date.now();
  let pass: boolean | null = false, note = "";
  try { const r = await fn(); if (r && typeof r === "object") { pass = null; note = `not applicable: ${r.skip}`; } else { pass = r !== false && r !== undefined; note = typeof r === "string" ? r : ""; } } catch (e) { note = String(e).slice(0, 400); }
  const s = { id, pass, ms: Date.now() - t0, note, shot: shot(name, id) };
  result.steps.push(s);
  log(`${pass === null ? "SKIP" : pass ? "PASS" : "FAIL"} ${id} ${s.ms} ms ${note}`);
  save();
};
const has = (c: Control, re: RegExp, ms = 20_000) => c.waitFor((e) => re.test(`${e.text ?? ""} ${e.label ?? ""}`), ms, 80);
const composer = (c: Control) => c.waitFor((e) => e.role === "textbox" && /^composer-input/.test(e.key ?? ""), 30_000);
const send = async (c: Control, text: string) => { const box = await composer(c); if (!box) throw new Error("no composer"); await c.tap(box); await sleep(300); await c.input([{ type: "paste", text }]); await sleep(250); await c.input([{ type: "key", name: "Enter" }]); };
const escape = (c: Control) => c.input([{ type: "key", name: "Escape" }]);
const tapKey = async (c: Control, re: RegExp, ms = 8000) => { const e = await c.waitFor((x) => re.test(x.key ?? ""), ms); if (!e) throw new Error(`no ${re}`); await c.tap(e); return e; };

const tick60 = readFileSync(path.join(FIX, "tick60.view.tsx"), "utf8");
// The copy's home: Linux's bwrap shows it at the real home path; macOS and Windows give the copy HOME=<run>/home.
const COPY_HOME = process.platform === "linux" ? process.env.HOME ?? "" : path.join(runDir(`${NAME}-si`), "home");
const standIn = { rules: [
  { when: "parity hello", steps: [{ text: "Parity reply: the stand-in answered." }] },
  { when: "parity thumbs", steps: [{ text: `Made [the parity page](<{{HOME}}/Downloads/parity-page.html>) and [the parity shot](<{{HOME}}/Downloads/parity-shot.png>).` }] },
  { when: "parity link", steps: [{ text: "Open [the parity page](https://example.com/) here." }] },
  // Runs in the Runtime worker for 8 s, so a host VM death lands while the turn is still running.
  { when: "parity slow", steps: [{ tools: [{ name: "code", args: { code: "await new Promise((r) => setTimeout(r, 8000)); \"slept\"" } }] }, { text: "Parity slow reply: the turn outlived the host VM." }] },
  // view is a code-catalog tool (callable as tools.view inside the code tool), not a direct one: a direct call answers
  // "Tool view is not available".
  { when: "parity view", steps: [{ tools: [{ name: "code", args: { code: `await tools.view({ slug: "parity-live", title: "Parity live", source: ${JSON.stringify(tick60)} }); "shown"` } }] }, { text: "Shown above." }] },
], fallback: "Parity fallback reply." };

// Whether a process is still running (a zombie counts as gone).
const alive = (pid: number) => {
  if (process.platform === "linux") { try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0] !== "Z"; } catch { return false; } }
  try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EPERM") return false; }
  if (process.platform === "win32") return true;
  const st = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout?.trim() ?? "";
  return st !== "" && !st.startsWith("Z");
};
// The engine's own pid: on Linux the run records the bwrap jail's, so find the engine inside it; on macOS the engine is
// found by its command line under the run folder; elsewhere the record is the engine.
const realEngine = (name: string): number | undefined => {
  if (process.platform === "darwin") {
    for (const line of spawnSync("ps", ["-axwwEo", "pid=,command="], { encoding: "utf8", maxBuffer: 1 << 27 }).stdout.split("\n")) {
      if (/\/stella-engine( |$)/.test(line) && line.includes(`sr-${name}/`)) return Number(line.trim().split(/\s+/)[0]);
    }
  }
  if (process.platform !== "linux") { const pid = readRun(name).pids.engine; return pid && alive(pid) ? pid : undefined; }
  for (const pid of readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      if (readFileSync(`/proc/${pid}/comm`, "utf8").trim() !== "stella-engine") continue;
      if (readFileSync(`/proc/${pid}/environ`, "utf8").includes(`sr-${name}/`)) return Number(pid);
    } catch {}
  }
  return undefined;
};
// macOS: WKWebView's WebContent processes are XPC services (parent launchd, and their "responsible process" is
// whichever com.stella.app LaunchServices knows, e.g. the user's own Stella), so the copy's are the ones that appeared
// after a snapshot taken just before the copy opened its webview.
const macWebContentPids = () => process.platform !== "darwin" ? [] : spawnSync("ps", ["-axo", "pid=,comm="], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout.split("\n")
  .filter((l) => /com\.apple\.WebKit\.WebContent/.test(l)).map((l) => Number(l.trim().split(/\s+/)[0]));
const fatalSignals = (name: string) => { try { return (readFileSync(path.join(runDir(name), "host.log"), "utf8").match(/fatal signal \d+/g) ?? []).length; } catch { return 0; } };
const exitAfter = async (pid: number, ms: number) => { const t0 = Date.now(); while (alive(pid) && Date.now() - t0 < ms) await sleep(20); return alive(pid) ? -1 : Date.now() - t0; };
const isHermes = () => Boolean(arm.env?.STELLA_JS_HOST && arm.env.STELLA_JS_HOST !== "bun");
const engineOf = (name: string) => readRun(name).pids.engine as number;
const roleOf = (name: string, role: string) => appProcs(engineOf(name), false).find((p) => p.role === role)?.pid ?? null;
const windowsOf = (name: string): any[] => { try { const out = session(arm, name, ["info"], { env: GPU_ENV }); return JSON.parse(out.slice(out.indexOf("{"))).windows ?? []; } catch { return []; } };
const textOf = (e: { text?: string | null; label?: string | null }) => `${e.text ?? ""} ${e.label ?? ""}`;
const editSource = async (file: string, edit: (base: string) => string, during: () => Promise<string | false>) => {
  const base = readFileSync(file, "utf8"); const st = statSync(file);
  try { writeFileSync(file, edit(base)); return await during(); } finally { writeFileSync(file, base); utimesSync(file, st.atime, st.mtime); }
};
const SPEECH = path.join(FIX, "speech.wav");
let composerRect: [number, number, number, number] | null = null;
const wlEnv = (name: string) => { const wl = path.join(readRun(name).runDir, "wl"); const sock = readdirSync(wl).find((f) => /^sway-ipc\..*\.sock$/.test(f)) ?? ""; const sway = path.join(process.env.HOME ?? "", ".cache/stella-verify/sway/usr"); return { ...process.env, SWAYSOCK: path.join(wl, sock), WAYLAND_DISPLAY: path.join(wl, "wayland-1"), LD_LIBRARY_PATH: path.join(sway, "lib") } as Record<string, string>; };
const swaymsgIn = (name: string, ...a: string[]) => spawnSync(path.join(process.env.HOME ?? "", ".cache/stella-verify/sway/usr/bin/swaymsg"), a, { env: wlEnv(name) }).status === 0;/** Escape closes menus and dialogs; a panel in the workspace stage stays until its own Close. */
const closeAll = async (c: Control) => {
  await escape(c); await sleep(300); await escape(c); await sleep(300);
  for (const key of [/^file-viewer-docked-close$/, /^workspace-stage-close$/]) { const e = await c.find((x) => key.test(x.key ?? "")); if (e) { await c.tap(e); await sleep(500); } }
};

async function standInCopy() {
  const name = `${NAME}-si`;
  const script = path.join(OUT, "stand-in.json");
  // The copy's home: on Linux the jail shows the run's home at the real home path; on macOS and Windows the copy's home
  // is the run folder's own home by its real path.
  const home = (process.platform === "linux" ? process.env.HOME ?? "" : path.join(runDir(name), "home")).replaceAll("\\", "/");
  writeFileSync(script, JSON.stringify(standIn).replaceAll("{{HOME}}", home));
  live = name;
  session(arm, name, ["start", "--ai", "stand-in", "--stand-in", script, ...(existsSync(SPEECH) ? ["--mic", SPEECH] : []), ...engineArgs(arm)], { env: GPU_ENV });
  const c = control(name);
  composerRect = (await composer(c))?.rect ?? null;
  const chips = path.join(arm.checkout, "packages/desktop-rune/ui/features/welcome/StarterChips.tsx");
  await step("hot_swap", name, async () => {
    const anchor = "                {label}\n";
    if (!readFileSync(chips, "utf8").includes(anchor)) return false;
    await c.waitFor((e) => /^starter-chip-/.test(e.key ?? ""), 15_000);
    const mark = `parity-swap-${Date.now() % 100000}`;
    let ms = 0;
    const shown = await editSource(chips, (b) => b.replace(anchor, `${anchor}                {" ${mark}"}\n`), async () => {
      const t = Date.now();
      const el = await has(c, new RegExp(mark), 15_000);
      ms = Date.now() - t;
      if (el) shot(name, "hot_swap-edited");
      return el ? "shown" : false;
    });
    if (!shown) return false;
    const gone = await c.waitFor((e) => !textOf(e).includes(mark) && /^starter-chip-/.test(e.key ?? ""), 15_000);
    return gone ? `edit visible in ${ms} ms, reverted` : false;
  });
  await step("ui_throw", name, async () => {
    const engine = engineOf(name);
    const head = /(export const StarterChips = memo\(function StarterChips\([^)]*\)[^{]*\{\n)/;
    if (!head.test(readFileSync(chips, "utf8"))) return false;
    // Since 5d9c68ecb5 a swap whose render throws is taken back and the running UI stays (the correct behaviour); older
    // builds show the error screen and come back with Reload. Either way the app must stay usable on the same engine.
    let how = "";
    const ok = await editSource(chips, (b) => b.replace(head, `$1  throw new Error("parity ui throw");\n`), async () => {
      const t = Date.now();
      while (Date.now() - t < 15_000) {
        if (await c.find((e) => /Something went wrong/.test(textOf(e)))) { shot(name, "ui_throw-error"); how = "error screen"; return "error"; }
        await sleep(250);
      }
      if (await c.find((e) => /^starter-chip-/.test(e.key ?? ""))) { how = "swap taken back, running UI kept"; return "kept"; }
      return false;
    });
    if (!ok) return false;
    if (how === "error screen") { await sleep(1500); const reload = await c.waitFor((e) => e.role === "button" && /^Reload/.test(e.label ?? e.text ?? ""), 5000); if (reload) await c.tap(reload); }
    const back = await c.waitFor((e) => /^starter-chip-/.test(e.key ?? ""), 20_000);
    return back && engineOf(name) === engine ? `${how}; UI fine after the fix, same engine` : false;
  });
  await step("host_swap", name, async () => {
    const log = readFileSync(path.join(readRun(name).runDir, "host.log"), "utf8");
    const port = /\[ui\] bench control on 127\.0\.0\.1:(\d+)/.exec(log)?.[1];
    if (!port) throw new Error("no bench control port in host.log");
    const engine = engineOf(name);
    const res = (await (await fetch(`http://127.0.0.1:${port}/host-swap?n=1&reason=parity`, { signal: AbortSignal.timeout(120_000) })).json()) as { results: Array<{ ok: boolean; generation?: number; swapMs?: number; buildMs?: number; reason?: string }> };
    const r = res.results[0];
    if (!r?.ok) throw new Error(`host swap failed: ${r?.reason ?? JSON.stringify(res).slice(0, 300)}`);
    const replies = async () => (await c.elements()).filter((e) => /Parity reply: the stand-in answered/.test(textOf(e))).length;
    const before = await replies();
    await send(c, "parity hello");
    let after = before;
    for (let i = 0; i < 120 && after <= before; i++) { await sleep(250); after = await replies(); }
    const answered = after > before && alive(engine);
    return answered ? `host generation ${r.generation} in ${r.swapMs} ms (build ${r.buildMs} ms), chat answers after, same engine` : false;
  });
  await step("chat_stand_in", name, async () => { await send(c, "parity hello"); return (await has(c, /Parity reply: the stand-in answered/, 60_000)) ? "scripted reply drawn" : false; });
  await step("dormant_input", name, async () => {
    if (process.platform !== "linux") return skip("proven on Linux with a virtual pointer; macOS/Windows steps are in the platform brief");
    if (!HIBERNATE) return skip("this arm does not hibernate its Host");
    const vptr = process.env.PROOF_VPTR ?? path.join(import.meta.dir, "vptr/bin/vptr");
    if (!existsSync(vptr)) throw new Error(`no virtual pointer client at ${vptr} (README: build vptr/)`);
    if (!composerRect) throw new Error("the composer was never found");
    const dormant = /\] VM generation \d+ hibernated/.test(readFileSync(path.join(readRun(name).runDir, "host.log"), "utf8").split(/waking the hibernated host/).at(-1) ?? "");
    if (!dormant) throw new Error("the Host was not hibernated before the click");
    const env = wlEnv(name);
    const vp = spawn(vptr, [], { env, stdio: ["ignore", "pipe", "ignore"] });
    // On sway every client drops the first key of a newly created virtual keyboard: one long-lived wtype keyboard is
    // created before the click, so the typed text and the Enter reuse its keymap.
    const kbd = spawn("wtype", ["-s", "3000000", "-k", "F24"], { env, stdio: "ignore" });
    try {
      await sleep(500);
      const [x, y] = [composerRect[0] + composerRect[2] / 2, composerRect[1] + composerRect[3] / 2];
      for (const a of [["seat", "-", "cursor", "set", String(Math.round(x)), String(Math.round(y))], ["seat", "-", "cursor", "press", "button1"], ["seat", "-", "cursor", "release", "button1"]]) swaymsgIn(name, ...a);
      const text = "parity hello from a dormant window";
      await sleep(300);
      spawnSync("wtype", ["-d", "60", text], { env });
      spawnSync("wtype", ["-k", "Return"], { env });
      const row = await c.waitFor((e) => e.role !== "textbox" && (e.text ?? "").trim() === text, 30_000, 100);
      if (!row) { const box = await composer(c); throw new Error(`typed text did not arrive whole; composer holds ${JSON.stringify(box?.text ?? null)}`); }
      const reply = row && (await has(c, /Parity reply: the stand-in answered/, 30_000));
      return row && reply ? "click + typed text + Enter reached the dormant window whole; the stand-in replied" : false;
    } finally { vp.kill(); kbd.kill(); }
  });
  await step("attachment", name, async () => {
    const home = readRun(name).homeDir;
    writeFileSync(path.join(home, "Downloads", "parity-attach.png"), readFileSync(path.join(FIX, "blob-01.png")));
    session(arm, name, ["desktop", "file-dialog", path.join(COPY_HOME, "Downloads", "parity-attach.png")], { env: GPU_ENV });
    const pick = await c.waitFor((e) => e.role === "button" && e.label === "Choose Files", 5000);
    if (!pick) return false;
    await c.tap(pick);
    const chip = await c.waitFor((e) => /^Remove (screenshot 1|parity-attach)/.test(e.label ?? ""), 10_000);
    if (!chip) return false;
    if (!/^Remove screenshot/.test(chip.label ?? "")) throw new Error(`picked image shown as a plain file (${chip.label}), no preview`);
    await send(c, "parity attach");
    const sent = await c.waitFor((e) => /^parity attach$/.test(e.text ?? e.label ?? ""), 15_000);
    return sent ? "image attached with its preview and sent" : false;
  });
  await step("thumbnails", name, async () => {
    const home = readRun(name).homeDir;
    writeFileSync(path.join(home, "Downloads", "parity-page.html"), "<!doctype html><title>Parity page</title><body style='background:#1d4ed8;color:white;font:48px sans-serif'><h1>Parity page</h1></body>");
    writeFileSync(path.join(home, "Downloads", "parity-shot.png"), readFileSync(path.join(FIX, "blob-01.png")));
    await send(c, "parity thumbs");
    if (!(await has(c, /Made the parity page/, 30_000))) return false;
    const tile = async (re: RegExp) => (await c.waitFor((e) => e.role === "button" && re.test(e.label ?? "") && e.rect[3] >= 60, 20_000)) ?? null;
    const [page, shot] = [await tile(/^Open Parity page$/), await tile(/^Open Parity( shot)?$/)];
    if (!page || !shot) throw new Error(`no thumbnail tile for ${page ? "" : "the page "}${shot ? "" : "the image"}: ${JSON.stringify((await c.elements()).filter((e) => /parity/i.test(`${e.label ?? ""} ${e.text ?? ""}`)).map((e) => [e.role, e.label, e.rect[3]]))}`);
    return "page snapshot and image thumbnail drawn as media tiles";
  });
  await step("view_inline", name, async () => { await send(c, "parity view"); const card = await has(c, /^Live \d+/, 90_000); if (!card) return false; const a = Number(/Live (\d+)/.exec(textOf(card))?.[1]); await sleep(1500); const b = Number(/Live (\d+)/.exec(textOf((await has(c, /^Live \d+/, 3000)) ?? {}))?.[1]); return b > a ? `ticking ${a}→${b}` : false; });
  await step("view_panel", name, async () => {
    const card = await has(c, /^Live \d+/, 5000); if (!card) return false;
    await c.input([{ type: "tap", x: card.rect[0] + 40, y: card.rect[1] + 40 }]);
    for (let i = 0; i < 40; i++) { await sleep(200); const t = (await c.elements()).filter((e) => /^Live \d+/.test(textOf(e).trim())).sort((x, y) => y.rect[2] * y.rect[3] - x.rect[2] * x.rect[3])[0]; if (t && (t.rect[1] !== card.rect[1] || t.rect[0] !== card.rect[0])) return "opened in the panel"; }
    return false;
  });
  await closeAll(c);
  if (ONLY?.has("view_app") && !ONLY.has("view_inline")) { await send(c, "parity view"); await has(c, /^Live \d+/, 90_000); }
  await step("view_app", name, async () => {
    await tapKey(c, /^left-rail-btn-apps$/);
    await sleep(700);
    await tapKey(c, /^dock-app-.*parity-live$/);
    const tab = await c.waitFor((e) => /^view-.*parity-live.*-tab$/.test(e.key ?? ""), 8000);
    return tab && (await has(c, /^Live \d+/, 5000)) ? "opened from Apps" : false;
  });
  await closeAll(c);
  await send(c, "parity view");
  // Open the newest card (an earlier one may sit higher up the chat or off screen) and retry a tap that opened nothing.
  if (await has(c, /^Live \d+/, 60_000)) for (let i = 0; i < 3 && !(await c.find((e) => e.key === "file-viewer-docked")); i++) {
    await sleep(800);
    const card = (await c.elements()).filter((e) => !e.exiting && /^Live \d+/.test(textOf(e))).sort((x, y) => x.rect[1] - y.rect[1]).at(-1);
    if (card) await c.input([{ type: "tap", x: card.rect[0] + 40, y: card.rect[1] + 40 }]);
    await c.waitFor((e) => e.key === "file-viewer-docked", 3000);
  }
  await step("view_window", name, async () => {
    const before = windowsOf(name).length;
    await tapKey(c, /^file-viewer-docked-detach-btn$/);
    for (let i = 0; i < 25; i++) { await sleep(200); const w = windowsOf(name); if (w.length > before) { const win = w.at(-1); session(arm, name, ["shot", path.join(SHOTS, `${arm.label}-view_window-detached.png`), "--window", win.id], { allowFail: true, env: GPU_ENV }); session(arm, name, ["tap", "--window", win.id, "--label", "Close"], { allowFail: true, env: GPU_ENV }); return `own window ${win.id} (${win.bounds?.width}×${win.bounds?.height})`; } }
    return false;
  });
  await closeAll(c);
  await step("popover", name, async () => { await tapKey(c, /^work-models-button$/); const pop = await c.waitFor((e) => e.key === "models-popover", 5000); return pop ? "models popover open" : false; });
  await closeAll(c);
  await step("settings", name, async () => {
    await tapKey(c, /^(shell-settings-menu-trigger|shell-topbar-account-settings-trigger)$/);
    await sleep(700);
    await sleep(600);
    const item = await c.waitFor((e) => /^settings-menu-settings|^settings-menu-item-settings/.test(e.key ?? "") || (/^settings-menu-/.test(e.key ?? "") && /^Settings/.test(e.label ?? e.text ?? "")), 5000);
    if (item) await c.tap(item);
    const dlg = await c.waitFor((e) => /^settings-dialog$|^settings-search-input|^settings-tab-/.test(e.key ?? ""), 8000);
    return dlg ? `open (${dlg.key})` : false;
  });
  await step("settings_panes", name, async () => {
    const tabs = (await c.elements()).filter((e) => /^settings-tab-/.test(e.key ?? "")).map((e) => e.key!.slice("settings-tab-".length));
    if (tabs.length === 0) return false;
    const bad: string[] = [];
    for (const t of tabs) {
      await tapKey(c, new RegExp(`^settings-tab-${t}$`));
      const pane = await c.waitFor((e) => e.key === `settings-tabpanel-${t}`, 5000);
      if (!pane || (await c.find((e) => /Something went wrong/.test(textOf(e))))) bad.push(t);
      else shot(name, `settings_panes-${t}`);
    }
    return bad.length === 0 ? `${tabs.length} panes: ${tabs.join(", ")}` : false;
  });
  await closeAll(c);
  await step("files", name, async () => { await tapKey(c, /^left-rail-btn-files$/); const f = await c.waitFor((e) => /^(files-|dock-files-)/.test(e.key ?? ""), 8000); return f ? `open (${f.key})` : false; });
  await closeAll(c);
  const openApp = async (id: string, ready: RegExp) => {
    await tapKey(c, /^left-rail-btn-apps$/);
    await sleep(700);
    await tapKey(c, new RegExp(`^dock-built-in-${id}$`));
    const sec = await c.waitFor((e) => ready.test(e.key ?? ""), 8000);
    return sec ? `open (${sec.key})` : false;
  };
  await step("apps", name, async () => {
    await tapKey(c, /^left-rail-btn-apps$/);
    await sleep(800);
    const built = (await c.elements()).filter((e) => /^dock-built-in-/.test(e.key ?? "")).map((e) => e.key!.slice("dock-built-in-".length));
    return built.length >= 3 ? `apps menu: ${built.join(", ")}` : false;
  });
  await closeAll(c);
  await step("music", name, () => openApp("music", /^music-(section|play)$/));
  await closeAll(c);
  await step("email", name, () => openApp("email", /^(email-|empty-state$)/));
  await closeAll(c);
  await step("schedule", name, async () => { await tapKey(c, /^topbar-schedule-button$/); const p = await c.waitFor((e) => e.key === "topbar-schedule-panel", 6000); return p ? "schedule panel open" : false; });
  await closeAll(c);
  await step("dictation", name, async () => {
    if (!existsSync(SPEECH)) return false;
    const start = await c.waitFor((e) => e.role === "button" && /^Start dictation$/.test(e.label ?? ""), 5000);
    if (!start) return false;
    await c.tap(start);
    // A build without bundled dictation asks for an OpenRouter key instead of listening (seen on macOS).
    const ask = await c.waitFor((e) => /doesn.t include dictation/.test(textOf(e)), 1500);
    if (ask) { await c.input([{ type: "key", name: "Escape" }]); throw new Error(`no dictation in this build: "${textOf(ask).trim().slice(0, 120)}"`); }
    const stop = await c.waitFor((e) => e.role === "button" && /^(Stop|Finish|Done)/.test(e.label ?? ""), 8000);
    await sleep(11_000);
    if (stop) { const s2 = await c.waitFor((e) => e.role === "button" && /^(Stop|Finish|Done)/.test(e.label ?? ""), 2000); if (s2) await c.tap(s2); }
    const typed = await c.waitFor((e) => e.role === "textbox" && /^composer-input/.test(e.key ?? "") && (e.text ?? "").trim().length > 3, 30_000);
    const text = typed?.text?.trim() ?? "";
    if (typed) { await c.tap(typed); await c.input([{ type: "key", name: "a", ctrl: true }, { type: "key", name: "Backspace" }]); }
    return text ? `dictated: "${text.slice(0, 60)}"` : false;
  });
  await closeAll(c);
  await step("webview", name, async () => {
    const webBefore = new Set(macWebContentPids());
    await tapKey(c, /^(shell-settings-menu-trigger|shell-topbar-account-settings-trigger)$/);
    await sleep(700);
    await tapKey(c, /^settings-menu-whats-new$/);
    await tapKey(c, /^whats-new-day-2026-12-04$/);
    await sleep(800);
    await c.req("scrollTo", { target: "whats-new-detail", y: 1600, spring: 0 });
    const demo = await c.waitFor((e) => /^whats-new-demo-/.test(e.key ?? "") && e.rect[1] > 0 && e.rect[1] < 700, 8000);
    if (!demo) return false;
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      const tree = appProcs(engineOf(name), false);
      const web = process.platform === "darwin" ? macWebContentPids().filter((pid) => !webBefore.has(pid)) : tree.filter((p) => /WebKitWebProcess|msedgewebview2/.test(p.cmd));
      if (web.length) return `What's new demo in a WebView (${web.length} web process${web.length === 1 ? "" : "es"})`;
    }
    return false;
  });
  await closeAll(c);
  await step("in_app_browser", name, async () => {
    await send(c, "parity link");
    const link = await c.waitFor((e) => /the parity page/.test(textOf(e)) && e.role !== "textbox", 30_000);
    if (!link) throw new Error("no link in the reply");
    await sleep(1200);
    // The web link, not the earlier thumbnails reply's file link of the same name.
    const tapLink = (await c.find((e) => e.role === "link" && /^https:\/\/example\.com/.test(e.key ?? ""))) ?? (await c.elements()).filter((e) => e.role === "link" && /the parity page/.test(textOf(e))).sort((x, y) => x.rect[1] - y.rect[1]).at(-1);
    if (!tapLink) throw new Error("the link went away");
    await c.tap(tapLink);
    const section = await c.waitFor((e) => e.key === "browser-section", 15_000);
    if (!section) throw new Error("the browser section did not open");
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      const chromium = appProcs(engineOf(name), false).filter((p) => /chrom/i.test(p.cmd) && /remote-debugging-pipe/.test(p.cmd));
      const address = await c.find((e) => /^browser-section-address/.test(e.key ?? "") && /example\.com/.test(textOf(e)));
      if (chromium.length && address) return `example.com open in the in-app browser (Chromium pid ${chromium[0]!.pid}, CDP over a pipe)`;
    }
    return false;
  });
  await closeAll(c);  await step("pairing", name, async () => {
    await tapKey(c, /^(shell-settings-menu-trigger|shell-topbar-account-settings-trigger)$/);
    await sleep(700);
    await tapKey(c, /^settings-menu-connect$/);
    const dlg = await c.waitFor((e) => e.key === "connect-dialog", 6000);
    return dlg ? "phone pairing dialog (QR) open" : false;
  });
  await closeAll(c);
  await step("restart_state_kept", name, async () => {
    session(arm, name, ["restart"], { env: GPU_ENV });
    const c2 = control(name);
    await composer(c2);
    return (await has(c2, /Parity reply: the stand-in answered/, 20_000)) ? "chat back after restart" : false;
  });
  await step("capture_stop_after_vm_death", name, async () => {
    if (process.platform === "linux") return skip("HOST-PORT-1 needs native capture: a copy's --mic file is the Host's JS test microphone (dies with the VM) and Show Stella capture is macOS/Windows; the platform briefs walk it");
    return skip("walked by hand by the platform helper with a virtual input device (brief: capture_stop_after_vm_death)");
  });
  await step("host_fatal", name, async () => {
    const c3 = control(name);
    const engine = engineOf(name);
    const worker = roleOf(name, "runtime");
    await send(c3, "parity slow");
    if (!(await c3.waitFor((e) => e.role !== "textbox" && (e.text ?? "").includes("parity slow"), 8000, 100))) return false;
    await sleep(1500);
    const t0 = Date.now();
    if (isHermes()) {
      // PARITY_FATAL: "fatal" (default: the VM dies as on a Hermes fatal and is leaked), "reload" (clean dispose), "oom" (the JS heap exhausted in host code;
      // STELLA_JS_MAX_HEAP_MB in the arm keeps it quick).
      const kind = process.env.PARITY_FATAL ?? "fatal";
      const trigger = kind === "oom"
        ? "setTimeout(async () => { await null; const k = []; for (;;) k.push(new Array(1e5).fill(0.5)); }, 200); return true;"
        : `setTimeout(() => __stellaNative.core.reloadVm(${kind === "reload" ? "" : '"parity: forced VM fatal"'}), 20); return true;`;
      void c3.post("/eval", trigger, 180_000).catch(() => undefined);
    } else {
      const host = roleOf(name, "host");
      if (!host) return false;
      process.kill(host, "SIGKILL");
    }
    await sleep(isHermes() ? 300 : 3000);
    const deadline = Date.now() + 180_000;
    let composerMs = -1;
    while (Date.now() < deadline) {
      if (!alive(engine)) throw new Error(`the engine exited ${Date.now() - t0} ms after the host died (host.log: ${/the TS host ended[^\n]*/.exec(readFileSync(path.join(readRun(name).runDir, "host.log"), "utf8"))?.[0] ?? "no reason logged"})`);
      try { if (await control(name).find((e) => e.role === "textbox" && /^composer-input/.test(e.key ?? ""))) { composerMs = Date.now() - t0; break; } } catch {}
      await sleep(100);
    }
    const sameWorker = roleOf(name, "runtime") === worker;
    const back = await has(control(name), /Parity reply: the stand-in answered/, 20_000);
    const finished = await has(control(name), /Parity slow reply: the turn outlived the host VM/, 30_000);
    if (!back || !alive(engine)) return false;
    await send(control(name), "parity hello after the reboot");
    const sentRow = await control(name).waitFor((e) => e.role !== "textbox" && (e.text ?? "").includes("parity hello after the reboot"), 10_000, 100);
    let answered = false;
    for (const end = Date.now() + 20_000; sentRow && !answered && Date.now() < end; await sleep(150)) {
      answered = (await control(name).elements()).filter((e) => /Parity reply: the stand-in answered/.test(e.text ?? "")).length >= 2;
    }
    if (!answered) throw new Error(`chat back, but a new message after the reboot was ${sentRow ? "sent and its reply not drawn" : "not drawn"}`);
    const tookOver = (() => { try { return /took over its windows (\d+) ms after the VM died/.exec(readFileSync(path.join(runDir(name), "host.log"), "utf8"))?.[1]; } catch { return undefined; } })();
    return `UI back with its chat ${tookOver ? `${tookOver} ms after the VM died (engine), ` : ""}composer answering ${composerMs} ms after the trigger, same engine${sameWorker ? ", same Runtime worker" : " (Runtime worker restarted)"}${finished ? ", the running turn finished" : ", the running turn did NOT finish"}, a new message after the reboot answered and drawn`;
  });
  stopLive();
  const aName = `${name}-a`;
  live = aName;
  session(arm, aName, ["start", "--ai", "stand-in", ...engineArgs(arm)], { env: GPU_ENV });
  await composer(control(aName));
  await step("quit_app", aName, async () => {
    const name = aName;
    const engine = realEngine(name);
    if (!engine) return false;
    const before = fatalSignals(name);
    void control(name).post("/eval", "setTimeout(() => electron.app.quit(), 10); return true;", 30_000).catch(() => undefined);
    const ms = await exitAfter(engine, 20_000);
    const crashed = fatalSignals(name) - before;
    if (ms < 0) throw new Error("app.quit(): the engine was still running 20 s later");
    if (crashed) throw new Error(`app.quit(): the engine exited in ${ms} ms with ${crashed} fatal signal(s) in host.log`);
    return `app.quit(): engine gone ${ms} ms later, no fatal signal`;
  });
  stopLive();
  const qName = `${name}-q`;
  live = qName;
  session(arm, qName, ["start", "--ai", "stand-in", ...engineArgs(arm)], { env: GPU_ENV });
  await composer(control(qName));
  await step("quit_sigterm", qName, async () => {
    if (process.platform === "win32") throw new Error("not on Windows: it has no SIGTERM (process.kill is TerminateProcess, a hard kill); app.quit() covers a clean quit");
    const engine = realEngine(qName);
    if (!engine) return false;
    const before = fatalSignals(qName);
    process.kill(engine, "SIGTERM");
    const ms = await exitAfter(engine, 20_000);
    const crashed = fatalSignals(qName) - before;
    if (ms < 0) throw new Error("SIGTERM: the engine was still running 20 s later");
    if (crashed) throw new Error(`SIGTERM: the engine exited in ${ms} ms with ${crashed} fatal signal(s) in host.log`);
    return `SIGTERM: engine gone ${ms} ms later, no fatal signal`;
  });
  stopLive();
}

async function realTurn(id: string, account: string[], prompt: string, expect: RegExp, login: boolean, extra?: (c: Control, name: string) => Promise<void>) {
  const name = `${NAME}-${id.split("_").at(-1)}`;
  live = name;
  session(arm, name, ["start", ...account, ...(login ? ["--claude-login", "host"] : []), ...engineArgs(arm)], { env: GPU_ENV });
  const c = control(name);
  await composer(c);
  if (extra) await extra(c, name);
  const lengths = new Set<number>();
  await step(id, name, async () => {
    const model = (await c.find((e) => e.key === "work-models-button"))?.label ?? "";
    // A signed-in copy draws its greeting just after the composer appears and can swallow an early paste: send again
    // until the message row is there.
    for (let i = 0; i < 3; i++) {
      await send(c, prompt);
      if (await c.waitFor((e) => e.role !== "textbox" && (e.text ?? "").includes(prompt), 8000, 100)) break;
    }
    // The prompt itself names the word: only a row other than the sent message counts as the reply.
    const r = await c.waitFor((e) => { const t = textOf(e); if (/^md:assistant/.test(e.key ?? "") || (e.role === "text" && e.rect[0] < 700)) lengths.add(t.length); return expect.test(t) && !t.includes(prompt); }, 150_000, 40);
    return r ? `reply drawn (${model.slice(0, 60)})` : false;
  });
  if (id === "chat_real_local") await step("streaming", name, async () => (lengths.size >= 3 ? `reply grew through ${lengths.size} lengths while it streamed` : false));
  stopLive();
}

const signedIn = async (c: Control, name: string) => {
  await step("sign_in", name, async () => {
    const signedOut = await c.waitFor((e) => e.key === "shell-topbar-account-signin", 4000);
    if (signedOut) return false;
    await tapKey(c, /^(shell-settings-menu-trigger|shell-topbar-account-settings-trigger)$/);
    await sleep(700);
    await tapKey(c, /^settings-menu-settings$/);
    await sleep(700);
    await tapKey(c, /^settings-tab-account$/);
    const email = await c.waitFor((e) => /@/.test(e.text ?? e.label ?? "") && e.rect[0] > 400, 8000);
    await escape(c); await sleep(400); await escape(c); await sleep(400);
    return email ? `signed in as ${(email.text ?? email.label ?? "").replace(/^.*?(\S+@\S+).*$/, "$1").replace(/^[^@]{0,3}/, "…")}` : false;
  });
  await step("email_signed_in", name, async () => {
    await tapKey(c, /^left-rail-btn-apps$/);
    await sleep(700);
    await tapKey(c, /^dock-built-in-email$/);
    const sec = await c.waitFor((e) => /^email-/.test(e.key ?? "") || (e.key === "empty-state-action-0" && !/^Sign in$/.test(e.label ?? "")), 10_000);
    await escape(c); await sleep(500);
    return sec ? `open (${sec.key})` : false;
  });
  await step("pairing_signed_in", name, async () => {
    await tapKey(c, /^(shell-settings-menu-trigger|shell-topbar-account-settings-trigger)$/);
    await sleep(700);
    await tapKey(c, /^settings-menu-connect$/);
    const dlg = await c.waitFor((e) => e.key === "connect-dialog", 6000);
    await sleep(2000);
    const gated = await c.find((e) => /Sign in to Stella to connect/.test(textOf(e)));
    await escape(c); await sleep(500);
    return dlg && !gated ? "pairing dialog lists this account's computers" : false;
  });
};

const SI_STEPS = ["hot_swap", "host_swap", "ui_throw", "chat_stand_in", "attachment", "thumbnails", "quit_app", "quit_sigterm", "view_inline", "view_panel", "view_window", "view_app", "popover", "settings", "settings_panes", "files", "apps", "music", "email", "schedule", "dictation", "webview", "in_app_browser", "pairing", "restart_state_kept", "host_fatal", "dormant_input", "capture_stop_after_vm_death"];
try {
  if (!ONLY || SI_STEPS.some((s) => ONLY.has(s))) await standInCopy();
  if (!ONLY || ONLY.has("chat_real_local") || ONLY.has("streaming")) await realTurn("chat_real_local", ["--account", "signed-out"], "Count from one to forty in English words, one per line, then write the word tangerine.", /tangerine/i, true);
  if (!ONLY || ONLY.has("staged_update")) await step("staged_update", `${NAME}-up`, () => stagedUpdate(arm, OUT, `${NAME}-up`, GPU_ENV, log));
  if (!ONLY || ["chat_real_cloud", "sign_in", "email_signed_in", "pairing_signed_in"].some((s) => ONLY.has(s))) await realTurn("chat_real_cloud", [], "Reply with exactly the word: marmalade", /marmalade/i, false, signedIn);
} finally {
  stopLive();
  result.passed = result.steps.filter((s: any) => s.pass).length;
  result.total = result.steps.length;
  save();
  log(`${result.passed}/${result.total} passed`);
}
