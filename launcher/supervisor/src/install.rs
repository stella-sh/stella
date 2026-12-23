//! Getting a version onto disk: the PQ-signed finished app bundle (releases/<commit>, no git, no bun install),
//! a --source checkout (tests and development), and the bun / stella-engine runtimes a slot pins.
use crate::ffi::{self, SarStatement};
use crate::paths::Paths;
use crate::setup::file_error;
use crate::util::{self, short};
use crate::{log, Ctx};
use serde_json::Value;
use std::ffi::CString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub fn is_url(s: &str) -> bool {
    s.starts_with("https://") || s.starts_with("http://") || s.starts_with("file://")
}

/// A try that got at least this much earns a full set of tries again: a line that keeps dropping still gets there.
const PROGRESS_BYTES: u64 = 1024 * 1024;
/// Tries in a row that get next to nothing before a download gives up.
const DRY_TRIES: u32 = 4;
/// Seconds without a byte before a try counts as dropped. There is no limit on the whole: a slow line only takes longer.
const STALL_SECONDS: &str = "20";
/// What a download that lost its connection says, for the window to tell it from other failures.
const CONNECTION_FAILED: &str = "the connection didn't hold: ";

/// Hears how a download goes: the bytes on disk so far, and whether it is about to try again.
pub type Watch<'a> = &'a mut dyn FnMut(u64, bool);

/// Whether an install failed because a download lost its connection, not for something on this computer.
pub fn connection_failed(e: &str) -> bool {
    e.contains(CONNECTION_FAILED)
}

/// What curl said, without the long address the log has.
pub fn connection_error(e: &str) -> &str {
    e.split(CONNECTION_FAILED).last().unwrap_or(e)
}

