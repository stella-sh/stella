//! Stella's launcher and supervisor, one program for Linux, Windows and macOS.
#![cfg_attr(windows, windows_subsystem = "windows")]

mod cli;
mod config;
mod cpu;
mod ffi;
mod install;
mod log;
mod git_runtime;
mod packages;
mod quiet;
mod reopen;
mod setup;
mod paths;
mod platform;
mod recovery;
mod server;
mod signing;
mod slots;
mod storage_restore;
mod supervise;
mod trial;
mod ui;
mod updater;
mod util;

use paths::Paths;
use slots::Slots;
use std::path::PathBuf;
use supervise::{Kind, Launch, Outcome};
use util::short;

pub struct Ctx {
    pub paths: Paths,
    pub opts: cli::Options,
    pub instance: String,
    pub gen: u64,
    pub git: Option<PathBuf>,
    pub keeper: Option<signing::Keeper>,
    pub tree_key: Option<String>,
    pub links: Vec<String>,
    pub trial: Option<platform::TrialHandle>,
    /// On trial, the ladder already left a version that was never seen working (next_rung).
    pub trial_stepped: bool,
    pub hold_pid: Option<u32>,
    pub adopt_from: Option<u32>,
    /// Failed starts in a row without a ready in this run (MAX_FAILED_STARTS).
    pub failed_starts: u32,
    /// Try agains in a row after a start that ran out of time, without a ready since.
    pub timeout_retries: u32,
    /// The version the recovery ladder chose in this run: slots.json isn't moved off it to follow the checkout.
    pub ladder_pick: Option<String>,
    /// The server.json the person chose Stella's cloud over in this run (server.rs), by when it was written.
    pub cloud_chosen: Option<i64>,
    pub ui: ui::Ui,
    pub _lock: Option<platform::InstanceLock>,
}

impl Ctx {
    pub fn backend_url(&self) -> String {
        self.opts.backend.clone().unwrap_or_else(|| config::get().backend_url.clone())
    }
    pub fn ui_running(&mut self, ready: bool) {
        if ready {
            self.ui.running();
        }
    }
    pub fn ui_take_shutdown(&mut self) -> bool {
        self.ui.take_shutdown()
    }
}

fn is_stella_address(url: &str) -> bool {
    let rest = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://"));
    let Some(rest) = rest else { return false };
    if url.len() > 2048 || url.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return false;
    }
    let host_port = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host_port.contains('@') {
        return false;
    }
    let host = host_port.split(':').next().unwrap_or("").to_ascii_lowercase();
    host == "stella.sh" || (host.len() > 10 && host.ends_with(".stella.sh"))
}

/// The stella.sh address the launcher was downloaded from, handed to the app's install-source.ts.
fn hand_over_download_source(paths: &Paths) {
    let urls: Vec<String> = platform::download_source_urls().into_iter().filter(|u| is_stella_address(u)).collect();
    if urls.is_empty() {
        return;
    }
    let text = urls.iter().map(|u| format!("{u}\n")).collect::<String>();
    if util::read_string(&paths.download_source()).as_deref() != Some(text.as_str()) && platform::write_private(&paths.download_source(), text.as_bytes()).is_ok() {
        log!("install: noted the stella.sh address this launcher was downloaded from");
    }
}

fn write_slots_fresh(paths: &Paths, commit: &str, rel: &str) -> Result<Slots, String> {
    slots::update(paths, |cur| {
        let mut s = cur.unwrap_or(Slots { format: 1, mode: "slot".into(), active: commit.into(), active_path: rel.into(), known_good: None, known_good_path: None, base_release: None, base_release_path: None, custom_fallback_from: None, live: None, updated_at: 0, pending_host: None, extra: Default::default() });
        s.mode = "slot".into();
        s.active = commit.into();
        s.active_path = rel.into();
        s.custom_fallback_from = None;
        Ok(Some(s))
    })?
    .ok_or_else(|| "slots.json".into())
}

/// No Stella to start here yet: neither slots.json nor a checkout, so current_slots would install one.
fn nothing_installed(paths: &Paths) -> bool {
    let app = paths.app();
    matches!(slots::read(paths), slots::Read::Absent)
        && !app.join(".git").exists()
        && !app.join("packages/desktop-rune/host/main.tsx").is_file()
}
/// What this install starts: slots.json, made from the checkout a pre-#105 install already has, or by a
/// fresh install (the signed finished bundle, or --source).
fn current_slots(ctx: &mut Ctx) -> Result<Slots, String> {
    // An uninstall takes the releases, notes that, and leaves slots.json and the person's app: installed again, Stella
    // starts their own version, or the published release with what slots.json says of their own kept. A release that is
    // missing without that note is the recovery ladder's.
    let note = ctx.paths.uninstalled_file();
    if note.exists() && std::fs::read_dir(ctx.paths.releases()).is_ok_and(|d| d.flatten().any(|e| slots::slot_ok(&e.path()))) {
        let _ = std::fs::remove_file(&note);
    }
    let mut gone = false;
    match slots::read(&ctx.paths) {
        slots::Read::Ok(s) if s.active_path != "app" && note.exists() => gone = true,
        slots::Read::Ok(s) => return Ok(s),
        slots::Read::Broken(why) => {
            let aside = ctx.paths.root.join(format!("slots.json.broken-{}", util::wall_ms()));
            log!("slots: slots.json is unreadable ({why}); moved aside to {}", aside.display());
            let _ = std::fs::rename(ctx.paths.slots_file(), aside);
        }
        slots::Read::Absent => {}
    }
    let app = ctx.paths.app();
    if !gone && (app.join(".git").exists() || app.join("packages/desktop-rune/host/main.tsx").is_file()) {
        return slots::migrate_existing(&ctx.paths, ctx.git.as_deref());
    }
    ctx.ui.progress("Getting things ready…", 0.0, 0.2);
    setup::begin(setup::Stage::Install, "bootstrap");
    if let Some(src) = ctx.opts.source.clone() {
        setup::step("git");
        let git = ctx.git.clone().ok_or("--source needs git")?;
        setup::step("source");
        let head = install::install_from_source(ctx, &src, &git)?;
        return write_slots_fresh(&ctx.paths, &head, "app");
    }
    setup::step("bundle");
    let p = install::published(&ctx.paths, &ctx.backend_url())?;
    if gone {
        util::remove_tree(&ctx.paths.releases().join(&p.commit)); // what may be left of it
    }
    let ui = &ctx.ui;
    install::stage_release_watched(ctx, &p, &mut |got, retrying| {
        let part = if p.archive_bytes > 0 { (got as f64 / p.archive_bytes as f64).min(1.0) } else { 0.0 };
        let at = 0.02 + 0.36 * part;
        ui.progress(if retrying { ui::RETRYING } else { "Downloading Stella…" }, at, at);
    })?;
    let rel = format!("releases/{}", p.commit);
    let s = if gone {
        log!("install: Stella was uninstalled here; starting the published release {}", short(&p.commit));
        slots::update(&ctx.paths, |cur| Ok(cur.map(|x| Slots { active: p.commit.clone(), active_path: rel.clone(), ..x })))?.ok_or("slots.json")?
    } else {
        write_slots_fresh(&ctx.paths, &p.commit, &rel)?
    };
    let _ = std::fs::remove_file(&note);
    record_floor(ctx, &p);
    Ok(s)
}

