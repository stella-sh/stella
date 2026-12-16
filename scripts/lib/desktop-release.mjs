// A rehearsal protects an install's ability to open, keep its data, or get the NEXT release.
// Do not gate an in-app change just because the publisher always generates new bundles.
import { engineCompatibility } from "./engine-compatibility.mjs";
import { engineKeyOf, enginePinProblems } from "./release-approval.mjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 }).trim();
export const resolve = (ref) => git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
export const systems = ["darwin", "linux", "win"];
export const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const launcher = "packages/desktop/launcher.json";
const pin = (ref) => JSON.parse(git("show", `${ref}:${launcher}`));
const split = (text) => text.split("\0").filter(Boolean);

// Keep the deny list alongside the cut recipe. Remove a hold deliberately, not by
// starting the next line on a newer master or by dropping a conflicting revert.
export function checkHolds(source) {
  const held = split(git("ls-tree", "-rz", "--name-only", source, "--", "packages/desktop-rune", "packages/contracts/desktop"))
    .filter((file) => /\/(?:meetings\.ts|meetings-service\.ts|MeetingsSection\.tsx|catalog\/(?:exe-inspector|family-tree-chart|instagram-unfollowers|minecraft-shader-checker|qbittorrent-speed-fixer|renpy-extractor|spotify-history)\.)/.test(file));
  if (held.length) throw new Error(`Release line includes held Meetings or Catalog wave 2 files:\n${held.join("\n")}`);
}

// An approval is not a way to turn a master push into a production cut.
export function checkLine(source) {
  checkHolds(source);
  const lines = git("ls-remote", "--heads", "origin", "refs/heads/release-only/stella-*");
  if (!lines.split("\n").some((row) => row.startsWith(`${source}\t`))) {
    throw new Error(`${source} is not the exact tip of a pushed release-only/stella-* line.`);
  }
}

// Match OS-specific *components*, not words like main/windows/full-window.js
// (all platforms) or window_renderer. Unknown shared code covers all systems.
function scope(file) {
  if (/^packaging\/(aur|deb)\/|\/linux[-_/.]|\/hyprland-|[-_.]linux\./.test(file)) return ["linux"];
  if (/^packaging\/winget\/|\/(?:win32|win|windows)[-_.]|(?:^launcher\/|\/platform\/|\/sys\/)windows\/|[_.-]win(?:32)?\.|^packages\/native\/src\/.*\.cpp$/.test(file)) return ["win"];
  if (/\/(?:mac|macos|darwin)[-_/.]|\.(swift|m|mm)$|^packages\/native\/src\/locked_use_/.test(file)) return ["darwin"];
  if (/\/platform\/unix\./.test(file)) return ["darwin", "linux"];
  return systems;
}