/// Set once the other address delivered where the first one couldn't: the next downloads of this run start there.
static OTHER_ADDRESS_WORKS: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Where a file of ours can be had, the best address first. A network can cut off dl.stella.sh (a name filter, a
/// blocked address, a certificate it won't check) while the rest of the internet works; the same bucket also answers
/// on a name, address and certificate of its own. What comes from there is checked just the same, against a pinned
/// hash or the release's signature.
pub fn addresses(url: &str) -> Vec<String> {
    let mut all = vec![url.to_string()];
    if let Some(path) = url.strip_prefix(crate::config::DEFAULT_RELEASES_URL).filter(|p| p.starts_with('/')) {
        all.push(format!("{}{path}", crate::config::OTHER_RELEASES_URL));
        if OTHER_ADDRESS_WORKS.load(std::sync::atomic::Ordering::Relaxed) {
            all.reverse();
        }
    }
    all
}

/// Remembers which of our addresses delivered a file.
pub fn delivered(from: &str) {
    let other = from.starts_with(crate::config::OTHER_RELEASES_URL);
    if other || from.starts_with(crate::config::DEFAULT_RELEASES_URL) {
        OTHER_ADDRESS_WORKS.store(other, std::sync::atomic::Ordering::Relaxed);
    }
}

fn size_of(path: &Path) -> u64 {
    fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

/// curl, present on every Linux desktop, macOS and Windows 10+. With `keep`, `dest` may hold the start of the file
/// from an earlier try, and what arrived stays there when the download fails: only for files checked against a
/// pinned hash.
fn fetch_to(url: &str, dest: &Path, keep: bool, watch: Watch) -> Result<(), String> {
    if let Some(local) = url.strip_prefix("file://") {
        return fs::copy(local, dest).map(|_| ()).map_err(|e| format!("{local}: {e}"));
    }
    if !is_url(url) {
        return fs::copy(url, dest).map(|_| ()).map_err(|e| format!("{url}: {e}"));
    }
    // curl --retry doesn't cover a short response, a reset or a failed DNS lookup. Drive the
    // retry budget here so an interrupted archive can continue instead of discarding its bytes.
    let curl = if cfg!(windows) { "curl.exe" } else { "curl" };
    let mut resume = keep && size_of(dest) > 0;
    let mut dry = 0;
    let mut from = addresses(url);
    loop {
        let before = if resume { size_of(dest) } else { 0 };
        let mut cmd = Command::new(curl);
        cmd.args(["-q", "-fsSL", "--connect-timeout", "30", "--speed-limit", "1", "--speed-time", STALL_SECONDS, "-w", "%{http_code}"]);
        if resume {
            cmd.args(["-C", "-"]);
        }
        cmd.arg("-o").arg(dest).arg(&from[0]);
        cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        crate::platform::hide_window(&mut cmd);
        let mut child = cmd.spawn().map_err(|e| format!("curl could not run: {e}"))?;
        // A few words on each pipe at most, so they are read once it has ended.
        let mut ticks = 0;
        while matches!(child.try_wait(), Ok(None)) {
            util::sleep_ms(50);
            ticks += 1;
            if ticks % 10 == 0 && size_of(dest) > before {
                watch(size_of(dest), false);
            }
        }
        let o = child.wait_with_output().map_err(|e| format!("curl could not run: {e}"))?;
        if o.status.success() {
            watch(size_of(dest), false);
            delivered(&from[0]);
            return Ok(());
        }
        let code = o.status.code().unwrap_or(-1);
        let http = String::from_utf8_lossy(&o.stdout);
        // A mirror/proxy may ignore Range or reject the offset. Give it one plain GET
        // even if the failed resume was our last attempt.
        if resume && (code == 33 || http == "416") {
            resume = false;
            continue;
        }
        let transient = match code {
            5 | 6 | 7 | 16 | 18 | 28 | 35 | 52 | 55 | 56 | 92 => true,
            22 => matches!(http.as_ref(), "408" | "429" | "500" | "502" | "503" | "504" | "520" | "521" | "522" | "523" | "524"),
            _ => false,
        };
        let why = String::from_utf8_lossy(&o.stderr).trim().to_string();
        if !transient {
            // Not written (a full disk): what is there only takes the room the next try needs.
            if code == 23 {
                let _ = fs::remove_file(dest);
            } else if from.len() > 1 {
                // A block page or a certificate that isn't ours, say: this address is out, the other one may not be.
                log!("install: curl {code}, HTTP {http} from {}; using {} ({why})", from[0], from[1]);
                from.remove(0);
                resume = keep && size_of(dest) > 0;
                continue;
            }
            return Err(format!("download of {url} failed: {why}"));
        }
        let got = size_of(dest);
        dry = if keep && got >= before + PROGRESS_BYTES { 0 } else { dry + 1 };
        if dry >= DRY_TRIES {
            return Err(format!("download of {url} failed, {CONNECTION_FAILED}{why}"));
        }
        // An error page never goes to the file (-f), so what is there is the file's own start.
        resume = keep && got > 0;
        // It brought next to nothing: the next try goes to the other address, the first time without a wait.
        let turn = dry > 0 && from.len() > 1;
        if turn {
            from.rotate_left(1);
        }
        log!("install: curl {code}, HTTP {http} ({why}); retrying download from {} (resume={resume}, {got} bytes here)", from[0]);
        watch(got, true);
        if !(turn && dry == 1) {
            std::thread::sleep(std::time::Duration::from_secs(1 << dry.saturating_sub(1)));
        }
    }
}

pub fn fetch_text(url: &str) -> Result<String, String> {
    let tmp = std::env::temp_dir().join(format!("stella-fetch-{}-{}", std::process::id(), util::wall_ms()));
    let r = fetch_to(url, &tmp, false, &mut |_, _| {}).and_then(|_| fs::read_to_string(&tmp).map_err(|e| e.to_string()));
    let _ = fs::remove_file(&tmp);
    r
}

fn partial_of(dest: &Path) -> PathBuf {
    PathBuf::from(format!("{}.download", dest.display()))
}

/// download_watched with nobody watching: the launcher's own updates.
pub fn download_verified(url: &str, dest: &Path, sha256: &str) -> Result<(), String> {
    download_watched(url, dest, sha256, &mut |_, _| {})
}

/// Downloads to `dest` through a .download file beside it. That file stays when the connection fails, so the next try
/// (Try again, or the next start) carries on from there; if the two together aren't the pinned file, it starts over once.
pub fn download_watched(url: &str, dest: &Path, sha256: &str, watch: Watch) -> Result<(), String> {
    let partial = partial_of(dest);
    let mut kept = size_of(&partial);
    if kept > 0 {
        log!("install: {kept} bytes are here from an earlier try");
    } else {
        // A previous process may have been interrupted before opening/truncating the output.
        match fs::remove_file(&partial) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(file_error("download-clear", &e)),
            _ => {}
        }
    }
    loop {
        let whole = |p: &Path| util::sha256_file(p).unwrap_or_default();
        let mut actual = if kept > 0 { whole(&partial) } else { String::new() };
        if !actual.eq_ignore_ascii_case(sha256) {
            fetch_to(url, &partial, true, watch)?;
            actual = whole(&partial);
        }
        if actual.eq_ignore_ascii_case(sha256) {
            break;
        }
        let _ = fs::remove_file(&partial);
        if kept == 0 {
            return Err(format!("checksum mismatch for {url}: expected {sha256}, got {actual}"));
        }
        log!("install: what was here from an earlier try isn't part of this file; downloading it whole");
        kept = 0;
    }
    move_into_place(&partial, dest).map_err(|e| {
        let _ = fs::remove_file(&partial);
        file_error("download-rename", &e)
    })
}

/// How long a move waits for whatever holds the files (an antivirus scan of what was just written, an indexer).
const MOVE_WAIT_SECONDS: f64 = 15.0;

/// A rename that waits while Windows refuses it because something else has the file, or anything in the folder, open.
fn move_into_place(from: &Path, to: &Path) -> io::Result<()> {
    let start = util::monotonic();
    let mut wait = 50;
    loop {
        match fs::rename(from, to) {
            Err(e) if crate::platform::held_elsewhere(&e) && util::monotonic() - start < MOVE_WAIT_SECONDS => {
                if wait == 50 {
                    log!("install: {} can't be moved into place yet ({e}); trying again", from.display());
                }
                util::sleep_ms(wait);
                wait = (wait * 2).min(1000);
            }
            r => return r,
        }
    }
}

/// Removes a folder (or file), waiting a little for whatever holds something in it; Err when it is still there.
fn clear_path(path: &Path) -> io::Result<()> {
    let start = util::monotonic();
    loop {
        let r = match fs::symlink_metadata(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => Err(e),
            Ok(m) if m.is_dir() && !crate::platform::is_link(path) => fs::remove_dir_all(path),
            Ok(_) => fs::remove_file(path).or_else(|_| fs::remove_dir(path)),
        };
        if let Err(e) = r {
            if util::monotonic() - start > 3.0 {
                return Err(e);
            }
            util::sleep_ms(200);
        }
    }
}

/// Removes everything in a folder that can be removed: a file something else holds open doesn't keep the rest of an
/// unpacked release (over 250 MB) on the disk.
fn remove_what_goes(path: &Path) {
    if path.is_dir() && !crate::platform::is_link(path) {
        for entry in fs::read_dir(path).into_iter().flatten().flatten() {
            remove_what_goes(&entry.path());
        }
        let _ = fs::remove_dir(path);
    } else {
        util::remove_tree(path);
    }
}

/// Downloads and staging folders an earlier try left in releases/: ".download-…-<pid>.tar.gz(.download)" and
/// ".staging-…-<pid>", as this launcher and release-bundle-fetcher.ts name them. Only a process that is gone, or this
/// one (which stages one release at a time), has left them behind.
/// What an earlier try got of the archive whose download is named `prefix` becomes `partial`, so this one carries on.
fn sweep_leftovers(releases: &Path, prefix: &str, partial: &Path) {
    let Ok(dir) = fs::read_dir(releases) else { return };
    for e in dir.flatten() {
        if e.path() == partial {
            continue;
        }
        let name = e.file_name().to_string_lossy().to_string();
        if !name.starts_with(".staging-") && !name.starts_with(".download-") {
            continue;
        }
        let Some(pid) = name.trim_end_matches(".download").trim_end_matches(".tar.gz").rsplit('-').next().and_then(|p| p.parse::<u32>().ok()) else { continue };
        if pid == std::process::id() || !crate::platform::pid_alive(pid) {
            if name.starts_with(prefix) && name.ends_with(".download") && !partial.exists() && fs::rename(e.path(), partial).is_ok() {
                continue;
            }
            remove_what_goes(&e.path());
        }
    }
}

/// Windows moves no folder while a file in it is open, but such a file can often still be read: the release is copied
/// into place instead. The file slot_ok looks for goes last, under its name only once whole, so a copy that stopped
/// half-way is never taken for a release.
fn copy_release(staging: &Path, dest: &Path) -> io::Result<()> {
    fn copy_tree(from: &Path, to: &Path, last: &Path) -> io::Result<()> {
        fs::create_dir_all(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            let (src, dst) = (entry.path(), to.join(entry.file_name()));
            if entry.file_type()?.is_dir() {
                copy_tree(&src, &dst, last)?;
            } else if src != last {
                fs::copy(&src, &dst)?;
            }
        }
        Ok(())
    }
    let (first, last) = (crate::slots::host_entry(staging), crate::slots::host_entry(dest));
    copy_tree(staging, dest, &first)?;
    let partial = PathBuf::from(format!("{}.partial", last.display()));
    fs::copy(&first, &partial)?;
    move_into_place(&partial, &last)
}

pub fn extract_tar_gz(archive: &Path, dir: &Path) -> Result<(), String> {
    let f = fs::File::open(archive).map_err(|e| file_error("unpack", &e))?;
    let mut t = tar::Archive::new(flate2::read::GzDecoder::new(f));
    t.set_preserve_permissions(true);
    t.set_overwrite(true);
    fs::create_dir_all(dir).map_err(|e| file_error("create-folder", &e))?;
    for entry in t.entries().map_err(|e| e.to_string())? {
        let mut e = entry.map_err(|e| file_error("unpack", &e))?;
        let p = e.path().map_err(|e| e.to_string())?.to_path_buf();
        if p.components().any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::RootDir | std::path::Component::Prefix(_))) {
            return Err(format!("the archive names {} outside its folder", p.display()));
        }
        if cfg!(windows) && e.header().entry_type().is_symlink() {
            continue; // made as junctions from the release marker's links
        }
        e.unpack_in(dir).map_err(|err| format!("{}: {}", p.display(), file_error("unpack", &err)))?;
    }
    Ok(())
}

