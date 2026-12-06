#!/usr/bin/env bun
// Renders the proof View in a stand-in test copy through the real `view` tool and screenshots it, collapsed and with
// every disclosure open, so the View can be checked by eye before the lead publishes it.
//   bun render-view.ts --arm '<Arm>' [--view <file.view.tsx>] --out <dir>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type Arm, control, engineArgs, session, sleep } from "./lib";

const args = process.argv.slice(2);
const flag = (n: string, d?: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const arm: Arm = JSON.parse(flag("--arm")!);
const VIEW = path.resolve(flag("--view", path.join(import.meta.dir, "..", "sub100mb-architecture-proof.view.tsx"))!);
const OUT = path.resolve(flag("--out")!);
mkdirSync(OUT, { recursive: true });
const NAME = "proofview";
const GPU_ENV: Record<string, string> = process.platform === "linux" ? { STELLA_RUNE_WLR_RENDERER: "vulkan", STELLA_RUNE_WLR_DRM: "/dev/dri/renderD128", STELLA_RUNE_VK_ICD: "/usr/share/vulkan/icd.d/nvidia_icd.json" } : {};
const source = readFileSync(VIEW, "utf8");
const script = path.join(OUT, "stand-in.json");
writeFileSync(script, JSON.stringify({ rules: [{ when: "show proof", steps: [{ tools: [{ name: "code", args: { code: `await tools.view({ slug: "sub100mb-architecture-proof", title: "Sub-100 MB proof", source: ${JSON.stringify(source)} }); "shown"` } }] }, { text: "Shown." }] }], fallback: "ok" }));
const shot = (file: string) => { session(arm, NAME, ["settle", "--timeout", "3000"], { allowFail: true, env: GPU_ENV }); session(arm, NAME, ["shot", path.join(OUT, file)], { allowFail: true, env: GPU_ENV }); console.error(`shot ${file}`); };
session(arm, NAME, ["start", "--ai", "stand-in", "--stand-in", script, ...engineArgs(arm), ...args.filter((a) => a === "--default-size")], { env: GPU_ENV });
try {
  const c = control(NAME);
  const box = await c.waitFor((e) => e.role === "textbox" && /^composer-input/.test(e.key ?? ""), 60_000);
  if (!box) throw new Error("no composer");
  await c.tap(box); await c.input([{ type: "paste", text: "show proof" }]); await sleep(250); await c.input([{ type: "key", name: "Enter" }]);
  const ready = await c.waitFor((e) => /Memory by process|No measurements yet|^\d+ MB → \d+ MB$/.test(`${e.text ?? e.label ?? ""}`.trim()), 90_000, 100);
  if (!ready) throw new Error("the View did not draw");
  await sleep(1500);
  const els = await c.elements();
  const headline = els.find((e) => /Memory by process|No measurements yet|^\d+ MB → \d+ MB$/.test(`${e.text ?? e.label ?? ""}`.trim()) && e.rect[2] > 0 && e.rect[3] > 0);
  console.error(`headline ${JSON.stringify(headline && { key: headline.key, rect: headline.rect })}`);
  if (headline) await c.tap(headline);
  await c.waitFor((e) => /^How this was measured$/.test(`${e.text ?? e.label ?? ""}`.trim()) && e.rect[2] > 200, 10_000, 100);
  await sleep(1500);
  shot("view-collapsed.png");
  for (const os of ["macOS", "Windows", "Linux"]) {
    const seg = (await c.elements()).filter((e) => `${e.text ?? e.label ?? ""}`.trim() === os).sort((x, y) => y.rect[3] - x.rect[3])[0];
    if (seg && os !== "Linux") { await c.tap(seg); await c.waitFor((e) => /^\d+ MB$/.test(`${e.text ?? ""}`.trim()) && e.rect[3] > 20, 3000); await sleep(1500); shot(`view-${os.toLowerCase()}.png`); }
    else if (seg) { await c.tap(seg); await sleep(600); }
  }
  for (const title of [/^What the in-engine Host buys$/, /^Everything still works/, /^Memory detail$/, /^How this was measured$/]) {
    const d = (await c.elements()).filter((e) => title.test(`${e.text ?? e.label ?? ""}`.trim())).sort((x, y) => y.rect[3] - x.rect[3])[0];
    if (d) { await c.tap(d); await sleep(600); }
  }
  shot("view-expanded.png");
  const scroller = (await c.elements()).filter((e) => /view|scroll/i.test(e.key ?? "") && e.rect[3] > 300).sort((a, b) => b.rect[2] * b.rect[3] - a.rect[2] * a.rect[3])[0];
  if (scroller?.key) { await c.req("scrollTo", { target: scroller.key, y: "end", spring: 0 }).catch(() => undefined); await sleep(800); shot("view-expanded-end.png"); }
} finally {
  session(arm, NAME, ["stop"], { allowFail: true, env: GPU_ENV });
}