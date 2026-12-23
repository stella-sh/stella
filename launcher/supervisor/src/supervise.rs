//! One run of Stella under the supervisor: spawn into a contained tree, serve the control channel (fd 3 /
//! reconnect socket / named pipe, for the whole run), read the spawn's status file, decide at the ready
//! timeout by freezing the tree and re-reading the record (TLA+ M1/M3/M4), promote knownGood only after the
//! stable time with real ready evidence (M8), and empty the tree before anything starts again (M2).
use crate::platform::{self, Child, Conn, Exit, SpawnSpec};
use crate::util::{self, monotonic, short};
use crate::slots::{self, Slots};
use crate::{log, Ctx};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const OUTPUT_LINES: usize = 40;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Quit,
    Relaunch,
    Crashed,
    Failed,
}

#[derive(Debug, Clone)]
pub struct Outcome {
    pub kind: Kind,
    pub reason: String,
    pub detail: String,
    pub termination: String,
    pub phase: String,
    pub ready: bool,
    pub stable: bool,
    pub since_ready: f64,
    pub output: Vec<String>,
    pub shutdown: bool,
}

/// What to start: a slot of the install and the runtimes it pins.
#[derive(Debug, Clone)]
pub struct Launch {
    pub dir: PathBuf,
    pub rel: String,
    pub commit: String,
    pub engine: PathBuf,
    pub engine_version: String,
    pub bun: PathBuf,
}

enum Ev {
    Line(u64, String),
    Closed(u64),
}

const PHASES: [&str; 3] = ["host-connected", "window-painted", "ready"];
fn rank(p: &str) -> i32 {
    PHASES.iter().position(|x| *x == p).map(|i| i as i32).unwrap_or(-1)
}

/// The spawn's status record, read only when it is this spawn's (its pid in the tree, its gen when written).
#[derive(Debug, Clone, Default)]
pub struct Status {
    pub phase: String,
    pub turn_fresh: bool,
    pub pid: u32,
}

fn read_status(path: &PathBuf, gen: u64, live: u64, child: &mut Child) -> Option<Status> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    let pid = u32::try_from(v.get("pid")?.as_u64()?).ok()?;
    if live > 0 && (v["spawnGen"] != gen || v["live"] != live) {
        return None;
    }
    if let Some(g) = v.get("spawnGen").and_then(|g| g.as_u64()) {
        if g != gen {
            return None;
        }
    }
    if !child.owns_pid(pid) {
        return None;
    }
    let fresh = |key: &str| {
        v.get(key)
            .and_then(|t| t.as_str())
            .map(|t| parse_iso_ms(t).map(|ms| util::wall_ms() - ms < 30_000).unwrap_or(false))
            .unwrap_or(false)
    };
    let turn = v.get("turn").and_then(|t| t.as_bool()).unwrap_or(false) && (fresh("turnAt") || fresh("at"));
    Some(Status { phase: v.get("phase").and_then(|p| p.as_str()).unwrap_or("").to_string(), turn_fresh: turn, pid })
}

fn parse_iso_ms(t: &str) -> Option<i64> {
    // 2026-12-11T06:34:44.123Z
    let b = t.as_bytes();
    if b.len() < 19 {
        return None;
    }
    let n = |a: usize, l: usize| t.get(a..a + l)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, s) = (n(0, 4)?, n(5, 2)?, n(8, 2)?, n(11, 2)?, n(14, 2)?, n(17, 2)?);
    let ms = if b.len() >= 23 && b[19] == b'.' { n(20, 3).unwrap_or(0) } else { 0 };
    let (yy, mm) = if mo <= 2 { (y - 1, mo + 9) } else { (y, mo - 3) };
    let era = yy.div_euclid(400);
    let yoe = yy - era * 400;
    let doy = (153 * mm + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some(((days * 86400 + h * 3600 + mi * 60 + s) * 1000) + ms)
}

struct Writers {
    conns: HashMap<u64, Conn>,
    newest: Option<u64>,
}
impl Writers {
    fn send(&mut self, id: Option<u64>, line: &str) -> bool {
        let Some(id) = id.or(self.newest) else { return false };
        match self.conns.get_mut(&id) {
            Some(c) => c.write_all(line.as_bytes()).is_ok(),
            None => false,
        }
    }
}