pub fn extract_zip_member(archive: &Path, member: &str, dest: &Path) -> Result<(), String> {
    let f = fs::File::open(archive).map_err(|e| file_error("unpack", &e))?;
    let mut z = zip::ZipArchive::new(f).map_err(|e| e.to_string())?;
    let mut m = z.by_name(member).map_err(|_| format!("the archive has no {member}"))?;
    let tmp = PathBuf::from(format!("{}.partial", dest.display()));
    let mut out = fs::File::create(&tmp).map_err(|e| file_error("unpack", &e))?;
    std::io::copy(&mut m, &mut out).map_err(|e| file_error("unpack", &e))?;
    drop(out);
    crate::platform::set_executable(&tmp);
    move_into_place(&tmp, dest).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        file_error("final-rename", &e)
    })
}

pub fn extract_zip_all(archive: &Path, dir: &Path) -> Result<(), String> {
    let f = fs::File::open(archive).map_err(|e| e.to_string())?;
    let mut z = zip::ZipArchive::new(f).map_err(|e| e.to_string())?;
    z.extract(dir).map_err(|e| e.to_string())
}

fn launcher_json(slot: &Path) -> Option<Value> {
    util::read_json(&slot.join("packages/desktop/launcher.json"))
}

fn bun_key() -> String {
    let k = crate::platform::platform_key().to_string();
    if k == "linux-x64" || k == "win-x64" {
        let baseline = if cfg!(target_os = "linux") {
            !util::read_string(Path::new("/proc/cpuinfo")).map(|c| c.contains(" avx2")).unwrap_or(true)
        } else {
            false
        };
        if baseline {
            return format!("{k}-baseline");
        }
    }
    k
}

