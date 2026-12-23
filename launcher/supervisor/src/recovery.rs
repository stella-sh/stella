//! <root>/supervisor-recovery.json: what the recovery ladder tried, durable across launcher restarts, and the
//! versions that failed to start (`fled`), which the app's updater reads so it never takes one again until a
//! newer version supersedes it.
use crate::paths::Paths;
use crate::util;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Exit75Window {
    pub commit: String,
    pub times: Vec<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailureNote {
    pub commit: String,
    pub termination: String,
    pub phase: String,
    pub at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Recovery {
    #[serde(default = "one")]
    pub format: u32,
    /// Pre-stable failures per commit since it last reached stable.
    #[serde(default)]
    pub tried: BTreeMap<String, u32>,
    /// Versions that failed to start and were left; newest last.
    #[serde(default)]
    pub fled: Vec<String>,
    #[serde(default)]
    pub exit75_window: Exit75Window,
    #[serde(default)]
    pub last_failure: Option<FailureNote>,
    #[serde(default)]
    pub updated_at: i64,
}
fn one() -> u32 {
    1
}

pub const EXIT75_STORM: usize = 3;
pub const EXIT75_WINDOW_MS: i64 = 60_000;

/// The ladder's state for the life of this launcher. supervisor-recovery.json is read once, at the first load, and
/// written after every change, but what this launcher counts never depends on that write: with the file unwritable
/// (a full disk) a lost save would make every failure the first one again and rung 1 would repeat forever.
static MEMORY: std::sync::Mutex<Option<Recovery>> = std::sync::Mutex::new(None);

/// A launcher on trial may have written supervisor-recovery.json: the next load reads it again.
pub fn forget() {
    *MEMORY.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

impl Recovery {
    pub fn load(paths: &Paths) -> Recovery {
        let mut mem = MEMORY.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(r) = mem.as_ref() {
            return r.clone();
        }
        let r = util::read_string(&paths.recovery_file()).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Recovery { format: 1, ..Default::default() });
        *mem = Some(r.clone());
        r
    }
    /// Keeps the state in memory, then writes it (best effort: the error is returned so a full disk can be told).
    pub fn save(&mut self, paths: &Paths) -> std::io::Result<()> {
        self.format = 1;
        self.updated_at = util::wall_ms();
        *MEMORY.lock().unwrap_or_else(|e| e.into_inner()) = Some(self.clone());
        let text = format!("{}\n", serde_json::to_string_pretty(self).unwrap());
        let r = util::durable_write(&paths.recovery_file(), text.as_bytes());
        if let Err(e) = &r {
            crate::log!("recovery: could not write {}: {e}", paths.recovery_file().display());
        }
        r
    }
    pub fn flee(&mut self, commit: &str) {
        if !self.fled.iter().any(|c| c == commit) {
            self.fled.push(commit.to_string());
            if self.fled.len() > 32 {
                self.fled.remove(0);
            }
        }
    }
    pub fn fled(&self, commit: &str) -> bool {
        self.fled.iter().any(|c| c == commit)
    }
    /// One more exit 75 on `commit`; true when it makes a storm (more than EXIT75_STORM within the window
    /// without reaching stable, #67).
    pub fn note_exit75(&mut self, commit: &str) -> bool {
        let now = util::wall_ms();
        if self.exit75_window.commit != commit {
            self.exit75_window = Exit75Window { commit: commit.into(), times: vec![] };
        }
        self.exit75_window.times.retain(|t| now - t < EXIT75_WINDOW_MS);
        self.exit75_window.times.push(now);
        self.exit75_window.times.len() > EXIT75_STORM
    }
    /// A version that reached stable is no longer one that "doesn't start": a flee from an earlier, passing failure
    /// (a slow cold start, a full disk) must not keep the ladder from going back to it once it is known-good.
    pub fn reached_stable(&mut self, commit: &str) {
        self.tried.remove(commit);
        if self.fled.iter().any(|c| c == commit) {
            self.fled.retain(|c| c != commit);
            crate::log!("recovery: {} reached stable; it no longer counts as a version that doesn't start", util::short(commit));
        }
        if self.exit75_window.commit == commit {
            self.exit75_window.times.clear();
        }
    }
}