/// After slots.json adopts a published bundle: its generation goes into app-release-state, so the app (and the
/// launcher's next start) know the install's release namespace before the first spawn. A record that can't be written
/// now is written by the app once it runs.
fn record_floor(ctx: &Ctx, p: &install::Published) {
    if let Err(e) = install::commit_floor(&ctx.paths, p) {
        log!("install: app-release-state not recorded for {}: {e}", short(&p.commit));
    }
}

/// A version that runs the checkout (activePath "app") may have moved it itself since slots.json was written: an app
/// from before #105 updates by moving app's HEAD (it doesn't know slots.json), and a launcher that handed over to this
/// one recorded the HEAD of that moment. What starts is the checkout's HEAD, so slots.json names that commit: otherwise
/// known-good (and refs/stella/known-good) would be stamped with the version before the update, and the recovery
/// ladder would go "back" to the very version that failed.
/// Lock files a killed git left in the checkout's .git (a 0-byte packed-refs.lock after a crash or power loss): git
/// refuses every ref update while one is there, and code from before #105 never clears them, so such an install
/// would never take another update by git. At a launcher start nothing of this install is running yet, so an empty
/// lock older than a minute (git writes into a lock it holds at once) or any lock older than half an hour is dead.
fn clear_dead_git_locks(app: &std::path::Path) {
    let git = app.join(".git");
    if !git.is_dir() {
        return;
    }
    for name in ["packed-refs.lock", "HEAD.lock", "index.lock", "config.lock", "shallow.lock"] {
        let lock = git.join(name);
        let Ok(meta) = std::fs::symlink_metadata(&lock) else { continue };
        if !meta.is_file() {
            continue;
        }
        let age = meta.modified().ok().and_then(|m| m.elapsed().ok()).map(|d| d.as_secs()).unwrap_or(0);
        if (meta.len() == 0 && age >= 60) || age >= 30 * 60 {
            match std::fs::remove_file(&lock) {
                Ok(()) => log!("git: removed .git/{name} ({} bytes, {age}s old) that a git which is gone left behind", meta.len()),
                Err(e) => log!("git: .git/{name} is left from a git that is gone, but couldn't be removed: {e}"),
            }
        }
    }
}

fn follow_checkout_head(ctx: &Ctx, s: Slots) -> Slots {
    if s.active_path != "app" {
        return s;
    }
    let app = ctx.paths.app();
    let Some(head) = ctx.git.as_deref().and_then(|g| slots::git_head(g, &app)).or_else(|| slots::read_head_plain(&app)) else { return s };
    if head == s.active {
        return s;
    }
    if ctx.ladder_pick.as_deref() == Some(s.active.as_str()) {
        log!("slots: the checkout is at {}, but the recovery ladder chose {}; slots.json stays", short(&head), short(&s.active));
        return s;
    }
    let from = s.active.clone();
    match slots::update(&ctx.paths, |cur| {
        let Some(mut x) = cur else { return Ok(None) };
        if x.active_path != "app" || x.active != from {
            return Ok(Some(x));
        }
        x.active = head.clone();
        Ok(Some(x))
    }) {
        Ok(Some(next)) => {
            log!("slots: the checkout moved from {} to {} since slots.json was written; slots.json follows it", short(&from), short(&head));
            next
        }
        Ok(None) => s,
        Err(e) => {
            log!("slots: the checkout is at {} but slots.json couldn't follow it: {e}", short(&head));
            Slots { active: head, ..s }
        }
    }
}

fn prepare_launch(ctx: &mut Ctx, s: &Slots) -> Result<Launch, String> {
    let dir = ctx.paths.at(&s.active_path);
    if !slots::slot_ok(&dir) {
        return Err(format!("{} holds no startable Stella", s.active_path));
    }
    // A release slot's workspace links (Windows junctions) are mended before it starts: a slot staged by an
    // earlier build could hold links into its staging folder.
    if s.active_path != "app" {
        install::link_release(&dir)?;
    }
    setup::step("bun");
    let bun = if setup::active(setup::Stage::Install) {
        install::ensure_bun(ctx, &dir, &mut ctx.ui.downloading("Downloading Stella…", 0.38, 0.60))?
    } else {
        install::ensure_bun(ctx, &dir, &mut |_, _| {})?
    };
    // The checkout slot changes under Stella's own updates; published release slots arrive installed.
    if s.active_path == "app" {
        setup::step("packages");
        packages::prepare_checkout(ctx, &dir, &bun)?;
    }
    setup::step("engine");
    let (engine, engine_version) = if setup::active(setup::Stage::Install) {
        install::ensure_engine(ctx, &dir, &mut ctx.ui.downloading("Downloading Stella…", 0.60, 0.80))?
    } else {
        install::ensure_engine(ctx, &dir, &mut |_, _| {})?
    };
    Ok(Launch { dir, rel: s.active_path.clone(), commit: s.active.clone(), engine, engine_version, bun })
}

/// <git dir>/stella-returned-from.json: how the version the ladder left behind last started (Stella's
/// update-outcomes.ts reads it after the return).
fn note_returned_from(ctx: &Ctx, commit: &str) {
    let Some(git) = &ctx.git else { return };
    // A fresh slot install has no checkout until the source syncer makes one: nothing to note the return in.
    if !ctx.paths.app().join(".git").exists() {
        return;
    }
    let dir = util::quiet(git).args(["rev-parse", "--absolute-git-dir"]).current_dir(ctx.paths.app()).output().ok().filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
    let Some(dir) = dir.filter(|d| std::path::Path::new(d).is_absolute()) else {
        log!("recovery: could not find the git dir for {}", setup::RETURNED_FROM_NOTE);
        return;
    };
    let path = std::path::Path::new(&dir).join(setup::RETURNED_FROM_NOTE);
    if util::durable_write(&path, setup::returned_from_note(commit).as_bytes()).is_err() {
        log!("recovery: could not write {}", path.display());
    }
}

fn git_in_app(ctx: &Ctx, args: &[&str]) -> bool {
    let Some(git) = &ctx.git else { return false };
    util::quiet(git).args(args).current_dir(ctx.paths.app()).output().map(|o| o.status.success()).unwrap_or(false)
}

/// Failed starts in a row without a ready, in one run of this launcher, after which the ladder stops and the
/// recovery window says so (whatever the rungs would still try).
const MAX_FAILED_STARTS: u32 = 6;

