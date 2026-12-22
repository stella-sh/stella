//! The git Stella and its launcher use: the computer's own where it is new enough (Linux: git 2.40, the
//! oldest with `merge-tree --write-tree --merge-base`, which the updater and recovery merge with), else a
//! pinned runtime in <root>/runtimes/git-<version>: a relocatable build from dl.stella.sh on Linux and macOS
//! (macOS always uses it, as the Swift launcher did), PortableGit on Windows (the .tar.zst from dl.stella.sh
//! unpacked with Windows' own tar.exe, or git-for-windows' self-extractor when that fails). Stella gets it on
//! PATH. The pins are the ones scripts/mirror-runtimes.mjs and publish-portable-git.mjs read.
use crate::log;
use crate::paths::Paths;
use crate::util;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub const MINIMUM: (u32, u32) = (2, 40);

pub struct Asset {
    pub key: &'static str,
    pub url: &'static str,
    pub sha256: &'static str,
}

#[cfg(target_os = "linux")]
pub const GIT_VERSION: &str = "2.53.1";
#[cfg(target_os = "linux")]
pub const GIT_ASSETS: &[Asset] = &[
    Asset { key: "linux-x64", url: "/git-runtime/objects/eec1f96a182dca404a8b7e927530c58299633208e8f631ff8d3b8e7229202c4e.tar.gz", sha256: "eec1f96a182dca404a8b7e927530c58299633208e8f631ff8d3b8e7229202c4e" },
    Asset { key: "linux-arm64", url: "/git-runtime/objects/1072372d4286d9603b5e70fd2b7da995c614aa48e887d85cd571fedcf7b3eb03.tar.gz", sha256: "1072372d4286d9603b5e70fd2b7da995c614aa48e887d85cd571fedcf7b3eb03" },
];

#[cfg(target_os = "macos")]
pub const GIT_VERSION: &str = "2.53.0";
#[cfg(target_os = "macos")]
pub const GIT_ASSETS: &[Asset] = &[
    Asset { key: "darwin-arm64", url: "/git-runtime/objects/40b8edd68fa4f93cd150009a4de58aa94a41c714f848404d6de1b9ee6d3e8107.tar.gz", sha256: "40b8edd68fa4f93cd150009a4de58aa94a41c714f848404d6de1b9ee6d3e8107" },
    Asset { key: "darwin-x64", url: "/git-runtime/objects/62b488592a272a3e5b4435351b085839227b6c6b781d7a883dfa89427a6ffd66.tar.gz", sha256: "62b488592a272a3e5b4435351b085839227b6c6b781d7a883dfa89427a6ffd66" },
];

#[cfg(windows)]
pub const GIT_VERSION: &str = "2.53.0";
/// PortableGit repacked as .tar.zst (scripts/publish-portable-git.mjs), unpacked by Windows' tar.exe.
#[cfg(windows)]
pub const GIT_ARCHIVES: &[Asset] = &[
    Asset { key: "x64", url: "https://dl.stella.sh/runtimes/portable-git/2.53.0.3/PortableGit-2.53.0.3-x64-4f7d5782ec3bc44e.tar.zst", sha256: "4f7d5782ec3bc44e1da44e51917132c50d5e56504ddd886645481228df8fbced" },
    Asset { key: "arm64", url: "https://dl.stella.sh/runtimes/portable-git/2.53.0.3/PortableGit-2.53.0.3-arm64-ad01f93c1c7be213.tar.zst", sha256: "ad01f93c1c7be21376925563c5bd7aa51bae437863e0704a8af912887e963a7c" },
];
/// git-for-windows' own 7-Zip self-extractors, when the archive above can't be had or unpacked.
#[cfg(windows)]
pub const GIT_ASSETS: &[Asset] = &[
    Asset { key: "x64", url: "https://github.com/git-for-windows/git/releases/download/v2.53.0.windows.3/PortableGit-2.53.0.3-64-bit.7z.exe", sha256: "b365da794b1d2225eb24d5f5e09ef7792cfd5fa26c3a3586210280c80dff3a2a" },
    Asset { key: "arm64", url: "https://github.com/git-for-windows/git/releases/download/v2.53.0.windows.3/PortableGit-2.53.0.3-arm64.7z.exe", sha256: "0db54010054c01f35501cf69e1e32d3710138ecb934d188bd77093afed24300e" },
];

