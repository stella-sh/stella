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
        self.name.to_ascii_lowercase().starts_with("git")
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

/// Windows' hidden window and macOS' Apple Events take the reopen asks without a listener of the launcher's.
#[cfg(not(target_os = "linux"))]
pub fn listen_reopen(_paths: &crate::paths::Paths) {}
