#!/usr/bin/env bun
// Writes `engine/boot-graphs.json`, the graph configs `stella-engine --warm-units` compiles on an install that has not
// booted yet. Run it after a production-mode boot (STELLA_RUNE_UI_MODE=production, the release's VITE_* env) of each
// engine target the release supports, so `.cache/js-graphs/boot-graphs.json` holds what that boot built.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const rune = resolve(import.meta.dir, "..");
const repo = resolve(rune, "../..");
const flag = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const from = resolve(flag("--from") ?? join(rune, ".cache/js-graphs/boot-graphs.json"));
const out = resolve(flag("--out") ?? join(rune, "engine/boot-graphs.json"));
if (!existsSync(from)) {
  console.error(`build-boot-graphs: ${from} is missing; boot the app once in production mode first`);
  process.exit(2);
}
const recorded: Record<string, unknown> = JSON.parse(readFileSync(from, "utf8"));
const rootOf = (config: unknown) => (config as { root?: string }).root;
const relocated: Record<string, unknown> = {};
for (const [kind, config] of Object.entries(recorded)) {
  const root = rootOf(config);
  if (!root) throw new Error(`build-boot-graphs: ${kind} has no root`);
  const text = JSON.stringify(config).split(JSON.stringify(root).slice(1, -1)).join("${root}");
  if (text.includes(JSON.stringify(repo).slice(1, -1))) throw new Error(`build-boot-graphs: ${kind} still names ${repo}`);
  relocated[kind] = JSON.parse(text);
}
writeFileSync(out, `${JSON.stringify(relocated, null, 2)}\n`);
console.log(`build-boot-graphs: ${Object.keys(relocated).join(", ")} -> ${out}`);