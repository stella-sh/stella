//! <root>/slots.json: which finished build an install starts. Same schema, lock and durable write as
//! packages/desktop-rune/main/services/app-source/release-slots.ts.
use crate::log;
use crate::paths::Paths;
use crate::util::{self, is_commit, short};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Slots {
    pub format: u32,
    pub mode: String,
    pub active: String,
    pub active_path: String,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub known_good: Option<String>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub known_good_path: Option<String>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub base_release: Option<String>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub base_release_path: Option<String>,
    #[serde(default)]
    pub custom_fallback_from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live: Option<serde_json::Value>,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_host: Option<Box<Slots>>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

fn slot_path_ok(p: &str, commit: Option<&str>) -> bool {
    if p == "app" {
        return true;
    }
    match p.strip_prefix("releases/") {
        Some(c) => is_commit(c) && commit.map(|x| x == c).unwrap_or(true),
        None => false,
    }
}

impl Slots {
    pub fn selected(&self) -> &Slots {
        self.pending_host.as_deref().unwrap_or(self)
    }

    /// Whether what starts next is the version that last ran stable here.
    pub fn seen_working(&self) -> bool {
        self.known_good.as_deref() == Some(self.active.as_str())
    }

    pub fn live_id(&self, instance: &str, gen: u64) -> u64 {
        let Some(v) = self.live.as_ref() else { return 0 };
        if v["instance"] != instance || v["spawnGen"] != gen || v["commit"] != self.active || v["path"] != self.active_path {
            return 0;
        }
        v["id"].as_u64().filter(|id| *id <= 9_007_199_254_740_991).unwrap_or(0)
    }

    /// release-slots.ts releaseSlotsProblem: None when the supervisor may start from it.
    pub fn problem(&self) -> Option<&'static str> {
        if let Some(pending) = &self.pending_host {
            if pending.pending_host.is_some() || pending.problem().is_some() { return Some("pendingHost"); }
        }
        if self.updated_at.unsigned_abs() > 9_007_199_254_740_991 { return Some("updatedAt"); }
        if self.format != 1 { return Some("format"); }
        if self.mode != "slot" && self.mode != "custom" { return Some("mode"); }
        if !is_commit(&self.active) { return Some("active is not a commit"); }
        if !slot_path_ok(&self.active_path, if self.mode == "slot" { Some(&self.active) } else { None }) { return Some("activePath"); }
        if self.mode == "custom" && self.active_path != "app" { return Some("custom mode runs app"); }
        if self.known_good.is_none() != self.known_good_path.is_none() { return Some("knownGood and knownGoodPath go together"); }
        if let (Some(k), Some(p)) = (&self.known_good, &self.known_good_path) {
            if !is_commit(k) || !slot_path_ok(p, if p == "app" { None } else { Some(k) }) { return Some("knownGood"); }
        }
        if let Some(b) = &self.base_release { if !is_commit(b) { return Some("baseRelease"); } }
        if let Some(p) = &self.base_release_path {
            if p == "app" || !slot_path_ok(p, Some(self.base_release.as_deref().unwrap_or(""))) { return Some("baseReleasePath"); }
        }
        if let Some(c) = &self.custom_fallback_from { if !is_commit(c) { return Some("customFallbackFrom"); } }
        None
    }
}

pub enum Read {
    Absent,
    Ok(Slots),
    Broken(String),
}

pub fn read(paths: &Paths) -> Read {
    match fs::read_to_string(paths.slots_file()) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Read::Absent,
        Err(e) => Read::Broken(e.to_string()),
        Ok(text) => match serde_json::from_str::<Slots>(&text) {
            Err(_) => Read::Broken("not JSON".into()),
            Ok(s) => match s.problem() {
                Some(p) => Read::Broken(p.into()),
                None => Read::Ok(s),
            },
        },
    }
}

/// The file in the lock directory naming its writer ("<pid>\n"), so a writer that died is seen at once
/// (release-slots.ts LOCK_OWNER).
const LOCK_OWNER: &str = "owner";

struct LockGuard(PathBuf);
impl Drop for LockGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.0.join(LOCK_OWNER));
        let _ = fs::remove_dir(&self.0);
    }
}

fn lock_owner(dir: &Path) -> Option<u32> {
    fs::read_to_string(dir.join(LOCK_OWNER)).ok()?.trim().parse::<u32>().ok().filter(|p| *p > 0)
}