const DISK_FULL: &str = "The disk is full, so Stella can't start or go back to an earlier version. Free up some space, then choose Start.";

/// The checkout's HEAD (git when there is one, else read from .git directly).
fn app_head(ctx: &Ctx) -> Option<String> {
    let app = ctx.paths.app();
    ctx.git.as_deref().and_then(|g| slots::git_head(g, &app)).or_else(|| slots::read_head_plain(&app))
}

fn git_out(ctx: &Ctx, args: &[&str]) -> Option<Vec<u8>> {
    let git = ctx.git.as_ref()?;
    let o = util::quiet(git).args(args).current_dir(ctx.paths.app()).stdin(std::process::Stdio::null()).output().ok()?;
    o.status.success().then_some(o.stdout)
}

/// The files storage_restore::reader_of reads, taken from `commit` in the checkout's git into a scratch folder, so
/// what a version of the checkout reads is known before the checkout is moved to it.
fn reader_tree_from_git(ctx: &Ctx, commit: &str) -> Option<std::path::PathBuf> {
    ctx.git.as_ref()?;
    let dir = ctx.paths.run_dir().join(format!("rung4-reader-{}-{}", std::process::id(), util::wall_ms()));
    let mut any = false;
    for file in ["packages/node-shared/storage-formats/manifest.json", "packages/agent/package.json", "packages/agent/src/storage/pi-way-back.ts"] {
        if let Some(bytes) = git_out(ctx, &["show", &format!("{commit}:{file}")]) {
            let dest = dir.join(file);
            if dest.parent().map(|p| std::fs::create_dir_all(p).is_ok()).unwrap_or(false) && std::fs::write(&dest, bytes).is_ok() {
                any = true;
            }
        }
    }
    if any {
        Some(dir)
    } else {
        util::remove_tree(&dir);
        None
    }
}

fn nul_list(bytes: &[u8]) -> Vec<String> {
    bytes.split(|b| *b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).to_string()).collect()
}

/// Rung 4 into the checkout: brings app to `k` and says whether HEAD is k now. Dead lock files go first; then
/// `git reset --keep`; when edits or files in the way stop it, those are moved to
/// <git dir>/stella-set-aside/rung4-<ms>/ (kept, as the source syncer keeps them) and `git reset --hard` runs.
fn checkout_at(ctx: &Ctx, k: &str) -> bool {
    if app_head(ctx).as_deref() == Some(k) {
        return true;
    }
    if ctx.git.is_none() {
        log!("recovery: rung 4: no git here to move the checkout with");
        return false;
    }
    let app = ctx.paths.app();
    clear_dead_git_locks(&app);
    if git_in_app(ctx, &["reset", "-q", "--keep", k]) && app_head(ctx).as_deref() == Some(k) {
        log!("recovery: rung 4: the checkout is back at {}", short(k));
        return true;
    }
    let Some(gitdir) = git_out(ctx, &["rev-parse", "--absolute-git-dir"]).map(|o| String::from_utf8_lossy(&o).trim().to_string()).filter(|d| std::path::Path::new(d).is_absolute()) else {
        log!("recovery: rung 4: the checkout's git dir can't be read");
        return false;
    };
    // Tracked files with changes of their own (reset --hard would overwrite them) and files git doesn't track where k
    // has one (it would overwrite those too).
    let mut clashing: Vec<String> = git_out(ctx, &["status", "--porcelain=v1", "-z", "--untracked-files=no", "--no-renames"])
        .map(|o| nul_list(&o).into_iter().filter_map(|e| e.get(3..).map(str::to_string)).collect())
        .unwrap_or_default();
    clashing.extend(git_out(ctx, &["diff", "--name-only", "-z", "--no-renames", "--diff-filter=A", "HEAD", k]).map(|o| nul_list(&o)).unwrap_or_default());
    clashing.sort();
    clashing.dedup();
    let aside = std::path::Path::new(&gitdir).join("stella-set-aside").join(format!("rung4-{}", util::wall_ms()));
    let mut moved: Vec<(std::path::PathBuf, std::path::PathBuf)> = vec![];
    for rel in &clashing {
        let from = app.join(rel);
        if std::fs::symlink_metadata(&from).is_err() {
            continue;
        }
        let to = aside.join(rel);
        let placed = to.parent().map(|p| std::fs::create_dir_all(p).is_ok()).unwrap_or(false) && std::fs::rename(&from, &to).is_ok();
        if placed {
            moved.push((to, from));
        } else {
            log!("recovery: rung 4: could not set {rel} aside");
        }
    }
    if !moved.is_empty() {
        log!("recovery: rung 4: set {} file(s) that stood in the way aside in {}", moved.len(), aside.display());
    }
    if !git_in_app(ctx, &["reset", "-q", "--hard", k]) {
        log!("recovery: rung 4: git reset --hard {} failed", short(k));
    }
    let ok = app_head(ctx).as_deref() == Some(k);
    if ok {
        log!("recovery: rung 4: the checkout is back at {}", short(k));
    } else if !moved.is_empty() {
        // The checkout didn't move: what was set aside goes back where it was.
        let back = moved.iter().rev().filter(|(aside, place)| std::fs::symlink_metadata(place).is_err() && std::fs::rename(aside, place).is_ok()).count();
        log!("recovery: rung 4: put {back} of {} set-aside file(s) back", moved.len());
    }
    ok
}
/// Whether `newer` holds everything of `older` in the checkout's git.
fn holds(ctx: &Ctx, newer: &str, older: &str) -> bool {
    git_in_app(ctx, &["merge-base", "--is-ancestor", older, newer])
}

/// The newest release `commit` holds: its closest merge base with the releases the checkout follows
/// (refs/remotes/stella-upstream/*, any of which may lag). None when git can't tell.
fn release_under(ctx: &Ctx, commit: &str) -> Option<String> {
    let text = |o: Vec<u8>| String::from_utf8_lossy(&o).trim().to_string();
    let mut tips: Vec<String> = text(git_out(ctx, &["for-each-ref", "--format=%(objectname)", "refs/remotes/stella-upstream/"])?).lines().map(str::to_string).collect();
    tips.sort();
    tips.dedup();
    let mut best: Option<String> = None;
    for tip in tips {
        let Some(base) = git_out(ctx, &["merge-base", commit, &tip]).map(text).filter(|b| !b.is_empty()) else { continue };
        if best.as_deref().map(|b| b != base && holds(ctx, &base, b)).unwrap_or(true) {
            best = Some(base);
        }
    }
    best
}

/// Whether every conversation store reads under the version in `tree` as it is now, with nothing put back or set aside.
fn reads_data(ctx: &Ctx, tree: &std::path::Path) -> bool {
    match storage_restore::plan(&ctx.paths.data_dir(), &storage_restore::reader_of(tree)) {
        storage_restore::Plan::Readable => true,
        storage_restore::Plan::Restore(list) => {
            log!("recovery: {} can't read {} store(s) as they are now", tree.display(), list.len());
            false
        }
        storage_restore::Plan::Refused(why) => {
            log!("recovery: {why}");
            false
        }
    }
}

