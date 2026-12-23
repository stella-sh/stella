//! The launcher's own updates, the same on every OS: <releases>/launcher/stable/ publishes VERSION (a build
//! number), SHA256SUMS of the launchers, SHA256SUMS.sig (Ed25519 over "stella-launcher-update\n<VERSION>\n" +
//! SHA256SUMS; Linux's classical check, Windows and macOS check Authenticode / the Apple signature of the
//! download instead) and SHA256SUMS.hybrid.sig (ed25519+mldsa65, pq/stella_pq.h). Once one release's hybrid
//! signature verifies here, <root>/launcher-release-hybrid records it and every later release needs one, and a
//! staged launcher runs only with <candidate>.hybrid vouching for it. A newer release is downloaded, verified
//! and staged as the candidate (platform::stage_update), and trial::hand_over_if_updated tries it before the next
//! start, or before a restart Stella asked for (exit 75).
use crate::log;
use crate::util;
use crate::Ctx;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Condvar, Mutex};

pub const RATCHET_FILE: &str = "launcher-release-hybrid";
const RELEASE_ALG: &str = "ed25519+mldsa65";
const HYBRID_SIG_FILE: &str = "SHA256SUMS.hybrid.sig";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Check {
    Pending,
    Off,
    Current,
    Staged,
    Failed,
}

struct State {
    first: Check,
    last: Check,
    done: u64,
    requested: bool,
}
static STATE: Mutex<State> = Mutex::new(State { first: Check::Off, last: Check::Off, done: 0, requested: false });
static WAKE: Condvar = Condvar::new();
static ON: AtomicBool = AtomicBool::new(false);
static STAGED: AtomicI64 = AtomicI64::new(0);
/// The check found a newer launcher and is fetching it.
static FETCHING: AtomicBool = AtomicBool::new(false);
/// Held while a candidate is staged, and by a trial from its last check through its spawn.
pub static STAGE_LOCK: Mutex<()> = Mutex::new(());
pub static TRIAL_RUNNING: AtomicBool = AtomicBool::new(false);

fn base_url() -> (String, bool) {
    match std::env::var("STELLA_LAUNCHER_UPDATE_URL") {
        Ok(u) if !u.is_empty() => (u.trim_end_matches('/').to_string(), true),
        _ => (format!("{}/launcher/stable", crate::config::get().releases_url), false),
    }
}

fn ratchet(paths: &crate::paths::Paths) -> i32 {
    match std::fs::metadata(paths.root.join(RATCHET_FILE)) {
        Ok(_) => 1,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
        Err(_) => -1,
    }
}
fn ratcheted(paths: &crate::paths::Paths) -> bool {
    ratchet(paths) != 0
}

fn provenance(candidate: &Path) -> PathBuf {
    PathBuf::from(format!("{}.hybrid", candidate.display()))
}

/// Once ratcheted, a staged launcher runs (even for --version) only when it was staged from a release whose
/// hybrid signature verified. A candidate that falls short is removed.
pub fn candidate_trusted(paths: &crate::paths::Paths) -> bool {
    let candidate = crate::platform::candidate_launcher(paths);
    if ratchet(paths) == 0 || !candidate.exists() {
        return true;
    }
    let recorded = util::read_string(&provenance(&candidate)).map(|s| s.trim().to_string());
    let actual = util::sha256_file(&crate::platform::launcher_executable(&candidate));
    if recorded.is_some() && recorded == actual {
        return true;
    }
    log!("update: removing the staged launcher {}: it wasn't staged from a release with a valid post-quantum signature", candidate.display());
    util::remove_tree(&candidate);
    let _ = std::fs::remove_file(provenance(&candidate));
    STAGED.store(0, Ordering::SeqCst);
    false
}

pub fn fetch(url: &str) -> Result<Vec<u8>, String> {
    let mut failed = String::new();
    for from in crate::install::addresses(url) {
        match fetch_one(&from) {
            Ok(body) => {
                crate::install::delivered(&from);
                return Ok(body);
            }
            // The address answered: there is no such file.
            Err(e) if e.contains("404") => return Err(e),
            Err(e) => failed = e,
        }
    }
    Err(failed)
}

