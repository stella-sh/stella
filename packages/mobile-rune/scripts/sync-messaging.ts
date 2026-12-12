#!/usr/bin/env bun
// Brings Stella Messages from the desktop branch (`feat/messaging`, cut from master) onto the phone
// branch (`feat/messaging-phone`, cut from rune/mobile-p2p). The two are hundreds of commits apart in
// both directions, so nothing merges: the feature's own files are taken whole and the pieces it
// shares with the rest of the app are reported for porting by hand.
//
//   bun packages/mobile-rune/scripts/sync-messaging.ts [--ref origin/feat/messaging] [--dry]
//
// What it does, every run (idempotent):
//  1. `git fetch origin`, resolve the ref.
//  2. Takes whole: the contract (`packages/contracts/backend/social*.ts`) and its awareness helpers,
//     and the desktop feature (`packages/desktop-rune/ui/features/messages/**`); files
//     removed upstream are removed here. The phone never edits these: phone layouts live in
//     `packages/mobile-rune/ui/phone/messages/`, and a phone stand-in for one desktop file goes in
//     `packages/mobile-rune/js/replace/ui/features/messages/<file>` (js/build.ts swaps it in).
//     Also copies the drive.storage view used for the attachment breakdown.
//  3. Takes the `messages` namespace of every desktop locale as upstream has it (keys it removed go),
//     keeping the phone-only `messages.phone.*` (upstream wins where it carries one of them too),
//     and the `calls` namespace (except the desktop screen picker and sharing controls).
//  4. Makes sure `packages/contracts/backend/api.ts` joins every social*.ts contract's Social…Calls/Social…Views.
//  5. Lists imports of the carried files that don't resolve on this branch (shared pieces to bring
//     or stand in for), and the desktop UI files outside the feature that changed upstream since the
//     last sync (to port by hand: the Composer's `people` prop was one).
//  6. Records the synced commit in `packages/mobile-rune/messaging-sync.json`.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dir, "../../..");
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const dry = args.includes("--dry");
const refName = flag("--ref") ?? "origin/feat/messaging";

const git = (...a: string[]) => {
  const r = spawnSync("git", ["-C", root, ...a], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
const gitBuf = (...a: string[]) => {
  const r = spawnSync("git", ["-C", root, ...a], { maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout as Buffer;
};

if (!args.includes("--no-fetch")) git("fetch", "origin", "--quiet");
const sha = git("rev-parse", refName).trim();
const stampPath = join(root, "packages/mobile-rune/messaging-sync.json");
const last: { commit?: string } = existsSync(stampPath) ? JSON.parse(readFileSync(stampPath, "utf8")) : {};
console.log(`sync from ${refName} ${sha.slice(0, 10)}${last.commit ? ` (last ${last.commit.slice(0, 10)})` : ""}`);

const contractHelpers = ["packages/contracts/messages-awareness.ts", "packages/contracts/inert-text.ts"];
const upstreamFiles = git("ls-tree", "-r", "--name-only", sha, "--", "packages/contracts/backend", ...contractHelpers, "packages/desktop-rune/ui/features/messages")
  .split("\n")
  .filter(Boolean)
  .filter((p) => contractHelpers.includes(p) || p.startsWith("packages/desktop-rune/ui/features/messages/") || /^packages\/contracts\/backend\/social[^/]*\.ts$/u.test(p));

// 2. Whole files.
const walk = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)])) : [];
const ours = [
  ...contractHelpers.map((p) => join(root, p)).filter(existsSync),
  ...walk(join(root, "packages/desktop-rune/ui/features/messages")),
  ...readdirSync(join(root, "packages/contracts/backend")).filter((n) => /^social[^/]*\.ts$/u.test(n)).map((n) => join(root, "packages/contracts/backend", n)),
].map((p) => relative(root, p));
const upstreamSet = new Set(upstreamFiles);
let changed = 0;
for (const p of ours) {
  if (upstreamSet.has(p)) continue;
  console.log(`  removed upstream: ${p}`);
  if (!dry) rmSync(join(root, p));
  changed++;
}
for (const p of upstreamFiles) {
  const data = gitBuf("show", `${sha}:${p}`);
  const at = join(root, p);
  if (existsSync(at) && readFileSync(at).equals(data)) continue;
  console.log(`  ${existsSync(at) ? "updated" : "added"}: ${p}`);
  changed++;
  if (dry) continue;
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, data);
}

// The phone's Drive contract predates drive.move and other desktop changes.
// Carry only the storage breakdown the phone's Subscription page uses.
const drive = "packages/contracts/backend/drive.ts";
const view = /^  "drive\.storage": \{\n[\s\S]*?^  \};\n/mu;
const member = git("show", `${sha}:${drive}`).match(view)?.[0];
const localDrive = readFileSync(join(root, drive), "utf8");
const views = "export type DriveViews = {\n";
if (!member || !localDrive.includes(views)) throw new Error("drive.storage view changed shape; update its phone sync");
const withStorage = view.test(localDrive) ? localDrive.replace(view, member) : localDrive.replace(views, views + member);
if (withStorage !== localDrive) {
  console.log("  updated: drive.storage");
  if (!dry) writeFileSync(join(root, drive), withStorage);
  changed++;
}

