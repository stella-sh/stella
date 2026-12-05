#!/usr/bin/env bun
// Parity walk: the same user-visible steps on any arm, each recorded pass/fail with a screenshot, so the end state
// can be gated against the baseline step for step.
//   bun parity.ts --arm '<Arm JSON>' --out <dir> [--name <run>] [--only a,b]
// Copies (one at a time): stand-in AI (scripted, spends nothing): UI self-mod hot swap, chat turn, View inline + panel
// (through the real `view` tool), Settings, Files, Music, restart with state kept; signed-out + this computer's
// Claude Code on Haiku: one real local turn; signed-in dev test account: one real cloud turn on Stella's own model.
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type Arm, control, type Control, engineArgs, gitHead, machine, session, sleep } from "./lib";

const args = process.argv.slice(2);
const flag = (n: string, d?: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const arm: Arm = JSON.parse(flag("--arm")!);
const OUT = path.resolve(flag("--out")!);
const NAME = flag("--name", "parity")!;
const ONLY = flag("--only") ? new Set(flag("--only")!.split(",")) : null;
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
const step = async (id: string, name: string, fn: () => Promise<string | boolean | undefined>) => {
  if (ONLY && !ONLY.has(id)) return;
  const t0 = Date.now();
  let pass = false, note = "";
  try { const r = await fn(); pass = r !== false && r !== undefined; note = typeof r === "string" ? r : ""; } catch (e) { note = String(e).slice(0, 400); }
  const s = { id, pass, ms: Date.now() - t0, note, shot: shot(name, id) };
  result.steps.push(s);
  log(`${pass ? "PASS" : "FAIL"} ${id} ${s.ms} ms ${note}`);
  save();
};
const has = (c: Control, re: RegExp, ms = 20_000) => c.waitFor((e) => re.test(`${e.text ?? ""} ${e.label ?? ""}`), ms, 80);
const composer = (c: Control) => c.waitFor((e) => e.role === "textbox" && /^composer-input/.test(e.key ?? ""), 30_000);
const send = async (c: Control, text: string) => { const box = await composer(c); if (!box) throw new Error("no composer"); await c.tap(box); await c.input([{ type: "paste", text }]); await sleep(250); await c.input([{ type: "key", name: "Enter" }]); };
const escape = (c: Control) => c.input([{ type: "key", name: "Escape" }]);
const tapKey = async (c: Control, re: RegExp, ms = 8000) => { const e = await c.waitFor((x) => re.test(x.key ?? ""), ms); if (!e) throw new Error(`no ${re}`); await c.tap(e); return e; };

const tick60 = readFileSync(path.join(FIX, "tick60.view.tsx"), "utf8");
const standIn = { rules: [
  { when: "parity hello", steps: [{ text: "Parity reply: the stand-in answered." }] },
  // view is a code-catalog tool (callable as tools.view inside the code tool), not a direct one: a direct call answers
  // "Tool view is not available".
  { when: "parity view", steps: [{ tools: [{ name: "code", args: { code: `await tools.view({ slug: "parity-live", title: "Parity live", source: ${JSON.stringify(tick60)} }); "shown"` } }] }, { text: "Shown above." }] },
], fallback: "Parity fallback reply." };

async function standInCopy() {
  const name = `${NAME}-si`;
  const script = path.join(OUT, "stand-in.json");
  writeFileSync(script, JSON.stringify(standIn));
  live = name;
  session(arm, name, ["start", "--ai", "stand-in", "--stand-in", script, ...engineArgs(arm)], { env: GPU_ENV });
  const c = control(name);
  await composer(c);
  await step("hot_swap", name, async () => {
    const file = path.join(arm.checkout, "packages/desktop-rune/ui/features/welcome/StarterChips.tsx");
    const base = readFileSync(file, "utf8"); const st = statSync(file);
    const anchor = "                {label}\n";
    if (!base.includes(anchor)) return false;
    await c.waitFor((e) => /^starter-chip-/.test(e.key ?? ""), 15_000);
    const mark = `parity-swap-${Date.now() % 100000}`;
    try {
      const t = Date.now();
      writeFileSync(file, base.replace(anchor, `${anchor}                {" ${mark}"}\n`));
      const el = await has(c, new RegExp(mark), 15_000);
      if (!el) return false;
      const ms = Date.now() - t;
      shot(name, "hot_swap-edited");
      writeFileSync(file, base); utimesSync(file, st.atime, st.mtime);
      const gone = await c.waitFor((e) => !`${e.text ?? ""}${e.label ?? ""}`.includes(mark) && /^starter-chip-/.test(e.key ?? ""), 15_000);
      return gone ? `edit visible in ${ms} ms, reverted` : false;
    } finally { writeFileSync(file, base); utimesSync(file, st.atime, st.mtime); }
  });
  await step("chat_stand_in", name, async () => { await send(c, "parity hello"); return (await has(c, /Parity reply: the stand-in answered/, 60_000)) ? "scripted reply drawn" : false; });
  await step("view_inline", name, async () => { await send(c, "parity view"); const card = await has(c, /^Live \d+/, 90_000); if (!card) return false; const a = Number(/Live (\d+)/.exec(`${card.text ?? card.label}`)?.[1]); await sleep(1500); const b = Number(/Live (\d+)/.exec(`${(await has(c, /^Live \d+/, 3000))?.text ?? ""}`)?.[1]); return b > a ? `ticking ${a}→${b}` : false; });
  await step("view_panel", name, async () => {
    const card = await has(c, /^Live \d+/, 5000); if (!card) return false;
    await c.input([{ type: "tap", x: card.rect[0] + 40, y: card.rect[1] + 40 }]);
    for (let i = 0; i < 40; i++) { await sleep(200); const t = (await c.elements()).filter((e) => /^Live \d+/.test(`${e.text ?? e.label ?? ""}`)).sort((x, y) => y.rect[2] * y.rect[3] - x.rect[2] * x.rect[3])[0]; if (t && (t.rect[1] !== card.rect[1] || t.rect[0] !== card.rect[0])) return "opened in the panel"; }
    return false;
  });
  await escape(c); await sleep(600);
  await step("settings", name, async () => {
    await tapKey(c, /^(shell-settings-menu-trigger|shell-topbar-account-settings-trigger)$/);
    await sleep(600);
    const item = await c.waitFor((e) => /^settings-menu-settings|^settings-menu-item-settings/.test(e.key ?? "") || (/^settings-menu-/.test(e.key ?? "") && /^Settings/.test(e.label ?? e.text ?? "")), 5000);
    if (item) await c.tap(item);
    const dlg = await c.waitFor((e) => /^settings-dialog$|^settings-search-input|^settings-tab-/.test(e.key ?? ""), 8000);
    return dlg ? `open (${dlg.key})` : false;
  });
  await escape(c); await sleep(400); await escape(c); await sleep(600);
  await step("files", name, async () => { await tapKey(c, /^left-rail-btn-files$/); const f = await c.waitFor((e) => /^(files-|dock-files-)/.test(e.key ?? ""), 8000); return f ? `open (${f.key})` : false; });
  await escape(c); await sleep(600);
  await step("music", name, async () => {
    await tapKey(c, /^left-rail-btn-apps$/);
    const m = await c.waitFor((e) => /^apps-built-in-music|^apps-.*music/i.test(e.key ?? "") || /^Music$/.test(e.label ?? e.text ?? ""), 8000);
    if (!m) return false;
    await c.tap(m);
    const sec = await c.waitFor((e) => /^music-/.test(e.key ?? ""), 8000);
    return sec ? `open (${sec.key})` : false;
  });
  await escape(c); await sleep(600);
  await step("restart_state_kept", name, async () => {
    session(arm, name, ["restart"], { env: GPU_ENV });
    const c2 = control(name);
    await composer(c2);
    return (await has(c2, /Parity reply: the stand-in answered/, 20_000)) ? "chat back after restart" : false;
  });
  stopLive();
}

async function realTurn(id: string, account: string[], prompt: string, expect: RegExp, login: boolean) {
  const name = `${NAME}-${id.split("_").at(-1)}`;
  live = name;
  session(arm, name, ["start", ...account, ...(login ? ["--claude-login", "host"] : []), ...engineArgs(arm)], { env: GPU_ENV });
  const c = control(name);
  await composer(c);
  await step(id, name, async () => {
    const model = (await c.find((e) => e.key === "work-models-button"))?.label ?? "";
    // A signed-in copy draws its greeting just after the composer appears and can swallow an early paste: send again
    // until the message row is there.
    for (let i = 0; i < 3; i++) {
      await send(c, prompt);
      if (await c.waitFor((e) => e.role !== "textbox" && (e.text ?? "").includes(prompt), 8000, 100)) break;
    }
    // The prompt itself names the word: only a row other than the sent message counts as the reply.
    const r = await c.waitFor((e) => { const t = `${e.text ?? ""} ${e.label ?? ""}`; return expect.test(t) && !t.includes(prompt); }, 150_000, 80);
    return r ? `reply drawn (${model.slice(0, 60)})` : false;
  });
  stopLive();
}

try {
  if (!ONLY || ["hot_swap", "chat_stand_in", "view_inline", "view_panel", "settings", "files", "music", "restart_state_kept"].some((s) => ONLY.has(s))) await standInCopy();
  if (!ONLY || ONLY.has("chat_real_local")) await realTurn("chat_real_local", ["--account", "signed-out"], "Reply with exactly the word: tangerine", /tangerine/i, true);
  if (!ONLY || ONLY.has("chat_real_cloud")) await realTurn("chat_real_cloud", [], "Reply with exactly the word: marmalade", /marmalade/i, false);
} finally {
  stopLive();
  result.passed = result.steps.filter((s: any) => s.pass).length;
  result.total = result.steps.length;
  save();
  log(`${result.passed}/${result.total} passed`);
}