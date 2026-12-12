//! What differs per OS: spawning into a contained process tree, freezing and ending that tree, the control
//! channel's transport, the instance lock, key storage and file attributes. The supervisor's logic above this
//! is shared by all three.
#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::*;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
pub use linux::*;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::*;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;

/// How a spawn ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Exit {
    Code(i32),
    Signal(i32),
}

impl Exit {
    pub fn describe(&self) -> String {
        match self {
            Exit::Code(c) => format!("exit {c}"),
            Exit::Signal(s) => format!("signal {s}"),
        }
    }
}

/// What to start, with its control channel's names already in env.
pub struct SpawnSpec {
    pub program: std::path::PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: std::path::PathBuf,
    /// Unix: the reconnect socket (STELLA_LAUNCHER_SOCKET); Windows: the pipe name (STELLA_LAUNCHER_PIPE).
    pub channel_name: String,
}

/// A process the tree scan found: its pid and executable name.
#[derive(Debug, Clone)]
pub struct Member {
    pub pid: u32,
    pub name: String,
}

impl Member {
    /// git and its helpers (git-remote-http, git.exe, git-sleep in tests) only ever get asked to end, so a
    /// repository lock is never left behind at 0 bytes.
    pub fn is_git(&self) -> bool {
        is_git_name(&self.name)
    }
}

pub(crate) fn is_git_name(name: &str) -> bool {
    name.to_ascii_lowercase().starts_with("git")
}
// ---- Stella's own programs: the only ones a sweep after an abnormal end ever signals ----
// Registered before each spawn (supervise.rs): the install root (runtimes/, app/, releases/, bin/, servers/: the
// engine, Bun, the runtime, CLIs Stella ships, every release slot) and the slot it runs (--source <dir>), plus the
// exact engine and Bun this start uses (--engine-bin, a Bun from elsewhere). Anything else in an engine's session
// (Unix) or Stella's job (Windows), such as an app Stella opened for the person or a program a person's agent
// started, is theirs and is left running.
struct OwnPrograms {
    roots: Vec<String>,
    exes: Vec<String>,
}
static OWN_PROGRAMS: std::sync::Mutex<OwnPrograms> = std::sync::Mutex::new(OwnPrograms { roots: Vec::new(), exes: Vec::new() });

/// A path as the OS reports a running image: canonical (symlinks resolved; plain, not \\?\, on Windows) and as
/// given, without trailing separators. The filesystem root and a bare drive are never a Stella root.
fn own_forms(p: &std::path::Path, out: &mut Vec<String>) {
    let mut forms = vec![p.to_path_buf()];
    if let Ok(c) = std::fs::canonicalize(p) {
        forms.insert(0, plain_path(c));
    }
    for f in forms {
        let s = f.to_string_lossy().to_string();
        let s = s.trim_end_matches(['/', '\\']).to_string();
        let bare_drive = s.len() == 2 && s.as_bytes()[1] == b':';
        if s.is_empty() || bare_drive || out.contains(&s) {
            continue;
        }
        out.push(s);
    }
}

/// Before each spawn: the directories whose executables are Stella's and the exact executables it runs.
pub fn set_own_programs(roots: &[&std::path::Path], exes: &[&std::path::Path]) {
    let mut own = OwnPrograms { roots: vec![], exes: vec![] };
    for r in roots {
        own_forms(r, &mut own.roots);
    }
    for e in exes {
        own_forms(e, &mut own.exes);
    }
    *OWN_PROGRAMS.lock().unwrap() = own;
}

/// Whether image (a running process's executable path) is one of Stella's: under a registered root, or one of
/// its exact executables. Case-insensitive with either separator on Windows.
pub(crate) fn is_stella_image(image: &str) -> bool {
    if image.is_empty() {
        return false;
    }
    let own = OWN_PROGRAMS.lock().unwrap();
    #[cfg(windows)]
    {
        let image = image.to_lowercase();
        let within = |dir: &String| {
            let dir = dir.to_lowercase();
            image.len() > dir.len() && image.starts_with(&dir) && image[dir.len()..].starts_with(['\\', '/'])
        };
        own.roots.iter().any(within) || own.exes.iter().any(|e| e.to_lowercase() == image)
    }
    #[cfg(not(windows))]
    {
        let within = |dir: &String| image.len() > dir.len() && image.starts_with(dir.as_str()) && image[dir.len()..].starts_with('/');
        own.roots.iter().any(within) || own.exes.iter().any(|e| e == image)
    }
}

/// Logs once per sweep that a process isn't Stella's own and is left as it is.
pub(crate) fn note_left(logged: &mut std::collections::HashSet<u32>, m: &Member, place: &str) {
    if logged.insert(m.pid) {
        crate::log!("supervisor: pid {} ({}) in stella-engine's {place} isn't one of Stella's own programs; leaving it", m.pid, m.name);
    }
}
/// The OS's region setting as an ISO country code, where it has one apart from the locale (setup counts).
#[cfg(target_os = "macos")]
pub fn region_code() -> Option<String> {
    // AppleLocale is "en_US" or "en_US@calendar=…"; the region is what follows the underscore.
    let o = std::process::Command::new("/usr/bin/defaults").args(["read", "-g", "AppleLocale"]).output().ok()?;
    let v = String::from_utf8_lossy(&o.stdout).trim().to_string();
    let region = v.split('@').next()?.split(['_', '-']).nth(1)?.to_string();
    (region.len() == 2).then_some(region)
}
#[cfg(windows)]
pub fn region_code() -> Option<String> {
    // The user's home location (Settings > Region), as GetUserDefaultGeoName gives it: "US", "DE", …
    extern "system" {
        fn GetUserDefaultGeoName(name: *mut u16, count: i32) -> i32;
    }
    let mut buf = [0u16; 16];
    let n = unsafe { GetUserDefaultGeoName(buf.as_mut_ptr(), buf.len() as i32) };
    if n <= 1 {
        return None;
    }
    let s = String::from_utf16_lossy(&buf[..(n as usize - 1)]);
    (s.len() == 2).then_some(s)
}
#[cfg(not(any(windows, target_os = "macos")))]
pub fn region_code() -> Option<String> {
    None
}

/// macOS: Stella opened again (Dock, Finder) and stella:// links arrive as Apple Events, collected by the
/// window; the supervisor picks them up here. Linux and Windows listeners hand them to crate::reopen directly.
#[cfg(target_os = "macos")]
pub fn poll_reopen() {
    let links = opened_links();
    if reopen_requested() || !links.is_empty() {
        crate::reopen::ask(true, None, links);
    }
}
#[cfg(not(target_os = "macos"))]
pub fn poll_reopen() {}

/// Windows' hidden window takes the reopen asks without a listener of the launcher's.
#[cfg(windows)]
pub fn listen_reopen(_paths: &crate::paths::Paths) {}
