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
  const linux = read("launcher/linux/stella-launcher.c");
  const windows = read("launcher/windows/stella-launcher.cpp");
  const macPrepare = read("launcher/macos/Sources/StellaLauncher/Prepare.swift");
  const macSetup = read("launcher/macos/Sources/StellaLauncher/SetupReport.swift");
  const macTrial = read("launcher/macos/Sources/StellaLauncher/Trial.swift");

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
      "launcher/linux/stella-launcher.c": quoted(linux, /#define DEPS_REPAIR_FILE "([^"]+)"/),
      "launcher/macos/Sources/StellaLauncher/Prepare.swift": quoted(macPrepare, /static let fileName = "([^"]+)"/),
    });
    if (!windows.includes(`gitDir + L"\\\\${depsRepair}"`)) problems.push(`launcher/windows/stella-launcher.cpp: the deps-repair record is no longer <git dir>\\${depsRepair}`);
  }

  const returnedFrom = quoted(updateOutcomes, /const RETURNED_FROM_FILE = "([^"]+)"/);
  if (!returnedFrom) problems.push("packages/desktop-rune/main/observability/update-outcomes.ts: RETURNED_FROM_FILE not found");
  else same("the returned-from note", returnedFrom, {
    "launcher/common/setup_report.h": quoted(setupReport, /#define RETURNED_FROM_NOTE "([^"]+)"/),
    "launcher/macos/Sources/StellaLauncher/SetupReport.swift": quoted(macSetup, /static let returnedFromNote = "([^"]+)"/),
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
  for (const [file, source] of Object.entries({ "launcher/linux/stella-launcher.c": linux, "launcher/windows/stella-launcher.cpp": windows, "launcher/macos/Sources/StellaLauncher/Prepare.swift": macPrepare })) {
    if (!source.includes('"why"')) problems.push(`${file}: the deps-repair record's "why" is no longer read, which Stella writes`);
  }

  const trial = { "launcher/linux/stella-launcher.c": linux, "launcher/windows/stella-launcher.cpp": windows, "launcher/macos/Sources/StellaLauncher/Trial.swift": macTrial };
  for (const [file, source] of Object.entries(trial)) {
    if (!source.includes("launcher-trial.json")) problems.push(`${file}: the trial record is no longer <root>/launcher-trial.json, which every launcher reads and writes`);
    for (const key of ["candidate", "attempts", "refused"]) {
      if (!source.includes(`"${key}"`)) problems.push(`${file}: the trial record no longer has "${key}", which every launcher reads and writes`);
    }
  }
  return problems;
}