fn root(paths: &Paths) -> PathBuf {
    paths.runtimes().join(format!("git-{GIT_VERSION}"))
}

fn runtime_bin(paths: &Paths) -> PathBuf {
    if cfg!(windows) { root(paths).join("cmd").join("git.exe") } else { root(paths).join("bin").join("git") }
}

fn key() -> &'static str {
    if cfg!(windows) {
        if crate::platform::platform_key().contains("arm64") { "arm64" } else { "x64" }
    } else {
        crate::platform::platform_key()
    }
}

/// `git --version` as (major, minor) and its text; None when it doesn't run. Another git's directories (inherited)
/// are dropped; `--version` needs none of its own.
fn series(bin: &Path) -> Option<((u32, u32), String)> {
    let mut cmd = Command::new(bin);
    cmd.arg("--version").stdin(Stdio::null());
    for k in ["GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "GIT_DIR", "GIT_WORK_TREE"] {
        cmd.env_remove(k);
    }
    crate::platform::hide_window(&mut cmd);
    let o = cmd.output().ok().filter(|o| o.status.success())?;
    let text = String::from_utf8_lossy(&o.stdout).trim().to_string();
    let v = text.strip_prefix("git version ")?;
    let mut it = v.split(|c: char| !c.is_ascii_digit());
    let major = it.next()?.parse().ok()?;
    let minor = it.next()?.parse().ok()?;
    Some(((major, minor), text))
}

/// The git to use without downloading anything: STELLA_GIT_BIN, the runtime already here, or (Linux) a new
/// enough system git.
pub fn existing(paths: &Paths) -> Option<PathBuf> {
    if let Ok(g) = std::env::var("STELLA_GIT_BIN") {
        if Path::new(&g).is_file() {
            return Some(PathBuf::from(g));
        }
    }
    let rt = runtime_bin(paths);
    if rt.is_file() {
        return Some(rt);
    }
    if cfg!(target_os = "linux") {
        if let Some(sys) = util::which("git") {
            if series(&sys).map(|(s, _)| s >= MINIMUM).unwrap_or(false) {
                return Some(sys);
            }
        }
    }
    None
}

/// The git for this install, downloading the runtime when there is none (an older system git is used only
/// while the runtime can't be had).
pub fn ensure(ctx: &mut crate::Ctx) -> Option<PathBuf> {
    if let Some(g) = existing(&ctx.paths) {
        if let Some((_, text)) = series(&g) {
            log!("install: using {} ({text})", g.display());
        }
        return Some(g);
    }
    let system = if cfg!(target_os = "linux") { util::which("git").filter(|s| series(s).is_some()) } else { None };
    match &system {
        Some(s) => log!("install: {} ({}) is older than git {}.{}; using Stella's git {GIT_VERSION}", s.display(), series(s).map(|x| x.1).unwrap_or_default(), MINIMUM.0, MINIMUM.1),
        None => log!("install: {}using Stella's git {GIT_VERSION}", if cfg!(target_os = "linux") { "no git on PATH; " } else { "" }),
    }
    crate::setup::step("git");
    let mut watch = ctx.ui.downloading("Getting things ready…", 0.02, 0.10);
    match install(&ctx.paths, &mut watch) {
        Ok(bin) => {
            log!("install: git ready: {}", series(&bin).map(|x| x.1).unwrap_or_default());
            Some(bin)
        }
        Err(e) => {
            log!("install: Stella's git isn't available ({e}){}", system.as_ref().map(|s| format!("; using {} for now", s.display())).unwrap_or_default());
            system
        }
    }
}

/// A git runtime's own directories, for a git built without RUNTIME_PREFIX (Stella's macOS runtime is one): it
/// finds its helpers (git-remote-https for every https remote) only at the absolute libexec/git-core it was
/// compiled for, the CI runner's, unless GIT_EXEC_PATH names them. For `<root>/bin/git` with a
/// `<root>/libexec/git-core` directory, outside `/`, `/usr` and `/usr/local` (a system git knows its own): (root,
/// exec path, share/git-core/templates when there). The Swift launcher exported these as LOCAL_GIT_DIRECTORY,
/// GIT_EXEC_PATH and GIT_TEMPLATE_DIR. None on Windows, whose PortableGit is relocatable.
#[cfg(not(windows))]
pub fn runtime_dirs(git_bin: &Path) -> Option<(PathBuf, PathBuf, Option<PathBuf>)> {
    if !git_bin.is_absolute() || git_bin.file_name()? != "git" {
        return None;
    }
    let bin_dir = git_bin.parent()?;
    if bin_dir.file_name()? != "bin" {
        return None;
    }
    let root = bin_dir.parent()?;
    if [Path::new("/"), Path::new("/usr"), Path::new("/usr/local")].contains(&root) || root.as_os_str().is_empty() {
        return None;
    }
    let exec = root.join("libexec").join("git-core");
    if !exec.is_dir() {
        return None;
    }
    let templates = root.join("share").join("git-core").join("templates");
    Some((root.to_path_buf(), exec, templates.is_dir().then_some(templates)))
}