/// The bun the slot pins (runtimes/bun-<version>/bun), downloaded and checked when missing; --bun wins.
pub fn ensure_bun(ctx: &Ctx, slot: &Path, watch: Watch) -> Result<PathBuf, String> {
    if let Some(b) = &ctx.opts.local_bun {
        return Ok(PathBuf::from(b));
    }
    let j = launcher_json(slot).ok_or("this version has no packages/desktop/launcher.json")?;
    let bun = j.get("bun").ok_or("launcher.json pins no bun")?;
    let version = bun.get("version").and_then(|v| v.as_str()).ok_or("bun version")?;
    let key = bun_key();
    let a = bun.pointer(&format!("/assets/{key}")).ok_or_else(|| format!("no bun for {key}"))?;
    let (url, sha, member, member_sha) = (
        a.get("url").and_then(|v| v.as_str()).unwrap_or(""),
        a.get("sha256").and_then(|v| v.as_str()).unwrap_or(""),
        a.get("member").and_then(|v| v.as_str()).unwrap_or(""),
        a.get("memberSha256").and_then(|v| v.as_str()).unwrap_or(""),
    );
    let dir = ctx.paths.runtimes().join(format!("bun-{version}"));
    let bin = dir.join(format!("bun{}", util::exe_suffix()));
    if bin.is_file() && (member_sha.is_empty() || util::sha256_file(&bin).map(|s| s.eq_ignore_ascii_case(member_sha)).unwrap_or(false)) {
        return Ok(bin);
    }
    log!("install: downloading bun {version} ({key})");
    fs::create_dir_all(&dir).map_err(|e| file_error("create-folder", &e))?;
    let zip = ctx.paths.runtimes().join(format!(".bun-{version}.zip"));
    download_watched(url, &zip, sha, watch)?;
    let r = extract_zip_member(&zip, member, &bin);
    let _ = fs::remove_file(&zip);
    r?;
    if !member_sha.is_empty() && !util::sha256_file(&bin).map(|s| s.eq_ignore_ascii_case(member_sha)).unwrap_or(false) {
        let _ = fs::remove_file(&bin);
        return Err("bun's checksum doesn't match its pin".into());
    }
    log!("install: bun {version} ready");
    Ok(bin)
}