fn fetch_one(url: &str) -> Result<Vec<u8>, String> {
    let curl = if cfg!(windows) { "curl.exe" } else { "curl" };
    let mut cmd = std::process::Command::new(curl);
    cmd.args(["-fsSL", "--connect-timeout", "20", "--max-time", "60", url]).stdin(std::process::Stdio::null());
    crate::platform::hide_window(&mut cmd);
    let o = cmd.output().map_err(|e| format!("curl could not run: {e}"))?;
    if !o.status.success() {
        return Err(String::from_utf8_lossy(&o.stderr).trim().to_string());
    }
    Ok(o.stdout)
}

fn sum_for(sums: &str, name: &str) -> Option<String> {
    sums.lines().find_map(|line| {
        let (sum, rest) = line.split_at_checked(64)?;
        if !rest.starts_with(' ') || !sum.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        (rest.trim_start_matches([' ', '*']) == name).then(|| sum.to_ascii_lowercase())
    })
}

/// 1 the hybrid signature verifies, 0 none is published (or no key is pinned and none is needed yet), -1 refused.
fn hybrid_check(paths: &crate::paths::Paths, base: &str, version: i64, sums: &str) -> i32 {
    let key = &crate::config::get().launcher_release_public_key;
    if key.is_empty() {
        if !ratcheted(paths) {
            return 0;
        }
        log!("update: this launcher pins no post-quantum release key, which every release must be checked with here now");
        return -1;
    }
    let text = match fetch(&format!("{base}/{HYBRID_SIG_FILE}")) {
        Ok(t) => String::from_utf8_lossy(&t).trim().to_string(),
        Err(e) if e.contains("404") => return 0,
        Err(_) => {
            log!("update: {HYBRID_SIG_FILE} couldn't be read");
            return -1;
        }
    };
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD;
    let (Ok(k), Ok(sig)) = (b64.decode(key.trim()), b64.decode(text.as_bytes())) else {
        log!("update: {HYBRID_SIG_FILE} does not verify against the pinned key");
        return -1;
    };
    let ok = unsafe { crate::ffi::spq_release_verify(k.as_ptr(), k.len(), version as u64, sums.as_ptr() as *const _, sums.len(), sig.as_ptr(), sig.len()) } != 0;
    if !ok {
        log!("update: {HYBRID_SIG_FILE} does not verify against the pinned key");
        return -1;
    }
    if ratchet(paths) == 0 {
        let _g = STAGE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        if util::durable_write(&paths.root.join(RATCHET_FILE), format!("{RELEASE_ALG}\n").as_bytes()).is_err() {
            log!("update: could not record that releases need a post-quantum signature here; not updating");
            return -1;
        }
        if !TRIAL_RUNNING.load(Ordering::SeqCst) {
            candidate_trusted(paths);
        }
        log!("update: {version} carries a valid post-quantum signature; releases without one are refused from now on");
    }
    1
}

/// The staged launcher's version (0 none).
pub fn staged_version(paths: &crate::paths::Paths) -> i64 {
    let c = crate::platform::candidate_launcher(paths);
    if !c.exists() {
        return 0;
    }
    crate::trial::probe_version(&crate::platform::launcher_executable(&c)).max(0)
}