function risk(file, base, source) {
  if (/\.(md|mdx|txt)$/.test(file)) return;
  if (/^launcher\//.test(file)) return "launcher";
  // Approval / logging edits to the publisher aren't shipped. Its install
  // tree, scripts, lock rewrite and release trailers can affect old installs.
  if (file === "scripts/publish-app-source.mjs") {
    const delta = git("diff", "--unified=0", base, source, "--", file);
    if (/^[+-].*(?:EXCLUDED_PATHS|KEPT_ROOT_SCRIPTS|lockBun|lockfile|installManifest|shapeInstall|pruneRoot|writeFileSync|rmSync|[`"']Stella-(?:Release|Source):|scripts\/[^ ]+\.ts|packages\/)/m.test(delta)) return "installer";
    return;
  }
  if (/^packaging\/|^scripts\/build-app-bundle\.mjs$|^packages\/desktop\/scripts\/(?:install-deps|prepare-install|postinstall-workspace|lib\/install-set)/.test(file)) return "installer";
  if (/^packages\/(?:desktop-rune\/main\/(?:api\/app-source\.|services\/app-source\/|launcher-client\.)|node-shared\/app-source\/|desktop\/scripts\/(?:draft-deps|remove-draft)|contracts\/(?:app-release|app-source|desktop\/app-source))/.test(file)) return "updater";
  if (/^packages\/(?:node-shared\/storage-formats\/|agent\/src\/storage\/)|(?:^|\/)(?:migrations?\/|[^/]*(?:schema-migrat|storage-format|way-back|step-back|migrate-))/.test(file)) return "storage";
  if (/^(?:workers\/cloud-builder\/src\/(?:app-source|owner-store\/domains\/app-source|.*bootstrap)|packages\/contracts\/backend\/app-source)/.test(file)) return "compat";
  if (/^packages\/desktop-rune\/(?:engine|p2p)\//.test(file)) return "engine";
  if (/^packages\/runtime\/(?:host\/lifecycle[./]|worker\/entry\.)/.test(file)) return "startup";
  if (/^packages\/(?:native\/|hermes-host\/|desktop-rune\/(?:host\/(?:[^/]+$|platform\/engine\.|kernel\/bridge-io\.|services\/(?:boot|bun-guard|hermes-|host-|launch-|main-|window-))|main\/(?:bootstrap|main\.|main-process|app-(?:identity|paths)|data-paths|process-runtime|native-helper|stella-host-runner|runtime-host-adapter|windows-identity|windows\/(?:full-window|shell-window|window-(?:load|manager)))))/.test(file)) return "startup";
  if (/^(?:bun\.lock|bunfig\.toml|(?:packages\/(?:desktop|desktop-rune|runtime)\/)?package\.json)$/.test(file)) return "dependencies";
}

export function releasePlan(baseRef, sourceRef, { extra = [], incoming = sourceRef, engineGo = false } = {}) {
  const base = resolve(baseRef), source = resolve(sourceRef);
  incoming = resolve(incoming);
  checkHolds(source);
  // Not a merge-base diff! Independent cuts each replay their holds. Include
  // both sides of renames and deletions; a removed startup file matters too.
  const files = split(git("diff", "--name-only", "-z", "--no-renames", base, source));
  const before = pin(base), after = pin(source);
  const key = engineKeyOf(root, source);
  const problems = enginePinProblems(after, key);
  if (problems.length) throw new Error(problems.join("\n"));
  const engineChange = key !== engineKeyOf(root, base) || JSON.stringify(before.stellaEngine) !== JSON.stringify(after.stellaEngine);
  if (engineChange && engineGo !== true) throw new Error("Engine changed without --engine-go. Cut again on the last shipped engine.");
  const findings = engineChange ? [] : engineCompatibility(base, source, incoming);
  const risks = [];
  const add = (kind, file, os = scope(file)) => risks.push({ kind, file, os });
  for (const file of files) {
    const kind = risk(file, base, source);
    if (kind) add(kind, file);
  }
  const changed = (a, b) => JSON.stringify(a) !== JSON.stringify(b);
  // A new engine key re-labels *all* asset URLs. An OS-only source change is
  // still OS-only. An unexplained change of pin or binary is not safe to skip.
  if (files.includes(launcher)) {
    const { stellaEngine: oldEngine, ...oldRest } = before;
    const { stellaEngine: newEngine, ...newRest } = after;
    if (changed(oldEngine, newEngine) && !risks.some((item) => item.kind === "engine")) add("engine", launcher);
    if (changed(oldRest, newRest)) add("installer", launcher);
  }
  // Files alone cannot tell whether a chat change removes an old wire field,
  // or an existing helper now performs an irreversible write. Review can add
  // risk but cannot remove a detected gate.
  for (const item of extra) {
    const [kind, os, ...tail] = item.split(":");
    if (!["startup", "updater", "storage", "launcher", "compat", "installer"].includes(kind) || ![...systems, "all"].includes(os) || tail.length) throw new Error(`Invalid added risk ${item}`);
    add(kind, "release review", os === "all" ? systems : [os]);
  }
  if (engineChange) add("engine", "explicit engine release", systems);
  const gates = [];
  for (const os of systems) {
    const kinds = new Set(risks.filter((item) => item.os.includes(os)).map((item) => item.kind));
    if (!kinds.size) continue;
    const full = ["launcher", "installer", "updater"].some((kind) => kinds.has(kind));
    const legs = [full ? "fresh" : "startup"];
    if (kinds.has("storage") && (os === "linux" || !risks.some((r) => r.kind === "storage" && r.os.includes("linux")))) legs.push("old-reader");
    gates.push({ os, legs, launcher: kinds.has("launcher") });
  }
  return { base, source, incoming, engineGo, engineChange, findings, engine: after.stellaEngine.version, files, extra, risks, gates, compatibility: risks.some((r) => r.kind === "compat") };
}

export function checkPrepared(dir, { base, source }) {
  if (!dir) throw new Error("Pass --proof-dir <release folder> from scripts/desktop-release.mjs prepare. No rehearsal is required for in-app changes.");
  const saved = read(path.join(dir, "plan.json"));
  const receipt = read(path.join(dir, "prepared.json"));
  if (receipt.source !== source || receipt.base !== base || receipt.incoming !== saved.incoming || !(receipt.webEntries > 0)) throw new Error("Prepare this exact cut before staging.");
  const plan = releasePlan(base, source, saved);
  if (JSON.stringify(plan) !== JSON.stringify(saved)) throw new Error("Release line, live baseline or risk plan changed. Prepare again before promoting.");
  reviewFindings(plan, dir);
  return plan;
}

// The owner may ship without one OS's rehearsal (say, no machine for it). That is written down for this exact cut in
// gate-waivers.json ({ base, source, waived: { linux: { approvedBy, reason } } }), never as a made-up pass.
function waivedGate(dir, { base, source }, os) {
  const file = path.join(dir, "gate-waivers.json");
  if (!fs.existsSync(file)) return false;
  const saved = read(file), waiver = saved.waived?.[os];
  if (!waiver) return false;
  if (saved.base !== base || saved.source !== source || !waiver.approvedBy?.trim() || !waiver.reason?.trim()) throw new Error(`The ${os} waiver is not for this cut or names no approval.`);
  console.warn(`NOT REHEARSED on ${os}: ${waiver.reason} (approved: ${waiver.approvedBy})`);
  return true;
}

export function checkProof(dir, { base, source, commit, tip }) {
  const plan = checkPrepared(dir, { base, source });
  for (const gate of plan.gates) {
    if (waivedGate(dir, plan, gate.os)) continue;
    const report = read(path.join(dir, `${gate.os}.json`));
    if (report.verdict !== "pass" || report.candidate?.commit !== commit || !report.candidate.signed || !report.candidate.staged ||
        report.candidate.source !== "real Artifacts, staged" || report.liveTip !== tip || !report.platform?.startsWith(`${gate.os}-`) || (gate.launcher && !report.launcher?.custom)) {
      throw new Error(`No passing signed ${gate.os} rehearsal for ${tip} → ${commit}${gate.launcher ? " on the candidate launcher" : ""}.`);
    }
    if (plan.engineChange && !report.legs.some((leg) => leg.steps.some((s) => s.step === "idle chat" && s.ok && Number.parseInt(s.detail, 10) > 60))) {
      throw new Error(`No minute-plus idle chat on the new engine on ${gate.os}.`);
    }
    for (const name of gate.legs) {
      const leg = report.legs.find((l) => l.leg === name);
      if (!leg?.ok || leg.skipped || !leg.steps?.length || leg.steps.some((s) => !s.ok)) throw new Error(`Missing or failed ${gate.os} ${name}.`);
    }
  }
  if (plan.compatibility) {
    const compat = read(path.join(dir, "compat.json"));
    if (compat.source !== source || compat.base !== base || compat.verdict !== "pass" || !compat.evidence?.trim()) throw new Error("Prove the previous client's contract against the candidate backend before deployment.");
  }
  return plan;
}
export function reviewFindings(plan, dir) {
  if (!plan.findings.length) return;
  const evidence = read(path.join(dir, "engine-review.json"));
  if (evidence.base !== plan.base || evidence.source !== plan.source || evidence.incoming !== plan.incoming ||
      !plan.findings.every(({ file }) => typeof evidence.proof?.[file] === "string" && evidence.proof[file].trim())) {
    throw new Error("Hold code needing a newer engine or record real old-engine proof for each flagged file.");
  }
}