/// The stella-engine the slot pins (runtimes/stella-engine-<version>), with its .sha256 record as the C
/// launcher kept it; STELLA_LAUNCHER_ENGINE_BIN / --engine-bin wins.
pub fn ensure_engine(ctx: &Ctx, slot: &Path, watch: Watch) -> Result<(PathBuf, String), String> {
    if !slot.join("packages/desktop-rune/host/main.tsx").is_file() {
        return Err(format!("This version of Stella has no Rune app ({} is missing).", slot.join("packages/desktop-rune/host/main.tsx").display()));
    }
    if let Some(b) = &ctx.opts.engine_bin {
        return Ok((PathBuf::from(b), "local".into()));
    }
    let j = launcher_json(slot).ok_or("this version has no packages/desktop/launcher.json")?;
    let e = j.get("stellaEngine").ok_or("launcher.json pins no stella-engine")?;
    let version = e.get("version").and_then(|v| v.as_str()).ok_or("engine version")?.to_string();
    let key = crate::platform::platform_key();
    let a = e.pointer(&format!("/assets/{key}")).ok_or_else(|| format!("This version of Stella has no Rune engine for {key}."))?;
    let url = a.get("url").and_then(|v| v.as_str()).unwrap_or("");
    let sha = a.get("sha256").and_then(|v| v.as_str()).unwrap_or("");
    let member = a.get("member").and_then(|v| v.as_str());
    let app = a.get("app").and_then(|v| v.as_str());
    let vc = CString::new(version.clone()).unwrap();
    if unsafe { ffi::sar_engine_version_ok(vc.as_ptr()) } == 0 {
        return Err(format!("stella-engine's version {version} is not a plain name"));
    }
    let dir = ctx.paths.runtimes().join(format!("stella-engine-{version}"));
    let bin = crate::platform::engine_binary(&dir, app);
    let mark = dir.join(".sha256");
    if bin.is_file() {
        let had = util::read_string(&mark).unwrap_or_default();
        let mut it = had.lines();
        let ok = it.next().map(|s| s.eq_ignore_ascii_case(sha)).unwrap_or(false)
            && it.next().map(|b| util::sha256_file(&bin).map(|x| x.eq_ignore_ascii_case(b.trim())).unwrap_or(false)).unwrap_or(false);
        if ok {
            return Ok((bin, version));
        }
        log!("install: stella-engine {version} here is not the one {} pins; downloading it again", short(sha));
        util::remove_tree(&dir);
    }
    log!("install: downloading stella-engine {version} from {url}");
    fs::create_dir_all(&dir).map_err(|e| file_error("create-folder", &e))?;
    let zip = ctx.paths.runtimes().join(format!(".stella-engine-{version}.download.zip"));
    download_watched(url, &zip, sha, watch)?;
    let r = if let Some(app) = app {
        crate::platform::install_engine_app(&zip, &dir, app)
    } else {
        extract_zip_member(&zip, member.unwrap_or("stella-engine"), &bin)
    };
    let _ = fs::remove_file(&zip);
    if let Err(e) = r {
        util::remove_tree(&dir);
        return Err(e);
    }
    // "<archive sha256>\n<engine binary sha256>\n" (for an app engine, its Contents/MacOS/stella-engine), as every
    // launcher and release-bundle-fetcher.ts write and check it.
    let record = format!("{sha}\n{}\n", util::sha256_file(&bin).unwrap_or_default());
    util::durable_write(&mark, record.as_bytes()).map_err(|e| e.to_string())?;
    log!("install: stella-engine {version} ready");
    Ok((bin, version))
}

// ---- The signed app bundle ----

pub struct Published {
    pub commit: String,
    pub generation: i64,
    pub archive_url: String,
    pub archive_sha: String,
    /// The archive's size as the manifest gives it, for the progress bar only; 0 when it doesn't say.
    pub archive_bytes: u64,
    pub complete: bool,
    /// The namespace and branch line the bundle was checked for, with the signature's verdict and statement:
    /// what commit_floor records once the bundle is the install's version.
    namespace: String,
    verdict: std::os::raw::c_int,
    statement: SarStatement,
}

/// The namespace to use when the backend hasn't said: the published app's on its own backend.
pub fn namespace(backend: &str) -> String {
    let own = if backend.trim_end_matches('/') == crate::config::DEFAULT_BACKEND_URL { crate::config::PROD_APP_NAMESPACE } else { "stella" };
    std::env::var("STELLA_LAUNCHER_APP_NAMESPACE").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| own.into())
}

/// The bundle a backend offers: its rune channel's manifest and the namespace of its upstream remote.
#[derive(Clone)]
struct Offer {
    manifest: String,
    namespace: Option<String>,
}

static OFFERS: std::sync::Mutex<Vec<(String, Offer)>> = std::sync::Mutex::new(Vec::new());

/// The namespace in an upstream remote's address (<...>/<namespace>/upstream.git), as app_release.c reads it.
pub fn namespace_from_url(url: &str) -> Option<String> {
    let c = CString::new(url.trim()).ok()?;
    let mut out = vec![0 as std::os::raw::c_char; 128];
    (unsafe { ffi::sar_namespace_from_url(c.as_ptr(), out.as_mut_ptr(), out.len()) } != 0).then(|| ffi::cstr_field(&out)).filter(|n| !n.is_empty())
}