fn reader(id: u64, conn: Conn, tx: Sender<Ev>) {
    std::thread::spawn(move || {
        let r = BufReader::new(conn);
        for line in r.lines() {
            match line {
                Ok(l) => {
                    if tx.send(Ev::Line(id, l)).is_err() {
                        return;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = tx.send(Ev::Closed(id));
    });
}

fn base_env(ctx: &Ctx) -> Vec<(String, String)> {
    let stripped = [
        // An agent restarting Stella must not make the updater look like that agent to the checkout guard.
        "STELLA_AGENT_ID", "STELLA_DRAFTS_DIR", "STELLA_RUNNING_APP_DIR",
        "STELLA_LAUNCHER_KEY_FILE", "STELLA_LAUNCHER_ROOT", "ELECTRON_RUN_AS_NODE", "STELLA_V2_DEV_DATA_DIR", "STELLA_APP_DIR",
        "STELLA_RUNTIME_STATE_DIR", "STELLA_DEV_RESTART_REQUEST_FILE", "STELLA_DEV_USER_QUIT_REQUEST_FILE", "STELLA_ELECTRON_DEV_RUNNER_PID",
        "STELLA_ELECTRON_READY_FILE", "NODE_OPTIONS", "STELLA_LAUNCHER_RTTIME_RELAUNCHED", "STELLA_LAUNCHER_ENGINE", "STELLA_LAUNCHER_ENGINE_BIN",
        "STELLA_RUNE_ROOT", "STELLA_RUNE_BUN", "STELLA_RUNE_SERVICES", "STELLA_LAUNCHER_PIPE", "STELLA_LAUNCHER_SOCKET",
        "STELLA_LAUNCHER_STATUS_FILE", "STELLA_LAUNCHER_SPAWN_GEN", "STELLA_PREBUILT_RELEASE", "STELLA_SUPERVISOR_SLOTS",
        "STELLA_SUPERVISOR_LIVE", "STELLA_SUPERVISOR_PENDING_HOST", "STELLA_RUNE_RETAINED_HOST_ID",
    ];
    let harness = [
        "STELLA_DEV_HARNESS", "STELLA_DEV_HARNESS_STORAGE_KEY", "STELLA_V2_DEV_USER_DATA_DIR", "STELLA_REMOTE_DEBUG_PORT",
        "STELLA_DEV_HARNESS_SESSION_TOKEN", "STELLA_DRAFT_COPY", "STELLA_DRAFT_AI", "STELLA_STAND_IN_SCRIPT", "STELLA_LENT_AI_FILE",
    ];
    let test_key = std::env::var("STELLA_LAUNCHER_KEY_FILE").map(|v| !v.is_empty()).unwrap_or(false);
    let mut env: Vec<(String, String)> = std::env::vars()
        .filter(|(k, _)| !stripped.iter().any(|key| k.eq_ignore_ascii_case(key)))
        .filter(|(k, _)| (ctx.paths.isolated && test_key) || !harness.contains(&k.as_str()))
        .filter(|(k, _)| !(ctx.paths.isolated && k == "STELLA_DATA_DIR"))
        .collect();
    if !env.iter().any(|(k, _)| k == "STELLA_RELEASES_URL") {
        env.push(("STELLA_RELEASES_URL".into(), crate::config::get().releases_url.clone()));
    }
    env
}

fn set(env: &mut Vec<(String, String)>, k: &str, v: impl Into<String>) {
    env.retain(|(x, _)| x != k);
    env.push((k.into(), v.into()));
}

/// The app release namespace the install's ratchet names (app-release-state, then app-release-floors: the launcher
/// writes them when it installs a release, before Stella's first start): the branch's line, else the only namespace
/// there. A fresh install has no checkout to read its upstream remote from, and without the namespace the app can't
/// find its release channel.
fn release_namespace(root: &std::path::Path, branch: &str) -> Option<String> {
    let token = |s: &str, max: usize| !s.is_empty() && s.len() <= max && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    let mut lines: Vec<(String, String)> = vec![];
    for (file, header) in [("app-release-state", "stella-app-release-state 1"), ("app-release-floors", "stella-app-release-floors 1")] {
        let Ok(text) = std::fs::read_to_string(root.join(file)) else { continue };
        let mut rows = text.lines();
        if rows.next() != Some(header) {
            continue;
        }
        for row in rows {
            let parts: Vec<&str> = row.split(' ').collect();
            if let [ns, br, key, floor] = parts[..] {
                if token(ns, 95) && ns != "." && ns != ".." && token(br, 63) && token(key, 95) && !floor.is_empty() && floor.chars().all(|c| c.is_ascii_digit()) {
                    lines.push((ns.to_string(), br.to_string()));
                }
            }
        }
    }
    if let Some((ns, _)) = lines.iter().find(|(_, br)| br == branch) {
        return Some(ns.clone());
    }
    let first = lines.first()?.0.clone();
    lines.iter().all(|(ns, _)| *ns == first).then_some(first)
}

/// The namespace for an install with no release record (an install a launcher before #105.1 made from the bundle:
/// slots.json, no app-release-state, a checkout with no remote): the launcher's namespace override, the checkout's
/// stella-upstream remote, else what the backend offers (or, offline, the published app's namespace).
fn fallback_namespace(ctx: &Ctx) -> Option<String> {
    if let Some(ns) = std::env::var("STELLA_LAUNCHER_APP_NAMESPACE").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
        return Some(ns);
    }
    if let Some(ns) = upstream_remote_url(&ctx.paths.app()).and_then(|u| crate::install::namespace_from_url(&u)) {
        return Some(ns);
    }
    if ctx.opts.source.is_some() {
        return None;
    }
    crate::install::known_or_bootstrap_namespace(&ctx.backend_url())
}

/// remote.stella-upstream.url from a checkout's git config (its .git folder, or the common dir a .git file names).
fn upstream_remote_url(app: &std::path::Path) -> Option<String> {
    let dot = app.join(".git");
    let gitdir = if dot.is_dir() {
        dot
    } else {
        let line = std::fs::read_to_string(&dot).ok()?;
        let p = std::path::PathBuf::from(line.trim().strip_prefix("gitdir:")?.trim());
        let p = if p.is_absolute() { p } else { app.join(p) };
        match std::fs::read_to_string(p.join("commondir")) {
            Ok(c) => {
                let c = std::path::PathBuf::from(c.trim());
                if c.is_absolute() { c } else { p.join(c) }
            }
            Err(_) => p,
        }
    };
    let text = std::fs::read_to_string(gitdir.join("config")).ok()?;
    let mut inside = false;
    for raw in text.lines() {
        let line = raw.trim();
        if line.starts_with('[') {
            let header: String = line.trim_start_matches('[').trim_end_matches(']').split_whitespace().collect::<Vec<_>>().join(" ");
            inside = header == "remote \"stella-upstream\"";
            continue;
        }
        if inside {
            if let Some((k, v)) = line.split_once('=') {
                if k.trim().eq_ignore_ascii_case("url") {
                    let v = v.trim().trim_matches('"').to_string();
                    if !v.is_empty() {
                        return Some(v);
                    }
                }
            }
        }
    }
    None
}

pub fn environment(ctx: &Ctx, launch: &Launch, gen: u64, status: &PathBuf, channel_name: &str) -> Vec<(String, String)> {
    let c = crate::config::get();
    let mut env = base_env(ctx);
    let sep = if cfg!(windows) { ";" } else { ":" };
    let path = env.iter().find(|(k, _)| k.eq_ignore_ascii_case("PATH")).map(|(_, v)| v.clone()).unwrap_or_else(|| "/usr/local/bin:/usr/bin:/bin".into());
    let mut dirs: Vec<String> = vec![];
    if let Some(d) = launch.bun.parent() {
        dirs.push(d.display().to_string());
    }
    if let Some(g) = ctx.git.as_ref().and_then(|g| g.parent()) {
        dirs.push(g.display().to_string());
    }
    dirs.push(path);
    set(&mut env, if cfg!(windows) { "Path" } else { "PATH" }, dirs.join(sep));
    set(&mut env, "STELLA_LAUNCHER", "1");
    set(&mut env, "VITE_STELLA_BACKEND_URL", ctx.backend_url());
    set(&mut env, "STELLA_LAUNCHER_DATA_DIR", ctx.paths.root.display().to_string());
    set(&mut env, "STELLA_LAUNCHER_VERSION", c.version.to_string());
    set(&mut env, "STELLA_LAUNCHER_PUBLISHED", if c.published { "1" } else { "0" });
    set(&mut env, "STELLA_LAUNCHER_INSTANCE", ctx.instance.clone());
    set(&mut env, "STELLA_LAUNCHER_STARTUP_INFO", "1");
    set(&mut env, "STELLA_LAUNCHER_HANDOVER", "1");
    set(&mut env, "STELLA_LAUNCHER_SIGN_COMMIT", "1");
    set(&mut env, "STELLA_LAUNCHER_SUPERVISOR", "rust");
    set(&mut env, "STELLA_SUPERVISOR_SLOTS", "1");
    set(&mut env, "STELLA_SUPERVISOR_LIVE", "1");
    set(&mut env, "STELLA_SUPERVISOR_PENDING_HOST", "1");
    set(&mut env, "STELLA_APP_ROOT", ctx.paths.root.display().to_string());
    set(&mut env, "STELLA_SOURCE_DIR", ctx.paths.app().display().to_string());
    if launch.rel.starts_with("releases/") || launch.dir.join(".stella-prebuilt-release.json").is_file() {
        set(&mut env, "STELLA_PREBUILT_RELEASE", "1");
    }
    set(&mut env, "STELLA_LAUNCHER_SPAWN_GEN", gen.to_string());
    crate::quiet::apply_env(&mut env);
    if let Some(q) = crate::quiet::get() {
        log!("launcher: quiet restart ({q})");
    }
    set(&mut env, "STELLA_LAUNCHER_STATUS_FILE", status.display().to_string());
    if cfg!(windows) {
        set(&mut env, "STELLA_LAUNCHER_PIPE", channel_name);
    } else if !channel_name.is_empty() {
        set(&mut env, "STELLA_LAUNCHER_SOCKET", channel_name);
    }
    set(&mut env, "STELLA_BUN_PATH", launch.bun.display().to_string());
    if let Some(g) = &ctx.git {
        set(&mut env, "STELLA_GIT_BIN", g.display().to_string());
        // The runtime's helpers (git-remote-https), as the Swift launcher exported them.
        for (k, v) in crate::git_runtime::runtime_env(g) {
            set(&mut env, k, v);
        }
    }
    if let Some(k) = &ctx.keeper {
        set(&mut env, "STELLA_LAUNCHER_PUBKEY", k.spki());
        if let Some(t) = &ctx.tree_key {
            set(&mut env, "STELLA_LAUNCHER_TREE_KEY", t.clone());
        }
    }
    if !ctx.opts.source.is_some() {
        set(&mut env, "STELLA_LAUNCHER_UPSTREAM_BRANCH", "rune");
    }
    if !env.iter().any(|(k, v)| k == "STELLA_APP_RELEASE_NAMESPACE" && !v.trim().is_empty()) {
        if let Some(ns) = release_namespace(&ctx.paths.root, "rune").or_else(|| fallback_namespace(ctx)) {
            set(&mut env, "STELLA_APP_RELEASE_NAMESPACE", ns);
        }
    }
    set(&mut env, "CHROME_DESKTOP", "stella.desktop");
    if ctx.paths.isolated {
        set(&mut env, "STELLA_LAUNCHER_USER_DATA_DIR", ctx.paths.isolated_user_data().display().to_string());
        set(&mut env, "STELLA_DATA_DIR", ctx.paths.isolated_home().display().to_string());
        set(&mut env, "STELLA_V2_DEV_DATA_DIR", ctx.paths.isolated_home().display().to_string());
    }
    set(&mut env, "STELLA_LAUNCHER_ENGINE", "rune");
    set(&mut env, "STELLA_RUNE_SERVICES", "1");
    set(&mut env, "STELLA_RUNE_ROOT", launch.dir.join("packages").join("desktop-rune").display().to_string());
    set(&mut env, "STELLA_RUNE_BUN", launch.bun.display().to_string());
    set(&mut env, "MIMALLOC_PURGE_DELAY", "0");
    env.retain(|(k, _)| k != "BUN_RUNTIME_TRANSPILER_CACHE_PATH");
    env
}

fn live_changed(ctx: &Ctx, s: &Slots, active: &Slots, live: u64, staged: bool) -> bool {
    let target = s.selected();
    let id = target.live_id(&ctx.instance, ctx.gen);
    let accepted = staged && s.pending_host.is_none() && id == live && target.active == active.active && target.active_path == active.active_path;
    (id > live || accepted) && slots::slot_ok(&ctx.paths.at(&target.active_path))
}

fn live_slot(ctx: &Ctx, active: &Slots, live: u64, staged: bool) -> Option<Slots> {
    let changed = |s: &Slots| live_changed(ctx, s, active, live, staged);
    if !matches!(slots::read(&ctx.paths), slots::Read::Ok(s) if changed(&s)) { return None; }
    slots::update(&ctx.paths, |_| Ok(None)).ok()?.filter(changed)
}

/// Whether `head` is `started` with history added and not one file changed: Stella moves the checkout onto such a merge
/// without a restart, as when another computer took the same update.
fn same_files(git: &std::path::Path, app: &std::path::Path, started: &str, head: &str) -> bool {
    let run = |args: &[&str]| {
        let mut c = std::process::Command::new(git);
        platform::hide_window(&mut c);
        c.args(args).current_dir(app).stdin(std::process::Stdio::null()).output().ok().filter(|o| o.status.success())
    };
    let tree = |commit: &str| run(&["rev-parse", "--verify", "--quiet", &format!("{commit}^{{tree}}")]).map(|o| o.stdout);
    matches!((tree(started), tree(head)), (Some(a), Some(b)) if a == b) && run(&["merge-base", "--is-ancestor", started, head]).is_some()
}

/// Points refs/stella/known-good at the checkout's HEAD while that holds what `commit` started with, and names it.
fn record_checkout(ctx: &Ctx, commit: &str) -> Result<String, String> {
    let app = ctx.paths.app();
    let Some(git) = ctx.git.as_ref().filter(|_| app.join(".git").exists()) else { return Ok(commit.into()) };
    let head = slots::read_head_plain(&app).or_else(|| slots::git_head(git, &app)).ok_or("the checkout's HEAD can't be read")?;
    if head != commit && !same_files(git, &app, commit, &head) {
        return Err(format!("the checkout is at {}, which isn't what {} started with", short(&head), short(commit)));
    }
    use std::process::{Command, Stdio};
    let mut child = Command::new(git);
    platform::hide_window(&mut child);
    let mut child = child.args(["update-ref", "--stdin"]).current_dir(&app)
        .stdin(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| e.to_string())?;
    let sent = writeln!(child.stdin.take().unwrap(), "verify HEAD {head}\nupdate refs/stella/known-good {head}");
    let result = child.wait_with_output().map_err(|e| e.to_string())?;
    if sent.is_err() || !result.status.success() {
        return Err(format!("checkout no longer at {} or busy: {}", short(&head), String::from_utf8_lossy(&result.stderr).trim()));
    }
    Ok(head)
}

/// The version that reached stable, as slots.json names it now; None when slots.json chose another meanwhile.
fn promote_known_good(ctx: &Ctx, expected: &Slots, live: u64) -> Result<Option<Slots>, String> {
    let mut marked = None;
    slots::update(&ctx.paths, |cur| {
        let Some(mut s) = cur else { return Ok(None) };
        if s.pending_host.is_some() || s.active != expected.active || s.active_path != expected.active_path || s.live_id(&ctx.instance, ctx.gen) != live {
            return Ok(None);
        }
        if s.active_path == "app" {
            if live > 0 && (ctx.git.is_none() || !ctx.paths.app().join(".git").exists()) {
                return Err("cannot confirm a live checkout without git".into());
            }
            s.active = record_checkout(ctx, &s.active)?;
            if let (true, Some(v)) = (live > 0, s.live.as_mut()) {
                v["commit"] = s.active.clone().into();
            }
        }
        s.known_good = Some(s.active.clone());
        s.known_good_path = Some(s.active_path.clone());
        marked = Some(s.clone());
        Ok(Some(s))
    })?;
    if let Some(s) = &marked {
        if s.active != expected.active {
            log!("supervisor: the checkout moved from {} to {}, which holds the same files; slots.json follows it", short(&expected.active), short(&s.active));
        }
        log!("supervisor: {}s stable with ready; knownGood = {} ({})", ctx.opts.stable_seconds as i64, short(&s.active), s.active_path);
        let mut rec = crate::recovery::Recovery::load(&ctx.paths);
        rec.reached_stable(&expected.active);
        rec.reached_stable(&s.active);
        let _ = rec.save(&ctx.paths);
    }
    Ok(marked)
}

/// Whether this version of Stella reads the link in {"op":"focus","url":…}: every release from 64 on does. A computer
/// can still be on a version of its own made from an older one, which takes links from its arguments only.
fn takes_links_by_channel(dir: &Path) -> bool {
    crate::util::read_string(&dir.join("packages/desktop-rune/main/launcher-client.ts")).is_some_and(|t| t.contains("message.url"))
}

pub fn supervise(ctx: &mut Ctx, launch: &Launch, active: &mut Slots) -> Outcome {
    ctx.gen += 1;
    let gen = ctx.gen;
    let run = ctx.paths.run_dir();
    let _ = std::fs::create_dir_all(&run);
    let me = std::process::id();
    // Named for this launcher instance (pid and start time), not only its pid: spawnGen counts from 1 in every
    // launcher, and pids repeat (after a reboot, in a pid namespace), so a record an earlier launcher left that
    // couldn't be deleted (held by an antivirus) would otherwise match this spawn's path, spawnGen and pid.
    let initial_status = run.join(format!("start-{}-{gen}.json", ctx.instance));
    let mut status_file = initial_status.clone();
    let mut live = 0;
    let mut staged = false;
    let _ = std::fs::remove_file(&status_file);
    #[cfg(unix)]
    let (channel_name, _channel_dir) = platform::channel_name(&run, me, gen);
    #[cfg(windows)]
    let channel_name = platform::channel_name(&run, me, gen);
    let env = environment(ctx, launch, gen, &status_file, &channel_name);
    // Links go over the channel once Stella is ready, so a start that fails doesn't lose them.
    if !ctx.links.is_empty() {
        log!("supervisor: {} stella:// link{} for this start once it is ready", ctx.links.len(), if ctx.links.len() == 1 { " waits" } else { "s wait" });
        crate::reopen::queue(std::mem::take(&mut ctx.links));
    }
    // It stays in line as well until this start is ready, for the version started next should this one fail.
    let mut old_way = crate::reopen::first().filter(|_| !takes_links_by_channel(&launch.dir));
    if old_way.is_some() {
        log!("supervisor: {} is too old to take a link over the channel; it goes with the start", short(&launch.commit));
    }
    let spec = SpawnSpec { program: launch.engine.clone(), args: old_way.iter().cloned().collect(), env, cwd: launch.dir.clone(), channel_name: channel_name.clone() };
    let mut out = Outcome { kind: Kind::Failed, reason: String::new(), detail: String::new(), termination: String::new(), phase: "spawned".into(), ready: false, stable: false, since_ready: 0.0, output: vec![], shutdown: false };
    // The setup counts: what this start runs, and (unless the first install is still going) its start stage.
    let published = ctx.opts.source.is_none() && ctx.opts.backend.is_none() && launch.rel != "app";
    crate::setup::startup_begin(published.then_some(launch.commit.as_str()), &launch.engine_version);
    let counts_start = !crate::setup::active(crate::setup::Stage::Install);
    let start_version = crate::setup::start_version(&launch.commit, &launch.engine_version);
    crate::setup::step("start");
    let (acc_tx, acc_rx) = channel::<Conn>();
    // Only Stella's own programs are ever ended after this start: what runs from the install (its runtimes, app,
    // release slots, bin, servers) or this slot, or is this start's engine, Bun or the launcher itself.
    let launcher = platform::own_exe();
    platform::set_own_programs(&[&ctx.paths.root, &launch.dir], &[&launch.engine, &launch.bun, &launcher]);
    let spawned = platform::spawn(&spec, acc_tx);
    let (mut child, first) = match spawned {
        Ok(x) => x,
        Err(e) => {
            out.reason = format!("Stella could not be started: {} ({})", e, launch.engine.display());
            out.termination = "spawn-failed".into();
            crate::setup::startup_termination("spawn-failed");
            if counts_start {
                crate::setup::start_begin(&start_version);
                crate::setup::start_unready(false, false, &out.reason);
            }
            return out;
        }
    };
    // Recorded while it runs, so a launcher started after this one was killed ends it (platform::end_orphaned_engines).
    let _active_engine = platform::ActiveEngine::note(&ctx.paths, child.pid, &launch.dir, &launch.engine, &launch.bun);
    crate::setup::startup_phase("spawned");
    crate::reopen::set_running(true);
    if counts_start {
        crate::setup::start_begin(&start_version);
    }
    log!("supervisor: spawned stella-engine {} pid {} for {} ({}), gen {gen}", launch.engine_version, child.pid, short(&launch.commit), launch.rel);
    ctx.ui_running(false);

    // Output → electron.log and the last lines for the recovery window.
    let lines: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    if let Some(o) = child.output.take() {
        let lines = lines.clone();
        let log_path = ctx.paths.electron_log();
        std::thread::spawn(move || {
            crate::log::trim(&log_path);
            let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&log_path).ok();
            if let Some(f) = f.as_mut() {
                let _ = writeln!(f, "\n===== launch {} =====", util::iso_now());
            }
            let mut r = BufReader::new(o);
            let mut buf = Vec::new();
            loop {
                buf.clear();
                match r.read_until(b'\n', &mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if let Some(f) = f.as_mut() {
                            let _ = f.write_all(&buf);
                        }
                        let mut l = lines.lock().unwrap();
                        l.push_back(String::from_utf8_lossy(&buf).trim_end().to_string());
                        if l.len() > OUTPUT_LINES {
                            l.pop_front();
                        }
                    }
                }
            }
        });
    }

    let (tx, rx): (Sender<Ev>, Receiver<Ev>) = channel();
    let mut writers = Writers { conns: HashMap::new(), newest: None };
    let mut next_id = 1u64;
    let mut last_writer = 0;
    let mut add_conn = |c: Conn, writers: &mut Writers, next_id: &mut u64| {
        let id = *next_id;
        *next_id += 1;
        if let Ok(w) = platform::conn_clone(&c) {
            writers.conns.insert(id, w);
            if id == 1 { writers.newest = Some(id); }
        }
        reader(id, c, tx.clone());
        id
    };
    add_conn(first, &mut writers, &mut next_id);

    let t0 = monotonic();
    let ready_timeout = ctx.opts.ready_timeout;
    let mut ready_deadline = Some(t0 + ready_timeout);
    let mut extended = false;
    let mut ready_at: Option<f64> = None;
    let mut stable_at: Option<f64> = None;
    let mut mark_retry = 1.0f64;
    let mut mark_error = String::new();
    let mut channel_phase = String::new();
    let mut status_phase = String::new();
    let mut pending: Option<String> = None;
    let mut teardown_forced = false;
    let mut announced: Option<(i32, bool)> = None;
    let mut exit_grace: Option<f64> = None;
    let mut quit_sent = false;
    let mut quit_deadline: Option<f64> = None;
    let mut self_test_quit: Option<f64> = None;
    let mut generation_start = t0;
    let mut next_status = t0 + 1.0;
    let mut reconnects = 0u32;
    let mut hold_pid: Option<u32> = ctx.hold_pid.take();
    let mut exit: Option<Exit> = None;

    let note_ready = |via: &str, active: &Slots, ctx: &mut Ctx, ready_at: &mut Option<f64>, stable_at: &mut Option<f64>, self_test_quit: &mut Option<f64>| {
        if ready_at.is_some() {
            return;
        }
        let now = monotonic();
        *ready_at = Some(now);
        *stable_at = Some(now + ctx.opts.stable_seconds);
        log!("supervisor: ready ({via}) {:.1}s after spawn", now - t0);
        if crate::setup::active(crate::setup::Stage::Install) {
            crate::setup::end(crate::setup::Stage::Install, Some("done"), None);
        }
        crate::setup::start_ready(&crate::setup::start_version(&active.active, &launch.engine_version));
        crate::quiet::set(None);
        // A launcher on trial does this once it is the installed one.
        #[cfg(not(target_os = "macos"))]
        if ctx.trial.is_none() && !ctx.opts.self_test {
            platform::install::settle(&ctx.paths);
        }
        crate::trial::confirm(ctx);
        ctx.ui_running(true);
        if ctx.opts.self_test {
            // With --capture-dir (CI's self-test) Stella stays up at least 4 s after ready, as under the Swift
            // launcher: long enough for its first-run work (install-source.json) the CI checks afterwards.
            let hold = if ctx.opts.capture_dir.is_some() { ctx.opts.hold.max(4.0) } else { ctx.opts.hold.max(0.0) };
            *self_test_quit = Some(now + hold);
        }
    };

    while exit.is_none() {
        // Connections made again (the host reconnects for the life of the run).
        while let Ok(c) = acc_rx.try_recv() {
            let peer = platform::peer_pid(&c);
            if peer.map(|p| child.owns_pid(p)).unwrap_or(cfg!(windows)) {
                reconnects += 1;
                let id = add_conn(c, &mut writers, &mut next_id);
                log!("channel: Stella's host connected{} (pid {}, connection {id})", if reconnects > 1 { " again" } else { "" }, peer.unwrap_or(0));
            } else {
                log!("channel: refused a connection from pid {:?}, which isn't part of this start", peer);
                platform::shutdown_conn(&c);
            }
        }
        let event = rx.recv_timeout(Duration::from_millis(200));
        exit = child.try_wait();
        // The channel is only a wakeup. Reconcile on silence and on exit too: the host that published the
        // activation may already be gone, and a buffered line can belong to a previous host on this same fd.
        if exit.is_some() || monotonic() >= next_status || matches!(event, Ok(Ev::Line(..))) {
            if let Some(mut s) = live_slot(ctx, active, live, staged) {
                staged = s.pending_host.is_some();
                *active = s.pending_host.take().map(|target| *target).unwrap_or(s);
                let id = active.live_id(&ctx.instance, gen);
                if staged {
                    log!("supervisor: supervising staged generation {id} for {} ({})", short(&active.active), active.active_path);
                } else {
                    log!("supervisor: live generation {id} for {} ({})", short(&active.active), active.active_path);
                }
                if live != id {
                    live = id;
                    let _ = std::fs::remove_file(&status_file);
                    status_file = initial_status.with_extension(format!("g{live}.json"));
                    ready_at = None;
                    stable_at = None;
                    mark_retry = 1.0;
                    mark_error.clear();
                    out.stable = false;
                    channel_phase.clear();
                    status_phase.clear();
                    let published = ctx.opts.source.is_none() && ctx.opts.backend.is_none() && active.active_path != "app";
                    crate::setup::startup_begin(published.then_some(active.active.as_str()), &launch.engine_version);
                    crate::setup::start_begin(&crate::setup::start_version(&active.active, &launch.engine_version));
                    generation_start = monotonic();
                    ready_deadline = Some(generation_start + ready_timeout);
                    extended = false;
                    next_status = 0.0;
                    self_test_quit = None;
                    writers.newest = None;
                }
            }
        }
        match event {
            Ok(Ev::Closed(id)) => {
                writers.conns.remove(&id);
                if writers.newest == Some(id) {
                    writers.newest = None;
                }
            }
            Ok(Ev::Line(id, line)) => {
                let msg: Value = match serde_json::from_str(line.trim()) {
                    Ok(v) => v,
                    Err(_) => {
                        if !line.trim().is_empty() {
                            log!("channel: ignored malformed line {}", &line[..line.len().min(200)]);
                        }
                        continue;
                    }
                };
                if msg["live"].as_u64().unwrap_or(0) != live || (live > 0 && msg["spawnGen"] != gen) || id < last_writer {
                    log!("channel: ignored a message for another generation (connection {id})");
                    continue;
                }
                last_writer = id;
                writers.newest = Some(id);
                let op = msg.get("op").and_then(|o| o.as_str()).unwrap_or("");
                match op {
                    "startup" => {
                        let p = msg.get("phase").and_then(|p| p.as_str()).unwrap_or("");
                        if rank(p) > rank(&channel_phase) {
                            channel_phase = p.to_string();
                            crate::setup::startup_phase(p);
                            log!("supervisor: startup {p}");
                            if p == "window-painted" {
                                if let Some(h) = hold_pid.take() {
                                    platform::end_hold(h);
                                }
                            }
                        }
                    }
                    "ready" => {
                        if staged {
                            log!("supervisor: ignored ready before host acceptance");
                        } else if pending.is_some() || announced.is_some() {
                            log!("supervisor: ready after this run was ended; ignored");
                        } else {
                            channel_phase = "ready".into();
                            note_ready("channel", active, ctx, &mut ready_at, &mut stable_at, &mut self_test_quit);
                            if let Some(h) = hold_pid.take() {
                                platform::end_hold(h);
                            }
                        }
                    }
                    "sign" | "sign-commit" => {
                        let idv = msg.get("id").cloned().unwrap_or(Value::Null);
                        let commit = msg.get("commit").and_then(|c| c.as_str());
                        let result = match &ctx.keeper {
                            Some(k) => k.sign(commit, op == "sign-commit"),
                            None => Err("This install has no checkout to sign in.".into()),
                        };
                        let reply = match result {
                            Ok(head) => serde_json::json!({"op": "sign-result", "id": idv, "ok": true, "commit": head}),
                            Err(e) => {
                                log!("signing: refused: {e}");
                                serde_json::json!({"op": "sign-result", "id": idv, "ok": false, "error": e})
                            }
                        };
                        writers.send(Some(id), &format!("{reply}\n"));
                    }
                    "prepared" => log!("supervisor: Stella prepared {}", msg.get("head").and_then(|h| h.as_str()).map(short).unwrap_or("-")),
                    "focused" => {}
                    "hold" => {
                        let quiet = crate::quiet::get().or_else(|| msg.get("quiet").and_then(|q| q.as_str()).map(str::to_string));
                        if let Some(q) = quiet {
                            log!("supervisor: quiet relaunch ({q}); no hold window");
                        } else {
                            hold_pid = platform::start_hold(&msg, &ctx.paths);
                        }
                    }
                    "exiting" => {
                        let code = msg.get("code").and_then(|c| c.as_i64()).unwrap_or(0) as i32;
                        let expected = msg.get("expected").and_then(|e| e.as_bool()).unwrap_or(false);
                        announced = Some((code, expected));
                        log!("supervisor: stella-engine is exiting with {code}");
                        if let Some(q) = msg.get("quiet").and_then(|q| q.as_str()) {
                            crate::quiet::set(Some(q));
                            // A hold window already up for this restart goes: nothing stays over the user's work.
                            if crate::quiet::get().is_some() {
                                if let Some(h) = hold_pid.take() {
                                    platform::end_hold(h);
                                }
                            }
                        }
                        exit_grace = Some(monotonic() + 10.0);
                    }
                    "failed" | "startup-failed" => {
                        let reason = msg.get("reason").or_else(|| msg.get("error")).and_then(|r| r.as_str()).unwrap_or("unknown").to_string();
                        log!("supervisor: Stella reported failure: {reason}");
                        if pending.is_none() && !out.stable {
                            pending = Some(format!("Stella reported a problem: {reason}"));
                            out.termination = "reported-failure".into();
                            child.end_tree("Stella reported a failure");
                        }
                    }
                    _ => log!("supervisor: ignored message {}", &line[..line.len().min(200)]),
                }
            }
            Err(RecvTimeoutError::Timeout) | Err(RecvTimeoutError::Disconnected) => {}
        }

        if exit.is_some() { break; }
        let now = monotonic();
        if platform::quit_requested() && !out.shutdown {
            out.shutdown = true;
            log!("supervisor: a quit signal asks Stella to quit");
        }
        if ctx.ui_take_shutdown() && !out.shutdown {
            out.shutdown = true;
            log!("supervisor: the window asks Stella to quit");
        }
        if out.shutdown {
            crate::reopen::quitting(false);
        } else if announced.is_some_and(|(code, _)| code != crate::config::RELAUNCH_EXIT_CODE) {
            crate::reopen::quitting(true);
        }
        // Stella opened again: bring it forward (once it's ready), with links when they're due.
        platform::poll_reopen();
        let links_due = ready_at.is_some() && pending.is_none() && announced.is_none() && !quit_sent && !out.shutdown;
        if let Some(link) = old_way.take_if(|_| links_due) {
            crate::reopen::delivered(&link);
        }
        if let Some((token, link)) = crate::reopen::take(links_due) {
            let sent = writers.send(None, &crate::reopen::focus_message(&token, link.as_deref()));
            match link {
                Some(l) if !sent => crate::reopen::requeue(l),
                Some(_) => log!("supervisor: a stella:// link goes to Stella"),
                None => {}
            }
        }
        if out.shutdown && !quit_sent {
            quit_sent = true;
            writers.send(None, "{\"op\":\"quit\"}\n");
            quit_deadline = Some(now + 30.0);
        }
        // The status record, read through the whole run (a painted app whose runtime died says "failed").
        if now >= next_status {
            next_status = now + 1.0;
            if let Some(st) = read_status(&status_file, gen, live, &mut child) {
                if st.phase != status_phase {
                    log!("supervisor: status file: {} (pid {})", st.phase, st.pid);
                    status_phase = st.phase.clone();
                    crate::setup::startup_phase(&st.phase);
                }
                if st.phase == "failed" && pending.is_none() && !out.stable && announced.is_none() {
                    pending = Some("Stella's runtime failed before it was stable.".into());
                    out.termination = "reported-failure".into();
                    child.end_tree("the status file says failed");
                } else if !staged && st.phase == "ready" && ready_at.is_none() && pending.is_none() && announced.is_none() {
                    note_ready("status file", active, ctx, &mut ready_at, &mut stable_at, &mut self_test_quit);
                }
            }
        }
        if let Some(d) = ready_deadline {
            if now >= d && ready_at.is_none() && pending.is_none() && announced.is_none() {
                ready_deadline = None;
                let froze = child.freeze();
                // The retiring host may have published a successor between the last read and the freeze.
                // Thaw before acquiring the slot lock: a stopped writer could still be holding it.
                if matches!(slots::read(&ctx.paths), slots::Read::Ok(s) if live_changed(ctx, &s, active, live, staged)) {
                    child.thaw();
                    next_status = 0.0;
                    ready_deadline = Some(now + ready_timeout);
                    continue;
                }
                let st = read_status(&status_file, gen, live, &mut child);
                let sp = st.as_ref().map(|s| s.phase.clone()).unwrap_or_default();
                let turn = st.as_ref().map(|s| s.turn_fresh).unwrap_or(false);
                let best = if rank(&sp) > rank(&channel_phase) { sp.clone() } else { channel_phase.clone() };
                log!(
                    "supervisor: no ready over the channel within {}s; tree {}; channel: {} ({} reconnection(s)); status file: {}",
                    (d - generation_start) as i64,
                    if froze { "frozen" } else { "not fully frozen" },
                    if channel_phase.is_empty() { "silent" } else { &channel_phase },
                    reconnects,
                    if sp.is_empty() { "none" } else { &sp }
                );
                if !staged && sp == "ready" {
                    child.thaw();
                    note_ready("status file at the ready timeout", active, ctx, &mut ready_at, &mut stable_at, &mut self_test_quit);
                } else if !staged && (best == "window-painted" || best == "ready" || turn) {
                    child.thaw();
                    log!("supervisor: Stella is up ({}); it keeps running, and becomes known-good only once it reports ready", if turn { "a turn is running" } else { "window painted" });
                } else if !extended && (best == "host-connected" || staged && (best == "window-painted" || best == "ready")) {
                    extended = true;
                    child.thaw();
                    ready_deadline = Some(now + ready_timeout);
                    log!("supervisor: Stella's host is connected; waiting one more {}s", ready_timeout as i64);
                } else {
                    pending = Some(format!("Stella didn't finish starting within {} seconds.", (now - generation_start) as i64));
                    out.termination = "timeout".into();
                    child.end_tree("no ready by the timeout");
                }
            }
        }
        if let (Some(s), None) = (stable_at, &pending) {
            if now >= s && !out.stable && announced.is_none() {
                stable_at = Some(now + 1.0);
                let evidence = read_status(&status_file, gen, live, &mut child);
                if evidence.as_ref().is_some_and(|st| st.phase == "failed") {
                    next_status = 0.0;
                } else if live == 0 || evidence.is_some_and(|st| st.phase == "ready") {
                    match promote_known_good(ctx, active, live) {
                        Ok(Some(s)) => {
                            *active = s;
                            out.stable = true;
                        }
                        Ok(None) => {}
                        // A git at work is gone in seconds; a checkout with other files stays until the next start.
                        Err(e) => {
                            mark_retry = (mark_retry * 2.0).min(60.0);
                            stable_at = Some(now + mark_retry);
                            if e != mark_error {
                                log!("supervisor: could not mark known-good: {e}; trying again at most once a minute");
                                mark_error = e;
                            }
                        }
                    }
                }
            }
        }
        if let Some(t) = self_test_quit {
            if now >= t && !quit_sent {
                self_test_quit = None;
                quit_sent = true;
                log!("supervisor: self-test asks Stella to quit");
                writers.send(None, "{\"op\":\"quit\"}\n");
                quit_deadline = Some(now + 30.0);
            }
        }
        if let Some(t) = quit_deadline {
            if now >= t && announced.is_none() {
                quit_deadline = None;
                log!("supervisor: Stella did not quit in time; ending it");
                child.end_tree("did not quit in time");
            }
        }
        if let Some(t) = exit_grace {
            if now >= t {
                exit_grace = None;
                log!("supervisor: Stella's teardown is still running 10s after it announced its exit; ending it");
                teardown_forced = true;
                child.term_main();
            }
        }
    }
    let exit = exit.unwrap();
    let detail = exit.describe();
    log!("supervisor: stella-engine exited ({detail})");
    out.detail = detail.clone();
    out.output = lines.lock().unwrap().iter().cloned().collect();
    out.ready = ready_at.is_some();
    out.since_ready = ready_at.map(|r| monotonic() - r).unwrap_or(0.0);
    out.phase = if rank(&status_phase) > rank(&channel_phase) { status_phase.clone() } else { channel_phase.clone() };
    if out.phase.is_empty() {
        out.phase = "spawned".into();
    }
    let (mut code, sig) = match exit {
        Exit::Code(c) => (c, 0),
        Exit::Signal(s) => (-1, s),
    };
    let mut expected = false;
    if let Some((c, e)) = announced {
        code = c;
        expected = e;
    }
    let respawn_possible;
    if let Some(p) = pending.take() {
        if out.shutdown {
            out.kind = Kind::Quit;
        } else {
            out.kind = Kind::Failed;
            out.reason = p;
        }
        respawn_possible = true;
    } else if out.shutdown {
        out.kind = Kind::Quit;
        respawn_possible = false;
    } else if announced.is_some() && code == crate::config::RELAUNCH_EXIT_CODE || sig == 0 && code == crate::config::RELAUNCH_EXIT_CODE {
        out.kind = Kind::Relaunch;
        out.termination = crate::setup::exit_name(code as i64);
        respawn_possible = true;
    } else if sig == 0 && code == 0 && (announced.is_some() || ready_at.is_some()) {
        if ready_at.is_none() && ctx.opts.self_test {
            out.kind = Kind::Failed;
            out.reason = "Stella quit before it finished starting.".into();
            respawn_possible = true;
        } else {
            out.kind = Kind::Quit;
            respawn_possible = false;
            if ready_at.is_none() && !quit_sent && !expected {
                out.reason = "Stella quit before it finished starting.".into();
            }
        }
    } else if sig == 0 && code == 0 {
        out.kind = Kind::Quit;
        respawn_possible = false;
    } else if quit_sent {
        out.kind = Kind::Failed;
        out.reason = format!("Stella didn't quit cleanly when asked ({detail}).");
        respawn_possible = true;
    } else if ready_at.is_none() || !out.stable {
        out.kind = Kind::Failed;
        out.reason = format!("Stella stopped before it {} ({detail}).", if ready_at.is_none() { "finished starting" } else { "was stable" });
        out.termination = if sig != 0 { crate::setup::signal_name(sig) } else { crate::setup::exit_name(code as i64) };
        respawn_possible = true;
    } else {
        out.kind = Kind::Crashed;
        out.termination = if sig != 0 { crate::setup::signal_name(sig) } else { crate::setup::exit_name(code as i64) };
        respawn_possible = true;
    }
    // A clean relaunch (exit 75 that ended by itself) leaves what Stella kept running: the runtime worker the
    // next start reattaches to without interrupting a reply in flight. It stays contained (the next start's
    // members on Linux/macOS through its session; Stella's job on Windows, still armed) and is swept with
    // the next start's tree if that one fails.
    if out.kind == Kind::Relaunch && !teardown_forced && !quit_sent {
        log!("supervisor: relaunching; what Stella kept running (its runtime) stays for the next start");
        child.keep_for_next();
    } else if respawn_possible {
        child.end_tree("before anything starts again");
    } else if sig != 0 || teardown_forced {
        // Stella didn't end by itself (it died from a signal, or its teardown had to be ended): what it
        // leaves running (a hung host) is ended too, except git.
        child.end_tree("Stella didn't quit by itself");
    } else {
        child.release();
    }
    child.close_channel();
    let _ = std::fs::remove_file(&status_file);
    if out.kind == Kind::Quit {
        crate::reopen::quitting(!out.shutdown);
    } else {
        crate::reopen::not_quitting();
    }
    crate::reopen::set_running(false);
    if !out.termination.is_empty() {
        crate::setup::startup_termination(&out.termination);
    }
    if crate::setup::active(crate::setup::Stage::Start) {
        let plain = out.kind == Kind::Relaunch || (out.kind == Kind::Quit && !out.shutdown && out.reason.is_empty());
        crate::setup::start_unready(plain, out.shutdown, &out.reason);
    }
    if let Some(h) = hold_pid {
        if out.kind != Kind::Relaunch {
            platform::end_hold(h);
        } else {
            ctx.hold_pid = Some(h);
        }
    }
    out
}

#[allow(dead_code)]
fn _unused(_: &mut dyn Read) {}