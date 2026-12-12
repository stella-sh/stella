//! Quiet relaunches: an unattended update restart (the host's {"op":"exiting","quiet":"behind"|"minimized"|
//! "hidden"}) must never take the focus or come over what the user is doing (a fullscreen game). While quiet, no
//! launcher window comes forward (the hold window isn't shown; a failure opens without activating), the engine
//! gets STELLA_LAUNCH_QUIET and no activation token, and a launcher on trial inherits it (STELLA_LAUNCHER_QUIET).
//! It holds through the retry and rollback ladder and ends once Stella is ready, or when the user opens Stella.
use crate::log;
use std::sync::Mutex;

pub const ENGINE_ENV: &str = "STELLA_LAUNCH_QUIET";
pub const LAUNCHER_ENV: &str = "STELLA_LAUNCHER_QUIET";

static QUIET: Mutex<Option<String>> = Mutex::new(None);

fn valid(mode: &str) -> Option<&'static str> {
    match mode.trim() {
        "behind" => Some("behind"),
        "minimized" => Some("minimized"),
        "hidden" => Some("hidden"),
        _ => None,
    }
}

/// At launch: a quiet relaunch handed over to this launcher (on trial, or started again by the one before).
pub fn init_from_env() {
    if let Ok(v) = std::env::var(LAUNCHER_ENV) {
        std::env::remove_var(LAUNCHER_ENV);
        if let Some(m) = valid(&v) {
            set(Some(m));
        }
    }
}

/// Sets (Some) or ends (None) the quiet relaunch; the platform's windows follow.
pub fn set(mode: Option<&str>) {
    let mode = mode.and_then(valid);
    let mut q = QUIET.lock().unwrap_or_else(|e| e.into_inner());
    if q.as_deref() == mode {
        return;
    }
    match mode {
        Some(m) => log!("supervisor: quiet relaunch ({m}): nothing comes forward until Stella is ready"),
        None => log!("supervisor: the quiet relaunch is over"),
    }
    *q = mode.map(str::to_string);
    drop(q);
    crate::platform::window::set_quiet(mode.unwrap_or(""));
}

pub fn get() -> Option<String> {
    QUIET.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// A launcher started from this one (a trial candidate) keeps the quiet relaunch going.
pub fn pass_to(cmd: &mut std::process::Command) {
    match get() {
        Some(m) => cmd.env(LAUNCHER_ENV, m),
        None => cmd.env_remove(LAUNCHER_ENV),
    };
}

/// The engine's environment for a quiet start: STELLA_LAUNCH_QUIET, and no activation token (Wayland and
/// X11 startup notification would hand it the focus).
pub fn apply_env(env: &mut Vec<(String, String)>) {
    env.retain(|(k, _)| k != ENGINE_ENV);
    if let Some(m) = get() {
        env.retain(|(k, _)| k != "XDG_ACTIVATION_TOKEN" && k != "DESKTOP_STARTUP_ID");
        env.push((ENGINE_ENV.into(), m));
    }
}