/// The namespace this install's backend signs its app releases for, for a start that has no record of it (an install
/// a launcher before #105.1 made from the bundle: no app-release-state, no checkout remote): what the backend offered
/// this run, else a quick ask, else, offline, the published app's namespace when this is the published launcher on
/// its own backend.
pub fn known_or_bootstrap_namespace(backend: &str) -> Option<String> {
    match quick_offer(backend) {
        Ok(o) if o.namespace.is_some() => return o.namespace,
        Ok(_) => {}
        Err(e) => log!("launcher: the app source bootstrap didn't answer ({e})"),
    }
    let c = crate::config::get();
    (c.published && backend.trim_end_matches('/') == crate::config::DEFAULT_BACKEND_URL).then(|| crate::config::PROD_APP_NAMESPACE.to_string())
}

fn quick_offer(backend: &str) -> Result<Offer, String> {
    fetch_offer(backend, &["--connect-timeout", "5", "--max-time", "10"])
}

/// POST <backend>/api/app-source/bootstrap, as every launcher before this one asked: the rune channel's bundle
/// manifest (channels.rune.bundle.manifest) and the namespace its releases are signed for (the upstream remote's
/// <namespace>/upstream.git). Asked once per backend per run.
fn bootstrap_offer(backend: &str) -> Result<Offer, String> {
    // Some networks block the backend but not the downloads: don't hold the install up long, the default is right.
    fetch_offer(backend, &["--retry", "1", "--retry-delay", "2", "--connect-timeout", "10", "--max-time", "30"])
}

fn fetch_offer(backend: &str, timing: &[&str]) -> Result<Offer, String> {
    let backend = backend.trim_end_matches('/').to_string();
    if let Some((_, o)) = OFFERS.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(b, _)| *b == backend) {
        return Ok(o.clone());
    }
    let url = format!("{backend}/api/app-source/bootstrap");
    let curl = if cfg!(windows) { "curl.exe" } else { "curl" };
    let mut cmd = Command::new(curl);
    cmd.arg("-fsS").args(timing).args(["-X", "POST", "-H", "Content-Type: application/json", "--data", "{}"]).arg(&url);
    cmd.stdin(std::process::Stdio::null());
    crate::platform::hide_window(&mut cmd);
    let o = cmd.output().map_err(|e| format!("curl could not run: {e}"))?;
    if !o.status.success() {
        return Err(format!("{url}: {}", String::from_utf8_lossy(&o.stderr).trim()));
    }
    let j: Value = serde_json::from_slice(&o.stdout).map_err(|_| format!("{url} returned an unexpected body"))?;
    let manifest = j.pointer("/channels/rune/bundle/manifest").and_then(|m| m.as_str()).filter(|m| !m.trim().is_empty()).ok_or_else(|| format!("{backend} offers no rune app bundle"))?.trim().to_string();
    let remote = j.pointer("/upstream/remote").or_else(|| j.get("remote")).and_then(|r| r.as_str()).unwrap_or("");
    let namespace = namespace_from_url(remote);
    let offer = Offer { manifest, namespace };
    OFFERS.lock().unwrap_or_else(|e| e.into_inner()).push((backend, offer.clone()));
    Ok(offer)
}

/// Where the published bundle's manifest is and the namespace it is signed for: STELLA_LAUNCHER_BUNDLE_MANIFEST,
/// else what the backend offers, else <releases>/app-bundles/<namespace>/app-bundle-rune.json.
pub fn manifest_location(backend: &str) -> (String, String) {
    if let Ok(m) = std::env::var("STELLA_LAUNCHER_BUNDLE_MANIFEST") {
        if !m.trim().is_empty() {
            return (m.trim().to_string(), namespace(backend));
        }
    }
    match bootstrap_offer(backend) {
        Ok(o) => {
            let ns = std::env::var("STELLA_LAUNCHER_APP_NAMESPACE").ok().filter(|v| !v.is_empty()).or(o.namespace).unwrap_or_else(|| namespace(backend));
            (o.manifest, ns)
        }
        Err(e) => {
            log!("install: the app source bootstrap didn't answer ({e}); trying the default bundle manifest");
            let ns = namespace(backend);
            (format!("{}/app-bundles/{ns}/app-bundle-rune.json", crate::config::get().releases_url), ns)
        }
    }
}

fn resolve(manifest: &str, file: &str) -> String {
    if is_url(file) || Path::new(file).is_absolute() {
        return file.to_string();
    }
    match manifest.rfind('/') {
        Some(i) => format!("{}/{}", &manifest[..i], file),
        None => file.to_string(),
    }
}