#[cfg(windows)]
pub fn runtime_dirs(_git_bin: &Path) -> Option<(PathBuf, PathBuf, Option<PathBuf>)> {
    None
}

/// `runtime_dirs` as the variables to export, in order.
pub fn runtime_env(git_bin: &Path) -> Vec<(&'static str, String)> {
    let Some((root, exec, templates)) = runtime_dirs(git_bin) else { return vec![] };
    let mut env = vec![("LOCAL_GIT_DIRECTORY", root.display().to_string()), ("GIT_EXEC_PATH", exec.display().to_string())];
    if let Some(t) = templates {
        env.push(("GIT_TEMPLATE_DIR", t.display().to_string()));
    }
    env
}
fn staging(paths: &Paths) -> PathBuf {
    paths.runtimes().join(format!(".git-{GIT_VERSION}.partial"))
}

fn place(paths: &Paths, staged: &Path) -> Result<PathBuf, String> {
    let dest = root(paths);
    util::remove_tree(&dest);
    let mut tries = 0;
    loop {
        match fs::rename(staged, &dest) {
            Ok(()) => break,
            // Windows: an antivirus scanning the fresh files holds them a moment.
            Err(_) if cfg!(windows) && tries < 20 => {
                tries += 1;
                util::sleep_ms(250);
            }
            Err(e) => return Err(format!("could not put git in {}: {e}", dest.display())),
        }
    }
    let bin = runtime_bin(paths);
    if !bin.is_file() {
        return Err(format!("the installed git has no {}", bin.display()));
    }
    Ok(bin)
}

#[cfg(not(windows))]
fn install(paths: &Paths, watch: crate::install::Watch) -> Result<PathBuf, String> {
    let k = key();
    let asset = GIT_ASSETS.iter().find(|a| a.key == k).ok_or_else(|| format!("Stella has no git for {k}."))?;
    let url = format!("{}{}", crate::config::get().releases_url, asset.url);
    fs::create_dir_all(paths.runtimes()).map_err(|e| e.to_string())?;
    let archive = paths.runtimes().join(format!("git-{GIT_VERSION}.tar.gz"));
    let staged = staging(paths);
    log!("install: downloading git {GIT_VERSION} from {url}");
    crate::install::download_watched(&url, &archive, asset.sha256, watch)?;
    util::remove_tree(&staged);
    fs::create_dir_all(&staged).map_err(|e| e.to_string())?;
    // The system tar keeps the runtime's symlinks and modes exactly.
    let o = Command::new("tar").arg("-xzf").arg(&archive).arg("-C").arg(&staged).stdin(Stdio::null()).output().map_err(|e| format!("tar could not run: {e}"))?;
    let _ = fs::remove_file(&archive);
    if !o.status.success() {
        util::remove_tree(&staged);
        return Err(format!("could not unpack git: {}", String::from_utf8_lossy(&o.stderr).trim()));
    }
    let staged_bin = staged.join("bin/git");
    let want: Option<(u32, u32)> = {
        let mut it = GIT_VERSION.split('.');
        Some((it.next().and_then(|v| v.parse().ok()).unwrap_or(0), it.next().and_then(|v| v.parse().ok()).unwrap_or(0)))
    };
    match series(&staged_bin) {
        Some((s, _)) if Some(s) == want => {}
        other => {
            util::remove_tree(&staged);
            return Err(format!("Stella's git {GIT_VERSION} didn't run here{}", other.map(|x| format!(": {}", x.1)).unwrap_or_default()));
        }
    }
    place(paths, &staged)
}

