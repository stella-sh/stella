//! Every flag the three earlier launchers took, with the same meaning.
use crate::log;

pub const USAGE: &str = "usage: stella-launcher [--start [--show]] [--recovery] [--version] [--self-test] [--source <path|git url>]
                       [--source-ref <ref>] [--backend <url>] [--bun <path>] [--hold <seconds>]
                       [--recovery-choice return|repair|retry|quit] [--capture-dir <dir>]
                       [--engine electron|rune] [--engine-bin <path>] [--after <pid>] [--trial <lock>:<pipe>:<pid>[:<links>]]
                       [--hold-window <screenshot> <x> <y> <w> <h>] [stella://<link>]

Opening the launcher starts Stella; its window shows only for an install or update step, or
when Stella can't start. --recovery shows the window with Start, rollback and reinstall instead.
A stella:// link goes to Stella: with its start, or to the Stella already running, which comes forward.

Environment: STELLA_LAUNCHER_ROOT (install root, for testing),
STELLA_LAUNCHER_KEY_FILE (0600 PEM instead of the OS key store),
STELLA_LAUNCHER_BACKEND_URL (wins over <root>/server.json), STELLA_LAUNCHER_STABLE_SECONDS (or _SECS),
STELLA_LAUNCHER_READY_TIMEOUT_SECONDS, STELLA_LAUNCHER_ENGINE_BIN (a local stella-engine binary),
STELLA_LAUNCHER_TRIAL_TIMEOUT_SECONDS, STELLA_LAUNCHER_INSTALL_DIR (Windows: instead of %LOCALAPPDATA%\\Programs\\Stella).
";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Choice {
    None,
    Return,
    Retry,
    Repair,
    Quit,
}

#[derive(Debug, Clone)]
pub struct HoldWindow {
    pub screenshot: String,
    pub rect: [i32; 4],
}

#[derive(Debug, Clone)]
pub struct Options {
    pub self_test: bool,
    pub start: bool,
    pub show: bool,
    pub recovery: bool,
    pub source: Option<String>,
    pub source_ref: Option<String>,
    pub backend: Option<String>,
    pub local_bun: Option<String>,
    pub engine: Option<String>,
    pub engine_bin: Option<String>,
    pub hold: f64,
    pub recovery_choice: Choice,
    pub capture_dir: Option<String>,
    pub ready_timeout: f64,
    pub stable_seconds: f64,
    pub after: u32,
    /// Windows: the handles and parent a launcher on trial was given.
    pub trial: Option<(u64, u64, u32, bool)>,
    pub hold_window: Option<HoldWindow>,
    /// --start … --hold-window <hold.json>: the hold shown while this launcher starts Stella.
    pub start_hold: Option<String>,
    pub links: Vec<String>,
}

pub fn is_stella_link(arg: &str) -> bool {
    arg.len() >= 10
        && arg.len() <= 8192
        && arg.get(..9).map(|p| p.eq_ignore_ascii_case("stella://")).unwrap_or(false)
        && !arg.bytes().any(|b| b < 0x20 || b == 0x7f)
}

/// The system opens a link as `Stella.exe "<link>"`, and a quote mark in the link ends it there: what follows would read
/// as options, from whoever wrote the link. Started with a link, only that link counts. Returns how much was dropped.
pub fn only_the_link(args: &mut Vec<String>) -> usize {
    let link = args.get(1).is_some_and(|a| a.trim_start().get(..7).is_some_and(|p| p.eq_ignore_ascii_case("stella:")));
    if link { args.drain(2..).count() } else { 0 }
}

pub const OPEN_URL_ENV: &str = "STELLA_LAUNCHER_OPEN_URL_";