/// The published bundle, its PQ release signature checked against the pinned keys and the shared
/// app-release-state floor (the same checks app_release.c gives every launcher).
pub fn published(paths: &Paths, backend: &str) -> Result<Published, String> {
    let (loc, ns) = manifest_location(backend);
    let text = if is_url(&loc) { fetch_text(&loc)? } else { fs::read_to_string(&loc).map_err(|e| format!("{loc}: {e}"))? };
    let j: Value = serde_json::from_str(&text).map_err(|_| format!("{loc} is not JSON"))?;
    let key = crate::platform::platform_key();
    let commit = j.get("commit").and_then(|c| c.as_str()).filter(|c| util::is_commit(c)).ok_or("the manifest names no commit")?.to_string();
    let p = j.pointer(&format!("/platforms/{key}")).ok_or_else(|| format!("the manifest has no {key} bundle"))?;
    let file = p.get("url").or_else(|| p.get("file")).and_then(|v| v.as_str()).ok_or("the bundle has no file")?;
    let mut sha = p.get("sha256").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let pins = crate::config::app_release_pins(paths.isolated);
    let (pins_c, plat_c, ns_c, br_c, root_c) = (CString::new(pins.clone()).unwrap(), CString::new(key).unwrap(), CString::new(ns.clone()).unwrap(), CString::new("rune").unwrap(), CString::new(paths.root.to_string_lossy().as_bytes()).unwrap());
    let mut st = SarStatement::zeroed();
    let mut why = vec![0 as std::os::raw::c_char; 512];
    let verdict = unsafe { ffi::sar_check_manifest(text.as_ptr() as *const _, text.len(), pins_c.as_ptr(), plat_c.as_ptr(), ns_c.as_ptr(), br_c.as_ptr(), &mut st, why.as_mut_ptr(), why.len()) };
    if verdict == ffi::SAR_INVALID {
        return Err(format!("the app bundle's release signature is invalid: {}", ffi::cstr_field(&why)));
    }
    if verdict == ffi::SAR_VALID {
        sha = ffi::cstr_field(&st.archive_sha256);
    }
    let admit = unsafe { ffi::sar_admit(root_c.as_ptr(), pins_c.as_ptr(), ns_c.as_ptr(), br_c.as_ptr(), verdict, &st, 0, why.as_mut_ptr(), why.len()) };
    if admit != 0 {
        return Err(format!("the app bundle isn't allowed here: {}", ffi::cstr_field(&why)));
    }
    if verdict == ffi::SAR_ABSENT && unsafe { ffi::sar_pins_present(pins_c.as_ptr()) } != 0 {
        return Err("the app bundle carries no release signature".into());
    }
    Ok(Published {
        commit,
        generation: if verdict == ffi::SAR_VALID { st.generation } else { 0 },
        archive_url: resolve(&loc, file),
        archive_sha: sha,
        archive_bytes: p.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0),
        complete: j.get("complete").and_then(|c| c.as_bool()).unwrap_or(false) || p.get("complete").and_then(|c| c.as_bool()).unwrap_or(false),
        namespace: ns,
        verdict,
        statement: st,
    })
}

/// Records the published bundle's generation in app-release-state (and raises app-release-floors) once it is the
/// install's version: published() only checks the floor, and an install whose first version came from the bundle
/// had no record of its namespace or line until the app wrote one, which a version from before #105.1 never does.
pub fn commit_floor(paths: &Paths, p: &Published) -> Result<(), String> {
    if p.verdict != ffi::SAR_VALID {
        return Ok(());
    }
    let pins = crate::config::app_release_pins(paths.isolated);
    let (pins_c, ns_c, br_c, root_c) = (CString::new(pins).unwrap(), CString::new(p.namespace.clone()).map_err(|e| e.to_string())?, CString::new("rune").unwrap(), CString::new(paths.root.to_string_lossy().as_bytes()).map_err(|e| e.to_string())?);
    let mut why = vec![0 as std::os::raw::c_char; 512];
    let rc = unsafe { ffi::sar_admit(root_c.as_ptr(), pins_c.as_ptr(), ns_c.as_ptr(), br_c.as_ptr(), p.verdict, &p.statement, 1, why.as_mut_ptr(), why.len()) };
    if rc != 0 {
        return Err(ffi::cstr_field(&why));
    }
    log!("install: app-release-state records {} rune at generation {}", p.namespace, p.generation);
    Ok(())
}

/// The unpacked bundle becomes releases/<commit>: moved there, or copied when Windows won't have it moved.
fn place_release(staging: &Path, dest: &Path) -> Result<(), String> {
    if !crate::slots::slot_ok(staging) {
        return Err("the bundle holds no packages/desktop-rune/host/main.tsx".into());
    }
    clear_path(dest).map_err(|e| file_error("remove-old", &e))?;
    let Err(e) = move_into_place(staging, dest) else { return Ok(()) };
    if crate::platform::held_elsewhere(&e) {
        log!("install: the release still can't be moved into place ({e}); copying it");
        match copy_release(staging, dest) {
            Ok(_) => return Ok(()),
            Err(copy) => {
                log!("install: the release couldn't be copied either: {copy}");
                let _ = clear_path(dest);
            }
        }
    }
    Err(file_error("final-rename", &e))
}