fn note_left(ctx: &Ctx, left: &str) {
    if git_in_app(ctx, &["update-ref", "refs/stella/returned-from", left]) {
        log!("recovery: refs/stella/returned-from = {}", short(left));
    }
}

/// The last version seen working with this install's own changes, other than `left`, which didn't start. slots.json
/// names it while it is what ran last; once a clean release has stood in for it, only refs/stella/known-good does.
fn own_version(ctx: &Ctx, s: &Slots, left: &str, rec: &recovery::Recovery) -> Option<String> {
    let named = s.known_good.clone().filter(|_| s.known_good_path.as_deref() == Some("app"));
    let k = named.or_else(|| {
        let k = ctx.git.as_deref().and_then(|g| slots::git_ref(g, &ctx.paths.app(), "refs/stella/known-good"))?;
        // Only one with changes in it, that the version left behind was made from.
        (holds(ctx, left, &k) && release_under(ctx, &k).is_some_and(|r| r != k)).then_some(k)
    })?;
    (k != left && !rec.fled(&k)).then_some(k)
}

/// Starts the checkout at `k`, the last version of this install seen working, the person's own changes in it. `left`
/// (what didn't start) stays in refs/stella/returned-from. False when `k` can't be brought back, or can't read
/// everything the data holds now.
fn back_to_own_version(ctx: &mut Ctx, k: &str, left: &str) -> Result<bool, String> {
    let Some(tree) = reader_tree_from_git(ctx, k) else { return Ok(false) };
    let readable = reads_data(ctx, &tree);
    util::remove_tree(&tree);
    if !readable {
        return Ok(false);
    }
    // Named before the checkout moves: `left` holds changes nothing else may point at.
    note_left(ctx, left);
    if !checkout_at(ctx, k) {
        return Ok(false);
    }
    let base = release_under(ctx, k);
    let base_path = base.as_ref().map(|b| format!("releases/{b}")).filter(|p| slots::slot_ok(&ctx.paths.at(p)));
    slots::update(&ctx.paths, |cur| {
        let mut x = cur.ok_or("slots.json")?;
        x.mode = if base.as_deref() == Some(k) { "slot".into() } else { "custom".into() };
        x.active = k.into();
        x.active_path = "app".into();
        x.known_good = Some(k.into());
        x.known_good_path = Some("app".into());
        x.base_release = if x.mode == "custom" { base.clone() } else { None };
        x.base_release_path = if x.mode == "custom" { base_path.clone() } else { None };
        x.custom_fallback_from = None;
        Ok(Some(x))
    })?;
    ctx.ladder_pick = Some(k.into());
    Ok(true)
}

/// Starts the clean release at `rel` instead of the person's own version `left`, which stays in app.
fn start_clean(ctx: &mut Ctx, release: &str, rel: &str, left: &str) -> Result<(), String> {
    slots::update(&ctx.paths, |cur| {
        let mut x = cur.ok_or("slots.json")?;
        x.mode = "slot".into();
        x.active = release.into();
        x.active_path = rel.into();
        x.custom_fallback_from = Some(left.into());
        Ok(Some(x))
    })?;
    note_left(ctx, left);
    ctx.ladder_pick = Some(release.into());
    Ok(())
}