pub fn parse(args: &[String]) -> Options {
    let backend = std::env::var("STELLA_LAUNCHER_BACKEND_URL").ok().filter(|v| !v.trim().is_empty());
    let mut o = Options {
        self_test: false,
        start: false,
        show: false,
        recovery: false,
        source: None,
        source_ref: None,
        backend,
        local_bun: None,
        engine: std::env::var("STELLA_LAUNCHER_ENGINE").ok().filter(|v| !v.is_empty()),
        engine_bin: std::env::var("STELLA_LAUNCHER_ENGINE_BIN").ok().filter(|v| !v.is_empty()),
        hold: 0.0,
        recovery_choice: Choice::None,
        capture_dir: None,
        ready_timeout: crate::util::env_seconds(&["STELLA_LAUNCHER_READY_TIMEOUT_SECONDS"], 90.0),
        stable_seconds: crate::util::env_seconds(&["STELLA_LAUNCHER_STABLE_SECONDS", "STELLA_LAUNCHER_STABLE_SECS"], 60.0),
        after: 0,
        trial: None,
        hold_window: None,
        start_hold: None,
        links: Vec::new(),
    };
    for i in 0..16 {
        let name = format!("{OPEN_URL_ENV}{i}");
        if let Ok(v) = std::env::var(&name) {
            if is_stella_link(&v) {
                o.links.push(v);
            }
            #[cfg(unix)]
            crate::platform::blank_env(&name);
            std::env::remove_var(&name);
        }
    }
    let mut i = 1;
    let value = |i: &mut usize, a: &str| -> String {
        *i += 1;
        match args.get(*i) {
            Some(v) => v.clone(),
            None => {
                eprint!("{a} needs a value\n{USAGE}");
                std::process::exit(64);
            }
        }
    };
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "--self-test" => o.self_test = true,
            "--start" => o.start = true,
            "--show" => o.show = true,
            "--recovery" => o.recovery = true,
            "--source" => o.source = Some(value(&mut i, a)),
            "--source-ref" => o.source_ref = Some(value(&mut i, a)),
            "--backend" => o.backend = Some(value(&mut i, a)),
            "--bun" => o.local_bun = Some(value(&mut i, a)),
            "--engine" => o.engine = Some(value(&mut i, a)),
            "--engine-bin" => o.engine_bin = Some(value(&mut i, a)),
            "--hold" => o.hold = value(&mut i, a).parse().unwrap_or(0.0),
            "--capture-dir" => o.capture_dir = Some(value(&mut i, a)),
            "--after" => o.after = value(&mut i, a).parse().unwrap_or(0),
            "--trial" => {
                let v = value(&mut i, a);
                let f: Vec<&str> = v.split(':').collect();
                let n = |k: usize| f.get(k).and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
                if f.len() >= 3 && n(0) > 0 && n(1) > 0 && n(2) > 0 {
                    o.trial = Some((n(0), n(1), n(2) as u32, f.len() == 4 && n(3) == 1));
                } else {
                    log!("launcher: ignoring --trial {v}");
                }
            }
            "--hold-window" => {
                let shot = value(&mut i, a);
                // A Swift launcher hands its trial over as --start [--show] --hold-window <hold.json>: one value,
                // the hold to show while this launcher starts Stella.
                if args.get(i + 1).map(|n| n.parse::<i32>().is_err()).unwrap_or(true) {
                    o.start_hold = Some(shot);
                    i += 1;
                    continue;
                }
                let mut rect = [0i32; 4];
                for r in rect.iter_mut() {
                    *r = value(&mut i, a).parse().unwrap_or(0);
                }
                o.hold_window = Some(HoldWindow { screenshot: shot, rect });
            }
            "--recovery-choice" => {
                o.recovery_choice = match value(&mut i, a).as_str() {
                    "return" => Choice::Return,
                    "retry" => Choice::Retry,
                    "repair" => Choice::Repair,
                    "quit" => Choice::Quit,
                    _ => {
                        eprintln!("unknown recovery choice");
                        std::process::exit(64);
                    }
                }
            }
            "-h" | "--help" | "/?" => {
                print!("{USAGE}");
                std::process::exit(0);
            }
            "" => {}
            _ if is_stella_link(a) => o.links.push(a.to_string()),
            _ if a.len() >= 7 && a[..7].eq_ignore_ascii_case("stella:") => {
                log!("launcher: ignoring a stella: argument that isn't a link")
            }
            _ if a.starts_with("-psn_") => {}
            // After a link it may be the rest of one, cut at a space.
            _ if !o.links.is_empty() => log!("launcher: ignoring an argument after a stella:// link"),
            _ => log!("launcher: ignoring argument {a}"),
        }
        i += 1;
    }
    o.links.truncate(16);
    o
}
/// The options a launcher on trial must start Stella with too (what runs and against which backend).
pub fn trial_args(o: &Options) -> Vec<String> {
    let mut a = vec![];
    for (flag, v) in [("--bun", &o.local_bun), ("--engine", &o.engine), ("--engine-bin", &o.engine_bin), ("--backend", &o.backend)] {
        if let Some(v) = v {
            a.push(flag.to_string());
            a.push(v.clone());
        }
    }
    a
}
