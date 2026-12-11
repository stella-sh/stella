// Proof (c): storage probation read from inside a release slot (no .git), off slots.json, with no git process.
//   bun scripts/lib/update-105-e2e/probation-probe.ts <root> <slot commit> <promote-to commit>
// Runs probation.ts (this checkout's, the slot's own copy compiled into its host bytecode can't load alone: no
// node_modules) with STELLA_APP_DIR on <root>/releases/<slot commit>, counts child processes, prints the state, then
// promotes knownGood (as the supervisor does, through release-slots.ts's writer) and reports how long the watch took
// to see probation lift.
import childProcess from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const [root, slotCommit, promoteTo] = process.argv.slice(2);
const slot = path.join(root!, "releases", slotCommit!);
let spawns = 0;
for (const name of ["spawn", "execFile", "exec", "spawnSync", "execFileSync", "execSync"] as const) {
  const original = (childProcess as Record<string, unknown>)[name] as (...args: unknown[]) => unknown;
  (childProcess as Record<string, unknown>)[name] = (...args: unknown[]) => {
    spawns += 1;
    console.log(`  child process: ${String(args[0])} ${JSON.stringify(args[1] ?? "")}`);
    return original(...args);
  };
}
process.env.STELLA_APP_DIR = slot;
process.env.STELLA_APP_ROOT = root;
const probation = await import(path.join(process.cwd(), "packages/node-shared/storage-formats/probation.ts"));
const slots = await import(path.join(process.cwd(), "packages/desktop-rune/main/services/app-source/release-slots.ts"));
console.log(`slot ${slot}: .git ${existsSync(path.join(slot, ".git")) ? "present" : "absent"}`);
const before = await probation.readProbation();
console.log(`before: ${probation.describeProbation(before)}`);
console.log(`  heldFormats: ${JSON.stringify(probation.heldFormats(before))}`);
console.log(`  git/child processes so far: ${spawns}`);
let seenAt = 0;
const lifted = new Promise<void>((resolve) => {
  const stop = probation.watchProbation((state: unknown) => {
    seenAt = performance.now();
    console.log(`watch: ${probation.describeProbation(state)} held=${JSON.stringify(probation.heldFormats(state))}`);
    stop();
    resolve();
  });
});
await Bun.sleep(500);
const promotedAt = performance.now();
const state = await slots.promoteKnownGoodSlot({ installRoot: root, commit: promoteTo });
console.log(`promoted knownGood -> ${state.knownGood.slice(0, 12)} (${state.knownGoodPath})`);
await Promise.race([lifted, Bun.sleep(20_000)]);
const after = await probation.readProbation();
console.log(`after: ${probation.describeProbation(after)}`);
console.log(`  heldFormats: ${JSON.stringify(probation.heldFormats(after))}`);
console.log(`  watch saw the promotion ${seenAt ? `${(seenAt - promotedAt).toFixed(0)} ms` : "never (20 s)"} after the write`);
console.log(`  child processes in total: ${spawns}`);
process.exit(0);