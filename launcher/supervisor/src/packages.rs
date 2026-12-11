//! The checkout slot's packages (activePath "app": a custom install or a --source one). Published release
//! slots arrive with theirs; a checkout changes under Stella's own hands (an update that moved it, a rebuild),
//! so before each start its packages are installed again when bun.lock moved since the last install, or when
//! Stella left a packages-owed record (<git dir>/stella-deps-repair.json, checkout-move.ts DEPS_REPAIR_FILE)
//! after a move whose own install didn't finish. Then prepare-install.mjs runs once per HEAD. The record and the
//! state keys (bunLockHash, preparedHead in launcher-state.json) are the ones every launcher used, so an install
//! the C, C++ or Swift launcher set up carries straight on.
use crate::log;
use crate::util::{self, short};
use crate::Ctx;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub const DEPS_REPAIR_FILE: &str = "stella-deps-repair.json";

struct DepsDebt {
    owed: bool,
    path: Option<PathBuf>,
    record: Option<Vec<u8>>,
    why: String,
}

fn state() -> (PathBuf, Value) {
    let file = crate::paths::Paths::resolve().state_file();
    let v = util::read_json(&file).filter(|v| v.is_object()).unwrap_or_else(|| serde_json::json!({}));
    (file, v)
}

fn state_get(key: &str) -> Option<String> {
    state().1.get(key).and_then(|v| v.as_str()).map(str::to_string)
}

fn state_set(key: &str, value: Option<&str>) {
    let (file, mut v) = state();
    match value {
        Some(s) => v[key] = s.into(),
        None => {
            v.as_object_mut().map(|o| o.remove(key));
        }
    }
    if let Err(e) = util::durable_write(&file, serde_json::to_string_pretty(&v).unwrap().as_bytes()) {
        log!("prepare: could not save launcher-state.json: {e}");
    }
}

/// The installed packages no longer count (a failed or interrupted install).
fn forget_deps() {
    state_set("bunLockHash", None);
}

/// Records that `dir`'s packages are installed for its current bun.lock (a fresh --source install).
pub fn installed(dir: &Path) {
    if let Some(h) = util::sha256_file(&dir.join("bun.lock")) {
        state_set("bunLockHash", Some(&h));
    }
}

fn git(ctx: &Ctx, dir: &Path, args: &[&str]) -> Option<String> {
    let git = ctx.git.as_ref()?;
    let o = Command::new(git).args(args).current_dir(dir).stdin(Stdio::null()).output().ok()?;
    if !o.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
    (!s.is_empty()).then_some(s)
}

/// Puts back a record an earlier start claimed (<record>.launcher-<pid>) and never finished with.
fn recover_claims(dir: &Path) -> bool {
    let prefix = format!("{DEPS_REPAIR_FILE}.launcher-");
    let mut stuck = false;
    let Ok(rd) = fs::read_dir(dir) else { return false };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !name.starts_with(&prefix) {
            continue;
        }
        let claimed = e.path();
        let path = dir.join(DEPS_REPAIR_FILE);
        if fs::hard_link(&claimed, &path).is_ok() || path.exists() {
            let _ = fs::remove_file(&claimed);
            log!("prepare: put back the packages owed record an earlier start left aside");
        } else if fs::rename(&claimed, &path).is_ok() {
            log!("prepare: put back the packages owed record an earlier start left aside");
        } else {
            log!("prepare: could not put {} back", claimed.display());
            stuck = true;
        }
    }
    stuck
}

