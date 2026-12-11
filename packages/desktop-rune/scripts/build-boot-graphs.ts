#!/usr/bin/env bun
// Writes `engine/boot-graphs.json`: the boot graph configs (`<kind>@<target>`, paths relative to the repository
// root) that `stella-engine --warm-units` compiles on an install that hasn't recorded its own boots yet. Run it after
// a production-mode boot (STELLA_RUNE_UI_MODE=production, the release's VITE_* env) under each engine target the
// release supports, so `.cache/js-graphs/boot-configs/` holds what those boots built.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const rune = resolve(import.meta.dir, "..");
const flag = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const from = resolve(flag("--from") ?? join(rune, ".cache/js-graphs/boot-configs"));
const out = resolve(flag("--out") ?? join(rune, "engine/boot-graphs.json"));
if (!existsSync(from)) {
  console.error(`build-boot-graphs: ${from} is missing; boot the app once in production mode first`);
  process.exit(2);
}
const configs: Record<string, unknown> = {};
for (const name of readdirSync(from).filter((n) => /^[^@]+@[^@]+\.json$/.test(n)).sort()) {
  const config = JSON.parse(readFileSync(join(from, name), "utf8")) as { root?: string; entry?: string };
  if (config.root !== "" || !config.entry || config.entry.startsWith("/")) throw new Error(`build-boot-graphs: ${name} isn't relative to its root`);
  configs[name.slice(0, -".json".length)] = config;
}
if (Object.keys(configs).length === 0) {
  console.error(`build-boot-graphs: no recorded configs in ${from}`);
  process.exit(2);
}
writeFileSync(out, `${JSON.stringify(configs, null, 2)}\n`);
console.log(`build-boot-graphs: ${Object.keys(configs).join(", ")} -> ${out}`);