/// Unpacks the published bundle into releases/<commit> (atomically: a staging folder renamed into place).
pub fn stage_release(ctx: &Ctx, p: &Published) -> Result<PathBuf, String> {
    stage_release_watched(ctx, p, &mut |_, _| {})
}

pub fn stage_release_watched(ctx: &Ctx, p: &Published, watch: Watch) -> Result<PathBuf, String> {
    let dest = ctx.paths.releases().join(&p.commit);
    if crate::slots::slot_ok(&dest) {
        link_release(&dest)?;
        return Ok(dest);
    }
    fs::create_dir_all(ctx.paths.releases()).map_err(|e| file_error("create-folder", &e))?;
    let prefix = format!(".download-{}-{}-", short(&p.commit), short(&p.archive_sha));
    let archive = ctx.paths.releases().join(format!("{prefix}{}.tar.gz", std::process::id()));
    sweep_leftovers(&ctx.paths.releases(), &prefix, &partial_of(&archive));
    log!("install: downloading release {} ({})", short(&p.commit), p.archive_url);
    download_watched(&p.archive_url, &archive, &p.archive_sha, watch)?;
    let staging = ctx.paths.releases().join(format!(".staging-{}-{}-{}", short(&p.commit), util::wall_ms(), std::process::id()));
    let r = extract_tar_gz(&archive, &staging);
    let _ = fs::remove_file(&archive);
    let r = r.and_then(|_| place_release(&staging, &dest));
    // Gone already when it was moved; a file still held now goes at the next try.
    remove_what_goes(&staging);
    r?;
    util::fsync_dir(&ctx.paths.releases());
    if let Err(e) = link_release(&dest) {
        util::remove_tree(&dest);
        return Err(e);
    }
    if !p.complete {
        log!("install: release {} is a first-stage bundle (not complete); its packages are installed now", short(&p.commit));
        let bun = ensure_bun(ctx, &dest, &mut |_, _| {})?;
        bun_install(&bun, &dest)?;
    }
    log!("install: release {} unpacked at releases/{}", short(&p.commit), p.commit);
    Ok(dest)
}

/// The workspace links a Windows bundle names in its release marker, made in the slot where it stays. They are
/// junctions, which hold an absolute target: made in the staging folder, they would point into the folder the
/// rename to releases/<commit> just took away. Links already right are left alone, so this also mends a slot an
/// earlier start (or Stella's own release fetcher) left with links into a staging folder that is gone.
pub fn link_release(dir: &Path) -> Result<(), String> {
    match util::read_json(&dir.join(".stella-prebuilt-release.json")) {
        Some(marker) => crate::platform::make_links(dir, &marker),
        None => Ok(()),
    }
}

pub fn bun_install(bun: &Path, dir: &Path) -> Result<(), String> {
    log!("install: installing packages in {}", dir.display());
    let mut cmd = Command::new(bun);
    cmd.args(["install", "--frozen-lockfile"]).current_dir(dir);
    crate::platform::hide_window(&mut cmd);
    let o = cmd.output().map_err(|e| format!("bun could not run: {e}"))?;
    if !o.status.success() {
        let err = String::from_utf8_lossy(&o.stderr);
        return Err(format!("bun install failed: {}", err.lines().rev().take(8).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n")));
    }
    Ok(())
}

/// A --source install: clone into app (origin stella-upstream, like every launcher), install its packages.
pub fn install_from_source(ctx: &Ctx, source: &str, git: &Path) -> Result<String, String> {
    let app = ctx.paths.app();
    let staging = ctx.paths.root.join("app.partial");
    util::remove_tree(&staging);
    let mut args: Vec<String> = vec!["clone".into(), "--origin".into(), "stella-upstream".into()];
    if let Some(r) = &ctx.opts.source_ref {
        args.push("--branch".into());
        args.push(r.clone());
    }
    args.push(source.into());
    args.push(staging.display().to_string());
    log!("install: cloning {source}{}", ctx.opts.source_ref.as_ref().map(|r| format!(" ({r})")).unwrap_or_default());
    let o = Command::new(git).args(&args).current_dir(&ctx.paths.root).output().map_err(|e| e.to_string())?;
    if !o.status.success() {
        return Err(format!("git clone failed: {}", String::from_utf8_lossy(&o.stderr).trim()));
    }
    let head = crate::slots::git_head(git, &staging).ok_or("the clone has no HEAD")?;
    let bun = ensure_bun(ctx, &staging, &mut |_, _| {})?;
    // Packages are installed in app itself, not before the rename: on Windows bun links them as junctions, which
    // hold absolute targets and would point into app.partial. A start cut short here leaves app with no
    // bunLockHash, and the next start's prepare_checkout installs them.
    fs::rename(&staging, &app).map_err(|e| e.to_string())?;
    bun_install(&bun, &app)?;
    crate::packages::installed(&app);
    log!("install: app is {} from {source}", short(&head));
    Ok(head)
}
