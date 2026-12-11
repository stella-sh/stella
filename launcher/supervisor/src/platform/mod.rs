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