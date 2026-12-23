#!/usr/bin/env bun
// Builds the engine for day-to-day engine work: its own code unoptimised, its libraries optimised, incremental.
//   bun scripts/quick-engine.ts [<extra cargo build arguments>]
//   bun scripts/session.ts start --engine quick
// Not for performance: measure on `cargo build --release`. The profile is passed here because engine/Cargo.toml
// is part of the engine's version key (scripts/engine-version.mjs), which release builds are pinned by.
import path from "node:path";

const engine = path.resolve(import.meta.dir, "../engine");
const profile = [
  'inherits="dev"',
  "debug=0",
  "incremental=true",
  'package."*".opt-level=2',
  'package."*".debug-assertions=false',
];
const cargo = Bun.spawnSync(
  ["cargo", "build", "--locked", "--features", "hermes", "--profile", "quick", ...profile.flatMap((setting) => ["--config", `profile.quick.${setting}`]), ...process.argv.slice(2)],
  { cwd: engine, stdio: ["inherit", "inherit", "inherit"] },
);
process.exit(cargo.exitCode ?? 1);