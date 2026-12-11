import { readFileSync } from "node:fs";
import path from "node:path";

const quoted = (source, pattern) => source.match(pattern)?.[1];

export async function check(root) {
  const read = (file) => readFileSync(path.join(root, file), "utf8");
  const problems = [];
  const checkoutMove = read("packages/desktop-rune/host/kernel/checkout-move.ts");
  const updateOutcomes = read("packages/desktop-rune/main/observability/update-outcomes.ts");
  const sourceKeeper = read("launcher/common/source_keeper.h");
  const setupReport = read("launcher/common/setup_report.h");
  // One launcher for Linux, Windows and macOS: the Rust supervisor (launcher/supervisor).
  const packages = read("launcher/supervisor/src/packages.rs");
  const setup = read("launcher/supervisor/src/setup.rs");
  const trialSource = read("launcher/supervisor/src/trial.rs");
  const launcherPaths = read("launcher/supervisor/src/paths.rs");

  const same = (what, expected, found) => {
    for (const [file, value] of Object.entries(found)) {
      if (value !== expected) problems.push(`${file}: ${what} is ${value === undefined ? "missing" : JSON.stringify(value)}, the app's is ${JSON.stringify(expected)}`);
    }
  };

  const journal = quoted(checkoutMove, /export const APPLY_JOURNAL_FILE = "([^"]+)"/);
  if (!journal) problems.push("packages/desktop-rune/host/kernel/checkout-move.ts: APPLY_JOURNAL_FILE not found");
  else same("the apply journal file", journal, { "launcher/common/source_keeper.h": quoted(sourceKeeper, /#define SK_APPLY_JOURNAL_FILE "([^"]+)"/) });

  const depsRepair = quoted(checkoutMove, /export const DEPS_REPAIR_FILE = "([^"]+)"/);
  if (!depsRepair) problems.push("packages/desktop-rune/host/kernel/checkout-move.ts: DEPS_REPAIR_FILE not found");
  else {
    same("the deps-repair record", depsRepair, {
      "launcher/supervisor/src/packages.rs": quoted(packages, /pub const DEPS_REPAIR_FILE: &str = "([^"]+)"/),
    });
  }

  const returnedFrom = quoted(updateOutcomes, /const RETURNED_FROM_FILE = "([^"]+)"/);
  if (!returnedFrom) problems.push("packages/desktop-rune/main/observability/update-outcomes.ts: RETURNED_FROM_FILE not found");
  else same("the returned-from note", returnedFrom, {
    "launcher/common/setup_report.h": quoted(setupReport, /#define RETURNED_FROM_NOTE "([^"]+)"/),
    "launcher/supervisor/src/setup.rs": quoted(setup, /pub const RETURNED_FROM_NOTE: &str = "([^"]+)"/),
  });

  const sourceKeeperC = read("launcher/common/source_keeper.c");
  const listed = (text) => (text ? [...text.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort().join() : "");
  const appPhases = listed(quoted(checkoutMove, /type JournalPhase = ([^;]+);/));
  const checkedPhases = listed(quoted(checkoutMove, /const PHASES: readonly JournalPhase\[\] = \[([^\]]+)\];/));
  if (appPhases !== checkedPhases) problems.push(`packages/desktop-rune/host/kernel/checkout-move.ts: PHASES (${checkedPhases}) must list every JournalPhase (${appPhases})`);
  const launcherPhases = [...(sourceKeeperC.match(/strcmp\(phase, "[^"]+"\)(?: && strcmp\(phase, "[^"]+"\))*/)?.[0] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort().join();
  if (!appPhases || appPhases !== launcherPhases) problems.push(`launcher/common/source_keeper.c: the apply journal's phases (${launcherPhases}) must be checkout-move.ts JournalPhase's (${appPhases})`);
  const journalKeys = ["from", "to", "phase", "dirty", "at", "receipt"];
  const written = checkoutMove.match(/const \{([^}]+)\} = journal;/)?.[1].split(",").map((key) => key.trim()).sort().join();
  if (written !== [...journalKeys].sort().join()) problems.push(`packages/desktop-rune/host/kernel/checkout-move.ts: the apply journal's fields (${written}) must be the ones the launchers read (${journalKeys})`);
  for (const key of journalKeys) {
    if (!sourceKeeperC.includes(`"${key}"`) && !sourceKeeperC.includes(`\\"${key}\\"`)) problems.push(`launcher/common/source_keeper.c: the apply journal no longer has "${key}", which Stella writes and reads`);
  }
  if (!packages.includes('"why"')) problems.push(`launcher/supervisor/src/packages.rs: the deps-repair record's "why" is no longer read, which Stella writes`);

  // The trial record: older launchers (C, C++, Swift) hand over to the supervisor through it and read it back.
  if (!launcherPaths.includes('"launcher-trial.json"')) problems.push("launcher/supervisor/src/paths.rs: the trial record is no longer <root>/launcher-trial.json, which every launcher reads and writes");
  for (const key of ["candidate", "attempts", "refused"]) {
    if (!trialSource.includes(`"${key}"`)) problems.push(`launcher/supervisor/src/trial.rs: the trial record no longer has "${key}", which every launcher reads and writes`);
  }
  return problems;
}