// 3. Locales: deep-merge the `messages` namespace.
type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const merge = (base: unknown, over: unknown): unknown => {
  if (!isObj(base) || !isObj(over)) return over;
  const out: Json = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in base ? merge(base[k], v) : v;
  return out;
};
const localeDir = "packages/desktop-rune/ui/shared/i18n/locales";
for (const name of git("ls-tree", "--name-only", sha, `${localeDir}/`).split("\n").filter((n) => n.endsWith(".json"))) {
  const theirs = JSON.parse(git("show", `${sha}:${name}`)) as Json;
  if (!theirs.messages) continue;
  const at = join(root, name);
  if (!existsSync(at)) continue;
  const raw = readFileSync(at, "utf8");
  const mine = JSON.parse(raw) as Json;
  // Upstream's namespace as it is (keys it removed go too), with the phone's own `messages.phone` kept under it.
  const minePhone = isObj(mine.messages) ? mine.messages.phone : undefined;
  const theirsMessages = theirs.messages as Json;
  const messages = minePhone === undefined ? theirsMessages : { ...theirsMessages, phone: isObj(theirsMessages.phone) ? merge(minePhone, theirsMessages.phone) : minePhone };
  const next: Json = { ...mine, messages };
  // The camera and audio controls share their words with desktop. A phone never publishes a screen.
  if (isObj(theirs.calls)) {
    const { picker, shareScreen, shareScreenNoAudio, stopSharing, ...calls } = theirs.calls;
    next.calls = calls;
  }
  const text = `${JSON.stringify(next, null, 2)}${raw.endsWith("\n") ? "\n" : ""}`;
  if (text === raw) continue;
  console.log(`  locale: ${name}`);
  changed++;
  if (!dry) writeFileSync(at, text);
}

// 4. The contract's place in the backend's call map.
const apiPath = join(root, "packages/contracts/backend/api.ts");
let api = readFileSync(apiPath, "utf8");
const apiBefore = api;
// Every social*.ts contract that declares its own `Social…Calls` / `Social…Views` joins the backend's call and view maps.
const contractsDir = join(root, "packages/contracts/backend");
for (const file of readdirSync(contractsDir).filter((f) => /^social[\w-]*\.ts$/u.test(f)).sort()) {
  const src = readFileSync(join(contractsDir, file), "utf8");
  const names = [...src.matchAll(/^export type (Social\w*(?:Calls|Views)) = /gmu)].map((m) => m[1]!);
  if (!names.length) continue;
  const from = `./${file.replace(/\.ts$/u, ".js")}`;
  if (!api.includes(`from "${from}"`)) {
    const lines = api.split("\n");
    const lastImport = lines.reduce((at, line, i) => (line.startsWith("import ") ? i : at), -1);
    lines.splice(lastImport + 1, 0, `import type { ${names.join(", ")} } from "${from}";`);
    api = lines.join("\n");
  }
  for (const name of names) {
    if (new RegExp(`&\\s*${name}\\b`, "u").test(api)) continue;
    const target = name.endsWith("Calls") ? "BackendCalls" : "BackendViews";
    api = api.replace(new RegExp(`(export type ${target} = [\\s\\S]*?)(;\\n)`, "u"), `$1 &\n  ${name}$2`);
  }
}
if (api !== apiBefore) {
  console.log("  api.ts: the social contracts' calls and views joined");
  if (!dry) writeFileSync(apiPath, api);
}

// 5a. Imports the carried files make that this branch can't resolve.
const exts = ["", ".ts", ".tsx", ".d.ts", "/index.ts", "/index.tsx"];
const ui = join(root, "packages/desktop-rune/ui");
const resolveSpec = (from: string, spec: string): string | null => {
  let base: string;
  if (spec.startsWith(".")) base = resolve(dirname(join(root, from)), spec);
  else if (spec.startsWith("@/")) base = join(ui, spec.slice(2));
  else if (spec.startsWith("@stella/contracts/")) base = join(root, "packages/contracts", spec.slice("@stella/contracts/".length).replace(/\.js$/u, ""));
  else return "external";
  for (const e of exts) {
    const candidate = base.replace(/\.js$/u, "") + e;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  // A phone stand-in counts (js/replace/<path under packages/desktop-rune>).
  const rel = relative(join(root, "packages/desktop-rune"), base);
  for (const e of exts) if (existsSync(join(root, "packages/mobile-rune/js/replace", rel + e))) return "replaced";
  return null;
};
const missing = new Map<string, string[]>();
for (const p of upstreamFiles.filter((f) => /\.tsx?$/u.test(f))) {
  const at = join(root, p);
  if (!existsSync(at)) continue;
  const src = readFileSync(at, "utf8");
  for (const m of src.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/gu)) {
    const spec = m[1]!;
    if (resolveSpec(p, spec) === null) missing.set(spec, [...(missing.get(spec) ?? []), p.replace("packages/desktop-rune/ui/features/messages/", "")]);
  }
}
if (missing.size) {
  console.log("\nimports that don't resolve here (bring them or stand in for them):");
  for (const [spec, from] of missing) console.log(`  ${spec}  <- ${[...new Set(from)].join(", ")}`);
}

// 5b. Desktop UI outside the feature that changed upstream since the last sync.
if (last.commit && last.commit !== sha) {
  const touched = git("diff", "--stat=200", last.commit, sha, "--", "packages/desktop-rune/ui", ":(exclude)packages/desktop-rune/ui/features/messages", ":(exclude)packages/desktop-rune/ui/shared/i18n/locales").trim();
  if (touched) console.log(`\ndesktop UI changed upstream outside the feature since ${last.commit.slice(0, 10)} (port what the phone needs by hand):\n${touched}`);
}

if (!dry) writeFileSync(stampPath, `${JSON.stringify({ ref: refName, commit: sha, syncedAt: new Date().toISOString() }, null, 2)}\n`);
console.log(`\n${changed} change(s)${dry ? " (dry run)" : ""}`);