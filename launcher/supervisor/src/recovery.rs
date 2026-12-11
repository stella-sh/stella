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

impl Recovery {
    pub fn load(paths: &Paths) -> Recovery {
        util::read_string(&paths.recovery_file()).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Recovery { format: 1, ..Default::default() })
    }
    pub fn save(&mut self, paths: &Paths) {
        self.format = 1;
        self.updated_at = util::wall_ms();
        let text = format!("{}\n", serde_json::to_string_pretty(self).unwrap());
        if let Err(e) = util::durable_write(&paths.recovery_file(), text.as_bytes()) {
            crate::log!("recovery: could not write {}: {e}", paths.recovery_file().display());
        }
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
    pub fn reached_stable(&mut self, commit: &str) {
        self.tried.remove(commit);
        if self.exit75_window.commit == commit {
            self.exit75_window.times.clear();
        }
    }
}