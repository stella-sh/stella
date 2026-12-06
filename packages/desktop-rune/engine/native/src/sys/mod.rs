//! Per-OS system calls behind the namespaces.

#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::*;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;

pub struct OsInfo {
    pub uid: u32,
    pub gid: u32,
    pub hostname: String,
    pub homedir: String,
    pub username: String,
    pub shell: Option<String>,
    pub release: String,
    pub version: String,
    pub totalmem: u64,
    pub cpu_model: String,
}

#[derive(Default)]
pub struct Rusage {
    pub user_us: f64,
    pub system_us: f64,
    pub max_rss_kb: f64,
    pub minor_faults: f64,
    pub major_faults: f64,
    pub fs_read: f64,
    pub fs_write: f64,
    pub voluntary_switches: f64,
    pub involuntary_switches: f64,
}

/// "en_US.UTF-8" → "en-US"; "C" and "POSIX" → "en-US".
#[cfg(unix)]
pub fn bcp47(posix: &str) -> String {
    let base = posix.split(['.', '@']).next().unwrap_or("");
    if base.is_empty() || base == "C" || base == "POSIX" {
        return "en-US".into();
    }
    base.replace('_', "-")
}