fn check(paths: &crate::paths::Paths, base: &str) -> Check {
    let own = crate::config::get().version as i64;
    let published = match fetch(&format!("{base}/VERSION")) {
        Ok(t) => {
            let s = String::from_utf8_lossy(&t).trim().to_string();
            // A build number as sign-launcher-release.ts signs it: decimal, 1..i32::MAX.
            match s.parse::<i64>() {
                Ok(v) if v > 0 && v <= i32::MAX as i64 && !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit()) => v,
                _ => {
                    log!("update: no published version ({s})");
                    return Check::Failed;
                }
            }
        }
        Err(e) => {
            log!("update: no published version (unreachable: {e})");
            return Check::Failed;
        }
    };
    let sums_of = || -> Option<String> {
        let b = fetch(&format!("{base}/SHA256SUMS")).ok()?;
        if b.contains(&0) {
            log!("update: SHA256SUMS holds a NUL byte; refused");
            return None;
        }
        Some(String::from_utf8_lossy(&b).into_owned())
    };
    if published <= own || published <= STAGED.load(Ordering::SeqCst) || published <= staged_version(paths) {
        log!("update: {published} is current");
        if !crate::config::get().launcher_release_public_key.is_empty() && !ratcheted(paths) {
            if let Some(s) = sums_of() {
                hybrid_check(paths, base, published, &s);
            }
        }
        return Check::Current;
    }
    if published == crate::trial::read(paths).refused {
        log!("update: {published} failed its trial here; waiting for a newer launcher");
        return Check::Current;
    }
    if TRIAL_RUNNING.load(Ordering::SeqCst) {
        log!("update: a launcher is on trial; checking again later");
        return Check::Failed;
    }
    log!("update: {published} available (running {own})");
    FETCHING.store(true, Ordering::SeqCst);
    let Some(sums) = sums_of() else { return Check::Failed };
    let hybrid = match hybrid_check(paths, base, published, &sums) {
        1 => true,
        -1 => return Check::Failed,
        _ => {
            if ratcheted(paths) {
                log!("update: {published} has no post-quantum signature, which every release must have here now");
                return Check::Failed;
            }
            if let Err(e) = crate::platform::classical_update_check(published, &sums, base) {
                log!("update: {e}");
                return Check::Failed;
            }
            false
        }
    };
    let asset = crate::platform::update_asset();
    let Some(sum) = sum_for(&sums, asset) else {
        log!("update: {asset} isn't in SHA256SUMS");
        return Check::Failed;
    };
    let _ = std::fs::create_dir_all(paths.bin_dir());
    let download = paths.bin_dir().join(format!(".{asset}.update"));
    if let Err(e) = crate::install::download_verified(&format!("{base}/{asset}"), &download, &sum) {
        log!("update: {e}");
        let _ = std::fs::remove_file(&download);
        return Check::Failed;
    }
    let _g = STAGE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if TRIAL_RUNNING.load(Ordering::SeqCst) {
        log!("update: a launcher went on trial meanwhile; staging {published} later");
        let _ = std::fs::remove_file(&download);
        return Check::Failed;
    }
    // The platform checks the download (its version, Authenticode or the Apple signature) and puts it in the
    // candidate slot.
    let candidate = match crate::platform::stage_update(paths, &download, published) {
        Ok(c) => c,
        Err(e) => {
            log!("update: {e}");
            let _ = std::fs::remove_file(&download);
            return Check::Failed;
        }
    };
    let mark = provenance(&candidate);
    let recorded = if hybrid {
        util::sha256_file(&crate::platform::launcher_executable(&candidate)).map(|s| util::durable_write(&mark, format!("{s}\n").as_bytes()).is_ok()).unwrap_or(false)
    } else {
        std::fs::remove_file(&mark).map(|_| true).unwrap_or_else(|e| e.kind() == std::io::ErrorKind::NotFound)
    };
    if !recorded {
        log!("update: could not record how {} was verified; not staging it", candidate.display());
        util::remove_tree(&candidate);
        return Check::Failed;
    }
    STAGED.store(published, Ordering::SeqCst);
    log!("update: staged {published} at {}; it takes over once Stella is ready under it", candidate.display());
    Check::Staged
}

/// The update checks, every 6 hours (an hour after a failure), from launch on. Off in a self-test, on
/// trial, for an unnumbered build, and in a test root unless STELLA_LAUNCHER_UPDATE_URL names one.
pub fn start(ctx: &Ctx) {
    if ctx.trial.is_some() {
        return;
    }
    start_checks(&ctx.paths, ctx.opts.self_test);
}

/// The checks themselves: from launch, or (trial::confirm) once a launcher that was on trial has become the
/// installed launcher, so one that took over in a running session keeps updating (as the C launcher's
/// trial_promote did) instead of waiting for the next launch.
pub fn start_checks(paths: &crate::paths::Paths, self_test: bool) {
    let (base, custom) = base_url();
    if crate::config::get().version == 0 || self_test || (paths.isolated && !custom) || ON.swap(true, Ordering::SeqCst) {
        return;
    }
    STATE.lock().unwrap_or_else(|e| e.into_inner()).first = Check::Pending;
    let paths = paths.clone();
    std::thread::spawn(move || {
        let interval = util::env_seconds(&["STELLA_LAUNCHER_UPDATE_INTERVAL_SECONDS"], 6.0 * 3600.0).max(5.0);
        let mut due = util::monotonic() + util::env_seconds(&["STELLA_LAUNCHER_UPDATE_DELAY_SECONDS"], 0.0);
        loop {
            {
                let mut st = STATE.lock().unwrap_or_else(|e| e.into_inner());
                while !st.requested && util::monotonic() < due {
                    let left = (due - util::monotonic()).clamp(0.0, 300.0);
                    st = WAKE.wait_timeout(st, std::time::Duration::from_secs_f64(left + 0.001)).unwrap_or_else(|e| e.into_inner()).0;
                }
                st.requested = false;
            }
            log!("update: checking {base}");
            let r = check(&paths, &base);
            FETCHING.store(false, Ordering::SeqCst);
            let mut st = STATE.lock().unwrap_or_else(|e| e.into_inner());
            if st.first == Check::Pending {
                st.first = r;
            }
            st.last = r;
            st.done += 1;
            WAKE.notify_all();
            drop(st);
            due = util::monotonic() + if r == Check::Failed && interval > 3600.0 { 3600.0 } else { interval };
        }
    });
}

