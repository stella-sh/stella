#!/usr/bin/env bun
// Bring a checkout to what an installed Stella runs after an update settles: current host/UI boot bundles
// (production UI) and the shared AOT executable (host part + runtime worker) built by the pinned Bun.
//   bun prepare.ts <checkout>
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

const root = path.resolve(process.argv[2]!);
const run = (cmd: string[], env: Record<string, string> = {}) => spawnSync(cmd[0]!, cmd.slice(1), { cwd: root, encoding: "utf8", env: { ...process.env, STELLA_RUNE_UI_MODE: "production", ...env }, maxBuffer: 1 << 26 });
const bun = run(["bun", "packages/desktop-rune/host/services/stella-bun.ts"]).stdout.trim().split("\n").at(-1) || "bun";
const t0 = Date.now();
const boot = run([bun, "packages/desktop-rune/scripts/build-boot-bundles.ts"]);
const aotDir = path.join(root, "packages/desktop/dist/runtime-aot");
if (existsSync(aotDir)) for (const f of readdirSync(aotDir)) if (/^failed-/.test(f)) rmSync(path.join(aotDir, f), { force: true });
const aot = run([bun, "packages/runtime/scripts/build-worker-bytecode.mjs"], { STELLA_BUN_PATH: bun });
const line = (s: string) => s.trim().split("\n").filter(Boolean).at(-1) ?? "";
console.error(`[prepare] ${path.basename(root)}: boot ${boot.status} ${line(boot.stderr || boot.stdout).slice(0, 160)} | aot ${aot.status} ${line(aot.stdout || aot.stderr).slice(0, 160)} | ${Date.now() - t0} ms`);
process.exit(boot.status === 0 && aot.status === 0 ? 0 : 1);