fn read_debt(ctx: &Ctx, dir: &Path) -> DepsDebt {
    let mut d = DepsDebt { owed: false, path: None, record: None, why: String::new() };
    if !dir.join(".git").exists() {
        return d;
    }
    let gitdir = match git(ctx, dir, &["rev-parse", "--absolute-git-dir"]) {
        Some(g) if Path::new(&g).is_absolute() => PathBuf::from(g),
        _ => {
            d.owed = true;
            d.why = "its git dir can't be found".into();
            return d;
        }
    };
    if recover_claims(&gitdir) {
        d.owed = true;
        d.why = "a record left aside can't be put back".into();
        return d;
    }
    let path = gitdir.join(DEPS_REPAIR_FILE);
    match fs::read(&path) {
        Ok(bytes) => {
            // Half a record is still a record: what it owes is the same install. Stella writes "why".
            let why = serde_json::from_slice::<Value>(&bytes).ok().and_then(|v| v.get("why").and_then(|w| w.as_str()).map(str::to_string));
            d.owed = true;
            d.why = why.filter(|w| !w.is_empty()).unwrap_or_else(|| "unknown".into());
            d.record = Some(bytes);
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            d.owed = true;
            d.why = format!("its record can't be read: {e}");
        }
    }
    d.path = Some(path);
    d
}

/// After the install: the record goes only if it is still the one read before it (Stella may have recorded
/// again meanwhile) and HEAD didn't move. Err = start again to finish.
fn discharge(ctx: &Ctx, dir: &Path, d: &DepsDebt, head: Option<&str>) -> Result<(), ()> {
    if !d.owed {
        return Ok(());
    }
    let (Some(path), Some(record), Some(head)) = (&d.path, &d.record, head) else {
        log!("prepare: installed, but the packages owed stay recorded for Stella ({})", d.why);
        return Ok(());
    };
    let Some(now_head) = git(ctx, dir, &["rev-parse", "HEAD"]) else {
        log!("prepare: HEAD can't be read after the install; the packages owed stay recorded");
        return Ok(());
    };
    if now_head != head {
        log!("prepare: HEAD moved from {} to {} during the install", short(head), short(&now_head));
        return Err(());
    }
    let claimed = PathBuf::from(format!("{}.launcher-{}", path.display(), std::process::id()));
    if let Err(e) = fs::rename(path, &claimed) {
        if e.kind() != std::io::ErrorKind::NotFound {
            log!("prepare: could not take up {}: {e}; Stella installs again", path.display());
        }
        return Ok(());
    }
    let now = fs::read(&claimed).ok();
    if now.as_deref() == Some(record.as_slice()) {
        let _ = fs::remove_file(&claimed);
        log!("prepare: the packages owed ({}) are in at {}", d.why, short(head));
        return Ok(());
    }
    if fs::hard_link(&claimed, path).is_ok() || path.exists() {
        let _ = fs::remove_file(&claimed);
    } else if fs::rename(&claimed, path).is_err() {
        log!("prepare: could not put {} back", path.display());
    }
    if now.is_some() {
        log!("prepare: the packages owed were recorded again during the install");
        return Err(());
    }
    log!("prepare: the packages owed record can't be read again; it stays for Stella");
    Ok(())
}

fn run_logged(ctx: &Ctx, bun: &Path, dir: &Path, args: &[&str], env: &[(String, String)], timeout_s: f64) -> Result<(), String> {
    let log_file = ctx.paths.logs().join("install.log");
    let out = fs::OpenOptions::new().create(true).append(true).open(&log_file).map_err(|e| e.to_string())?;
    let err_file = ctx.paths.run_dir().join(format!("prepare-{}.err", std::process::id()));
    let _ = fs::create_dir_all(ctx.paths.run_dir());
    let err = fs::File::create(&err_file).map_err(|e| e.to_string())?;
    let mut cmd = Command::new(bun);
    cmd.args(args).current_dir(dir).stdin(Stdio::null()).stdout(out).stderr(err);
    for (k, v) in env {
        cmd.env(k, v);
    }
    crate::platform::hide_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("bun could not run: {e}"))?;
    let start = util::monotonic();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) if util::monotonic() - start > timeout_s => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            Ok(None) => util::sleep_ms(200),
            Err(e) => return Err(e.to_string()),
        }
    };
    let stderr = fs::read_to_string(&err_file).unwrap_or_default();
    let _ = fs::remove_file(&err_file);
    if let Ok(mut f) = fs::OpenOptions::new().append(true).open(&log_file) {
        use std::io::Write;
        let _ = f.write_all(stderr.as_bytes());
    }
    let tail = stderr.lines().rev().take(20).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
    match status {
        None => Err(format!("{} timed out after {} minutes:\n{tail}", args.join(" "), (timeout_s / 60.0) as i64)),
        Some(s) if !s.success() => Err(format!("{} failed ({}):\n{tail}", args.join(" "), s.code().map(|c| format!("exit {c}")).unwrap_or("signal".into()))),
        Some(_) => Ok(()),
    }
}