/// Launchers up to 352 started a clean release while the person's last working version was still there: the release
/// their changes were FIRST made on, however many updates ago that was, or the published one, without naming what it
/// stood in for. At a start and by itself such an install goes to its last version seen working; without one that
/// starts and reads the data, it at least leaves a release older than its own version holds, for the clean release its
/// changes sit on, else for the published one. Anything this can't tell for sure leaves it where it is.
fn leave_old_fallback(ctx: &mut Ctx, s: Slots) -> Slots {
    if s.mode != "slot" || s.active_path == "app" || ctx.trial.is_some() || ctx.ladder_pick.is_some() || s.pending_host.is_some() {
        return s;
    }
    let rec = recovery::Recovery::load(&ctx.paths);
    if s.custom_fallback_from.is_none() && rec.fled.is_empty() {
        return s;
    }
    let head = app_head(ctx);
    let Some(left) = s.custom_fallback_from.clone().or_else(|| head.clone().filter(|h| *h != s.active && rec.fled(h))) else { return s };
    let own = own_version(ctx, &s, &left, &rec).filter(|_| head.as_deref() == Some(left.as_str()));
    let under = release_under(ctx, &left).filter(|u| *u != s.active && holds(ctx, u, &s.active));
    if own.is_none() && (under.is_none() || s.custom_fallback_from.is_none()) {
        return s;
    }
    log!("recovery: {} runs instead of {}, this install's own version, which didn't start; looking for a better one", short(&s.active), short(&left));
    let done = (|| -> Result<bool, String> {
        if let Some(k) = own {
            if back_to_own_version(ctx, &k, &left)? {
                log!("recovery: starting {}, this install's last version seen working with its own changes", short(&k));
                return Ok(true);
            }
        }
        let Some(under) = under.filter(|_| s.custom_fallback_from.is_some()) else { return Ok(false) };
        let rel = format!("releases/{under}");
        if !rec.fled(&under) && slots::slot_ok(&ctx.paths.at(&rel)) && reads_data(ctx, &ctx.paths.at(&rel)) {
            start_clean(ctx, &under, &rel, &left)?;
            log!("recovery: starting the clean release {} its own changes sit on", short(&under));
            return Ok(true);
        }
        let p = install::published(&ctx.paths, &ctx.backend_url())?;
        if p.commit == s.active || rec.fled(&p.commit) {
            return Ok(false);
        }
        install::stage_release(ctx, &p)?;
        let rel = format!("releases/{}", p.commit);
        if !reads_data(ctx, &ctx.paths.at(&rel)) {
            return Ok(false);
        }
        start_clean(ctx, &p.commit, &rel, &left)?;
        record_floor(ctx, &p);
        log!("recovery: starting the published release {}", short(&p.commit));
        Ok(true)
    })();
    match done {
        Ok(true) => match slots::read(&ctx.paths) {
            slots::Read::Ok(x) => x,
            _ => s,
        },
        Ok(false) => s,
        Err(e) => {
            log!("recovery: could not go forward from {}: {e}", short(&s.active));
            s
        }
    }
}
/// After a pre-stable failure of the active version: the ladder's next rung. Ok = start again (the slot may
/// have moved), Err = every viable version failed (recovery window).
fn step_down(ctx: &mut Ctx, s: &Slots, out: &Outcome) -> Result<(), String> {
    let current = slots::update(&ctx.paths, |_| Ok(None))?.ok_or("slots.json")?;
    if current.active != s.active || current.active_path != s.active_path {
        log!("recovery: the active slot changed during shutdown; starting {} before judging it", short(&current.active));
        return Ok(());
    }
    let s = &current;
    let mut rec = recovery::Recovery::load(&ctx.paths);
    let c = s.active.clone();
    rec.last_failure = Some(recovery::FailureNote { commit: c.clone(), termination: out.termination.clone(), phase: out.phase.clone(), at: util::iso_now() });
    let n = {
        let e = rec.tried.entry(c.clone()).or_insert(0);
        *e += 1;
        *e
    };
    if n >= 2 {
        rec.flee(&c);
    }
    // The count lives in memory (recovery.rs), so a lost save never restarts the ladder; but a full disk also keeps
    // Stella from starting and every rung below from writing, so it is said as it is instead of trying on.
    if let Err(e) = rec.save(&ctx.paths) {
        if util::is_disk_full(&e) {
            log!("recovery: the disk is full; not trying on");
            return Err(DISK_FULL.into());
        }
    }
    ctx.failed_starts += 1;
    if ctx.failed_starts > MAX_FAILED_STARTS {
        log!("recovery: {} starts in a row failed before ready; not trying on", ctx.failed_starts);
        return Err(format!("{} (Stella failed to start {} times in a row)", out.reason, ctx.failed_starts));
    }
    if n == 1 {
        log!("recovery: rung 1: starting {} once more before going back ({})", short(&c), out.reason);
        return Ok(());
    }
    // Rung 2: an install with changes of its own goes back to its last version seen working, those changes in it. Only
    // without one does it start a clean release (the changes stay in app): the one they sit on, never an older one
    // while anything newer can still start, and never one that can't read what the data holds now.
    let mut old_base: Option<(String, String)> = None;
    if s.mode == "custom" {
        if let Some(k) = own_version(ctx, s, &c, &rec) {
            if back_to_own_version(ctx, &k, &c)? {
                note_returned_from(ctx, &c);
                log!("recovery: rung 2: {} doesn't start; going back to {}, the last version seen working with this install's own changes", short(&c), short(&k));
                return Ok(());
            }
        }
        let under = release_under(ctx, &c);
        let mut clean: Vec<(String, String)> = vec![];
        if let (Some(b), Some(bp)) = (&s.base_release, &s.base_release_path) {
            if under.as_ref().map(|u| u != b && holds(ctx, u, b)).unwrap_or(false) {
                log!("recovery: rung 2: {} is older than the release {} holds; it waits until nothing newer starts", short(b), short(&c));
                old_base = Some((b.clone(), bp.clone()));
            } else {
                clean.push((b.clone(), bp.clone()));
            }
        }
        if let Some(u) = under {
            clean.push((u.clone(), format!("releases/{u}")));
        }
        for (b, bp) in clean {
            let dir = ctx.paths.at(&bp);
            if !rec.fled(&b) && slots::slot_ok(&dir) && reads_data(ctx, &dir) {
                start_clean(ctx, &b, &bp, &c)?;
                note_returned_from(ctx, &c);
                log!("recovery: rung 2: this install's own version {} doesn't start; starting the clean release {} it sits on", short(&c), short(&b));
                return Ok(());
            }
        }
    }
    // Rung 3: a newer published version (a hotfix) not yet left here.
    let published = install::published(&ctx.paths, &ctx.backend_url());
    if let Ok(p) = &published {
        if p.commit != c && !rec.fled(&p.commit) && Some(&p.commit) != s.known_good.as_ref() && !ctx.paths.releases().join(&p.commit).exists() {
            match install::stage_release(ctx, p) {
                Ok(_) if s.mode == "custom" && !reads_data(ctx, &ctx.paths.releases().join(&p.commit)) => {
                    log!("recovery: rung 3: the published release {} can't read this install's data; not starting it", short(&p.commit));
                }
                Ok(_) => {
                    write_slots_fresh(&ctx.paths, &p.commit, &format!("releases/{}", p.commit))?;
                    record_floor(ctx, p);
                    if s.mode == "custom" {
                        start_clean(ctx, &p.commit, &format!("releases/{}", p.commit), &c)?;
                        note_returned_from(ctx, &c);
                    }
                    log!("recovery: rung 3: a newer release {} is published; starting it", short(&p.commit));
                    return Ok(());
                }
                Err(e) => log!("recovery: rung 3: the published release couldn't be staged: {e}"),
            }
        }
    } else if let Err(e) = &published {
        log!("recovery: rung 3: no published release to pull forward ({e})");
    }
    // Rung 4: back to the last version seen working, its data made readable for it first.
    if let (Some(k), Some(kp)) = (&s.known_good, &s.known_good_path) {
        let dir = ctx.paths.at(kp);
        if *k != c && !rec.fled(k) && slots::slot_ok(&dir) {
            let (k, kp) = (k.clone(), kp.clone());
            // What k reads, from k's own files: for the checkout (still at the version that failed) out of git.
            let from_git = if kp == "app" && app_head(ctx).as_deref() != Some(k.as_str()) { reader_tree_from_git(ctx, &k) } else { None };
            let reader = storage_restore::reader_of(from_git.as_deref().unwrap_or(&dir));
            if let Some(t) = &from_git {
                util::remove_tree(t);
            }
            let data = ctx.paths.data_dir();
            let plan = storage_restore::plan(&data, &reader);
            // The checkout is moved (and seen at k) before the data is touched or slots.json names k: a rung 4 that
            // can't move it is no rung 4, and the ladder goes on to a fresh copy of the release (rung 5) or the window.
            let mut readable = !matches!(plan, storage_restore::Plan::Refused(_));
            if let storage_restore::Plan::Refused(why) = &plan {
                log!("recovery: rung 4: not going back to {}: {why}", short(&k));
            }
            if readable && kp == "app" && !checkout_at(ctx, &k) {
                log!("recovery: rung 4: the checkout can't be brought back to {}; going back there isn't possible", short(&k));
                readable = false;
            }
            if let (true, storage_restore::Plan::Restore(list)) = (readable, &plan) {
                match storage_restore::restore(list, &reader, &k) {
                    Ok(n) => log!("recovery: rung 4: restored {n} store(s) to formats {} reads ({})", short(&k), reader.source),
                    Err(e) => {
                        log!("recovery: rung 4: could not restore the data {} reads: {e}", short(&k));
                        readable = false;
                        if kp == "app" && s.active_path == "app" && !git_in_app(ctx, &["reset", "-q", "--keep", &c]) {
                            log!("recovery: rung 4: the checkout stays at {}", short(&k));
                        }
                    }
                }
            }
            if readable {
                let custom = kp == "app" && s.mode == "custom";
                slots::update(&ctx.paths, |cur| {
                    let mut x = cur.ok_or("slots.json")?;
                    x.mode = if custom { "custom".into() } else { "slot".into() };
                    x.active = k.clone();
                    x.active_path = kp.clone();
                    Ok(Some(x))
                })?;
                if git_in_app(ctx, &["update-ref", "refs/stella/returned-from", &c]) {
                    log!("recovery: refs/stella/returned-from = {}", short(&c));
                }
                note_returned_from(ctx, &c);
                ctx.ladder_pick = Some(k.clone());
                log!("recovery: rung 4: going back to the last working version {} ({kp})", short(&k));
                return Ok(());
            }
        }
    }
    // Rung 5: a fresh copy of the published release.
    if let Ok(p) = &published {
        if !rec.fled(&p.commit) {
            let dest = ctx.paths.releases().join(&p.commit);
            if !slots::slot_ok(&dest) {
                util::remove_tree(&dest);
            }
            match install::stage_release(ctx, p) {
                Ok(_) if s.mode == "custom" && !reads_data(ctx, &dest) => {
                    log!("recovery: rung 5: the published release {} can't read this install's data; not starting it", short(&p.commit));
                }
                Ok(_) => {
                    write_slots_fresh(&ctx.paths, &p.commit, &format!("releases/{}", p.commit))?;
                    record_floor(ctx, p);
                    if s.mode == "custom" {
                        start_clean(ctx, &p.commit, &format!("releases/{}", p.commit), &c)?;
                        note_returned_from(ctx, &c);
                    }
                    log!("recovery: rung 5: starting a fresh copy of the published release {}", short(&p.commit));
                    return Ok(());
                }
                Err(e) => log!("recovery: rung 5: a fresh copy of {} couldn't be staged: {e}", short(&p.commit)),
            }
        }
    }
    // Nothing newer starts: a release from before the person's last updates, when it reads the data as it is.
    if let Some((b, bp)) = old_base {
        let dir = ctx.paths.at(&bp);
        if !rec.fled(&b) && slots::slot_ok(&dir) && reads_data(ctx, &dir) {
            start_clean(ctx, &b, &bp, &c)?;
            note_returned_from(ctx, &c);
            log!("recovery: nothing newer starts; starting the older clean release {}", short(&b));
            return Ok(());
        }
    }
    // One that only ran out of time may work the next time, and the window offers that.
    if out.termination == "timeout" {
        return Err(out.reason.clone());
    }
    Err(format!("{} (every version this install can start has failed)", out.reason))
}