/// Temp files of slots.json writes a writer that died left beside it (release-slots.ts writes
/// "slots.json.<pid>.<hex>.tmp", util::durable_write ".slots.json.tmp-<pid>-<ms>"); run under the lock.
fn sweep_dead_temps(paths: &Paths) {
    let Ok(dir) = fs::read_dir(&paths.root) else { return };
    let me = std::process::id();
    for e in dir.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let pid = if let Some(rest) = name.strip_prefix(".slots.json.tmp-") {
            rest.split('-').next().and_then(|p| p.parse::<u32>().ok())
        } else if let Some(rest) = name.strip_prefix("slots.json.").and_then(|r| r.strip_suffix(".tmp")) {
            rest.split('.').next().and_then(|p| p.parse::<u32>().ok())
        } else {
            None
        };
        if let Some(pid) = pid {
            if pid != me && !crate::platform::pid_alive(pid) {
                let _ = fs::remove_file(e.path());
            }
        }
    }
}

fn take_lock(paths: &Paths) -> Result<LockGuard, String> {
    let dir = PathBuf::from(format!("{}.lock", paths.slots_file().display()));
    let deadline = util::monotonic() + 10.0;
    let me = std::process::id();
    loop {
        match fs::create_dir(&dir) {
            Ok(_) => {
                let _ = fs::write(dir.join(LOCK_OWNER), format!("{me}\n"));
                sweep_dead_temps(paths);
                return Ok(LockGuard(dir));
            }
            Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err(format!("{}: {e}", dir.display())),
            Err(_) => {}
        }
        let old = fs::metadata(&dir)
            .and_then(|m| m.modified())
            .map(|t| SystemTime::now().duration_since(t).unwrap_or_default() > Duration::from_secs(60))
            .unwrap_or(false);
        // A writer that died holds it no longer: its lock goes at once when it named itself, else after 60 s.
        let holder = lock_owner(&dir);
        let dead = holder.map(|p| p != me && !crate::platform::pid_alive(p)).unwrap_or(false);
        if old || dead {
            let aside = PathBuf::from(format!("{}.stale-{}-{}", dir.display(), me, util::wall_ms()));
            if fs::rename(&dir, &aside).is_ok() {
                // Between the look and the move another waiter may have broken it and taken it anew: that lock goes back.
                let moved = lock_owner(&aside);
                if dead && moved != holder && moved.map(crate::platform::pid_alive).unwrap_or(false) && fs::rename(&aside, &dir).is_ok() {
                    continue;
                }
                log!("slots: {} was left by a writer that {}; moved aside", dir.display(), if dead { "is gone" } else { "held it over 60 s" });
                let _ = fs::remove_dir_all(&aside);
            }
            continue;
        }
        if util::monotonic() > deadline {
            return Err(format!("{} is held by another writer", dir.display()));
        }
        util::sleep_ms(50);
    }
}
/// Read under the writers' lock, change, write durably (field order as release-slots.ts writes it).
pub fn update(paths: &Paths, change: impl FnOnce(Option<Slots>) -> Result<Option<Slots>, String>) -> Result<Option<Slots>, String> {
    let _ = fs::create_dir_all(&paths.root);
    let _lock = take_lock(paths)?;
    let current = match read(paths) {
        Read::Broken(d) => return Err(format!("slots.json is unreadable: {d}")),
        Read::Ok(s) => Some(s),
        Read::Absent => None,
    };
    let next = change(current.clone())?;
    let Some(mut next) = next else { return Ok(current) };
    if Some(&next) == current.as_ref() {
        return Ok(current);
    }
    // A live record belongs to the version it names: another one selected here starts without it.
    if current.as_ref().is_some_and(|s| s.active != next.active || s.active_path != next.active_path)
        && !next.live.as_ref().is_some_and(|v| v["commit"] == next.active && v["path"] == next.active_path)
    {
        next.live = None;
    }
    next.format = 1;
    next.updated_at = util::wall_ms();
    if let Some(p) = next.problem() {
        return Err(format!("refusing to write slots.json: {p}"));
    }
    let text = format!("{}\n", serde_json::to_string_pretty(&next).unwrap());
    util::durable_write(&paths.slots_file(), text.as_bytes()).map_err(|e| e.to_string())?;
    match read(paths) {
        Read::Ok(s) => Ok(Some(s)),
        _ => Err("slots.json didn't read back".into()),
    }
}

/// With no window left to retain, replay the selected build as an ordinary cold start. Older
/// hosts must see that build at the top level, but never inherit proof from the dead host.
pub fn resume_pending(paths: &Paths) -> Result<(), String> {
    if !matches!(read(paths), Read::Ok(s) if s.pending_host.is_some()) { return Ok(()); }
    update(paths, |cur| {
        let Some(s) = cur else { return Ok(None) };
        let Some(mut target) = s.pending_host else { return Ok(None) };
        target.live = None;
        for (key, value) in s.extra {
            target.extra.entry(key).or_insert(value);
        }
        Ok(Some(*target))
    })?;
    Ok(())
}

