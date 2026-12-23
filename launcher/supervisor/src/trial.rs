//! Launcher self-updates by trial, the protocol every launcher since 2025 speaks: the installed launcher
//! starts a newer candidate, hands it its lock, and the candidate becomes the installed launcher only after
//! Stella reported ready under it (TLA+ M6: never before). A candidate gives up at its first failure,
//! except of a version never seen working (main.rs next_rung); if it dies while its Stella works, the installed
//! launcher adopts that Stella instead of ending it (M9).
use crate::paths::Paths;
use crate::util;
use crate::{log, Ctx};
use serde_json::json;

#[derive(Debug, Default, Clone, Copy)]
pub struct Record {
    pub candidate: i64,
    pub attempts: i64,
    pub refused: i64,
}

pub fn read(paths: &Paths) -> Record {
    let j = util::read_json(&paths.trial_file()).unwrap_or_default();
    let n = |k: &str| j.get(k).and_then(|v| v.as_f64()).filter(|v| *v > 0.0 && *v < 1e9).map(|v| v as i64).unwrap_or(0);
    Record { candidate: n("candidate"), attempts: n("attempts"), refused: n("refused") }
}

pub fn write(paths: &Paths, r: Record) {
    let text = format!("{}\n", json!({"candidate": r.candidate, "attempts": r.attempts, "refused": r.refused}));
    if let Err(e) = util::durable_write(&paths.trial_file(), text.as_bytes()) {
        log!("update: could not write {}: {e}", paths.trial_file().display());
    }
}

/// Called once Stella is ready under this launcher: a launcher on trial tells the one that started it, and
/// becomes the installed launcher when that one has exited.
pub fn confirm(ctx: &mut Ctx) {
    let Some(fd) = ctx.trial.take() else { return };
    let paths = ctx.paths.clone();
    let version = crate::config::get().version as i64;
    let self_test = ctx.opts.self_test;
    let promote = move || {
        let moved = crate::platform::promote_self(&paths);
        let mut t = read(&paths);
        t.candidate = 0;
        t.attempts = 0;
        if moved && t.refused == version {
            t.refused = 0;
        }
        write(&paths, t);
        #[cfg(not(target_os = "macos"))]
        if !self_test {
            crate::platform::install::settle(&paths);
        }
        // Off while on trial; the installed launcher checks for its own updates from now on.
        crate::updater::start_checks(&paths, self_test);
    };
    if !crate::platform::trial_send_ready(&fd) {
        log!("update: the launcher that started this one is gone");
        promote();
        return;
    }
    log!("update: Stella is ready; {version} becomes the installed launcher once the launcher that started it exits");
    std::thread::spawn(move || {
        crate::platform::trial_wait_parent(fd);
        promote();
    });
}

/// A launcher on trial shows no recovery window: it exits, and the installed launcher carries on.
pub fn give_up(ctx: &Ctx, why: &str) {
    if ctx.trial.is_none() {
        return;
    }
    log!("update: on trial, Stella didn't get ready ({why}); leaving it to the installed launcher");
    crate::setup::flush();
    std::process::exit(3);
}

/// What `<bin> --version` prints (-1 when it doesn't answer within 30 s or doesn't run).
pub fn probe_version(bin: &std::path::Path) -> i64 {
    use std::io::Read;
    let mut cmd = std::process::Command::new(bin);
    cmd.arg("--version").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
    crate::platform::hide_window(&mut cmd);
    let Ok(mut child) = cmd.spawn() else { return -1 };
    // A wedged or corrupt candidate can never hold the updater (or a handover) for more than 15 s.
    let deadline = util::monotonic() + 15.0;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) if util::monotonic() < deadline => util::sleep_ms(20),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let mut out = String::new();
    if let Some(mut o) = child.stdout.take() {
        let _ = o.read_to_string(&mut out);
    }
    match status {
        Some(s) if s.success() => out.trim().parse().unwrap_or(-1),
        _ => -1,
    }
}

/// Before a start: a newer staged launcher (bin/stella-launcher.candidate, .Stella-candidate.app,
/// Stella.exe.update) gets a trial. Returns only when this launcher carries on.
pub fn hand_over_if_updated(ctx: &mut Ctx, show: bool) {
    let own = crate::config::get().version as i64;
    if own <= 0 || ctx.opts.self_test || ctx.trial.is_some() {
        return;
    }
    let candidate = crate::platform::candidate_launcher(&ctx.paths);
    if !candidate.exists() {
        return;
    }
    // From the last check through the spawn, nothing is staged over the candidate.
    let stage = crate::updater::STAGE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if !crate::updater::candidate_trusted(&ctx.paths) {
        return;
    }
    let version = probe_version(&crate::platform::launcher_executable(&candidate));
    let mut t = read(&ctx.paths);
    if version <= own || version == t.refused {
        log!("update: removing candidate {version}, {}", if version == t.refused { "which failed its trial here" } else { "no newer than this launcher" });
        util::remove_tree(&candidate);
        return;
    }
    t.attempts = if t.candidate == version { t.attempts + 1 } else { 1 };
    t.candidate = version;
    if t.attempts > 2 {
        log!("update: {version} was tried twice without an answer; refusing it");
        write(&ctx.paths, Record { candidate: 0, attempts: 0, refused: version });
        util::remove_tree(&candidate);
        return;
    }
    write(&ctx.paths, t);
    let timeout = util::env_seconds(&["STELLA_LAUNCHER_TRIAL_TIMEOUT_SECONDS"], 20.0 * 60.0);
    log!("update: {version} is on trial; it becomes the installed launcher once Stella is ready under it");
    crate::updater::TRIAL_RUNNING.store(true, std::sync::atomic::Ordering::SeqCst);
    drop(stage);
    ctx.links.extend(crate::reopen::drain());
    let end = crate::platform::run_trial(ctx, &candidate, show, timeout);
    crate::updater::TRIAL_RUNNING.store(false, std::sync::atomic::Ordering::SeqCst);
    match end {
        crate::platform::TrialEnd::Promoted => {
            log!("update: Stella is ready under {version}; this launcher ({own}) exits so it becomes the installed launcher");
            crate::setup::flush();
            std::process::exit(0);
        }
        crate::platform::TrialEnd::Failed(why, cand_pid) => {
            let moved = !candidate.exists();
            let mut t = read(&ctx.paths);
            t.candidate = 0;
            t.attempts = 0;
            if !moved {
                t.refused = version;
                util::remove_tree(&candidate);
            }
            write(&ctx.paths, t);
            crate::recovery::forget();
            log!("update: {version} stopped before Stella was ready ({why}); refused, staying on {own}");
            if let Some(pid) = cand_pid {
                ctx.adopt_from = Some(pid);
            }
        }
    }
}