/// After a pre-stable failure: the ladder's next rung. A launcher on trial gives up instead (it exits) when the version
/// was seen working before, or nothing here was. One never seen working may be broken by itself, like an update just
/// taken, and giving up over it would refuse this launcher for good: the ladder leaves that version once, and what it
/// goes back to decides.
fn next_rung(ctx: &mut Ctx, s: &Slots, out: &Outcome) -> Result<(), String> {
    if ctx.trial.is_none() {
        return step_down(ctx, s, out);
    }
    if ctx.trial_stepped || s.known_good.is_none() || s.seen_working() {
        trial::give_up(ctx, &out.reason);
    }
    log!("update: on trial, {} was never seen working here, so its failure doesn't count against this launcher yet", short(&s.active));
    if let Err(why) = step_down(ctx, s, out) {
        trial::give_up(ctx, &why);
        return Err(why);
    }
    ctx.trial_stepped = !matches!(slots::read(&ctx.paths), slots::Read::Ok(x) if x.active == s.active);
    Ok(())
}

/// The window has room for two lines; the error itself is under Details.
fn download_interrupted(ctx: &mut Ctx, e: String) -> ui::Answer {
    ctx.ui.install_failed("The download was interrupted", "Check your internet connection, then try again. The download will carry on.", &[install::connection_error(&e).to_string()])
}