pub fn dir_of(paths: &Paths, rel: &str) -> PathBuf {
    paths.at(rel)
}

/// A slot is startable when its host entry is there.
pub fn slot_ok(dir: &Path) -> bool {
    host_entry(dir).is_file()
}

pub fn host_entry(dir: &Path) -> PathBuf {
    dir.join("packages/desktop-rune/host/main.tsx")
}

pub fn git_head(git: &Path, app: &Path) -> Option<String> {
    let o = std::process::Command::new(git).args(["rev-parse", "--verify", "HEAD^{commit}"]).current_dir(app).output().ok()?;
    let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
    if o.status.success() && is_commit(&s) { Some(s) } else { None }
}

pub fn git_ref(git: &Path, app: &Path, r: &str) -> Option<String> {
    let o = std::process::Command::new(git).args(["rev-parse", "--verify", "--quiet", &format!("{r}^{{commit}}")]).current_dir(app).output().ok()?;
    let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
    if o.status.success() && is_commit(&s) { Some(s) } else { None }
}

/// HEAD of a checkout without running git (a plain .git/HEAD → loose ref or packed-refs).
pub fn read_head_plain(app: &Path) -> Option<String> {
    let git = app.join(".git");
    if !git.is_dir() {
        return None;
    }
    let head = fs::read_to_string(git.join("HEAD")).ok()?;
    let head = head.trim();
    if is_commit(head) {
        return Some(head.to_string());
    }
    let r = head.strip_prefix("ref: ")?;
    if let Ok(s) = fs::read_to_string(git.join(r)) {
        let s = s.trim();
        if is_commit(s) { return Some(s.to_string()); }
    }
    let packed = fs::read_to_string(git.join("packed-refs")).ok()?;
    packed.lines().find_map(|l| {
        let (sha, name) = l.split_once(' ')?;
        (name == r && is_commit(sha)).then(|| sha.to_string())
    })
}

/// The first slots.json of an install that so far started from its checkout (pre-#105): it keeps starting
/// <root>/app at its HEAD, which is also its last known good version unless refs/stella/known-good says otherwise.
pub fn migrate_existing(paths: &Paths, git: Option<&Path>) -> Result<Slots, String> {
    let app = paths.app();
    // A first-stage app bundle a Swift or C launcher unpacked has no .git until its history is hydrated (which that
    // launcher may still be doing in the background while this one starts on trial): launcher-state.json names
    // its commit until then.
    let bundle = || {
        let c = util::read_json(&paths.state_file())?.get("bundleCommit")?.as_str().filter(|c| is_commit(c))?.to_string();
        log!("slots: app has no git HEAD yet (its history is still being put in); it is the app bundle {}", short(&c));
        Some(c)
    };
    let head = git.and_then(|g| git_head(g, &app)).or_else(|| read_head_plain(&app)).or_else(bundle).ok_or("the checkout in app has no HEAD")?;
    let state = util::read_json(&paths.root.join("customization-state.json"));
    let customized = state.as_ref().and_then(|s| s.get("customized")).and_then(|v| v.as_bool()).unwrap_or(false);
    let base = state
        .as_ref()
        .and_then(|s| s.get("baseRelease").or_else(|| s.get("upstream")))
        .and_then(|v| v.as_str())
        .filter(|c| is_commit(c))
        .map(String::from);
    let base_path = base.as_ref().map(|b| format!("releases/{b}")).filter(|p| customized && slot_ok(&paths.at(p)));
    let known = git.and_then(|g| git_ref(g, &app, "refs/stella/known-good")).unwrap_or_else(|| head.clone());
    let s = update(paths, |cur| {
        if cur.is_some() {
            return Ok(None);
        }
        Ok(Some(Slots {
            format: 1,
            mode: if customized { "custom".into() } else { "slot".into() },
            active: head.clone(),
            active_path: "app".into(),
            known_good: Some(known.clone()),
            known_good_path: Some("app".into()),
            base_release: if customized { base.clone() } else { None },
            base_release_path: base_path.clone(),
            custom_fallback_from: None,
            live: None,
            updated_at: 0,
            pending_host: None,
            extra: Default::default(),
        }))
    })?;
    let s = s.ok_or("slots.json")?;
    log!("slots: this install started from its checkout so far; slots.json now starts app at {} ({}, known good {})", short(&s.active), s.mode, short(s.known_good.as_deref().unwrap_or("-")));
    Ok(s)
}