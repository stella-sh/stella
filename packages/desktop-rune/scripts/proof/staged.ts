// Staged restart update, as an installed Stella takes one: a signed-out copy runs from its own clone (--installed) whose origin is a
// scratch bare repo; a commit there touches a workspace package (packages/contracts), a UI file that imports @stella/*
// and a Host kernel file. The release fetch needs the cloud's source access, so the commit is written straight to the
// clone's stella-upstream ref and the app's own update service prepares and applies it with a restart; the first boot
// after the restart must compile 0 units (VM arms; the Bun host has no unit cache).
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { type Arm, control, engineArgs, readMetrics, readRun, session, sleep } from "./lib";

const git = (cwd: string, ...a: string[]) => { const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...a], { cwd, encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr.slice(-400)}`); return r.stdout.trim(); };
// Processes whose command line runs from this walk's clone: an engine that restarted itself for the update is not the
// one session.ts started, so its stop leaves it running (reparented to init/launchd).
const fromClone = (clone: string): number[] => {
  const rows = process.platform === "win32"
    ? spawnSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }"], { encoding: "utf8" }).stdout ?? ""
    : spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout ?? "";
  const want = process.platform === "win32" ? clone.toLowerCase().replaceAll("/", "\\") : clone;
  return rows.split(/\r?\n/).flatMap((l) => { const m = /^\s*(\d+)\s+(.*)$/.exec(l); return m && Number(m[1]) !== process.pid && (process.platform === "win32" ? m[2]!.toLowerCase().replaceAll("/", "\\") : m[2]!).includes(want) ? [Number(m[1])] : []; });
};
const firstFile = (dir: string, test: (f: string, text: string) => boolean): string | undefined => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory() && e.name !== "node_modules") { const hit = firstFile(f, test); if (hit) return hit; }
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.d\.ts$/.test(e.name) && test(f, readFileSync(f, "utf8"))) return f;
  }
};

export async function stagedUpdate(arm: Arm, out: string, name: string, env: Record<string, string>, log: (...a: unknown[]) => void): Promise<string | false | { skip: string }> {
  const base = path.join(out, "staged");
  rmSync(base, { recursive: true, force: true });
  mkdirSync(base, { recursive: true });
  const bare = path.join(base, "origin.git"), clone = path.join(base, "app"), work = path.join(base, "work");
  const sha = git(arm.checkout, "rev-parse", "HEAD");
  git(base, "clone", "-q", "--bare", arm.checkout, bare);
  git(bare, "branch", "-f", "proof-base", sha);
  git(bare, "symbolic-ref", "HEAD", "refs/heads/proof-base");
  git(base, "clone", "-q", "-b", "proof-base", bare, clone);
  for (const f of git(arm.checkout, "ls-files", "--others", "--ignored", "--exclude-standard", "--", ".env*", "packages/desktop-rune/.env*").split("\n").filter(Boolean)) copyFileSync(path.join(arm.checkout, f), path.join(clone, f));
  log("staged: installing deps in the clone");
  if (spawnSync("bun", ["run", "deps", "desktop"], { cwd: clone, stdio: "ignore", timeout: 1_200_000 }).status !== 0) throw new Error("bun run deps desktop failed in the clone");
  spawnSync("bun", [path.join(import.meta.dir, "prepare.ts"), clone], { stdio: "inherit", env: { ...process.env, ...arm.env } });
  // The copy's jail shows it only its own checkout: the engine goes into the clone.
  let engine = arm.engine;
  if (engine !== "pinned") {
    engine = path.join(clone, "packages/desktop-rune/engine/target/release", path.basename(arm.engine));
    mkdirSync(path.dirname(engine), { recursive: true });
    if (spawnSync("cp", ["--reflink=auto", arm.engine, engine]).status !== 0) copyFileSync(arm.engine, engine);
  }
  const cArm: Arm = { ...arm, checkout: clone, engine };
  // Signed out, not on the stand-in: a stand-in copy is a draft copy (STELLA_DRAFT_COPY), and a draft never moves its checkout.
  env = { ...env, STELLA_RUNE_BOOT_TRACE: "1" };
  session(cArm, name, ["start", "--account", "signed-out", "--installed", ...engineArgs(cArm)], { env });
  try {
    let c = control(name);
    if (!(await c.waitFor((e) => e.role === "textbox" && /^composer-input/.test(e.key ?? ""), 60_000))) return false;
    // An installed Stella has run a while before an update reaches it (PROOF_STAGED_SETTLE_S; 0 = right after its first boot).
    await sleep(Number(process.env.PROOF_STAGED_SETTLE_S ?? 120) * 1000);
    git(base, "clone", "-q", "-b", "proof-base", bare, work);
    const stamp = Date.now();
    const contracts = existsSync(path.join(work, "packages/contracts/server-clock.ts")) ? path.join(work, "packages/contracts/server-clock.ts") : firstFile(path.join(work, "packages/contracts"), () => true);
    const ui = firstFile(path.join(work, "packages/desktop-rune/ui"), (f, t) => /from "@stella\//.test(t) && /\.tsx$/.test(f));
    const kernel = path.join(work, "packages/desktop-rune/host/kernel/host-scope.ts");
    for (const f of [contracts, ui, kernel]) { if (!f || !existsSync(f)) throw new Error(`no file to change (${f})`); appendFileSync(f, `\nexport const proofStagedUpdate${stamp} = ${stamp};\n`); }
    git(work, "add", "-A");
    git(work, "-c", "user.name=proof", "-c", "user.email=proof@invalid", "commit", "-qm", "proof: staged restart update");
    git(work, "push", "-q", "origin", "proof-base");
    const target = git(work, "rev-parse", "HEAD");
    git(clone, "fetch", "-q", bare, "+refs/heads/proof-base:refs/remotes/stella-upstream/main");
    // As an installed Stella meets an update: the service sees the newer release, prepares it in the background (the
    // update gate warms its units), and only then is it applied.
    const tPrep = Date.now();
    let prepared = false;
    while (!prepared && Date.now() - tPrep < 300_000) {
      prepared = await c.evalHost(`const s = main.state.appSourceService; s.upstreamTracked = true; await s.refresh(); return Boolean(await s.preparer.recordFor(${JSON.stringify(sha)}, ${JSON.stringify(target)}));`).catch(() => false);
      if (!prepared) await sleep(3000);
    }
    log(`staged: ${prepared ? "prepared" : "not prepared"} after ${Math.round((Date.now() - tPrep) / 1000)} s`);
    const hostLog = () => readFileSync(path.join(readRun(name).runDir, "host.log"), "utf8");
    const logAt = hostLog().length;
    const marks = readMetrics(name).length;
    const ctl = readRun(name).ctlPort;
    const applied = await c.evalHost(`const s = main.state.appSourceService; s.upstreamTracked = true; return await s.applyUpstream();`, 300_000).catch((e) => ({ error: String(e) }));
    log("staged: apply", JSON.stringify(applied).slice(0, 300));
    let how = "applied with Update";
    if (applied && typeof applied === "object" && "ok" in applied && applied.ok === false) {
      // A prepared release an installed Stella follows installs itself: by now it may be in already.
      await sleep(5000);
      if (applied.reason !== "nothing" || (git(clone, "rev-parse", "HEAD") !== target && !hostLog().slice(logAt).match(/relaunch|restart|handover/i))) throw new Error(`applyUpstream refused: ${JSON.stringify(applied).slice(0, 300)}`);
      how = "installed by itself once prepared";
    }
    const warmed = () => (hostLog().slice(logAt).match(/[^\n]*(units-warmed|warm-units)[^\n]*/g) ?? []).slice(-3);    const t2 = Date.now();
    let back = false;
    while (Date.now() - t2 < 180_000 && !back) {
      await sleep(1000);
      try { if (readRun(name).ctlPort !== ctl || Date.now() - t2 > 20_000) { c = control(name); back = !!(await c.find((e) => e.role === "textbox" && /^composer-input/.test(e.key ?? ""))); } } catch {}
    }
    const head = git(clone, "rev-parse", "HEAD");
    if (!back || head !== target) return false;
    const builds = readMetrics(name).slice(marks).filter((m) => typeof m.uncached === "number");
    const vm = !!arm.env?.STELLA_JS_HOST && arm.env.STELLA_JS_HOST !== "bun";
    const compiled = builds.reduce((s, m) => s + m.uncached, 0);
    const detail = builds.map((m) => `${m.name ?? m.kind ?? "?"} ${m.uncached}`).join(", ");
    const prep = `${prepared ? `prepared in ${Math.round((Date.now() - tPrep) / 1000)} s` : "no finished preparation"}, ${how}`;
    if (!vm) return `${prep}; update applied with a restart, UI back on ${head.slice(0, 10)} (Bun host: no unit cache)`;
    if (!builds.length) throw new Error("no boot build marks after the restart");
    return compiled === 0 ? `${prep}; first boot after the update compiled 0 units (${detail}); prewarm: ${warmed().join(" | ").slice(0, 200)}` : (() => { throw new Error(`${prep}; first boot after the update compiled ${compiled} units (${detail})`); })();
  } finally {
    session(cArm, name, ["shot", path.join(out, "shots", `${arm.label}-staged_update-after.png`)], { allowFail: true, env });
    session(cArm, name, ["stop"], { allowFail: true, env });
    const left = fromClone(clone);
    for (const pid of left) { try { process.kill(pid, "SIGTERM"); } catch {} }
    if (left.length) { await sleep(3000); for (const pid of fromClone(clone).filter((p) => left.includes(p))) { try { process.kill(pid, "SIGKILL"); } catch {} } log(`staged: stopped ${left.length} process(es) left running from the clone: ${left.join(", ")}`); }
  }
}