fn launcher_run(ctx: &mut Ctx) -> i32 {
    hand_over_download_source(&ctx.paths);
    updater::start(ctx);
    if let Some(code) = server::stop(ctx) {
        return code;
    }
    let resume = slots::resume_pending(&ctx.paths);
    if resume.is_ok() {
        updater::before_start(ctx);
    }
    // Before anything is downloaded. An install that has a Stella is never held back here: it starts as ever, and
    // the recovery window explains the processor if no version of it can.
    if resume.is_ok() && nothing_installed(&ctx.paths) && cpu::unsupported() {
        log!("install: {}", cpu::UNSUPPORTED);
        setup::begin(setup::Stage::Install, "bootstrap");
        setup::end(setup::Stage::Install, Some("failed"), Some(cpu::UNSUPPORTED));
        trial::give_up(ctx, cpu::UNSUPPORTED);
        if ctx.opts.self_test || !ctx.ui.available {
            return 1;
        }
        return match ctx.ui.install_failed("Stella couldn't be installed", cpu::UNSUPPORTED, &[]) {
            ui::Answer::Quit => 1,
            _ => launcher_run(ctx),
        };
    }
    ctx.git = git_runtime::ensure(ctx);
    // The launcher's own git commands (clones, the source keeper's fetches) find the runtime's helpers too.
    if let Some(g) = &ctx.git {
        for (k, v) in git_runtime::runtime_env(g) {
            std::env::set_var(k, v);
        }
    }
    let mut s = match resume.and_then(|_| current_slots(ctx)) {
        Ok(s) => s,
        Err(e) => {
            log!("install: {e}");
            setup::end(setup::Stage::Install, Some("failed"), Some(&e));
            // On trial nothing is shown: the launcher that started this one carries on.
            trial::give_up(ctx, &e);
            if ctx.opts.self_test || !ctx.ui.available {
                return 1;
            }
            let answer = if install::connection_failed(&e) {
                download_interrupted(ctx, e)
            } else {
                ctx.ui.install_failed("Stella couldn't be installed", &e, &[])
            };
            return match answer {
                ui::Answer::Quit => 1,
                _ => launcher_run(ctx),
            };
        }
    };
    clear_dead_git_locks(&ctx.paths.app());
    // The keeper is there from the first start on, even before <root>/app has a checkout: on a fresh slot
    // install the source syncer makes app/.git behind the open window and then asks to sign (op sign /
    // sign-commit), and Stella's env carries the keys (STELLA_LAUNCHER_PUBKEY / _TREE_KEY) from spawn 1.
    if let Some(git) = ctx.git.clone() {
        match signing::load(&ctx.paths) {
            Ok(signer) => {
                let k = signing::Keeper::new(&ctx.paths.app(), &ctx.paths.root, &git, signer);
                if s.active_path == "app" && ctx.paths.app().join(".git").exists() {
                    k.settle_interrupted_move();
                }
                ctx.tree_key = k.tree_public_key();
                ctx.keeper = Some(k);
            }
            Err(e) => log!("signing: {e}"),
        }
    }
    #[cfg(unix)]
    if let Some(candidate) = ctx.adopt_from.take() {
        if adopt(ctx, candidate) {
            return 0;
        }
    }
    let mut final_ready = false;
    loop {
        // Connected to their own server since the last start.
        if let Some(code) = server::stop(ctx) {
            return code;
        }
        s = match slots::read(&ctx.paths) {
            slots::Read::Ok(x) => x,
            _ => s,
        };
        s = leave_old_fallback(ctx, s);
        s = follow_checkout_head(ctx, s);
        let launch = match prepare_launch(ctx, &s) {
            Ok(l) => l,
            Err(e) => {
                log!("supervisor: {} can't start: {e}", short(&s.active));
                // A first install whose connection failed on the way to bun or the engine: nothing is wrong with this
                // version and there is no other to go back to, so it isn't the ladder's.
                if install::connection_failed(&e) && s.known_good.is_none() && ctx.trial.is_none() && !ctx.opts.self_test && ctx.ui.available {
                    let installing = setup::active(setup::Stage::Install);
                    setup::end(setup::Stage::Install, Some("failed"), Some(&e));
                    if download_interrupted(ctx, e) == ui::Answer::Quit {
                        return 1;
                    }
                    if installing {
                        setup::begin(setup::Stage::Install, "bun");
                    }
                    continue;
                }
                let out = Outcome { kind: Kind::Failed, reason: e, detail: String::new(), termination: "not-startable".into(), phase: "none".into(), ready: false, stable: false, since_ready: 0.0, output: vec![], shutdown: false };
                if let Err(why) = next_rung(ctx, &s, &out) {
                    return recovery_window(ctx, &why, &out);
                }
                continue;
            }
        };
        let out = supervise::supervise(ctx, &launch, &mut s);
        if let Err(e) = slots::resume_pending(&ctx.paths) {
            trial::give_up(ctx, &e);
            return recovery_window(ctx, &e, &out);
        }
        final_ready = out.ready;
        if out.ready {
            ctx.failed_starts = 0;
            ctx.timeout_retries = 0;
            ctx.ladder_pick = None;
        }
        match out.kind {
            Kind::Quit => {
                log!("supervisor: Stella quit{}", if out.reason.is_empty() { String::new() } else { format!(" ({})", out.reason) });
                if setup::active(setup::Stage::Install) {
                    if out.reason.is_empty() {
                        setup::end(setup::Stage::Install, Some("abandoned"), None);
                    } else {
                        setup::end(setup::Stage::Install, Some("failed"), Some(&out.reason));
                    }
                }
                return if ctx.opts.self_test && !final_ready { 1 } else { 0 };
            }
            Kind::Relaunch => {
                let mut rec = recovery::Recovery::load(&ctx.paths);
                let storm = !out.stable && rec.note_exit75(&s.active);
                let _ = rec.save(&ctx.paths);
                if !storm {
                    log!("supervisor: Stella asked to be started again (exit 75)");
                    updater::before_restart(ctx);
                    // A launcher tried at this restart that stopped while its Stella works: that Stella is kept and
                    // watched (M9), never started a second time beside it.
                    #[cfg(unix)]
                    if let Some(candidate) = ctx.adopt_from.take() {
                        if adopt(ctx, candidate) {
                            return 0;
                        }
                    }
                    continue;
                }
                log!("supervisor: more than {} restarts (exit 75) of {} within 60s without becoming stable", recovery::EXIT75_STORM, short(&s.active));
                let out = Outcome { reason: "Stella kept restarting without becoming stable.".into(), termination: "exit-75-storm".into(), ..out };
                if let Err(why) = next_rung(ctx, &s, &out) {
                    return recovery_window(ctx, &why, &out);
                }
            }
            Kind::Crashed => {
                log!("supervisor: Stella stopped after it was stable ({}); starting it again", out.detail);
            }
            Kind::Failed => {
                log!("supervisor: {}", out.reason);
                if let Err(why) = next_rung(ctx, &s, &out) {
                    return recovery_window(ctx, &why, &out);
                }
            }
        }
    }
}

/// Rung 6: the recovery window (or, in a self-test or without a display, --recovery-choice / exit 1).
fn recovery_window(ctx: &mut Ctx, why: &str, out: &Outcome) -> i32 {
    log!("recovery: rung 6: {why}");
    // Every version failed on a processor none of them can run on: say that, not how the last one ended.
    let why = if cpu::unsupported() { cpu::UNSUPPORTED } else { why };
    if setup::active(setup::Stage::Install) {
        setup::end(setup::Stage::Install, Some("failed"), Some(if out.reason.is_empty() { why } else { &out.reason }));
    }
    let s = match slots::read(&ctx.paths) {
        slots::Read::Ok(s) => Some(s),
        _ => None,
    };
    let known = s.as_ref().and_then(|s| s.known_good.clone());
    // A start that ran out of time (and nothing worse on the way here, like a full disk) may work the next time.
    let timed_out = out.termination == "timeout" && why.starts_with(&out.reason);
    let offer = match (timed_out, ctx.timeout_retries) {
        (false, _) => ui::Offer::Undo,
        (true, 0 | 1) => ui::Offer::TryAgainFirst,
        (true, _) => ui::Offer::Either,
    };
    let answer = if ctx.opts.self_test || !ctx.ui.available {
        match ctx.opts.recovery_choice {
            cli::Choice::Retry => ui::Answer::Start,
            cli::Choice::Return => ui::Answer::Return,
            _ => ui::Answer::Quit,
        }
    } else {
        ctx.ui.fail("Stella can't start", why, &out.output, known.is_some(), offer)
    };
    log!("recovery: the window offered {offer:?}; the answer is {answer:?}");
    ctx.timeout_retries = if timed_out && answer == ui::Answer::Start { ctx.timeout_retries + 1 } else { 0 };
    match answer {
        ui::Answer::Quit => 1,
        ui::Answer::Start | ui::Answer::Accept | ui::Answer::Repair => {
            let mut rec = recovery::Recovery::load(&ctx.paths);
            rec.tried.clear();
            let _ = rec.save(&ctx.paths);
            ctx.failed_starts = 0;
            ctx.ladder_pick = None;
            ctx.opts.recovery_choice = cli::Choice::Quit;
            launcher_run(ctx)
        }
        ui::Answer::Return => {
            if let (Some(s), Some(k)) = (s, known) {
                let kp = s.known_good_path.clone().unwrap_or_default();
                let _ = slots::update(&ctx.paths, |cur| {
                    let mut x = cur.ok_or("slots.json")?;
                    x.active = k.clone();
                    x.active_path = kp.clone();
                    if kp != "app" {
                        x.mode = "slot".into();
                    }
                    Ok(Some(x))
                });
            }
            let mut rec = recovery::Recovery::load(&ctx.paths);
            rec.tried.clear();
            let _ = rec.save(&ctx.paths);
            ctx.failed_starts = 0;
            ctx.ladder_pick = None;
            ctx.opts.recovery_choice = cli::Choice::Quit;
            launcher_run(ctx)
        }
        ui::Answer::Reinstall => {
            ctx.failed_starts = 0;
            ctx.ladder_pick = None;
            if let Ok(p) = install::published(&ctx.paths, &ctx.backend_url()) {
                util::remove_tree(&ctx.paths.releases().join(&p.commit));
                if install::stage_release(ctx, &p).is_ok() {
                    if write_slots_fresh(&ctx.paths, &p.commit, &format!("releases/{}", p.commit)).is_ok() {
                        record_floor(ctx, &p);
                    }
                }
            }
            ctx.opts.recovery_choice = cli::Choice::Quit;
            launcher_run(ctx)
        }
    }
}