fn wait_first(timeout: f64) -> Check {
    let deadline = util::monotonic() + timeout;
    let mut st = STATE.lock().unwrap_or_else(|e| e.into_inner());
    while st.first == Check::Pending && util::monotonic() < deadline {
        let left = (deadline - util::monotonic()).max(0.0);
        st = WAKE.wait_timeout(st, std::time::Duration::from_secs_f64(left.min(0.2) + 0.001)).unwrap_or_else(|e| e.into_inner()).0;
    }
    st.first
}

fn check_now(timeout: f64) -> Check {
    if !ON.load(Ordering::SeqCst) {
        return Check::Off;
    }
    let deadline = util::monotonic() + timeout;
    let mut st = STATE.lock().unwrap_or_else(|e| e.into_inner());
    let done = st.done;
    st.requested = true;
    WAKE.notify_all();
    while st.done == done && util::monotonic() < deadline {
        st = WAKE.wait_timeout(st, std::time::Duration::from_millis(200)).unwrap_or_else(|e| e.into_inner()).0;
    }
    if st.done == done { Check::Pending } else { st.last }
}

/// Before the first start: a launcher already staged, or one the first check finds in time, gets its trial. Stella
/// never waits on a slow or silent network: the check gets 3 seconds, a newer launcher on its way 12 more (neither
/// during a quiet relaunch). What isn't done by then goes on behind Stella and is used at the next start.
pub fn before_start(ctx: &mut Ctx) {
    // A launcher on trial is itself the staged one; a self-test doesn't update.
    if ctx.trial.is_some() || ctx.opts.self_test {
        return;
    }
    let quiet = crate::quiet::get().is_some() || !ctx.opts.show && ctx.opts.start && ctx.opts.after > 0;
    let mut r = wait_first(if quiet { 1.5 } else { 0.5 });
    if r == Check::Pending && !quiet {
        ctx.ui.progress("Checking for updates…", 0.0, 0.05);
        r = wait_first(2.5);
        if r == Check::Pending && FETCHING.load(Ordering::SeqCst) {
            r = wait_first(12.0);
        }
    }
    if staged_version(&ctx.paths) > 0 {
        ctx.ui.progress("Starting the updated Stella…", 0.95, 1.0);
        crate::trial::hand_over_if_updated(ctx, !quiet);
        log!("launcher: handing over failed; starting the current version");
    } else if r == Check::Pending {
        log!("launcher: the update check is still running; starting the current version");
    } else if r == Check::Failed {
        log!("launcher: couldn't update; starting the current version");
    }
}

/// Before a restart Stella asked for (exit 75): a launcher the version about to start needs
/// (launcher.json minimumLauncher) is looked for now; a staged one gets its trial.
pub fn before_restart(ctx: &mut Ctx) {
    if ctx.trial.is_some() || ctx.opts.self_test {
        return;
    }
    let own = crate::config::get().version as i64;
    // As the restart left it: Stella may have selected an update.
    let slot = match crate::slots::read(&ctx.paths) {
        crate::slots::Read::Ok(s) => Some(ctx.paths.at(&s.active_path)),
        _ => None,
    };
    let minimum = slot.and_then(|s| util::read_json(&s.join("packages/desktop/launcher.json"))).and_then(|j| j.get("minimumLauncher").and_then(|m| m.as_f64())).filter(|m| *m > 0.0 && *m < 1e9).map(|m| m as i64).unwrap_or(0);
    let _ = wait_first(1.5);
    let mut staged = staged_version(&ctx.paths);
    if minimum > own && staged < minimum {
        if ON.load(Ordering::SeqCst) {
            log!("update: this version of Stella needs launcher {minimum} or newer (this is {own}); checking now");
            check_now(120.0);
            staged = staged_version(&ctx.paths);
        }
        if staged < minimum {
            log!("update: no launcher {minimum} or newer is available; starting Stella with {own}");
        }
    }
    if staged > 0 {
        crate::trial::hand_over_if_updated(ctx, false);
        log!("launcher: handing over failed; starting the current version");
    }
}