/// Installs the checkout's packages when they're owed, then runs prepare-install.mjs once for this HEAD.
pub fn prepare_checkout(ctx: &mut Ctx, dir: &Path, bun: &Path) -> Result<(), String> {
    let Some(lock_hash) = util::sha256_file(&dir.join("bun.lock")) else {
        return Err(format!("{} has no bun.lock", dir.display()));
    };
    let debt = read_debt(ctx, dir);
    let wanted = state_get("bunLockHash").as_deref() != Some(lock_hash.as_str()) || debt.owed;
    let mut head = None;
    if debt.owed {
        log!("prepare: packages are owed ({}); installing them before Stella starts", debt.why);
        head = git(ctx, dir, &["rev-parse", "HEAD"]);
    }
    let base: Vec<(String, String)> = vec![
        ("STELLA_SKIP_BROWSER_HYDRATE".into(), "1".into()),
        ("STELLA_SKIP_OFFICE_HYDRATE".into(), "1".into()),
        ("STELLA_LAUNCHER_ENGINE".into(), "rune".into()),
        ("STELLA_LAUNCHER".into(), "1".into()),
    ];
    if wanted {
        let install_deps = dir.join("packages/desktop/scripts/install-deps.mjs");
        let seeded = install_deps.is_file();
        let script = install_deps.display().to_string();
        let args: Vec<&str> = if seeded { vec![script.as_str()] } else { vec!["install", "--frozen-lockfile"] };
        let mut env = base.clone();
        if !dir.join(".git").exists() {
            if let Some(parent) = dir.parent() {
                env.push(("GIT_CEILING_DIRECTORIES".into(), parent.display().to_string()));
            }
        }
        ctx.ui.progress("Setting things up…", 0.40, 0.82);
        log!("prepare: {} (lock {})", if seeded { "install-deps.mjs" } else { "bun install --frozen-lockfile" }, short(&lock_hash));
        forget_deps();
        let started = util::monotonic();
        run_logged(ctx, bun, dir, &args, &env, 30.0 * 60.0).map_err(|e| format!("bun install: {e}"))?;
        log!("prepare: bun install finished in {}s", (util::monotonic() - started) as i64);
        state_set("bunLockHash", Some(&lock_hash));
        if discharge(ctx, dir, &debt, head.as_deref()).is_err() {
            forget_deps();
            return Err("Stella's files changed while it was setting up. Start it again to finish.".into());
        }
    }
    let script = dir.join("packages/desktop/scripts/prepare-install.mjs");
    if let Some(head) = git(ctx, dir, &["rev-parse", "HEAD"]) {
        if state_get("preparedHead").as_deref() != Some(head.as_str()) && script.is_file() {
            ctx.ui.progress("Finishing up…", 0.82, 0.94);
            log!("prepare: prepare-install.mjs for {}", short(&head));
            let timeout = util::env_seconds(&["STELLA_LAUNCHER_PREPARE_TIMEOUT_SECONDS"], 10.0 * 60.0);
            let s = script.display().to_string();
            match run_logged(ctx, bun, dir, &[s.as_str()], &base, timeout) {
                Ok(()) => state_set("preparedHead", Some(&head)),
                Err(e) => log!("prepare: prepare-install.mjs incomplete ({e})"),
            }
        }
    }
    Ok(())
}