fn main() {
    let mut args: Vec<String> = std::env::args().collect();
    let dropped = cli::only_the_link(&mut args);
    if args.len() == 2 && args[1] == "--version" {
        println!("{}", config::get().version);
        return;
    }
    let paths = Paths::resolve();
    let _ = std::fs::create_dir_all(paths.logs());
    log::open(&paths.launcher_log());
    if dropped > 0 {
        log!("launcher: ignoring what came after a stella: link ({dropped} argument(s))");
    }
    #[cfg(windows)]
    if args.len() == 2 && args[1] == "--uninstall" {
        std::process::exit(platform::install::uninstall(&paths));
    }
    quiet::init_from_env();
    let opts = cli::parse(&args);
    server::init(&paths, opts.backend.is_some());
    if let Some(h) = &opts.hold_window {
        std::process::exit(platform::hold_window_main(h));
    }
    if opts.after > 0 {
        platform::wait_for_pid_exit(opts.after, 30.0);
    }
    let (trial, adopted_lock) = platform::trial_adopt(&paths, &opts);
    let mut lock = platform::InstanceLock::acquire(&paths.lock_file(), adopted_lock);
    if lock.is_none() {
        log!("launcher: another launcher owns {}; exiting", paths.root.display());
        if opts.self_test {
            std::process::exit(1);
        }
        lock = platform::ask_running_launcher(&paths, &opts.links);
        if lock.is_none() {
            return;
        }
        // It was removed while this launch waited.
        if paths.uninstalled_file().exists() {
            log!("launcher: Stella has been uninstalled; exiting");
            return;
        }
        log!("launcher: the other launcher has exited; starting Stella");
    }
    if trial.is_some() {
        log!("launcher: started on trial (version {}); holding the lock handed over", config::get().version);
    }
    platform::adopt_earlier();
    platform::become_subreaper();
    // This launcher holds the root's lock and isn't on trial: no other launcher of this root runs, so an engine still
    // running from it was left by one that was killed (kill -9), and keeps Stella's single-instance lock.
    if trial.is_none() {
        platform::end_orphaned_engines(&paths);
    }
    platform::listen_reopen(&paths);
    platform::install_signal_handlers();
    if opts.recovery && trial.is_none() {
        let mut t = trial::read(&paths);
        if t.refused != 0 {
            log!("update: --recovery: launcher {} may be tried again", t.refused);
            t.refused = 0;
            trial::write(&paths, t);
        }
    }
    log!("launcher: Stella launcher {} (rust supervisor) at {}", config::get().version, paths.root.display());
    let git = git_runtime::existing(&paths);
    let links = opts.links.clone();
    let instance = format!("{}-{}", std::process::id(), util::wall_ms());
    let worker = move || {
        setup::note_abandoned();
        // macOS: the stella:// links Stella was opened with arrive as Apple Events, not arguments.
        #[cfg(target_os = "macos")]
        let links = {
            let mut l = links;
            l.extend(platform::opened_links());
            l.truncate(16);
            l
        };
        let mut ctx = Ctx { paths, opts, instance, gen: 0, git, keeper: None, tree_key: None, links, trial, trial_stepped: false, hold_pid: None, adopt_from: None, failed_starts: 0, timeout_retries: 0, ladder_pick: None, cloud_chosen: None, ui: ui::Ui::new(), _lock: lock };
        if let Some(file) = ctx.opts.start_hold.clone() {
            // The hold the launcher before this one left up while it handed over (a Swift launcher's trial).
            match util::read_json(std::path::Path::new(&file)) {
                Some(_) if quiet::get().is_some() => log!("launcher: quiet relaunch; the handed-over hold isn't shown"),
                Some(msg) => ctx.hold_pid = platform::start_hold(&msg, &ctx.paths),
                None => log!("launcher: --hold-window {file}: nothing to show"),
            }
        }
        let code = loop {
            let code = launcher_run(&mut ctx);
            reopen::leaving();
            if setup::active(setup::Stage::Install) {
                setup::end(setup::Stage::Install, Some("abandoned"), None);
            }
            setup::flush();
            // Opened again while it quit. Not after a signal or the end of the session (ask refused it, and that launch starts
            // Stella itself) or for an uninstall.
            platform::poll_reopen();
            if ctx.opts.self_test || platform::quit_requested() {
                break code;
            }
            let Some((token, link)) = reopen::open_again() else { break code };
            log!("launcher: Stella was opened again while it was quitting; starting it");
            #[cfg(target_os = "linux")]
            if !token.is_empty() {
                std::env::set_var("XDG_ACTIVATION_TOKEN", token);
            }
            #[cfg(not(target_os = "linux"))]
            let _ = token;
            ctx.links = link.into_iter().collect();
        };
        log!("launcher: exit {code}");
        std::process::exit(code);
    };
    platform::window::run_with(worker);
}
/// M9: a launcher on trial stopped while the Stella it started was working. That Stella (re-parented to this
/// launcher, the subreaper) is left running and watched here until it quits, rather than ended or started a
/// second time. true = it ran and quit; false = nothing to adopt.
#[cfg(unix)]
fn adopt(ctx: &mut Ctx, candidate: u32) -> bool {
    let prefix = format!("start-{candidate}-");
    let Ok(dir) = std::fs::read_dir(ctx.paths.run_dir()) else { return false };
    let host = dir
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with(&prefix) && e.file_name().to_string_lossy().ends_with(".json"))
        .filter_map(|e| util::read_json(&e.path()).and_then(|v| v.get("pid").and_then(|p| p.as_u64())).map(|p| (p as u32, e.path())))
        .find(|(pid, _)| platform::pid_alive(*pid));
    let Some((host, status)) = host else { return false };
    log!("update: the launcher on trial stopped, but Stella (pid {host}) is working under it; this launcher keeps it running");
    ctx.ui.running();
    let mut asked = false;
    loop {
        // Its runtime is this launcher's child now: reap it when it ends.
        while unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) } > 0 {}
        if !platform::pid_alive(host) {
            break;
        }
        if !asked && (platform::quit_requested() || ctx.ui_take_shutdown()) {
            asked = true;
            log!("supervisor: a quit signal asks the adopted Stella to quit");
            unsafe { libc::kill(host as i32, libc::SIGTERM) };
        }
        util::sleep_ms(500);
    }
    let _ = std::fs::remove_file(status);
    platform::forget_active_engine(&ctx.paths);
    log!("supervisor: the adopted Stella quit");
    true
}