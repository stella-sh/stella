#!/usr/bin/env node
// Prints the stella-engine version of a commit (default HEAD): the first 12 hex digits of its engine
// key (scripts/lib/release-approval.mjs engineKeyOf: packages/desktop-rune/engine plus the in-repo
// crates it links, ../p2p). The publish workflow names builds with it, and pin-rune-engine.mjs,
// approve-release.mjs and the app-source and bundle publishers check pins against the same key.
//   node scripts/engine-version.mjs [<commit>] [--full]

import path from "node:path";
import { fileURLToPath } from "node:url";
import { engineKeyOf } from "./lib/release-approval.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const commit = args.find((arg) => !arg.startsWith("--")) ?? "HEAD";
const key = engineKeyOf(repoRoot, commit);
if (!key) {
  console.error(`engine-version: ${commit} has no packages/desktop-rune/engine`);
  process.exit(1);
}
console.log(args.includes("--full") ? key : key.slice(0, 12));
