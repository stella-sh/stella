#!/usr/bin/env bun
// Bring a checkout to what an installed Stella runs after an update settles: current host/UI boot bundles
// (production UI) and the shared AOT executable (host part + runtime worker) built by the pinned Bun. Leaves a
// current build alone, so consecutive runs share one executable (a rebuilt one starts page-cache cold).
//   bun prepare.ts <checkout>
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

const root = path.resolve(process.argv[2]!);
// VITE_* from the calling shell (an agent inside an installed Stella carries the production backend's) would bake other
// addresses into the boot bundles than the test copy gets from the checkout's .env, so the copy would rebuild them (and
// then the shared executable) mid-run. Build with the checkout's own values, as the copy does.
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v != null && !k.startsWith("VITE_"))) as Record<string, string>;
const run = (cmd: string[], env: Record<string, string> = {}) => spawnSync(cmd[0]!, cmd.slice(1), { cwd: root, encoding: "utf8", env: { ...baseEnv, STELLA_RUNE_UI_MODE: "production", ...env }, maxBuffer: 1 << 26 });
const bun = run(["bun", "packages/desktop-rune/host/services/stella-bun.ts"]).stdout.trim().split("\n").at(-1) || "bun";
const aotDir = path.join(root, "packages/desktop/dist/runtime-aot");
const current = run([bun, "-e", `
  const shared = await import(${JSON.stringify(path.join(root, "packages/node-shared/shared/shared-exe.ts"))});
  const stamps = await import(${JSON.stringify(path.join(root, "packages/node-shared/shared/runtime-source-stamp.ts"))});
  const rec = shared.readSharedExeRecord(${JSON.stringify(root)});
  const ok = !!rec?.file && rec.stamp === stamps.computeRuntimeSourceStamp(${JSON.stringify(root)}) && shared.hostPartCurrent(${JSON.stringify(root)}, rec);
  console.log(ok ? "current " + rec.file : "stale");`]).stdout.trim();
const failed = existsSync(aotDir) && readdirSync(aotDir).some((f) => /^failed-/.test(f));
if (/^current /.test(current) && !failed) { console.error(`[prepare] ${path.basename(root)}: ${current}`); process.exit(0); }
const t0 = Date.now();
const boot = run([bun, "packages/desktop-rune/scripts/build-boot-bundles.ts"]);
if (existsSync(aotDir)) for (const f of readdirSync(aotDir)) if (/^failed-/.test(f)) rmSync(path.join(aotDir, f), { force: true });
const aot = run([bun, "packages/runtime/scripts/build-worker-bytecode.mjs"], { STELLA_BUN_PATH: bun });
const line = (s: string) => s.trim().split("\n").filter(Boolean).at(-1) ?? "";
console.error(`[prepare] ${path.basename(root)} (${current || "unknown"}): boot ${boot.status} ${line(boot.stderr || boot.stdout).slice(0, 160)} | aot ${aot.status} ${line(aot.stdout || aot.stderr).slice(0, 160)} | ${Date.now() - t0} ms`);
process.exit(boot.status === 0 && aot.status === 0 ? 0 : 1);