#[cfg(windows)]
fn install(paths: &Paths, watch: crate::install::Watch) -> Result<PathBuf, String> {
    use std::os::windows::process::CommandExt;
    let k = key();
    fs::create_dir_all(paths.runtimes()).map_err(|e| e.to_string())?;
    let staged = staging(paths);
    util::remove_tree(&staged);
    let base_env = |cmd: &mut Command| {
        // Another git's (a launcher started from inside Stella inherits them) would answer for this one.
        for key in ["GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "MSYSTEM", "EXEPATH"] {
            cmd.env_remove(key);
        }
    };
    // 1. The .tar.zst, unpacked by Windows' tar.exe reading it on stdin (it narrows path arguments to the
    //    ANSI code page; the working directory is set through the wide APIs).
    let tar_first = (|| -> Result<(), String> {
        let asset = GIT_ARCHIVES.iter().find(|a| a.key == k).ok_or("no archive for this machine")?;
        let archive = paths.runtimes().join(format!("PortableGit-{GIT_VERSION}.tar.zst"));
        let started = util::monotonic();
        crate::install::download_watched(asset.url, &archive, asset.sha256, &mut *watch)?;
        fs::create_dir_all(&staged).map_err(|e| e.to_string())?;
        let tar = PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into())).join("System32\\tar.exe");
        let input = fs::File::open(&archive).map_err(|e| e.to_string())?;
        let mut cmd = Command::new(&tar);
        cmd.args(["-xf", "-"]).current_dir(&staged).stdin(input).stdout(Stdio::null()).stderr(Stdio::piped());
        crate::platform::hide_window(&mut cmd);
        let o = cmd.output().map_err(|e| format!("tar.exe could not run: {e}"))?;
        let _ = fs::remove_file(&archive);
        if !o.status.success() {
            return Err(format!("could not unpack {}: {}", archive.display(), String::from_utf8_lossy(&o.stderr).trim()));
        }
        if !staged.join("cmd\\git.exe").is_file() {
            return Err("the archive has no cmd\\git.exe".into());
        }
        // What the self-extractor runs once it has unpacked (its RunProgram): /dev, /etc and git's DLLs beside
        // its helpers. It deletes itself as its last step; what it leaves behind says it ran.
        let post = staged.join("post-install.bat");
        if post.is_file() {
            let path = std::env::var("Path").unwrap_or_default();
            let mut cmd = Command::new(staged.join("git-bash.exe"));
            cmd.arg("--needs-console").arg("--hide").arg("--no-cd").arg(format!("--command={}", post.display())).current_dir(&staged);
            base_env(&mut cmd);
            cmd.env("Path", format!("{};{};{};{path}", staged.join("mingw64\\bin").display(), staged.join("cmd").display(), staged.join("usr\\bin").display()));
            crate::platform::hide_window(&mut cmd);
            let r = cmd.status();
            if post.is_file() || !staged.join("etc\\hosts").is_file() {
                return Err(format!("post-install.bat did not finish ({r:?})"));
            }
        }
        log!("install: PortableGit from {} in {:.1}s", asset.url, util::monotonic() - started);
        Ok(())
    })();
    if let Err(e) = tar_first {
        log!("install: PortableGit's tar.exe archive failed ({e}); using its self-extractor");
        util::remove_tree(&staged);
        let asset = GIT_ASSETS.iter().find(|a| a.key == k).ok_or("no PortableGit for this machine")?;
        log!("install: downloading PortableGit {GIT_VERSION} from {}", asset.url);
        let exe = paths.runtimes().join(format!("PortableGit-{GIT_VERSION}.7z.exe"));
        crate::install::download_watched(asset.url, &exe, asset.sha256, watch)?;
        // The 7-Zip self-extractor takes -o"<dir>" with the quote inside the switch.
        let mut cmd = Command::new(&exe);
        cmd.raw_arg(format!("-y -o\"{}\"", staged.display())).current_dir(paths.runtimes());
        base_env(&mut cmd);
        crate::platform::hide_window(&mut cmd);
        let o = cmd.output().map_err(|e| format!("could not run {}: {e}", exe.display()))?;
        let _ = fs::remove_file(&exe);
        if !o.status.success() || !staged.join("cmd\\git.exe").is_file() {
            util::remove_tree(&staged);
            return Err(format!("could not unpack git ({}): {}", o.status, String::from_utf8_lossy(&o.stderr).trim()));
        }
    }
    place(paths, &staged)
}